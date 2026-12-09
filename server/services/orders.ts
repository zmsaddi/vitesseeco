/**
 * Orders.
 *
 * Placing an order writes the order, its lines, its stock hold and its
 * promotion redemption in ONE transaction. All of it commits or none of it
 * does — there is no window in which an order exists without its stock
 * reserved, and no compensating cleanup to write, because there is nothing to
 * compensate for.
 *
 * The previous build inserted into a document store first, then into Postgres
 * inside a try/catch that logged the failure and carried on, so an order could
 * exist in one and not the other.
 */
import { and, eq, sql } from 'drizzle-orm'
import { orderItems, orders } from '../db/schema'
import {
  db,
  queryRows,
  withTransaction,
  type SqlExecutor,
  type Transaction,
  type TransactionRunner,
} from '../db/client'
import { AppError, ERROR_CODES } from '../../shared/errors'
import { add } from '../../shared/money'
import { DEFAULT_SHIPPING_CLASS } from '../../shared/shippingClass'
import { generateOrderNumber } from '../security/crypto'
import type { OrderStatus } from '../../shared/schemas'
import type { AddressInput } from '../../shared/schemas'
import type { LocaleCode } from '../../shared/locales'
import type { MarketDefinition } from '../../shared/markets'
import { assertTransition, holdsStock, stockWasDecremented, timestampFor } from './orderState'
import {
  AUTH_HOLD_TTL_CARD_MS,
  AUTH_HOLD_TTL_PAYPAL_MS,
  CASH_RESERVATION_TTL_MS,
  consumeLiveReservations,
  holdForPayment,
  releaseReservations,
  settleExpiredHolds,
  reserveStock,
  restockOrder,
  stretchLiveHold,
  takeStockForLatePayment,
} from './stock'
import { redeemPromo, releasePromo } from './promo'
import { priceBasket, type PriceBreakdown, type RequestedLine } from './pricing'
import { getPromo } from '../catalog'
import { assertMethodAllowed, isOnline, type PaymentMethodCode } from '../payments'

export interface PlaceOrderInput {
  lines: RequestedLine[]
  locale: LocaleCode
  /**
   * Whose price list this order is being placed against. Resolved from the
   * request by the route wrapper; omitted only by tests, where the locale's own
   * market is the sensible default.
   */
  market?: MarketDefinition
  paymentMethod: PaymentMethodCode
  shipping: { methodCode: string; country: string; postalCode?: string }
  shippingAddress?: AddressInput
  billingAddress?: AddressInput
  promoCode?: string
  notes?: string
  /** Supplied by the client and unique, so a retry resolves to one order. */
  idempotencyKey: string
  customer: { id: string; email: string; firstName: string; lastName: string } | null
  guestEmail?: string
  /**
   * Who placed this and how to reach them. Required, and frozen onto the order
   * like the money: the name that goes on the invoice and the number the shop
   * rings must be the ones given that day, not whatever the account holds two
   * years later.
   */
  firstName: string
  lastName: string
  phone: string
  /** Injectable so the whole path can be exercised against a test database. */
  runTransaction?: TransactionRunner
  read?: SqlExecutor
}

export interface PlacedOrder {
  id: string
  orderNumber: string
  status: OrderStatus
  breakdown: PriceBreakdown
  /** True when an earlier request with the same idempotency key placed it. */
  replayed?: boolean
}

/**
 * Place an order.
 *
 * Returns the existing order when the idempotency key has been seen before, so
 * a double-clicked pay button, a retried request and a flaky connection all
 * resolve to the same order rather than three.
 */
