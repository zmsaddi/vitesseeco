/**
 * Placing an order, against a real database.
 *
 * The property under test is that a REFUSED order leaves nothing behind.
 *
 * The payment rules — a cash ceiling, a country restriction — can only be
 * checked against the real total, and the total exists only once the basket is
 * priced. That sequencing was used as a reason to check them in the route,
 * AFTER placeOrder had already returned. So a refused method answered 400
 * having written the order, its lines, its stock hold and its promotion
 * redemption, and the hold sat on the shelf until the sweep collected it an
 * hour later. Refusing a sale must not cost the shop a bike for an hour.
 *
 * Only the catalogue is stubbed here — it is a network read of someone else's
 * service. The database is real, which is the whole point: the assertion is
 * that the tables are empty, not that a function was not called.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql } from 'drizzle-orm'
import { AppError } from '../../shared/errors'
import { closePool, hasDatabase, inTransaction, resetDatabase, seedProduct, testDb } from './setup'

const BIKE = 'product-v20-noir'
/** Unpublished in the panel: the catalogue still knows its name, and no longer sells it. */
const HIDDEN = 'product-cargo-vert'
/** Deleted from the Studio: nothing is left to name it with. */
const DELETED = 'product-retired-2025'
/** A parcel: postage instead of the van, and the only thing MAGICFREE covers. */
const TUBE = 'product-magic-inner-tube-20x4-0'

vi.mock('../../server/catalog', async () => {
  const { basketShippingClass } = await import('../../shared/shippingClass')
  const catalogue = {
    [BIKE]: {
      id: BIKE,
      slug: 'v20-pro-noir',
      name: 'V20 Pro — Noir',
      color: 'Noir',
      image: null,
      price: 95000,
      compareAtPrice: null,
      sku: BIKE,
      productType: 'bike' as const,
      shippingClass: 'bulky' as const,
    },
    [TUBE]: {
      id: TUBE,
      slug: 'magic-inner-tube-20x4-0',
      name: 'Magic Inner Tube 20x4.0',
      color: 'Noir',
      image: null,
      price: 4199,
      compareAtPrice: null,
      sku: TUBE,
      productType: 'spare_part' as const,
      shippingClass: 'parcel' as const,
    },
  }
  return {
  getProductsByIds: async (ids: string[]) =>
    new Map(ids.filter((id) => id in catalogue).map((id) => [id, catalogue[id as keyof typeof catalogue]])),
  // The real rule, over the stubbed catalogue: a line the catalogue does not
  // know is bulky.
  basketClassFor: (products: Map<string, { shippingClass: 'bulky' | 'parcel' }>, ids: string[]) =>
    ids.some((id) => !products.has(id))
      ? 'bulky'
      : basketShippingClass(ids.map((id) => products.get(id)!.shippingClass)),
  getProductNames: async (ids: string[]) =>
    new Map(
      [
        [BIKE, 'V20 Pro — Noir'],
        [HIDDEN, 'Cargo — Vert'],
      ].filter(([id]) => ids.includes(id as string)) as Array<[string, string]>
    ),
  getPromo: async (code: string) =>
    code === 'MAGICFREE'
      ? {
          code: 'MAGICFREE',
          discountType: 'free_shipping',
          value: 0,
          minOrderValue: null,
          maxUses: 100,
          validFrom: null,
          validUntil: null,
          isActive: true,
          applicableProductIds: [TUBE],
          applicableProductTypes: [],
        }
      : code === 'VELO50'
        ? {
            code: 'VELO50',
            discountType: 'fixed',
            value: 5000,
            minOrderValue: null,
            maxUses: null,
            validFrom: null,
            validUntil: null,
            isActive: true,
            applicableProductIds: [],
            applicableProductTypes: ['bike'],
          }
        : null,
  // Stands in for the class filter in server/catalog/index.ts, which is unit
  // tested there: postage for a parcel basket, the van for anything else.
  shippingMethodsFor: async (_destination: unknown, _locale: unknown, basketClass = 'bulky') =>
    basketClass === 'parcel'
      ? [{ code: 'parcel-fr', name: 'Colis suivi', price: 499, freeAbove: null, estimatedDays: '2-4' }]
      : [{ code: 'own-fleet-fr', name: 'Livraison', price: 0, freeAbove: null, estimatedDays: null }],
  }
})

// Imported after the stub above is registered by vitest's hoisting, and after
// ./setup has pointed the production accessor at the scratch database.
const { placeOrder } = await import('../../server/services/orders')
const { priceBasket } = await import('../../server/services/pricing')


async function countOf(table: 'orders' | 'order_items' | 'stock_reservations' | 'promo_redemptions'): Promise<number> {
  const rows = await testDb().execute<{ count: string }>(
    sql`SELECT COUNT(*)::text AS count FROM ${sql.raw(table)}`
  )
  return Number(rows.rows[0]?.count ?? '0')
}

