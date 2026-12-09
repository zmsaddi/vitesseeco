/**
 * The two routes that open and settle a payment, driven over HTTP against a
 * real database.
 *
 * The services have suites of their own; this one holds the decisions the
 * routes make with them — each found wrong by an adversarial review:
 *
 *  - a replayed checkout never opens a payment that no stock hold stands
 *    behind, and never attaches one to an order that closed while Stripe was
 *    being asked; a PayPal replay asks PayPal before showing its buttons again;
 *  - a PayPal capture for a closed order says "start over", before PayPal is
 *    asked anything, and none takes money unless the order holds its units;
 *  - a capture PayPal is still reviewing, or declined, is not money to ship
 *    against, and one that lands on an order cancelled meanwhile is written on
 *    that order, where the owner looks.
 *
 * Only what lives at someone else's address is stubbed: the catalogue
 * (Sanity), the captcha (Cloudflare), Stripe and PayPal. The route wrapper, the
 * order and stock services and PostgreSQL are the real ones — with one pause
 * added between two service calls, where a race lands (`ordersSeam`).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createApp, createRouter, toNodeListener } from 'h3'
import { sql } from 'drizzle-orm'
import { closePool, hasDatabase, inTransaction, resetDatabase, schema, seedOrder, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'

vi.mock('../../server/catalog', () => ({
  getProductsByIds: async () =>
    new Map([
      [
        BIKE,
        {
          id: BIKE,
          slug: 'v20-pro-noir',
          name: 'V20 Pro — Noir',
          color: 'Noir',
          image: null,
          price: 95000,
          compareAtPrice: null,
          sku: BIKE,
        },
      ],
    ]),
  getPromo: async () => null,
  basketClassFor: () => 'bulky',
  shippingMethodsFor: async () => [{ code: 'pickup', name: 'Retrait', price: 0, freeAbove: null, estimatedDays: null }],
}))

vi.mock('../../server/security/captcha', () => ({ verifyCaptcha: async () => undefined }))

/** Stripe, as these routes use it: sessions created, read back, expired. */
const stripeDouble = vi.hoisted(() => ({
  sessions: new Map<string, { id: string; status: string; client_secret: string | null; expiresAt: Date }>(),
  created: [] as string[],
  expired: [] as string[],
  /** The address each session was told to send the customer back to. */
  returnUrls: [] as string[],
  /** The capture mode each session was opened with. */
  captures: [] as (string | undefined)[],
  /** Runs while Stripe is being asked — the seconds in which a cancellation can land. */
  duringCreate: null as null | ((orderNumber: string) => Promise<void>),
  failNextCreate: false,
}))

vi.mock('../../server/payments/stripe', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../server/payments/stripe')>()),
  stripe: () => ({
    checkout: {
      sessions: {
        retrieve: async (id: string) => {
          const session = stripeDouble.sessions.get(id)
          if (!session) throw Object.assign(new Error(`No such checkout.session: ${id}`), { code: 'resource_missing' })
          return session
        },
        expire: async (id: string) => {
          stripeDouble.expired.push(id)
          const session = stripeDouble.sessions.get(id)
          if (session) session.status = 'expired'
          return session
        },
      },
    },
  }),
  createCheckoutSession: async (input: { orderNumber: string; returnUrl: string; capture?: string }) => {
    stripeDouble.returnUrls.push(input.returnUrl)
    stripeDouble.captures.push(input.capture)
    if (stripeDouble.failNextCreate) {
      stripeDouble.failNextCreate = false
      throw new Error('Stripe could not be reached')
    }
    // Stripe answers in tens of milliseconds at best, after the order and its
    // hold were written — which is why its window always ended later.
    await new Promise((resolve) => setTimeout(resolve, 25))
    const id = `cs_test_double${stripeDouble.created.length + 1}`
    // Thirty minutes is the shortest window Stripe allows.
    const expiresAt = new Date(Date.now() + 30 * 60_000)
    stripeDouble.created.push(id)
    stripeDouble.sessions.set(id, { id, status: 'open', client_secret: `${id}_secret`, expiresAt })
    await stripeDouble.duringCreate?.(input.orderNumber)
    return { clientSecret: `${id}_secret`, sessionId: id, expiresAt }
  },
}))

