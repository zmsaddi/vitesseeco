/**
 * Place a PayPal AUTHORIZATION for an approved order — a hold, not a charge.
 * Temporary bridge — see server/payments/paypal.ts for what leaves when
 * Stripe's PayPal activates.
 *
 * The browser sends ONLY the order number. Which PayPal order that means is
 * read from our own row, and before the order moves PayPal is asked to state
 * the invoice id and amount it holds — both must match the order. A tampered
 * client can therefore neither authorize someone else's payment into its order
 * nor hold a rewritten amount; the worst it can do is complete a hold its payer
 * already approved.
 *
 * Money is NOT captured here. The payer's approval only places the hold; the
 * owner captures it later (admin), or it is voided, or PayPal's own
 * authorization honour period lets it expire. The order moves awaiting_payment
 * → authorized, its stock hold stretched to the authorization window
 * (markOrderAuthorized). The PayPal webhook is the safety net when this call
 * never comes.
 */
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { defineRoute } from '../../security/handler'
import { db } from '../../db/client'
import { orders } from '../../db/schema'
import { authorizePayPalOrder, voidAuthorization } from '../../payments/paypal'
import { markOrderAuthorized, recordPayPalAuthorization, noteOnOrder } from '../../services/orders'
import { audit } from '../../services/audit'
import { notifyOrder } from '../../services/notify'
import { orderNumberSchema } from '../../../shared/schemas'
import { toDecimalString } from '../../../shared/money'
import { AppError, ERROR_CODES } from '../../../shared/errors'

