/**
 * The catalogue boundary.
 *
 * A document store enforces its schema in the editor, not in the data. A
 * product really can come back with a null price, a missing slug or a
 * translation nobody filled in — the previous build lost its entire sitemap to
 * exactly that, one article saved without a slug taking down every URL.
 *
 * So nothing is trusted here. Documents are parsed; anything that cannot become
 * a valid product is dropped with a warning rather than allowed to travel
 * onward as half an object. One bad row must never cost a page.
 */
import { z } from 'zod'
import { DEFAULT_LOCALE, type LocaleCode } from '../../shared/locales'
import { fromEuros, type Cents } from '../../shared/money'
import { toShippingClass } from '../../shared/shippingClass'
import {
  marketPrice,
  type MarketDefinition,
  type MarketPriceRule,
  type PriceRounding,
} from '../../shared/markets'
import type {
  Article,
  ArticleDetail,
  Brand,
  Category,
  FaqEntry,
  ProductDetail,
  ProductImage,
  ProductSpecifications,
  ProductSummary,
  ProductType,
  PromoDefinition,
  ShippingMethod,
} from './types'

/** A field the editor translates. Any locale may be absent. */
const localized = z.record(z.string(), z.string().nullable().optional()).nullable().optional()
type Localized = z.infer<typeof localized>

const imageSchema = z
  .object({
    url: z.string().url(),
    alt: z.string().nullable().optional(),
    width: z.number().int().positive().nullable().optional(),
    height: z.number().int().positive().nullable().optional(),
    lqip: z.string().nullable().optional(),
  })
  .nullable()
  .optional()

const PRODUCT_TYPES = ['bike', 'spare_part', 'accessory', 'kids_car', 'other'] as const

/**
 * A price the owner has set for one market by hand, overriding whatever the
 * catalogue-wide rule would have produced.
 */
const pricesByCountry = z
  .array(
    z.object({
      country: z.string().length(2),
      price: z.number().nonnegative(),
      compareAtPrice: z.number().nonnegative().nullable().optional(),
    })
  )
  .nullable()
  .optional()

const rawProductSchema = z.object({
  _id: z.string().min(1),
  slug: z.string().min(1),
  name: localized,
  // Authored in euros. Converted to cents here and never seen as a float again.
  price: z.number().nonnegative(),
  compareAtPrice: z.number().nonnegative().nullable().optional(),
  pricesByCountry,
  productType: z.string().nullable().optional(),
  shippingClass: z.string().nullable().optional(),
  color: localized,
  colorHex: z.string().nullable().optional(),
  modelFamily: z.string().nullable().optional(),
  isNew: z.boolean().nullable().optional(),
  isFeatured: z.boolean().nullable().optional(),
  // The brand schema stores its name as a PLAIN STRING — brands are proper
  // nouns and are not translated — while categories translate theirs. The first
  // run against the live dataset dropped every branded product because this
  // expected a record: 144 products, zero rendered, and the build was green.
  brand: z
    .object({ slug: z.string(), name: z.union([z.string(), localized]) })
    .nullable()
    .optional(),
  category: z.object({ slug: z.string(), name: localized }).nullable().optional(),
  image: imageSchema,
  // One picture per language; absent languages are simply missing keys.
  campaignImage: z.record(z.string(), imageSchema.optional()).nullable().optional(),
})

const rawProductDetailSchema = rawProductSchema.extend({
  sku: z.string().nullable().optional(),
  gtin: z.string().nullable().optional(),
  gtinAssembled: z.string().nullable().optional(),
  manufacturerMpn: z.string().nullable().optional(),
  shortDescription: localized,
  description: localized,
  warranty: localized,
  highlights: z.array(localized).nullable().optional(),
  images: z.array(imageSchema).nullable().optional(),
  videoUrl: z.string().nullable().optional(),
  // seoFields stores title and description as PLAIN STRINGS. Expecting a
  // localized record here made parseProductDetail drop every product that had
  // SEO filled in — so the listing looked perfect while every product page
  // answered 404. Found by running against the live dataset, not by reading.
  seo: z
    .object({
      title: z.union([z.string(), localized]),
      description: z.union([z.string(), localized]),
    })
    .nullable()
    .optional(),
  specifications: z
    .object({
      motor: z.string().nullable().optional(),
      battery: z.string().nullable().optional(),
      tireSize: z.string().nullable().optional(),
      range: localized,
      brakeType: localized,
      maxSpeed: z.number().nullable().optional(),
      weight: z.number().nullable().optional(),
      chargeTime: localized,
      maxLoad: z.number().nullable().optional(),
      dimensions: z.string().nullable().optional(),
      suspension: localized,
      frame: localized,
      gears: localized,
    })
    .nullable()
    .optional(),
})

