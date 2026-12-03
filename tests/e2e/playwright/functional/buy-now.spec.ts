/**
 * "Buy now": one product from its page straight to checkout, the basket left
 * exactly as it was — before the order, after it, and after a payment redirect.
 *
 * The basket in these tests is put there by a click on a product page, never by
 * `seedCart`: that helper writes the basket again on every navigation, and a
 * basket that is rewritten on each page load cannot show that a confirmation
 * left it alone.
 *
 * Two tests place real cash orders for the direct-purchase product
 * (fixture-spare-part: two units, then one, of the four seeded) — the only
 * spec that orders it, so its stock is moved here and nowhere else — and read
 * them back from PostgreSQL: a page can say "confirmed" while something else
 * was written. Like the admin specs, they need DATABASE_URL, the loopback
 * database the server was started with.
 * The payment providers are the rig's one gap: a PayPal capture and a Stripe
 * return are answered by stand-ins with the shapes the real routes give, as
 * checkout-retry.spec.ts does.
 */
import type { Page } from '@playwright/test'
import pg from 'pg'
import { isLoopbackUrl } from '../../../../shared/loopback-url.mjs'
import { LOCALES } from '../../../../shared/locales'
import { SHORT_LINKS } from '../../../../shared/shortLinks'
import { test, expect, waitForHydration } from '../helpers/test'
import {
  directPurchaseProduct,
  displayDecimal,
  displayPrice,
  displayProduct,
  endedPromo,
  fixturePromo,
  freeShippingPromo,
} from '../helpers/catalogue'
import { message } from '../helpers/messages'

const BASKET = 'vitesse.cart.v1'
const CHECKOUT_MIRROR = 'vitesse.checkout.v1'

/** What the basket holds, read from where the shop keeps it. */
async function basketLines(page: Page): Promise<Array<{ productId: string; quantity: number }>> {
  return page.evaluate((key) => JSON.parse(window.localStorage.getItem(key) ?? '{"lines":[]}').lines, BASKET)
}

/** Put a product in the basket the way a customer does: a click on its page. */
async function addToBasketFromPage(page: Page, slug: string): Promise<void> {
  await page.goto(`/produits/${slug}`)
  await page.getByRole('button', { name: message('product.add_to_cart') }).click()
  await expect(page.getByRole('button', { name: message('product.added') })).toBeVisible()
}

interface OrderInDatabase {
  paymentMethod: string
  promoCode: string | null
  totalCents: number
  items: Array<{ productId: string; quantity: number; lineTotalCents: number }>
  reserved: Array<{ productId: string; quantity: number }>
}

/** An order as PostgreSQL holds it: its lines and the stock it holds. */
async function orderInDatabase(orderNumber: string): Promise<OrderInDatabase> {
  const database = process.env.DATABASE_URL
  if (!database || !isLoopbackUrl(database)) {
    throw new Error(
      'The buy-now order is read back from DATABASE_URL: the loopback database the candidate ' +
        'server was started with. See docs/testing/BROWSER_GATES.md.'
    )
  }
  const client = new pg.Client({ connectionString: database })
  await client.connect()
  try {
    const order = await client.query(
      'SELECT id, payment_method, promo_code, total_cents FROM orders WHERE order_number = $1',
      [orderNumber]
    )
    expect(order.rows, `order ${orderNumber} in the database`).toHaveLength(1)
    const { id, payment_method: paymentMethod, promo_code: promoCode, total_cents: totalCents } = order.rows[0]
    const items = await client.query(
      'SELECT product_id, quantity, line_total_cents FROM order_items WHERE order_id = $1 ORDER BY product_id',
      [id]
    )
    const reserved = await client.query(
      'SELECT product_id, quantity FROM stock_reservations WHERE order_id = $1 ORDER BY product_id',
      [id]
    )
    return {
      paymentMethod,
      promoCode,
      totalCents: Number(totalCents),
      items: items.rows.map((row) => ({
        productId: row.product_id,
        quantity: row.quantity,
        lineTotalCents: Number(row.line_total_cents),
      })),
      reserved: reserved.rows.map((row) => ({ productId: row.product_id, quantity: row.quantity })),
    }
  } finally {
    await client.end()
  }
}