function order(overrides: Record<string, unknown> = {}) {
  return {
    lines: [{ productId: BIKE, quantity: 1 }],
    locale: 'fr' as const,
    paymentMethod: 'stripe' as const,
    shipping: { methodCode: 'own-fleet-fr', country: 'FR', postalCode: '86000' },
    idempotencyKey: crypto.randomUUID(),
    customer: null,
    guestEmail: 'guest@example.com',
    firstName: 'Sim',
    lastName: 'Client',
    phone: '+33745830049',
    runTransaction: inTransaction,
    read: testDb(),
    ...overrides,
  }
}

describe.skipIf(!hasDatabase)('placing an order', () => {
  afterAll(async () => {
    await closePool()
  })

  beforeEach(async () => {
    await resetDatabase()
    await seedProduct(BIKE, 5)
    await seedProduct(TUBE, 1000)
  })

  it('writes the order, its line and its hold when the method is allowed', async () => {
    const placed = await placeOrder(order() as never)

    expect(placed.orderNumber).toMatch(/^ORD-/)
    expect(await countOf('orders')).toBe(1)
    expect(await countOf('order_items')).toBe(1)
    expect(await countOf('stock_reservations')).toBe(1)
  })

  it('leaves no order, no line and no stock hold when the method is refused', async () => {
    // Cash on delivery is offered in Belgium and the Netherlands, never France.
    await expect(placeOrder(order({ paymentMethod: 'cod' }) as never)).rejects.toThrow()

    expect(await countOf('orders')).toBe(0)
    expect(await countOf('order_items')).toBe(0)
    expect(await countOf('stock_reservations')).toBe(0)
  })

  it('leaves the shelf untouched when the method is refused', async () => {
    // The consequence the shop feels: a hold taken by a request that was then
    // rejected still makes the bike unsellable to the next customer.
    await expect(placeOrder(order({ paymentMethod: 'cod' }) as never)).rejects.toThrow()

    const rows = await testDb().execute<{ on_hand: number }>(
      sql`SELECT on_hand FROM inventory WHERE product_id = ${BIKE}`
    )
    expect(rows.rows[0]?.on_hand).toBe(5)
  })

  it('refuses a basket holding products that left the catalogue, and says which', async () => {
    // One unpublished bike used to turn the whole basket into "Introuvable.":
    // the refusal was a NOT_FOUND whose details never reached the browser, so
    // the page could neither show the basket nor say which line was at fault.
    const error = await placeOrder(
      order({
        lines: [
          { productId: BIKE, quantity: 1 },
          { productId: HIDDEN, quantity: 1 },
          { productId: DELETED, quantity: 1 },
        ],
      }) as never
    ).catch((e: unknown) => e)

    expect(error).toBeInstanceOf(AppError)
    // Exactly what the browser receives.
    expect((error as AppError).toPublic()).toEqual({
      code: 'PRODUCT_UNAVAILABLE',
      messageKey: 'errors.product_unavailable',
      details: {
        unavailable: [
          { productId: HIDDEN, name: 'Cargo — Vert' },
          { productId: DELETED, name: null },
        ],
      },
    })
    expect(await countOf('orders')).toBe(0)
    expect(await countOf('stock_reservations')).toBe(0)
  })

  it('resolves a repeated key to the one order, rather than a second', async () => {
    // What keeps a double-clicked pay button, a retry and a lost response from
    // becoming three orders and three holds for one basket.
    const idempotencyKey = crypto.randomUUID()
    const first = await placeOrder(order({ idempotencyKey }) as never)
    const second = await placeOrder(order({ idempotencyKey }) as never)

    expect(second.orderNumber).toBe(first.orderNumber)
    expect(await countOf('orders')).toBe(1)
    expect(await countOf('stock_reservations')).toBe(1)
  })

  describe('parcels and free shipping', () => {
    const parcel = (overrides: Record<string, unknown> = {}) =>
      order({
        lines: [{ productId: TUBE, quantity: 2 }],
        shipping: { methodCode: 'parcel-fr', country: 'FR', postalCode: '75011' },
        ...overrides,
      })

    async function storedOrder(): Promise<{ shipping: number; total: number; promo: string | null }> {
      const rows = await testDb().execute<{ shipping_cents: number; total_cents: number; promo_code: string | null }>(
        sql`SELECT shipping_cents, total_cents, promo_code FROM orders`
      )
      const row = rows.rows[0]!
      return { shipping: Number(row.shipping_cents), total: Number(row.total_cents), promo: row.promo_code }
    }

    it('charges a basket of tubes the parcel rate, written on the order', async () => {
      await placeOrder(parcel() as never)
      expect(await storedOrder()).toEqual({ shipping: 499, total: 2 * 4199 + 499, promo: null })
    })

    it('refuses the parcel rate for a basket with a bike in it, and writes nothing', async () => {
      const mixed = parcel({ lines: [{ productId: TUBE, quantity: 1 }, { productId: BIKE, quantity: 1 }] })
      await expect(placeOrder(mixed as never)).rejects.toThrow()
      expect(await countOf('orders')).toBe(0)
      expect(await countOf('stock_reservations')).toBe(0)
    })

    it('waives the postage with MAGICFREE and records what the use was worth', async () => {
      await placeOrder(parcel({ promoCode: 'magicfree' }) as never)
      expect(await storedOrder()).toEqual({ shipping: 0, total: 2 * 4199, promo: 'MAGICFREE' })
      const redemptions = await testDb().execute<{ code: string; discount_cents: number }>(
        sql`SELECT code, discount_cents FROM promo_redemptions`
      )
      expect(redemptions.rows.map((row) => ({ code: row.code, cents: Number(row.discount_cents) }))).toEqual([
        { code: 'MAGICFREE', cents: 499 },
      ])
    })

    it('refuses cash on delivery for a parcel, even where the van takes cash, and writes nothing', async () => {
      // NL takes cash on delivery for the van; a parcel goes by post.
      const byPost = parcel({
        shipping: { methodCode: 'parcel-fr', country: 'NL', postalCode: '1011' },
        paymentMethod: 'cod',
      })
      await expect(placeOrder(byPost as never)).rejects.toThrow(AppError)
      expect(await countOf('orders')).toBe(0)
      expect(await countOf('stock_reservations')).toBe(0)
    })

    it('refuses MAGICFREE when anything but the tube is in the basket — the van is not free', async () => {
      const mixed = order({
        lines: [{ productId: TUBE, quantity: 1 }, { productId: BIKE, quantity: 1 }],
        promoCode: 'MAGICFREE',
      })
      await expect(placeOrder(mixed as never)).rejects.toThrow()
      expect(await countOf('orders')).toBe(0)
      expect(await countOf('promo_redemptions')).toBe(0)
    })
  })

  describe('a fixed code restricted to bikes', () => {
    async function storedOrder(): Promise<{ subtotal: number; discount: number; total: number; promo: string | null }> {
      const rows = await testDb().execute<{
        subtotal_cents: number
        discount_cents: number
        total_cents: number
        promo_code: string | null
      }>(sql`SELECT subtotal_cents, discount_cents, total_cents, promo_code FROM orders`)
      const row = rows.rows[0]!
      return {
        subtotal: Number(row.subtotal_cents),
        discount: Number(row.discount_cents),
        total: Number(row.total_cents),
        promo: row.promo_code,
      }
    }

    it('takes 50 € off the bike, none of it off the tube beside it, and writes it on the order', async () => {
      const mixed = { lines: [{ productId: BIKE, quantity: 1 }, { productId: TUBE, quantity: 1 }], promoCode: 'velo50' }

      const priced = await priceBasket({ ...mixed, locale: 'fr' })
      expect(priced.discount).toBe(5000)
      expect(priced.lines.map((line) => [line.productId, line.discount])).toEqual([
        [BIKE, 5000],
        [TUBE, 0],
      ])

      await placeOrder(order(mixed) as never)
      expect(await storedOrder()).toEqual({
        subtotal: 95000 + 4199,
        discount: 5000,
        total: 95000 + 4199 - 5000,
        promo: 'VELO50',
      })
      const redemptions = await testDb().execute<{ code: string; discount_cents: number }>(
        sql`SELECT code, discount_cents FROM promo_redemptions`
      )
      expect(redemptions.rows.map((row) => ({ code: row.code, cents: Number(row.discount_cents) }))).toEqual([
        { code: 'VELO50', cents: 5000 },
      ])
    })

    it('refuses the code on a basket with no bike, and writes nothing', async () => {
      const priced = await priceBasket({ lines: [{ productId: TUBE, quantity: 2 }], locale: 'fr', promoCode: 'VELO50' })
      expect(priced.promo).toEqual({ code: 'VELO50', applied: false, reason: 'not_applicable' })
      expect(priced.discount).toBe(0)
      expect(priced.lines.map((line) => line.discount)).toEqual([0])

      const tubes = order({
        lines: [{ productId: TUBE, quantity: 2 }],
        shipping: { methodCode: 'parcel-fr', country: 'FR', postalCode: '75011' },
        promoCode: 'VELO50',
      })
      await expect(placeOrder(tubes as never)).rejects.toThrow(AppError)
      expect(await countOf('orders')).toBe(0)
      expect(await countOf('promo_redemptions')).toBe(0)
    })
  })
})
