/**
 * The PayPal authorize-then-capture bridge, driven over HTTP against a real
 * database: the approve route that places an authorization and moves the order
 * to `authorized`, and the safety-net webhook that captures, authorizes or
 * voids from PayPal's own events.
 *
 * Only what lives at PayPal is stubbed (authorize/void and the webhook
 * signature check); the route wrapper, the order and stock services and
 * PostgreSQL are the real ones. Money comes from the order row, never the
 * browser, and the invoice+amount anti-tamper checks are kept from the
 * capture-now bridge.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createRouter, toNodeListener } from 'h3'
import { sql } from 'drizzle-orm'
import { closePool, hasDatabase, inTransaction, resetDatabase, schema, seedOrder, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'
const DAY_MS = 24 * 60 * 60 * 1000

/** PayPal, as the approve route and the webhook use it. */
const paypalDouble = vi.hoisted(() => ({
  // What authorizePayPalOrder returns; invoiceId is derived from the order id so
  // it matches by construction unless a test tampers with it.
  auth: {
    authorizationId: 'AUTH-1',
    authorizationStatus: 'CREATED' as string | null,
    amountValue: '950.00',
    currency: 'EUR' as string | null,
    status: 'COMPLETED',
    invoiceOverride: null as string | null,
  },
  voided: [] as string[],
}))

vi.mock('../../server/payments/paypal', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/payments/paypal')>()),
  paypalConfigured: () => true,
  verifyPayPalWebhook: async () => true,
  authorizePayPalOrder: async (paypalOrderId: string) => ({
    status: paypalDouble.auth.status,
    invoiceId: paypalDouble.auth.invoiceOverride ?? paypalOrderId.replace(/^PP-/, ''),
    amountValue: paypalDouble.auth.amountValue,
    currency: paypalDouble.auth.currency,
    captureId: null,
    captureStatus: null,
    authorizationId: paypalDouble.auth.authorizationId,
    authorizationStatus: paypalDouble.auth.authorizationStatus,
    createTime: null,
    updateTime: null,
  }),
  voidAuthorization: async (authorizationId: string) => {
    paypalDouble.voided.push(authorizationId)
  },
}))

const { default: approve } = await import('../../server/api/checkout/paypal-capture.post')
const { default: webhookHandler } = await import('../../server/api/webhooks/paypal.post')
const { markOrderAuthorized } = await import('../../server/services/orders')
const { reserveStock } = await import('../../server/services/stock')

let server: Server
let base = ''

async function post(path: string, body: unknown): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> }
}

function paypalEvent(eventType: string, resource: unknown, id = crypto.randomUUID()): string {
  return JSON.stringify({ id, event_type: eventType, resource })
}

async function webhook(rawBody: string): Promise<{ status: number; body: Record<string, any> }> {
  const response = await fetch(`${base}/api/webhooks/paypal`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: rawBody,
  })
  return { status: response.status, body: (await response.json().catch(() => ({}))) as Record<string, any> }
}

/** An awaiting_payment PayPal order holding one bike, its PayPal id carrying its number. */
async function paypalOrder() {
  const orderId = await seedOrder({ status: 'awaiting_payment', paymentMethod: 'paypal' })
  const [row] = await testDb()
    .select({ orderNumber: schema.orders.orderNumber })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  const orderNumber = row!.orderNumber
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
  return { orderId, orderNumber }
}

/** paypalOrder already moved to `authorized` with its 3-day hold, as approval leaves it. */
async function authorizedOrder() {
  const order = await paypalOrder()
  await markOrderAuthorized(order.orderNumber, { window: 'paypal' })
  await testDb().execute(sql`UPDATE orders SET paypal_authorization_id = 'AUTH-1' WHERE id = ${order.orderId}`)
  return order
}

async function stateOf(orderId: string) {
  const [row] = await testDb()
    .select({ status: schema.orders.status, authId: schema.orders.paypalAuthorizationId, captureId: schema.orders.paypalCaptureId })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  return row!
}

async function onHand(): Promise<number> {
  const [row] = await testDb().select({ onHand: schema.inventory.onHand }).from(schema.inventory).where(sql`${schema.inventory.productId} = ${BIKE}`)
  return row!.onHand
}

async function holdExpiry(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ ms: number }>(
    sql`SELECT (extract(epoch FROM max(expires_at)) * 1000)::float8 AS ms FROM stock_reservations WHERE order_id = ${orderId} AND settled_at IS NULL`
  )
  return Number(rows.rows[0]?.ms)
}

async function liveHolds(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ n: number }>(
    sql`SELECT count(*)::int AS n FROM stock_reservations WHERE order_id = ${orderId} AND settled_at IS NULL AND expires_at > now()`
  )
  return Number(rows.rows[0]?.n)
}

