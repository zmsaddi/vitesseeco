/**
 * "Buy now" — one product, straight from its page, the basket left alone.
 *
 * The purchase travels in the URL (shared/buyNow.ts), so the reader of that URL
 * is a boundary: a link a campaign wrote, a customer edited or a bank's app
 * reopened must either be exactly the line the order endpoint would accept, or
 * be called broken. Never a basket checkout in disguise, and never a promo code
 * dropped in silence.
 */
import { describe, expect, it } from 'vitest'
import { BUY_NOW_PARAM, buyNowQuery } from '../../shared/buyNow'
import { readBuyNow } from '../../shared/readBuyNow'
import { LIMITS, startCheckoutSchema } from '../../shared/schemas'
import { LOCALES } from '../../shared/locales'
import { SHORT_LINKS, shortLinkRedirects, shortLinkTarget } from '../../shared/shortLinks'

describe('reading a direct purchase from the URL', () => {
  it('is no direct purchase at all without a product', () => {
    expect(readBuyNow({})).toEqual({ kind: 'none' })
    // A quantity or a code alone names nothing to buy.
    expect(readBuyNow({ qty: '2', promo: 'MAGICFREE' })).toEqual({ kind: 'none' })
  })

  it('reads the campaign link exactly', () => {
    expect(readBuyNow({ buy: 'product-magic-tube', qty: '1', promo: 'MAGICFREE' })).toEqual({
      kind: 'valid',
      line: { productId: 'product-magic-tube', quantity: 1 },
      promo: { code: 'MAGICFREE', malformed: null },
    })
  })

  it('takes one when no quantity is given', () => {
    const read = readBuyNow({ buy: 'fixture-spare-part' })
    expect(read.kind === 'valid' && read.line.quantity).toBe(1)
  })

  it('accepts every quantity the order endpoint accepts, and only those', () => {
    for (let n = 1; n <= LIMITS.MAX_QUANTITY_PER_LINE; n++) {
      const read = readBuyNow({ buy: 'fixture-spare-part', qty: String(n) })
      expect(read.kind === 'valid' && read.line.quantity).toBe(n)
    }
    const refused = ['0', String(LIMITS.MAX_QUANTITY_PER_LINE + 1), '-1', '2.5', '1e0', ' 2', '', 'two', '0x2', '+1']
    for (const qty of refused) {
      expect(readBuyNow({ buy: 'fixture-spare-part', qty }), `qty=${JSON.stringify(qty)}`).toEqual({ kind: 'invalid' })
    }
  })

  it('calls a product id the order endpoint would refuse broken, not a basket checkout', () => {
    for (const buy of ['', 'drafts.fixture-spare-part', '../admin', 'a b', '-leading-dash', 'x'.repeat(201)]) {
      expect(readBuyNow({ buy, qty: '1' }), `buy=${JSON.stringify(buy)}`).toEqual({ kind: 'invalid' })
    }
    // `?buy` with no value at all: vue-router reads it as null.
    expect(readBuyNow({ buy: null })).toEqual({ kind: 'invalid' })
  })

  it('takes the first of a repeated parameter, as the router hands it over', () => {
    const read = readBuyNow({ buy: ['fixture-spare-part', 'fixture-kids'], qty: ['2', '9'] })
    expect(read).toMatchObject({ kind: 'valid', line: { productId: 'fixture-spare-part', quantity: 2 } })
  })

  it('normalises a well-formed code the way the server reads it', () => {
    const read = readBuyNow({ buy: 'fixture-spare-part', promo: '  magicfree ' })
    expect(read.kind === 'valid' && read.promo).toEqual({ code: 'MAGICFREE', malformed: null })
  })

  it('keeps a malformed code as typed, so the page can say it was refused', () => {
    for (const promo of ['MAGIC FREE', 'GRATUIT!', 'X'.repeat(31)]) {
      const read = readBuyNow({ buy: 'fixture-spare-part', qty: '1', promo })
      // The purchase itself still holds — a bad code is not a bad product.
      expect(read.kind, promo).toBe('valid')
      expect(read.kind === 'valid' && read.promo).toEqual({ code: null, malformed: promo })
    }
  })

  it('reads past what a platform adds on the way — a WhatsApp or Facebook tap is not a broken link', () => {
    const campaign = { buy: 'product-magic-inner-tube-20x4-0', qty: '1', promo: 'MAGICFREE' }
    const tagged = {
      ...campaign,
      utm_source: 'whatsapp',
      utm_medium: 'status',
      utm_campaign: 'magic',
      fbclid: 'IwAR0abc-DEF_123',
      gclid: '',
      ref: ['story', 'status'],
      session: 'cs_test_123',
    }
    expect(readBuyNow(tagged)).toEqual(readBuyNow(campaign))
    expect(readBuyNow(tagged)).toEqual({
      kind: 'valid',
      line: { productId: 'product-magic-inner-tube-20x4-0', quantity: 1 },
      promo: { code: 'MAGICFREE', malformed: null },
    })
    // Tags alone still name nothing to buy.
    expect(readBuyNow({ utm_source: 'whatsapp', fbclid: 'IwAR0abc' })).toEqual({ kind: 'none' })
  })

  it('reads an empty code as no code', () => {
    const read = readBuyNow({ buy: 'fixture-spare-part', promo: '   ' })
    expect(read.kind === 'valid' && read.promo).toEqual({ code: null, malformed: null })
  })
})

