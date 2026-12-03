<script setup lang="ts">
import { apiError, apiErrorMessage } from '~/utils/apiError'
import { loadStripe, type StripeEmbeddedCheckout } from '@stripe/stripe-js'
import { ONLINE_HOLD_MS } from '~~/shared/holds'

/**
 * Checkout.
 *
 * One straight line: where it goes, how it arrives, how it is paid. The
 * delivery options are asked of the server for the address entered, so the
 * customer is only ever offered something the shop can actually do — the
 * previous build quoted French rates to German addresses and failed at the
 * payment step.
 *
 * Stripe's form is embedded here rather than on a redirect page: the customer
 * stays on our URL and our design, and only the embedded mode can update
 * shipping options while an address is being typed.
 */
const cart = useCart()
const localePath = useLocalePath()
const { locale, t } = useI18n()
const { formatDecimal } = useFormatPrice()
const config = useRuntimeConfig()

const { data: me } = await useFetch<{
  id: string
  email: string
  firstName: string
  lastName: string
} | null>('/api/auth/me')

interface ShippingOption {
  code: string
  name: string
  description: string | null
  price: string
  freeAbove: string | null
  estimatedDays: string | null
  shippingClass?: 'bulky' | 'parcel'
}

const destination = reactive({ country: 'FR', postalCode: '' })
const email = ref(me.value?.email ?? '')
// Prefilled for a signed-in customer but still editable: someone buying for a
// partner or a company must be able to put that name on the invoice.
const firstName = ref(me.value?.firstName ?? '')
const lastName = ref(me.value?.lastName ?? '')
// Required for every order. /api/auth/me does not carry one, so even a signed-in
// customer states it here — the number frozen onto the order is the number given
// that day, not whatever the account holds later.
const phone = ref('')
const selectedShipping = ref<string | null>(null)
// 'paypal' is the temporary direct bridge (server/payments/paypal.ts); it is
// offered only while its public client id is configured, and this union
// shrinks back when the bridge is removed.
const selectedPayment = ref<'stripe' | 'paypal' | 'cod' | 'in_store'>('stripe')

interface Totals {
  subtotal: string
  discount: string
  shipping: string
  total: string
  promo: { code: string; applied: boolean } | null
}

const shippingOptions = ref<ShippingOption[]>([])
const pricing = ref<Totals | null>(null)
const stripeContainer = ref<HTMLElement | null>(null)
const embedded = shallowRef<StripeEmbeddedCheckout | null>(null)
/** The order the PayPal buttons are collecting for — the bridge's counterpart of `embedded`. */
const paypalFlow = shallowRef<{ orderNumber: string; paypalOrderId: string } | null>(null)
const paypalContainer = ref<HTMLElement | null>(null)
const submitting = ref(false)
const error = ref<string | null>(null)

onMounted(cart.restore)

/** Enough of an address to know what we can deliver and what it costs. */
const destinationReady = computed(
  () => destination.country.length === 2 && destination.postalCode.trim().length >= 3
)

/**
 * Why the delivery options could not be had, when they could not.
 *
 * An empty list is an answer — "no home delivery here" — and a failed lookup
 * is not one, but both drew the same sentence, with not even collection
 * offered: a customer in Poitiers was told the shop does not deliver to them
 * during an outage, or after typing "86000 Poitiers" into the postcode field.
 * `shippingAttempt` is the retry: bumping it asks again for the same address.
 * A postcode the server cannot read is offered no retry — asking again would
 * only repeat it; correcting the field asks again by itself.
 */
const shippingError = ref<{ message: string; retry: boolean } | null>(null)
const shippingPending = ref(false)
const shippingAttempt = ref(0)

/**
 * The ids of what is being bought, sorted so the same basket is the same key.
 * The server reads from them whether the basket is a parcel — postage for a
 * basket of tubes, the van as soon as a bike is in it.
 */
const basketProductIds = computed(() =>
  [...new Set(cart.lines.value.map((line) => line.productId))].sort().join(',')
)

/**
 * The delivery and payment the customer had chosen when the LINES changed under
 * an unchanged address, given back if the new list still offers that delivery.
 * A line withdrawn at checkout changes the basket, which re-asks the options:
 * the choice was dropped with them, and the remaining lines were never priced —
 * "choose a delivery method" under a method the customer had just chosen. A new
 * address still asks the customer again.
 */
const carriedChoice: { shipping: string | null; payment: 'stripe' | 'paypal' | 'cod' | 'in_store' | null } = {
  shipping: null,
  payment: null,
}