/**
 * Resolve a translated field.
 *
 * Falls back to the default locale, then to any locale that has content: a
 * German visitor is better served a French product name than an empty heading.
 */
export function translate(
  field: Localized | string | null | undefined,
  locale: LocaleCode
): string | null {
  if (!field) return null
  // Some Studio fields are not translated at all — a brand is a proper noun,
  // an SEO title was authored once — and arrive as plain strings.
  if (typeof field === 'string') return field.trim() || null

  const requested = field[locale]
  if (requested && requested.trim()) return requested.trim()

  const fallback = field[DEFAULT_LOCALE]
  if (fallback && fallback.trim()) return fallback.trim()

  for (const [key, value] of Object.entries(field)) {
    // Array members carry Sanity's own _key (and objects a _type) beside the
    // locale entries. Without this guard the last-resort fallback could hand
    // "h-0" or "seoFields" to a customer as visible text.
    if (key.startsWith('_')) continue
    if (value && value.trim()) return value.trim()
  }
  return null
}

function toImage(raw: z.infer<typeof imageSchema>, fallbackAlt: string): ProductImage | null {
  if (!raw?.url) return null
  return {
    url: raw.url,
    alt: raw.alt?.trim() || fallbackAlt,
    width: raw.width ?? 1200,
    height: raw.height ?? 1200,
    lqip: raw.lqip ?? null,
  }
}

function toProductType(value: string | null | undefined): ProductType {
  return (PRODUCT_TYPES as readonly string[]).includes(value ?? '') ? (value as ProductType) : 'other'
}

/**
 * A strike-through price is only shown when it is genuinely higher. A
 * mis-keyed value must not advertise a discount that does not exist.
 */
function toCompareAtPrice(compareAt: number | null | undefined, price: Cents): Cents | null {
  if (compareAt == null) return null
  const asCents = fromEuros(compareAt)
  return asCents > price ? asCents : null
}

export interface ParseContext {
  locale: LocaleCode
  /**
   * Sellable quantities from Postgres, keyed by product id — or `null` when the
   * stock store could not be reached, which is not the same as everything being
   * sold out. See `availabilityFor` in ./index.ts.
   */
  availability: Map<string, number> | null
  /** Whose price list applies. Derived from the URL — see shared/markets.ts. */
  market: MarketDefinition
  /** That market's catalogue-wide adjustment, when the owner has set one. */
  priceRule: MarketPriceRule | null
}

/**
 * What a product costs in the market being served.
 *
 * A hand-set price for the market wins outright. Otherwise the base price is put
 * through the market's rule, and the struck-through price is put through the
 * same one — leaving `compareAtPrice` un-adjusted would quietly change the size
 * of every advertised discount the moment a market was moved by a percent.
 */
export function priceInMarket(
  raw: {
    price: number
    compareAtPrice?: number | null
    pricesByCountry?: Array<{ country: string; price: number; compareAtPrice?: number | null }> | null
  },
  market: MarketDefinition,
  priceRule: MarketPriceRule | null
): { price: Cents; compareAtPrice: Cents | null } {
  const override = (raw.pricesByCountry ?? []).find(
    (entry) => entry.country.trim().toUpperCase() === market.country
  )

  if (override) {
    const price = fromEuros(override.price)
    return {
      price,
      compareAtPrice: toCompareAtPrice(override.compareAtPrice ?? null, price),
    }
  }

  const price = marketPrice(fromEuros(raw.price), priceRule)
  const compareAt =
    raw.compareAtPrice == null ? null : marketPrice(fromEuros(raw.compareAtPrice), priceRule)

  return { price, compareAtPrice: compareAt !== null && compareAt > price ? compareAt : null }
}

function resolvePrice(
  raw: { price: number; compareAtPrice?: number | null; pricesByCountry?: z.infer<typeof pricesByCountry> },
  context: ParseContext
): { price: Cents; compareAtPrice: Cents | null } {
  // The feed builder calls priceInMarket directly, so a product page and a
  // Merchant listing cannot compute the same product's price two different ways
  // — which is precisely the mismatch that disapproves an item.
  return priceInMarket(raw, context.market, context.priceRule)
}

const ROUNDINGS: readonly PriceRounding[] = ['exact', 'euro', 'charm']