const basketBadge = (page: Page) => page.locator('header a[href$="/panier"] span.absolute')

async function confirmWhenArmed(page: Page): Promise<void> {
  const confirm = page.getByRole('button', { name: message('checkout.confirm') })
  await expect(confirm, 'Turnstile test key should arm the confirm button').toBeEnabled({ timeout: 90_000 })
  await confirm.click()
}

test('buy now orders that product alone, and the basket is exactly as it was', async ({ page }) => {
  test.setTimeout(240_000)
  const product = directPurchaseProduct

  await test.step('a bike is already in the basket', async () => {
    await addToBasketFromPage(page, displayProduct.slug)
    await expect(basketBadge(page)).toHaveText('1')
    expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])
  })

  let firstPricing: { cart: { lines: unknown[] } } | null = null
  await test.step('another product, two of them, bought now', async () => {
    await page.goto(`/produits/${product.slug}`)
    await page.locator('input[type="number"]').fill('2')
    const priced = page.waitForRequest('**/api/cart/price')
    await page.getByRole('button', { name: message('product.buy_now') }).click()
    await expect(page).toHaveURL(new RegExp(`/commande\\?buy=${product._id}&qty=2$`))
    firstPricing = (await priced).postDataJSON()
  })

  await test.step('the checkout shows that product and nothing from the basket', async () => {
    // Priced at once, before any address: what is being bought comes first.
    expect(firstPricing!.cart.lines).toEqual([{ productId: product._id, quantity: 2 }])
    const card = page.getByRole('region', { name: message('checkout.direct_title') })
    await expect(card.getByText(product.name.fr)).toBeVisible()
    await expect(card.getByText(message('checkout.direct_quantity', { count: 2 }))).toBeVisible()
    await expect(card.getByText(displayPrice(product.price * 2))).toBeVisible()
    await expect(card.getByText(message('checkout.direct_note'))).toBeVisible()
    await expect(card.getByRole('link', { name: message('checkout.direct_back') })).toHaveAttribute(
      'href',
      `/produits/${product.slug}`
    )
    await expect(page.getByText(displayProduct.name.fr)).toHaveCount(0)
    // The basket is untouched by arriving here.
    expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])
  })

  let placed: { orderNumber: string; total: string; mode: string } | null = null
  await test.step('a Belgian guest pays cash on delivery', async () => {
    await page.locator('select').first().selectOption('BE')
    // The delivery options are asked for the line being bought, not the basket.
    const lookup = page.waitForRequest(
      (request) => request.url().includes('/api/catalog/shipping') && request.url().includes('postalCode=1000')
    )
    await page.locator('input[autocomplete="postal-code"]').fill('1000')
    expect(new URL((await lookup).url()).searchParams.get('products')).toBe(product._id)
    await page.locator('input[autocomplete="address-level2"]').fill('Bruxelles')
    await page.locator('input[autocomplete="given-name"]').fill('Direct')
    await page.locator('input[autocomplete="family-name"]').fill('Buyer')
    await page.locator('input[type="email"]').fill('direct-buyer@vitesse-eco.test')
    await page.locator('input[autocomplete="tel"]').fill('+32470123456')
    await page.locator('input[type="radio"][value="free-benelux"]').check()
    await page.locator('input[type="radio"][value="cod"]').check()
    await page.locator('input[autocomplete="address-line1"]').fill('Grote Markt 1')

    const totals = page.getByRole('complementary')
    await expect(totals.getByText(displayPrice(product.price * 2)).last()).toBeVisible()

    const started = page.waitForRequest('**/api/checkout/start')
    const answered = page.waitForResponse('**/api/checkout/start')
    await confirmWhenArmed(page)
    const sent = (await started).postDataJSON() as { cart: { lines: unknown[]; promoCode?: string }; directPurchase?: boolean }
    expect(sent.cart).toEqual({ lines: [{ productId: product._id, quantity: 2 }] })
    expect(sent.directPurchase).toBe(true)
    const response = await answered
    expect(response.status()).toBe(200)
    placed = await response.json()
    expect(placed!.mode).toBe('cash')
    expect(Number(placed!.total)).toBeCloseTo(product.price * 2, 2)
  })

  await test.step('the confirmation names the order and keeps the basket', async () => {
    await expect(page).toHaveURL(
      new RegExp(`/commande/confirmation\\?order=${placed!.orderNumber}&buy=${product._id}&qty=2$`),
      { timeout: 30_000 }
    )
    await expect(page.getByRole('heading', { name: message('confirmation.title') })).toBeVisible()
    await expect(page.getByText(placed!.orderNumber)).toBeVisible()
    // The checkout's typed form is cleared in the same breath as the basket
    // would be: once it is gone, the page has made its decision.
    await expect
      .poll(() => page.evaluate((key) => window.sessionStorage.getItem(key), CHECKOUT_MIRROR))
      .toBeNull()
    expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])
    await expect(basketBadge(page)).toHaveText('1')
  })

  await test.step('PostgreSQL holds that product alone, and nothing from the basket', async () => {
    const order = await orderInDatabase(placed!.orderNumber)
    const lineTotalCents = Math.round(product.price * 100) * 2
    expect(order.paymentMethod).toBe('cod')
    expect(order.items).toEqual([{ productId: product._id, quantity: 2, lineTotalCents }])
    expect(order.reserved).toEqual([{ productId: product._id, quantity: 2 }])
    // Free Benelux delivery: the total is the line, and it is what the page was told.
    expect(order.totalCents).toBe(lineTotalCents)
    expect(order.totalCents).toBe(Math.round(Number(placed!.total) * 100))
  })

  await test.step('and the basket page still sells what was in it', async () => {
    await page.goto('/panier')
    await expect(page.locator('li').filter({ hasText: displayProduct.name.fr }).first()).toBeVisible()
    await expect(page.getByText(product.name.fr)).toHaveCount(0)
  })
})