// Delivery options follow the address and the basket, and are re-asked
// whenever either changes — a method that served the old postcode, or the old
// basket, may not serve the new one.
watch(
  () => [destination.country, destination.postalCode, shippingAttempt.value, basketProductIds.value] as const,
  async (current, previous, onCleanup) => {
    // Typing a postcode asks once per keystroke past the third, and the
    // answers can come back in any order. Only the latest address may write:
    // an earlier lookup landing late, or failing late, would otherwise put its
    // options or its error over the address on screen.
    let superseded = false
    onCleanup(() => {
      superseded = true
    })
    const sameAddress = current[0] === previous[0] && current[1] === previous[1]
    if (!sameAddress) {
      carriedChoice.shipping = null
      carriedChoice.payment = null
    } else if (selectedShipping.value) {
      carriedChoice.shipping = selectedShipping.value
      carriedChoice.payment = selectedPayment.value
    }
    selectedShipping.value = null
    shippingOptions.value = []
    shippingError.value = null
    shippingPending.value = destinationReady.value
    if (!destinationReady.value) return
    const result = await $fetch<{ methods: ShippingOption[] }>('/api/catalog/shipping', {
      query: {
        country: destination.country,
        postalCode: destination.postalCode,
        locale: locale.value,
        ...(basketProductIds.value ? { products: basketProductIds.value } : {}),
      },
    }).catch((err: unknown) => {
      if (!superseded) {
        shippingError.value = {
          message: apiErrorMessage(err, t, locale.value),
          retry: apiError(err).code !== 'VALIDATION_FAILED',
        }
      }
      return null
    })
    if (superseded) return
    shippingPending.value = false
    if (!result) return
    shippingOptions.value = result.methods
    if (pendingRestore.shipping && result.methods.some((option) => option.code === pendingRestore.shipping)) {
      // The choice the customer had already made, back without a click.
      selectedShipping.value = pendingRestore.shipping
      pendingRestore.shipping = null
      if (pendingRestore.payment) {
        selectedPayment.value = pendingRestore.payment
        pendingRestore.payment = null
      }
    } else if (carriedChoice.shipping && result.methods.some((option) => option.code === carriedChoice.shipping)) {
      // Same address, other lines, and still offered: kept. Payment follows;
      // one no longer offered falls back by the watcher below.
      selectedShipping.value = carriedChoice.shipping
      if (carriedChoice.payment) selectedPayment.value = carriedChoice.payment
    } else if (result.methods.length === 1) {
      // Exactly one option is not a choice; selecting it saves a pointless click.
      selectedShipping.value = result.methods[0]!.code
    }
    // Asked and answered: what was carried has been given back or no longer
    // applies, and must not come back with some later answer.
    carriedChoice.shipping = null
    carriedChoice.payment = null
  }
)

// Cash on delivery only where our own van goes; paying at the counter only when
// the customer is collecting. The server checks this again — the list a browser
// was shown is not an authority.
const paymentOptions = computed(() => {
  // A bare label makes the customer open the payment form just to learn what
  // is behind it; one honest line under each option decides for them here.
  const options: Array<{ code: 'stripe' | 'paypal' | 'cod' | 'in_store'; label: string; desc: string }> = [
    { code: 'stripe', label: t('checkout.pay_online'), desc: t('checkout.pay_online_desc') },
  ]
  // The temporary bridge offers itself exactly when its keys exist — the same
  // rule the server enforces, so this list never promises what /api refuses.
  // "PayPal" is the product's proper name in every locale, not a translation.
  if (config.public.paypalClientId) {
    options.push({ code: 'paypal', label: 'PayPal', desc: t('checkout.pay_paypal_desc') })
  }
  // A parcel goes by post, and the postman collects no cash for the shop.
  const chosen = shippingOptions.value.find((option) => option.code === selectedShipping.value)
  if (['BE', 'NL'].includes(destination.country) && selectedShipping.value !== 'pickup' && chosen?.shippingClass !== 'parcel') {
    options.push({ code: 'cod', label: t('checkout.pay_cash'), desc: t('checkout.pay_cash_desc') })
  }
  if (selectedShipping.value === 'pickup') {
    options.push({ code: 'in_store', label: t('checkout.pay_in_store'), desc: t('checkout.pay_in_store_desc') })
  }
  return options
})

watch(paymentOptions, (options) => {
  if (!options.some((option) => option.code === selectedPayment.value)) {
    selectedPayment.value = 'stripe'
  }
})

watch([selectedShipping, () => cart.lines.value, () => cart.promoCode.value], refreshTotals, { deep: true })

const totalsError = ref<string | null>(null)
/** Which request is the latest; an earlier one answering late must not land over it. */
let totalsAsked = 0

