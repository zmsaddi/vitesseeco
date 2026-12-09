/**
 * The admin confirm-capture / cancel-release API, driven over HTTP against a
 * real database.
 *
 * The owner's two deliberate actions on a held (`authorized`) order:
 *  - confirm_capture — capture the money at the provider, then flip to `paid`;
 *  - cancel_release  — void the hold at the provider, then flip to `cancelled`.
 * Plus the refund-owed guard: cancelling an order whose money is already taken
 * requires an explicit acknowledgement and is audited as owing a refund. No
 * money ever moves on the owner's behalf — the route never issues a refund.
 *
 * Only what lives at Stripe/PayPal is stubbed (capture/void and the session
 * lookup) and the owner notification; the route wrapper, the order and stock
 * services and PostgreSQL are the real ones. Money and provider ids come from
 * the order row, never the request body.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createRouter, toNodeListener } from 'h3'
import { sql } from 'drizzle-orm'
import { createSessionToken } from '../../server/security/crypto'
import { closePool, hasDatabase, inTransaction, resetDatabase, schema, seedOrder, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'
const ADMIN_EMAIL = 'owner@vitesse-eco.fr'

/** Stripe, as the admin route uses it: a session → PaymentIntent lookup, then capture/void. */
const stripeDouble = vi.hoisted(() => ({
  /** What checkout.sessions.retrieve(...).payment_intent resolves to. */
  paymentIntent: 'pi_TEST' as string | { id: string } | null,
  /** The status capturePaymentIntent returns. */
  captureStatus: 'succeeded' as string,
  captureThrows: false,
  voidThrows: false,
  captured: [] as string[],
  voided: [] as string[],
}))

/** PayPal, as the admin route uses it: capture / void an authorization. */
const paypalDouble = vi.hoisted(() => ({
  capture: {
    captureId: 'CAP-1' as string | null,
    captureStatus: 'COMPLETED' as string | null,
    authorizationStatus: 'CAPTURED' as string | null,
  },
  captureThrows: false,
  voidThrows: false,
  captured: [] as string[],
  voided: [] as string[],
}))

/** The owner notification, so the authoritative "paid" moment can be counted. */
const notifyDouble = vi.hoisted(() => ({ calls: [] as Array<{ orderNumber: string; event: string }> }))

vi.mock('../../server/payments/stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/payments/stripe')>()),
  stripe: () => ({
    checkout: {
      sessions: {
        retrieve: async () => ({ payment_intent: stripeDouble.paymentIntent }),
      },
    },
  }),
  capturePaymentIntent: async (paymentIntentId: string) => {
    if (stripeDouble.captureThrows) throw new Error('stripe capture exploded')
    stripeDouble.captured.push(paymentIntentId)
    return { status: stripeDouble.captureStatus }
  },
  voidPaymentIntent: async (paymentIntentId: string) => {
    if (stripeDouble.voidThrows) throw new Error('stripe void exploded (already captured)')
    stripeDouble.voided.push(paymentIntentId)
    return { status: 'canceled' }
  },
}))

vi.mock('../../server/payments/paypal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/payments/paypal')>()),
  captureAuthorization: async (authorizationId: string) => {
    if (paypalDouble.captureThrows) throw new Error('paypal capture exploded')
    paypalDouble.captured.push(authorizationId)
    return {
      status: 'COMPLETED',
      invoiceId: null,
      amountValue: '950.00',
      currency: 'EUR',
      captureId: paypalDouble.capture.captureId,
      captureStatus: paypalDouble.capture.captureStatus,
      authorizationId,
      authorizationStatus: paypalDouble.capture.authorizationStatus,
      createTime: null,
      updateTime: null,
    }
  },
  voidAuthorization: async (authorizationId: string) => {
    if (paypalDouble.voidThrows) throw new Error('paypal void exploded (already captured)')
    paypalDouble.voided.push(authorizationId)
  },
}))

