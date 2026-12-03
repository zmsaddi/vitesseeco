<script setup lang="ts">
/**
 * A promotion code the visitor can copy in one tap.
 *
 * Drawn for the campaign's dark forest ground (gold on forest-black), which is
 * the only place it is used. The button's visible text is its accessible name,
 * and the confirmation is announced through a polite live region — a label that
 * changes on a focused button is not reliably read out.
 *
 * Where the clipboard is refused (an insecure context, a denied permission) the
 * code is selected instead, so copying it by hand is one keystroke away rather
 * than a silent failure.
 */
const props = defineProps<{ code: string; compact?: boolean }>()
const { t } = useI18n()

const copied = ref(false)
const codeElement = ref<HTMLElement | null>(null)
let reset: ReturnType<typeof setTimeout> | undefined

async function copy(): Promise<void> {
  try {
    await navigator.clipboard.writeText(props.code)
  } catch {
    const element = codeElement.value
    const selection = window.getSelection()
    if (element && selection) {
      const range = document.createRange()
      range.selectNodeContents(element)
      selection.removeAllRanges()
      selection.addRange(range)
    }
    return
  }
  copied.value = true
  clearTimeout(reset)
  reset = setTimeout(() => (copied.value = false), 2500)
}

onBeforeUnmount(() => clearTimeout(reset))
</script>

<template>
  <span class="inline-flex items-stretch overflow-hidden rounded-xl ring-1 ring-gold/60">
    <!-- A code is Latin letters whatever the page's direction. -->
    <code
      ref="codeElement"
      dir="ltr"
      class="flex select-all items-center bg-gold/10 font-display font-extrabold text-gold"
      :class="compact ? 'px-2.5 text-sm tracking-[0.12em]' : 'px-3.5 text-base tracking-[0.18em] sm:text-lg'"
    >{{ code }}</code>
    <button
      type="button"
      class="inline-flex min-h-11 min-w-11 items-center justify-center gap-1.5 bg-gold px-3 text-sm font-bold text-forest-black transition-colors hover:bg-accent-contrast focus-visible:ring-gold focus-visible:ring-offset-forest-black"
      @click="copy"
    >
      <svg viewBox="0 0 24 24" class="h-4 w-4" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path v-if="copied" d="M5 12.5 10 17.5 19 7" />
        <template v-else>
          <rect x="8.5" y="8.5" width="11" height="11" rx="2.5" />
          <path d="M15.5 8.5V6.5a2 2 0 0 0-2-2h-7a2 2 0 0 0-2 2v7a2 2 0 0 0 2 2h2" />
        </template>
      </svg>
      <span :class="compact ? 'sr-only' : ''">{{ copied ? t('campaign.code_copied') : t('campaign.copy_code') }}</span>
    </button>
    <span class="sr-only" aria-live="polite">{{ copied ? t('campaign.code_copied') : '' }}</span>
  </span>
</template>
