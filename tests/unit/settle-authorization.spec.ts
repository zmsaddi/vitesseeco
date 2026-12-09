/**
 * settleExpiredAuthorization: the provider's answer → an outcome, no DB.
 *
 * The money-safety invariant lives here: `released` is returned ONLY after the
 * authorization is confirmed gone at the provider, and a void that throws is
 * downgraded to `defer`, never `released`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fake = vi.hoisted(() => ({
  // Stripe
  paymentIntent: null as unknown,
  retrieveError: null as unknown,
  voided: [] as string[],
  voidThrows: false,
  // PayPal
  authorizationStatus: 'CREATED' as string,
  getAuthThrows: false,
  paypalVoided: [] as string[],
  paypalVoidThrows: false,
}))

vi.mock('../../server/payments/stripe', () => ({
  stripe: () => ({
    checkout: {
      sessions: {
        retrieve: async () => {
          if (fake.retrieveError) throw fake.retrieveError
          return { payment_intent: fake.paymentIntent }
        },
      },
    },
  }),
  voidPaymentIntent: async (id: string) => {
    if (fake.voidThrows) throw new Error('Stripe refuses to cancel a captured intent')
    fake.voided.push(id)
    return { status: 'canceled' }
  },
}))

vi.mock('../../server/payments/paypal', () => ({
  getAuthorization: async () => {
    if (fake.getAuthThrows) throw new Error('PayPal unreachable')
    return { authorizationStatus: fake.authorizationStatus }
  },
  voidAuthorization: async (id: string) => {
    if (fake.paypalVoidThrows) throw new Error('AUTHORIZATION_ALREADY_CAPTURED')
    fake.paypalVoided.push(id)
  },
  findPayPalOrder: async () => null,
  paypalConfigured: () => true,
}))

const { settleExpiredAuthorization } = await import('../../server/payments/reconcile')

const stripeOrder = (over = {}) => ({
  orderNumber: 'ORD-1',
  paymentMethod: 'stripe',
  stripeSessionId: 'cs_test_1',
  paypalAuthorizationId: null,
  ...over,
})
const paypalOrder = (over = {}) => ({
  orderNumber: 'ORD-1',
  paymentMethod: 'paypal',
  stripeSessionId: null,
  paypalAuthorizationId: 'AUTH-1',
  ...over,
})

describe('settleExpiredAuthorization — Stripe', () => {
  beforeEach(() => {
    fake.paymentIntent = null
    fake.retrieveError = null
    fake.voided = []
    fake.voidThrows = false
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('no session id → defer', async () => {
    expect(await settleExpiredAuthorization(stripeOrder({ stripeSessionId: null }))).toBe('defer')
  })

  it('succeeded → reconcile_paid, nothing voided', async () => {
    fake.paymentIntent = { id: 'pi_1', status: 'succeeded' }
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('reconcile_paid')
    expect(fake.voided).toEqual([])
  })

  it('requires_capture → voids the intent, then released', async () => {
    fake.paymentIntent = { id: 'pi_1', status: 'requires_capture' }
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('released')
    expect(fake.voided).toEqual(['pi_1'])
  })

  it('canceled → released without voiding', async () => {
    fake.paymentIntent = { id: 'pi_1', status: 'canceled' }
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('released')
    expect(fake.voided).toEqual([])
  })

  it.each(['processing', 'requires_action', 'requires_payment_method', 'whatever'])(
    '%s → defer',
    async (status) => {
      fake.paymentIntent = { id: 'pi_1', status }
      expect(await settleExpiredAuthorization(stripeOrder())).toBe('defer')
    }
  )

  it('requires_capture but the intent id cannot be resolved → defer, never released', async () => {
    fake.paymentIntent = 'pi_string_only' // not expanded
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('defer')
    expect(fake.voided).toEqual([])
  })

  it('a void that throws is downgraded to defer, never released', async () => {
    fake.paymentIntent = { id: 'pi_1', status: 'requires_capture' }
    fake.voidThrows = true
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('defer')
  })

  it('resource_missing → released for a same-mode session', async () => {
    fake.retrieveError = Object.assign(new Error('no such session'), { code: 'resource_missing' })
    const saved = process.env.STRIPE_SECRET_KEY
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    try {
      expect(await settleExpiredAuthorization(stripeOrder({ stripeSessionId: 'cs_test_1' }))).toBe('released')
    } finally {
      if (saved === undefined) delete process.env.STRIPE_SECRET_KEY
      else process.env.STRIPE_SECRET_KEY = saved
    }
  })

  it('resource_missing → defer when the session is from another mode than the key', async () => {
    fake.retrieveError = Object.assign(new Error('no such session'), { code: 'resource_missing' })
    const saved = process.env.STRIPE_SECRET_KEY
    process.env.STRIPE_SECRET_KEY = 'sk_test_x'
    try {
      expect(await settleExpiredAuthorization(stripeOrder({ stripeSessionId: 'cs_live_1' }))).toBe('defer')
    } finally {
      if (saved === undefined) delete process.env.STRIPE_SECRET_KEY
      else process.env.STRIPE_SECRET_KEY = saved
    }
  })

  it('any other read error → defer', async () => {
    fake.retrieveError = new Error('timeout')
    expect(await settleExpiredAuthorization(stripeOrder())).toBe('defer')
  })
})

describe('settleExpiredAuthorization — PayPal', () => {
  beforeEach(() => {
    fake.authorizationStatus = 'CREATED'
    fake.getAuthThrows = false
    fake.paypalVoided = []
    fake.paypalVoidThrows = false
    vi.spyOn(console, 'warn').mockImplementation(() => {})
  })

  it('no authorization id → defer', async () => {
    expect(await settleExpiredAuthorization(paypalOrder({ paypalAuthorizationId: null }))).toBe('defer')
  })

  it.each(['CAPTURED', 'PARTIALLY_CAPTURED'])('%s → reconcile_paid, nothing voided', async (status) => {
    fake.authorizationStatus = status
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('reconcile_paid')
    expect(fake.paypalVoided).toEqual([])
  })

  it('CREATED → voids the authorization, then released', async () => {
    fake.authorizationStatus = 'CREATED'
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('released')
    expect(fake.paypalVoided).toEqual(['AUTH-1'])
  })

  it.each(['VOIDED', 'EXPIRED', 'DENIED'])('%s → released without voiding', async (status) => {
    fake.authorizationStatus = status
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('released')
    expect(fake.paypalVoided).toEqual([])
  })

  it.each(['PENDING', 'anything'])('%s → defer', async (status) => {
    fake.authorizationStatus = status
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('defer')
  })

  it('a void that throws (already captured race) → defer, never released', async () => {
    fake.authorizationStatus = 'CREATED'
    fake.paypalVoidThrows = true
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('defer')
  })

  it('a read error → defer', async () => {
    fake.getAuthThrows = true
    expect(await settleExpiredAuthorization(paypalOrder())).toBe('defer')
  })
})

describe('settleExpiredAuthorization — other methods', () => {
  it('a method it does not know → defer', async () => {
    expect(
      await settleExpiredAuthorization({
        orderNumber: 'ORD-1',
        paymentMethod: 'cod',
        stripeSessionId: null,
        paypalAuthorizationId: null,
      })
    ).toBe('defer')
  })
})