export async function placeOrder(input: PlaceOrderInput): Promise<PlacedOrder> {
  const run = input.runTransaction ?? withTransaction

  const existing = await findByIdempotencyKey(input.idempotencyKey, input.read)
  if (existing) return { ...existing, replayed: true }

  // Priced before the transaction opens: it reads the catalogue over the
  // network, and holding database locks across an external call is how a busy
  // shop deadlocks itself.
  const breakdown = await priceBasket({
    lines: input.lines,
    locale: input.locale,
    ...(input.market ? { market: input.market } : {}),
    ...(input.promoCode ? { promoCode: input.promoCode } : {}),
    shipping: {
      methodCode: input.shipping.methodCode,
      country: input.shipping.country,
      ...(input.shipping.postalCode ? { postalCode: input.shipping.postalCode } : {}),
    },
  })

  if (breakdown.promo && !breakdown.promo.applied) {
    // Never charge a total the customer has not seen. The old build dropped the
    // failed code and billed the higher amount.
    throw new AppError(ERROR_CODES.PROMO_EXHAUSTED, {
      details: { code: breakdown.promo.code, reason: breakdown.promo.reason },
      internal: `promo ${breakdown.promo.code} rejected: ${breakdown.promo.reason}`,
    })
  }

  // Before anything is written, and here rather than in the route.
  //
  // A cash ceiling and a country rule can only be checked against the real
  // total, which exists only once the basket is priced — so the route ran this
  // AFTER placing the order. A refused method then answered 400 having already
  // written the order, its lines, its stock hold and its promotion redemption,
  // and the hold sat on the shelf until the sweep collected it an hour later.
  // Refusing a sale must not cost the shop a bike for an hour.
  assertMethodAllowed(input.paymentMethod, {
    country: input.shipping.country,
    shippingCode: input.shipping.methodCode,
    // The class of the method the catalogue resolved, not of anything the
    // browser said. A missing method is judged as a parcel — the stricter
    // reading, which only ever withholds cash on delivery.
    shippingClass: breakdown.shippingMethod?.shippingClass ?? 'parcel',
    total: breakdown.total,
  })

  const promoDefinition = breakdown.promo?.applied ? await getPromo(breakdown.promo.code) : null
  const orderNumber = generateOrderNumber()

  // Cash orders are not "awaiting payment" at a provider — they are agreed, and
  // the money arrives at the door or the counter.
  const initialStatus: OrderStatus = 'awaiting_payment'

  try {
    return await run(async (tx) => {
      const [row] = await tx
        .insert(orders)
        .values({
          orderNumber,
          idempotencyKey: input.idempotencyKey,
          customerId: input.customer?.id ?? null,
          guestEmail: input.customer ? null : (input.guestEmail ?? null),
          status: initialStatus,
          locale: input.locale,
          // Frozen here rather than derived later: rates change by law, and a
          // figure recomputed next year would not be the one that applied.
          //
          // This is the VAT contained in the PRICE LIST that was used. It is not
          // yet the VAT owed on the sale — that also depends on whether the
          // parcel crossed a border, whether it was collected in Poitiers, and
          // whether we are registered for OSS. The destination sits on this same
          // row, so the owed figure stays computable; whoever builds invoicing
          // has to decide that rule, and must not read this column as if it
          // already had.
          marketCountry: breakdown.market.country,
          vatRateBp: breakdown.market.vatRateBp,
          vatCents: breakdown.market.vatCents,
          subtotalCents: breakdown.subtotal,
          discountCents: breakdown.discount,
          shippingCents: breakdown.shipping,
          totalCents: breakdown.total,
          promoCode: breakdown.promo?.applied ? breakdown.promo.code : null,
          shippingMethodCode: input.shipping.methodCode,
          paymentMethod: input.paymentMethod,
          // The order's phone also fills the address, so a picking slip or a
          // carrier label carries a number without anyone copying it across.
          shippingAddress: input.shippingAddress
            ? { ...input.shippingAddress, phone: input.shippingAddress.phone ?? input.phone }
            : null,
          billingAddress: input.billingAddress ?? input.shippingAddress ?? null,
          // The name stated at checkout, not the one on the account: someone
          // buying for a partner or a company must be able to say so, and it is
          // this name that goes on the invoice.
          customerSnapshot: {
            name: `${input.firstName} ${input.lastName}`.trim(),
            email: input.customer?.email ?? input.guestEmail ?? null,
            phone: input.phone,
          },
          notes: input.notes ?? null,
        })
        .returning({ id: orders.id })

      if (!row) throw new Error('order insert returned no row')
      const orderId = row.id

      await tx.insert(orderItems).values(
        breakdown.lines.map((line) => ({
          orderId,
          productId: line.productId,
          sku: line.sku,
          nameSnapshot: line.name,
          colorSnapshot: line.color,
          imageSnapshot: line.image,
          unitPriceCents: line.unitPrice,
          quantity: line.quantity,
          lineTotalCents: line.lineTotal,
        }))
      )

      // Holds the units while payment is in flight. Throws OUT_OF_STOCK naming
      // every short line, which rolls the whole order back.
      // Cash and counter sales are agreed, not pending — their hold has to last
      // until a driver has been and gone, not thirty minutes. Decided by what
      // the method IS, not by naming providers: an online hold dies in thirty
      // minutes whoever runs the payment form.
      await reserveStock(
        tx,
        orderId,
        breakdown.lines.map((line) => ({ productId: line.productId, quantity: line.quantity })),
        isOnline(input.paymentMethod) ? undefined : CASH_RESERVATION_TTL_MS
      )

      if (breakdown.promo?.applied && promoDefinition) {
        await redeemPromo(tx, {
          code: breakdown.promo.code,
          orderId,
          customerId: input.customer?.id ?? null,
          // A free-shipping use is worth the delivery it waived, not nothing.
          discount: add(breakdown.discount, breakdown.shippingWaived),
          maxUses: promoDefinition.maxUses,
        })
      }

      return { id: orderId, orderNumber, status: initialStatus, breakdown }
    })
  } catch (error) {
    // A racing request with the same key committed first. Its order is the
    // answer, not an error — and a replay, exactly as if the first lookup had
    // found it: the request that placed it is the one that announces it.
    if (isUniqueViolation(error, 'orders_idempotency_key')) {
      const raced = await findByIdempotencyKey(input.idempotencyKey, input.read)
      if (raced) return { ...raced, replayed: true }
    }
    throw error
  }
}