/** PayPal, as the two routes use it. The order id carries our order number. */
const paypalDouble = vi.hoisted(() => ({
  captures: 0,
  capture: null as null | ((orderNumber: string) => Promise<Record<string, unknown>>),
  /** What PayPal says an order is when asked — before a capture, or on a replay. */
  order: {
    status: 'APPROVED',
    captureId: null as string | null,
    captureStatus: null as string | null,
    createTime: null as string | null,
  },
  /** PayPal orders created, by our order number. */
  created: [] as string[],
  failNextCreate: false,
  unreachable: false,
}))

vi.mock('../../server/payments/paypal', async (importOriginal) => {
  const { AppError, ERROR_CODES } = await import('../../shared/errors')
  const read = (paypalOrderId: string) => ({
    status: paypalDouble.order.status,
    invoiceId: paypalOrderId.replace(/^PP-/, ''),
    amountValue: '950.00',
    currency: 'EUR',
    captureId: paypalDouble.order.captureId,
    captureStatus: paypalDouble.order.captureStatus,
    createTime: paypalDouble.order.createTime,
    updateTime: null,
  })
  return {
    ...(await importOriginal<typeof import('../../server/payments/paypal')>()),
    paypalConfigured: () => true,
    createPayPalOrder: async (input: { orderNumber: string }) => {
      if (paypalDouble.failNextCreate) {
        paypalDouble.failNextCreate = false
        throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, { internal: `PayPal createOrder for ${input.orderNumber} answered 503` })
      }
      paypalDouble.created.push(input.orderNumber)
      return { paypalOrderId: `PP-${input.orderNumber}` }
    },
    getPayPalOrder: async (paypalOrderId: string) => read(paypalOrderId),
    findPayPalOrder: async (paypalOrderId: string) => {
      if (paypalDouble.unreachable) {
        throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, { internal: `PayPal getOrder ${paypalOrderId} answered 503` })
      }
      return read(paypalOrderId)
    },
    capturePayPalOrder: async (paypalOrderId: string) => {
      paypalDouble.captures++
      if (!paypalDouble.capture) throw new Error('no capture scripted for this test')
      return paypalDouble.capture(paypalOrderId.replace(/^PP-/, ''))
    },
  }
})

/**
 * A pause between a capture being recorded and its order being moved — the
 * instant in which the capture's own webhook can take the order's row. Nothing
 * stubbed at PayPal reaches it: a lock taken while PayPal is being asked also
 * holds back the capture-id write that comes first, and the move then reads a
 * row already settled. The services themselves are the real ones.
 */
const ordersSeam = vi.hoisted(() => ({
  afterCaptureRecorded: null as null | ((orderNumber: string) => Promise<void>),
}))

vi.mock('../../server/services/orders', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../server/services/orders')>()
  return {
    ...real,
    recordPayPalCapture: async (orderNumber: string, captureId: string) => {
      await real.recordPayPalCapture(orderNumber, captureId)
      await ordersSeam.afterCaptureRecorded?.(orderNumber)
    },
  }
})

// Imported after the stubs above are registered, and after ./setup has pointed
// the production accessor at the scratch database.
const { default: start } = await import('../../server/api/checkout/start.post')
const { default: capture } = await import('../../server/api/checkout/paypal-capture.post')
const { transitionOrder } = await import('../../server/services/orders')
const { readAvailability, reserveStock } = await import('../../server/services/stock')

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

/**
 * A guest collecting one bike in Poitiers and paying by card, unless `changes`
 * says otherwise. Synthetic identity only.
 */
function checkout(idempotencyKey: string, changes: Record<string, unknown> = {}) {
  return post('/api/checkout/start', {
    cart: { lines: [{ productId: BIKE, quantity: 1 }] },
    shipping: { methodCode: 'pickup', destination: { country: 'FR', postalCode: '86000' } },
    paymentMethod: 'stripe',
    locale: 'fr',
    email: 'max.mustermann@example.com',
    firstName: 'Max',
    lastName: 'Mustermann',
    phone: '+436601234567',
    idempotencyKey,
    captchaToken: 'test-token',
    ...changes,
  })
}

