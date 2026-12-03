/**
 * Short links: one word a campaign can post where a checkout URL does not fit
 * (a WhatsApp Status, a story, a flyer), answered with a redirect into a direct
 * purchase ("buy now", shared/buyNow.ts).
 *
 * A 302, never a 301: the target changes when the campaign does, and a browser
 * keeps a 301 for good. The query a platform adds on the way (utm_source,
 * fbclid) is carried over onto the target, where the checkout ignores it.
 *
 * Keyed by the word after the locale prefix; the value is the purchase it
 * opens. Applied to every locale's prefix in nuxt.config.ts.
 */
import { buyNowQuery } from './buyNow'

export interface ShortLink {
  productId: string
  quantity: number
  /** Brought along in the URL. Once it no longer applies, the checkout says so and sells at the normal price. */
  promo: string | null
}

export const SHORT_LINKS: Readonly<Record<string, ShortLink>> = {
  // The Magic 20x4.0 inner tube, free postage with MAGICFREE (2026-12, owner).
  magic: { productId: 'product-magic-inner-tube-20x4-0', quantity: 1, promo: 'MAGICFREE' },
}

/** Where a short link sends a visitor under a locale prefix ('' for the default, '/nl' otherwise). */
export function shortLinkTarget(prefix: string, link: ShortLink): string {
  const query = new URLSearchParams(buyNowQuery({ productId: link.productId, quantity: link.quantity }, link.promo))
  return `${prefix}/commande?${query.toString()}`
}

/** Route rules for Nitro: one 302 per short link per locale prefix (as in shared/locales.ts). */
export function shortLinkRedirects(
  prefixes: readonly string[]
): Record<string, { redirect: { to: string; statusCode: 302 } }> {
  const rules: Record<string, { redirect: { to: string; statusCode: 302 } }> = {}
  for (const [word, link] of Object.entries(SHORT_LINKS)) {
    for (const prefix of prefixes) {
      // Prefixes carry their own slash ('/nl'); the default locale has none.
      rules[`${prefix}/${word}`] = { redirect: { to: shortLinkTarget(prefix, link), statusCode: 302 } }
    }
  }
  return rules
}
