/**
 * PayPal webhooks — the safety net of the temporary bridge
 * (server/payments/paypal.ts).
 *
 * The capture endpoint is the primary paid path; this exists for the tab that
 * closed between approval and capture. It keeps the three properties the
 * Stripe receiver enforces: the signature is verified against the RAW body
 * (by replaying it to PayPal's verification endpoint — PayPal's scheme, not
 * ours), every event is claimed under the (provider, event_id) unique index so
 * a redelivery is a no-op, and the paid flip is the same forward-only
 * `transitionOrder` everything else uses. PayPal redelivers for days; none of
 * those redeliveries may pull a shipped order backwards.
 *
 * Deliberately NOT wrapped by defineRoute, for the same reasons as the Stripe
 * receiver beside it: no session, no browser origin, and the unparsed body is
 * the thing being verified.
 */
import { defineEventHandler, readRawBody, setResponseStatus } from 'h3'
import { sql } from 'drizzle-orm'
import { db } from '../../db/client'
import { webhookEvents } from '../../db/schema'
import { claimWebhookEvent } from '../../services/webhookClaims'
import {
  authorizationFromWebhook,
  captureIdFromWebhook,
  paidOrderNumberFromWebhook,
  paypalConfigured,
  verifyPayPalWebhook,
  voidedOrderNumberFromWebhook,
} from '../../payments/paypal'
import { confirmAndCapture, markOrderAuthorized, recordPayPalAuthorization, releaseAuthorizedHold } from '../../services/orders'
import { notifyOrder, reportPaymentOnClosedOrder } from '../../services/notify'
import { applyApiHeaders } from '../../security/headers'
import { toAppError } from '../../../shared/errors'

export default defineEventHandler(async (event) => {
  applyApiHeaders(event)

  // A bridge without credentials has no webhooks to receive.
  if (!paypalConfigured()) {
    setResponseStatus(event, 404)
    return { received: false }
  }

  const rawBody = await readRawBody(event, 'utf8')
  if (!rawBody) {
    setResponseStatus(event, 400)
    return { received: false }
  }

  const headers = Object.fromEntries(
    Object.entries(event.node.req.headers).map(([name, value]) => [
      name.toLowerCase(),
      Array.isArray(value) ? value[0] : value,
    ])
  ) as Record<string, string | undefined>

  if (!(await verifyPayPalWebhook(headers, rawBody))) {
    console.warn('[webhook] paypal delivery rejected: signature did not verify')
    setResponseStatus(event, 400)
    return { received: false }
  }

  let eventId: string | undefined
  let eventType: string | undefined
  try {
    const parsed = JSON.parse(rawBody) as { id?: string; event_type?: string }
    eventId = parsed.id
    eventType = parsed.event_type
  } catch {
    // Verified but unparseable cannot happen — verification parsed it — but a
    // guard beats a throw in a receiver.
  }
  if (!eventId) {
    setResponseStatus(event, 400)
    return { received: false }
  }

  // Claim the event; a processed one is a no-op, a failed one is re-run
  // (server/services/webhookClaims.ts).
  const claim = await claimWebhookEvent({ provider: 'paypal', eventId, type: eventType ?? 'unknown', payload: rawBody })
  if (claim.state === 'processed') {
    return { received: true, duplicate: true }
  }
  if (claim.state === 'in_flight') {
    // Not acknowledged, so PayPal retries after the claim has gone stale.
    setResponseStatus(event, 409)
    return { received: false, inFlight: true }
  }
  const recordId = claim.id

  try {
    await handlePaypalEvent(eventType, rawBody)
    await db()
      .update(webhookEvents)
      .set({ status: 'processed', processedAt: new Date() })
      .where(sql`${webhookEvents.id} = ${recordId}`)
    return { received: true }
  } catch (error) {
    const appError = toAppError(error)
    console.error(`[webhook] paypal ${eventType ?? 'unknown'} failed`, appError.internal ?? appError.message)
    await db()
      .update(webhookEvents)
      .set({ status: 'failed', error: (appError.internal ?? appError.message).slice(0, 1000) })
      .where(sql`${webhookEvents.id} = ${recordId}`)
    // A 500 asks PayPal to retry, and the retry claims the failed record again;
    // every transition below is idempotent, so a re-run finishes what failed.
    setResponseStatus(event, 500)
    return { received: false }
  }
})

/**
 * Act on the one event of each kind that moves an order. Authorize-then-capture
 * reaches `paid` from `authorized`, never straight from `awaiting_payment`, so
 * the paid flip is `confirmAndCapture`, not the old
 * `transitionOrder('paid',{expectFrom:'awaiting_payment'})`. Everything is
 * forward-only and idempotent, so a redelivery changes nothing.
 */
async function handlePaypalEvent(eventType: string | undefined, rawBody: string): Promise<void> {
  if (eventType === 'PAYMENT.CAPTURE.COMPLETED') {
    const orderNumber = paidOrderNumberFromWebhook(rawBody)
    if (!orderNumber) return
    await forOurOrder(orderNumber, async () => {
      // A captured PayPal order was authorized first. Idempotent against the
      // owner's capture: whoever flips first wins, the other settles nothing.
      const moved = await confirmAndCapture(orderNumber)
      if (moved.changed) {
        await notifyOrder(orderNumber, 'paid')
      } else if (moved.from === 'cancelled') {
        // Captured, but the order closed first. The owner must hear of it once.
        await reportPaymentOnClosedOrder({
          orderNumber,
          provider: 'paypal',
          reference: captureIdFromWebhook(rawBody),
          status: moved.from,
        })
      }
    })
    return
  }

  if (eventType === 'PAYMENT.AUTHORIZATION.CREATED') {
    const created = authorizationFromWebhook(rawBody)
    if (!created) return
    await forOurOrder(created.orderNumber, async () => {
      // Safety net for an approval whose authorize call never reached us: record
      // the id and move the order, as the approve route would have.
      // markOrderAuthorized only moves an order still awaiting payment.
      await recordPayPalAuthorization(created.orderNumber, created.authorizationId)
      const moved = await markOrderAuthorized(created.orderNumber, { window: 'paypal' })
      // Only the call that moved it alerts: the capture route may have already.
      if (moved.changed) await notifyOrder(created.orderNumber, 'held')
    })
    return
  }

  if (eventType === 'PAYMENT.AUTHORIZATION.VOIDED') {
    const orderNumber = voidedOrderNumberFromWebhook(rawBody)
    if (!orderNumber) return
    await forOurOrder(orderNumber, async () => {
      // PayPal released the hold (voided, or expired past its honour period):
      // the order is cancelled and its stock hold released. `authorized` never
      // decremented on_hand, so nothing is restocked.
      await releaseAuthorizedHold(orderNumber)
    })
    return
  }

  // Every other event — approvals, refunds, disputes — is acknowledged and left
  // to the admin and the sweep.
}

/**
 * Run an order transition, tolerating an order this deployment does not know —
 * not ours, or a sandbox event against production. Nothing worth failing the
 * delivery over, the same rule the Stripe receiver follows.
 */
async function forOurOrder(orderNumber: string, work: () => Promise<void>): Promise<void> {
  try {
    await work()
  } catch (error) {
    const appError = toAppError(error)
    if (appError.code !== 'NOT_FOUND') throw error
    console.warn(`[webhook] paypal event for unknown order ${orderNumber}`)
  }
}
