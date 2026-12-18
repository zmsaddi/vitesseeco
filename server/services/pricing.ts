/**
 * Pricing.
 *
 * The single place a basket becomes an amount of money. Every total the system
 * ever charges comes from here, computed from ids and quantities the client
 * sent and prices the client never saw. There is no signed snapshot to verify
 * and no locked price to expire, because nothing the browser sends is capable
 * of influencing the total in the first place.
 *
 * That is the difference from the previous build, which carried a hand-rolled
 * HMAC over a price list — 133 lines of cryptography protecting a number that
 * should never have left the server.
 */
import { ZERO, add, atLeastZero, multiply, subtract, vatIncludedIn, type Cents } from '../../shared/money'
import { promoCovers, scopedDiscount, type DiscountLine } from '../../shared/promoScope'
import { AppError, ERROR_CODES } from '../../shared/errors'
import type { LocaleCode } from '../../shared/locales'
import { marketForLocale, type MarketDefinition } from '../../shared/markets'
import { basketClassFor, getProductNames, getProductsByIds, getPromo, shippingMethodsFor } from '../catalog'
import type { ProductSummary, ShippingMethod } from '../catalog/types'
import type { ShippingClass } from '../../shared/shippingClass'
import { db } from '../db/client'
import { readAvailability } from './stock'
import { countPromoRedemptions } from './promo'

export interface RequestedLine {
  productId: string
  quantity: number
}

export interface PricedLine {
  productId: string
  slug: string
  name: string
  sku: string | null
  color: string | null
  image: string | null
  unitPrice: Cents
  quantity: number
  lineTotal: Cents
  /** This line's share of a basket-level discount. */
  discount: Cents
  available: number
}

export interface PriceBreakdown {
  lines: PricedLine[]
  subtotal: Cents
  discount: Cents
  shipping: Cents
  /**
   * What delivery would have cost before a free-shipping code waived it. Zero
   * when nothing was waived. Kept so the redemption records what the code was
   * worth — a free-shipping use is not a zero-value use.
   */
  shippingWaived: Cents
  total: Cents
  promo: { code: string; applied: boolean; reason?: string } | null
  shippingMethod: { code: string; name: string; shippingClass: ShippingClass } | null
  /**
   * Which price list was used, and the VAT already inside the total.
   *
   * EU consumer prices are quoted gross, so this extracts rather than adds — the
   * customer pays `total` either way, and this figure cannot change it.
   *
   * It is the rate baked into the price list, NOT a determination of the VAT
   * owed: that turns on the destination, on whether the order was collected
   * rather than delivered, and on OSS registration. Frozen at the moment of sale
   * so it stays the figure that applied.
   */
  market: {
    country: string
    vatRateBp: number
    vatCents: Cents
  }
}

export interface PriceRequest {
  lines: RequestedLine[]
  locale: LocaleCode
  /**
   * Whose price list applies. Resolved from the request's host and locale by the
   * route wrapper — never read from the body, so the figure on the page and the
   * figure in the basket are the same figure by construction.
   */
  market?: MarketDefinition
  promoCode?: string
  shipping?: {
    methodCode: string
    country: string
    postalCode?: string
  }
}

/**
 * Price a basket.
 *
 * Throws when a line refers to something unbuyable, because a basket the
 * customer cannot actually order should be corrected before they reach a
 * payment form, not after. The refusal names those lines (PRODUCT_UNAVAILABLE),
 * so the basket can take them out and say which they were.
 */
