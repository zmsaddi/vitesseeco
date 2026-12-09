/**
 * The work nobody triggers.
 *
 * Everything here exists because a hold that is never released is a product
 * that quietly stops being sellable. A reservation carries an expiry precisely
 * so it cannot strand stock — but an expiry is only a promise until something
 * acts on it, and until this ran, nothing did.
 *
 * Three independent paths release a hold: the payment webhook, an admin
 * cancelling, and this sweep. That redundancy is the point. A webhook that
 * never arrives must not cost the shop a bike.
 *
 * Every step is bounded and idempotent, so a run that overlaps the previous one
 * does no harm and a failure part-way through loses nothing.
 *
 * Reads go through a `SqlExecutor` rather than through the module's own
 * connection, for exactly the reason that type exists: a service that opens a
 * connection to a hardwired URL cannot be pointed at a test database, and a
 * service that cannot be pointed at a test database is one whose tests never
 * ran. This project has learned that three times already.
 */
import { sql } from 'drizzle-orm'
import { db, queryRows, withTransaction, type SqlExecutor, type TransactionRunner } from '../db/client'
import { AUTH_HOLD_TTL_CARD_MS, AUTH_HOLD_TTL_PAYPAL_MS, expireStaleReservations } from './stock'
import { confirmAndCapture, releaseAuthorizedHold, transitionOrder } from './orders'
import {
  providerPaymentState,
  settleExpiredAuthorization,
  type AuthorizationSettler,
  type PaymentProbe,
} from '../payments/reconcile'
import { audit } from './audit'
import { notifyOrder } from './notify'
import { pruneExpiredSessions } from '../security/session'

/**
 * How long an unpaid online order may hold its stock.
 *
 * Long enough that a customer wrestling with 3-D Secure on a bad connection is
 * not robbed of their basket, short enough that a browser closed at the payment
 * form does not hold the last bike overnight.
 */
const UNPAID_ORDER_TTL_MINUTES = 60

/** Telemetry is kept long enough to answer a question, not indefinitely. */
const EVENT_RETENTION_DAYS = 90
const WEBHOOK_RETENTION_DAYS = 30

/** Bounded, so one run cannot become an unbounded delete on a busy table. */
const PRUNE_LIMIT = 5000

export interface MaintenanceReport {
  reservationsExpired: number
  ordersCancelled: string[]
  /** Looked abandoned here, but the provider says the customer paid. */
  ordersReconciledPaid: string[]
  /** Left for a later run: money still travelling, or the provider unreachable. */
  ordersDeferred: string[]
  /** `authorized` orders whose window lapsed: authorization voided, stock hold released. */
  authorizationsVoided: string[]
  rateLimitsPruned: number
  sessionsPruned: number
  eventsPruned: number
  webhooksPruned: number
}

/**
 * Cancel online orders that were never paid, and give their stock back.
 *
 * Cash orders are deliberately untouched: they are agreed sales awaiting a
 * driver, not abandoned baskets, and cancelling one because nobody clicked
 * anything would delete real work.
 *
 * "Never paid" is the provider's answer, not ours. Each stale order is checked
 * with Stripe (or against its PayPal capture) first: one that was paid is moved
 * to paid — its webhook was lost — and one whose money is still travelling, or
 * whose provider could not be reached, is left for the next run. Only a
 * confirmed "nothing is coming" cancels.
 */
