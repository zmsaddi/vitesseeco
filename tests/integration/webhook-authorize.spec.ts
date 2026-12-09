/**
 * The Stripe webhook's manual-capture lifecycle, against a real database.
 *
 * `applyStripeEvent` is driven directly — no HTTP, no signature — so these
 * cases exercise the mapping and the order/stock transitions it triggers, not
 * the transport. Driving it directly also bypasses the route's claim-once
 * guard, which is deliberate: it leaves the `expectFrom` transition guards as
 * the only thing making a redelivery or a race idempotent, which is exactly
 * what must be proven here.
 *
 * The held lifecycle:
 *   amount_capturable_updated  funds held at Stripe  awaiting_payment → authorized
 *   succeeded                  a manual capture      authorized       → paid
 *   canceled                   a void / auto-void    authorized       → cancelled
 *
 * The automatic flow (checkout.session.completed → paid) must be untouched, so
 * the last case proves it still pays through the session path.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import type Stripe from 'stripe'
import { applyStripeEvent } from '../../server/api/webhooks/stripe.post'
import { confirmAndCapture } from '../../server/services/orders'
import { reserveStock } from '../../server/services/stock'
import { closePool, hasDatabase, inTransaction, resetDatabase, schema, seedOrder, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'
const DAY_MS = 24 * 60 * 60 * 1000

/** An awaiting_payment order with its item and a live hold, as checkout leaves it. */
async function orderHolding(quantity: number, overrides = {}) {
  const orderId = await seedOrder({ status: 'awaiting_payment', ...overrides })
  await testDb().insert(schema.orderItems).values({
    orderId,
    productId: BIKE,
    nameSnapshot: 'Bike',
    unitPriceCents: 95000,
    quantity,
    lineTotalCents: 95000 * quantity,
  })
  await inTransaction((tx) => reserveStock(tx, orderId, [{ productId: BIKE, quantity }]))
  const rows = await testDb().execute<{ order_number: string }>(
    sql`SELECT order_number FROM orders WHERE id = ${orderId}`
  )
  return { orderId, orderNumber: rows.rows[0]?.order_number as string }
}

async function statusOf(orderNumber: string): Promise<string> {
  const rows = await testDb().execute<{ status: string }>(sql`SELECT status FROM orders WHERE order_number = ${orderNumber}`)
  return rows.rows[0]?.status as string
}

async function onHand(): Promise<number> {
  const rows = await testDb().execute<{ on_hand: number }>(sql`SELECT on_hand FROM inventory WHERE product_id = ${BIKE}`)
  return Number(rows.rows[0]?.on_hand)
}

