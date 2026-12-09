/**
 * The second sweep: void authorizations the owner never acted on.
 *
 * An `authorized` order holds the customer's money at the provider and the
 * shop's stock on our side, waiting for the owner to capture or cancel. If the
 * owner forgets, the provider's authorization window lapses (a card hold ~7
 * days, PayPal ~3) and the money would be released by the provider anyway — but
 * our stock would stay held forever, exactly the stranded-inventory failure the
 * whole maintenance file exists to prevent.
 *
 * So, past its window, the authorization is VOIDED at the provider and the hold
 * RELEASED — unless the provider now reports the money was in fact captured, in
 * which case the order is reconciled to `paid` instead of being thrown away.
 *
 * Every case here injects a fake settler into `runMaintenance`, so the provider
 * is never actually called: the DB transition under each outcome is what is
 * under test, exactly as the sibling suite injects a fake payment probe.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { runMaintenance } from '../../server/services/maintenance'
import type { AuthProbeTarget, AuthorizationOutcome } from '../../server/payments/reconcile'
import { markOrderAuthorized } from '../../server/services/orders'
import { readAvailability, reserveStock } from '../../server/services/stock'
import {
  closePool,
  hasDatabase,
  inTransaction,
  resetDatabase,
  schema,
  seedOrder,
  seedProduct,
  testDb,
} from './setup'

const BIKE = 'product-v20-noir'

/** The awaiting_payment sweep's probe. Never consulted here — no such orders — but kept off the network. */
const noProbe = async () => 'unknown' as const

async function addItem(orderId: string, productId: string, quantity: number): Promise<void> {
  await testDb().insert(schema.orderItems).values({
    orderId,
    productId,
    sku: productId,
    nameSnapshot: 'V20 Pro — Noir',
    unitPriceCents: 95000,
    quantity,
    lineTotalCents: 95000 * quantity,
  })
}

async function orderNumberOf(orderId: string): Promise<string> {
  const [row] = await testDb()
    .select({ orderNumber: schema.orders.orderNumber })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  if (!row) throw new Error('orderNumberOf: no such order')
  return row.orderNumber
}

async function statusOf(orderId: string): Promise<string | undefined> {
  const [row] = await testDb()
    .select({ status: schema.orders.status })
    .from(schema.orders)
    .where(sql`${schema.orders.id} = ${orderId}`)
  return row?.status
}

/** Push an order's authorized_at into the past, so a window can lapse without waiting days. */
async function ageAuthorization(orderId: string, days: number): Promise<void> {
  await testDb().execute(
    sql`UPDATE orders SET authorized_at = NOW() - (${days} || ' days')::interval WHERE id = ${orderId}`
  )
}

/**
 * Seed an order already in `authorized`, with a live stock hold.
 *
 * The real path: an awaiting_payment order, its stock reserved, then
 * markOrderAuthorized — which flips the state, stamps authorized_at, and
 * stretches the hold to the provider's window. authorized_at is then aged
 * separately by each case.
 */
async function authorizedOrder(
  window: 'card' | 'paypal',
  overrides: Parameters<typeof seedOrder>[0] = {}
): Promise<{ id: string; number: string }> {
  const paymentMethod = window === 'paypal' ? 'paypal' : 'stripe'
  const id = await seedOrder({ status: 'awaiting_payment', paymentMethod, ...overrides })
  await addItem(id, BIKE, 2)
  await inTransaction((tx) => reserveStock(tx, id, [{ productId: BIKE, quantity: 2 }]))
  const number = await orderNumberOf(id)
  const moved = await markOrderAuthorized(number, { window, runTransaction: inTransaction })
  if (!moved.changed) throw new Error('authorizedOrder: order did not move to authorized')
  return { id, number }
}

