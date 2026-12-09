import { vi, describe, it, expect, beforeEach } from 'vitest'
import { cents } from '../../shared/money'

const sessionsCreate = vi.fn(async (..._args: unknown[]) => ({
  id: 'cs_1',
  client_secret: 'cs_secret_1',
  expires_at: Math.floor(Date.now() / 1000) + 1800,
}))
const customersCreate = vi.fn(async (..._args: unknown[]) => ({ id: 'cus_1' }))
const couponsCreate = vi.fn(async (..._args: unknown[]) => ({ id: 'cpn_1' }))
const piCapture = vi.fn(async (..._args: unknown[]) => ({ status: 'succeeded' }))
const piCancel = vi.fn(async (..._args: unknown[]) => ({ status: 'canceled' }))

vi.mock('stripe', () => ({
  default: class FakeStripe {
    checkout = { sessions: { create: sessionsCreate } }
    customers = { create: customersCreate }
    coupons = { create: couponsCreate }
    paymentIntents = { capture: piCapture, cancel: piCancel }
  },
}))

process.env.STRIPE_SECRET_KEY = 'sk_test_dummy'
const { createCheckoutSession, capturePaymentIntent, voidPaymentIntent } = await import('../../server/payments/stripe')

const baseInput = {
  orderNumber: 'ORD-1',
  orderId: 'order-uuid-1',
  lines: [
    {
      productId: 'p1',
      slug: 'bike',
      name: 'Bike',
      sku: null,
      color: null,
      image: null,
      unitPrice: cents(100000),
      quantity: 1,
      lineTotal: cents(100000),
      discount: cents(0),
      available: 5,
    },
  ],
  shippingCost: cents(0),
  discount: cents(0),
  locale: 'fr' as const,
  customerEmail: 'a@example.com',
  shippingCountry: 'FR',
  returnUrl: 'https://example.com/return',
}

function sentCaptureMethod(): unknown {
  expect(sessionsCreate).toHaveBeenCalledTimes(1)
  const params = sessionsCreate.mock.calls[0]![0] as { payment_intent_data: { capture_method?: string } }
  return params.payment_intent_data.capture_method
}

beforeEach(() => {
  sessionsCreate.mockClear()
  piCapture.mockClear()
  piCancel.mockClear()
})

describe('createCheckoutSession capture mode', () => {
  it('sends capture_method manual when asked to hold', async () => {
    await createCheckoutSession({ ...baseInput, capture: 'manual' })
    expect(sentCaptureMethod()).toBe('manual')
  })

  it('sends capture_method automatic when asked explicitly', async () => {
    await createCheckoutSession({ ...baseInput, capture: 'automatic' })
    expect(sentCaptureMethod()).toBe('automatic')
  })

  it('defaults to automatic when capture is omitted', async () => {
    await createCheckoutSession(baseInput)
    expect(sentCaptureMethod()).toBe('automatic')
  })
})

describe('capture and void', () => {
  it('captures a PaymentIntent under the caller idempotency key', async () => {
    const result = await capturePaymentIntent('pi_1', 'capture:ORD-1')
    expect(piCapture).toHaveBeenCalledWith('pi_1', {}, { idempotencyKey: 'capture:ORD-1' })
    expect(result).toEqual({ status: 'succeeded' })
  })

  it('voids a PaymentIntent under the caller idempotency key', async () => {
    const result = await voidPaymentIntent('pi_1', 'void:ORD-1')
    expect(piCancel).toHaveBeenCalledWith('pi_1', {}, { idempotencyKey: 'void:ORD-1' })
    expect(result).toEqual({ status: 'canceled' })
  })
})