const rawMarketRuleSchema = z.object({
  country: z.string().length(2),
  adjustmentPercent: z.number().min(-90).max(900).nullable().optional(),
  rounding: z.string().nullable().optional(),
})

/**
 * Read the owner's market adjustments.
 *
 * A malformed entry is dropped rather than guessed at: a market that silently
 * falls back to the base price is a smaller mistake than one priced from a
 * number nobody meant.
 */
export function parseMarketRules(documents: unknown): Map<string, MarketPriceRule> {
  const rules = new Map<string, MarketPriceRule>()
  if (!Array.isArray(documents)) return rules

  for (const entry of documents) {
    const parsed = rawMarketRuleSchema.safeParse(entry)
    if (!parsed.success) {
      warn(entry, parsed.error)
      continue
    }
    const country = parsed.data.country.trim().toUpperCase()
    const rounding = (ROUNDINGS as readonly string[]).includes(parsed.data.rounding ?? '')
      ? (parsed.data.rounding as PriceRounding)
      : 'exact'
    rules.set(country, {
      country,
      adjustmentPercent: parsed.data.adjustmentPercent ?? 0,
      rounding,
    })
  }
  return rules
}

function warn(document: unknown, error: z.ZodError): void {
  const id = (document as { _id?: string })?._id ?? 'unknown'
  const problems = error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')
  // Loud enough to fix, quiet enough not to take the page down with it.
  console.warn(`[catalog] dropping malformed document ${id} — ${problems}`)
}

const rawProductNameSchema = z.object({
  _id: z.string().min(1),
  name: z.union([z.string(), localized]),
})

/**
 * Only what a product is called — for naming a basket line that is no longer
 * for sale, where nothing else about the product matters any more.
 */
export function parseProductName(
  document: unknown,
  locale: LocaleCode
): { id: string; name: string } | null {
  const parsed = rawProductNameSchema.safeParse(document)
  if (!parsed.success) return null
  const name = translate(parsed.data.name, locale)
  return name ? { id: parsed.data._id, name } : null
}

export function parseProductSummary(document: unknown, context: ParseContext): ProductSummary | null {
  const parsed = rawProductSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }

  const raw = parsed.data
  const name = translate(raw.name, context.locale)
  // A product with no name in any language cannot be sold or listed.
  if (!name) {
    console.warn(`[catalog] dropping ${raw._id} — no name in any locale`)
    return null
  }

  const { price, compareAtPrice } = resolvePrice(raw, context)
  const brandName = raw.brand
    ? typeof raw.brand.name === 'string'
      ? raw.brand.name.trim() || null
      : translate(raw.brand.name, context.locale)
    : null
  const categoryName = raw.category ? translate(raw.category.name, context.locale) : null

  return {
    id: raw._id,
    slug: raw.slug,
    name,
    // The owner's decision (2026-12-03): where a product has a campaign picture
    // in this language, it is the product's main image across the site — cards,
    // basket, product page. The clean photo stays first in `images`, which the
    // structured data reads, and the Merchant feed has its own projection.
    image: toImage(raw.campaignImage?.[context.locale] ?? null, name) ?? toImage(raw.image, name),
    price,
    compareAtPrice,
    productType: toProductType(raw.productType),
    shippingClass: toShippingClass(raw.shippingClass),
    brand: raw.brand && brandName ? { slug: raw.brand.slug, name: brandName } : null,
    category: raw.category && categoryName ? { slug: raw.category.slug, name: categoryName } : null,
    color: translate(raw.color, context.locale),
    colorHex: raw.colorHex ?? null,
    modelFamily: raw.modelFamily ?? null,
    isNew: raw.isNew ?? false,
    isFeatured: raw.isFeatured ?? false,
    // Null propagates deliberately: "we could not ask" must not render as "sold
    // out". A product absent from a successful read is a real zero.
    available: context.availability ? (context.availability.get(raw._id) ?? 0) : null,
  }
}

