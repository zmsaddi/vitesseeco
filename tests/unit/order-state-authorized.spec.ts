import { describe, expect, it } from 'vitest'
import {
  canTransition,
  holdsStock,
  stockWasDecremented,
  timestampFor,
} from '../../server/services/orderState'
import { ORDER_STATUSES, type OrderStatus } from '../../shared/schemas'

// `authorized` is money held at checkout and not yet captured: it sits between
// awaiting_payment and paid.
describe('the authorized (held) state', () => {
  it('is a declared status', () => {
    expect(ORDER_STATUSES).toContain('authorized')
  })

  it('is reachable from awaiting_payment', () => {
    expect(canTransition('awaiting_payment', 'authorized')).toBe(true)
  })

  it('exits only to paid and cancelled', () => {
    const exits = ORDER_STATUSES.filter((to) => canTransition('authorized', to))
    expect([...exits].sort()).toEqual(['cancelled', 'paid'])
    expect(canTransition('authorized', 'processing')).toBe(false)
    expect(canTransition('authorized', 'shipped')).toBe(false)
  })

  it('can never move backwards', () => {
    for (const earlier of ['draft', 'awaiting_payment'] as OrderStatus[]) {
      expect(canTransition('authorized', earlier)).toBe(false)
    }
  })

  it('keeps both exits of awaiting_payment, so the instalment path still goes straight to paid', () => {
    expect(canTransition('awaiting_payment', 'paid')).toBe(true)
    expect(canTransition('awaiting_payment', 'cancelled')).toBe(true)
  })

  it('holds stock without having decremented it', () => {
    // A hold has not left the shelf; capture is what decrements.
    expect(holdsStock('authorized')).toBe(true)
    expect(stockWasDecremented('authorized')).toBe(false)
  })

  it('stamps authorizedAt', () => {
    expect(timestampFor('authorized')).toBe('authorizedAt')
  })
})