async function orderWithKey(idempotencyKey: string) {
  const [row] = await testDb()
    .select({
      id: schema.orders.id,
      orderNumber: schema.orders.orderNumber,
      status: schema.orders.status,
      stripeSessionId: schema.orders.stripeSessionId,
      captureId: schema.orders.paypalCaptureId,
      notes: schema.orders.adminNotes,
    })
    .from(schema.orders)
    .where(sql`${schema.orders.idempotencyKey} = ${idempotencyKey}`)
  if (!row) throw new Error(`no order for ${idempotencyKey}`)
  return row
}

/** What another buyer could take of the bike right now. */
async function bikesFree(): Promise<number> {
  return (await readAvailability(testDb(), [BIKE])).get(BIKE)?.available ?? 0
}

async function holdExpiry(orderId: string): Promise<number> {
  const rows = await testDb().execute<{ ms: number }>(
    sql`SELECT (extract(epoch FROM expires_at) * 1000)::float8 AS ms FROM stock_reservations WHERE order_id = ${orderId}`
  )
  return Number(rows.rows[0]?.ms)
}

/** The session and its hold run out together; the clock is moved, not waited for. */
async function letTheHoldLapse(orderId: string): Promise<void> {
  await testDb().execute(
    sql`UPDATE stock_reservations SET expires_at = NOW() - interval '1 minute' WHERE order_id = ${orderId}`
  )
}

