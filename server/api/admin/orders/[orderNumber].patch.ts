/**
 * Process an order.
 *
 * Status changes go through the same transition machine the webhooks use, so a
 * click cannot move an order somewhere a payment event could not — including
 * backwards. Marking a cash order paid is a separate, explicitly audited action
 * rather than a status the admin can simply pick, because it asserts that money
 * changed hands.
 */
import { eq } from 'drizzle-orm'
import { z } from 'zod'
import { getRouterParam } from 'h3'
import { defineRoute } from '../../../security/handler'
import { db } from '../../../db/client'
import { orders } from '../../../db/schema'
import { orderNumberSchema, orderStatusSchema, LIMITS } from '../../../../shared/schemas'
import { ADMIN_SETTABLE } from '../../../services/orderState'
import {
  transitionOrder,
  confirmAndCapture,
  releaseAuthorizedHold,
  recordPayPalCapture,
} from '../../../services/orders'
import { isOnline } from '../../../payments'
import { closeCheckout } from '../../../payments/reconcile'
import { capturePaymentIntent, voidPaymentIntent, stripe } from '../../../payments/stripe'
import { captureAuthorization, voidAuthorization } from '../../../payments/paypal'
import { notifyOrder } from '../../../services/notify'
import { AppError, ERROR_CODES } from '../../../../shared/errors'
import { audit } from '../../../services/audit'