async function refreshTotals(): Promise<void> {
  const asked = ++totalsAsked
  totalsError.value = null
  if (cart.isEmpty.value || !selectedShipping.value) {
    pricing.value = null
    return
  }
  try {
    // Typed explicitly: leaving Nuxt to infer the response from its route table
    // sends the checker into a recursion it cannot finish.
    const totals = await $fetch<Totals>('/api/cart/price', {
      method: 'POST',
      body: {
        cart: { lines: cart.lines.value, ...(cart.promoCode.value ? { promoCode: cart.promoCode.value } : {}) },
        locale: locale.value,
        shipping: {
          methodCode: selectedShipping.value,
          country: destination.country,
          postalCode: destination.postalCode,
        },
      },
    })
    if (asked !== totalsAsked) return
    // A code that prices without applying would refuse the order: dropped and
    // said here, and the watcher prices again without it.
    if (cart.settlePromo(totals)) promoRefused.value = true
    pricing.value = totals
  } catch (err: unknown) {
    if (asked !== totalsAsked) return
    // Totals that could not be had are not totals. The rejection went nowhere
    // and the previous ones stayed on screen — collection's free delivery
    // after the customer had chosen a paid one.
    pricing.value = null
    if (!correctBasket(err)) totalsError.value = apiErrorMessage(err, t, locale.value)
  }
}

/** Lines the server said could no longer be bought, by name, once they are gone. */
const withdrawn = ref<string[]>([])
/** A stored promo code the server refused to even read, dropped. */
const promoRefused = ref(false)

/**
 * Correct the basket from a refusal, as the basket page does (useCart's
 * `correct`), and keep on screen what went. The watcher above prices what
 * remains — the basket lines and the promo code are both among what it watches.
 */
function correctBasket(err: unknown): boolean {
  const { withdrawn: gone, promoDropped } = cart.correct(apiError(err))
  withdrawn.value.push(...gone.map((product) => product.name ?? t('cart.an_item')))
  if (promoDropped) promoRefused.value = true
  return gone.length > 0 || promoDropped
}

/**
 * The token is single-use at Cloudflare, so a rejected attempt needs a fresh
 * one. Cleared and the widget reset on every failure — otherwise the customer's
 * second attempt fails on a stale token and they conclude the shop is broken.
 */
/**
 * The delivery address.
 *
 * The country and postcode alone decide which shipping methods are OFFERED, but
 * they are not an address — and the server rejects any order that is not a
 * store collection without one. Collecting only those two made every delivery
 * order fail validation with a generic error, which is to say the shop could
 * not sell anything to Belgium, the Netherlands or Poitiers.
 *
 * `country` and `postalCode` are the same fields the shipping quote uses, not a
 * second copy: a customer must not be able to claim a Belgian destination — free
 * delivery, cash on collection — for a Spanish address.
 */
const address = reactive({
  line1: '',
  line2: '',
})

const city = ref('')

/**
 * A failed payment must not cost the customer their typing. Everything entered
 * is mirrored to sessionStorage as it changes and restored on return, so a
 * retry is one click, not a second data entry. The confirmation page clears
 * this once an order is truly on its way; a failed one keeps it.
 */
const CHECKOUT_STORE = 'vitesse.checkout.v1'
const pendingRestore: { shipping: string | null; payment: 'stripe' | 'paypal' | 'cod' | 'in_store' | null } = {
  shipping: null,
  payment: null,
}

onMounted(() => {
  try {
    const saved = JSON.parse(sessionStorage.getItem(CHECKOUT_STORE) ?? 'null')
    if (!saved) return
    destination.country = saved.country ?? destination.country
    destination.postalCode = saved.postalCode ?? ''
    city.value = saved.city ?? ''
    if (saved.email) email.value = saved.email
    if (saved.phone) phone.value = saved.phone
    if (saved.firstName) firstName.value = saved.firstName
    if (saved.lastName) lastName.value = saved.lastName
    // Restored so a customer returning from a failed payment retries INTO the
    // order they already have, instead of creating a second one — as long as
    // that order can still be paid (refreshPurchaseKey judges, on the press).
    if (typeof saved.purchaseKey === 'string') purchaseKey.value = saved.purchaseKey
    if (typeof saved.keyBelongsTo === 'string') keyBelongsTo.value = saved.keyBelongsTo
    if (typeof saved.keyMintedAt === 'number') keyMintedAt.value = saved.keyMintedAt
    Object.assign(address, saved.address ?? {})
    // Shipping and payment can only be re-applied once the options for the
    // restored address have been fetched — the destination watcher does it.
    pendingRestore.shipping = saved.shipping ?? null
    pendingRestore.payment = saved.payment ?? null
  } catch {
    // A torn value must not break checkout.
  }
})

