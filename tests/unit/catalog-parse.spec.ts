import { describe, expect, it, vi } from 'vitest'
import {
  parseBrand,
  parseCategory,
  parseProductDetail,
  parseMarketRules,
  parseProductSummary,
  parsePromo,
  parseShippingMethod,
  translate,
} from '../../server/catalog/parse'
import { defaultMarket, getMarket, type MarketPriceRule } from '../../shared/markets'
import { fromEuros } from '../../shared/money'
import { basketShippingClass, toShippingClass } from '../../shared/shippingClass'
import { basketClassFor } from '../../server/catalog'
import { RETIRED_PRODUCT_SLUGS, retiredProductRedirects } from '../../shared/retiredProducts'
import { LOCALES } from '../../shared/locales'

const availability = new Map<string, number>([['p1', 3]])
const context = {
  locale: 'fr' as const,
  availability,
  market: defaultMarket(),
  priceRule: null,
}

const VALID_PRODUCT = {
  _id: 'p1',
  slug: 'v20-pro-noir',
  name: { fr: 'V20 Pro — Noir', en: 'V20 Pro — Black' },
  price: 950,
  productType: 'bike',
  color: { fr: 'Noir' },
  colorHex: '#000000',
  modelFamily: 'v20-pro',
  brand: { slug: 'qmwheel', name: { fr: 'QMWheel' } },
  category: { slug: 'velos', name: { fr: 'Vélos' } },
  image: { url: 'https://cdn.sanity.io/x.jpg', alt: 'V20', width: 1200, height: 900, lqip: 'data:x' },
}

describe('translate', () => {
  it('returns the requested language', () => {
    expect(translate({ fr: 'Noir', en: 'Black' }, 'en')).toBe('Black')
  })

  it('falls back to the default locale rather than showing nothing', () => {
    expect(translate({ fr: 'Noir' }, 'de')).toBe('Noir')
  })

  it('falls back to any language that has content', () => {
    // A German visitor is better served a Dutch product name than a blank heading.
    expect(translate({ nl: 'Zwart' }, 'de')).toBe('Zwart')
  })

  it('treats blank and whitespace as absent', () => {
    expect(translate({ de: '   ', fr: 'Noir' }, 'de')).toBe('Noir')
    expect(translate({ de: '' }, 'de')).toBeNull()
  })

  it('handles a missing field entirely', () => {
    expect(translate(null, 'fr')).toBeNull()
    expect(translate(undefined, 'fr')).toBeNull()
  })

  it('trims what it returns', () => {
    expect(translate({ fr: '  Noir  ' }, 'fr')).toBe('Noir')
  })
})

