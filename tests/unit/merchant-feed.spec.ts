import { afterEach, describe, expect, it, vi } from 'vitest'
import { groupId } from '../../shared/product-group'
import { createFixtureClient } from '../../server/catalog/fixture'
import { FEED_PRODUCTS_QUERY, SELLING_TERMS_QUERY } from '../../server/catalog/queries'
import { marketForLocale } from '../../shared/markets'
import { toShippingClass } from '../../shared/shippingClass'
import {
  buildShippingByClass,
  deliverableShipping,
  shippingEntriesFor,
  type FeedLocale,
  type ShippingRule,
} from '../../server/feeds/merchant'

/**
 * Merchant Center reported this one itself: "[item_group_id] attribute text too
 * long", with the products served at limited visibility across Belgium, France
 * and the Netherlands. The longest value in the live feed was 98 characters
 * against a limit of 50 — model families are slugs, and some of ours are a
 * whole product title.
 */
describe('groupId', () => {
  const LONG = 'havena-ranger-fatbike-band-20x4-0-stevige-kwaliteit-met-anti-lek-laag-voor-elke-weersomstandigheid'

  it('passes a value that already fits through untouched', () => {
    // Most families are short, and rewriting them would regroup every product
    // in the account for no reason.
    expect(groupId('qmwheel-v20-pro-10-0')).toBe('qmwheel-v20-pro-10-0')
    expect(groupId('a'.repeat(50))).toBe('a'.repeat(50))
  })

  it('brings a long value inside Google’s limit', () => {
    expect(LONG.length).toBeGreaterThan(50)
    expect(groupId(LONG).length).toBeLessThanOrEqual(50)
  })

  it('gives the same family the same id every time', () => {
    // Colours of one model must land in one group, and the value must not move
    // between builds or Google would see the grouping change under it.
    expect(groupId(LONG)).toBe(groupId(LONG))
  })

  it('keeps families apart even when their slugs share a long prefix', () => {
    // The reason this is not a plain truncation. These two differ only at the
    // very end, and truncating would collapse them into one group — one
    // model's colours displayed under another model.
    const a = `${'ouxi-v8-elektrische-fatbike-dubbele-accu-zwart-versie'}-2024`
    const b = `${'ouxi-v8-elektrische-fatbike-dubbele-accu-zwart-versie'}-2025`
    expect(a.slice(0, 50)).toBe(b.slice(0, 50))
    expect(groupId(a)).not.toBe(groupId(b))
  })

  it('stays readable, so a human can still tell what a group is', () => {
    expect(groupId(LONG).startsWith('havena-ranger-fatbike-band-20x4-0')).toBe(true)
  })
})

/**
 * The shipping attribute voided the whole offer when postal codes were stacked.
 *
 * Google takes one location per `shipping` entry; the feed used to pack every
 * postal prefix of the van's region into a single entry, which Google rejected
 * — and with it the countrywide rates in the same attribute — so a bike read
 * "no shipping information" and was disapproved in France, Belgium, Germany and
 * Spain at once. These lock in: one entry per prefix, and nothing at all for a
 * region Google cannot express, so the offer is withheld from that market
 * rather than listed uncovered or over-promised.
 */
describe('shippingEntriesFor', () => {
  const rule = (over: Partial<ShippingRule>): ShippingRule => ({
    shippingClass: 'bulky',
    country: 'FR',
    price: 99.99,
    postalPrefixes: [],
    ...over,
  })

  it('emits a single countrywide entry when there is no postal scope', () => {
    const entries = shippingEntriesFor(rule({ country: 'FR', price: 99.99 }))
    expect(entries).toHaveLength(1)
    expect(entries[0]).toContain('<g:country>FR</g:country>')
    expect(entries[0]).toContain('<g:price>99.99 EUR</g:price>')
    expect(entries[0]).not.toContain('postal_code')
  })

  it('emits ONE entry per prefix for a postal country, never stacked', () => {
    const entries = shippingEntriesFor(
      rule({ country: 'DE', price: 99, postalPrefixes: ['32', '33', '59'] })
    )
    expect(entries).toHaveLength(3)
    for (const entry of entries) {
      expect(entry.match(/<g:postal_code>/g)).toHaveLength(1)
      expect(entry).toContain('<g:country>DE</g:country>')
    }
    expect(entries[0]).toContain('<g:postal_code>32*</g:postal_code>')
    expect(entries[2]).toContain('<g:postal_code>59*</g:postal_code>')
  })

  it('emits nothing for a postal-scoped rate Google cannot express (Spain)', () => {
    const entries = shippingEntriesFor(
      rule({ country: 'ES', price: 149, postalPrefixes: ['01', '20', '48'] })
    )
    expect(entries).toEqual([])
  })
})