async function liveHolds(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM stock_reservations WHERE order_id = ${orderId} AND settled_at IS NULL AND expires_at > now()`
  )
  return Number(rows.rows[0]?.n)
}

async function holdExpiry(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ expires_at: Date }>(
    sql`SELECT expires_at FROM stock_reservations WHERE order_id = ${orderId} AND settled_at IS NULL ORDER BY expires_at DESC LIMIT 1`
  )
  return new Date(rows.rows[0]!.expires_at).getTime()
}

/** A held PaymentIntent event carrying the order number we set at session creation. */
function piEvent(type: string, orderNumber: string, status: string, id = 'pi_test_1'): Stripe.Event {
  return {
    type,
    data: { object: { object: 'payment_intent', id, status, metadata: { orderNumber } } },
  } as unknown as Stripe.Event
}

const capturable = (orderNumber: string, id?: string) =>
  piEvent('payment_intent.amount_capturable_updated', orderNumber, 'requires_capture', id)
const succeeded = (orderNumber: string, id?: string) => piEvent('payment_intent.succeeded', orderNumber, 'succeeded', id)
const canceled = (orderNumber: string, id?: string) => piEvent('payment_intent.canceled', orderNumber, 'canceled', id)

function sessionCompletedPaid(sessionId: string): Stripe.Event {
  return {
    type: 'checkout.session.completed',
    data: { object: { object: 'checkout.session', id: sessionId, payment_status: 'paid', status: 'complete' } },
  } as unknown as Stripe.Event
}

describe.skipIf(!hasDatabase)('the Stripe webhook, manual-capture lifecycle', () => {
  afterAll(async () => {
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedProduct(BIKE, 10)
  })

  it('a capturable PaymentIntent authorizes the order: it holds stock and stretches the hold to the card window', async () => {
    const { orderId, orderNumber } = await orderHolding(2)

    await applyStripeEvent(capturable(orderNumber))

    expect(await statusOf(orderNumber)).toBe('authorized')
    expect(await onHand()).toBe(10) // authorizing holds money, not stock
    expect(await liveHolds(orderId)).toBe(1)
    expect(await holdExpiry(orderId)).toBeGreaterThan(Date.now() + 6 * DAY_MS)
  })

  it('an authorize landing after the hold lapsed and the units were sold still authorizes, and leaves the owner an oversell note', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await testDb().execute(
      sql`UPDATE stock_reservations SET expires_at = now() - interval '1 hour' WHERE order_id = ${orderId}`
    )
    // Another checkout takes what the lapsed hold had protected: 9 of 10 held, 1 free, 2 needed.
    const otherId = await seedOrder({ status: 'awaiting_payment' })
    await inTransaction((tx) => reserveStock(tx, otherId, [{ productId: BIKE, quantity: 9 }]))

    await applyStripeEvent(capturable(orderNumber, 'pi_short_1'))

    expect(await statusOf(orderNumber)).toBe('authorized')
    const rows = await testDb().execute<{ admin_notes: string | null }>(
      sql`SELECT admin_notes FROM orders WHERE order_number = ${orderNumber}`
    )
    const notes = rows.rows[0]?.admin_notes ?? ''
    expect(notes).toContain('ATTENTION')
    expect(notes).toContain('pi_short_1')
    expect(notes).toContain("le stock n'est plus libre")
  })

  it('an authorize with its hold intact leaves no oversell note', async () => {
    const { orderNumber } = await orderHolding(2)

    await applyStripeEvent(capturable(orderNumber))

    const rows = await testDb().execute<{ admin_notes: string | null }>(
      sql`SELECT admin_notes FROM orders WHERE order_number = ${orderNumber}`
    )
    expect(rows.rows[0]?.admin_notes ?? '').not.toContain('ATTENTION')
  })

  it('a later succeeded captures once — and a redelivery captures nothing more', async () => {
    const { orderNumber } = await orderHolding(2)
    await applyStripeEvent(capturable(orderNumber))

    await applyStripeEvent(succeeded(orderNumber))
    expect(await statusOf(orderNumber)).toBe('paid')
    expect(await onHand()).toBe(8)

    // Stripe retries for three days; driving the handler directly skips the
    // claim-once guard, so this proves the expectFrom guard alone is enough.
    await applyStripeEvent(succeeded(orderNumber))
    expect(await statusOf(orderNumber)).toBe('paid')
    expect(await onHand()).toBe(8)
  })

  it('a canceled PaymentIntent on an authorized order releases the hold and never touches on_hand', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await applyStripeEvent(capturable(orderNumber))

    await applyStripeEvent(canceled(orderNumber))

    expect(await statusOf(orderNumber)).toBe('cancelled')
    expect(await onHand()).toBe(10)
    expect(await liveHolds(orderId)).toBe(0)
  })

  it('the owner capturing by hand and the succeeded webhook settle the order exactly once', async () => {
    const { orderNumber } = await orderHolding(2)
    await applyStripeEvent(capturable(orderNumber))

    // The owner's manual capture (Task 8) moves state through confirmAndCapture;
    // the succeeded webhook then arrives for the same money.
    await confirmAndCapture(orderNumber)
    await applyStripeEvent(succeeded(orderNumber))

    expect(await statusOf(orderNumber)).toBe('paid')
    expect(await onHand()).toBe(8) // one decrement, never two
  })

  it('a succeeded for an order never authorized is a no-op (the automatic flow owns its own paid)', async () => {
    const { orderNumber } = await orderHolding(2)

    // No authorize happened: an automatic payment's paid is handled by
    // checkout.session.completed, and succeeded must not double it.
    await applyStripeEvent(succeeded(orderNumber))

    expect(await statusOf(orderNumber)).toBe('awaiting_payment')
    expect(await onHand()).toBe(10)
  })

  it('REGRESSION: a paid checkout.session.completed still pays through the session, unchanged', async () => {
    const { orderNumber } = await orderHolding(2, { stripeSessionId: 'cs_regression_1' })

    await applyStripeEvent(sessionCompletedPaid('cs_regression_1'))

    expect(await statusOf(orderNumber)).toBe('paid')
    expect(await onHand()).toBe(8)
  })
})