const bodySchema = z
  .object({
    status: z.enum(ADMIN_SETTABLE as unknown as [string, ...string[]]).optional(),
    /**
     * The status the admin was looking at when they chose. A page left open
     * while the customer paid still offers "cancel" on what is now a paid
     * order; without this the click cancelled it and put the bike back on sale.
     */
    expectedStatus: orderStatusSchema.optional(),
    /**
     * The owner's deliberate action on a held (`authorized`) order. Money moves
     * only this way for such an order: `confirm_capture` captures the hold and
     * flips it to `paid`, `cancel_release` voids the hold and cancels. A bare
     * status pick is refused while the order is held, so a cancel can never skip
     * the provider void and leave money capturable.
     */
    action: z.enum(['confirm_capture', 'cancel_release']).optional(),
    /**
     * Acknowledges that cancelling an order whose money is already taken owes the
     * customer a refund. It records intent only — no refund is ever issued here;
     * the owner refunds by hand in the provider dashboard.
     */
    acknowledgeRefund: z.literal(true).optional(),
    /** Records that cash was collected. Deliberately not a status choice. */
    markCashReceived: z.literal(true).optional(),
    trackingNumber: z.string().trim().max(120).optional(),
    carrier: z.string().trim().max(80).optional(),
    adminNotes: z.string().trim().max(LIMITS.MAX_NOTE_LENGTH).optional(),
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, 'nothing to change')

export default defineRoute({
  access: 'admin',
  rateLimit: 'standard',
  body: bodySchema,
  handler: async ({ event, body, customer }) => {
    const parsed = orderNumberSchema.safeParse(getRouterParam(event, 'orderNumber'))
    if (!parsed.success) {
      throw new AppError(ERROR_CODES.NOT_FOUND, { internal: 'malformed order number' })
    }
    const orderNumber = parsed.data

    const [before] = await db()
      .select({
        status: orders.status,
        paymentMethod: orders.paymentMethod,
        stripeSessionId: orders.stripeSessionId,
        paypalOrderId: orders.paypalOrderId,
        paypalCaptureId: orders.paypalCaptureId,
        paypalAuthorizationId: orders.paypalAuthorizationId,
      })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)

    if (!before) throw new AppError(ERROR_CODES.NOT_FOUND, { internal: `no order ${orderNumber}` })

    if (body.status && body.expectedStatus && before.status !== body.expectedStatus && before.status !== body.status) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
        messageKey: 'admin.order_changed',
        internal: `${orderNumber} is ${before.status}, the admin saw ${body.expectedStatus}`,
      })
    }

    // ── Authorize-then-capture: a held order's money moves ONLY via `action`. ──
    // 'cancelled' is in ADMIN_SETTABLE and authorized→cancelled is a valid
    // transition, so a bare status='cancelled' would DB-cancel the order WITHOUT
    // voiding the provider hold — money could still be captured afterwards.
    // Refuse it (and markCashReceived, which asserts money by hand) on a hold.
    if (before.status === 'authorized' && (body.status || body.markCashReceived)) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
        messageKey: 'admin.use_action_for_hold',
        internal: `${orderNumber} is authorized; capture or release it with action, not a status pick`,
      })
    }

    if (body.action) {
      // An action is only meaningful on a held order; anything else has no hold
      // to capture or void.
      if (before.status !== 'authorized') {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
          messageKey: 'admin.not_a_held_order',
          internal: `${orderNumber} is ${before.status}, not an authorized hold`,
        })
      }
      // The page may have been open while the hold resolved itself (the sweep
      // captured or voided it). Refuse on the same evidence a status pick uses.
      if (body.expectedStatus && before.status !== body.expectedStatus) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
          messageKey: 'admin.order_changed',
          internal: `${orderNumber} is ${before.status}, the admin saw ${body.expectedStatus}`,
        })
      }

      if (body.action === 'confirm_capture') {
        // Capture AT THE PROVIDER FIRST, then flip the DB — never move an order
        // to paid with no money behind it. A thrown capture leaves the order
        // untouched (still `authorized`), so the owner can retry.
        try {
          if (before.paymentMethod === 'stripe') {
            const piId = await resolveStripePaymentIntentId(before.stripeSessionId)
            const { status } = await capturePaymentIntent(piId, `capture:${orderNumber}`)
            if (status !== 'succeeded') throw new Error(`Stripe capture returned status '${status}'`)
          } else {
            const result = await captureAuthorization(before.paypalAuthorizationId!)
            // The capture id is the money reference; record it before the flip,
            // even when the status below ends up refusing.
            if (result.captureId) await recordPayPalCapture(orderNumber, result.captureId)
            const captured =
              result.captureStatus === 'COMPLETED' ||
              result.authorizationStatus === 'CAPTURED' ||
              result.authorizationStatus === 'PARTIALLY_CAPTURED'
            if (!captured) {
              throw new Error(
                `PayPal capture not complete (capture=${result.captureStatus}, auth=${result.authorizationStatus})`
              )
            }
          }
        } catch (error) {
          throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
            messageKey: 'admin.capture_failed',
            internal: String(error),
          })
        }

        // Provider money taken. Now the stock+state half. This is the
        // authoritative paid moment: the later provider webhook calls
        // confirmAndCapture again, finds the order already paid (expectFrom
        // 'authorized'), no-ops, and does not notify a second time.
        const moved = await confirmAndCapture(orderNumber)
        if (moved.changed) await notifyOrder(orderNumber, 'paid')
        await audit({
          action: 'order.capture_confirmed',
          actorType: 'admin',
          actorId: customer!.email,
          resourceType: 'order',
          resourceId: orderNumber,
          before: { status: 'authorized' },
          after: { status: 'paid' },
          metadata: { changed: moved.changed, provider: before.paymentMethod },
        })
      } else {
        // cancel_release: VOID AT THE PROVIDER FIRST, then flip the DB. A thrown
        // void (e.g. the hold was captured a moment ago) leaves the order
        // `authorized` — never free stock on an order that might be captured.
        try {
          if (before.paymentMethod === 'stripe') {
            const piId = await resolveStripePaymentIntentId(before.stripeSessionId)
            await voidPaymentIntent(piId, `void:${orderNumber}`)
          } else {
            await voidAuthorization(before.paypalAuthorizationId!)
          }
        } catch (error) {
          throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
            messageKey: 'admin.void_failed',
            internal: String(error),
          })
        }

        // Hold voided. Release the stock+promo hold; nothing is restocked
        // because `authorized` never decremented on_hand.
        await releaseAuthorizedHold(orderNumber)
        await audit({
          action: 'order.hold_released',
          actorType: 'admin',
          actorId: customer!.email,
          resourceType: 'order',
          resourceId: orderNumber,
          before: { status: 'authorized' },
          after: { status: 'cancelled' },
        })
      }
    }

    // Cancelling an order whose money is already taken owes the customer a
    // refund. We never issue it — the flag only records that the owner will, by
    // hand, in the provider dashboard.
    const refundOwed =
      body.status === 'cancelled' && (before.status === 'paid' || before.status === 'processing')
    if (refundOwed && body.acknowledgeRefund !== true) {
      throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
        messageKey: 'admin.refund_acknowledgement_required',
        internal: `cancelling ${orderNumber} from ${before.status} owes a refund; acknowledgeRefund required`,
      })
    }

    const closingPayment =
      body.status === 'cancelled' && before.status === 'awaiting_payment' && isOnline(before.paymentMethod)
    if (closingPayment) {
      // The customer may still be paying. Close the payment first and cancel
      // only on a positive "nothing is coming" — the same answer the sweep
      // waits for — or the money lands on a cancelled order.
      const state = await closeCheckout({
        orderNumber,
        paymentMethod: before.paymentMethod,
        stripeSessionId: before.stripeSessionId,
        paypalOrderId: before.paypalOrderId,
        paypalCaptureId: before.paypalCaptureId,
      })
      if (state !== 'unpaid') {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
          messageKey: `admin.cancel_refused_${state}`,
          internal: `${orderNumber} not cancelled: the payment provider reports ${state}`,
        })
      }
    }

    if (body.markCashReceived) {
      if (isOnline(before.paymentMethod)) {
        // An online order — Stripe, or the temporary PayPal bridge — is paid
        // when the provider says so. Letting an admin assert it by hand would
        // make the audit trail a matter of opinion.
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
          internal: 'an online order cannot be marked paid by hand',
        })
      }
      const result = await transitionOrder(orderNumber, 'paid', { expectFrom: 'awaiting_payment' })
      await audit({
        action: 'order.cash_received',
        actorType: 'admin',
        actorId: customer!.email,
        resourceType: 'order',
        resourceId: orderNumber,
        before: { status: before.status },
        after: { status: 'paid' },
        metadata: { changed: result.changed, paymentMethod: before.paymentMethod },
      })
    }

    if (body.status) {
      // Bound to what was checked: the status the admin saw, or — when the
      // payment was just closed — the awaiting_payment the provider was asked
      // about. Anything that moved the order in between wins, and is said.
      const expectFrom = body.expectedStatus ?? (closingPayment ? 'awaiting_payment' : undefined)
      const result = await transitionOrder(orderNumber, body.status as never, expectFrom ? { expectFrom } : {})
      if (!result.changed && result.from !== body.status) {
        throw new AppError(ERROR_CODES.INVALID_STATE_TRANSITION, {
          messageKey: 'admin.order_changed',
          internal: `${orderNumber} moved to ${result.from} before it could become ${body.status}`,
        })
      }
      if (closingPayment && result.changed) await closeReplacementSession(orderNumber, before.stripeSessionId)
      await audit({
        action: 'order.status_change',
        actorType: 'admin',
        actorId: customer!.email,
        resourceType: 'order',
        resourceId: orderNumber,
        before: { status: result.from },
        after: { status: body.status },
        metadata: { changed: result.changed },
      })
      if (refundOwed) {
        // A second, deliberate line: this cancellation leaves money with the
        // provider that the owner must refund by hand.
        await audit({
          action: 'order.cancelled_refund_owed',
          actorType: 'admin',
          actorId: customer!.email,
          resourceType: 'order',
          resourceId: orderNumber,
          metadata: { prior: before.status },
        })
      }
    }

    // Tracking and notes are plain edits; they assert nothing about money and
    // are not part of the state machine.
    const edits: Record<string, string | Date | null> = {}
    if (body.trackingNumber !== undefined) edits.trackingNumber = body.trackingNumber || null
    if (body.carrier !== undefined) edits.carrier = body.carrier || null
    if (body.adminNotes !== undefined) edits.adminNotes = body.adminNotes || null

    if (Object.keys(edits).length > 0) {
      edits.updatedAt = new Date()
      await db().update(orders).set(edits).where(eq(orders.orderNumber, orderNumber))
    }

    const [after] = await db()
      .select({
        orderNumber: orders.orderNumber,
        status: orders.status,
        trackingNumber: orders.trackingNumber,
        carrier: orders.carrier,
        adminNotes: orders.adminNotes,
      })
      .from(orders)
      .where(eq(orders.orderNumber, orderNumber))
      .limit(1)

    return after
  },
})