test('a campaign link brings its free-shipping code, and the delivery line shows what it waived', async ({ page }) => {
  const product = directPurchaseProduct
  await page.goto(`/commande?buy=${product._id}&qty=1&promo=${freeShippingPromo.code.toLowerCase()}`)

  const card = page.getByRole('region', { name: message('checkout.direct_title') })
  await expect(card.getByText(product.name.fr)).toBeVisible()
  await expect(page.getByRole('status').filter({ hasText: message('cart.promo_applied', { code: freeShippingPromo.code }) })).toBeVisible()
  await expect(page.locator('#direct-promo')).toHaveValue(freeShippingPromo.code)

  // Paris: no van, no collection discount — the paid national rate.
  await page.locator('input[autocomplete="postal-code"]').fill('75001')
  const option = page.locator('label').filter({ has: page.locator('input[value="standard-fr"]') })
  await expect(option).toContainText(displayPrice(19.9))

  const priced = page.waitForResponse(
    (response) => response.url().includes('/api/cart/price') && response.request().postData()?.includes('standard-fr') === true
  )
  await option.locator('input').check()
  const body = (await (await priced).json()) as { shipping: string; shippingWaived: string; total: string; subtotal: string }
  // Waived by the server, not by the page.
  expect(body.shipping).toBe('0.00')
  expect(body.shippingWaived).toBe('19.90')
  expect(body.total).toBe(body.subtotal)

  const summary = page.getByRole('complementary')
  const shippingRow = summary.locator('div').filter({ hasText: message('checkout.shipping') }).last()
  await expect(shippingRow.locator('s')).toHaveText(displayPrice(19.9))
  await expect(shippingRow).toContainText(message('checkout.free'))
  await expect(summary.getByText(displayDecimal(body.total)).last()).toBeVisible()
})

