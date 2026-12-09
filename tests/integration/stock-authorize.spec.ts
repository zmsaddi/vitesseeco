/**
 * Stock through the `authorized` state, against a real database.
 *
 * Authorizing holds money at the provider, not stock: the units stay reserved
 * (never decremented) for the whole authorization window, capture turns the
 * hold into a decrement exactly once, and a void gives the hold back without
 * ever touching on_hand.
 */
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { confirmAndCapture, markOrderAuthorized, releaseAuthorizedHold } from '../../server/services/orders'
import { reserveStock } from '../../server/services/stock'
import { closePool, hasDatabase, inTransaction, resetDatabase, schema, seedOrder, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'
const DAY_MS = 24 * 60 * 60 * 1000

const runInTest = { runTransaction: inTransaction }

/** An awaiting_payment order with its items and a live hold, as checkout leaves it. */
async function orderHolding(quantity: number, overrides = {}) {
  const orderId = await seedOrder({ status: 'awaiting_payment', ...overrides })
  await testDb().insert(schema.orderItems).values({
    orderId,
    productId: BIKE,
    nameSnapshot: 'Bike',
    unitPriceCents: 95000,
    quantity,
    lineTotalCents: 95000 * quantity,
  })
  await inTransaction((tx) => reserveStock(tx, orderId, [{ productId: BIKE, quantity }]))
  const rows = await testDb().execute<{ order_number: string }>(
    sql`SELECT order_number FROM orders WHERE id = ${orderId}`
  )
  return { orderId, orderNumber: rows.rows[0]?.order_number as string }
}

async function statusOf(orderNumber: string): Promise<string> {
  const rows = await testDb().execute<{ status: string }>(
    sql`SELECT status FROM orders WHERE order_number = ${orderNumber}`
  )
  return rows.rows[0]?.status as string
}

async function onHand(): Promise<number> {
  const rows = await testDb().execute<{ on_hand: number }>(
    sql`SELECT on_hand FROM inventory WHERE product_id = ${BIKE}`
  )
  return Number(rows.rows[0]?.on_hand)
}

async function reservations(orderId: string) {
  const rows = await testDb().execute<{ expires_at: Date; settled_at: Date | null; quantity: number }>(
    sql`SELECT expires_at, settled_at, quantity FROM stock_reservations WHERE order_id = ${orderId}`
  )
  return rows.rows
}

describe.skipIf(!hasDatabase)('stock through authorized', () => {
  afterAll(async () => {
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedProduct(BIKE, 10)
  })

  it('authorizing keeps the units reserved, stretches the hold to the card window and leaves on_hand alone', async () => {
    const { orderId, orderNumber } = await orderHolding(2)

    const result = await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })

    expect(result).toEqual({ changed: true, from: 'awaiting_payment', hold: 'stretched' })
    expect(await statusOf(orderNumber)).toBe('authorized')
    expect(await onHand()).toBe(10)
    const held = await reservations(orderId)
    expect(held).toHaveLength(1)
    expect(held[0]?.settled_at).toBeNull()
    expect(new Date(held[0]!.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * DAY_MS)
  })

  it('the paypal window is shorter than the card window', async () => {
    const { orderId, orderNumber } = await orderHolding(1)
    await markOrderAuthorized(orderNumber, { window: 'paypal', ...runInTest })
    const expires = new Date((await reservations(orderId))[0]!.expires_at).getTime()
    expect(expires).toBeGreaterThan(Date.now() + 2 * DAY_MS)
    expect(expires).toBeLessThan(Date.now() + 4 * DAY_MS)
  })

  it('capture consumes the hold: on_hand drops once and nothing stays live', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })

    const result = await confirmAndCapture(orderNumber, runInTest)

    expect(result).toEqual({ changed: true, from: 'authorized' })
    expect(await statusOf(orderNumber)).toBe('paid')
    expect(await onHand()).toBe(8)
    expect((await reservations(orderId)).filter((r) => r.settled_at === null)).toHaveLength(0)
  })

  it('void releases the hold and never touches on_hand', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })

    const result = await releaseAuthorizedHold(orderNumber, runInTest)

    expect(result).toEqual({ changed: true, from: 'authorized' })
    expect(await statusOf(orderNumber)).toBe('cancelled')
    expect(await onHand()).toBe(10)
    const held = await reservations(orderId)
    expect(held.filter((r) => r.settled_at === null)).toHaveLength(0)
  })

  it('a second capture is a no-op and does not decrement again', async () => {
    const { orderNumber } = await orderHolding(2)
    await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })
    await confirmAndCapture(orderNumber, runInTest)

    const replay = await confirmAndCapture(orderNumber, runInTest)

    expect(replay.changed).toBe(false)
    expect(await onHand()).toBe(8)
  })

  it('a second void is a no-op', async () => {
    const { orderNumber } = await orderHolding(2)
    await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })
    await releaseAuthorizedHold(orderNumber, runInTest)

    const replay = await releaseAuthorizedHold(orderNumber, runInTest)

    expect(replay.changed).toBe(false)
    expect(await onHand()).toBe(10)
  })

  /** Lapse an order's hold deterministically, without waiting on the clock. */
  async function lapseHold(orderId: string) {
    await testDb().execute(
      sql`UPDATE stock_reservations SET expires_at = now() - interval '1 hour' WHERE order_id = ${orderId}`
    )
  }

  it('a lapsed hold whose units are gone reports short, never throws, and the order is still authorized', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await lapseHold(orderId)
    // Another checkout takes what the lapsed hold had protected: 9 of 10 held, 1 free, 2 needed.
    const otherId = await seedOrder({ status: 'awaiting_payment' })
    await inTransaction((tx) => reserveStock(tx, otherId, [{ productId: BIKE, quantity: 9 }]))

    const result = await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })

    expect(result).toEqual({ changed: true, from: 'awaiting_payment', hold: 'short' })
    expect(await statusOf(orderNumber)).toBe('authorized')
    expect(await onHand()).toBe(10)
  })

  it('a lapsed hold whose units are still free is retaken for the card window', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await lapseHold(orderId)

    const result = await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })

    expect(result).toEqual({ changed: true, from: 'awaiting_payment', hold: 'retaken' })
    expect(await statusOf(orderNumber)).toBe('authorized')
    expect(await onHand()).toBe(10)
    const live = (await reservations(orderId)).filter(
      (r) => r.settled_at === null && new Date(r.expires_at).getTime() > Date.now()
    )
    expect(live.length).toBeGreaterThan(0)
    for (const r of live) expect(new Date(r.expires_at).getTime()).toBeGreaterThan(Date.now() + 6 * DAY_MS)
  })

  it('authorizing an order that is already authorized or paid changes nothing', async () => {
    const { orderId, orderNumber } = await orderHolding(2)
    await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })
    const before = (await reservations(orderId))[0]!.expires_at

    const again = await markOrderAuthorized(orderNumber, { window: 'paypal', ...runInTest })
    expect(again).toEqual({ changed: false, from: 'authorized', hold: 'n/a' })
    expect((await reservations(orderId))[0]!.expires_at).toEqual(before)

    await confirmAndCapture(orderNumber, runInTest)
    const late = await markOrderAuthorized(orderNumber, { window: 'card', ...runInTest })
    expect(late).toEqual({ changed: false, from: 'paid', hold: 'n/a' })
    expect(await statusOf(orderNumber)).toBe('paid')
  })
})