describe('parseProductSummary', () => {
  it('parses a well-formed product', () => {
    const product = parseProductSummary(VALID_PRODUCT, context)
    expect(product).toMatchObject({
      id: 'p1',
      slug: 'v20-pro-noir',
      name: 'V20 Pro — Noir',
      productType: 'bike',
      color: 'Noir',
      available: 3,
    })
  })

  it('reads an unclassified product as bulky and a parcel as a parcel', () => {
    expect(parseProductSummary(VALID_PRODUCT, context)?.shippingClass).toBe('bulky')
    expect(parseProductSummary({ ...VALID_PRODUCT, shippingClass: 'parcel' }, context)?.shippingClass).toBe('parcel')
  })

  it('converts the authored euro price into cents', () => {
    expect(parseProductSummary({ ...VALID_PRODUCT, price: 19.99 }, context)?.price).toBe(1999)
    expect(parseProductSummary({ ...VALID_PRODUCT, price: 950 }, context)?.price).toBe(95000)
  })

  it('takes availability from Postgres, and defaults to zero', () => {
    // The catalogue holds no stock at all — a document store cannot decrement
    // anything atomically, so it does not get to decide what is sellable.
    expect(parseProductSummary({ ...VALID_PRODUCT, _id: 'unknown' }, context)?.available).toBe(0)
  })

  it('ignores a stock field even if one is present in the document', () => {
    const product = parseProductSummary({ ...VALID_PRODUCT, stock: 999 }, context)
    expect(product?.available).toBe(3)
  })

  describe('an unreadable stock store is not the same as no stock', () => {
    // A Postgres quota wall once returned 500 for the whole product listing and
    // 404 for every product page, because the catalogue — which had already been
    // fetched from Sanity successfully — was discarded when a decorative stock
    // number could not be read. `null` carries "not checked" all the way to the
    // page so it can stay silent instead of claiming the shop is sold out.
    const unknown = { ...context, availability: null }

    it('reports null, never zero, when the store could not be asked', () => {
      expect(parseProductSummary(VALID_PRODUCT, unknown)?.available).toBeNull()
    })

    it('still parses the product itself — the catalogue does not depend on stock', () => {
      const product = parseProductSummary(VALID_PRODUCT, unknown)
      expect(product?.slug).toBe('v20-pro-noir')
      expect(product?.price).toBe(95000)
    })

    it('keeps zero meaning zero when the store answered', () => {
      // The distinction is the entire point: this product has no inventory row,
      // which is a real answer, and must not be softened into "unknown".
      expect(parseProductSummary({ ...VALID_PRODUCT, _id: 'unknown' }, context)?.available).toBe(0)
    })
  })

  describe('malformed documents are dropped, not propagated', () => {
    it('drops a product with no slug — one of these took down the whole sitemap', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      const { slug, ...withoutSlug } = VALID_PRODUCT
      expect(parseProductSummary(withoutSlug, context)).toBeNull()
      expect(warn).toHaveBeenCalled()
      warn.mockRestore()
    })

    it('drops a product with no name in any language', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(parseProductSummary({ ...VALID_PRODUCT, name: {} }, context)).toBeNull()
      expect(parseProductSummary({ ...VALID_PRODUCT, name: null }, context)).toBeNull()
      warn.mockRestore()
    })

    it('drops a product with a null or negative price', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(parseProductSummary({ ...VALID_PRODUCT, price: null }, context)).toBeNull()
      expect(parseProductSummary({ ...VALID_PRODUCT, price: -10 }, context)).toBeNull()
      warn.mockRestore()
    })

    it('drops entirely unrecognisable input rather than throwing', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      for (const junk of [null, undefined, 'a string', 42, {}, []]) {
        expect(parseProductSummary(junk, context)).toBeNull()
      }
      warn.mockRestore()
    })
  })

  describe('tolerated gaps', () => {
    it('accepts a product with no image', () => {
      const product = parseProductSummary({ ...VALID_PRODUCT, image: null }, context)
      expect(product?.image).toBeNull()
      expect(product?.name).toBe('V20 Pro — Noir')
    })

    it('accepts a product with no brand, category, colour or family', () => {
      const product = parseProductSummary(
        { ...VALID_PRODUCT, brand: null, category: null, color: null, modelFamily: null },
        context
      )
      expect(product).toMatchObject({ brand: null, category: null, color: null, modelFamily: null })
    })

    it('falls back to a safe product type rather than dropping the product', () => {
      expect(parseProductSummary({ ...VALID_PRODUCT, productType: 'nonsense' }, context)?.productType).toBe('other')
      expect(parseProductSummary({ ...VALID_PRODUCT, productType: null }, context)?.productType).toBe('other')
    })

    it('uses the product name as image alt text when none was written', () => {
      const product = parseProductSummary(
        { ...VALID_PRODUCT, image: { ...VALID_PRODUCT.image, alt: '' } },
        context
      )
      expect(product?.image?.alt).toBe('V20 Pro — Noir')
    })
  })

  describe('compareAtPrice', () => {
    it('is kept when it is genuinely higher', () => {
      const product = parseProductSummary({ ...VALID_PRODUCT, compareAtPrice: 1200 }, context)
      expect(product?.compareAtPrice).toBe(120000)
    })

    it('is discarded when it would advertise a discount that does not exist', () => {
      // A mis-keyed old price must never render as a strike-through saving.
      expect(parseProductSummary({ ...VALID_PRODUCT, compareAtPrice: 900 }, context)?.compareAtPrice).toBeNull()
      expect(parseProductSummary({ ...VALID_PRODUCT, compareAtPrice: 950 }, context)?.compareAtPrice).toBeNull()
      expect(parseProductSummary({ ...VALID_PRODUCT, compareAtPrice: null }, context)?.compareAtPrice).toBeNull()
    })
  })
})

