/**
 * The held-payment mapping of the confirmation page's status endpoint.
 *
 * The endpoint is driven through its real handler: `defineRoute` is mocked to
 * an identity wrapper (returns the route untouched) so the production handler
 * runs exactly as written, minus the access/rate-limit/zod layer the mapping
 * does not depend on; only its two outside reads are replaced — the order
 * lookup and Stripe. What is asserted is the mapping branches:
 *  - our row says `authorized`  -> `authorized` (before the paid catch-all),
 *  - complete + unpaid + intent in requires_capture -> `authorized`,
 *  - complete + unpaid + no capturable intent       -> `processing`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  order: null as null | { orderNumber: string; status: string },
  session: null as unknown,
}))

vi.mock('../../server/services/orders', () => ({
  findOrderByStripeSession: vi.fn(async () => state.order),
}))
vi.mock('../../server/payments/stripe', () => ({
  stripe: () => ({ checkout: { sessions: { retrieve: vi.fn(async () => state.session) } } }),
}))
vi.mock('../../server/security/handler', () => ({
  // Hand the route's own handler back so it is called exactly as written.
  defineRoute: (route: { handler: (ctx: unknown) => unknown }) => route,
}))

import route from '../../server/api/checkout/session-status.get'

const SESSION = 'cs_test_abc123'
const run = () => (route as unknown as { handler: (c: unknown) => Promise<{ state: string; orderNumber: string }> }).handler({
  query: { session: SESSION },
})

beforeEach(() => {
  state.order = { orderNumber: 'VE-1', status: 'awaiting_payment' }
  state.session = null
})

describe('session-status held mapping', () => {
  it('an order already authorized in the database answers authorized, not paid', async () => {
    state.order = { orderNumber: 'VE-1', status: 'authorized' }
    expect(await run()).toEqual({ state: 'authorized', orderNumber: 'VE-1' })
  })

  it('a paid order still answers paid', async () => {
    state.order = { orderNumber: 'VE-1', status: 'paid' }
    expect((await run()).state).toBe('paid')
  })

  it('complete + unpaid with the intent in requires_capture is authorized', async () => {
    state.session = { status: 'complete', payment_status: 'unpaid', payment_intent: { status: 'requires_capture' } }
    expect((await run()).state).toBe('authorized')
  })

  it('complete + unpaid with no capturable intent is processing', async () => {
    state.session = { status: 'complete', payment_status: 'unpaid', payment_intent: { status: 'processing' } }
    expect((await run()).state).toBe('processing')
    state.session = { status: 'complete', payment_status: 'unpaid', payment_intent: 'pi_unexpanded' }
    expect((await run()).state).toBe('processing')
  })

  it('complete + paid is paid', async () => {
    state.session = { status: 'complete', payment_status: 'paid', payment_intent: null }
    expect((await run()).state).toBe('paid')
  })
})