describe('buildShippingByClass', () => {
  const rules: ShippingRule[] = [
    { shippingClass: 'bulky', country: 'FR', price: 99.99, postalPrefixes: [] },
    { shippingClass: 'bulky', country: 'DE', price: 99, postalPrefixes: ['32', '59'] },
    { shippingClass: 'bulky', country: 'ES', price: 149, postalPrefixes: ['01', '48'] },
    { shippingClass: 'parcel', country: 'ES', price: 9.99, postalPrefixes: [] },
  ]

  it('covers a bulky market only where a valid rate exists', () => {
    const byClass = buildShippingByClass(rules)
    expect(byClass.bulky.countries.has('FR')).toBe(true)
    expect(byClass.bulky.countries.has('DE')).toBe(true)
    // Spain cannot be quoted for a bike: it must NOT be a served country.
    expect(byClass.bulky.countries.has('ES')).toBe(false)
    // but a parcel ships countrywide to Spain, so that class still covers ES.
    expect(byClass.parcel.countries.has('ES')).toBe(true)
  })

  it('writes two German entries and no Spanish entry for bulky', () => {
    const { xml } = buildShippingByClass(rules).bulky
    expect(xml.match(/<g:country>DE<\/g:country>/g)).toHaveLength(2)
    expect(xml).not.toContain('<g:country>ES</g:country>')
  })
})

/**
 * The fixture catalogue must be able to fill EVERY feed the candidate rig fetches.
 *
 * serveMerchantFeed answers 503 when a feed carries fewer than
 * MINIMUM_PLAUSIBLE_OFFERS offers, and simulate.mjs (the CI browser gate) reads
 * that 503 as a failure. The fixture once declared shipping only for FR/BE/NL/LU,
 * so the German and Spanish feeds built zero offers and 503'd — the browser gate
 * was red for ten days against a defect that was pure fixture data, invisible to
 * every other test. This drives the REAL deliverableShipping + buildShippingByClass
 * over the REAL fixture selling terms, so a future edit that drops a feed market's
 * shipping — or starves it of products — fails here, in the fast unit suite,
 * instead of only in the browser gate.
 */
describe('the fixture catalogue can fill every feed market', () => {
  // The four Merchant feeds in simulate.mjs MACHINE_ROUTES: google-merchant.xml
  // (fr), -nl, -de, -es. Kept in step with that list by hand — there is no -en feed.
  const FEED_LOCALES: FeedLocale[] = ['fr', 'nl', 'de', 'es']
  // Must match MINIMUM_PLAUSIBLE_OFFERS in server/feeds/merchant.ts.
  const MINIMUM_PLAUSIBLE_OFFERS = 5

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('covers each feed market for the bulky class and has the products to fill it', async () => {
    // The fixture only activates inside a complete candidate rig; stub one.
    vi.stubEnv('CANDIDATE_TEST_RIG', '1')
    vi.stubEnv('NUXT_PUBLIC_SITE_URL', 'http://127.0.0.1:3000')
    vi.stubEnv('DATABASE_URL', 'postgres://vitesse:vitesse@localhost:5544/vitesse_dev')
    vi.stubEnv('VERCEL', '')
    vi.stubEnv('VERCEL_ENV', '')
    vi.spyOn(console, 'warn').mockImplementation(() => {})

    const client = createFixtureClient()
    const terms = (await client.fetch(SELLING_TERMS_QUERY)) as Parameters<typeof deliverableShipping>[0]
    const products = (await client.fetch(FEED_PRODUCTS_QUERY)) as Array<{ shippingClass: string | null }>
    const byClass = buildShippingByClass(deliverableShipping(terms))

    for (const locale of FEED_LOCALES) {
      const { country } = marketForLocale(locale)
      // The exact predicate buildMerchantFeed applies per product: a product is
      // kept for a market only when its shipping class covers that country.
      const offers = products.filter((product) =>
        byClass[toShippingClass(product.shippingClass)].countries.has(country)
      ).length
      expect(offers, `${locale} feed (market ${country})`).toBeGreaterThanOrEqual(MINIMUM_PLAUSIBLE_OFFERS)
    }
  })
})