export function parseProductDetail(
  document: unknown,
  context: ParseContext,
  siblings: ProductSummary[]
): ProductDetail | null {
  const summary = parseProductSummary(document, context)
  if (!summary) return null

  const parsed = rawProductDetailSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const raw = parsed.data
  const specs = raw.specifications

  const specifications: ProductSpecifications = {
    motor: specs?.motor ?? null,
    battery: specs?.battery ?? null,
    tireSize: specs?.tireSize ?? null,
    range: translate(specs?.range, context.locale),
    brakeType: translate(specs?.brakeType, context.locale),
    maxSpeed: specs?.maxSpeed ?? null,
    weight: specs?.weight ?? null,
    chargeTime: translate(specs?.chargeTime, context.locale),
    maxLoad: specs?.maxLoad ?? null,
    dimensions: specs?.dimensions ?? null,
    suspension: translate(specs?.suspension, context.locale),
    frame: translate(specs?.frame, context.locale),
    gears: translate(specs?.gears, context.locale),
  }

  return {
    ...summary,
    sku: raw.sku ?? null,
    gtin: raw.gtin ?? null,
    gtinAssembled: raw.gtinAssembled ?? null,
    manufacturerMpn: raw.manufacturerMpn ?? null,
    shortDescription: translate(raw.shortDescription, context.locale),
    description: translate(raw.description, context.locale),
    warranty: translate(raw.warranty, context.locale),
    highlights: (raw.highlights ?? [])
      .map((entry) => translate(entry, context.locale))
      .filter((entry): entry is string => Boolean(entry)),
    specifications,
    images: (raw.images ?? [])
      .map((image) => toImage(image, summary.name))
      .filter((image): image is ProductImage => image !== null),
    videoUrl: raw.videoUrl ?? null,
    // This language's picture or none: a campaign image carries words, and
    // falling back to French would put French text on the Dutch page.
    campaignImage: toImage(raw.campaignImage?.[context.locale] ?? null, summary.name),
    seo: {
      title: translate(raw.seo?.title, context.locale),
      description: translate(raw.seo?.description, context.locale),
    },
    siblings,
  }
}

const rawArticleSchema = z.object({
  _id: z.string().min(1),
  slug: z.string().min(1),
  title: localized,
  excerpt: localized,
  publishedAt: z.string().nullable().optional(),
  author: z.string().nullable().optional(),
  image: imageSchema,
  _updatedAt: z.string().nullable().optional(),
})

// SEO fields are authored once in the Studio as plain strings — translate()
// has always accepted both shapes; this schema forgot, and every article
// carrying an SEO title was silently 404ing while the index listed it.
const onceAuthored = z.union([z.string(), localized]).nullable().optional()

const rawArticleDetailSchema = rawArticleSchema.extend({
  content: localized,
  seo: z.object({ title: onceAuthored, description: onceAuthored }).nullable().optional(),
})

export function parseArticle(document: unknown, locale: LocaleCode): Article | null {
  const parsed = rawArticleSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const raw = parsed.data
  const title = translate(raw.title, locale)
  // An article with no title in any language cannot be listed or linked.
  if (!title) {
    console.warn(`[catalog] dropping article ${raw._id} — no title in any locale`)
    return null
  }
  return {
    id: raw._id,
    slug: raw.slug,
    title,
    excerpt: translate(raw.excerpt, locale),
    publishedAt: raw.publishedAt ?? null,
    author: raw.author ?? null,
    image: toImage(raw.image, title),
    updatedAt: (raw._updatedAt ?? '').slice(0, 10),
  }
}

export function parseArticleDetail(
  document: unknown,
  locale: LocaleCode,
  relatedProducts: ProductSummary[]
): ArticleDetail | null {
  const summary = parseArticle(document, locale)
  if (!summary) return null

  const parsed = rawArticleDetailSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  return {
    ...summary,
    content: translate(parsed.data.content, locale),
    seo: {
      title: translate(parsed.data.seo?.title, locale),
      description: translate(parsed.data.seo?.description, locale),
    },
    relatedProducts,
  }
}

const rawFaqSchema = z.object({
  _id: z.string().min(1),
  question: localized,
  answer: localized,
  category: z.string().nullable().optional(),
})

export function parseFaq(document: unknown, locale: LocaleCode): FaqEntry | null {
  const parsed = rawFaqSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const question = translate(parsed.data.question, locale)
  const answer = translate(parsed.data.answer, locale)
  // Half an entry is worse than none: FAQPage structured data with an empty
  // answer is a rich-result error rather than a missing one.
  if (!question || !answer) return null
  return {
    id: parsed.data._id,
    question,
    answer,
    category: parsed.data.category ?? null,
  }
}

const rawCategorySchema = z.object({
  _id: z.string().min(1),
  slug: z.string().min(1),
  name: localized,
  description: localized,
  image: imageSchema,
})