function isUniqueViolation(error: unknown, constraint: string): boolean {
  const candidates = [error, (error as { cause?: unknown })?.cause]
  return candidates.some((candidate) => {
    const record = candidate as { code?: string; constraint?: string; message?: string } | undefined
    if (!record) return false
    return record.code === '23505' && (record.constraint === constraint || record.message?.includes(constraint) === true)
  })
}

async function findByIdempotencyKey(key: string, read?: SqlExecutor): Promise<PlacedOrder | null> {
  const handle = (read ?? db()) as ReturnType<typeof db>
  const [row] = await handle
    .select({
      id: orders.id,
      orderNumber: orders.orderNumber,
      status: orders.status,
      subtotalCents: orders.subtotalCents,
      discountCents: orders.discountCents,
      shippingCents: orders.shippingCents,
      totalCents: orders.totalCents,
      promoCode: orders.promoCode,
      shippingMethodCode: orders.shippingMethodCode,
      marketCountry: orders.marketCountry,
      vatRateBp: orders.vatRateBp,
      vatCents: orders.vatCents,
    })
    .from(orders)
    .where(eq(orders.idempotencyKey, key))
    .limit(1)

  if (!row) return null

  const items = await handle.select().from(orderItems).where(eq(orderItems.orderId, row.id))

  return {
    id: row.id,
    orderNumber: row.orderNumber,
    status: row.status,
    breakdown: {
      lines: items.map((item) => ({
        productId: item.productId,
        slug: '',
        name: item.nameSnapshot,
        sku: item.sku,
        color: item.colorSnapshot,
        image: item.imageSnapshot,
        unitPrice: item.unitPriceCents as never,
        quantity: item.quantity,
        lineTotal: item.lineTotalCents as never,
        discount: 0 as never,
        available: 0,
      })),
      subtotal: row.subtotalCents as never,
      discount: row.discountCents as never,
      shipping: row.shippingCents as never,
      // Not stored on the order: it only sizes the promotion's redemption row,
      // which the original request already wrote. A replay writes none.
      shippingWaived: 0 as never,
      total: row.totalCents as never,
      promo: row.promoCode ? { code: row.promoCode, applied: true } : null,
      // The class is not stored on the order either. A replay re-checks nothing
      // — the payment rule was judged when the order was first placed — so
      // the default stands in, as the code stands in for the name.
      shippingMethod: { code: row.shippingMethodCode, name: row.shippingMethodCode, shippingClass: DEFAULT_SHIPPING_CLASS },
      // Read back rather than recomputed: a replay of a week-old request must
      // return the order as it was agreed, not as it would be priced today.
      market: {
        country: row.marketCountry,
        vatRateBp: row.vatRateBp,
        vatCents: row.vatCents as never,
      },
    },
  }
}