test('a refused code is said and kept in the field, and a good one replaces it — through a reload', async ({ page }) => {
  const product = directPurchaseProduct
  await page.goto(`/commande?buy=${product._id}&qty=1&promo=NOPE`)

  const promo = page.locator('#direct-promo')
  await expect(page.getByText(message('checkout.direct_promo_refused'))).toBeVisible()
  await expect(promo).toHaveValue('NOPE')
  await expect(promo).toHaveAttribute('aria-invalid', 'true')

  await promo.fill(fixturePromo.code)
  const priced = page.waitForResponse(
    (response) => response.url().includes('/api/cart/price') && response.request().postData()?.includes(fixturePromo.code) === true
  )
  await page.getByRole('button', { name: message('cart.apply') }).click()
  const body = (await (await priced).json()) as { discount: string; promo: { code: string; applied: boolean } }
  expect(body.promo).toEqual({ code: fixturePromo.code, applied: true })
  await expect(page.getByText(message('cart.promo_applied', { code: fixturePromo.code }))).toBeVisible()
  await expect(page.getByText(`−${displayDecimal(body.discount)}`)).toBeVisible()
  await expect(page).toHaveURL(new RegExp(`promo=${fixturePromo.code}`))

  // The URL is the purchase: a reload keeps the product, the mode and the code.
  await page.reload()
  await waitForHydration(page)
  await expect(page.getByRole('region', { name: message('checkout.direct_title') }).getByText(product.name.fr)).toBeVisible()
  await expect(page.getByText(message('cart.promo_applied', { code: fixturePromo.code }))).toBeVisible()
})

test('a campaign link opened after its code ended still sells, at the price shown, whatever the platform added', async ({
  page,
}) => {
  test.setTimeout(240_000)
  const product = directPurchaseProduct
  // What a tap from WhatsApp or Facebook adds on the way: not ours, and read by nobody.
  await page.goto(
    `/commande?buy=${product._id}&qty=1&promo=${endedPromo.code}&utm_source=whatsapp&utm_medium=status&fbclid=IwAR0fixture`
  )

  const card = page.getByRole('region', { name: message('checkout.direct_title') })
  await expect(card.getByText(product.name.fr)).toBeVisible()
  const promo = page.locator('#direct-promo')
  await expect(promo).toHaveValue(endedPromo.code)
  await expect(promo).toHaveAttribute('aria-invalid', 'true')
  await expect(page.getByText(message('checkout.direct_promo_refused'))).toBeVisible()

  await test.step('the delivery the code would have waived is charged, and the total says so', async () => {
    await page.locator('input[autocomplete="postal-code"]').fill('75001')
    const option = page.locator('label').filter({ has: page.locator('input[value="standard-fr"]') })
    const priced = page.waitForResponse(
      (response) => response.url().includes('/api/cart/price') && response.request().postData()?.includes('standard-fr') === true
    )
    await option.locator('input').check()
    const response = await priced
    // The ended code is no longer sent at all.
    expect((response.request().postDataJSON() as { cart: { promoCode?: string } }).cart.promoCode).toBeUndefined()
    const body = (await response.json()) as { shipping: string; total: string; promo: unknown }
    expect(body.shipping).toBe('19.90')
    expect(body.promo).toBeNull()
    const summary = page.getByRole('complementary')
    const shippingRow = summary.locator('div').filter({ hasText: message('checkout.shipping') }).last()
    await expect(shippingRow.locator('s')).toHaveCount(0)
    await expect(shippingRow).toContainText(displayPrice(19.9))
    await expect(summary.getByText(displayDecimal(body.total)).last()).toBeVisible()
  })

  let placed: { orderNumber: string; total: string } | null = null
  await test.step('and the order goes through at the price on screen, without the code', async () => {
    await page.locator('select').first().selectOption('BE')
    await page.locator('input[autocomplete="postal-code"]').fill('1000')
    await page.locator('input[autocomplete="address-level2"]').fill('Bruxelles')
    await page.locator('input[autocomplete="given-name"]').fill('Ended')
    await page.locator('input[autocomplete="family-name"]').fill('Campaign')
    await page.locator('input[type="email"]').fill('ended-code@vitesse-eco.test')
    await page.locator('input[autocomplete="tel"]').fill('+32470123457')
    await page.locator('input[type="radio"][value="free-benelux"]').check()
    await page.locator('input[type="radio"][value="cod"]').check()
    await page.locator('input[autocomplete="address-line1"]').fill('Grote Markt 2')
    await expect(page.getByRole('complementary').getByText(displayPrice(product.price)).last()).toBeVisible()

    const started = page.waitForRequest('**/api/checkout/start')
    const answered = page.waitForResponse('**/api/checkout/start')
    await confirmWhenArmed(page)
    expect((await started).postDataJSON().cart).toEqual({ lines: [{ productId: product._id, quantity: 1 }] })
    const response = await answered
    expect(response.status()).toBe(200)
    placed = await response.json()
    await expect(page).toHaveURL(
      new RegExp(`/commande/confirmation\\?order=${placed!.orderNumber}&buy=${product._id}&qty=1$`),
      { timeout: 30_000 }
    )
  })

  await test.step('PostgreSQL holds the product at its normal price, and no code', async () => {
    const order = await orderInDatabase(placed!.orderNumber)
    const lineTotalCents = Math.round(product.price * 100)
    expect(order.promoCode).toBeNull()
    expect(order.items).toEqual([{ productId: product._id, quantity: 1, lineTotalCents }])
    expect(order.totalCents).toBe(lineTotalCents)
    expect(order.totalCents).toBe(Math.round(Number(placed!.total) * 100))
  })
})