export async function priceBasket(request: PriceRequest): Promise<PriceBreakdown> {
  if (request.lines.length === 0) {
    throw new AppError(ERROR_CODES.CART_EMPTY)
  }

  const productIds = [...new Set(request.lines.map((line) => line.productId))]
  if (productIds.length !== request.lines.length) {
    throw new AppError(ERROR_CODES.VALIDATION_FAILED, {
      internal: 'priceBasket: the same product appears on more than one line',
    })
  }

  const market = request.market ?? marketForLocale(request.locale)
  const products = await getProductsByIds(productIds, request.locale, market)
  const missing = productIds.filter((id) => !products.has(id))
  if (missing.length > 0) {
    throw new AppError(ERROR_CODES.PRODUCT_UNAVAILABLE, {
      details: { unavailable: await nameUnavailable(missing, request.locale) },
      internal: `priceBasket: ${missing.join(', ')} are not purchasable`,
    })
  }

  /**
   * Pricing is the one read path that must NOT soften a stock failure.
   *
   * The catalogue can be browsed without knowing quantities — that is what the
   * nullable availability elsewhere is for — but a basket exists to be bought,
   * and the per-line `available` figure is what stops someone ordering four of
   * something there is one of. Guessing here would move the failure to the
   * moment of payment, after the card details, which is the worst place to put
   * it.
   *
   * So it still fails. What changes is that it says so: 503 and a translated
   * "temporarily unavailable" instead of a bare 500 that reads as a bug in the
   * shop. Reserving stock at checkout remains the authoritative gate either way.
   */
  let availability: Awaited<ReturnType<typeof readAvailability>>
  try {
    availability = await readAvailability(db(), productIds)
  } catch (error) {
    throw new AppError(ERROR_CODES.SERVICE_UNAVAILABLE, {
      internal: `priceBasket: stock store unreachable — ${(error as Error)?.message ?? 'unknown'}`,
    })
  }

  const lines: PricedLine[] = request.lines.map((line) => {
    const product = products.get(line.productId) as ProductSummary
    return {
      productId: product.id,
      slug: product.slug,
      name: product.name,
      sku: null,
      color: product.color,
      image: product.image?.url ?? null,
      unitPrice: product.price,
      quantity: line.quantity,
      lineTotal: multiply(product.price, line.quantity),
      discount: ZERO,
      available: availability.get(product.id)?.available ?? 0,
    }
  })

  const subtotal = add(...lines.map((line) => line.lineTotal))

  const promo = await resolvePromo(
    request.promoCode,
    subtotal,
    lines.map((line) => ({
      productId: line.productId,
      productType: products.get(line.productId)?.productType ?? null,
      lineTotal: line.lineTotal,
    }))
  )
  const discount = promo.discount

  // The discount is attributed to the lines it was taken from, by value, so a
  // refund or a partial cancellation later has a per-line figure that sums back
  // exactly — and a helmet beside a bike-only code keeps its full price.
  lines.forEach((line, index) => {
    line.discount = promo.shares[index] ?? ZERO
  })

  const quoted = await resolveShipping(request, subtotal, discount, basketClassFor(products, productIds))
  // Free shipping waives the delivery line and nothing else: the goods keep
  // their price, so a refund of a line later is the same figure either way.
  const shipping = promo.freeShipping ? { ...quoted, price: ZERO } : quoted
  const shippingWaived = promo.freeShipping ? quoted.price : ZERO

  const total = atLeastZero(add(subtract(subtotal, discount), shipping.price))

  return {
    lines,
    subtotal,
    discount,
    shipping: shipping.price,
    shippingWaived,
    total,
    promo: promo.summary,
    shippingMethod: shipping.method
      ? { code: shipping.method.code, name: shipping.method.name, shippingClass: shipping.method.shippingClass }
      : null,
    market: {
      country: market.country,
      vatRateBp: market.vatRateBp,
      vatCents: vatIncludedIn(total, market.vatRateBp),
    },
  }
}

/**
 * The lines that can no longer be bought, named where the catalogue still
 * knows them.
 *
 * This used to be a NOT_FOUND whose details never left the server, so a single
 * unpublished bike turned the whole basket into "Introuvable." — no lines, no
 * way to remove the one at fault, and the same after every reload. An
 * unpublished product still has a name; a deleted one does not, and is
 * reported without one rather than not at all. Naming is a courtesy: a
 * catalogue that cannot be asked must not turn "unavailable" into a 500.
 */
async function nameUnavailable(
  productIds: string[],
  locale: LocaleCode
): Promise<Array<{ productId: string; name: string | null }>> {
  let names = new Map<string, string>()
  try {
    names = await getProductNames(productIds, locale)
  } catch (error) {
    console.warn('[pricing] could not name unavailable products', error)
  }
  return productIds.map((productId) => ({ productId, name: names.get(productId) ?? null }))
}

