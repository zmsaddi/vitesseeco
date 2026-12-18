/**
 * Which products a promotion covers, and what it is worth on a basket.
 *
 * A code may be restricted to products named one by one, to whole product
 * types, or both — the union. A type is how "50 € off a bike" is written: it
 * covers every bike, including one added to the catalogue after the code was
 * made, which a hand-kept list of 35 bikes would silently miss.
 *
 * Shared because the campaign banner must read a restriction exactly the way
 * the till does; a banner promising what the till refuses is the defect.
 */
import { ZERO, add, allocateProportionally, applyPercentage, type Cents } from './money'

export interface PromoScope {
  /** Products named one by one. Empty or absent restricts nothing. */
  applicableProductIds?: readonly string[] | null
  /** Product types (`bike`, `spare_part`…). Empty or absent restricts nothing. */
  applicableProductTypes?: readonly string[] | null
}

export interface ScopedItem {
  productId: string
  productType?: string | null
}

export function isScoped(scope: PromoScope): boolean {
  return (scope.applicableProductIds?.length ?? 0) > 0 || (scope.applicableProductTypes?.length ?? 0) > 0
}

export function promoCovers(scope: PromoScope, item: ScopedItem): boolean {
  if (!isScoped(scope)) return true
  if (scope.applicableProductIds?.includes(item.productId)) return true
  return Boolean(item.productType && scope.applicableProductTypes?.includes(item.productType))
}

export interface DiscountLine extends ScopedItem {
  lineTotal: Cents
}

/**
 * A percentage or a fixed amount, taken from the covered lines only, and
 * attributed to them by value so a refund of one line later has its own figure.
 *
 * A fixed amount is taken once per order and never exceeds what the covered
 * lines cost: the rest of the basket does not absorb what the bikes cannot.
 * Null means the code covers no line of this basket and must be refused.
 */
export function scopedDiscount(
  promo: PromoScope & { discountType: 'percentage' | 'fixed'; value: number },
  lines: readonly DiscountLine[]
): { discount: Cents; shares: Cents[] } | null {
  const weights = lines.map((line) => (promoCovers(promo, line) ? line.lineTotal : ZERO))
  const covered = add(...weights)
  if (isScoped(promo) && covered <= 0) return null

  const discount =
    promo.discountType === 'percentage'
      ? applyPercentage(covered, promo.value)
      : (Math.min(promo.value, covered) as Cents)

  // Lines outside the scope weigh nothing, so not even a rounding cent lands on
  // them: the leftover cents go to the heaviest weights first.
  const shares = discount > 0 ? allocateProportionally(discount, weights) : weights.map(() => ZERO)
  return { discount, shares }
}