describe('parseProductDetail', () => {
  const DETAIL = {
    ...VALID_PRODUCT,
    sku: 'V20-PRO-NOIR',
    description: { fr: 'Un vélo.' },
    highlights: [{ fr: 'Autonomie 100 km' }, { fr: 'Freins hydrauliques' }, { de: null }],
    images: [VALID_PRODUCT.image, null, { url: 'https://cdn.sanity.io/y.jpg' }],
    specifications: { motor: '250W', range: { fr: '100 km' }, maxSpeed: 25 },
  }

  it('parses details and keeps the summary fields', () => {
    const product = parseProductDetail(DETAIL, context, [])
    expect(product).toMatchObject({
      sku: 'V20-PRO-NOIR',
      description: 'Un vélo.',
      price: 95000,
    })
    expect(product?.specifications.motor).toBe('250W')
    expect(product?.specifications.range).toBe('100 km')
  })

  it('drops highlights and images that carry nothing usable', () => {
    const product = parseProductDetail(DETAIL, context, [])
    expect(product?.highlights).toEqual(['Autonomie 100 km', 'Freins hydrauliques'])
    expect(product?.images).toHaveLength(2)
  })

  it('shows a campaign picture only in its own language, never another language as a fallback', () => {
    const campaignImage = { fr: { url: 'https://cdn.sanity.io/fr.png' }, nl: null }
    const french = parseProductDetail({ ...DETAIL, campaignImage }, context, [])
    expect(french?.campaignImage?.url).toBe('https://cdn.sanity.io/fr.png')
    // It stays out of the photos the feed and structured data are built from.
    expect(french?.images.map((image) => image.url)).not.toContain('https://cdn.sanity.io/fr.png')
    expect(parseProductDetail({ ...DETAIL, campaignImage }, { ...context, locale: 'nl' }, [])?.campaignImage).toBeNull()
    expect(parseProductDetail({ ...DETAIL, campaignImage }, { ...context, locale: 'de' }, [])?.campaignImage).toBeNull()
    expect(parseProductDetail(DETAIL, context, [])?.campaignImage).toBeNull()
  })

  it('makes the campaign picture the main image on the site, in its own language only', () => {
    const campaignImage = { fr: { url: 'https://cdn.sanity.io/fr.png' }, nl: null }
    const clean = parseProductSummary(VALID_PRODUCT, context)?.image?.url
    expect(clean).toBeTruthy()
    // Cards, basket and product page read `image`: the French campaign picture.
    expect(parseProductSummary({ ...VALID_PRODUCT, campaignImage }, context)?.image?.url).toBe('https://cdn.sanity.io/fr.png')
    // A language without its own picture keeps the photo, never the French one.
    expect(parseProductSummary({ ...VALID_PRODUCT, campaignImage }, { ...context, locale: 'nl' })?.image?.url).toBe(clean)
    // The detail's photo list — what JSON-LD reads — stays clean.
    const detail = parseProductDetail({ ...DETAIL, campaignImage }, context, [])
    expect(detail?.image?.url).toBe('https://cdn.sanity.io/fr.png')
    expect(detail?.images.map((image) => image.url)).not.toContain('https://cdn.sanity.io/fr.png')
  })

  it('returns a complete specifications object even when none was written', () => {
    // Consumers read spec fields directly; they must never be undefined.
    const product = parseProductDetail({ ...DETAIL, specifications: null }, context, [])
    expect(product?.specifications).toMatchObject({ motor: null, battery: null, maxSpeed: null })
  })

  it('carries siblings through', () => {
    const sibling = parseProductSummary({ ...VALID_PRODUCT, _id: 'p2', slug: 'v20-pro-blanc' }, context)
    const product = parseProductDetail(DETAIL, context, [sibling!])
    expect(product?.siblings).toHaveLength(1)
  })
})

describe('parseShippingMethod', () => {
  const METHOD = {
    code: 'own-fleet-fr',
    name: { fr: 'Livraison par nos soins' },
    price: 0,
    zones: ['fr'],
    postalCodePrefixes: ['86 '],
    sortOrder: 1,
  }

  it('normalises countries and postal prefixes for matching', () => {
    const method = parseShippingMethod(METHOD, 'fr')
    expect(method?.countries).toEqual(['FR'])
    expect(method?.postalPrefixes).toEqual(['86'])
  })

  it('converts prices to cents', () => {
    const method = parseShippingMethod({ ...METHOD, price: 9.9, freeAbove: 500 }, 'fr')
    expect(method?.price).toBe(990)
    expect(method?.freeAbove).toBe(50000)
  })

  it('drops a method with no name in any language', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parseShippingMethod({ ...METHOD, name: {} }, 'fr')).toBeNull()
    warn.mockRestore()
  })

  it('reads a method with no class as bulky, so postage is never offered by accident', () => {
    expect(parseShippingMethod(METHOD, 'fr')?.shippingClass).toBe('bulky')
    expect(parseShippingMethod({ ...METHOD, shippingClass: 'parcel' }, 'fr')?.shippingClass).toBe('parcel')
    expect(parseShippingMethod({ ...METHOD, shippingClass: 'heavy' }, 'fr')?.shippingClass).toBe('heavy')
    expect(parseShippingMethod({ ...METHOD, shippingClass: 'pallet' }, 'fr')?.shippingClass).toBe('bulky')
  })
})