function saveCheckout(): void {
  try {
    sessionStorage.setItem(
      CHECKOUT_STORE,
      JSON.stringify({
        country: destination.country,
        postalCode: destination.postalCode,
        city: city.value,
        email: email.value,
        phone: phone.value,
        firstName: firstName.value,
        lastName: lastName.value,
        purchaseKey: purchaseKey.value,
        keyBelongsTo: keyBelongsTo.value,
        keyMintedAt: keyMintedAt.value,
        address: { ...address },
        shipping: selectedShipping.value,
        payment: selectedPayment.value,
      })
    )
  } catch {
    // A full storage is the browser's business, not the checkout's.
  }
}

watch(
  () => [
    destination.country,
    destination.postalCode,
    city.value,
    email.value,
    phone.value,
    firstName.value,
    lastName.value,
    { ...address },
    selectedShipping.value,
    selectedPayment.value,
  ],
  saveCheckout
)

/** The street part only — the name is asked of every order, above. */
const addressComplete = computed(
  () => address.line1.trim().length > 0 && city.value.trim().length > 0
)

/** Collection needs no address; anything we drive to does. */
const needsAddress = computed(
  () => selectedPayment.value !== 'in_store' && selectedShipping.value !== 'pickup'
)

/**
 * One key per purchase attempt, not one per click.
 *
 * A new UUID was minted inline on every submit, so a lost response, a retry, or
 * a Stripe failure in the browser wrote a SECOND order and a second stock hold
 * for the same basket — the shelf lost units to a customer who bought nothing.
 * The key now survives a failed attempt and a return to this page.
 *
 * It must still change when the purchase itself changes: a replayed key returns
 * the earlier order exactly as it was placed. So it is tied to a fingerprint of
 * the whole request, and checked at the only moment it matters — just before
 * sending. And it is only worth keeping while that order can still be paid: an
 * online hold lasts ONLINE_HOLD_MS, and a key older than that names an attempt
 * whose units may be someone else's by now.
 */
const purchaseKey = ref('')
const keyBelongsTo = ref('')
/** When the key was minted (ms since the epoch); 0 for one whose age is unknown. */
const keyMintedAt = ref(0)

// Mirrored the moment it changes, not only when a field does. A key dropped
// with a closed order lived on in the mirror and came back with the next visit,
// replaying that closed order once more; a freshly minted one was never saved,
// so a return after a failed payment started a second order instead of
// retrying the first.
watch([purchaseKey, keyBelongsTo, keyMintedAt], saveCheckout)

/**
 * The purchase exactly as it is sent — everything the order freezes: what is
 * bought and for how much, how it arrives and is paid, and who it is for. Only
 * the key and the captcha token are added when it leaves.
 */
const purchaseRequest = computed(() => ({
  cart: { lines: cart.lines.value, ...(cart.promoCode.value ? { promoCode: cart.promoCode.value } : {}) },
  shipping: {
    methodCode: selectedShipping.value,
    destination: { country: destination.country, postalCode: destination.postalCode },
  },
  paymentMethod: selectedPayment.value,
  locale: locale.value,
  email: email.value,
  firstName: firstName.value.trim(),
  lastName: lastName.value.trim(),
  phone: phone.value.trim(),
  // Sent only when it is required and complete. The country and postcode
  // come from the same fields that produced the shipping quote, so the
  // address delivered to and the address priced for are one address.
  ...(needsAddress.value
    ? {
        shippingAddress: {
          // The same three the order carries, so the label and the
          // invoice cannot disagree about who this is.
          firstName: firstName.value.trim(),
          lastName: lastName.value.trim(),
          phone: phone.value.trim(),
          line1: address.line1.trim(),
          ...(address.line2.trim() ? { line2: address.line2.trim() } : {}),
          postalCode: destination.postalCode.trim(),
          city: city.value.trim(),
          country: destination.country,
        },
      }
    : {}),
}))

// The request itself, not a chosen few of its fields. A fingerprint of the
// basket, delivery and payment alone kept the key when a street, a name, a
// phone or an email was corrected after a reload: the replay returned the
// order as first placed, and the customer paid for a bike sent to the old
// address, its receipt to the mistyped email. A field the request gains later
// is covered the day it is added.
const purchaseFingerprint = computed(() => JSON.stringify(purchaseRequest.value))