vi.mock('../../server/services/notify', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/services/notify')>()),
  notifyOrder: async (orderNumber: string, event: string) => {
    notifyDouble.calls.push({ orderNumber, event })
  },
}))

const { default: patchOrder } = await import('../../server/api/admin/orders/[orderNumber].patch')
const { markOrderAuthorized, confirmAndCapture } = await import('../../server/services/orders')
const { reserveStock } = await import('../../server/services/stock')

let server: Server
let base = ''
let cookie = ''

async function patch(orderNumber: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}/api/admin/orders/${orderNumber}`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json', cookie },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> }
}

/** Seed a verified admin customer and a live session; return its cookie header. */
async function adminCookie(): Promise<string> {
  const [row] = await testDb()
    .insert(schema.customers)
    .values({
      email: ADMIN_EMAIL,
      firstName: 'Owner',
      lastName: 'VitesseEco',
      locale: 'fr',
      emailVerifiedAt: new Date(),
    })
    .returning({ id: schema.customers.id })
  const { token, tokenHash } = createSessionToken()
  await testDb().insert(schema.sessions).values({
    customerId: row!.id,
    tokenHash,
    expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
  })
  return `vs_session=${token}`
}

async function numberOf(orderId: string): Promise<string> {
  const [row] = await testDb()
    .select({ orderNumber: schema.orders.orderNumber })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  return row!.orderNumber
}

/** An `authorized` Stripe order holding one bike, a card hold live, a session attached. */
async function stripeAuthorizedOrder() {
  const orderId = await seedOrder({ status: 'awaiting_payment', paymentMethod: 'stripe' })
  const orderNumber = await numberOf(orderId)
  await testDb().execute(sql`UPDATE orders SET stripe_session_id = ${`cs_${orderNumber}`} WHERE id = ${orderId}`)
  await testDb().insert(schema.orderItems).values({
    orderId,
    productId: BIKE,
    sku: BIKE,
    nameSnapshot: 'V20 Pro — Noir',
    unitPriceCents: 95000,
    quantity: 1,
    lineTotalCents: 95000,
  })
  await inTransaction((tx) => reserveStock(tx, orderId, [{ productId: BIKE, quantity: 1 }]))
  await markOrderAuthorized(orderNumber, { window: 'card' })
  return { orderId, orderNumber }
}

/** An `authorized` PayPal order holding one bike, a PayPal authorization recorded. */
async function paypalAuthorizedOrder() {
  const orderId = await seedOrder({ status: 'awaiting_payment', paymentMethod: 'paypal' })
  const orderNumber = await numberOf(orderId)
  await testDb().execute(sql`UPDATE orders SET paypal_order_id = ${`PP-${orderNumber}`} WHERE id = ${orderId}`)
  await testDb().insert(schema.orderItems).values({
    orderId,
    productId: BIKE,
    sku: BIKE,
    nameSnapshot: 'V20 Pro — Noir',
    unitPriceCents: 95000,
    quantity: 1,
    lineTotalCents: 95000,
  })
  await inTransaction((tx) => reserveStock(tx, orderId, [{ productId: BIKE, quantity: 1 }]))
  await markOrderAuthorized(orderNumber, { window: 'paypal' })
  await testDb().execute(sql`UPDATE orders SET paypal_authorization_id = 'AUTH-1' WHERE id = ${orderId}`)
  return { orderId, orderNumber }
}

/** A `paid` Stripe order whose stock was actually consumed (so a cancel can restock). */
async function stripePaidOrder() {
  const order = await stripeAuthorizedOrder()
  await confirmAndCapture(order.orderNumber)
  return order
}

async function stateOf(orderId: string) {
  const [row] = await testDb()
    .select({ status: schema.orders.status, captureId: schema.orders.paypalCaptureId })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  return row!
}

async function onHand(): Promise<number> {
  const [row] = await testDb()
    .select({ onHand: schema.inventory.onHand })
    .from(schema.inventory)
    .where(sql`${schema.inventory.productId} = ${BIKE}`)
  return row!.onHand
}

async function liveHolds(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM stock_reservations WHERE order_id = ${orderId} AND settled_at IS NULL AND expires_at > now()`
  )
  return Number(rows.rows[0]?.n)
}