describe('parsePromo', () => {
  const PROMO = {
    code: ' welcome10 ',
    discountType: 'percentage',
    discountValue: 10,
    isActive: true,
  }

  it('normalises the code so lookup is case-insensitive', () => {
    expect(parsePromo(PROMO)?.code).toBe('WELCOME10')
  })

  it('keeps a percentage as a percentage and a fixed amount as cents', () => {
    expect(parsePromo(PROMO)?.value).toBe(10)
    expect(parsePromo({ ...PROMO, discountType: 'fixed', discountValue: 25 })?.value).toBe(2500)
  })

  it('refuses a percentage above 100', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parsePromo({ ...PROMO, discountValue: 150 })).toBeNull()
    warn.mockRestore()
  })

  it('refuses a zero or negative discount', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parsePromo({ ...PROMO, discountValue: 0 })).toBeNull()
    expect(parsePromo({ ...PROMO, discountValue: -5 })).toBeNull()
    warn.mockRestore()
  })

  it('treats a missing isActive as inactive', () => {
    const { isActive, ...withoutFlag } = PROMO
    expect(parsePromo(withoutFlag)?.isActive).toBe(false)
  })

  describe('free shipping', () => {
    const FREE = { code: 'magicfree', discountType: 'free_shipping', isActive: true, maxUses: 100 }

    it('needs no amount — it is worth whatever delivery would have cost', () => {
      const promo = parsePromo(FREE)
      expect(promo).toMatchObject({ code: 'MAGICFREE', discountType: 'free_shipping', value: 0, maxUses: 100 })
      expect(parsePromo({ ...FREE, discountValue: null })?.discountType).toBe('free_shipping')
    })

    it('still refuses an amountless percentage or fixed code', () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
      expect(parsePromo({ ...PROMO, discountValue: null })).toBeNull()
      expect(parsePromo({ ...PROMO, discountType: 'fixed', discountValue: undefined })).toBeNull()
      warn.mockRestore()
    })

    it('carries its product scope, with draft ids folded onto the published ones', () => {
      const promo = parsePromo({ ...FREE, applicableProductIds: ['drafts.tube-1', 'tube-1', 'tube-2'] })
      expect(promo?.applicableProductIds).toEqual(['tube-1', 'tube-2'])
      expect(parsePromo(FREE)?.applicableProductIds).toEqual([])
    })
  })

  describe('product-type scope', () => {
    const VELO = { code: 'velo50', discountType: 'fixed', discountValue: 50, isActive: true }

    it('carries the types a code is restricted to, without duplicates', () => {
      const promo = parsePromo({ ...VELO, applicableProductTypes: ['bike', 'bike'] })
      expect(promo).toMatchObject({ code: 'VELO50', value: 5000, applicableProductTypes: ['bike'] })
      expect(parsePromo(VELO)?.applicableProductTypes).toEqual([])
      expect(parsePromo({ ...VELO, applicableProductTypes: null })?.applicableProductTypes).toEqual([])
    })

    it('keeps a type it does not recognise, so the code stays narrow instead of covering everything', () => {
      expect(parsePromo({ ...VELO, applicableProductTypes: ['scooter'] })?.applicableProductTypes).toEqual(['scooter'])
    })
  })
})

describe('parseCategory and parseBrand', () => {
  it('parses a category', () => {
    const category = parseCategory(
      { _id: 'c1', slug: 'velos', name: { fr: 'Vélos' }, description: { fr: 'Nos vélos' } },
      'fr'
    )
    expect(category).toMatchObject({ slug: 'velos', name: 'Vélos', description: 'Nos vélos' })
  })

  it('drops a category with no slug', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    expect(parseCategory({ _id: 'c1', name: { fr: 'Vélos' } }, 'fr')).toBeNull()
    warn.mockRestore()
  })

  it('parses a brand', () => {
    expect(parseBrand({ _id: 'b1', slug: 'qmwheel', name: 'QMWheel' })).toMatchObject({
      slug: 'qmwheel',
      name: 'QMWheel',
    })
  })
})