export function parseCategory(document: unknown, locale: LocaleCode): Category | null {
  const parsed = rawCategorySchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const name = translate(parsed.data.name, locale)
  if (!name) return null
  return {
    id: parsed.data._id,
    slug: parsed.data.slug,
    name,
    description: translate(parsed.data.description, locale),
    image: toImage(parsed.data.image, name),
  }
}

const rawBrandSchema = z.object({
  _id: z.string().min(1),
  slug: z.string().min(1),
  name: z.string().min(1),
  logo: imageSchema,
})

export function parseBrand(document: unknown): Brand | null {
  const parsed = rawBrandSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  return {
    id: parsed.data._id,
    slug: parsed.data.slug,
    name: parsed.data.name,
    logo: toImage(parsed.data.logo, parsed.data.name),
  }
}

const rawShippingSchema = z.object({
  code: z.string().min(1),
  name: localized,
  description: localized,
  price: z.number().nonnegative(),
  freeAbove: z.number().nonnegative().nullable().optional(),
  estimatedDays: z.string().nullable().optional(),
  zones: z.array(z.string()).nullable().optional(),
  postalCodePrefixes: z.array(z.string()).nullable().optional(),
  shippingClass: z.string().nullable().optional(),
  sortOrder: z.number().nullable().optional(),
})

export function parseShippingMethod(document: unknown, locale: LocaleCode): ShippingMethod | null {
  const parsed = rawShippingSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const raw = parsed.data
  const name = translate(raw.name, locale)
  if (!name) return null

  return {
    code: raw.code,
    name,
    description: translate(raw.description, locale),
    price: fromEuros(raw.price),
    freeAbove: raw.freeAbove == null ? null : fromEuros(raw.freeAbove),
    estimatedDays: raw.estimatedDays ?? null,
    countries: (raw.zones ?? []).map((zone) => zone.toUpperCase()),
    postalPrefixes: (raw.postalCodePrefixes ?? []).map((prefix) =>
      prefix.replace(/\s/g, '').toUpperCase()
    ),
    shippingClass: toShippingClass(raw.shippingClass),
    sortOrder: raw.sortOrder ?? 0,
  }
}

const rawPromoSchema = z.object({
  code: z.string().min(1),
  discountType: z.enum(['percentage', 'fixed', 'free_shipping']),
  // Free shipping carries no amount: what it is worth is whatever delivery
  // would have cost, which only the basket knows.
  discountValue: z.number().nonnegative().nullable().optional(),
  minOrderAmount: z.number().nonnegative().nullable().optional(),
  maxUses: z.number().int().positive().nullable().optional(),
  validFrom: z.string().nullable().optional(),
  validUntil: z.string().nullable().optional(),
  isActive: z.boolean().nullable().optional(),
  applicableProductIds: z.array(z.string()).nullable().optional(),
  applicableProductTypes: z.array(z.string()).nullable().optional(),
})

export function parsePromo(document: unknown): PromoDefinition | null {
  const parsed = rawPromoSchema.safeParse(document)
  if (!parsed.success) {
    warn(document, parsed.error)
    return null
  }
  const raw = parsed.data

  if (raw.discountType !== 'free_shipping' && !(typeof raw.discountValue === 'number' && raw.discountValue > 0)) {
    console.warn(`[catalog] promo ${raw.code} declares no discount value — ignoring`)
    return null
  }
  const amount = raw.discountValue ?? 0

  // A percentage above 100 would make the basket negative. The order total is
  // clamped anyway, but a nonsensical definition should never get that far.
  if (raw.discountType === 'percentage' && amount > 100) {
    console.warn(`[catalog] promo ${raw.code} declares ${raw.discountValue}% — ignoring`)
    return null
  }

  return {
    code: raw.code.trim().toUpperCase(),
    discountType: raw.discountType,
    value: raw.discountType === 'fixed' ? fromEuros(amount) : raw.discountType === 'percentage' ? amount : 0,
    minOrderValue: raw.minOrderAmount == null ? null : fromEuros(raw.minOrderAmount),
    maxUses: raw.maxUses ?? null,
    validFrom: raw.validFrom ? new Date(raw.validFrom) : null,
    validUntil: raw.validUntil ? new Date(raw.validUntil) : null,
    isActive: raw.isActive ?? false,
    // A product reference may point at a draft id; the published id is what a
    // basket carries.
    applicableProductIds: [...new Set((raw.applicableProductIds ?? []).map((id) => id.replace(/^drafts./, '')))],
    applicableProductTypes: [...new Set(raw.applicableProductTypes ?? [])],
  }
}
