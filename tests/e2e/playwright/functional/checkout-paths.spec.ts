/**
 * The two online payment paths, and the sentence a failed online attempt says.
 *
 * A card or wallet can be paid in a way that is HELD (authorized now, charged
 * only when the shop confirms) or in INSTALMENTS (Klarna/Scalapay, which cannot
 * be held). The checkout offers both as distinct choices and sends the server a
 * `payPath` so it knows which to open. When an online attempt is
 * declined/incomplete/abandoned, a clear inline message keeps the customer on
 * the step with the other methods still in reach.
 *
 * No real Stripe or PayPal SDK is loaded: the failure happens at the
 * `/api/checkout/start` fetch, before any SDK could be asked for. The shipping
 * lookup and the price are intercepted so a method can be selected and the
 * confirm button can arm deterministically, the way the house specs do; the
 * Turnstile test key arms the button after its round trip to Cloudflare.
 */
import { test, expect } from '../helpers/test'
import { displayProduct } from '../helpers/catalogue'
import type { Page, Route } from '@playwright/test'

/** The read-only fixture bike: never actually ordered — start is always intercepted. */
const LINES = [{ productId: displayProduct._id, quantity: 1 }]

/** One deterministic national method, so a delivery method can be selected. */
function oneShippingMethod(route: Route) {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      methods: [
        {
          code: 'standard-fr',
          name: 'Livraison standard',
          description: null,
          price: '9.99',
          freeAbove: null,
          estimatedDays: null,
        },
      ],
    }),
  })
}

/** Deterministic totals, so the summary prices and the confirm button settle. */
function deterministicTotals(route: Route) {
  return route.fulfill({
    status: 200,
    contentType: 'application/json',
    body: JSON.stringify({
      lines: [
        {
          productId: displayProduct._id,
          slug: displayProduct.slug,
          name: displayProduct.name.fr,
          color: null,
          image: null,
          quantity: 1,
          unitPrice: '100.00',
          lineTotal: '100.00',
          available: 5,
        },
      ],
      subtotal: '100.00',
      discount: '0.00',
      shipping: '9.99',
      shippingWaived: '0.00',
      total: '109.99',
      promo: null,
      shippingMethod: { code: 'standard-fr', name: 'Livraison standard' },
    }),
  })
}

/**
 * A payment that could not be started, as an AppError — the shape the route
 * wrapper gives. A 4xx, not a 5xx: the harness's error monitor treats any
 * first-party 5xx as a real server fault and fails the test, so a declined
 * payment is answered as a contract 4xx (the monitor tolerates asserted 4xx).
 */
function startFailed(route: Route) {
  return route.fulfill({
    status: 400,
    contentType: 'application/json',
    body: JSON.stringify({
      error: true,
      url: route.request().url(),
      statusCode: 400,
      statusMessage: 'PAYMENT_FAILED',
      message: 'PAYMENT_FAILED',
      data: { code: 'PAYMENT_FAILED', messageKey: 'errors.internal' },
    }),
  })
}

/** Fill everything a FR delivery order needs; the one method auto-selects. */
async function fillCheckout(page: Page): Promise<void> {
  await page.locator('select').first().selectOption('FR')
  await page.locator('input[autocomplete="postal-code"]').fill('75001')
  await page.locator('input[autocomplete="address-level2"]').fill('Paris')
  await page.locator('input[autocomplete="given-name"]').fill('Paula')
  await page.locator('input[autocomplete="family-name"]').fill('Payeuse')
  await page.locator('input[type="email"]').fill('paula@vitesse-eco.test')
  await page.locator('input[autocomplete="tel"]').fill('+33612345678')
  // Exactly one method: the page selects it, which opens the payment step.
  await page.locator('input[type="radio"][value="standard-fr"]').check()
  await page.locator('input[autocomplete="address-line1"]').fill('1 Rue de Rivoli')
}

test('both online paths are offered; instalments sends payPath, and a failure keeps the step usable', async ({
  page,
  seedCart,
}) => {
  // Turnstile needs a round trip to Cloudflare before the confirm button arms.
  test.setTimeout(180_000)

  await seedCart(LINES)
  await page.route('**/api/catalog/shipping**', oneShippingMethod)
  await page.route('**/api/cart/price', deterministicTotals)

  await page.goto('/commande')
  await fillCheckout(page)

  // 1. Both Stripe choices are present and distinct.
  await expect(page.getByTestId('pay-held')).toBeVisible()
  await expect(page.getByTestId('pay-instalments')).toBeVisible()

  // 2. Choosing instalments sends payPath:'instalments' with paymentMethod:'stripe'.
  await page.getByTestId('pay-instalments').check()

  let sentBody: { paymentMethod?: string; payPath?: string } | null = null
  await page.route('**/api/checkout/start', async (route) => {
    sentBody = route.request().postDataJSON() as { paymentMethod?: string; payPath?: string }
    await startFailed(route)
  })

  const confirm = page.getByRole('button', { name: 'Confirmer la commande' })
  await expect(confirm, 'Turnstile test key should arm the confirm button').toBeEnabled({ timeout: 90_000 })
  const started = page.waitForRequest('**/api/checkout/start')
  await confirm.click()
  await started

  expect(sentBody!.paymentMethod).toBe('stripe')
  expect(sentBody!.payPath).toBe('instalments')

  // 3. The failure is said inline, and the alternatives are still there to pick.
  await expect(page.getByTestId('payment-not-completed')).toBeVisible()
  // No Stripe form ever mounted: the error happened at the fetch.
  await expect(page.getByTestId('change-payment-method')).toHaveCount(0)
  // The radios are live — the customer can switch to the held path and retry.
  await page.getByTestId('pay-held').check()
  await expect(page.getByTestId('pay-held')).toBeChecked()
})
