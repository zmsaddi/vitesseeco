/**
 * Product pages that no longer exist, and where their visitors go instead.
 *
 * A deleted product's URL keeps its search ranking, its Shopping clicks and
 * every link anyone ever shared for weeks after the page is gone. Answering
 * those with a 404 throws all of it away; a permanent redirect to the product
 * that replaces it hands it on. Only a genuine successor belongs here — the
 * same size for the same bikes — never the home page or a category, which
 * Google treats as a soft 404 anyway.
 *
 * Keyed by retired slug; the value is the slug of the page that replaces it.
 * Applied to every locale's prefix in nuxt.config.ts.
 */
export const RETIRED_PRODUCT_SLUGS: Readonly<Record<string, string>> = {
  // Kenda Krusade K1188 20x4.0 tyre, withdrawn 2026-12-03 (owner). Its
  // visitors searched for a 20x4.0 tyre for Ouxi V8 / QMWheel V20; the Magic
  // inner tube is the 20x4.0 part for those same bikes.
  'kenda-krusade-k1188-fatbike-buitenband-20-x-4-0-inch-ouxi-v8-h9-qmwheel-v20': 'magic-inner-tube-20x4-0',
}

/** Route rules for Nitro: one 301 per retired slug per locale prefix (as in shared/locales.ts). */
export function retiredProductRedirects(
  prefixes: readonly string[]
): Record<string, { redirect: { to: string; statusCode: 301 } }> {
  const rules: Record<string, { redirect: { to: string; statusCode: 301 } }> = {}
  for (const [from, to] of Object.entries(RETIRED_PRODUCT_SLUGS)) {
    for (const prefix of prefixes) {
      // Prefixes carry their own slash ('/nl'); the default locale has none.
      const base = prefix
      rules[`${base}/produits/${from}`] = { redirect: { to: `${base}/produits/${to}`, statusCode: 301 } }
    }
  }
  return rules
}