describe('market pricing', () => {
  const inMarket = (country: string, priceRule: MarketPriceRule | null = null) => ({
    ...context,
    market: getMarket(country)!,
    priceRule,
  })

  it('charges the base price where no rule and no override exist', () => {
    expect(parseProductSummary(VALID_PRODUCT, inMarket('NL'))?.price).toBe(fromEuros(950))
  })

  it('applies the market rule when the owner has set one', () => {
    const rule = { country: 'NL', adjustmentPercent: 2, rounding: 'exact' as const }
    expect(parseProductSummary(VALID_PRODUCT, inMarket('NL', rule))?.price).toBe(fromEuros(969))
  })

  it('lets a hand-set market price beat the rule outright', () => {
    const document = {
      ...VALID_PRODUCT,
      pricesByCountry: [{ country: 'NL', price: 899, compareAtPrice: null }],
    }
    const rule = { country: 'NL', adjustmentPercent: 50, rounding: 'exact' as const }
    expect(parseProductSummary(document, inMarket('NL', rule))?.price).toBe(fromEuros(899))
  })

  it('ignores an override meant for a different market', () => {
    const document = {
      ...VALID_PRODUCT,
      pricesByCountry: [{ country: 'DE', price: 899, compareAtPrice: null }],
    }
    expect(parseProductSummary(document, inMarket('NL'))?.price).toBe(fromEuros(950))
  })

  it('matches an override written in lower case', () => {
    const document = {
      ...VALID_PRODUCT,
      pricesByCountry: [{ country: 'nl', price: 899, compareAtPrice: null }],
    }
    expect(parseProductSummary(document, inMarket('NL'))?.price).toBe(fromEuros(899))
  })

  it('moves the struck-through price with the price', () => {
    // Leaving compareAtPrice behind would quietly resize every advertised
    // discount the moment a market was shifted by a percent.
    const document = { ...VALID_PRODUCT, compareAtPrice: 1100 }
    const rule = { country: 'NL', adjustmentPercent: 10, rounding: 'exact' as const }
    const product = parseProductSummary(document, inMarket('NL', rule))
    expect(product?.price).toBe(fromEuros(1045))
    expect(product?.compareAtPrice).toBe(fromEuros(1210))
  })

  it('drops a struck-through price that is no longer higher', () => {
    const document = {
      ...VALID_PRODUCT,
      compareAtPrice: 1100,
      pricesByCountry: [{ country: 'NL', price: 1200, compareAtPrice: 1100 }],
    }
    expect(parseProductSummary(document, inMarket('NL'))?.compareAtPrice).toBeNull()
  })

  it('drops a malformed override rather than pricing from it', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const document = { ...VALID_PRODUCT, pricesByCountry: [{ country: 'NETHERLANDS', price: 899 }] }
    expect(parseProductSummary(document, inMarket('NL'))).toBeNull()
    warn.mockRestore()
  })
})

describe('parseMarketRules', () => {
  it('reads what the owner authored', () => {
    const rules = parseMarketRules([
      { country: 'nl', adjustmentPercent: 0.83, rounding: 'charm' },
      { country: 'DE', adjustmentPercent: -0.83, rounding: 'euro' },
    ])
    expect(rules.get('NL')).toEqual({ country: 'NL', adjustmentPercent: 0.83, rounding: 'charm' })
    expect(rules.get('DE')?.rounding).toBe('euro')
  })

  it('defaults a missing or unknown rounding to leaving the number alone', () => {
    const rules = parseMarketRules([
      { country: 'NL', adjustmentPercent: 1 },
      { country: 'ES', adjustmentPercent: 1, rounding: 'nearest-thousand' },
    ])
    expect(rules.get('NL')?.rounding).toBe('exact')
    expect(rules.get('ES')?.rounding).toBe('exact')
  })

  it('drops a malformed rule rather than guessing at it', () => {
    // A market that quietly falls back to the base price is a smaller mistake
    // than one priced from a number nobody meant.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rules = parseMarketRules([{ country: 'NL', adjustmentPercent: 9999 }])
    expect(rules.size).toBe(0)
    warn.mockRestore()
  })

  it('survives a missing document', () => {
    expect(parseMarketRules(null).size).toBe(0)
    expect(parseMarketRules(undefined).size).toBe(0)
  })
})