async function auditActions(orderNumber: string): Promise<string[]> {
  const rows = await testDb()
    .select({ action: schema.auditLog.action })
    .from(schema.auditLog)
    .where(sql`${schema.auditLog.resourceId} = ${orderNumber}`)
  return rows.map((r) => r.action)
}

describe.skipIf(!hasDatabase)('the admin confirm-capture / cancel-release API', () => {
  beforeAll(async () => {
    const router = createRouter().patch('/api/admin/orders/:orderNumber', patchOrder)
    const app = createApp()
    app.use(router)
    server = createServer(toNodeListener(app))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
    process.env.ADMIN_EMAILS = ADMIN_EMAIL
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedProduct(BIKE, 1)
    stripeDouble.paymentIntent = 'pi_TEST'
    stripeDouble.captureStatus = 'succeeded'
    stripeDouble.captureThrows = false
    stripeDouble.voidThrows = false
    stripeDouble.captured.length = 0
    stripeDouble.voided.length = 0
    paypalDouble.capture = { captureId: 'CAP-1', captureStatus: 'COMPLETED', authorizationStatus: 'CAPTURED' }
    paypalDouble.captureThrows = false
    paypalDouble.voidThrows = false
    paypalDouble.captured.length = 0
    paypalDouble.voided.length = 0
    notifyDouble.calls.length = 0
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    cookie = await adminCookie()
  })

  it('confirm_capture: captures at Stripe then moves the order to paid, consuming stock', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()
    expect(await onHand()).toBe(1) // authorized never decrements on_hand

    const response = await patch(orderNumber, { action: 'confirm_capture' })

    expect(response.status).toBe(200)
    expect((await stateOf(orderId)).status).toBe('paid')
    expect(stripeDouble.captured).toEqual(['pi_TEST'])
    expect(await onHand()).toBe(0) // the hold was consumed on the flip to paid
    expect(await auditActions(orderNumber)).toContain('order.capture_confirmed')
    expect(notifyDouble.calls).toEqual([{ orderNumber, event: 'paid' }])
  })

  it('confirm_capture: a non-succeeded capture leaves the order authorized and surfaces admin.capture_failed', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()
    stripeDouble.captureStatus = 'requires_capture'

    const response = await patch(orderNumber, { action: 'confirm_capture' })

    expect(response.status).toBe(502)
    expect(response.body.data?.messageKey).toBe('admin.capture_failed')
    expect((await stateOf(orderId)).status).toBe('authorized')
    expect(await onHand()).toBe(1)
    expect(notifyDouble.calls).toEqual([])
    expect(await auditActions(orderNumber)).not.toContain('order.capture_confirmed')
  })

  it('confirm_capture: a thrown capture leaves the order authorized and surfaces admin.capture_failed', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()
    stripeDouble.captureThrows = true

    const response = await patch(orderNumber, { action: 'confirm_capture' })

    expect(response.status).toBe(502)
    expect(response.body.data?.messageKey).toBe('admin.capture_failed')
    expect((await stateOf(orderId)).status).toBe('authorized')
  })

  it('cancel_release: voids the resolved PaymentIntent, cancels, releases the hold, owes no refund', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()

    const response = await patch(orderNumber, { action: 'cancel_release' })

    expect(response.status).toBe(200)
    expect(stripeDouble.voided).toEqual(['pi_TEST'])
    expect((await stateOf(orderId)).status).toBe('cancelled')
    expect(await liveHolds(orderId)).toBe(0)
    expect(await onHand()).toBe(1) // authorized never decremented, nothing to restock
    const actions = await auditActions(orderNumber)
    expect(actions).toContain('order.hold_released')
    expect(actions).not.toContain('order.cancelled_refund_owed')
  })

  it('cancel_release: a thrown void (hold already captured) keeps the order authorized', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()
    stripeDouble.voidThrows = true

    const response = await patch(orderNumber, { action: 'cancel_release' })

    expect(response.status).toBe(502)
    expect(response.body.data?.messageKey).toBe('admin.void_failed')
    expect((await stateOf(orderId)).status).toBe('authorized')
    expect(await liveHolds(orderId)).toBeGreaterThan(0)
  })

  it('confirm_capture (PayPal): a COMPLETED capture pays the order and records the capture id', async () => {
    const { orderId, orderNumber } = await paypalAuthorizedOrder()

    const response = await patch(orderNumber, { action: 'confirm_capture' })

    expect(response.status).toBe(200)
    expect(paypalDouble.captured).toEqual(['AUTH-1'])
    const after = await stateOf(orderId)
    expect(after.status).toBe('paid')
    expect(after.captureId).toBe('CAP-1') // recordPayPalCapture ran
    expect(await onHand()).toBe(0)
    expect(notifyDouble.calls).toEqual([{ orderNumber, event: 'paid' }])
  })

  it('refund guard: cancelling a paid order needs acknowledgeRefund; with it, restocks and audits the debt', async () => {
    const paid = await stripePaidOrder()
    expect(await onHand()).toBe(0)

    const refused = await patch(paid.orderNumber, { status: 'cancelled' })
    expect(refused.status).toBe(409)
    expect(refused.body.data?.messageKey).toBe('admin.refund_acknowledgement_required')
    expect((await stateOf(paid.orderId)).status).toBe('paid')

    const allowed = await patch(paid.orderNumber, { status: 'cancelled', acknowledgeRefund: true })
    expect(allowed.status).toBe(200)
    expect((await stateOf(paid.orderId)).status).toBe('cancelled')
    expect(await onHand()).toBe(1) // a paid, decremented order restocks on cancel
    expect(await auditActions(paid.orderNumber)).toContain('order.cancelled_refund_owed')
  })

  it('refuses a bare status pick on a held order with admin.use_action_for_hold, touching no provider', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()

    const response = await patch(orderNumber, { status: 'cancelled' })

    expect(response.status).toBe(409)
    expect(response.body.data?.messageKey).toBe('admin.use_action_for_hold')
    expect((await stateOf(orderId)).status).toBe('authorized')
    expect(stripeDouble.voided).toEqual([]) // the provider hold was never touched
  })

  it('refuses an action on an order that is not a held order with admin.not_a_held_order', async () => {
    const paid = await stripePaidOrder()

    const response = await patch(paid.orderNumber, { action: 'confirm_capture' })

    expect(response.status).toBe(409)
    expect(response.body.data?.messageKey).toBe('admin.not_a_held_order')
    expect(stripeDouble.captured).toEqual([])
  })

  it('is idempotent with the succeeded webhook: capture + a later confirmAndCapture pays once, consumes once', async () => {
    const { orderId, orderNumber } = await stripeAuthorizedOrder()

    const response = await patch(orderNumber, { action: 'confirm_capture' })
    expect(response.status).toBe(200)
    expect(await onHand()).toBe(0)
    expect(notifyDouble.calls).toHaveLength(1)

    // The Stripe payment_intent.succeeded webhook arrives and calls confirmAndCapture
    // again — it finds the order already paid (expectFrom 'authorized'), no-ops.
    const replay = await confirmAndCapture(orderNumber)
    expect(replay.changed).toBe(false)
    expect((await stateOf(orderId)).status).toBe('paid')
    expect(await onHand()).toBe(0) // consumed exactly once
    expect(notifyDouble.calls).toHaveLength(1) // notified exactly once
  })
})