async function cancelAbandonedOrders(
  executor: SqlExecutor,
  runTransaction: TransactionRunner,
  probe: PaymentProbe
): Promise<{ cancelled: string[]; reconciled: string[]; deferred: string[] }> {
  const stale = await queryRows<{
    order_number: string
    payment_method: string
    stripe_session_id: string | null
    paypal_order_id: string | null
    paypal_capture_id: string | null
  }>(
    executor,
    sql`
      SELECT order_number, payment_method, stripe_session_id, paypal_order_id, paypal_capture_id
        FROM orders
       WHERE status = 'awaiting_payment'
         AND payment_method IN ('stripe', 'paypal')
         AND paid_at IS NULL
         AND created_at < NOW() - (${UNPAID_ORDER_TTL_MINUTES} || ' minutes')::interval
       ORDER BY created_at
       LIMIT 100
    `
  )

  const cancelled: string[] = []
  const reconciled: string[] = []
  const deferred: string[] = []
  for (const row of stale) {
    const state = await probe({
      orderNumber: row.order_number,
      paymentMethod: row.payment_method,
      stripeSessionId: row.stripe_session_id,
      paypalOrderId: row.paypal_order_id,
      paypalCaptureId: row.paypal_capture_id,
    })

    if (state === 'pending' || state === 'unknown') {
      deferred.push(row.order_number)
      continue
    }

    // One transaction each. A single bad row must not roll the sweep back and
    // leave every other order still holding stock.
    try {
      if (state === 'paid') {
        const moved = await transitionOrder(row.order_number, 'paid', { expectFrom: 'awaiting_payment', runTransaction })
        if (moved.changed) {
          reconciled.push(row.order_number)
          await audit({
            action: 'order.reconciled_paid',
            actorType: 'system',
            resourceType: 'order',
            resourceId: row.order_number,
            metadata: { reason: 'provider reports paid; the payment event never landed' },
          })
          // Money nobody announced: its webhook never landed, so this is the
          // first the owner hears of it.
          await notifyOrder(row.order_number, 'paid')
        }
        continue
      }

      const result = await transitionOrder(row.order_number, 'cancelled', {
        expectFrom: 'awaiting_payment',
        runTransaction,
      })
      if (result.changed) {
        cancelled.push(row.order_number)
        await audit({
          action: 'order.abandoned_cancelled',
          actorType: 'system',
          resourceType: 'order',
          resourceId: row.order_number,
          metadata: { afterMinutes: UNPAID_ORDER_TTL_MINUTES },
        })
      }
    } catch (error) {
      // A payment landing at this exact moment makes the transition a no-op
      // rather than a conflict, which is the behaviour we want. Anything else
      // is worth seeing, without stopping the sweep.
      console.warn(`[maintenance] could not settle ${row.order_number}`, error)
    }
  }
  return { cancelled, reconciled, deferred }
}

/**
 * Void authorizations the owner never acted on, and give their stock back.
 *
 * A manual-capture order sits in `authorized` with the customer's money held at
 * the provider and the shop's stock held on our side, waiting for the owner to
 * capture or cancel. If the owner forgets, the provider's window lapses (a card
 * hold ~7 days, PayPal ~3) and the provider releases the money anyway — but our
 * stock would stay held forever. That is the stranded-inventory failure this
 * whole file exists to prevent, one state further on.
 *
 * Only orders past their own window are selected, by payment method, and only
 * on `authorized_at` — the moment the hold was placed. The provider is read
 * first (settle): one it reports captured is reconciled to `paid`, its capture
 * event having never landed; otherwise the authorization is voided and the hold
 * released. "Could not find out" is never read as "release": it defers, exactly
 * as the abandoned sweep defers an unreadable payment.
 *
 * One transaction per row, so a single bad order never rolls the sweep back and
 * leaves every other authorization still holding stock.
 */