describe('brand names from the live dataset', () => {
  it('accepts a brand whose name is a plain string', () => {
    // The brand schema stores its name untranslated — brands are proper nouns.
    // The parser expected a localized record and dropped every branded product:
    // the live catalogue rendered zero of 144 items while every gate was green.
    const product = parseProductSummary(
      { ...VALID_PRODUCT, brand: { slug: 'ouxi', name: 'OUXI' } },
      context
    )
    expect(product?.brand).toEqual({ slug: 'ouxi', name: 'OUXI' })
  })

  it('still accepts a localized brand name', () => {
    const product = parseProductSummary(VALID_PRODUCT, context)
    expect(product?.brand?.name).toBe('QMWheel')
  })
})

describe('field shapes taken from the live dataset', () => {
  it('accepts seo title and description as plain strings', () => {
    // seoFields stores both untranslated. Expecting a record dropped every
    // product with SEO filled in: the listing looked perfect and every product
    // page answered 404.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const product = parseProductDetail(
      { ...VALID_PRODUCT, seo: { _type: 'seoFields', title: 'QMWheel V20 Pro', description: 'Fatbike 250W' } },
      context,
      []
    )
    warn.mockRestore()
    expect(product).not.toBeNull()
    expect(product?.seo.title).toBe('QMWheel V20 Pro')
  })

  it('never leaks a Sanity _key as display text', () => {
    // Highlights arrive as { _key: 'h-0', fr: '…', … }. The last-resort locale
    // fallback iterates values, and without the underscore guard it could hand
    // "h-0" to a customer whose locale is missing.
    expect(translate({ _key: 'h-0' } as never, 'fr')).toBeNull()
    expect(translate({ _key: 'h-0', nl: 'Sterke motor' } as never, 'fr')).toBe('Sterke motor')
  })
})

describe('shipping class', () => {
  it('reads the known classes and anything else as bulky', () => {
    expect(toShippingClass('parcel')).toBe('parcel')
    expect(toShippingClass('heavy')).toBe('heavy')
    expect(toShippingClass('bulky')).toBe('bulky')
    expect(toShippingClass(undefined)).toBe('bulky')
    expect(toShippingClass(null)).toBe('bulky')
    expect(toShippingClass('PARCEL')).toBe('bulky')
    expect(toShippingClass('pallet')).toBe('bulky')
  })

  it('gives a basket the costliest class any line carries: bulky > heavy > parcel', () => {
    expect(basketShippingClass(['parcel', 'parcel'])).toBe('parcel')
    expect(basketShippingClass(['heavy', 'heavy'])).toBe('heavy')
    // A battery among small parts makes the whole basket heavy.
    expect(basketShippingClass(['parcel', 'heavy'])).toBe('heavy')
    // One bike and the tube rides in the van: never postage quoted for a bike.
    expect(basketShippingClass(['parcel', 'bulky'])).toBe('bulky')
    expect(basketShippingClass(['heavy', 'bulky'])).toBe('bulky')
    expect(basketShippingClass([])).toBe('bulky')
  })

  it('treats a line the catalogue cannot sell as bulky', () => {
    const products = new Map([
      ['tube', { shippingClass: 'parcel' as const }],
      ['magic', { shippingClass: 'parcel' as const }],
      ['bike', { shippingClass: 'bulky' as const }],
    ])
    expect(basketClassFor(products, ['tube', 'magic'])).toBe('parcel')
    expect(basketClassFor(products, ['tube', 'tube'])).toBe('parcel')
    expect(basketClassFor(products, ['tube', 'bike'])).toBe('bulky')
    // A deleted product cannot vouch for being small.
    expect(basketClassFor(products, ['tube', 'gone'])).toBe('bulky')
  })
})

describe('retired product pages', () => {
  const rules = retiredProductRedirects(LOCALES.map((locale) => locale.prefix))

  it('send every locale of a withdrawn product to its successor, permanently', () => {
    const [from, to] = Object.entries(RETIRED_PRODUCT_SLUGS)[0]!
    expect(rules[`/produits/${from}`]).toEqual({ redirect: { to: `/produits/${to}`, statusCode: 301 } })
    expect(rules[`/nl/produits/${from}`]).toEqual({ redirect: { to: `/nl/produits/${to}`, statusCode: 301 } })
    expect(Object.keys(rules)).toHaveLength(Object.keys(RETIRED_PRODUCT_SLUGS).length * LOCALES.length)
  })

  it('never redirects a slug to itself or to a retired page', () => {
    for (const [from, to] of Object.entries(RETIRED_PRODUCT_SLUGS)) {
      expect(to).not.toBe(from)
      expect(RETIRED_PRODUCT_SLUGS[to]).toBeUndefined()
    }
  })
})
