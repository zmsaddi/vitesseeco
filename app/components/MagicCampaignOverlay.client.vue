<script setup lang="ts">
import { campaignSeenKey, type HomeCampaign } from '~~/shared/campaign'
import { buyNowQuery } from '~~/shared/buyNow'

/**
 * The campaign, once, as a dialog over the home page.
 *
 * Client-only (the `.client` suffix): it is never in the server's HTML, so it
 * cannot delay the first paint or the largest one, and it opens only after the
 * page's `load` event plus a beat — by then the hero has painted.
 *
 * Once per visitor and campaign. Remembered in localStorage, not a cookie: the
 * server never needs to know, so there is nothing to render differently and
 * nothing a consent banner would have to cover. It is remembered the moment it
 * OPENS — a reload while it is showing must not replay it — and if storage
 * cannot be written it does not open at all, because an overlay we cannot
 * remember dismissing would return on every visit.
 *
 * Small screens get a bottom sheet capped at 40 % of the height rather than a
 * full-screen interstitial: the page stays visible above it, which is both what
 * a visitor arriving from search came for and what Google's guidance on
 * intrusive interstitials asks of a phone page.
 *
 * Dismissal is immediate — the close button, Escape, the backdrop — never a
 * forced wait. The 15-second countdown that closes it by itself is drawn as a
 * ring round the close button and pauses while the pointer is over the dialog.
 * Focus is moved onto the dialog when it opens, so "focus inside" cannot be the
 * pause condition by itself; once a visitor moves focus within it or presses a
 * key there, the countdown stops for good (WCAG 2.2.1: a reader who is
 * engaging gets all the time they need).
 *
 * The rest of the page is made inert while it is open — which traps focus for
 * keyboards and assistive technology alike, with a Tab cycle on top — and the
 * page behind it cannot scroll. All of it is undone on close and on unmount: a
 * CTA navigates away mid-dialog, and an inert app left behind would be a dead
 * site.
 */
const props = defineProps<{ campaign: HomeCampaign }>()

const { t } = useI18n()
const localePath = useLocalePath()
const { formatCents } = useFormatPrice()
const { formatLongDate } = useFormatDate()

/** How long it stays by itself. Stated to screen readers from the same number. */
const DURATION_MS = 15_000
/** After `load`, so it lands on a page that has finished painting. */
const OPEN_DELAY_MS = 1_200
/** Circumference of the countdown ring (r = 20). */
const RING = 2 * Math.PI * 20

const open = ref(false)
const elapsed = ref(0)
const pointerInside = ref(false)
const engaged = ref(false)
const reducedMotion = ref(false)
const panel = ref<HTMLElement | null>(null)

const titleId = useId()
const noteId = useId()

const product = computed(() => props.campaign.product)
const offer = computed(() => props.campaign.freeShipping)
const productPath = computed(() => localePath(`/produits/${product.value.slug}`))

/** Straight to a one-line checkout, with the code applied only while it is live. */
const buyPath = computed(() =>
  localePath({
    path: '/commande',
    query: buyNowQuery({ productId: product.value.id, quantity: 1 }, offer.value?.code),
  })
)

/** Under reduced motion the ring steps once a second instead of sweeping. */
const ringOffset = computed(() => {
  const spent = reducedMotion.value ? Math.floor(elapsed.value / 1000) * 1000 : elapsed.value
  return RING * Math.min(1, spent / DURATION_MS)
})

let disposed = false
let openTimer: ReturnType<typeof setTimeout> | undefined
let frame = 0
let lastFrame = 0
let previousFocus: HTMLElement | null = null
let releasePage: (() => void) | null = null

function schedule(): void {
  openTimer = setTimeout(show, OPEN_DELAY_MS)
}

onMounted(() => {
  let seen: string | null
  try {
    seen = localStorage.getItem(campaignSeenKey(props.campaign.id))
  } catch {
    return
  }
  if (seen) return
  reducedMotion.value = window.matchMedia('(prefers-reduced-motion: reduce)').matches
  if (document.readyState === 'complete') schedule()
  else window.addEventListener('load', schedule, { once: true })
})