/**
 * How the admin note of a payment that arrived short of stock begins. The
 * owner's alert recognises the note by it (server/services/notify.ts).
 */
export const OVERSOLD_NOTE = 'ATTENTION : payé après expiration de la réservation'

/**
 * Move an order to a new status, settling stock as the transition requires.
 *
 * The row is locked before its status is read, so two transitions of one order
 * queue rather than race: the second reads what the first committed. Without
 * the lock both read awaiting_payment, the loser's UPDATE matched nothing, and
 * it reported a status that was already history — the PayPal capture then told
 * the owner to refund an order the webhook had just paid. The status predicate
 * on the UPDATE stays as a second guard: whoever moves the row first wins, and
 * a second attempt updates nothing and therefore settles nothing. Stock can
 * never be credited twice.
 *
 * `from` is the status the order was in when this ran: the one it left when
 * `changed`, the one it stays in otherwise.
 */
export async function transitionOrder(
  orderNumber: string,
  to: OrderStatus,
  options: { expectFrom?: OrderStatus; runTransaction?: TransactionRunner } = {}
): Promise<{ changed: boolean; from: OrderStatus }> {
  const run = options.runTransaction ?? withTransaction
  return run(async (tx) => {
    // Taken before any stock row, like the UPDATE below always did: the lock
    // order — order, then inventory — is unchanged, only earlier.
    const [current] = await tx
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
      .for('update')

    if (!current) {
      throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderNumber}` })
    }

    // Already there: a redelivered webhook, or two admins clicking at once.
    if (current.status === to) return { changed: false, from: current.status }

    if (options.expectFrom && current.status !== options.expectFrom) {
      return { changed: false, from: current.status }
    }

    assertTransition(current.status, to)

    const stamp = timestampFor(to)
    const changed = await tx
      .update(orders)
      .set({
        status: to,
        updatedAt: new Date(),
        ...(stamp ? { [stamp]: new Date() } : {}),
      })
      .where(and(eq(orders.id, current.id), eq(orders.status, current.status)))
      .returning({ id: orders.id })

    if (changed.length === 0) return { changed: false, from: current.status }

    if (to === 'paid') {
      // Live holds become a real decrement. The status predicate on the UPDATE
      // above means this runs exactly once per order.
      const consumed = await consumeLiveReservations(tx, current.id)
      // Holds that lapsed before the money arrived are closed, untouched: they
      // no longer protect anything, and someone else may hold those units now.
      await settleExpiredHolds(tx, current.id)
      // Every ordered unit no live hold covered is taken now, from what is free
      // — otherwise it stays on sale and the same bike is sold twice. A
      // shortfall cannot refuse a payment that was made; it is an oversell for
      // a person, said where they will see it.
      {
        const late = await takeStockForLatePayment(tx, current.id, consumed)
        if (late.short.length > 0) {
          const detail = late.short.map((line) => `${line.missing} × ${line.productId}`).join(', ')
          console.error(`[orders] ${orderNumber} paid after its hold expired, OVERSOLD: ${detail}`)
          // Where the owner will actually see it: on the order, in the panel.
          // Also the reminder that cancelling would re-credit units never taken.
          const note =
            `${OVERSOLD_NOTE}, stock insuffisant : ${detail}. ` +
            `Vendu sans stock — à régler à la main ; une annulation remettrait ces unités en stock à tort.`
          // In a savepoint: the note is for a person, the payment is the fact. A
          // failed note must roll back alone — one failed statement aborts the
          // whole transaction, and that would leave a paid order unpaid.
          try {
            await tx.transaction(async (savepoint) => {
              await savepoint
                .update(orders)
                .set({ adminNotes: sql`concat_ws(chr(10), ${orders.adminNotes}, ${note}::text)` })
                .where(eq(orders.id, current.id))
            })
          } catch (error) {
            console.error(`[orders] ${orderNumber}: could not record the oversell note`, error)
          }
        }
      }
    } else if (to === 'cancelled' && holdsStock(current.status)) {
      // Two separate jobs, decided separately.
      //
      // Any live hold is released — and finding none is perfectly normal, since
      // the sweep settles expired holds before it cancels anything.
      await releaseReservations(tx, current.id)
      // Units go back only if they ever left: a reservation holds without
      // touching on_hand, and only payment turns it into a decrement. This used
      // to be inferred from the released count, and zero has two causes — paid,
      // or expired. Reading it as "paid" credited the shop stock it never sold
      // on every abandoned checkout, deterministically, because the 30-minute
      // hold always dies before the 60-minute cancellation.
      if (stockWasDecremented(current.status)) await restockOrder(tx, current.id)
      // An order that never took money gives its promotion use back too.
      if (current.status !== 'paid' && current.status !== 'processing') {
        await releasePromo(tx, current.id)
      }
    }

    return { changed: true, from: current.status }
  })
}

/**
 * Money is now held at the provider: move the order to `authorized` and make
 * its stock hold last as long as the authorization does.
 *
 * One transaction under the order's row lock, so a redelivered event or a
 * racing cancellation either lands first or finds the order already moved. Only
 * an order still awaiting payment moves; any other status is `changed: false`,
 * `hold: 'n/a'`, and nothing is touched.
 *
 * `hold: 'short'` is reported, never thrown: the money is already held at the
 * provider, so refusing here would strand it. The caller surfaces the oversell
 * to the owner, as the late-payment path does.
 */
export async function markOrderAuthorized(
  orderNumber: string,
  options: { window: 'card' | 'paypal'; runTransaction?: TransactionRunner }
): Promise<{ changed: boolean; from: OrderStatus; hold: 'stretched' | 'retaken' | 'short' | 'n/a' }> {
  const run = options.runTransaction ?? withTransaction
  const ttl = options.window === 'paypal' ? AUTH_HOLD_TTL_PAYPAL_MS : AUTH_HOLD_TTL_CARD_MS
  return run(async (tx) => {
    const moved = await transitionOrder(orderNumber, 'authorized', {
      expectFrom: 'awaiting_payment',
      runTransaction: (work) => work(tx),
    })
    if (!moved.changed) return { ...moved, hold: 'n/a' as const }

    // The row lock transitionOrder took is still ours; the inventory locks follow
    // it, the same order holdStockForPayPalCapture uses.
    const [order] = await tx
      .select({ id: orders.id })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
    if (!order) throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderNumber}` })
    const hold = await holdForPayment(tx, order.id, new Date(Date.now() + ttl))
    return { ...moved, hold }
  })
}