interface ResolvedPromo {
  discount: Cents
  /** Each line's share of `discount`, in basket order. */
  shares: Cents[]
  /** The code waives delivery instead of reducing the goods. */
  freeShipping: boolean
  summary: { code: string; applied: boolean; reason?: string } | null
}

/**
 * Work out what a promotion is worth right now.
 *
 * A code that cannot be applied is reported, never silently ignored: the
 * previous build dropped a failed promotion and charged the customer the higher
 * total they had not agreed to.
 */
async function resolvePromo(
  code: string | undefined,
  subtotal: Cents,
  lines: readonly DiscountLine[]
): Promise<ResolvedPromo> {
  const none = lines.map(() => ZERO)
  if (!code) return { discount: ZERO, shares: none, freeShipping: false, summary: null }

  const normalized = code.trim().toUpperCase()
  const reject = (reason: string): ResolvedPromo => ({
    discount: ZERO,
    shares: none,
    freeShipping: false,
    summary: { code: normalized, applied: false, reason },
  })

  const definition = await getPromo(normalized)
  if (!definition) return reject('unknown')
  if (!definition.isActive) return reject('inactive')

  const now = new Date()
  if (definition.validFrom && now < definition.validFrom) return reject('not_yet_valid')
  if (definition.validUntil && now > definition.validUntil) return reject('expired')
  if (definition.minOrderValue !== null && subtotal < definition.minOrderValue) {
    return reject('below_minimum')
  }

  // The counter is in Postgres because only a relational database can settle
  // "the last remaining use" between two simultaneous checkouts.
  if (definition.maxUses !== null) {
    const used = await countPromoRedemptions(normalized)
    if (used >= definition.maxUses) return reject('exhausted')
  }

  if (definition.discountType === 'free_shipping') {
    // Scoped, it holds only when EVERY line is covered. "Free delivery on the
    // tube" must not become free delivery for the bike that was put in the same
    // basket — the van costs what the van costs.
    if (!lines.every((line) => promoCovers(definition, line))) return reject('not_applicable')
    return { discount: ZERO, shares: none, freeShipping: true, summary: { code: normalized, applied: true } }
  }

  // Scoped, it is taken from the covered lines only: "50 € off a bike" is not
  // 50 € off the helmet in a basket with no bike.
  const scoped = scopedDiscount({ ...definition, discountType: definition.discountType }, lines)
  if (!scoped) return reject('not_applicable')

  return { ...scoped, freeShipping: false, summary: { code: normalized, applied: true } }
}

interface ResolvedShipping {
  price: Cents
  method: ShippingMethod | null
}

/**
 * Work out delivery cost.
 *
 * The method is re-fetched and re-checked against the destination here, so a
 * client cannot name a method that does not serve the address — the free
 * own-fleet rate is scoped to Poitiers and the Benelux, and asking for it from
 * Madrid must not work.
 */
async function resolveShipping(
  request: PriceRequest,
  subtotal: Cents,
  discount: Cents,
  basketClass: ShippingClass
): Promise<ResolvedShipping> {
  if (!request.shipping) return { price: ZERO, method: null }

  // The class is the basket's, read from the catalogue — so a client cannot
  // name the parcel rate for a basket with a bike in it.
  const eligible = await shippingMethodsFor(
    {
      country: request.shipping.country,
      ...(request.shipping.postalCode ? { postalCode: request.shipping.postalCode } : {}),
    },
    request.locale,
    basketClass
  )

  const method = eligible.find((entry) => entry.code === request.shipping?.methodCode)
  if (!method) {
    throw new AppError(ERROR_CODES.UNKNOWN_SHIPPING_METHOD, {
      internal: `${request.shipping.methodCode} does not serve ${request.shipping.country} ${request.shipping.postalCode ?? ''}`.trim(),
    })
  }

  // Free-shipping thresholds are judged on what the customer actually pays, so
  // a discount cannot push a basket over the line it no longer reaches.
  const qualifying = subtract(subtotal, discount)
  const price = method.freeAbove !== null && qualifying >= method.freeAbove ? ZERO : method.price

  return { price, method }
}
