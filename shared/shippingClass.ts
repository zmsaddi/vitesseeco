/**
 * Shipping classes — which delivery methods a basket may be offered.
 *
 * Delivery used to depend on the destination alone, which was right while
 * everything the shop sold was a bike: a van, a driver, a day. A spare inner
 * tube is a letter-box parcel, and offering it only the van — free in Poitiers,
 * 149 € to Madrid, nothing at all to Lyon — priced it out of every market it
 * could otherwise reach.
 *
 * So a product carries a class, and so does a shipping method:
 *
 *  - `bulky`  the default. Bikes and anything else that travels the way bikes do.
 *  - `parcel` small enough to post. Its methods are flat per-country rates.
 *
 * A basket is `parcel` only when EVERY line in it is. One bike makes the whole
 * basket bulky, and the tube rides along in the van — never a 4.99 € postage
 * rate quoted for a 1 500 € bike. Store collection serves every class; it is
 * decided where the methods are filtered, not here.
 *
 * A missing or unknown value reads as `bulky`: a product nobody classified must
 * not become eligible for a cheap rate it was never priced for.
 */

export const SHIPPING_CLASSES = ['bulky', 'parcel'] as const

export type ShippingClass = (typeof SHIPPING_CLASSES)[number]

export const DEFAULT_SHIPPING_CLASS: ShippingClass = 'bulky'

export function toShippingClass(value: unknown): ShippingClass {
  return value === 'parcel' ? 'parcel' : DEFAULT_SHIPPING_CLASS
}

/**
 * The class of a whole basket. An empty basket is bulky — there is nothing in
 * it to justify the parcel rate.
 */
export function basketShippingClass(classes: readonly ShippingClass[]): ShippingClass {
  return classes.length > 0 && classes.every((entry) => entry === 'parcel') ? 'parcel' : 'bulky'
}