/**
 * Capture's STOCK and STATE half: `authorized` -> `paid`, which consumes the
 * hold (settling a lapsed one and taking late units, exactly as any payment).
 *
 * It does NOT capture money. Asking Stripe or PayPal to capture is composed
 * around this in a later step; calling the provider here as well would charge
 * twice. Idempotent: a second call finds the order already paid.
 */
export async function confirmAndCapture(
  orderNumber: string,
  options: { runTransaction?: TransactionRunner } = {}
): Promise<{ changed: boolean; from: OrderStatus }> {
  return transitionOrder(orderNumber, 'paid', { expectFrom: 'authorized', ...options })
}

/**
 * Void's STOCK and STATE half: `authorized` -> `cancelled`, which releases the
 * hold and the promotion use. `authorized` never decremented on_hand, so
 * nothing is restocked.
 *
 * It does NOT void the authorization at the provider; that is composed around
 * this in a later step. Idempotent.
 */
export async function releaseAuthorizedHold(
  orderNumber: string,
  options: { runTransaction?: TransactionRunner } = {}
): Promise<{ changed: boolean; from: OrderStatus }> {
  return transitionOrder(orderNumber, 'cancelled', { expectFrom: 'authorized', ...options })
}

/**
 * Attach a Stripe session to its order, so a webhook can find the order it
 * belongs to — and only while the session can honestly be paid.
 *
 * Both conditions are checked under the order's row lock, so a cancellation
 * (the sweep, the shop) either lands first and nothing is attached, or waits
 * and then finds the session:
 *
 *  - the order still awaits payment. The session is created over the network
 *    after the order was read; attached to an order cancelled in between, its
 *    payment met a closed order and was dropped without a word.
 *  - its stock is still held, stretched to the session's own expiry, so the
 *    session can never be paid for units that are back on sale.
 *
 * Nothing is attached otherwise, and the caller learns which condition failed.
 */