onBeforeUnmount(() => {
  disposed = true
  clearTimeout(openTimer)
  window.removeEventListener('load', schedule)
  teardown(false)
})

async function show(): Promise<void> {
  if (disposed || open.value) return
  try {
    localStorage.setItem(campaignSeenKey(props.campaign.id), new Date().toISOString())
  } catch {
    return
  }

  previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
  releasePage = holdPage()
  open.value = true
  document.addEventListener('keydown', onDocumentKeydown)
  document.addEventListener('focusin', onDocumentFocusIn)

  await nextTick()
  panel.value?.focus({ preventScroll: true })
  lastFrame = 0
  frame = requestAnimationFrame(tick)
}

/**
 * Inert app, no page scroll, no layout jump where the scrollbar was.
 *
 * The gutter the scrollbar leaves is painted with the root's background, which
 * a fixed backdrop cannot reach — so the root is tinted like the backdrop for as
 * long as the dialog is open, and that strip dims with the rest of the page
 * instead of staying bright at the window's edge. The body keeps its own
 * background, so nothing else changes colour.
 */
function holdPage(): () => void {
  const html = document.documentElement
  const app = document.getElementById('__nuxt')
  const before = {
    overflow: html.style.overflow,
    gutter: html.style.scrollbarGutter,
    background: html.style.backgroundColor,
  }
  html.style.scrollbarGutter = 'stable'
  html.style.overflow = 'hidden'
  html.style.backgroundColor = 'rgb(var(--forest-black) / 0.55)'
  app?.setAttribute('inert', '')
  return () => {
    html.style.overflow = before.overflow
    html.style.scrollbarGutter = before.gutter
    html.style.backgroundColor = before.background
    app?.removeAttribute('inert')
  }
}

function close(): void {
  teardown(true)
}

function teardown(returnFocus: boolean): void {
  if (!open.value) return
  open.value = false
  cancelAnimationFrame(frame)
  document.removeEventListener('keydown', onDocumentKeydown)
  document.removeEventListener('focusin', onDocumentFocusIn)
  releasePage?.()
  releasePage = null
  if (returnFocus && previousFocus?.isConnected) previousFocus.focus({ preventScroll: true })
  previousFocus = null
}

function tick(now: number): void {
  // Capped, so a tab left in the background does not come back to a countdown
  // that ran out while nobody could see it.
  const delta = lastFrame ? Math.min(now - lastFrame, 100) : 0
  lastFrame = now
  if (!pointerInside.value && !engaged.value) {
    elapsed.value = Math.min(DURATION_MS, elapsed.value + delta)
  }
  if (elapsed.value >= DURATION_MS) {
    close()
    return
  }
  frame = requestAnimationFrame(tick)
}

function onDocumentKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    event.preventDefault()
    close()
  }
}

/** Focus that escapes the dialog — a screen reader's cursor, an extension — is brought back. */
function onDocumentFocusIn(event: FocusEvent): void {
  if (panel.value && !panel.value.contains(event.target as Node)) {
    panel.value.focus({ preventScroll: true })
  }
}

function onPanelFocusIn(event: FocusEvent): void {
  if (event.target !== panel.value) engaged.value = true
}

function onPanelKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') return
  engaged.value = true
  if (event.key !== 'Tab' || !panel.value) return

  const items = [
    ...panel.value.querySelectorAll<HTMLElement>('a[href], button:not([disabled]), [tabindex]:not([tabindex="-1"])'),
  ]
  if (items.length === 0) {
    event.preventDefault()
    return
  }
  const first = items[0]!
  const last = items[items.length - 1]!
  const active = document.activeElement
  if (event.shiftKey && (active === first || active === panel.value)) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  }
}
</script>

