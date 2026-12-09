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
 *  - `heavy`  big or heavy parts that still post, but not for letter-box money —
 *             batteries, motors, forks, wheels, fat tyres. A flat mid rate.
 *  - `parcel` small enough to post cheaply. Flat per-country letter-box rates.
 *
 * A basket takes the costliest class present, because one line decides what the
 * carrier must be: `bulky` > `heavy` > `parcel`. One bike makes the whole basket
 * bulky and the tube rides along in the van — never a parcel rate quoted for a
 * 1 500 € bike; one battery makes a basket of small parts `heavy`. An all-parcel
 * basket, and only that, is `parcel`. Store collection serves every class; it is
 * decided where the methods are filtered, not here.
 *
 * A missing or unknown value reads as `bulky`: a product nobody classified must
 * not become eligible for a cheap rate it was never priced for.
 */

export const SHIPPING_CLASSES = ['bulky', 'heavy', 'parcel'] as const

export type ShippingClass = (typeof SHIPPING_CLASSES)[number]

export const DEFAULT_SHIPPING_CLASS: ShippingClass = 'bulky'

export function toShippingClass(value: unknown): ShippingClass {
  if (value === 'parcel') return 'parcel'
  if (value === 'heavy') return 'heavy'
  return DEFAULT_SHIPPING_CLASS
}

/**
 * The class of a whole basket: the costliest class any line carries, so the
 * carrier a single line demands is the one the basket is quoted. An empty basket
 * is bulky — there is nothing in it to justify a cheaper rate.
 */
export function basketShippingClass(classes: readonly ShippingClass[]): ShippingClass {
  if (classes.length === 0) return DEFAULT_SHIPPING_CLASS
  if (classes.some((entry) => entry === 'bulky')) return 'bulky'
  if (classes.some((entry) => entry === 'heavy')) return 'heavy'
  return 'parcel'
}