export default defineRoute({
  access: 'public',
  rateLimit: 'checkout',
  body: z.object({ orderNumber: orderNumberSchema }).strict(),
  handler: async ({ body }) => {
    const [order] = await db()
      .select({
        status: orders.status,
        paymentMethod: orders.paymentMethod,
        totalCents: orders.totalCents,
        paypalOrderId: orders.paypalOrderId,
      })
      .from(orders)
      .where(eq(orders.orderNumber, body.orderNumber))
      .limit(1)

    if (!order || order.paymentMethod !== 'paypal' || !order.paypalOrderId) {
      throw new AppError(ERROR_CODES.NOT_FOUND, {
        internal: `no authorizable paypal order ${body.orderNumber}`,
      })
    }

    // Already captured, or well past it: a double click or a replay after the
    // webhook settled it. The answer is the state, not an error.
    if (order.status === 'paid' || order.status === 'processing' || order.status === 'shipped' || order.status === 'delivered') {
      return { state: 'paid' as const }
    }
    // Already held: a replay after this very call, or the AUTHORIZATION.CREATED
    // webhook, moved it. Return the state; placing a second authorization would
    // hold the payer's funds twice.
    if (order.status === 'authorized') {
      return { state: 'authorized' as const }
    }
    // Closed before the payer approved — swept, or cancelled by the shop.
    // Answered before PayPal is asked anything, so no hold is placed, and in the
    // words a replayed checkout gets: the page drops its spent purchase key on
    // this message and the next press starts a fresh purchase.
    if (order.status === 'cancelled') {
      throw new AppError(ERROR_CODES.ALREADY_PROCESSED, {
        messageKey: 'errors.order_closed',
        internal: `authorize asked for ${body.orderNumber}, which is cancelled`,
      })
    }
    if (order.status !== 'awaiting_payment') {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
        internal: `order ${body.orderNumber} is ${order.status}, not awaiting_payment`,
      })
    }

    // Place the hold at PayPal. This is the only money-movement call, and it
    // moves none: it holds the payer's funds, it does not take them.
    const authorized = await authorizePayPalOrder(order.paypalOrderId)

    // The binding and the amount must both agree before the order moves, read
    // from PayPal — never from the browser. A mismatch cannot happen with an
    // amount we set ourselves at create time, but if it ever did, the hold is
    // released rather than left for PayPal's honour period, and nothing moves.
    const expected = toDecimalString(order.totalCents as never)
    if (authorized.invoiceId !== body.orderNumber || authorized.amountValue !== expected || authorized.currency !== 'EUR') {
      await audit({
        action: 'order.paypal_authorize_mismatch',
        actorType: 'system',
        resourceType: 'order',
        resourceId: body.orderNumber,
        metadata: {
          paypalOrderId: order.paypalOrderId,
          authorizationId: authorized.authorizationId,
          invoiceId: authorized.invoiceId,
          amount: authorized.amountValue,
          currency: authorized.currency,
          expected,
        },
      })
      if (authorized.authorizationId) {
        await voidAuthorization(authorized.authorizationId).catch((error: unknown) => {
          console.error(`[paypal] ${body.orderNumber}: could not void a mismatched authorization`, error)
        })
      }
      throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
        internal: `paypal authorization for ${order.paypalOrderId} does not match ${body.orderNumber}`,
      })
    }

    if (!authorized.authorizationId || authorized.authorizationStatus === 'DENIED' || authorized.authorizationStatus === 'VOIDED') {
      // No hold was placed (declined, or nothing to hold). Nothing charged, the
      // order stays awaiting payment, the customer can retry.
      throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
        internal: `paypal authorize of ${order.paypalOrderId} yielded ${authorized.authorizationStatus ?? 'no authorization'}`,
      })
    }

    // Record the id a later capture or void is issued against, then move the
    // order and stretch its stock hold to the authorization window.
    await recordPayPalAuthorization(body.orderNumber, authorized.authorizationId)
    const moved = await markOrderAuthorized(body.orderNumber, { window: 'paypal' })

    if (!moved.changed) {
      // A webhook or a racing request got there first — or the order closed
      // while PayPal was being asked.
      if (['paid', 'processing', 'shipped', 'delivered'].includes(moved.from)) return { state: 'paid' as const }
      if (moved.from === 'authorized') return { state: 'authorized' as const }
      if (moved.from === 'cancelled') {
        // Closed while we were authorizing (the sweep, the shop). The hold we
        // just placed has no order to capture: void it so the payer's funds are
        // not held for PayPal's honour period, then tell the page to start over.
        await voidAuthorization(authorized.authorizationId).catch((error: unknown) => {
          console.error(`[paypal] ${body.orderNumber}: could not void the authorization of a closed order`, error)
        })
        throw new AppError(ERROR_CODES.ALREADY_PROCESSED, {
          messageKey: 'errors.order_closed',
          internal: `authorize landed on ${body.orderNumber}, cancelled while PayPal was being asked`,
        })
      }
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
        internal: `order ${body.orderNumber} is ${moved.from}, not awaiting_payment`,
      })
    }

    if (moved.hold === 'short') {
      // The money is held at PayPal but the units are gone — an oversell to
      // settle by hand, said where the owner looks. Never refused: the hold is real.
      console.warn(`[paypal] ${body.orderNumber} authorized but its stock was no longer free`)
      await noteOnOrder(
        body.orderNumber,
        `ATTENTION : autorisation PayPal placée (${authorized.authorizationId}) mais le stock n'est plus libre. ` +
          `Ne pas annuler : si l'encaissement est confirmé, la commande sera payée sans stock — à régler à la main.`
      ).catch((error: unknown) => console.error(`[paypal] ${body.orderNumber}: could not note the authorized oversell`, error))
    }

    // Held: tell the owner to confirm (capture) or cancel (release) in time.
    // First, and before audit: notifyOrder cannot throw, audit can, and a 5xx
    // after the move would leave the webhook safety net with changed=false.
    await notifyOrder(body.orderNumber, 'held')

    await audit({
      action: 'order.paypal_authorized',
      actorType: 'system',
      resourceType: 'order',
      resourceId: body.orderNumber,
      metadata: { paypalOrderId: order.paypalOrderId, authorizationId: authorized.authorizationId },
    })

    return { state: 'authorized' as const }
  },
})