/**
 * Resolve the Stripe PaymentIntent id behind an order's Checkout Session.
 *
 * The adapter acts on a PaymentIntent id, not an order; a manual-capture session
 * carries one once Stripe creates it. A session that is missing, or whose intent
 * Stripe has not attached, cannot be captured or voided — the caller turns the
 * thrown failure into the right message (capture_failed / void_failed).
 */
async function resolveStripePaymentIntentId(sessionId: string | null): Promise<string> {
  if (!sessionId) throw new Error('order has no Stripe session to resolve a PaymentIntent from')
  const session = await stripe().checkout.sessions.retrieve(sessionId, { expand: ['payment_intent'] })
  const intent = session.payment_intent
  if (!intent) throw new Error(`Stripe session ${sessionId} has no PaymentIntent`)
  return typeof intent === 'string' ? intent : intent.id
}

/**
 * A checkout replay running at the same moment can attach a fresh Checkout
 * Session after the old one was expired and before the cancel landed. The
 * order is cancelled now, so that session is shut as well; money that reached
 * it in between is reported by the webhook as a payment on a closed order.
 */
async function closeReplacementSession(orderNumber: string, closed: string | null): Promise<void> {
  const [now] = await db()
    .select({ stripeSessionId: orders.stripeSessionId, paymentMethod: orders.paymentMethod })
    .from(orders)
    .where(eq(orders.orderNumber, orderNumber))
    .limit(1)
  if (!now?.stripeSessionId || now.stripeSessionId === closed) return
  await closeCheckout({
    orderNumber,
    paymentMethod: now.paymentMethod,
    stripeSessionId: now.stripeSessionId,
    paypalOrderId: null,
    paypalCaptureId: null,
  })
}