test('the campaign short links answer a 302 to their direct purchase, in every language, keeping what was added', async ({
  request,
}) => {
  // The one the owner posts, spelled out rather than rebuilt from the code under test.
  const magic = await request.get('/magic', { maxRedirects: 0 })
  expect(magic.status()).toBe(302)
  expect(magic.headers()['location']).toBe('/commande?buy=product-magic-inner-tube-20x4-0&qty=1&promo=MAGICFREE')

  for (const { prefix } of LOCALES) {
    for (const [word, link] of Object.entries(SHORT_LINKS)) {
      const from = `${prefix}/${word}?utm_source=whatsapp&fbclid=IwAR0fixture`
      const response = await request.get(from, { maxRedirects: 0 })
      expect(response.status(), from).toBe(302)
      const target = new URL(response.headers()['location'] ?? '', 'http://short.link')
      expect(target.pathname, from).toBe(`${prefix}/commande`)
      expect(Object.fromEntries(target.searchParams), from).toEqual({
        buy: link.productId,
        qty: String(link.quantity),
        ...(link.promo ? { promo: link.promo } : {}),
        utm_source: 'whatsapp',
        fbclid: 'IwAR0fixture',
      })
    }
  }
})

test('a broken buy-now link says so instead of checking out the basket', async ({ page }) => {
  await addToBasketFromPage(page, displayProduct.slug)
  for (const query of ['buy=drafts.fixture-spare-part&qty=1', `buy=${directPurchaseProduct._id}&qty=99`, 'buy=']) {
    await page.goto(`/commande?${query}`)
    await expect(page.getByText(message('checkout.direct_invalid')), query).toBeVisible()
    // No form at all: nothing here can place an order for the basket.
    await expect(page.locator('input[autocomplete="postal-code"]')).toHaveCount(0)
  }
  expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])
})