export async function attachPaymentSession(
  orderId: string,
  session: { id: string; payableUntil: Date },
  options: { runTransaction?: TransactionRunner } = {}
): Promise<{ attached: true } | { attached: false; status: OrderStatus; holdLapsed: boolean }> {
  const run = options.runTransaction ?? withTransaction
  return run(async (tx) => {
    const [current] = await tx
      .select({ status: orders.status })
      .from(orders)
      .where(eq(orders.id, orderId))
      .limit(1)
      .for('update')

    if (!current) {
      throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderId}` })
    }
    if (current.status !== 'awaiting_payment') {
      return { attached: false, status: current.status, holdLapsed: false }
    }
    if (!(await stretchLiveHold(tx, orderId, session.payableUntil))) {
      return { attached: false, status: current.status, holdLapsed: true }
    }

    await tx.update(orders).set({ stripeSessionId: session.id }).where(eq(orders.id, orderId))
    return { attached: true }
  })
}

export async function findOrderByStripeSession(sessionId: string): Promise<{ orderNumber: string; status: OrderStatus } | null> {
  const [row] = await db()
    .select({ orderNumber: orders.orderNumber, status: orders.status })
    .from(orders)
    .where(eq(orders.stripeSessionId, sessionId))
    .limit(1)
  return row ?? null
}

/**
 * Write a line on the order for the shop.
 *
 * The order's page in the panel shows its admin notes, so that is where the
 * owner actually reads about money that needs a decision — a log line is read by
 * nobody. Appended below whatever a person already wrote, never in its place.
 */
export async function noteOnOrder(orderNumber: string, note: string): Promise<void> {
  await db()
    .update(orders)
    .set({ adminNotes: sql`concat_ws(chr(10), ${orders.adminNotes}, ${note}::text)` })
    .where(eq(orders.orderNumber, orderNumber))
}

/**
 * noteOnOrder, inside a transaction that already holds the order's row — which
 * noteOnOrder's own connection would wait on for ever. In a savepoint: the note
 * is for a person and the decision it records is the fact, so a failed note
 * rolls back alone instead of aborting the transaction around it.
 */
async function noteWithin(tx: Transaction, orderId: string, note: string): Promise<void> {
  try {
    await tx.transaction(async (savepoint) => {
      await savepoint
        .update(orders)
        .set({ adminNotes: sql`concat_ws(chr(10), ${orders.adminNotes}, ${note}::text)` })
        .where(eq(orders.id, orderId))
    })
  } catch (error) {
    console.error(`[orders] could not write a note on order ${orderId}`, error)
  }
}

// ── Temporary PayPal bridge (server/payments/paypal.ts) ──────────────────────
// These leave with the bridge; the columns they write stay readable.

/** How long a PayPal capture is given to take the money before its hold could lapse again. */
const PAYPAL_CAPTURE_HOLD_MS = 10 * 60 * 1000

/**
 * How long the units wait for a capture PayPal is reviewing. PayPal's own review
 * usually ends within a day; one that clears later still settles its order, as
 * any late payment does (takeStockForLatePayment).
 */
export const PAYPAL_REVIEW_HOLD_MS = 72 * 60 * 60 * 1000

type CaptureHold = { held: true } | { held: false; status: OrderStatus }

/**
 * Before PayPal is asked to take the money, the order must hold its units.
 *
 * The payer approves in PayPal's own window, for as long as they like, and the
 * buttons do not close when the thirty-minute hold lapses: a capture over a
 * lapsed hold sold a bike another customer had bought in the meantime. So, under
 * the order's row lock and then the inventory locks (stock.holdForPayment), a
 * live hold is stretched to cover the capture and a lapsed one takes its units
 * again only if they are still free. Otherwise the attempt is closed here, in
 * the same transaction, as the sweep would close it — its hold and any
 * promotion use go back. Nothing has been charged yet, so closing costs nobody
 * any money.
 *
 * When nothing is held, `status` is where the order stands: cancelled (closed
 * now, or earlier), or paid by a capture that got there first.
 */
export async function holdStockForPayPalCapture(
  orderNumber: string,
  options: { runTransaction?: TransactionRunner } = {}
): Promise<CaptureHold> {
  const run = options.runTransaction ?? withTransaction
  return run(async (tx): Promise<CaptureHold> => {
    const [current] = await tx
      .select({ id: orders.id, status: orders.status })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
      .for('update')
    if (!current) throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderNumber}` })
    if (current.status !== 'awaiting_payment') return { held: false, status: current.status }

    if ((await holdForPayment(tx, current.id, new Date(Date.now() + PAYPAL_CAPTURE_HOLD_MS))) !== 'short') {
      return { held: true }
    }

    const closed = await transitionOrder(orderNumber, 'cancelled', {
      expectFrom: 'awaiting_payment',
      runTransaction: (work) => work(tx),
    })
    await noteWithin(
      tx,
      current.id,
      `Paiement PayPal refusé avant encaissement : la réservation avait expiré et le stock n'était plus libre. ` +
        `Rien n'a été encaissé ; la commande est annulée.`
    )
    return { held: false, status: closed.changed ? 'cancelled' : closed.from }
  })
}

