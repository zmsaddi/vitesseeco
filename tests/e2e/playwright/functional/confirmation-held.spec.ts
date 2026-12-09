/**
 * The confirmation page for a held (authorized) order, a failed payment and a
 * captured one — each state fulfilled from a stubbed session-status, so no
 * provider is involved.
 *
 * The Google Customer Reviews opt-in is the thing under test beside the copy:
 * it must be offered for a captured sale only. A held order is not a concluded
 * sale (the money may still be released), so it must not invite a review. The
 * opt-in defines `window.renderOptIn` and adds the apis.google.com script, so
 * either is the witness. The customer's email is seeded in the checkout mirror
 * because the opt-in does nothing without one — that way an absent opt-in
 * proves the gate, not a missing email.
 */
import type { Page } from '@playwright/test'
import { test, expect } from '../helpers/test'

const ORDER = 'ORD-HELD0001'
const URL_PATH = `/commande/confirmation?order=${ORDER}&session=cs_test_heldabc123`

async function openWithState(page: Page, state: 'authorized' | 'paid' | 'failed'): Promise<void> {
  await page.context().addInitScript(() => {
    window.sessionStorage.setItem(
      'vitesse.checkout.v1',
      JSON.stringify({ email: 'held@example.com', country: 'FR' })
    )
  })
  await page.route('**/api/checkout/session-status**', (route) =>
    route.fulfill({ json: { state, orderNumber: ORDER } })
  )
  // The real Google script must never load in the harness.
  await page.route('**/apis.google.com/js/platform.js**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/javascript', body: '' })
  )
  await page.goto(URL_PATH)
}

const optInOffered = (page: Page): Promise<boolean> =>
  page.evaluate(
    () =>
      typeof (window as unknown as { renderOptIn?: unknown }).renderOptIn === 'function' ||
      document.querySelector('script[src*="apis.google.com"]') !== null
  )

test('a held order says it is reserved, shows its number and offers no review', async ({ page }) => {
  await openWithState(page, 'authorized')

  await expect(page.getByTestId('confirmation-authorized')).toBeVisible()
  await expect(page.getByText(ORDER)).toBeVisible()
  expect(await optInOffered(page)).toBe(false)
})

test('a failed payment offers the way back to checkout', async ({ page }) => {
  await openWithState(page, 'failed')

  await expect(page.getByTestId('retry-checkout')).toBeVisible()
  await expect(page.getByTestId('confirmation-authorized')).toHaveCount(0)
  expect(await optInOffered(page)).toBe(false)
})

test('a captured payment is concluded and offers the review', async ({ page }) => {
  await openWithState(page, 'paid')

  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(page.getByTestId('confirmation-authorized')).toHaveCount(0)
  await expect.poll(() => optInOffered(page)).toBe(true)
})
