/**
 * "Buy now" — one product bought straight from its page, the basket left alone.
 *
 * The whole purchase travels in the address:
 *
 *   /commande?buy=<productId>&qty=<n>[&promo=<code>]
 *
 * The URL is the state, on purpose. A reload keeps the mode, a campaign can
 * link straight to it, and the confirmation page — reached after a payment
 * redirect, possibly in a tab a bank's app opened — reads from its own address
 * that the basket was not what was bought, where anything the checkout tab had
 * stored would be missing.
 *
 * This file only WRITES that address and is free of zod, because the product
 * page builds it and must not carry the validation library to do so. Reading it
 * back is `readBuyNow.ts`, judged by the schemas the order endpoint applies.
 */

/** The query keys a direct purchase travels by. A campaign link is written with these. */
export const BUY_NOW_PARAM = {
  product: 'buy',
  quantity: 'qty',
  promo: 'promo',
} as const

/** The query of a direct purchase: what, how many, and the code it is bought with, if any. */
export function buyNowQuery(
  line: { productId: string; quantity: number },
  promoCode?: string | null
): Record<string, string> {
  return {
    [BUY_NOW_PARAM.product]: line.productId,
    [BUY_NOW_PARAM.quantity]: String(line.quantity),
    ...(promoCode ? { [BUY_NOW_PARAM.promo]: promoCode } : {}),
  }
}
