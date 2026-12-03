<script setup lang="ts">
import type { HomeCampaign } from '~~/shared/campaign'

/**
 * The campaign band on the home page, directly under the hero.
 *
 * Under the hero rather than in place of it: the hero's heading is the page's
 * h1 and says what the shop is — electric bikes — to every visitor and every
 * crawler, for the eight weeks this campaign runs and after. An inner tube is a
 * spotlight, not the shop. Sitting next is still prominent: it is the first
 * thing below the fold line on a phone and in view on a laptop, on a dark band
 * that breaks the page's wheat ground on purpose.
 *
 * Everything it states comes from the API: the price is the market price the
 * product page shows for this URL, the code appears only while it genuinely
 * waives delivery, and the count is the database's. Every colour is a token;
 * the band is forest-black in both themes, so its text uses the two tokens that
 * stay light in both (accent-contrast, gold) rather than content-*, which flips.
 */
const props = defineProps<{ campaign: HomeCampaign }>()

const { t } = useI18n()
const localePath = useLocalePath()
const { formatCents, formatCount, pluralCategory } = useFormatPrice()
const { formatLongDate } = useFormatDate()

const headingId = useId()
const product = computed(() => props.campaign.product)
const offer = computed(() => props.campaign.freeShipping)
const productPath = computed(() => localePath(`/produits/${product.value.slug}`))

const remainingLabel = computed(() => {
  const remaining = offer.value?.remaining
  if (remaining === null || remaining === undefined) return ''
  return t(`campaign.remaining.${pluralCategory(remaining)}`, { count: formatCount(remaining) })
})

/** How much of the offer is left, as a share of what there was — for the meter. */
const remainingShare = computed(() => {
  const remaining = offer.value?.remaining
  const total = offer.value?.maxUses
  if (remaining === null || remaining === undefined || !total) return null
  return Math.max(4, Math.min(100, Math.round((remaining / total) * 100)))
})
// Concatenated, not templated: the price gate reads any brace-then-percent as a
// wire value with a glyph stuck on, and this is a width, not a price.
const meterStyle = computed(() => ({ width: String(remainingShare.value ?? 0) + '%' }))
</script>