describe('writing a direct purchase into a URL', () => {
  it('uses the parameter names a campaign link is written with', () => {
    expect(BUY_NOW_PARAM).toEqual({ product: 'buy', quantity: 'qty', promo: 'promo' })
    expect(buyNowQuery({ productId: 'product-magic-tube', quantity: 1 }, 'MAGICFREE')).toEqual({
      buy: 'product-magic-tube',
      qty: '1',
      promo: 'MAGICFREE',
    })
  })

  it('carries no promo key when there is no code', () => {
    expect(buyNowQuery({ productId: 'fixture-kids', quantity: 3 })).toEqual({ buy: 'fixture-kids', qty: '3' })
    expect(buyNowQuery({ productId: 'fixture-kids', quantity: 3 }, null)).toEqual({ buy: 'fixture-kids', qty: '3' })
  })

  it('reads back exactly what it wrote, through a real query string', () => {
    const line = { productId: 'fixture-bike-in-stock.v2_noir', quantity: 7 }
    const search = new URLSearchParams(buyNowQuery(line, 'SPRING-26')).toString()
    const read = readBuyNow(Object.fromEntries(new URLSearchParams(search)))
    expect(read).toEqual({ kind: 'valid', line, promo: { code: 'SPRING-26', malformed: null } })
  })
})

describe('the order endpoint and a direct purchase', () => {
  const base = {
    cart: { lines: [{ productId: 'fixture-spare-part', quantity: 2 }] },
    shipping: { methodCode: 'pickup', destination: { country: 'FR', postalCode: '86000' } },
    paymentMethod: 'in_store' as const,
    locale: 'fr',
    idempotencyKey: '3f1b2c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d',
    captchaToken: 'turnstile-token',
    firstName: 'Max',
    lastName: 'Mustermann',
    phone: '+33745830049',
  }

  it('accepts a direct purchase of one line, and a basket that does not say it is one', () => {
    expect(startCheckoutSchema.safeParse({ ...base, directPurchase: true }).success).toBe(true)
    expect(startCheckoutSchema.safeParse(base).success).toBe(true)
  })

  it('refuses a "direct purchase" of a whole basket', () => {
    const basket = {
      ...base,
      directPurchase: true,
      cart: { lines: [...base.cart.lines, { productId: 'fixture-kids', quantity: 1 }] },
    }
    const parsed = startCheckoutSchema.safeParse(basket)
    expect(parsed.success).toBe(false)
    expect(parsed.error?.issues.some((issue) => issue.path.join('.') === 'directPurchase')).toBe(true)
  })

  it('takes the flag as a statement, not a switch with an off position', () => {
    expect(startCheckoutSchema.safeParse({ ...base, directPurchase: false }).success).toBe(false)
    expect(startCheckoutSchema.safeParse({ ...base, directPurchase: 'yes' }).success).toBe(false)
  })
})

describe('the campaign short links', () => {
  const prefixes = LOCALES.map((locale) => locale.prefix)

  it('lands every short link, in every language, on a direct purchase the checkout reads as valid', () => {
    for (const [word, link] of Object.entries(SHORT_LINKS)) {
      for (const prefix of prefixes) {
        const target = new URL(shortLinkTarget(prefix, link), 'https://vitesse-eco.fr')
        expect(target.pathname, `${prefix}/${word}`).toBe(`${prefix}/commande`)
        expect(readBuyNow(Object.fromEntries(target.searchParams)), `${prefix}/${word}`).toEqual({
          kind: 'valid',
          line: { productId: link.productId, quantity: link.quantity },
          promo: { code: link.promo, malformed: null },
        })
      }
    }
  })

  it('answers each with a 302 — the target changes when the campaign does', () => {
    const rules = shortLinkRedirects(prefixes)
    expect(Object.keys(rules)).toHaveLength(Object.keys(SHORT_LINKS).length * prefixes.length)
    for (const rule of Object.values(rules)) expect(rule.redirect.statusCode).toBe(302)
  })

  it('posts the Magic campaign as the owner asked, spelled out', () => {
    const rules = shortLinkRedirects(prefixes)
    expect(rules['/magic']?.redirect.to).toBe('/commande?buy=product-magic-inner-tube-20x4-0&qty=1&promo=MAGICFREE')
    expect(rules['/nl/magic']?.redirect.to).toBe('/nl/commande?buy=product-magic-inner-tube-20x4-0&qty=1&promo=MAGICFREE')
    expect(Object.keys(rules).sort()).toEqual(
      ['/magic', '/ar/magic', '/de/magic', '/en/magic', '/es/magic', '/nl/magic'].sort()
    )
  })
})