describe.skipIf(!hasDatabase)('the sweep voids authorizations the owner never acted on', () => {
  afterAll(async () => {
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
  })

  it('voids a card authorization past its 7-day window: order cancelled, stock given back', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('card', { stripeSessionId: 'cs_test_lapsed_card' })
    // Two bikes held while authorized; one left on sale.
    expect((await readAvailability(testDb(), [BIKE])).get(BIKE)?.available).toBe(3)
    await ageAuthorization(id, 8)

    const report = await runMaintenance(inTransaction, testDb(), noProbe, async () => 'released')

    expect(report.authorizationsVoided).toContain(await orderNumberOf(id))
    expect(await statusOf(id)).toBe('cancelled')
    // The outcome that matters: the bikes are sellable again.
    expect((await readAvailability(testDb(), [BIKE])).get(BIKE)?.available).toBe(5)
  })

  it('reconciles to paid when the provider reports the authorization was captured', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('card', { stripeSessionId: 'cs_test_captured' })
    await ageAuthorization(id, 8)

    const report = await runMaintenance(inTransaction, testDb(), noProbe, async () => 'reconcile_paid')

    expect(await statusOf(id)).toBe('paid')
    expect(report.ordersReconciledPaid).toContain(await orderNumberOf(id))
    expect(report.authorizationsVoided).not.toContain(await orderNumberOf(id))
  })

  it('leaves an authorization still inside its window untouched, without asking the provider', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('card', { stripeSessionId: 'cs_test_fresh' })
    await ageAuthorization(id, 1) // one day old; the card window is seven

    const settle = vi.fn(async (_: AuthProbeTarget): Promise<AuthorizationOutcome> => 'released')
    const report = await runMaintenance(inTransaction, testDb(), noProbe, settle)

    expect(settle).not.toHaveBeenCalled()
    const number = await orderNumberOf(id)
    expect(report.authorizationsVoided).not.toContain(number)
    expect(report.ordersReconciledPaid).not.toContain(number)
    expect(report.ordersDeferred).not.toContain(number)
    expect(await statusOf(id)).toBe('authorized')
  })

  it('defers a lapsed authorization the provider could not settle, leaving it authorized', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('card', { stripeSessionId: 'cs_test_defer' })
    await ageAuthorization(id, 8)

    const report = await runMaintenance(inTransaction, testDb(), noProbe, async () => 'defer')

    const number = await orderNumberOf(id)
    expect(report.ordersDeferred).toContain(number)
    expect(report.authorizationsVoided).not.toContain(number)
    expect(await statusOf(id)).toBe('authorized')
    // Nothing released: the units are still held against the live order.
    expect((await readAvailability(testDb(), [BIKE])).get(BIKE)?.available).toBe(3)
  })

  it('voids a PayPal authorization past its 3-day window', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('paypal', { stripeSessionId: null, paypalAuthorizationId: 'AUTH-LAPSED-1' })
    await ageAuthorization(id, 4) // PayPal honours ~3 days

    const report = await runMaintenance(inTransaction, testDb(), noProbe, async () => 'released')

    expect(report.authorizationsVoided).toContain(await orderNumberOf(id))
    expect(await statusOf(id)).toBe('cancelled')
    expect((await readAvailability(testDb(), [BIKE])).get(BIKE)?.available).toBe(5)
  })

  it('hands the settler the order identifiers it needs to reach the provider', async () => {
    await seedProduct(BIKE, 5)
    const { id } = await authorizedOrder('paypal', {
      stripeSessionId: null,
      paypalAuthorizationId: 'AUTH-PLUMBING',
    })
    await ageAuthorization(id, 4)

    const seen: AuthProbeTarget[] = []
    await runMaintenance(inTransaction, testDb(), noProbe, async (target) => {
      seen.push(target)
      return 'defer'
    })

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      orderNumber: await orderNumberOf(id),
      paymentMethod: 'paypal',
      stripeSessionId: null,
      paypalAuthorizationId: 'AUTH-PLUMBING',
    })
  })
})