/**
 * A capture PayPal has neither paid nor refused — PENDING while its risk review
 * runs, which can take a day.
 *
 * Not money yet, so the order stays awaiting payment. But the payer has paid as
 * far as they can tell, and the bike must not go back on sale while PayPal
 * decides: a thirty-minute hold did exactly that. The hold is stretched to the
 * review horizon — taken again if it had lapsed and the units are still free —
 * and the order says so where the shop reads it, with the capture id a dispute
 * or a refund is answered with.
 *
 * That id stays out of paypal_capture_id, which reads as money taken — to the
 * sweep (payments/reconcile.ts) and to the shop. The capture's own
 * PAYMENT.CAPTURE.COMPLETED, or the sweep asking PayPal, settles the order once
 * PayPal has; a declined review is cancelled by the sweep, which gives the hold
 * back. Nothing is held or noted for an order no longer awaiting payment.
 */
export async function holdStockForPayPalReview(
  orderNumber: string,
  capture: { id: string; status: string | null },
  options: { runTransaction?: TransactionRunner } = {}
): Promise<{ held: boolean; status: OrderStatus }> {
  const run = options.runTransaction ?? withTransaction
  return run(async (tx): Promise<{ held: boolean; status: OrderStatus }> => {
    const [current] = await tx
      .select({ id: orders.id, status: orders.status, notes: orders.adminNotes })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)
      .for('update')
    if (!current) throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderNumber}` })
    if (current.status !== 'awaiting_payment') return { held: false, status: current.status }

    const held = (await holdForPayment(tx, current.id, new Date(Date.now() + PAYPAL_REVIEW_HOLD_MS))) !== 'short'
    // Once per capture, however often PayPal's answer is read again.
    if (!(current.notes ?? '').includes(capture.id)) {
      const what =
        capture.status === 'PENDING'
          ? `paiement PayPal en cours de vérification chez PayPal (capture ${capture.id})`
          : `paiement PayPal ni encaissé ni refusé par PayPal (capture ${capture.id}, statut ${capture.status ?? 'non communiqué'})`
      await noteWithin(
        tx,
        current.id,
        held
          ? `En attente : ${what}. Ne pas annuler ni expédier : la commande passera à « payée » si PayPal confirme le paiement. ` +
              `Stock réservé ${PAYPAL_REVIEW_HOLD_MS / 3_600_000} h.`
          : `ATTENTION : ${what}, mais le stock n'est plus libre. Ne pas annuler : si PayPal confirme le paiement, ` +
              `la commande sera payée sans stock — à régler à la main.`
      )
    }
    return { held, status: current.status }
  })
}

/** Attach the PayPal order id, so capture can verify the binding server-side. */
export async function attachPayPalOrder(orderId: string, paypalOrderId: string): Promise<void> {
  await db().update(orders).set({ paypalOrderId }).where(eq(orders.id, orderId))
}

/** The capture id is what a refund or a dispute is answered with. */
export async function recordPayPalCapture(orderNumber: string, captureId: string): Promise<void> {
  await db()
    .update(orders)
    .set({ paypalCaptureId: captureId, updatedAt: new Date() })
    .where(eq(orders.orderNumber, orderNumber))
}

/** The authorization id is what a later capture or void is issued against. */
export async function recordPayPalAuthorization(orderNumber: string, authorizationId: string): Promise<void> {
  await db()
    .update(orders)
    .set({ paypalAuthorizationId: authorizationId, updatedAt: new Date() })
    .where(eq(orders.orderNumber, orderNumber))
}

