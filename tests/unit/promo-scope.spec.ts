import { describe, expect, it } from 'vitest'
import { isScoped, promoCovers, scopedDiscount } from '../../shared/promoScope'
import type { Cents } from '../../shared/money'

/**
 * A code "on bikes" must take its money from the bikes. Before this, a fixed or
 * percentage code ignored its product list entirely, so "50 € off a bike"
 * would have taken 50 € off a 60 € helmet.
 */
const BIKE = { productId: 'bike-noir', productType: 'bike', lineTotal: 95000 as Cents }
const BIKE_2 = { productId: 'bike-vert', productType: 'bike', lineTotal: 150000 as Cents }
const HELMET = { productId: 'helmet', productType: 'accessory', lineTotal: 6000 as Cents }
const TUBE = { productId: 'tube', productType: 'spare_part', lineTotal: 4199 as Cents }

const onBikes = { applicableProductTypes: ['bike'] }
const fixed = (value: number, scope: object = onBikes) => ({ discountType: 'fixed' as const, value, ...scope })
const percent = (value: number, scope: object = onBikes) => ({ discountType: 'percentage' as const, value, ...scope })

describe('promoCovers', () => {
  it('covers everything when the code names neither products nor types', () => {
    expect(isScoped({})).toBe(false)
    expect(isScoped({ applicableProductIds: [], applicableProductTypes: null })).toBe(false)
    expect(promoCovers({}, HELMET)).toBe(true)
  })

  it('covers a product by its type, including one added to the catalogue later', () => {
    expect(isScoped(onBikes)).toBe(true)
    expect(promoCovers(onBikes, BIKE)).toBe(true)
    expect(promoCovers(onBikes, { productId: 'bike-added-tomorrow', productType: 'bike' })).toBe(true)
    expect(promoCovers(onBikes, HELMET)).toBe(false)
  })

  it('covers a product named by id, whatever its type', () => {
    expect(promoCovers({ applicableProductIds: ['tube'] }, TUBE)).toBe(true)
    expect(promoCovers({ applicableProductIds: ['tube'] }, BIKE)).toBe(false)
  })

  it('covers the union of named products and named types', () => {
    const scope = { applicableProductIds: ['tube'], applicableProductTypes: ['bike'] }
    expect(promoCovers(scope, TUBE)).toBe(true)
    expect(promoCovers(scope, BIKE)).toBe(true)
    expect(promoCovers(scope, HELMET)).toBe(false)
  })

  it('does not cover a product whose type is unknown when the code is scoped by type', () => {
    expect(promoCovers(onBikes, { productId: 'x' })).toBe(false)
    expect(promoCovers(onBikes, { productId: 'x', productType: null })).toBe(false)
  })
})

describe('scopedDiscount', () => {
  it('takes a fixed amount from the bike, and none of it from the helmet beside it', () => {
    const result = scopedDiscount(fixed(5000), [BIKE, HELMET])
    expect(result).toEqual({ discount: 5000, shares: [5000, 0] })
  })

  it('refuses a bike code on a basket with no bike in it', () => {
    expect(scopedDiscount(fixed(5000), [HELMET, TUBE])).toBeNull()
  })

  it('never takes more than the bikes cost, even when the rest of the basket could absorb it', () => {
    const cheap = { productId: 'bike-cheap', productType: 'bike', lineTotal: 3000 as Cents }
    expect(scopedDiscount(fixed(10000), [cheap, HELMET])).toEqual({ discount: 3000, shares: [3000, 0] })
  })

  it('takes a fixed amount once per order, spread across several bikes by value', () => {
    const result = scopedDiscount(fixed(10000), [BIKE, HELMET, BIKE_2])
    expect(result?.discount).toBe(10000)
    expect(result?.shares[1]).toBe(0)
    expect((result?.shares[0] ?? 0) + (result?.shares[2] ?? 0)).toBe(10000)
    // By value: the dearer bike carries the larger share.
    expect(result?.shares[2]).toBeGreaterThan(result?.shares[0] ?? 0)
  })

  it('never hands a rounding cent to a line the code does not cover', () => {
    const odd = [
      { productId: 'a', productType: 'bike', lineTotal: 33333 as Cents },
      { productId: 'h', productType: 'accessory', lineTotal: 99999 as Cents },
      { productId: 'b', productType: 'bike', lineTotal: 33334 as Cents },
      { productId: 'c', productType: 'bike', lineTotal: 33333 as Cents },
    ]
    const result = scopedDiscount(fixed(10001), odd)
    expect(result?.shares[1]).toBe(0)
    expect(result?.shares.reduce((sum, share) => sum + share, 0)).toBe(10001)
  })

  it('takes a percentage of the bikes only', () => {
    expect(scopedDiscount(percent(10), [BIKE, HELMET])).toEqual({ discount: 9500, shares: [9500, 0] })
  })

  it('leaves an unscoped code exactly as it was: the whole basket, by value', () => {
    expect(scopedDiscount(fixed(5000, {}), [BIKE, HELMET])?.discount).toBe(5000)
    const shares = scopedDiscount(fixed(5000, {}), [BIKE, HELMET])?.shares ?? []
    expect(shares[1]).toBeGreaterThan(0)
    expect(shares[0]! + shares[1]!).toBe(5000)
    expect(scopedDiscount(percent(10, {}), [BIKE, HELMET])?.discount).toBe(10100)
  })
})