function refreshPurchaseKey(): void {
  const live = Date.now() - keyMintedAt.value < ONLINE_HOLD_MS
  if (purchaseKey.value && live && purchaseFingerprint.value === keyBelongsTo.value) return
  purchaseKey.value = crypto.randomUUID()
  keyBelongsTo.value = purchaseFingerprint.value
  keyMintedAt.value = Date.now()
}

const captchaToken = ref('')
const captcha = ref<{ reset: () => void } | null>(null)

const canSubmit = computed(
  () =>
    !cart.isEmpty.value &&
    !!selectedShipping.value &&
    !!email.value &&
    phone.value.trim().length > 0 &&
    firstName.value.trim().length > 0 &&
    lastName.value.trim().length > 0 &&
    !!captchaToken.value &&
    (!needsAddress.value || addressComplete.value) &&
    !submitting.value
)

async function submit(): Promise<void> {
  if (!canSubmit.value) return
  // Mints a key on the first attempt and keeps it across retries, unless what
  // is being bought has changed since — checked here, the last moment before
  // the basket leaves the browser.
  refreshPurchaseKey()
  submitting.value = true
  error.value = null

  try {
    const result = await $fetch<{
      orderNumber: string
      mode: 'stripe' | 'cash' | 'paypal'
      clientSecret?: string
      paypalOrderId?: string
    }>('/api/checkout/start', {
      method: 'POST',
      // The very object the key was fingerprinted from, so the two cannot
      // describe different purchases.
      body: { ...purchaseRequest.value, idempotencyKey: purchaseKey.value, captchaToken: captchaToken.value },
    })

    if (result.mode === 'cash') {
      cart.clear()
      await navigateTo(localePath(`/commande/confirmation?order=${result.orderNumber}`))
      return
    }

    if (result.mode === 'paypal') {
      if (!result.paypalOrderId) throw new Error('PayPal returned no order id')
      paypalFlow.value = { orderNumber: result.orderNumber, paypalOrderId: result.paypalOrderId }
      // Mounted after the branch renders its container, same as Stripe below.
      await nextTick()
      await mountPayPalButtons()
      return
    }

    const stripe = await loadStripe(config.public.stripePublishableKey as string)
    if (!stripe || !result.clientSecret) throw new Error('Stripe failed to initialise')

    const instance = await stripe.createEmbeddedCheckoutPage({ clientSecret: result.clientSecret })
    embedded.value = instance
    // Mounted after the branch renders its container, not before it exists.
    await nextTick()
    if (stripeContainer.value) instance.mount(stripeContainer.value)
  } catch (err: unknown) {
    failed(err)
  } finally {
    submitting.value = false
  }
}

/**
 * Say what went wrong, and leave the next press able to succeed. The confirm
 * button and a refused PayPal capture both end here, so the two cannot drift
 * apart — the capture once kept a key the button had learned to drop.
 */
function failed(err: unknown): void {
  const data = apiError(err)
  // A line that left the catalogue since the totals were read goes by name,
  // and a stored promo code the server cannot read is dropped, and said so.
  if (!correctBasket(err)) error.value = apiErrorMessage(err, t, locale.value)
  // The earlier attempt this key belongs to was closed (abandoned, then swept,
  // or cancelled by the shop). Keeping the key would replay that closed order
  // on every press; the next press starts a fresh purchase instead — and the
  // mirror forgets it too, or the next visit would bring it back.
  if (data.messageKey === 'errors.order_closed') {
    purchaseKey.value = ''
    keyBelongsTo.value = ''
    keyMintedAt.value = 0
  }
  // Spent, whether or not it was the reason. Asking Cloudflare to accept it
  // twice fails, and the customer would never learn why.
  captchaToken.value = ''
  captcha.value?.reset()
}

/**
 * Temporary PayPal bridge (server/payments/paypal.ts) — everything from here
 * to `abandonPayPal` leaves with it.
 *
 * The SDK is injected once from the PayPal CDN; under `strict-dynamic` a
 * script created by our own nonce'd code is trusted without a host entry. The
 * buttons collect payment for an order that ALREADY exists server-side with
 * its stock held, so `createOrder` hands PayPal an id rather than creating
 * anything, and approval is settled by our capture endpoint — the browser
 * never states an amount.
 */
let paypalSdkLoading: Promise<unknown> | null = null

