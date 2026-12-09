/**
 * What a Stripe event means, and where the webhook should look for the order.
 *
 * `outcomeFor` is the single mapping point: the handler stays thin and trusts
 * this to say both the outcome and how to find the order it applies to —
 * by Checkout Session (today's flow) or by the orderNumber carried in the
 * PaymentIntent's metadata (the manual-capture lifecycle).
 */
import { describe, expect, it } from 'vitest'
import type Stripe from 'stripe'
import { isHandled, outcomeFor } from '../../server/payments/stripe'

/** A Checkout Session event, trimmed to the fields outcomeFor reads. */
function sessionEvent(type: string, session: Partial<Stripe.Checkout.Session>): Stripe.Event {
  return { type, data: { object: { object: 'checkout.session', ...session } } } as unknown as Stripe.Event
}

/** A PaymentIntent event, trimmed to the fields outcomeFor reads. */
function intentEvent(type: string, intent: Partial<Stripe.PaymentIntent>): Stripe.Event {
  return { type, data: { object: { object: 'payment_intent', ...intent } } } as unknown as Stripe.Event
}

describe('outcomeFor — Checkout Session events (unchanged)', () => {
  it('a paid completed session is paid, found by session', () => {
    expect(outcomeFor(sessionEvent('checkout.session.completed', { id: 'cs_1', payment_status: 'paid' }))).toEqual({
      outcome: 'paid',
      ref: { kind: 'session', sessionId: 'cs_1' },
    })
  })

  it('a completed session still unpaid is pending — this is where a manual authorize lands, harmlessly', () => {
    expect(outcomeFor(sessionEvent('checkout.session.completed', { id: 'cs_2', payment_status: 'unpaid' }))).toEqual({
      outcome: 'pending',
      ref: { kind: 'session', sessionId: 'cs_2' },
    })
  })

  it('async_payment_succeeded is paid', () => {
    expect(outcomeFor(sessionEvent('checkout.session.async_payment_succeeded', { id: 'cs_3' }))).toEqual({
      outcome: 'paid',
      ref: { kind: 'session', sessionId: 'cs_3' },
    })
  })

  it('async_payment_failed is failed', () => {
    expect(outcomeFor(sessionEvent('checkout.session.async_payment_failed', { id: 'cs_4' }))).toEqual({
      outcome: 'failed',
      ref: { kind: 'session', sessionId: 'cs_4' },
    })
  })

  it('expired is expired', () => {
    expect(outcomeFor(sessionEvent('checkout.session.expired', { id: 'cs_5' }))).toEqual({
      outcome: 'expired',
      ref: { kind: 'session', sessionId: 'cs_5' },
    })
  })
})

describe('outcomeFor — the manual-capture PaymentIntent lifecycle', () => {
  it('amount_capturable_updated is authorized, found by order', () => {
    expect(
      outcomeFor(
        intentEvent('payment_intent.amount_capturable_updated', {
          id: 'pi_1',
          status: 'requires_capture',
          metadata: { orderNumber: 'ORD-TEST00001' } as Stripe.Metadata,
        })
      )
    ).toEqual({ outcome: 'authorized', ref: { kind: 'order', orderNumber: 'ORD-TEST00001' } })
  })

  it('succeeded is paid, found by order', () => {
    expect(
      outcomeFor(
        intentEvent('payment_intent.succeeded', { id: 'pi_2', status: 'succeeded', metadata: { orderNumber: 'ORD-TEST00002' } as Stripe.Metadata })
      )
    ).toEqual({ outcome: 'paid', ref: { kind: 'order', orderNumber: 'ORD-TEST00002' } })
  })

  it('canceled is cancelled, found by order', () => {
    expect(
      outcomeFor(
        intentEvent('payment_intent.canceled', { id: 'pi_3', status: 'canceled', metadata: { orderNumber: 'ORD-TEST00003' } as Stripe.Metadata })
      )
    ).toEqual({ outcome: 'cancelled', ref: { kind: 'order', orderNumber: 'ORD-TEST00003' } })
  })

  it('a PaymentIntent event without our orderNumber is nothing to do', () => {
    // An automatic-payment PI, or any PI we did not open — no metadata to act on.
    expect(outcomeFor(intentEvent('payment_intent.succeeded', { id: 'pi_x', metadata: {} as Stripe.Metadata }))).toBeNull()
    expect(outcomeFor(intentEvent('payment_intent.amount_capturable_updated', { id: 'pi_y' }))).toBeNull()
    expect(outcomeFor(intentEvent('payment_intent.canceled', { id: 'pi_z' }))).toBeNull()
  })
})

describe('isHandled', () => {
  it('recognises the three PaymentIntent lifecycle events', () => {
    expect(isHandled('payment_intent.amount_capturable_updated')).toBe(true)
    expect(isHandled('payment_intent.succeeded')).toBe(true)
    expect(isHandled('payment_intent.canceled')).toBe(true)
  })

  it('still recognises the four Checkout Session events', () => {
    expect(isHandled('checkout.session.completed')).toBe(true)
    expect(isHandled('checkout.session.async_payment_succeeded')).toBe(true)
    expect(isHandled('checkout.session.async_payment_failed')).toBe(true)
    expect(isHandled('checkout.session.expired')).toBe(true)
  })

  it('ignores an event it does not handle, even a PaymentIntent one', () => {
    expect(isHandled('payment_intent.created')).toBe(false)
    expect(isHandled('payment_intent.processing')).toBe(false)
    expect(
      outcomeFor(intentEvent('payment_intent.created', { id: 'pi_q', metadata: { orderNumber: 'ORD-TEST00001' } as Stripe.Metadata }))
    ).toBeNull()
  })
})
