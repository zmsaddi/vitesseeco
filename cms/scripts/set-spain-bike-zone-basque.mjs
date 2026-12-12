/**
 * Spain home delivery for bikes (the `bulky` class) reaches only the Basque
 * Country, not all of mainland Spain (owner 2026-12-12).
 *
 * The `spain-standard` method used to claim the whole peninsula — 47 province
 * prefixes — but the van only serves Euskadi: Álava/Araba (01), Gipuzkoa (20)
 * and Bizkaia (48). Claiming more is delivery we refuse at the till, and in the
 * Merchant feed it was part of what got every bike disapproved. The checkout,
 * the Merchant feed, llms.txt and the product markup all read this document, so
 * they follow without a deploy.
 *
 * NOTE on the feed: Google does not accept postal codes for Spain in the feed
 * at all, so a bike cannot advertise a Basque-only rate there — it is withheld
 * from the Spanish feed entirely (see server/feeds/merchant.ts). This document
 * is what the CHECKOUT reads, so a Basque customer who reaches the product page
 * directly is quoted and served correctly, and a Madrid customer is refused.
 *
 * Idempotent: running it twice writes the same values.
 *
 * Run from cms/:
 *   npx sanity exec scripts/set-spain-bike-zone-basque.mjs --with-user-token
 */
import { getCliClient } from 'sanity/cli'
const client = getCliClient({ apiVersion: '2024-01-01' })

const CODE = 'spain-standard'
// Basque Country provinces, by postal prefix.
const BASQUE_PREFIXES = ['01', '20', '48']

const doc = await client.fetch(
  `*[_type == "shippingMethod" && code == $code][0]{ _id, postalCodePrefixes }`,
  { code: CODE }
)
if (!doc?._id) {
  console.error(`${CODE} not found — nothing changed`)
  process.exit(1)
}

await client
  .patch(doc._id)
  .set({
    postalCodePrefixes: BASQUE_PREFIXES,
    name: {
      _type: 'localizedString',
      fr: 'Livraison au Pays basque (Araba, Gipuzkoa, Bizkaia)',
      en: 'Delivery to the Basque Country (Araba, Gipuzkoa, Bizkaia)',
      de: 'Lieferung ins Baskenland (Araba, Gipuzkoa, Bizkaia)',
      nl: 'Levering naar Baskenland (Araba, Gipuzkoa, Bizkaia)',
      es: 'Entrega al País Vasco (Araba, Gipuzkoa, Bizkaia)',
      ar: 'التوصيل إلى إقليم الباسك (آلافا، غيبوثكوا، بيسكايا)',
    },
  })
  .commit()

console.log(
  `✅ ${CODE}: ${(doc.postalCodePrefixes ?? []).length} prefixes → ${BASQUE_PREFIXES.length} (Basque: ${BASQUE_PREFIXES.join(', ')})`
)
