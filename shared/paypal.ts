/**
 * The intent of every PayPal order this store creates, and the address of the
 * PayPal buttons script that approves it.
 *
 * Owned by server/payments/paypal.ts, which creates each order with this
 * intent, and read by the checkout page, which loads the buttons. PayPal
 * requires the script's `intent` to match the intent of the order it approves
 * (developer.paypal.com/sdk/js/configuration, "intent"); a script left on its
 * `capture` default refuses an AUTHORIZE order, so the customer can never pay.
 */
export const PAYPAL_ORDER_INTENT = 'AUTHORIZE' as const

export function paypalSdkUrl(clientId: string): string {
  const query = new URLSearchParams({
    'client-id': clientId,
    currency: 'EUR',
    intent: PAYPAL_ORDER_INTENT.toLowerCase(),
    components: 'buttons',
  })
  return `https://www.paypal.com/sdk/js?${query.toString()}`
}
