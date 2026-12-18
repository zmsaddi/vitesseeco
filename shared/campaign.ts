/**
 * The campaign the home page is running, and whether it may say what it says.
 *
 * One declaration, read by the API route that resolves it and by the pages that
 * render it, so the dates, the product and the code cannot disagree between the
 * banner, the overlay and the checkout link they all build.
 *
 * The status is a pure function of the clock, the promotion as the owner
 * defined it in the catalogue, and the number of redemptions Postgres has
 * recorded. Nothing here reads either store: the route does, and hands the
 * answers in. That is what lets every rule below be tested without a database —
 * and they need to be, because each one is the difference between an offer and
 * a false one. EU consumer law treats urgency that is not real ("only 3 left",
 * "free shipping ends soon") as a misleading practice, so the banner may only
 * say "free shipping" while the code genuinely gives it, and may only count
 * down a number the database produced.
 */
import { isScoped, promoCovers } from './promoScope'

export interface CampaignDefinition {
  /** Stable identifier. Keys the visitor's "already seen" memory. */
  id: string
  /** The product the campaign promotes, by catalogue slug. */
  productSlug: string
  /** The promotion code that carries the campaign's free shipping. */
  promoCode: string
  /** ISO 8601 with an offset — the shop's own clock, stated, never implied. */
  startsAt: string
  endsAt: string
}

export const CURRENT_CAMPAIGN: CampaignDefinition = {
  id: 'magic-inner-tube',
  productSlug: 'magic-inner-tube-20x4-0',
  promoCode: 'MAGICFREE',
  startsAt: '2026-12-03T00:00:00+01:00',
  endsAt: '2027-01-31T23:59:59+01:00',
}

/**
 * The part of a promotion definition the status depends on.
 *
 * Structural rather than imported from server/catalog, because shared/ is read
 * by the browser too and must not pull the server's types along. The catalogue's
 * `PromoDefinition` satisfies it as it is — and keeps satisfying it as promotion
 * types are added, which is why `discountType` is a plain string here.
 */
export interface CampaignPromo {
  discountType: string
  isActive: boolean
  maxUses: number | null
  validFrom: Date | null
  validUntil: Date | null
  /** Cents. A threshold the banner must state, or it advertises an offer the till refuses. */
  minOrderValue?: number | null
  /** Empty or absent means the code is not restricted to particular products. */
  applicableProductIds?: readonly string[]
  /** Empty or absent means the code is not restricted to particular product types. */
  applicableProductTypes?: readonly string[]
}

/** Why the product is still promoted but free shipping is not offered. */
export type NoFreeShippingReason =
  | 'missing'
  | 'inactive'
  | 'not_free_shipping'
  | 'not_for_this_product'
  | 'not_yet_valid'
  | 'expired'
  | 'exhausted'

export type CampaignStatus =
  | { state: 'hidden'; reason: 'not_started' | 'ended' | 'invalid_dates' }
  | {
      state: 'live_free_shipping'
      code: string
      /** The earlier of the campaign's end and the code's own expiry. */
      until: Date
      /** Uses left, from the database. Null when the code has no limit. */
      remaining: number | null
      maxUses: number | null
      minOrderValue: number | null
    }
  | { state: 'live_without_free_shipping'; reason: NoFreeShippingReason }

/** The code's type that actually waives delivery. Anything else is not "free shipping". */
const FREE_SHIPPING = 'free_shipping'

export function campaignStatus(input: {
  campaign: CampaignDefinition
  now: Date
  /** The promotion as the catalogue defines it; null when no such code exists. */
  promo: CampaignPromo | null
  /** Redemptions already recorded for the code. */
  redemptions: number
  /** The promoted product's id, to check a product-restricted code covers it. */
  productId?: string
  /** The promoted product's type, to check a type-restricted code covers it. */
  productType?: string
}): CampaignStatus {
  const { campaign, now, promo, redemptions, productId, productType } = input
  const startsAt = Date.parse(campaign.startsAt)
  const endsAt = Date.parse(campaign.endsAt)
  const at = now.getTime()

  // A typo in a date must hide the campaign, not run it forever.
  if (Number.isNaN(startsAt) || Number.isNaN(endsAt) || endsAt < startsAt) {
    return { state: 'hidden', reason: 'invalid_dates' }
  }
  if (at < startsAt) return { state: 'hidden', reason: 'not_started' }
  if (at > endsAt) return { state: 'hidden', reason: 'ended' }

  const without = (reason: NoFreeShippingReason): CampaignStatus => ({
    state: 'live_without_free_shipping',
    reason,
  })

  if (!promo) return without('missing')
  if (!promo.isActive) return without('inactive')
  // A code that takes 10 % off is not free shipping, whatever it is called.
  if (promo.discountType !== FREE_SHIPPING) return without('not_free_shipping')

  if (isScoped(promo) && (!productId || !promoCovers(promo, { productId, productType }))) {
    return without('not_for_this_product')
  }

  if (promo.validFrom && at < promo.validFrom.getTime()) return without('not_yet_valid')
  if (promo.validUntil && at > promo.validUntil.getTime()) return without('expired')

  const used = Math.max(0, Math.floor(redemptions))
  if (promo.maxUses !== null && used >= promo.maxUses) return without('exhausted')

  const until =
    promo.validUntil && promo.validUntil.getTime() < endsAt ? promo.validUntil : new Date(endsAt)

  return {
    state: 'live_free_shipping',
    code: campaign.promoCode.toUpperCase(),
    until,
    remaining: promo.maxUses === null ? null : promo.maxUses - used,
    maxUses: promo.maxUses,
    minOrderValue: promo.minOrderValue ?? null,
  }
}

export interface CampaignPicture {
  url: string
  alt: string
  width: number
  height: number
}

/**
 * What the home page receives. No customer data: a product as any visitor sees
 * it at this market's price, and the state of a public code.
 */
export interface HomeCampaign {
  id: string
  product: {
    id: string
    slug: string
    name: string
    /** Cents, at the market the request's URL selects — the product page's figure. */
    price: number
    compareAtPrice: number | null
    /**
     * The main picture — the product's own main image: this language's
     * designed campaign picture when it has one, the clean photo otherwise.
     */
    image: CampaignPicture | null
    /**
     * True when the main picture is the designed campaign picture. That picture
     * already carries the product's name, its size and the slogans, so the
     * page must not set the same words beside it.
     */
    designed: boolean
    /**
     * The clean product photo as a second picture — only when the main one is
     * the campaign picture. Null when the photo is already the main picture.
     */
    photo: CampaignPicture | null
  }
  /** Present only while the code genuinely waives delivery. */
  freeShipping: {
    code: string
    /** ISO 8601. */
    until: string
    remaining: number | null
    maxUses: number | null
    /** Cents, or null when the code has no threshold. */
    minOrderValue: number | null
  } | null
}

/** Where the "already seen" memory for a campaign's overlay is kept (localStorage). */
export function campaignSeenKey(campaignId: string): string {
  return `vs_campaign_seen:${campaignId}`
}
