/**
 * Read a direct purchase ("buy now") back out of an address — see `buyNow.ts`.
 *
 * Judged by the very schemas the order endpoint applies, so the page can never
 * offer to buy a line the server would refuse to read. Three answers, because
 * the checkout acts on three:
 *
 *  - `none`    no `buy` in the address: an ordinary basket checkout;
 *  - `invalid` a `buy` that does not pass. The page says the link is broken
 *              rather than falling back to the basket — quietly selling the
 *              customer whatever their basket held instead of what they
 *              clicked is the one wrong answer;
 *  - `valid`   the one line to buy, and the promo code it came with.
 *
 * A promo code that is not even well-formed does not make the purchase invalid:
 * it is kept, as typed, so the page can say it was refused. A code dropped
 * without a word is a customer charged a total they did not agree to.
 */
import { productIdSchema, promoCodeSchema, quantitySchema } from './schemas'
import { BUY_NOW_PARAM } from './buyNow'

export type BuyNowRead =
  | { kind: 'none' }
  | { kind: 'invalid' }
  | {
      kind: 'valid'
      line: { productId: string; quantity: number }
      promo: {
        /** Well-formed and normalised (trimmed, upper-cased); whether it APPLIES is the server's answer. */
        code: string | null
        /** As typed, when it is not even a code's shape. */
        malformed: string | null
      }
    }

/** A router query value is a string, null, or an array of either; the first string wins. */
function first(value: unknown): string | null {
  const candidate = Array.isArray(value) ? value[0] : value
  return typeof candidate === 'string' ? candidate : null
}

export function readBuyNow(query: Record<string, unknown>): BuyNowRead {
  if (!(BUY_NOW_PARAM.product in query)) return { kind: 'none' }

  const productId = productIdSchema.safeParse(first(query[BUY_NOW_PARAM.product]))

  // Absent means one. Present, it must be written as a whole number: Number()
  // alone reads "", " 2" and "1e0" as quantities nobody wrote.
  const typedQuantity = first(query[BUY_NOW_PARAM.quantity])
  const quantity = quantitySchema.safeParse(
    typedQuantity === null ? 1 : /^\d{1,3}$/.test(typedQuantity) ? Number(typedQuantity) : Number.NaN
  )

  if (!productId.success || !quantity.success) return { kind: 'invalid' }

  const typedPromo = first(query[BUY_NOW_PARAM.promo])?.trim() ?? ''
  const promo = typedPromo ? promoCodeSchema.safeParse(typedPromo) : null

  return {
    kind: 'valid',
    line: { productId: productId.data, quantity: quantity.data },
    promo: {
      code: promo?.success ? promo.data : null,
      malformed: promo && !promo.success ? typedPromo : null,
    },
  }
}
