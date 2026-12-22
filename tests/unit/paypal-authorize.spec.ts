/**
 * The PayPal bridge's authorize-then-capture REST calls, mocked at the fetch
 * boundary the module actually uses (the same boundary notify.spec stubs).
 *
 * Verified against PayPal's own docs (2026-12-09):
 *  - authorize an order:  POST /v2/checkout/orders/{id}/authorize, the
 *    authorization at purchase_units[0].payments.authorizations[0].{id,status}
 *    (developer.paypal.com/docs/api/orders/v2 → orders-authorize);
 *  - capture an authorization: POST /v2/payments/authorizations/{id}/capture,
 *    the capture resource carrying {id,status} (payments v2 authorizations-capture);
 *  - void an authorization: POST /v2/payments/authorizations/{id}/void, 204 and
 *    no body by default (payments v2 authorizations-void);
 *  - the already-done issues ORDER_ALREADY_AUTHORIZED, AUTHORIZATION_ALREADY_CAPTURED
 *    and AUTHORIZATION_VOIDED (orders-api troubleshooting, void-authorized-payment).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Cents } from '../../shared/money'
import {
  authorizePayPalOrder,
  captureAuthorization,
  createPayPalOrder,
  toState,
  voidAuthorization,
} from '../../server/payments/paypal'
import { paypalSdkUrl } from '../../shared/paypal'

const SANDBOX = 'https://api-m.sandbox.paypal.com'

type Init = { method?: string; body?: string; headers?: Record<string, string> }
type Route = (url: string, init: Init) => Response | Promise<Response>

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

let calls: Array<{ url: string; method: string; rawBody: string | undefined; headers: Record<string, string> }>
let route: Route

const savedEnv: Record<string, string | undefined> = {}
const ENV = ['PAYPAL_CLIENT_ID', 'PAYPAL_CLIENT_SECRET', 'PAYPAL_MODE'] as const

beforeEach(() => {
  for (const key of ENV) savedEnv[key] = process.env[key]
  process.env.PAYPAL_CLIENT_ID = 'test-id'
  process.env.PAYPAL_CLIENT_SECRET = 'test-secret'
  delete process.env.PAYPAL_MODE // anything but 'live' is sandbox
  calls = []
  route = () => {
    throw new Error('no route scripted for this test')
  }
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: Init = {}) => {
      const u = String(url)
      calls.push({ url: u, method: init.method ?? 'GET', rawBody: init.body, headers: init.headers ?? {} })
      // OAuth always succeeds; its body is form-encoded, not JSON.
      if (u.endsWith('/v1/oauth2/token')) return json({ access_token: 'test-token', expires_in: 32400 })
      return route(u, init)
    })
  )
})

afterEach(() => {
  for (const key of ENV) {
    if (savedEnv[key] === undefined) delete process.env[key]
    else process.env[key] = savedEnv[key]
  }
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function bodyOf(predicate: (url: string) => boolean): any {
  const call = calls.find((c) => predicate(c.url))
  if (!call?.rawBody) throw new Error('no matching call with a body')
  return JSON.parse(call.rawBody)
}

describe('createPayPalOrder', () => {
  it('asks PayPal to AUTHORIZE, not capture, and still binds our order number and total', async () => {
    route = () => json({ id: 'PP-ORDER-1' }, 201)

    const result = await createPayPalOrder({ orderNumber: 'ORD-TEST00001', total: 95000 as Cents })

    expect(result).toEqual({ paypalOrderId: 'PP-ORDER-1' })
    const body = bodyOf((u) => u === `${SANDBOX}/v2/checkout/orders`)
    expect(body.intent).toBe('AUTHORIZE')
    expect(body.purchase_units[0].invoice_id).toBe('ORD-TEST00001')
    expect(body.purchase_units[0].amount).toEqual({ currency_code: 'EUR', value: '950.00' })
  })
})

describe('authorizePayPalOrder', () => {
  it('reads the authorization PayPal created for the order', async () => {
    route = (u, init) => {
      if (u === `${SANDBOX}/v2/checkout/orders/PP-1/authorize` && init.method === 'POST') {
        return json(
          {
            id: 'PP-1',
            status: 'COMPLETED',
            purchase_units: [
              {
                invoice_id: 'ORD-TEST00001',
                amount: { currency_code: 'EUR', value: '950.00' },
                payments: { authorizations: [{ id: 'AUTH-1', status: 'CREATED', amount: { currency_code: 'EUR', value: '950.00' } }] },
              },
            ],
          },
          201
        )
      }
      throw new Error(`unexpected ${init.method} ${u}`)
    }

    const state = await authorizePayPalOrder('PP-1')

    expect(state).toMatchObject({
      status: 'COMPLETED',
      invoiceId: 'ORD-TEST00001',
      amountValue: '950.00',
      currency: 'EUR',
      authorizationId: 'AUTH-1',
      authorizationStatus: 'CREATED',
      captureId: null,
    })
    const call = calls.find((c) => c.url.endsWith('/authorize'))!
    expect(call.headers['PayPal-Request-Id']).toBe('authorize:PP-1')
  })

  it('re-reads the order when PayPal says it was already authorized', async () => {
    route = (u, init) => {
      if (u.endsWith('/authorize')) return json({ details: [{ issue: 'ORDER_ALREADY_AUTHORIZED' }] }, 422)
      if (u === `${SANDBOX}/v2/checkout/orders/PP-1` && init.method === 'GET') {
        return json({
          id: 'PP-1',
          status: 'COMPLETED',
          purchase_units: [
            {
              invoice_id: 'ORD-TEST00001',
              amount: { currency_code: 'EUR', value: '950.00' },
              payments: { authorizations: [{ id: 'AUTH-RE', status: 'CREATED' }] },
            },
          ],
        })
      }
      throw new Error(`unexpected ${init.method} ${u}`)
    }

    const state = await authorizePayPalOrder('PP-1')

    expect(state.authorizationId).toBe('AUTH-RE')
    expect(state.authorizationStatus).toBe('CREATED')
  })

  it('throws on a genuine authorize failure', async () => {
    route = (u) => (u.endsWith('/authorize') ? json({ details: [{ issue: 'INSTRUMENT_DECLINED' }] }, 422) : json({}, 200))
    await expect(authorizePayPalOrder('PP-1')).rejects.toThrow()
  })
})

describe('captureAuthorization', () => {
  it('captures the authorization and reads the capture it returns', async () => {
    route = (u, init) => {
      if (u === `${SANDBOX}/v2/payments/authorizations/AUTH-1/capture` && init.method === 'POST') {
        return json({ id: 'CAP-1', status: 'COMPLETED', invoice_id: 'ORD-TEST00001', amount: { currency_code: 'EUR', value: '950.00' } }, 201)
      }
      throw new Error(`unexpected ${init.method} ${u}`)
    }

    const state = await captureAuthorization('AUTH-1')

    expect(state).toMatchObject({ captureId: 'CAP-1', captureStatus: 'COMPLETED', invoiceId: 'ORD-TEST00001', amountValue: '950.00' })
    const call = calls.find((c) => c.url.endsWith('/capture'))!
    expect(call.headers['PayPal-Request-Id']).toBe('auth-capture:AUTH-1')
  })

  it('re-reads the authorization when it was already captured, and recovers the capture id from its links', async () => {
    route = (u, init) => {
      if (u.endsWith('/capture')) return json({ details: [{ issue: 'AUTHORIZATION_ALREADY_CAPTURED' }] }, 422)
      if (u === `${SANDBOX}/v2/payments/authorizations/AUTH-1` && init.method === 'GET') {
        return json({
          id: 'AUTH-1',
          status: 'CAPTURED',
          amount: { currency_code: 'EUR', value: '950.00' },
          links: [
            { rel: 'self', href: `${SANDBOX}/v2/payments/authorizations/AUTH-1`, method: 'GET' },
            { rel: 'up', href: `${SANDBOX}/v2/payments/captures/CAP-RE`, method: 'GET' },
          ],
        })
      }
      throw new Error(`unexpected ${init.method} ${u}`)
    }

    const state = await captureAuthorization('AUTH-1')

    expect(state.authorizationStatus).toBe('CAPTURED')
    expect(state.captureStatus).toBe('COMPLETED')
    expect(state.captureId).toBe('CAP-RE')
  })
})

describe('voidAuthorization', () => {
  it('voids the authorization at the right endpoint', async () => {
    route = (u, init) => {
      if (u === `${SANDBOX}/v2/payments/authorizations/AUTH-1/void` && init.method === 'POST') return new Response(null, { status: 204 })
      throw new Error(`unexpected ${init.method} ${u}`)
    }

    await expect(voidAuthorization('AUTH-1')).resolves.toBeUndefined()
    expect(calls.some((c) => c.url === `${SANDBOX}/v2/payments/authorizations/AUTH-1/void`)).toBe(true)
  })

  it('tolerates an authorization PayPal has already voided or expired', async () => {
    route = () => json({ details: [{ issue: 'AUTHORIZATION_VOIDED' }] }, 422)
    await expect(voidAuthorization('AUTH-1')).resolves.toBeUndefined()
  })

  it('throws on a genuine void failure', async () => {
    route = () => json({ details: [{ issue: 'INTERNAL_SERVER_ERROR' }] }, 500)
    await expect(voidAuthorization('AUTH-1')).rejects.toThrow()
  })
})

describe('toState', () => {
  it('reads an authorization alongside a capture', () => {
    const state = toState({
      status: 'COMPLETED',
      purchase_units: [
        {
          invoice_id: 'ORD-X',
          amount: { currency_code: 'EUR', value: '1.00' },
          payments: {
            authorizations: [{ id: 'A', status: 'CREATED' }],
            captures: [{ id: 'C', status: 'COMPLETED' }],
          },
        },
      ],
    })
    expect(state.authorizationId).toBe('A')
    expect(state.authorizationStatus).toBe('CREATED')
    expect(state.captureId).toBe('C')
    expect(state.captureStatus).toBe('COMPLETED')
  })
})

describe('paypalSdkUrl', () => {
  it('loads the buttons with the intent the server gives the order, or PayPal refuses the approval', async () => {
    route = () => json({ id: 'PP-ORDER-1' }, 201)
    await createPayPalOrder({ orderNumber: 'ORD-TEST00001', total: 95000 as Cents })
    const orderIntent = String(bodyOf((u) => u.endsWith('/v2/checkout/orders')).intent)

    const sdk = new URL(paypalSdkUrl('client id&é'))

    expect(`${sdk.origin}${sdk.pathname}`).toBe('https://www.paypal.com/sdk/js')
    expect(sdk.searchParams.get('intent')).toBe(orderIntent.toLowerCase())
    expect(sdk.searchParams.get('client-id')).toBe('client id&é')
    expect(sdk.searchParams.get('currency')).toBe('EUR')
    expect(sdk.searchParams.get('components')).toBe('buttons')
  })
})
