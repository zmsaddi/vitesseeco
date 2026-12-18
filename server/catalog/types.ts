/**
 * The catalogue as the rest of the system sees it.
 *
 * These are not Sanity's shapes. Everything that leaves this layer has already
 * been validated, resolved into one language, and converted into cents — so no
 * caller ever has to think about a missing translation, a null price, or which
 * document store the data came from. Replacing Sanity later would change one
 * directory and nothing else.
 */
import type { Cents } from '../../shared/money'
import type { LocaleCode } from '../../shared/locales'
import type { MarketDefinition } from '../../shared/markets'
import type { ShippingClass } from '../../shared/shippingClass'

export type ProductType = 'bike' | 'spare_part' | 'accessory' | 'kids_car' | 'other'

export interface ProductImage {
  url: string
  alt: string
  width: number
  height: number
  /** Tiny inline preview so a card can paint before the image arrives. */
  lqip: string | null
}

export interface ProductSummary {
  id: string
  slug: string
  name: string
  /**
   * The product's main image on the site: this language's campaign picture
   * when there is one, otherwise the first photo. null when there is neither.
   */
  image: ProductImage | null
  price: Cents
  /** Only present when it is genuinely higher than `price`. */
  compareAtPrice: Cents | null
  productType: ProductType
  /** Which delivery methods it may be offered. See shared/shippingClass.ts. */
  shippingClass: ShippingClass
  brand: { slug: string; name: string } | null
  category: { slug: string; name: string } | null
  color: string | null
  colorHex: string | null
  modelFamily: string | null
  isNew: boolean
  isFeatured: boolean
  /**
   * Sellable quantity, read from Postgres — never from the catalogue. The
   * document store cannot decrement anything atomically, so it does not get to
   * hold a number that decides whether a sale is possible.
   *
   * `null` means the stock store could not be asked, which is NOT zero. A
   * consumer must render it as "unknown" and must not claim the product is sold
   * out: a Postgres outage once turned the whole shop into an empty page, and
   * turning it into a shop where everything reads "out of stock" would only
   * replace one lie with another. The server remains the authority at checkout.
   */
  available: number | null
}

export interface ProductSpecifications {
  motor: string | null
  battery: string | null
  tireSize: string | null
  range: string | null
  brakeType: string | null
  maxSpeed: number | null
  weight: number | null
  chargeTime: string | null
  maxLoad: number | null
  dimensions: string | null
  suspension: string | null
  frame: string | null
  gears: string | null
}

export interface ProductDetail extends ProductSummary {
  /**
   * Where this can actually be delivered, and for how much. Read from the same
   * shipping documents the checkout and the Merchant feed use, so the page
   * cannot claim a delivery footprint the feed contradicts.
   */
  deliveryCoverage?: Array<{ country: string; priceCents: number; postalPrefixes: string[] }>
  sku: string | null
  /** EAN-13 for the bike as it ships in its box. */
  gtin: string | null
  /** A different EAN-13 the supplier assigns to the ready-to-ride bike. */
  gtinAssembled: string | null
  /**
   * The manufacturer's own part number. Distinct from `sku`, which is ours:
   * Google's rules forbid sending a code we invented as an MPN, and an MPN is
   * the free, official substitute when a GTIN is absent.
   */
  manufacturerMpn: string | null
  shortDescription: string | null
  description: string | null
  warranty: string | null
  highlights: string[]
  specifications: ProductSpecifications
  images: ProductImage[]
  /**
   * A campaign visual in the page's language: the main `image` on the site and
   * first in the gallery. Kept out of `images` on purpose: the Merchant feed
   * and the structured data keep the clean product photo, because Google
   * treats text over a product image as a promotional overlay.
   */
  campaignImage: ProductImage | null
  videoUrl: string | null
  seo: { title: string | null; description: string | null }
  /** Other colours of the same model. Empty when the product has no family. */
  siblings: ProductSummary[]
}

export interface Article {
  id: string
  slug: string
  title: string
  excerpt: string | null
  publishedAt: string | null
  author: string | null
  image: ProductImage | null
  updatedAt: string
}

export interface ArticleDetail extends Article {
  content: string | null
  seo: { title: string | null; description: string | null }
  /** Products the article talks about, so a reader can act on it. */
  relatedProducts: ProductSummary[]
}

export interface FaqEntry {
  id: string
  question: string
  answer: string
  category: string | null
}

export interface Category {
  id: string
  slug: string
  name: string
  description: string | null
  image: ProductImage | null
}

export interface Brand {
  id: string
  slug: string
  name: string
  logo: ProductImage | null
}

export interface ShippingMethod {
  code: string
  name: string
  description: string | null
  price: Cents
  /** Free above this basket value, when set. */
  freeAbove: Cents | null
  estimatedDays: string | null
  countries: string[]
  /**
   * Postal prefixes this method serves. Empty means the whole country.
   * This is how own-fleet delivery is scoped to Poitiers and the Benelux.
   */
  postalPrefixes: string[]
  /** Offered only to baskets of this class; pickup ignores it. */
  shippingClass: ShippingClass
  sortOrder: number
}

export interface PromoDefinition {
  code: string
  discountType: 'percentage' | 'fixed' | 'free_shipping'
  /** Percent (1-100) for `percentage`, cents for `fixed`, 0 for `free_shipping`. */
  value: number
  minOrderValue: Cents | null
  maxUses: number | null
  validFrom: Date | null
  validUntil: Date | null
  isActive: boolean
  /**
   * The code's restriction, read as one union by shared/promoScope.ts: products
   * named by id, plus every product of the named types. Both empty means every
   * product. A percentage or fixed code is taken from the covered lines only;
   * free shipping applies only when EVERY basket line is covered.
   */
  applicableProductIds: string[]
  /**
   * Kept as written, unknown values included: a type nothing matches leaves the
   * code narrow, where dropping it would widen the code to every product.
   */
  applicableProductTypes: string[]
}

export interface ProductQuery {
  locale: LocaleCode
  /**
   * Whose price list to quote. Omitted means the locale decides, which is the
   * normal case — see shared/markets.ts for why this is never a client field.
   */
  market?: MarketDefinition
  productType?: ProductType
  categorySlug?: string
  brandSlug?: string
  search?: string
  /** Hide anything with no sellable quantity. */
  inStockOnly?: boolean
  sort?: 'relevance' | 'price_asc' | 'price_desc' | 'newest'
  page?: number
  perPage?: number
}

export interface Paginated<T> {
  items: T[]
  total: number
  page: number
  perPage: number
  totalPages: number
}