<template>
  <Teleport to="body">
    <Transition
      enter-active-class="transition-opacity duration-300 ease-out"
      enter-from-class="opacity-0 [&_[data-campaign-panel]]:translate-y-10 sm:[&_[data-campaign-panel]]:translate-y-4 sm:[&_[data-campaign-panel]]:scale-[0.97]"
      leave-active-class="transition-opacity duration-200 ease-in"
      leave-to-class="opacity-0 [&_[data-campaign-panel]]:translate-y-10 sm:[&_[data-campaign-panel]]:translate-y-4"
    >
      <div v-if="open" class="fixed inset-0 z-[70] flex items-end justify-center sm:items-center sm:p-6">
        <div
          aria-hidden="true"
          class="absolute inset-0 bg-forest-black/30 sm:bg-forest-black/55 sm:backdrop-blur-[2px]"
          @click="close"
        />

        <div
          ref="panel"
          data-campaign-panel
          role="dialog"
          aria-modal="true"
          :aria-labelledby="titleId"
          :aria-describedby="noteId"
          tabindex="-1"
          class="relative flex max-h-[40dvh] w-full flex-col overflow-hidden rounded-t-[1.75rem] bg-forest-black text-accent-contrast ring-1 ring-gold/35 transition-transform duration-300 ease-out focus:outline-none focus-visible:ring-1 focus-visible:ring-gold/35 focus-visible:ring-offset-0 sm:max-h-[min(38rem,calc(100dvh-3rem))] sm:max-w-4xl sm:overflow-hidden sm:rounded-[1.75rem] sm:shadow-[0_50px_120px_-30px_rgb(var(--forest-black)/0.9)]"
          @focusin="onPanelFocusIn"
          @keydown="onPanelKeydown"
          @pointerenter="pointerInside = true"
          @pointerleave="pointerInside = false"
        >
          <div
            class="grid min-h-0 grid-cols-[4rem_minmax(0,1fr)] items-center gap-x-3.5 gap-y-3 overflow-y-auto overscroll-contain p-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:grid-cols-[minmax(0,5fr)_minmax(0,7fr)] sm:items-stretch sm:gap-0 sm:overflow-visible sm:p-0"
          >
            <!-- The designed campaign picture when this language has one:
                 whole on a wide screen, over a blurred copy of itself so the
                 column has no bars whatever its height, with the clean photo
                 on its empty corner; on a phone, its tube and halo cropped to
                 a thumbnail — centred on the tube, which the picture sets a
                 little toward the start in both languages' versions, and
                 below the top slogan, which no 64 px could make legible. Otherwise the clean photo, on white in both
                 themes so its own white ground disappears. -->
            <div
              v-if="product.designed"
              class="relative h-16 w-16 self-start overflow-hidden rounded-2xl bg-forest-black ring-1 ring-gold/40 sm:row-span-3 sm:h-auto sm:w-auto sm:self-stretch sm:rounded-none sm:ring-0"
            >
              <NuxtImg
                v-if="product.image"
                :src="product.image.url"
                alt=""
                aria-hidden="true"
                width="480"
                height="480"
                sizes="64px sm:360px"
                class="absolute inset-0 hidden h-full w-full scale-125 object-cover opacity-70 blur-2xl sm:block"
              />
              <NuxtImg
                v-if="product.image"
                :src="product.image.url"
                :alt="t('campaign.visual_alt')"
                width="480"
                height="480"
                sizes="64px sm:360px"
                class="h-full w-full origin-[44%_58%] scale-[1.6] object-cover rtl:origin-[56%_58%] sm:absolute sm:inset-0 sm:origin-center sm:scale-100 sm:object-contain"
              />
              <div
                v-if="product.photo"
                class="absolute bottom-3 end-3 hidden aspect-square w-1/5 overflow-hidden rounded-xl bg-accent-contrast p-1 shadow-2xl ring-1 ring-gold/60 sm:block"
              >
                <NuxtImg
                  :src="product.photo.url"
                  :alt="product.photo.alt"
                  width="160"
                  height="160"
                  sizes="112px"
                  class="h-full w-full object-contain"
                />
              </div>
            </div>
            <div
              v-else
              class="relative h-16 w-16 self-start overflow-hidden rounded-2xl bg-accent-contrast ring-1 ring-gold/40 sm:row-span-3 sm:h-auto sm:w-auto sm:self-stretch sm:rounded-none sm:ring-0"
            >
              <NuxtImg
                v-if="product.image"
                :src="product.image.url"
                :alt="product.image.alt"
                width="480"
                height="480"
                sizes="64px sm:360px"
                class="h-full w-full object-contain sm:absolute sm:inset-0 sm:p-[6%]"
              />
              <div class="absolute bottom-5 start-5 hidden rounded-xl bg-forest-black px-3.5 py-2 ring-1 ring-gold/60 sm:block">
                <p class="text-[0.65rem] font-bold uppercase tracking-[0.2em] text-gold rtl:tracking-normal">{{ t('campaign.fits') }}</p>
                <p dir="ltr" class="font-display text-xl font-extrabold leading-none">20<span class="px-0.5 text-gold">×</span>4.0</p>
              </div>
            </div>

            <!-- The words -->
            <div class="min-w-0 pe-11 sm:px-9 sm:pe-20 sm:pt-10">
              <p
                class="hidden items-center gap-2 rounded-full border border-gold/40 bg-gold/10 py-1 pe-3 ps-2 text-[0.7rem] font-bold uppercase tracking-[0.2em] text-gold sm:inline-flex rtl:tracking-normal"
              >
                <BrandBolt class="h-3 w-auto" />
                {{ t('campaign.eyebrow') }}
              </p>
              <h2
                :id="titleId"
                class="font-display text-[1.0625rem] font-extrabold leading-tight sm:mt-4 sm:text-4xl sm:leading-[1.05] sm:tracking-tight rtl:sm:leading-tight rtl:sm:tracking-normal"
              >
                {{ t('campaign.headline') }}
              </h2>
              <!-- Beside a designed picture big enough to read (from sm), the
                   slogans it already carries stay for readers, out of sight. -->
              <ul
                class="mt-1 space-y-0.5 text-[0.8125rem] leading-snug text-accent-contrast/85 sm:mt-5 sm:space-y-2.5 sm:text-base"
                :class="{ 'sm:sr-only': product.designed }"
              >
                <li class="flex items-center gap-2.5">
                  <svg viewBox="0 0 24 24" class="hidden h-5 w-5 shrink-0 text-gold sm:block" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 3 19.5 6v5.5c0 4.4-3.1 8.2-7.5 9.5-4.4-1.3-7.5-5.1-7.5-9.5V6L12 3Z" />
                    <path d="m8.8 12.2 2.3 2.3 4.4-4.6" />
                  </svg>
                  {{ t('campaign.line_protect') }}
                </li>
                <li class="flex items-center gap-2.5">
                  <svg viewBox="0 0 24 24" class="hidden h-5 w-5 shrink-0 text-gold sm:block" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="m2.5 19.5 6.5-11 4 6.5 2.5-3.5 6 8H2.5Z" />
                    <circle cx="17" cy="6" r="1.8" />
                  </svg>
                  {{ t('campaign.line_adventure') }}
                </li>
              </ul>
            </div>

            <!-- Price and, only while it is live, the free-shipping code.
                 A phone gets one row (price, code) under a one-line label; a
                 wider screen gets the ticket with its end date. -->
            <div class="col-span-2 sm:col-span-1 sm:col-start-2 sm:mt-6 sm:px-9">
              <p v-if="offer" class="text-xs font-bold sm:hidden">
                <span class="text-gold">{{ t('campaign.free_shipping') }}</span>
                <span class="text-accent-contrast/75"> · {{ t('campaign.limited_time') }}</span>
              </p>
              <div class="flex items-center justify-between gap-3 max-sm:mt-1.5">
                <p class="font-display text-2xl font-extrabold tabular-nums sm:text-4xl">
                  <span class="sr-only">{{ t('campaign.price') }}</span>
                  {{ formatCents(product.price) }}
                  <s v-if="product.compareAtPrice" class="ms-2 text-base font-semibold text-accent-contrast/60">{{ formatCents(product.compareAtPrice) }}</s>
                </p>
                <CampaignCode v-if="offer" :code="offer.code" compact class="sm:hidden" />
              </div>

              <div v-if="offer" class="mt-5 hidden rounded-2xl border border-gold/40 bg-accent-contrast/[0.04] p-4 sm:block">
                <p class="flex flex-wrap items-center gap-2 text-base font-bold">
                  <span class="rounded-full bg-gold px-2 py-0.5 text-[0.65rem] font-extrabold uppercase tracking-[0.14em] text-forest-black rtl:tracking-normal">
                    {{ t('campaign.limited_time') }}
                  </span>
                  <span class="text-gold">{{ t('campaign.free_shipping') }}</span>
                </p>
                <div class="mt-3 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <CampaignCode :code="offer.code" compact />
                  <p class="text-sm text-accent-contrast/75">
                    {{ t('campaign.until', { date: formatLongDate(offer.until) }) }}
                  </p>
                </div>
              </div>
            </div>

            <!-- Actions -->
            <div class="col-span-2 grid grid-cols-[minmax(0,1.3fr)_minmax(0,1fr)] gap-2.5 bg-forest-black max-sm:sticky max-sm:bottom-0 max-sm:-mb-1 max-sm:pb-1 sm:col-span-1 sm:col-start-2 sm:mt-7 sm:flex sm:flex-wrap sm:px-9 sm:pb-9">
              <NuxtLink
                :to="buyPath"
                class="btn rounded-full bg-gold px-3 font-bold leading-tight text-forest-black hover:bg-accent-contrast focus-visible:ring-gold focus-visible:ring-offset-forest-black sm:min-h-12 sm:px-6 sm:text-base"
              >
                {{ t('campaign.buy_now') }}
              </NuxtLink>
              <NuxtLink
                :to="productPath"
                class="btn rounded-full border border-accent-contrast/35 px-3 font-semibold leading-tight text-accent-contrast hover:bg-accent-contrast/10 focus-visible:ring-gold focus-visible:ring-offset-forest-black sm:min-h-12 sm:px-6 sm:text-base"
              >
                {{ t('campaign.see_product') }}
              </NuxtLink>
            </div>
          </div>

          <p :id="noteId" class="sr-only">{{ t('campaign.timer_note', { seconds: DURATION_MS / 1000 }) }}</p>

          <!-- Close, at once. The ring around it is the countdown. -->
          <button
            type="button"
            class="absolute end-2.5 top-2.5 grid h-11 w-11 place-items-center rounded-full text-accent-contrast/90 transition-colors hover:bg-accent-contrast/10 hover:text-accent-contrast focus-visible:ring-gold focus-visible:ring-offset-forest-black sm:end-4 sm:top-4"
            :aria-label="t('campaign.close')"
            @click="close"
          >
            <svg viewBox="0 0 44 44" class="absolute inset-0 h-11 w-11 -rotate-90 rtl:-scale-x-100" aria-hidden="true">
              <circle cx="22" cy="22" r="20" fill="none" stroke="currentColor" stroke-opacity="0.18" stroke-width="2" />
              <circle
                cx="22"
                cy="22"
                r="20"
                fill="none"
                class="text-gold"
                stroke="currentColor"
                stroke-width="2"
                stroke-linecap="round"
                :stroke-dasharray="RING"
                :stroke-dashoffset="ringOffset"
              />
            </svg>
            <svg viewBox="0 0 24 24" class="relative h-4 w-4" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" aria-hidden="true">
              <path d="M6 6l12 12M18 6 6 18" />
            </svg>
          </button>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
