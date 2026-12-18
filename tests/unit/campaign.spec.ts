import { describe, expect, it } from 'vitest'
import {
  CURRENT_CAMPAIGN,
  campaignSeenKey,
  campaignStatus,
  type CampaignDefinition,
  type CampaignPromo,
} from '../../shared/campaign'

/**
 * The campaign status decides whether a page may say "free shipping" and count
 * down a number. Every case here is a way the banner could otherwise make a
 * claim the till would not honour.
 */
const campaign: CampaignDefinition = {
  id: 'test-campaign',
  productSlug: 'test-product',
  promoCode: 'MAGICFREE',
  startsAt: '2026-12-03T00:00:00+01:00',
  endsAt: '2027-01-31T23:59:59+01:00',
}

const during = new Date('2026-12-15T12:00:00+01:00')

function freeShipping(overrides: Partial<CampaignPromo> = {}): CampaignPromo {
  return {
    discountType: 'free_shipping',
    isActive: true,
    maxUses: 100,
    validFrom: null,
    validUntil: null,
    ...overrides,
  }
}

const status = (
  promo: CampaignPromo | null,
  redemptions = 0,
  now = during,
  productId?: string
) => campaignStatus({ campaign, now, promo, redemptions, productId })

describe('campaign window', () => {
  it('is hidden before it starts, to the second', () => {
    expect(status(freeShipping(), 0, new Date('2026-12-02T23:59:59+01:00'))).toEqual({
      state: 'hidden',
      reason: 'not_started',
    })
    // Midnight in Paris is 23:00 UTC the evening before — the server runs in UTC.
    expect(status(freeShipping(), 0, new Date('2026-12-02T23:00:00Z')).state).toBe('live_free_shipping')
  })

  it('is hidden once it has ended, even with the code still live', () => {
    expect(status(freeShipping(), 0, new Date('2027-01-31T23:59:59+01:00')).state).toBe('live_free_shipping')
    expect(status(freeShipping(), 0, new Date('2027-02-01T00:00:00+01:00'))).toEqual({
      state: 'hidden',
      reason: 'ended',
    })
  })

  it('is hidden when its dates cannot be read or run backwards', () => {
    const broken = { ...campaign, endsAt: 'end of January' }
    expect(campaignStatus({ campaign: broken, now: during, promo: freeShipping(), redemptions: 0 })).toEqual({
      state: 'hidden',
      reason: 'invalid_dates',
    })
    const backwards = { ...campaign, endsAt: '2026-12-01T00:00:00+01:00' }
    expect(
      campaignStatus({ campaign: backwards, now: during, promo: freeShipping(), redemptions: 0 }).state
    ).toBe('hidden')
  })
})

