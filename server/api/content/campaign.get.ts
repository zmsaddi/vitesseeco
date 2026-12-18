/**
 * The campaign the home page promotes, as this request's market sees it.
 *
 * Everything it states is read, never written down here: the product and its
 * price come from the catalogue through the same path the product page uses (so
 * the banner and the page quote one figure for one URL), the code's definition
 * from the catalogue, and the number of uses left from Postgres. The campaign
 * itself — which product, which code, which dates — is declared once in
 * shared/campaign.ts.
 *
 * It answers `{ campaign: null }` rather than an error whenever the campaign
 * cannot be shown truthfully: outside its dates, a product that is not
 * published yet or is sold out, a catalogue or database that cannot be asked.
 * The home page simply renders without it. A failed promotion must never cost
 * the page it sits on, and a banner that cannot check its own claims has no
 * business making them.
 *
 * Not held by a shared cache: it carries a live count of uses and the product's
 * availability, and a cached "37 left" is a number that stopped being true.
 */
import { z } from 'zod'
import { defineRoute } from '../../security/handler'
import { getProduct, getPromo } from '../../catalog'
import { countPromoRedemptions } from '../../services/promo'
import { AppError, ERROR_CODES } from '../../../shared/errors'
import { localeSchema } from '../../../shared/schemas'
import { CURRENT_CAMPAIGN, campaignStatus, type CampaignPicture, type HomeCampaign } from '../../../shared/campaign'
import type { ProductImage } from '../../catalog/types'
import type { LocaleCode } from '../../../shared/locales'
import type { MarketDefinition } from '../../../shared/markets'

async function resolveCampaign(
  locale: LocaleCode,
  market: MarketDefinition,
  now: Date
): Promise<HomeCampaign | null> {
  const campaign = CURRENT_CAMPAIGN

  // Outside its dates nothing is asked of either store.
  if (campaignStatus({ campaign, now, promo: null, redemptions: 0 }).state === 'hidden') return null

  const [product, promo] = await Promise.all([
    getProduct(campaign.productSlug, locale, market),
    getPromo(campaign.promoCode),
  ])

  // Sold out, or stock that could not be read: promoting it would send the
  // visitor to a product they cannot buy, or claim one we cannot vouch for.
  if (product.available === null || product.available <= 0) return null

  // Counted only when the count can matter: an unlimited code has nothing to
  // count down, and a missing one has nothing to count.
  const redemptions = promo && promo.maxUses !== null ? await countPromoRedemptions(promo.code) : 0

  const status = campaignStatus({
    campaign,
    now,
    promo,
    redemptions,
    productId: product.id,
    productType: product.productType,
  })
  if (status.state === 'hidden') return null

  const picture = (image: ProductImage | null | undefined): CampaignPicture | null =>
    image ? { url: image.url, alt: image.alt || product.name, width: image.width, height: image.height } : null

  // The product's main image is already this language's campaign picture when
  // it has one (never another language's), and the clean photo otherwise; the
  // clean photo is always first in `images`. The photo is offered as a second
  // picture only when it is not the main one already.
  const main = product.image ?? product.images[0] ?? null
  const cleanPhoto = product.images[0] ?? null
  const designed = product.campaignImage !== null && main?.url === product.campaignImage.url

  return {
    id: campaign.id,
    product: {
      id: product.id,
      slug: product.slug,
      name: product.name,
      price: product.price,
      compareAtPrice: product.compareAtPrice,
      image: picture(main),
      designed,
      photo: designed && cleanPhoto && cleanPhoto.url !== main?.url ? picture(cleanPhoto) : null,
    },
    freeShipping:
      status.state === 'live_free_shipping'
        ? {
            code: status.code,
            until: status.until.toISOString(),
            remaining: status.remaining,
            maxUses: status.maxUses,
            minOrderValue: status.minOrderValue,
          }
        : null,
  }
}

export default defineRoute({
  access: 'public',
  rateLimit: 'lookup',
  query: z.object({ locale: localeSchema.default('fr') }).strict(),
  handler: async ({ query, market }): Promise<{ campaign: HomeCampaign | null }> => {
    try {
      return { campaign: await resolveCampaign(query.locale as LocaleCode, market, new Date()) }
    } catch (error) {
      // A product not yet published is the expected answer, not an incident —
      // the campaign is declared before the owner finishes creating it.
      const expected = error instanceof AppError && error.code === ERROR_CODES.NOT_FOUND
      if (!expected) console.error('[campaign] hidden: could not be resolved', error)
      return { campaign: null }
    }
  },
})