test('a direct purchase paid with PayPal comes back to a confirmation that keeps the basket', async ({ page }) => {
  test.setTimeout(240_000)
  const product = directPurchaseProduct
  await addToBasketFromPage(page, displayProduct.slug)

  // PayPal's SDK, replaced by buttons that approve on click (checkout-retry.spec.ts).
  await page.addInitScript(() => {
    ;(window as unknown as { paypal: unknown }).paypal = {
      Buttons: (options: { onApprove: () => Promise<void> }) => ({
        render: async (container: HTMLElement) => {
          const button = document.createElement('button')
          button.type = 'button'
          button.textContent = 'PayPal (stand-in)'
          button.addEventListener('click', () => void options.onApprove())
          container.appendChild(button)
        },
      }),
    }
  })
  let sent: { cart: unknown; directPurchase?: boolean } | null = null
  await page.route('**/api/checkout/start', async (route) => {
    sent = route.request().postDataJSON()
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        orderNumber: 'ORD-TESTDIRECT1',
        total: String(product.price.toFixed(2)),
        subtotal: String(product.price.toFixed(2)),
        discount: '0.00',
        shipping: '0.00',
        mode: 'paypal',
        paypalOrderId: 'PP-TESTDIRECT1',
      }),
    })
  })
  await page.route('**/api/checkout/paypal-capture', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state: 'paid' }) })
  )

  await page.goto(`/commande?buy=${product._id}&qty=1`)
  await page.locator('input[autocomplete="postal-code"]').fill('86000')
  await page.locator('input[autocomplete="address-level2"]').fill('Poitiers')
  await page.locator('input[autocomplete="given-name"]').fill('Direct')
  await page.locator('input[autocomplete="family-name"]').fill('Buyer')
  await page.locator('input[type="email"]').fill('direct-buyer@vitesse-eco.test')
  await page.locator('input[autocomplete="tel"]').fill('+33612345678')
  await page.locator('input[type="radio"][value="pickup"]').check()
  await confirmWhenArmed(page)

  await page.getByRole('button', { name: 'PayPal (stand-in)' }).click()
  await expect(page).toHaveURL(new RegExp(`/commande/confirmation\\?order=ORD-TESTDIRECT1&buy=${product._id}&qty=1$`))
  expect(sent!.cart).toEqual({ lines: [{ productId: product._id, quantity: 1 }] })
  expect(sent!.directPurchase).toBe(true)
  await expect(page.getByRole('heading', { name: message('confirmation.title') })).toBeVisible()
  await expect
    .poll(() => page.evaluate((key) => window.sessionStorage.getItem(key), CHECKOUT_MIRROR))
    .toBeNull()
  expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])
})

test('a Stripe return keeps the basket for a direct purchase, empties it for a basket, and retries as itself', async ({
  page,
}) => {
  const product = directPurchaseProduct
  let state: 'paid' | 'failed' = 'paid'
  await page.route('**/api/checkout/session-status**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ state }) })
  )
  const paidHeading = page.getByRole('heading', { name: message('confirmation.paid_title') })

  await addToBasketFromPage(page, displayProduct.slug)
  // The address Stripe returns a direct purchase to, as start.post.ts writes it.
  await page.goto(`/commande/confirmation?order=ORD-TESTDIRECT2&buy=${product._id}&qty=1&session=cs_test_direct2`)
  // The heading changes in the same tick the basket would have been emptied.
  await expect(paidHeading).toBeVisible()
  expect(await basketLines(page)).toEqual([{ productId: displayProduct._id, quantity: 1 }])

  // The same return for a basket checkout empties the basket, as it always has.
  await page.goto('/commande/confirmation?order=ORD-TESTBASKET2&session=cs_test_basket2')
  await expect(paidHeading).toBeVisible()
  await expect.poll(() => basketLines(page)).toEqual([])

  // A failed direct payment is retried as the same direct purchase.
  state = 'failed'
  await page.goto(`/commande/confirmation?order=ORD-TESTDIRECT3&buy=${product._id}&qty=1&session=cs_test_direct3`)
  await expect(page.getByRole('heading', { name: message('confirmation.failed_title') })).toBeVisible()
  await expect(page.getByRole('link', { name: message('confirmation.retry') })).toHaveAttribute(
    'href',
    `/commande?buy=${product._id}&qty=1`
  )
})