<template>
  <section :aria-labelledby="headingId" class="relative isolate overflow-hidden bg-forest-black text-accent-contrast">
    <!-- Atmosphere. Decorative only; logical offsets so it mirrors in Arabic. -->
    <div aria-hidden="true" class="pointer-events-none absolute inset-0 -z-10">
      <div class="absolute -end-48 top-1/2 h-[44rem] w-[44rem] -translate-y-1/2 rounded-full bg-gold/10 blur-3xl" />
      <div class="absolute -start-40 -top-48 h-[28rem] w-[28rem] rounded-full bg-accent/50 blur-3xl" />
      <div class="absolute inset-x-0 top-0 h-px bg-gradient-to-r from-transparent via-gold/60 to-transparent" />
    </div>

    <div
      class="container-page grid items-center gap-x-16 gap-y-12 py-14 sm:py-20 lg:grid-cols-[minmax(0,1fr)_minmax(0,0.85fr)] lg:py-24"
    >
      <!-- The words -->
      <div class="lg:col-start-1 lg:row-start-1">
        <p
          class="inline-flex items-center gap-2 rounded-full border border-gold/40 bg-gold/10 py-1 pe-3.5 ps-2.5 text-xs font-bold uppercase tracking-[0.2em] text-gold rtl:tracking-normal"
        >
          <BrandBolt class="h-3.5 w-auto" />
          {{ t('campaign.eyebrow') }}
        </p>

        <h2
          :id="headingId"
          class="mt-5 max-w-xl text-balance font-display text-[2.6rem] font-extrabold leading-[1.02] tracking-tight sm:text-6xl rtl:leading-[1.25] rtl:tracking-normal"
        >
          {{ t('campaign.headline') }}
        </h2>
        <!-- A designed picture already says the name and both slogans beside
             these words: they stay in the page for readers and search, out
             of sight so the band does not say everything twice. -->
        <p :class="product.designed ? 'sr-only' : 'mt-4 flex items-center gap-3 text-base font-semibold text-accent-contrast/75'">
          <span aria-hidden="true" class="h-px w-8 bg-gold/70" />
          {{ product.name }}
        </p>

        <ul :class="product.designed ? 'sr-only' : 'mt-8 space-y-3.5'">
          <li class="flex items-center gap-3.5 text-lg font-medium sm:text-xl">
            <span class="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-gold/15 text-gold ring-1 ring-gold/30">
              <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M12 3 19.5 6v5.5c0 4.4-3.1 8.2-7.5 9.5-4.4-1.3-7.5-5.1-7.5-9.5V6L12 3Z" />
                <path d="m8.8 12.2 2.3 2.3 4.4-4.6" />
              </svg>
            </span>
            {{ t('campaign.line_protect') }}
          </li>
          <li class="flex items-center gap-3.5 text-lg font-medium sm:text-xl">
            <span class="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-gold/15 text-gold ring-1 ring-gold/30">
              <svg viewBox="0 0 24 24" class="h-5 w-5" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="m2.5 19.5 6.5-11 4 6.5 2.5-3.5 6 8H2.5Z" />
                <circle cx="17" cy="6" r="1.8" />
              </svg>
            </span>
            {{ t('campaign.line_adventure') }}
          </li>
        </ul>
      </div>

      <!-- The pictures. The designed campaign picture leads when this
           language has one, with the clean photo as a card on the corner
           its composition leaves empty (bottom-end, in both directions);
           otherwise the clean photo stands alone on its white plate. -->
      <div class="lg:col-start-2 lg:row-span-2 lg:row-start-1">
        <div
          class="relative mx-auto w-full max-w-[22rem] sm:max-w-md"
          :class="product.designed ? 'lg:max-w-[34rem]' : 'lg:max-w-[30rem]'"
        >
          <svg
            viewBox="0 0 400 400"
            aria-hidden="true"
            class="pointer-events-none absolute -inset-[12%] h-[124%] w-[124%] text-gold"
          >
            <circle cx="200" cy="200" r="198" fill="none" stroke="currentColor" stroke-opacity="0.16" />
            <circle
              cx="200"
              cy="200"
              r="182"
              fill="none"
              stroke="currentColor"
              stroke-opacity="0.35"
              stroke-width="1.5"
              stroke-dasharray="1.5 9"
              stroke-linecap="round"
              class="origin-center [transform-box:fill-box] motion-safe:animate-[spin_120s_linear_infinite]"
            />
          </svg>

          <template v-if="product.designed">
            <div
              class="relative aspect-square overflow-hidden rounded-[2rem] bg-forest-black shadow-[0_40px_100px_-30px_rgb(var(--spark-from)/0.4)] ring-1 ring-accent-contrast/15"
            >
              <NuxtImg
                v-if="product.image"
                :src="product.image.url"
                :alt="t('campaign.visual_alt')"
                width="640"
                height="640"
                sizes="88vw sm:448px lg:544px"
                loading="eager"
                class="h-full w-full object-cover"
              />
            </div>

            <div
              v-if="product.photo"
              class="absolute -bottom-10 -end-3 aspect-square w-[24%] overflow-hidden rounded-2xl bg-accent-contrast p-1.5 shadow-2xl ring-1 ring-gold/60 sm:-bottom-14 sm:-end-10 sm:w-[22%] sm:rounded-3xl sm:p-2"
            >
              <NuxtImg
                :src="product.photo.url"
                :alt="product.photo.alt"
                width="200"
                height="200"
                sizes="96px sm:136px"
                loading="eager"
                class="h-full w-full object-contain"
              />
            </div>
          </template>

          <template v-else>
            <!-- White in both themes, so the photograph's own white ground
                 disappears into it. -->
            <div
              class="relative aspect-square overflow-hidden rounded-[2rem] bg-accent-contrast shadow-[0_40px_90px_-30px_rgb(var(--gold)/0.45)] ring-1 ring-gold/50"
            >
              <NuxtImg
                v-if="product.image"
                :src="product.image.url"
                :alt="product.image.alt"
                width="560"
                height="560"
                sizes="88vw sm:448px lg:480px"
                loading="eager"
                class="h-full w-full object-contain p-[7%]"
              />
            </div>

            <BrandBolt
              class="absolute -top-7 end-6 h-20 w-auto drop-shadow-[0_0_22px_rgb(var(--spark-from)/0.55)] sm:-top-9 sm:h-24"
            />

            <div
              class="absolute -bottom-6 start-4 rounded-2xl bg-forest-black px-5 py-3 shadow-xl ring-1 ring-gold/60 sm:-start-6"
            >
              <p class="text-[0.7rem] font-bold uppercase tracking-[0.22em] text-gold rtl:tracking-normal">
                {{ t('campaign.fits') }}
              </p>
              <p dir="ltr" class="mt-0.5 font-display text-3xl font-extrabold leading-none">
                20<span class="px-0.5 text-gold">×</span>4.0
              </p>
            </div>
          </template>
        </div>
      </div>

      <!-- The offer -->
      <div class="lg:col-start-1 lg:row-start-2 lg:self-start">
        <div class="flex flex-wrap items-center gap-x-7 gap-y-5">
          <p class="flex items-baseline gap-3">
            <span class="sr-only">{{ t('campaign.price') }}</span>
            <span class="font-display text-4xl font-extrabold tabular-nums sm:text-5xl">{{ formatCents(product.price) }}</span>
            <s v-if="product.compareAtPrice" class="text-lg text-accent-contrast/60">{{ formatCents(product.compareAtPrice) }}</s>
          </p>

          <NuxtLink
            :to="productPath"
            class="btn group min-h-12 w-full rounded-full bg-gold px-6 text-base font-bold text-forest-black hover:bg-accent-contrast focus-visible:ring-gold focus-visible:ring-offset-forest-black sm:w-auto"
          >
            {{ t('campaign.cta') }}
            <svg viewBox="0 0 24 24" class="h-5 w-5 transition-transform group-hover:translate-x-1 rtl:-scale-x-100 rtl:group-hover:-translate-x-1" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M4.5 12h15M13.5 6l6 6-6 6" />
            </svg>
          </NuxtLink>
        </div>

        <!-- Only while the code genuinely waives delivery. -->
        <div v-if="offer" class="relative mt-9 max-w-xl rounded-2xl border border-gold/40 bg-accent-contrast/[0.04] p-5 sm:p-6">
          <div class="flex flex-wrap items-center gap-x-3 gap-y-2">
            <span class="rounded-full bg-gold px-2.5 py-1 text-[0.7rem] font-extrabold uppercase tracking-[0.16em] text-forest-black rtl:tracking-normal">
              {{ t('campaign.limited_time') }}
            </span>
            <p class="flex items-center gap-2 font-display text-xl font-bold">
              <svg viewBox="0 0 24 24" class="h-6 w-6 text-gold rtl:-scale-x-100" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M2.5 6.5h11v10h-11zM13.5 10h4l3 3.2v3.3h-7" />
                <circle cx="6.5" cy="17.5" r="1.8" />
                <circle cx="17" cy="17.5" r="1.8" />
              </svg>
              {{ t('campaign.free_shipping') }}
            </p>
          </div>

          <div class="mt-4 flex flex-wrap items-center gap-3">
            <span class="text-sm text-accent-contrast/80">{{ t('campaign.with_code') }}</span>
            <CampaignCode :code="offer.code" />
          </div>

          <div v-if="remainingShare !== null" aria-hidden="true" class="mt-5 h-1.5 overflow-hidden rounded-full bg-accent-contrast/10">
            <div class="h-full rounded-full bg-gold" :style="meterStyle" />
          </div>

          <p class="mt-3 flex flex-wrap gap-x-4 gap-y-1 text-sm">
            <span class="text-accent-contrast/80">{{ t('campaign.until', { date: formatLongDate(offer.until) }) }}</span>
            <span v-if="remainingLabel" class="font-semibold text-gold">{{ remainingLabel }}</span>
          </p>
          <p class="mt-2 text-xs text-accent-contrast/65">
            {{ t('campaign.condition') }}
            <template v-if="offer.minOrderValue">
              {{ t('campaign.min_order', { amount: formatCents(offer.minOrderValue) }) }}
            </template>
          </p>
        </div>
      </div>
    </div>
  </section>
</template>