describe.skipIf(!hasDatabase)('the checkout routes', () => {
  beforeAll(async () => {
    const router = createRouter()
      .post('/api/checkout/start', start)
      .post('/api/checkout/paypal-capture', capture)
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
    stripeDouble.sessions.clear()
    stripeDouble.created.length = 0
    stripeDouble.expired.length = 0
    stripeDouble.returnUrls.length = 0
    stripeDouble.captures.length = 0
    stripeDouble.duringCreate = null
    stripeDouble.failNextCreate = false
    paypalDouble.captures = 0
    paypalDouble.capture = null
    paypalDouble.order = { status: 'APPROVED', captureId: null, captureStatus: null, createTime: null }
    paypalDouble.created.length = 0
    paypalDouble.failNextCreate = false
    paypalDouble.unreachable = false
    ordersSeam.afterCaptureRecorded = null
  })

  describe('starting a card payment', () => {
    it('holds the stock for as long as the session can be paid', async () => {
      const key = crypto.randomUUID()

      const response = await checkout(key)

      expect(response.status).toBe(200)
      expect(response.body.clientSecret).toBe('cs_test_double1_secret')
      const order = await orderWithKey(key)
      expect(order.stripeSessionId).toBe('cs_test_double1')
      // The hold was taken at placement, a moment before the session's thirty
      // minutes began. Left alone it lapsed first, and the session stayed
      // payable over units already back on sale.
      expect(await holdExpiry(order.id)).toBe(stripeDouble.sessions.get('cs_test_double1')!.expiresAt.getTime())
    })

    it('reuses a session that can still be paid', async () => {
      const key = crypto.randomUUID()
      await checkout(key)

      const replay = await checkout(key)

      expect(replay.status).toBe(200)
      expect(replay.body.clientSecret).toBe('cs_test_double1_secret')
      expect(stripeDouble.created).toEqual(['cs_test_double1'])
    })

    it('closes an attempt whose session expired, instead of opening a second one over a lapsed hold', async () => {
      const key = crypto.randomUUID()
      await checkout(key)
      const order = await orderWithKey(key)
      stripeDouble.sessions.get('cs_test_double1')!.status = 'expired'
      await letTheHoldLapse(order.id)

      const replay = await checkout(key)

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_closed')
      expect(stripeDouble.created).toEqual(['cs_test_double1'])
      const after = await orderWithKey(key)
      expect(after.status).toBe('cancelled')
      expect(after.stripeSessionId).toBe('cs_test_double1')
    })

    it('cancels nothing on a session it cannot read as open or expired', async () => {
      const key = crypto.randomUUID()
      await checkout(key)
      // Open, yet with no client secret to mount it by.
      stripeDouble.sessions.get('cs_test_double1')!.client_secret = null

      const replay = await checkout(key)

      expect(replay.status).toBe(502)
      expect((await orderWithKey(key)).status).toBe('awaiting_payment')
      expect(stripeDouble.created).toEqual(['cs_test_double1'])
    })

    it('closes a replay that never got a session once its hold has lapsed — Stripe is not asked', async () => {
      const key = crypto.randomUUID()
      stripeDouble.failNextCreate = true
      const first = await checkout(key)
      expect(first.status).toBeGreaterThanOrEqual(500)
      const order = await orderWithKey(key)
      expect(order.stripeSessionId).toBeNull()
      await letTheHoldLapse(order.id)

      const replay = await checkout(key)

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_closed')
      expect(stripeDouble.created).toEqual([])
      expect((await orderWithKey(key)).status).toBe('cancelled')
    })

    it('never attaches a session to an order cancelled while Stripe was being asked', async () => {
      const key = crypto.randomUUID()
      stripeDouble.duringCreate = async (orderNumber) => {
        // The sweep, or the shop, closing the order in those seconds.
        await transitionOrder(orderNumber, 'cancelled', { expectFrom: 'awaiting_payment' })
      }

      const response = await checkout(key)

      expect(response.status).toBe(409)
      expect(response.body.data?.messageKey).toBe('errors.order_closed')
      const order = await orderWithKey(key)
      expect(order.status).toBe('cancelled')
      expect(order.stripeSessionId).toBeNull()
      // The session made meanwhile can take no money either.
      expect(stripeDouble.expired).toEqual(['cs_test_double1'])
    })

    it('sends a direct purchase back with its line, so the confirmation page leaves the basket alone', async () => {
      // The confirmation page may open in a tab a bank's app chose, where
      // nothing the checkout tab stored exists: the address is all it has.
      const response = await checkout(crypto.randomUUID(), {
        directPurchase: true,
        cart: { lines: [{ productId: BIKE, quantity: 1 }] },
      })

      expect(response.status).toBe(200)
      const [returnUrl] = stripeDouble.returnUrls
      const query = new URL(returnUrl!.replace('{CHECKOUT_SESSION_ID}', 'cs_test_x')).searchParams
      expect(query.get('order')).toBe(response.body.orderNumber)
      expect(query.get('buy')).toBe(BIKE)
      expect(query.get('qty')).toBe('1')
      expect(query.get('session')).toBe('cs_test_x')
      // Stripe fills the session id in itself; it must reach Stripe unescaped.
      expect(returnUrl).toContain('&session={CHECKOUT_SESSION_ID}')
    })

    it('sends a basket checkout back with the order alone', async () => {
      const response = await checkout(crypto.randomUUID())

      expect(response.status).toBe(200)
      const query = new URL(stripeDouble.returnUrls[0]!).searchParams
      expect(query.get('order')).toBe(response.body.orderNumber)
      expect(query.has('buy')).toBe(false)
    })

    it('refuses a "direct purchase" of more than one line before anything is placed', async () => {
      const key = crypto.randomUUID()
      const response = await checkout(key, {
        directPurchase: true,
        cart: {
          lines: [
            { productId: BIKE, quantity: 1 },
            { productId: 'product-other', quantity: 1 },
          ],
        },
      })

      expect(response.status).toBe(400)
      expect(stripeDouble.returnUrls).toEqual([])
      await expect(orderWithKey(key)).rejects.toThrow()
    })
  })

  describe('choosing how to pay', () => {
    it('opens an automatic-capture session for instalments, so pay-later methods are offered', async () => {
      const response = await checkout(crypto.randomUUID(), { payPath: 'instalments' })

      expect(response.status).toBe(200)
      expect(stripeDouble.captures).toEqual(['automatic'])
    })

    it('opens a manual-capture session for a held payment', async () => {
      const response = await checkout(crypto.randomUUID(), { payPath: 'held' })

      expect(response.status).toBe(200)
      expect(stripeDouble.captures).toEqual(['manual'])
    })

    it('holds by default when no path is stated', async () => {
      const response = await checkout(crypto.randomUUID())

      expect(response.status).toBe(200)
      expect(stripeDouble.captures).toEqual(['manual'])
    })

    it('refuses a path it does not know, before anything is placed', async () => {
      const response = await checkout(crypto.randomUUID(), { payPath: 'free' })

      expect(response.status).toBe(400)
      expect(stripeDouble.captures).toEqual([])
    })

    it('leaves cash alone: no session, whatever the path', async () => {
      const response = await checkout(crypto.randomUUID(), { paymentMethod: 'in_store', payPath: 'instalments' })

      expect(response.status).toBe(200)
      expect(response.body.mode).toBe('cash')
      expect(stripeDouble.captures).toEqual([])
    })
  })

  describe('replaying a PayPal checkout', () => {
    it('shows the same buttons again while the hold is live', async () => {
      const key = crypto.randomUUID()
      const first = await checkout(key, { paymentMethod: 'paypal' })

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(200)
      expect(replay.body).toMatchObject({ mode: 'paypal', paypalOrderId: first.body.paypalOrderId })
    })

    it('closes an attempt whose hold lapsed while another customer bought the bike — no buttons over it', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      // Another customer takes the freed bike, and the buttons were never used.
      expect((await checkout(crypto.randomUUID())).status).toBe(200)
      paypalDouble.order.status = 'CREATED'

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_closed')
      expect(paypalDouble.created).toEqual([order.orderNumber])
      expect((await orderWithKey(key)).status).toBe('cancelled')
    })

    it('settles an attempt PayPal already captured instead of closing it', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      // The capture's answer was lost on the way back to the page.
      paypalDouble.order = { status: 'COMPLETED', captureId: 'CAP-EARLIER', captureStatus: 'COMPLETED', createTime: null }

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_already_paid')
      expect(await orderWithKey(key)).toMatchObject({ status: 'paid', captureId: 'CAP-EARLIER' })
      expect(await bikesFree()).toBe(0)
    })

    it('keeps the bike for an attempt whose capture PayPal is still reviewing', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      paypalDouble.order = { status: 'COMPLETED', captureId: 'CAP-REVIEW', captureStatus: 'PENDING', createTime: null }

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_already_paid')
      const after = await orderWithKey(key)
      expect(after).toMatchObject({ status: 'awaiting_payment', captureId: null })
      expect(after.notes).toContain('CAP-REVIEW')
      expect(await holdExpiry(order.id)).toBeGreaterThan(Date.now() + 71 * 3_600_000)
      expect(await bikesFree()).toBe(0)
    })

    it('warns on the order when the bike of a capture under review was sold meanwhile', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      expect((await checkout(crypto.randomUUID())).status).toBe(200)
      paypalDouble.order = { status: 'COMPLETED', captureId: 'CAP-REVIEW', captureStatus: 'PENDING', createTime: null }

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.body.data?.messageKey).toBe('errors.order_already_paid')
      const after = await orderWithKey(key)
      // Not cancelled: PayPal may still take the money.
      expect(after.status).toBe('awaiting_payment')
      expect(after.notes).toContain('ATTENTION')
      expect(after.notes).toContain('CAP-REVIEW')
    })

    it('closes nothing while PayPal cannot yet say whether an approval was paid', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      // Approved a moment ago: a capture may be on its way.
      paypalDouble.order = { status: 'APPROVED', captureId: null, captureStatus: null, createTime: new Date().toISOString() }

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(502)
      expect((await orderWithKey(key)).status).toBe('awaiting_payment')
      expect(paypalDouble.created).toEqual([order.orderNumber])
    })

    it('closes nothing when PayPal cannot be asked', async () => {
      const key = crypto.randomUUID()
      await checkout(key, { paymentMethod: 'paypal' })
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)
      paypalDouble.unreachable = true

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(502)
      expect((await orderWithKey(key)).status).toBe('awaiting_payment')
    })

    it('closes a replay that never got a PayPal order once its hold has lapsed — PayPal is not asked to make one', async () => {
      const key = crypto.randomUUID()
      paypalDouble.failNextCreate = true
      expect((await checkout(key, { paymentMethod: 'paypal' })).status).toBe(502)
      const order = await orderWithKey(key)
      await letTheHoldLapse(order.id)

      const replay = await checkout(key, { paymentMethod: 'paypal' })

      expect(replay.status).toBe(409)
      expect(replay.body.data?.messageKey).toBe('errors.order_closed')
      expect(paypalDouble.created).toEqual([])
      expect((await orderWithKey(key)).status).toBe('cancelled')
    })
  })

  // The PayPal capture-now route became authorize-then-record (Task 5): its
  // behaviour is covered by tests/integration/paypal-authorize.spec.ts.
})
