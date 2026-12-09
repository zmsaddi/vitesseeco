/**
 * Stripe webhooks.
 *
 * Three properties matter here, and each is enforced rather than assumed:
 *
 *  1. The signature is verified against the RAW body before anything is
 *     parsed. An unsigned or mis-signed request is rejected outright.
 *  2. Every event is recorded by its provider id under a unique index, so a
 *     redelivery collides and becomes a no-op. Stripe retries for three days,
 *     and the previous build let a redelivered event reset a shipped order to
 *     paid.
 *  3. Completion is not payment. iDEAL and Bancontact settle after the session
 *     completes, so a session still marked unpaid waits for the async event.
 *     Shipping a bike against a transfer that later fails is the failure this
 *     avoids.
 *
 * This route is deliberately NOT wrapped by defineRoute: it has no session, its
 * caller is Stripe rather than a browser, and it needs the unparsed body.
 */
import { defineEventHandler, getHeader, readRawBody, setResponseStatus } from 'h3'
import { sql } from 'drizzle-orm'
import { db } from '../../db/client'
import { webhookEvents } from '../../db/schema'
import { claimWebhookEvent, firstTime } from '../../services/webhookClaims'
import { outcomeFor, verifyWebhook, type ResolvedOutcome } from '../../payments/stripe'
import {
  confirmAndCapture,
  findOrderByStripeSession,
  markOrderAuthorized,
  noteOnOrder,
  releaseAuthorizedHold,
  transitionOrder,
} from '../../services/orders'
import { linkSaleMessage, notifyOrder, notifyOwner, reportPaymentOnClosedOrder } from '../../services/notify'
import { stripe } from '../../payments/stripe'
import { AppError, toAppError } from '../../../shared/errors'
import { applyApiHeaders } from '../../security/headers'

export default defineEventHandler(async (event) => {
  applyApiHeaders(event)

  const rawBody = await readRawBody(event, 'utf8')
  if (!rawBody) {
    setResponseStatus(event, 400)
    return { received: false }
  }

  let stripeEvent
  try {
    stripeEvent = verifyWebhook(rawBody, getHeader(event, 'stripe-signature'))
  } catch (error) {
    const appError = toAppError(error)
    console.warn(`[webhook] rejected: ${appError.internal ?? appError.message}`)
    setResponseStatus(event, 400)
    return { received: false }
  }

  // Claim the event. A redelivery of a processed event conflicts and is
  // skipped; a redelivery of a FAILED one is claimed again and re-run
  // (server/services/webhookClaims.ts says why that is safe).
  const claim = await claimWebhookEvent({
    provider: 'stripe',
    eventId: stripeEvent.id,
    type: stripeEvent.type,
    payload: JSON.stringify(stripeEvent.data.object),
  })

  if (claim.state === 'processed') {
    // Done before. Acknowledge so Stripe stops retrying.
    return { received: true, duplicate: true }
  }
  if (claim.state === 'in_flight') {
    // Another attempt is processing it right now. Not acknowledged: if that
    // attempt dies, Stripe's next retry finds a stale claim and takes it over.
    setResponseStatus(event, 409)
    return { received: false, inFlight: true }
  }
  const recordId = claim.id

  try {
    await applyStripeEvent(stripeEvent)
    await db()
      .update(webhookEvents)
      .set({ status: 'processed', processedAt: new Date() })
      .where(sql`${webhookEvents.id} = ${recordId}`)
    return { received: true }
  } catch (error) {
    const appError = toAppError(error)
    console.error(`[webhook] ${stripeEvent.type} failed`, appError.internal ?? appError.message)

    await db()
      .update(webhookEvents)
      .set({ status: 'failed', error: (appError.internal ?? appError.message).slice(0, 1000) })
      .where(sql`${webhookEvents.id} = ${recordId}`)

    // A 500 asks Stripe to retry, and the retry claims the failed record again
    // — so an event that failed because the database was briefly unreachable
    // is processed once it is back, instead of being lost as a "duplicate".
    // The handler is idempotent; Stripe's backing-off schedule bounds a bug.
    setResponseStatus(event, 500)
    return { received: false }
  }
})

/**
 * Apply a verified Stripe event to the order it concerns.
 *
 * Exported so the integration suite can drive the mapping directly, without
 * HTTP or a signature. The route above wraps it with claim-once idempotency;
 * every transition it calls is ALSO guarded by `expectFrom`, so a redelivery or
 * a race is a no-op even when this is called bare.
 */
