/**
 * Two promotion codes for bikes (owner 2026-12-18): VELO50 takes 50 € and
 * VELO100 takes 100 € off the bikes in a basket.
 *
 * Restricted by product type, not by a list of products, so a bike added to
 * the catalogue later is covered without editing the codes. The amount is
 * taken once per order, from the bikes only: a helmet in the same basket keeps
 * its price, and a basket with no bike refuses the code. No minimum, no usage
 * cap and no end date — the owner sets those in the Studio if he wants them.
 *
 * Must run only once the shop reads `applicableProductTypes` for fixed codes
 * (shared/promoScope.ts). Before that, a fixed code ignored its restriction and
 * these would have come off any basket.
 *
 * Idempotent: fixed ids, so running it twice writes the same two documents.
 *
 * Run from cms/:
 *   npx sanity exec scripts/add-promo-velo-codes.mjs --with-user-token
 */
import { getCliClient } from 'sanity/cli'
const client = getCliClient({ apiVersion: '2024-01-01' })

const CODES = [
  { _id: 'promo-velo50', code: 'VELO50', euros: 50 },
  { _id: 'promo-velo100', code: 'VELO100', euros: 100 },
]

const transaction = client.transaction()
for (const { _id, code, euros } of CODES) {
  transaction.createIfNotExists({ _id, _type: 'promoCode', code, currentUses: 0 })
  transaction.patch(_id, (patch) =>
    patch
      .set({
        code,
        discountType: 'fixed',
        discountValue: euros,
        isActive: true,
        applicableProductTypes: ['bike'],
      })
      .unset(['applicableProducts', 'minOrderAmount', 'maxUses', 'validFrom', 'validUntil'])
  )
}
await transaction.commit()

const written = await client.fetch(
  `*[_type == "promoCode" && _id in $ids]{ code, discountType, discountValue, isActive, applicableProductTypes } | order(discountValue asc)`,
  { ids: CODES.map((entry) => entry._id) }
)
for (const promo of written) {
  console.log(`✅ ${promo.code}: −${promo.discountValue} € (${promo.discountType}) on ${promo.applicableProductTypes.join(', ')}, active=${promo.isActive}`)
}