function loadPayPalSdk(): Promise<unknown> {
  const existing = (window as { paypal?: { Buttons?: unknown } }).paypal
  if (existing?.Buttons) return Promise.resolve(existing)
  if (paypalSdkLoading) return paypalSdkLoading
  paypalSdkLoading = new Promise((resolve, reject) => {
    const script = document.createElement('script')
    const clientId = encodeURIComponent(config.public.paypalClientId as string)
    script.src = `https://www.paypal.com/sdk/js?client-id=${clientId}&currency=EUR&intent=capture&components=buttons`
    script.async = true
    script.onload = () => resolve((window as { paypal?: unknown }).paypal)
    script.onerror = () => {
      paypalSdkLoading = null
      reject(new Error('PayPal SDK failed to load'))
    }
    document.head.appendChild(script)
  })
  return paypalSdkLoading
}

async function mountPayPalButtons(): Promise<void> {
  try {
    const paypal = (await loadPayPalSdk()) as {
      Buttons: (options: Record<string, unknown>) => { render: (el: HTMLElement) => Promise<void> }
    }
    if (!paypalContainer.value || !paypalFlow.value) return
    paypalContainer.value.innerHTML = ''
    await paypal
      .Buttons({
        // The order and its amount already exist server-side; the SDK only
        // needs to know which one is being approved.
        createOrder: () => paypalFlow.value!.paypalOrderId,
        onApprove: async () => {
          try {
            await $fetch('/api/checkout/paypal-capture', {
              method: 'POST',
              body: { orderNumber: paypalFlow.value!.orderNumber },
            })
            cart.clear()
            await navigateTo(localePath(`/commande/confirmation?order=${paypalFlow.value!.orderNumber}`))
          } catch (err: unknown) {
            abandonPayPal(err)
          }
        },
        onCancel: () => abandonPayPal(null),
        onError: (err: unknown) => abandonPayPal(err),
      })
      .render(paypalContainer.value)
  } catch (err: unknown) {
    abandonPayPal(err)
  }
}

/**
 * Back to the form — after a cancel, an SDK failure, or a refused capture.
 * The order and its purchase key survive, so a retry resolves to the same
 * order — unless the order has closed, when the key goes with it (`failed`).
 * The captcha token was spent starting it, so it is reset like any other
 * failed attempt.
 */
function abandonPayPal(err: unknown): void {
  paypalFlow.value = null
  if (err) {
    failed(err)
    return
  }
  captchaToken.value = ''
  captcha.value?.reset()
}

// The embedded form holds an iframe; leaving the page without destroying it
// leaks a live payment session into the next route.
onBeforeUnmount(() => embedded.value?.destroy())

useSeoMeta({ title: () => t('checkout.title'), robots: 'noindex' })
</script>