export async function applyStripeEvent(stripeEvent: import('stripe').Stripe.Event): Promise<void> {
  const resolved = outcomeFor(stripeEvent)
  if (!resolved) return

  // The manual-capture lifecycle: the PaymentIntent names its order outright.
  if (resolvedByOrder(resolved)) {
    await applyHeldOutcome(stripeEvent, resolved.outcome, resolved.ref.orderNumber)
    return
  }

  // The Checkout Session lifecycle, unchanged.
  const sessionId = resolved.ref.sessionId
  const order = await findOrderByStripeSession(sessionId)
  if (!order) {
    const session = stripeEvent.data.object as import('stripe').Stripe.Checkout.Session
    if (session.payment_link && resolved.outcome === 'paid') {
      // A Payment Link sale: no order row by design, but still money the
      // owner must hear about. With no order to move, nothing else makes a
      // re-run of this event quiet, so the session itself is the once-key.
      if (!(await firstTime(`link-sale:${session.id}`))) return
      // The event carries no line items, so they are read — and a failure
      // there still sends the message, just unnamed.
      const items = await stripe()
        .checkout.sessions.listLineItems(session.id, { limit: 10 })
        .then((page) => page.data.map((item) => `${item.quantity ?? 1} × ${item.description}`))
        .catch(() => [])
      await notifyOwner(linkSaleMessage(session, items))
      return
    }
    // Not ours, or the session was never attached. Nothing to do, and nothing
    // worth failing the delivery over.
    console.warn(`[webhook] no order for session ${sessionId}`)
    return
  }

  switch (resolved.outcome) {
    case 'paid': {
      // Consumes the stock hold. Forward-only: an order already shipped stays
      // shipped, because the transition table forbids going back.
      const moved = await transitionOrder(order.orderNumber, 'paid', { expectFrom: 'awaiting_payment' })
      if (moved.changed) {
        // Only the delivery that actually moved the order speaks: a redelivered
        // event changes nothing and must not announce the same money twice.
        await notifyOrder(order.orderNumber, 'paid')
      } else if (moved.from === 'cancelled') {
        // The customer paid an order that had already closed — cancelled while
        // a delayed debit was still travelling, or while the payment form was
        // still open. Until now this branch simply ended: the event was marked
        // processed and the only trace was in the Stripe Dashboard.
        await reportPaymentOnClosedOrder({
          orderNumber: order.orderNumber,
          provider: 'stripe',
          reference: sessionId,
          status: moved.from,
        })
      }
      break
    }

    case 'failed':
    case 'expired':
      // Releases the hold and gives back the promotion use.
      await transitionOrder(order.orderNumber, 'cancelled', { expectFrom: 'awaiting_payment' })
      break

    case 'pending':
      // Delayed settlement — iDEAL, Bancontact, SEPA. The order stays
      // awaiting_payment, but its stock hold does not wait with it: it lapses
      // at the session's own expiry, and a debit that settles days later takes
      // its units then, from what is free (takeStockForLatePayment, via the
      // async event's paid flip).
      break
  }
}

/**
 * The manual-capture (authorize-then-capture) lifecycle, driven by the
 * PaymentIntent. Every branch is forward-only and idempotent through the
 * `expectFrom` guard in the order service: a branch that does not apply to the
 * order's current status is a no-op, so this never disturbs the automatic,
 * instalment or delayed-settlement flows — those never reach the `authorized`
 * state these transitions expect.
 */
async function applyHeldOutcome(
  stripeEvent: import('stripe').Stripe.Event,
  outcome: 'authorized' | 'paid' | 'cancelled',
  orderNumber: string
): Promise<void> {
  switch (outcome) {
    case 'authorized': {
      // Funds are held at Stripe (requires_capture). Move the order to
      // authorized and stretch its stock hold to the card window (7 days).
      // The owner is told it is held; the capture, and the paid notification, come later.
      const moved = await markOrderAuthorized(orderNumber, { window: 'card' })
      if (moved.changed && moved.hold === 'short') {
        // The money is held at Stripe but the units are gone — an oversell to
        // settle by hand, said where the owner looks. Never refused: the hold is real.
        console.warn(`[stripe] ${orderNumber} authorized but its stock was no longer free`)
        await noteOnOrder(
          orderNumber,
          `ATTENTION : autorisation carte placée (${paymentIntentId(stripeEvent)}) mais le stock n'est plus libre. ` +
            `Ne pas annuler : si l'encaissement est confirmé, la commande sera payée sans stock — à régler à la main.`
        ).catch((error: unknown) => console.error(`[stripe] ${orderNumber}: could not note the authorized oversell`, error))
      }
      if (moved.changed) await notifyOrder(orderNumber, 'held')
      break
    }

    case 'paid': {
      // A manual capture completed. `confirmAndCapture` expects `authorized`,
      // so it is a no-op for an order that was never held — an automatic
      // payment's paid is already handled by checkout.session.completed and
      // must not be doubled here.
      const moved = await confirmAndCapture(orderNumber)
      if (moved.changed) {
        await notifyOrder(orderNumber, 'paid')
      } else if (moved.from === 'cancelled') {
        // A capture that landed on an order voided in between — money the owner
        // must refund or honour. The PaymentIntent id is how it is chased.
        await reportPaymentOnClosedOrder({
          orderNumber,
          provider: 'stripe',
          reference: paymentIntentId(stripeEvent),
          status: moved.from,
        })
      }
      break
    }

    case 'cancelled':
      // The authorization was voided, or the card network auto-voided it (~7
      // days). Release the hold. `releaseAuthorizedHold` expects `authorized`,
      // so any other status is a no-op.
      await releaseAuthorizedHold(orderNumber)
      break
  }
}

/**
 * Narrow a resolved outcome to the order-ref variant.
 *
 * A hand-written guard rather than an inline `ref.kind` check: TypeScript does
 * not narrow the parent union from a nested discriminant, so this is what lets
 * `outcome` be read as the held lifecycle's narrower set.
 */
function resolvedByOrder(resolved: ResolvedOutcome): resolved is Extract<ResolvedOutcome, { ref: { kind: 'order' } }> {
  return resolved.ref.kind === 'order'
}

/** The PaymentIntent id of a PI event — the reference a capture is chased by. */
function paymentIntentId(stripeEvent: import('stripe').Stripe.Event): string {
  return (stripeEvent.data.object as import('stripe').Stripe.PaymentIntent).id
}

export { AppError }