describe.skipIf(!hasDatabase)('the PayPal authorize-then-capture bridge', () => {
  beforeAll(async () => {
    const router = createRouter()
      .post('/api/checkout/paypal-capture', approve)
      .post('/api/webhooks/paypal', webhookHandler)
    const app = createApp()
    app.use(router)
    server = createServer(toNodeListener(app))
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve))
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedProduct(BIKE, 1)
    paypalDouble.auth = { authorizationId: 'AUTH-1', authorizationStatus: 'CREATED', amountValue: '950.00', currency: 'EUR', status: 'COMPLETED', invoiceOverride: null }
    paypalDouble.voided.length = 0
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  describe('the approve route — authorize, do not capture', () => {
    it('places an authorization, records its id and moves the order to authorized without taking money', async () => {
      const { orderId, orderNumber } = await paypalOrder()

      const response = await post('/api/checkout/paypal-capture', { orderNumber })

      expect(response.status).toBe(200)
      expect(response.body.state).toBe('authorized')
      const after = await stateOf(orderId)
      expect(after.status).toBe('authorized')
      expect(after.authId).toBe('AUTH-1')
      expect(after.captureId).toBeNull()
      // Authorizing holds money, not stock: the units stay reserved, never decremented.
      expect(await onHand()).toBe(1)
      // The hold is stretched to the PayPal authorization window (~3 days).
      expect(await holdExpiry(orderId)).toBeGreaterThan(Date.now() + 2 * DAY_MS)
    })

    it('replays to the same answer once the order is already authorized', async () => {
      const { orderId, orderNumber } = await authorizedOrder()

      const response = await post('/api/checkout/paypal-capture', { orderNumber })

      expect(response.status).toBe(200)
      expect(response.body.state).toBe('authorized')
      expect((await stateOf(orderId)).status).toBe('authorized')
    })

    it('refuses an authorization whose amount does not match the order, and moves nothing', async () => {
      const { orderId, orderNumber } = await paypalOrder()
      paypalDouble.auth.amountValue = '1.00'

      const response = await post('/api/checkout/paypal-capture', { orderNumber })

      expect(response.status).toBe(502)
      const after = await stateOf(orderId)
      expect(after.status).toBe('awaiting_payment')
      expect(after.authId).toBeNull()
      // The stranded hold is released rather than left for PayPal's 3-day honour period.
      expect(paypalDouble.voided).toEqual(['AUTH-1'])
    })

    it('refuses an authorization bound to someone else’s order number, and moves nothing', async () => {
      const { orderId, orderNumber } = await paypalOrder()
      paypalDouble.auth.invoiceOverride = 'ORD-SOMEONE-ELSE'

      const response = await post('/api/checkout/paypal-capture', { orderNumber })

      expect(response.status).toBe(502)
      expect((await stateOf(orderId)).status).toBe('awaiting_payment')
      expect((await stateOf(orderId)).authId).toBeNull()
    })

    it('tells a closed order to start over, before PayPal is asked anything', async () => {
      const { orderId, orderNumber } = await paypalOrder()
      await testDb().execute(sql`UPDATE orders SET status = 'cancelled' WHERE id = ${orderId}`)

      const response = await post('/api/checkout/paypal-capture', { orderNumber })

      expect(response.status).toBe(409)
      expect(response.body.data?.messageKey).toBe('errors.order_closed')
    })
  })

  describe('the safety-net webhook', () => {
    it('captures: a COMPLETED capture moves an authorized order to paid and decrements on_hand once', async () => {
      const { orderId, orderNumber } = await authorizedOrder()
      const event = paypalEvent('PAYMENT.CAPTURE.COMPLETED', { id: 'CAP-1', status: 'COMPLETED', invoice_id: orderNumber })

      expect((await webhook(event)).status).toBe(200)

      expect((await stateOf(orderId)).status).toBe('paid')
      expect(await onHand()).toBe(0)

      // A redelivery of the same event is claimed once and changes nothing.
      const redelivered = await webhook(event)
      expect(redelivered.status).toBe(200)
      expect(redelivered.body.duplicate).toBe(true)
      expect(await onHand()).toBe(0)
    })

    it('a fresh delivery of a capture for an already-paid order decrements nothing more', async () => {
      const { orderId, orderNumber } = await authorizedOrder()
      await webhook(paypalEvent('PAYMENT.CAPTURE.COMPLETED', { id: 'CAP-1', status: 'COMPLETED', invoice_id: orderNumber }))
      expect(await onHand()).toBe(0)

      // A different event id (not a claim-once duplicate), same capture: forward-only.
      await webhook(paypalEvent('PAYMENT.CAPTURE.COMPLETED', { id: 'CAP-1', status: 'COMPLETED', invoice_id: orderNumber }))

      expect((await stateOf(orderId)).status).toBe('paid')
      expect(await onHand()).toBe(0)
    })

    it('voids: a VOIDED authorization cancels the order, releases the hold and never touches on_hand', async () => {
      const { orderId, orderNumber } = await authorizedOrder()
      const event = paypalEvent('PAYMENT.AUTHORIZATION.VOIDED', { id: 'AUTH-1', status: 'VOIDED', invoice_id: orderNumber })

      expect((await webhook(event)).status).toBe(200)

      expect((await stateOf(orderId)).status).toBe('cancelled')
      expect(await onHand()).toBe(1)
      expect(await liveHolds(orderId)).toBe(0)
    })

    it('authorizes: a CREATED authorization on an order still awaiting payment moves it to authorized', async () => {
      const { orderId, orderNumber } = await paypalOrder()
      const event = paypalEvent('PAYMENT.AUTHORIZATION.CREATED', { id: 'AUTH-7', status: 'CREATED', invoice_id: orderNumber })

      expect((await webhook(event)).status).toBe(200)

      const after = await stateOf(orderId)
      expect(after.status).toBe('authorized')
      expect(after.authId).toBe('AUTH-7')
      expect(await holdExpiry(orderId)).toBeGreaterThan(Date.now() + 2 * DAY_MS)
      expect(await onHand()).toBe(1)
    })

    it('ignores an event for an order it does not know, without failing the delivery', async () => {
      const event = paypalEvent('PAYMENT.AUTHORIZATION.VOIDED', { id: 'AUTH-X', status: 'VOIDED', invoice_id: 'ORD-UNKNOWN' })
      expect((await webhook(event)).status).toBe(200)
    })
  })
})