<template>
  <div class="container-page py-10">
    <h1 class="font-display text-3xl font-extrabold text-content-strong">{{ $t('checkout.title') }}</h1>

    <!--
      The same reservation as the basket page, and outside ClientOnly for the
      same reason: the count is in a cookie so the checkout form does not appear
      out of nowhere and push the page down while the customer is reading it.

      The condition is the restored basket rather than hydration — it is true
      when the server renders and stops being true the moment the lines come
      back out of localStorage, which is the moment there is a form to show.
    -->
    <div
      v-if="!cart.lines.value.length && cart.reservedLines.value"
      class="mt-8 grid gap-8 lg:grid-cols-3"
      aria-hidden="true"
    >
      <div class="space-y-8 lg:col-span-2">
        <!-- 588px and 60px, measured: the address block and the strip under it. -->
        <div class="skeleton h-[588px]" />
        <div class="skeleton h-[60px]" />
      </div>
      <div class="skeleton h-56" />
    </div>

    <ClientOnly v-else>
      <div v-if="cart.isEmpty.value" class="mt-8">
        <p v-if="withdrawn.length" role="status" class="mb-4 text-sm text-content">
          {{ $t('cart.withdrawn', { names: withdrawn.join(', ') }) }}
        </p>
        <p class="text-content-muted">{{ $t('cart.empty') }}</p>
        <NuxtLink :to="localePath('/produits')" class="btn-primary mt-6">{{ $t('cart.browse') }}</NuxtLink>
      </div>

      <!-- Once Stripe is mounted the form owns the page: showing our own inputs
           beside it invites the customer to edit an order already priced. -->
      <div v-else-if="embedded" class="mt-8">
        <div ref="stripeContainer" />
      </div>

      <!-- Same rule for the PayPal buttons: the order is placed and priced, so
           the form is gone. Cancel returns to it; the order waits either way. -->
      <div v-else-if="paypalFlow" class="mt-8">
        <div class="mx-auto max-w-md">
          <p class="mb-3 text-center text-sm text-content-muted">
            {{ $t('confirmation.number') }}
            <span class="font-mono font-bold text-content-strong">{{ paypalFlow.orderNumber }}</span>
          </p>
          <div ref="paypalContainer" />
          <button type="button" class="btn-secondary mt-4 w-full" @click="abandonPayPal(null)">
            {{ $t('common.cancel') }}
          </button>
        </div>
      </div>

      <div v-else class="mt-8 grid gap-8 lg:grid-cols-3">
        <div class="space-y-8 lg:col-span-2">
          <section>
            <h2 class="font-display text-lg font-bold text-content-strong">1. {{ $t('checkout.where') }}</h2>
            <div class="mt-4 grid gap-4 sm:grid-cols-2">
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.country') }}</span>
                <select v-model="destination.country" class="field mt-1">
                  <option value="FR">France</option>
                  <option value="BE">Belgique</option>
                  <option value="NL">Nederland</option>
                  <option value="DE">Deutschland</option>
                  <option value="ES">España</option>
                  <option value="LU">Luxembourg</option>
                  <option value="AT">Österreich</option>
                </select>
              </label>
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.postal_code') }}</span>
                <!-- Dutch postcodes contain letters, so a numeric keypad would
                     make them impossible to type on a phone. -->
                <input
                  v-model="destination.postalCode"
                  type="text"
                  :inputmode="destination.country === 'NL' ? 'text' : 'numeric'"
                  autocomplete="postal-code"
                  class="field mt-1"
                />
              </label>
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.city') }}</span>
                <input v-model="city" type="text" autocomplete="address-level2" class="field mt-1" />
              </label>
              <!--
                Name, email and telephone all sit here rather than in the
                address block below, because a collection order never renders
                that block — so anything asked only there is never asked at all
                for exactly the orders someone walks in to claim. The name is
                what goes on the invoice; without it a paid order cannot be
                invoiced without ringing to ask who bought.
              -->
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.first_name') }}</span>
                <input
                  v-model="firstName"
                  type="text"
                  autocomplete="given-name"
                  maxlength="100"
                  class="field mt-1"
                  required
                />
              </label>
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.last_name') }}</span>
                <input
                  v-model="lastName"
                  type="text"
                  autocomplete="family-name"
                  maxlength="100"
                  class="field mt-1"
                  required
                />
              </label>
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.email') }}</span>
                <input v-model="email" type="email" autocomplete="email" class="field mt-1" required />
              </label>
              <label>
                <span class="text-sm text-content-muted">{{ $t('checkout.phone') }}</span>
                <input
                  v-model="phone"
                  type="tel"
                  inputmode="tel"
                  autocomplete="tel"
                  maxlength="24"
                  class="field mt-1"
                  required
                />
              </label>
              <p class="text-xs text-content-muted sm:col-span-2">{{ $t('checkout.phone_why') }}</p>
            </div>

            <!-- Shown only when we are driving to it. Collection in store needs
                 a name at the counter, not a street — and that name is asked
                 above, for every order. -->
            <div v-if="needsAddress" class="mt-4 grid gap-4 sm:grid-cols-2">
              <label class="sm:col-span-2">
                <span class="text-sm text-content-muted">{{ $t('checkout.address') }}</span>
                <input
                  v-model="address.line1"
                  type="text"
                  autocomplete="address-line1"
                  maxlength="200"
                  class="field mt-1"
                  required
                />
              </label>
              <label class="sm:col-span-2">
                <span class="text-sm text-content-muted">{{ $t('checkout.address_line2') }}</span>
                <input
                  v-model="address.line2"
                  type="text"
                  autocomplete="address-line2"
                  maxlength="200"
                  class="field mt-1"
                />
              </label>
            </div>
          </section>

          <section>
            <h2 class="font-display text-lg font-bold text-content-strong">2. {{ $t('checkout.how') }}</h2>
            <p v-if="!destinationReady" class="mt-3 text-sm text-content-muted">
              {{ $t('checkout.enter_address_first') }}
            </p>
            <p v-else-if="shippingPending" class="mt-3 text-sm text-content-muted">{{ $t('common.loading') }}</p>
            <div v-else-if="shippingError" class="mt-3">
              <p role="alert" class="text-sm text-danger">{{ shippingError.message }}</p>
              <button
                v-if="shippingError.retry"
                type="button"
                class="btn-secondary mt-2 h-9 px-3 text-xs"
                @click="shippingAttempt++"
              >
                {{ $t('common.retry') }}
              </button>
            </div>
            <p v-else-if="shippingOptions.length === 0" class="mt-3 text-sm text-warning">
              {{ $t('checkout.no_delivery_here') }}
            </p>
            <ul v-else class="mt-4 space-y-2">
              <li v-for="option in shippingOptions" :key="option.code">
                <label
                  class="flex cursor-pointer items-start gap-3 rounded-xl border p-3"
                  :class="selectedShipping === option.code ? 'border-accent bg-accent-subtle' : 'border-surface-border'"
                >
                  <input v-model="selectedShipping" type="radio" :value="option.code" class="mt-1 accent-accent" />
                  <span class="flex-1">
                    <span class="flex justify-between gap-2">
                      <span class="font-medium text-content-strong">{{ option.name }}</span>
                      <span class="font-semibold text-accent">
                        {{ option.price === '0.00' ? $t('checkout.free') : formatDecimal(option.price) }}
                      </span>
                    </span>
                    <span v-if="option.description" class="mt-0.5 block text-sm text-content-muted">
                      {{ option.description }}
                    </span>
                  </span>
                </label>
              </li>
            </ul>
          </section>

          <section v-if="selectedShipping">
            <h2 class="font-display text-lg font-bold text-content-strong">3. {{ $t('checkout.payment') }}</h2>
            <ul class="mt-4 space-y-2">
              <li v-for="option in paymentOptions" :key="option.code">
                <label
                  class="flex cursor-pointer items-start gap-3 rounded-xl border p-3"
                  :class="selectedPayment === option.code ? 'border-accent bg-accent-subtle' : 'border-surface-border'"
                >
                  <input v-model="selectedPayment" type="radio" :value="option.code" class="mt-1 accent-accent" />
                  <span class="flex-1">
                    <span class="block font-medium text-content-strong">{{ option.label }}</span>
                    <span class="mt-0.5 block text-sm text-content-muted">{{ option.desc }}</span>
                  </span>
                </label>
              </li>
            </ul>
          </section>
        </div>

        <aside class="card h-fit p-5">
          <h2 class="font-display font-bold text-content-strong">{{ $t('cart.summary') }}</h2>

          <dl v-if="pricing" class="mt-4 space-y-2 text-sm">
            <div class="flex justify-between">
              <dt class="text-content-muted">{{ $t('cart.subtotal') }}</dt>
              <dd class="text-content-strong">{{ formatDecimal(pricing.subtotal) }}</dd>
            </div>
            <div v-if="pricing.discount !== '0.00'" class="flex justify-between">
              <dt class="text-content-muted">{{ $t('cart.discount') }}</dt>
              <dd class="text-success">−{{ formatDecimal(pricing.discount) }}</dd>
            </div>
            <div class="flex justify-between">
              <dt class="text-content-muted">{{ $t('checkout.shipping') }}</dt>
              <dd class="text-content-strong">
                {{ pricing.shipping === '0.00' ? $t('checkout.free') : formatDecimal(pricing.shipping) }}
              </dd>
            </div>
            <div class="flex justify-between border-t border-surface-border pt-2 text-base font-bold">
              <dt class="text-content-strong">{{ $t('cart.total') }}</dt>
              <dd class="text-content-strong">{{ formatDecimal(pricing.total) }}</dd>
            </div>
          </dl>
          <div v-else-if="totalsError" class="mt-4">
            <p role="alert" class="text-sm text-danger">{{ totalsError }}</p>
            <button type="button" class="btn-secondary mt-2 h-9 px-3 text-xs" @click="refreshTotals">
              {{ $t('common.retry') }}
            </button>
          </div>
          <p v-else class="mt-4 text-sm text-content-muted">{{ $t('checkout.totals_pending') }}</p>

          <!-- One live region, always in the page: a screen reader announces
               what is inserted into a region it already knows, while a region
               inserted together with its text is often read by nobody. -->
          <div role="status">
            <p v-if="withdrawn.length" class="mt-4 text-sm text-content">
              {{ $t('cart.withdrawn', { names: withdrawn.join(', ') }) }}
            </p>
            <!-- This page has no promo field, so the code that was dropped is
                 named here; the totals above are already without it. -->
            <p v-if="promoRefused" class="mt-4 text-sm text-danger">
              {{ $t('errors.invalid_promo_code') }}
            </p>
          </div>

          <p v-if="error" role="alert" class="mt-4 text-sm text-danger">{{ error }}</p>

          <!-- Placing an order reserves stock before any money moves, so this
               path is gated like login is. -->
          <div class="mt-6">
            <CaptchaWidget ref="captcha" v-model="captchaToken" />
          </div>

          <button type="button" class="btn-primary mt-4 w-full" :disabled="!canSubmit" @click="submit">
            {{ submitting ? $t('common.loading') : $t('checkout.confirm') }}
          </button>
        </aside>
      </div>
    </ClientOnly>
  </div>
</template>