describe('free shipping is offered only while the code genuinely gives it', () => {
  it('still promotes the product when the code does not exist', () => {
    // Today's catalogue cannot express a free-shipping code at all, so null is
    // the normal answer until it can — never an error.
    expect(status(null)).toEqual({ state: 'live_without_free_shipping', reason: 'missing' })
  })

  it('does not offer an inactive code', () => {
    expect(status(freeShipping({ isActive: false }))).toEqual({
      state: 'live_without_free_shipping',
      reason: 'inactive',
    })
  })

  it('does not call a percentage or fixed discount free shipping', () => {
    expect(status(freeShipping({ discountType: 'percentage' })).state).toBe('live_without_free_shipping')
    expect(status(freeShipping({ discountType: 'fixed' }))).toEqual({
      state: 'live_without_free_shipping',
      reason: 'not_free_shipping',
    })
  })

  it('does not offer a code restricted to other products', () => {
    const promo = freeShipping({ applicableProductIds: ['another-product'] })
    expect(status(promo, 0, during, 'magic-id')).toEqual({
      state: 'live_without_free_shipping',
      reason: 'not_for_this_product',
    })
    expect(status(freeShipping({ applicableProductIds: ['magic-id'] }), 0, during, 'magic-id').state).toBe(
      'live_free_shipping'
    )
    // An empty restriction is no restriction.
    expect(status(freeShipping({ applicableProductIds: [] }), 0, during, 'magic-id').state).toBe(
      'live_free_shipping'
    )
  })

  it('reads a product-type restriction the way the till does', () => {
    const onParts = freeShipping({ applicableProductTypes: ['spare_part'] })
    const at = (productType?: string) =>
      campaignStatus({ campaign, now: during, promo: onParts, redemptions: 0, productId: 'magic-id', productType })
    expect(at('spare_part').state).toBe('live_free_shipping')
    expect(at('bike')).toEqual({ state: 'live_without_free_shipping', reason: 'not_for_this_product' })
    expect(at(undefined)).toEqual({ state: 'live_without_free_shipping', reason: 'not_for_this_product' })
  })

  it('respects the code’s own validity window', () => {
    const notYet = freeShipping({ validFrom: new Date('2026-12-20T00:00:00+01:00') })
    expect(status(notYet)).toEqual({ state: 'live_without_free_shipping', reason: 'not_yet_valid' })

    const expired = freeShipping({ validUntil: new Date('2026-12-10T00:00:00+01:00') })
    expect(status(expired)).toEqual({ state: 'live_without_free_shipping', reason: 'expired' })
  })

  it('stops offering the code once every use is taken', () => {
    expect(status(freeShipping({ maxUses: 100 }), 100)).toEqual({
      state: 'live_without_free_shipping',
      reason: 'exhausted',
    })
    // More rows than uses can exist after a manual correction; still exhausted.
    expect(status(freeShipping({ maxUses: 100 }), 104).state).toBe('live_without_free_shipping')
  })
})

describe('what a live offer states', () => {
  it('counts the uses left from the redemptions recorded', () => {
    expect(status(freeShipping({ maxUses: 100 }), 63)).toMatchObject({
      state: 'live_free_shipping',
      code: 'MAGICFREE',
      remaining: 37,
      maxUses: 100,
    })
    expect(status(freeShipping({ maxUses: 100 }), 99)).toMatchObject({ remaining: 1 })
  })

  it('states no count when the code has no limit', () => {
    expect(status(freeShipping({ maxUses: null }), 5000)).toMatchObject({
      state: 'live_free_shipping',
      remaining: null,
      maxUses: null,
    })
  })

  it('ends the offer at the campaign end, or earlier when the code expires first', () => {
    const live = status(freeShipping())
    expect(live.state === 'live_free_shipping' && live.until.toISOString()).toBe('2027-01-31T22:59:59.000Z')

    const sooner = new Date('2027-01-10T23:59:59+01:00')
    const early = status(freeShipping({ validUntil: sooner }))
    expect(early.state === 'live_free_shipping' && early.until.getTime()).toBe(sooner.getTime())

    // A code that outlives the campaign does not stretch the campaign.
    const later = status(freeShipping({ validUntil: new Date('2027-06-30T00:00:00+02:00') }))
    expect(later.state === 'live_free_shipping' && later.until.toISOString()).toBe('2027-01-31T22:59:59.000Z')
  })

  it('carries a minimum order value so the banner can state it', () => {
    expect(status(freeShipping({ minOrderValue: 2000 }))).toMatchObject({ minOrderValue: 2000 })
    expect(status(freeShipping())).toMatchObject({ minOrderValue: null })
  })
})

describe('the declared campaign', () => {
  it('is the Magic Inner Tube with MAGICFREE, over a window that reads', () => {
    expect(CURRENT_CAMPAIGN).toMatchObject({
      id: 'magic-inner-tube',
      productSlug: 'magic-inner-tube-20x4-0',
      promoCode: 'MAGICFREE',
    })
    expect(Date.parse(CURRENT_CAMPAIGN.startsAt)).toBeLessThan(Date.parse(CURRENT_CAMPAIGN.endsAt))
  })

  it('keys the overlay memory by campaign, so the next campaign is shown afresh', () => {
    expect(campaignSeenKey('magic-inner-tube')).not.toBe(campaignSeenKey('next-campaign'))
  })
})
