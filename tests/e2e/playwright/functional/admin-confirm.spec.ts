/**
 * The owner's side of an authorized (held) order.
 *
 * A held order has money reserved at the provider and nothing taken yet: the
 * owner either confirms it (capture) or cancels it (release). Cancelling an
 * order that was already paid owes the customer a refund, so that click asks
 * once more and the PATCH carries the acknowledgement.
 *
 * The orders are synthetic and served to the BROWSER: the detail page is
 * reached by a client-side navigation, so its fetches go through the browser,
 * where they are answered here. The candidate needs no Stripe key and nothing
 * in this file can change a real order. Everything is located by test id, not
 * by copy: the wording is the translators' to change.
 */
import type { Page, Route } from '@playwright/test'
import { test, expect, waitForHydration } from '../helpers/test'
import { adminCookies } from '../helpers/admin'

// One admin login for the whole file, so the tests share one worker and run in order.
test.describe.configure({ mode: 'serial' })

const NUMBER = 'VE-TEST-0001'
const HOUR = 3_600_000

function order(status: string, overrides: Record<string, unknown> = {}) {
  return {
    orderNumber: NUMBER,
    status,
    paymentMethod: 'stripe',
    shippingMethodCode: 'pickup',
    locale: 'fr',
    marketCountry: 'FR',
    subtotal: '100.00',
    discount: '0.00',
    shipping: '0.00',
    total: '100.00',
    vat: { ratePercent: 20, amount: '16.67' },
    promoCode: null,
    customerSnapshot: { name: 'Jean Dupont', email: 'jean@example.com' },
    guestEmail: null,
    shippingAddress: null,
    billingAddress: null,
    trackingNumber: null,
    notes: null,
    adminNotes: null,
    createdAt: new Date(Date.now() - 2 * HOUR).toISOString(),
    authorizedAt: null,
    holdExpiresAt: null,
    paidAt: null,
    shippedAt: null,
    deliveredAt: null,
    cancelledAt: null,
    items: [],
    ...overrides,
  }
}

const held = () =>
  order('authorized', {
    authorizedAt: new Date(Date.now() - HOUR).toISOString(),
    holdExpiresAt: new Date(Date.now() + 6 * 24 * HOUR).toISOString(),
  })

let cookies: Awaited<ReturnType<typeof adminCookies>>
test.beforeAll(async ({ baseURL }) => {
  cookies = await adminCookies(baseURL!)
})

/** The order the browser is told exists, and every PATCH body it sent. */
let current: Record<string, unknown>
let patches: unknown[] = []
/** What the order becomes once a PATCH lands. */
let afterPatch: Record<string, unknown>

test.beforeEach(async ({ context }) => {
  patches = []
  await context.addCookies(cookies)
  await context.route('**/api/admin/orders/**', (route: Route) => {
    if (route.request().method() === 'PATCH') {
      patches.push(route.request().postDataJSON())
      current = afterPatch
      return route.fulfill({ json: { ok: true } })
    }
    return route.fulfill({ json: current })
  })
})

/** The server-rendered dashboard first, then a client-side step to the order: its fetch is the browser's. */
async function openOrder(page: Page): Promise<void> {
  await page.goto('/admin')
  await waitForHydration(page)
  await page.evaluate((path) => {
    const app = (document.querySelector('#__nuxt') as unknown as { __vue_app__: { config: { globalProperties: { $router: { push(to: string): void } } } } }).__vue_app__
    app.config.globalProperties.$router.push(path)
  }, `/admin/commandes/${NUMBER}`)
  await expect(page.getByRole('heading', { level: 1 })).toContainText(NUMBER)
}

test('a held order shows its panel, its expiry and both actions', async ({ page }) => {
  current = held()
  afterPatch = current
  await openOrder(page)

  const panel = page.getByTestId('hold-panel')
  await expect(panel).toBeVisible()
  await expect(panel.getByTestId('hold-expires')).toBeVisible()
  await expect(page.getByTestId('confirm-capture')).toBeVisible()
  await expect(page.getByTestId('cancel-release')).toBeVisible()
  await expect(page.getByTestId('refund-confirm')).toHaveCount(0)
})

test('confirming sends the capture action and the order then reads paid', async ({ page }) => {
  current = held()
  afterPatch = order('paid', { paidAt: new Date().toISOString() })
  await openOrder(page)

  await page.getByTestId('confirm-capture').click()
  await expect.poll(() => patches).toEqual([{ action: 'confirm_capture', expectedStatus: 'authorized' }])
  await expect(page.getByTestId('hold-panel')).toHaveCount(0)
  await expect(page.getByTestId('confirm-capture')).toHaveCount(0)
})

test('cancelling a hold sends the release action and the order then reads cancelled', async ({ page }) => {
  current = held()
  afterPatch = order('cancelled', { cancelledAt: new Date().toISOString() })
  await openOrder(page)

  await page.getByTestId('cancel-release').click()
  await expect.poll(() => patches).toEqual([{ action: 'cancel_release', expectedStatus: 'authorized' }])
  await expect(page.getByTestId('hold-panel')).toHaveCount(0)
})

test('cancelling a paid order warns of the refund and sends nothing until acknowledged', async ({ page }) => {
  current = order('paid', { paidAt: new Date().toISOString() })
  afterPatch = order('cancelled', { paidAt: new Date().toISOString(), cancelledAt: new Date().toISOString() })
  await openOrder(page)
  await expect(page.getByTestId('hold-panel')).toHaveCount(0)

  await page.getByTestId('next-cancelled').click()
  await expect(page.getByTestId('refund-prompt')).toBeVisible()
  await expect(page.getByTestId('refund-prompt')).toHaveAttribute('role', 'alert')
  await page.waitForTimeout(300)
  expect(patches, 'cancelled a paid order before the refund was acknowledged').toEqual([])

  await page.getByTestId('refund-confirm').click()
  await expect.poll(() => patches).toEqual([{ status: 'cancelled', expectedStatus: 'paid', acknowledgeRefund: true }])
  await expect(page.getByTestId('refund-prompt')).toHaveCount(0)
})

test('a refused refund-acknowledged cancel leaves the prompt open beside the error', async ({ page }) => {
  current = order('paid', { paidAt: new Date().toISOString() })
  await openOrder(page)
  await page.route('**/api/admin/orders/**', (route) =>
    route.request().method() === 'PATCH'
      ? route.fulfill({ status: 409, json: { code: 'INVALID_STATE_TRANSITION', messageKey: 'errors.generic' } })
      : route.fallback()
  )

  await page.getByTestId('next-cancelled').click()
  await page.getByTestId('refund-confirm').click()
  await expect(page.getByRole('alert').filter({ hasNot: page.getByTestId('refund-confirm') })).toBeVisible()
  await expect(page.getByTestId('refund-prompt')).toBeVisible()
  await expect(page.getByTestId('refund-confirm')).toBeEnabled()
})