async function voidExpiredAuthorizations(
  executor: SqlExecutor,
  runTransaction: TransactionRunner,
  settle: AuthorizationSettler = settleExpiredAuthorization
): Promise<{ voided: string[]; reconciled: string[]; deferred: string[] }> {
  const cardThreshold = new Date(Date.now() - AUTH_HOLD_TTL_CARD_MS)
  const paypalThreshold = new Date(Date.now() - AUTH_HOLD_TTL_PAYPAL_MS)

  const expired = await queryRows<{
    order_number: string
    payment_method: string
    stripe_session_id: string | null
    paypal_authorization_id: string | null
  }>(
    executor,
    sql`
      SELECT order_number, payment_method, stripe_session_id, paypal_authorization_id
        FROM orders
       WHERE status = 'authorized'
         AND authorized_at IS NOT NULL
         AND ( (payment_method = 'paypal' AND authorized_at < ${paypalThreshold})
            OR (payment_method = 'stripe' AND authorized_at < ${cardThreshold}) )
       ORDER BY authorized_at
       LIMIT 100
    `
  )

  const voided: string[] = []
  const reconciled: string[] = []
  const deferred: string[] = []
  for (const row of expired) {
    const outcome = await settle({
      orderNumber: row.order_number,
      paymentMethod: row.payment_method,
      stripeSessionId: row.stripe_session_id,
      paypalAuthorizationId: row.paypal_authorization_id,
    })

    if (outcome === 'defer') {
      deferred.push(row.order_number)
      continue
    }

    try {
      if (outcome === 'reconcile_paid') {
        const moved = await confirmAndCapture(row.order_number, { runTransaction })
        if (moved.changed) {
          reconciled.push(row.order_number)
          await audit({
            action: 'order.reconciled_paid',
            actorType: 'system',
            resourceType: 'order',
            resourceId: row.order_number,
            metadata: { reason: 'authorization captured; the payment event never landed' },
          })
          // Money nobody announced: its capture event never landed, so this is
          // the first the owner hears of it.
          await notifyOrder(row.order_number, 'paid')
        }
        continue
      }

      // outcome === 'released': the provider's authorization is confirmed gone.
      const released = await releaseAuthorizedHold(row.order_number, { runTransaction })
      if (released.changed) {
        voided.push(row.order_number)
        await audit({
          action: 'order.authorization_voided',
          actorType: 'system',
          resourceType: 'order',
          resourceId: row.order_number,
          metadata: { standing: 'expired' },
        })
      }
    } catch (error) {
      console.warn(`[maintenance] could not settle authorization ${row.order_number}`, error)
    }
  }
  return { voided, reconciled, deferred }
}

export async function runMaintenance(
  runTransaction: TransactionRunner = withTransaction,
  executor?: SqlExecutor,
  probe: PaymentProbe = providerPaymentState,
  authProbe: AuthorizationSettler = settleExpiredAuthorization
): Promise<MaintenanceReport> {
  const reader = executor ?? db()

  const reservationsExpired = await runTransaction((tx) => expireStaleReservations(tx))
  const settled = await cancelAbandonedOrders(reader, runTransaction, probe)
  const authSettled = await voidExpiredAuthorizations(reader, runTransaction, authProbe)

  // Expired sessions were never pruned by anything: the function existed, was
  // exported, was named in the cron route's own description, and had no caller.
  // The table grew for the lifetime of the shop.
  const sessionsPruned = await pruneExpiredSessions(reader, PRUNE_LIMIT)

  // A rate-limit window that has closed is a row nobody will read again.
  const prunedLimits = await queryRows<{ bucket: string }>(
    reader,
    sql`DELETE FROM rate_limits WHERE expires_at < NOW() RETURNING bucket`
  )

  const prunedEvents = await queryRows<{ id: string }>(
    reader,
    sql`
      DELETE FROM events
       WHERE ctid IN (
         SELECT ctid FROM events
          WHERE created_at < NOW() - (${EVENT_RETENTION_DAYS} || ' days')::interval
          LIMIT ${PRUNE_LIMIT}
       )
      RETURNING id
    `
  )

  // Webhook rows exist to make a redelivery a no-op. Once the provider will no
  // longer redeliver, they are only a record of traffic.
  const prunedWebhooks = await queryRows<{ id: string }>(
    reader,
    sql`
      DELETE FROM webhook_events
       WHERE ctid IN (
         SELECT ctid FROM webhook_events
          WHERE received_at < NOW() - (${WEBHOOK_RETENTION_DAYS} || ' days')::interval
          LIMIT ${PRUNE_LIMIT}
       )
      RETURNING id
    `
  )

  return {
    reservationsExpired,
    ordersCancelled: settled.cancelled,
    ordersReconciledPaid: [...settled.reconciled, ...authSettled.reconciled],
    ordersDeferred: [...settled.deferred, ...authSettled.deferred],
    authorizationsVoided: authSettled.voided,
    rateLimitsPruned: prunedLimits.length,
    sessionsPruned,
    eventsPruned: prunedEvents.length,
    webhooksPruned: prunedWebhooks.length,
  }
}

export const MAINTENANCE_CONSTANTS = {
  UNPAID_ORDER_TTL_MINUTES,
  EVENT_RETENTION_DAYS,
  WEBHOOK_RETENTION_DAYS,
} as const
