// Magic Inner Tube — campaign v4, six locales, two formats, one template.
//
//   node assets-reference/products/magic-inner-tube/build-campaign.mjs [fr en nl de es ar] [square status]
//
// Renders campaign.html#<locale> (1600x1600) to magic-inner-tube-campaign-<locale>.png and
// campaign.html#<locale>/status (1080x1920, WhatsApp Status) to magic-inner-tube-status-<locale>.png, with
// Chromium at deviceScaleFactor 1. Needs product-clean.png (written by build.mjs) and the three generated
// studio photos in sources/ (see threat-assets.mjs for where they come from).
// Before each screenshot it asserts: the fonts are loaded, the copy matches the approved lines below
// character for character, the price and the date are what the shop itself writes for that locale
// (shared/money.ts, shared/locales.ts), no word ties the tube to one kind of bike, and no text box leaves the
// canvas, collides with another, with the tube, with a threat, or with the trail line. On the status, the
// text, the tube and the threats must also stay out of the bands WhatsApp draws over: the top 260 px and the
// bottom 380 px.

import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { chromium } from 'playwright'
import { makeRing, makeThreats } from './threat-assets.mjs'
import { format as formatMoney } from '../../../shared/money.ts'
import { LOCALES as SITE_LOCALES } from '../../../shared/locales.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const ARGS = process.argv.slice(2)
const LOCALES = ARGS.filter((a) => !['square', 'status'].includes(a)).length ? ARGS.filter((a) => !['square', 'status'].includes(a)) : ['fr', 'en', 'nl', 'de', 'es', 'ar']
const FORMATS = ARGS.filter((a) => ['square', 'status'].includes(a)).length ? ARGS.filter((a) => ['square', 'status'].includes(a)) : ['square', 'status']
const SIZE = { square: { width: 1600, height: 1600 }, status: { width: 1080, height: 1920 } }
const SAFE = { top: 260, bottom: 1920 - 380 } // WhatsApp Status: progress bar and name above, caption and reply below

// the offer, as the shop writes it: 41.99 EUR through shared/money.ts, the last day through Intl, both in the
// locale's formatLocale; spaces normalised to U+00A0 and bidi marks dropped (the page isolates them instead)
const PRICE_CENTS = 4199
const LAST_DAY = new Date(Date.UTC(2027, 0, 31, 12))
const tidy = (s) => s.replace(/[\u202f\u00a0 ]/g, '\u00a0').replace(/[\u200e\u200f\u061c]/g, '')
const formatLocaleOf = (code) => SITE_LOCALES.find((l) => l.code === code).formatLocale
const shopPrice = (code) => tidy(formatMoney(PRICE_CENTS, formatLocaleOf(code)))
const shopDate = (code) => tidy(new Intl.DateTimeFormat(formatLocaleOf(code), { day: '2-digit', month: '2-digit', year: 'numeric', timeZone: 'Europe/Paris' }).format(LAST_DAY))

// ---------- step 0: the tube photo, cut out of its white background ----------
// product-clean.png is black rubber on pure white. The campaign puts it on dark green, so it needs real
// transparency: the contact shadow under the ring and the folded tube is removed (per column, everything
// below the lowest dark pixel), the hole and the background go transparent, the anti-aliased rim gets an
// alpha from its lightness and its colour is un-mixed from white so no pale fringe is left around the rubber.
await makeCutout(path.join(here, 'product-clean.png'), path.join(here, 'tube-cutout.png'))
// step 0b: the same ring without the small folded tube, and the photographic thorns and nails (threat-assets.mjs)
await makeRing(path.join(here, 'tube-cutout.png'), path.join(here, 'tube-ring.png'), { ox: 649.52, oy: 645.48, oR: 633.3, ix: 654.17, iy: 634.33, iR: 426.47 })
await makeThreats(here)

async function makeCutout (src, out) {
  const { data, info } = await sharp(src).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const W = info.width; const H = info.height; const N = W * H
  const L = new Float32Array(N)
  for (let i = 0; i < N; i++) L[i] = 0.299 * data[i * 3] + 0.587 * data[i * 3 + 1] + 0.114 * data[i * 3 + 2]
  const WHITE = 245; const FULL = 125; const DARK = 110; const KEEP = 5
  // 1. drop the contact shadow: below the lowest dark pixel of each column (keeping a 3 px anti-alias ramp)
  for (let x = 0; x < W; x++) {
    let yb = -1
    for (let y = H - 1; y >= 0; y--) if (L[y * W + x] < DARK) { yb = y; break }
    for (let y = yb < 0 ? 0 : yb + 4; y < H; y++) L[y * W + x] = 255
  }
  // 2. background = large white regions only. The rubber's specular highlights also reach 245+, but as
  //    specks of under 30 px; measured, the real background is two regions (outside, hole) of 378k+ px.
  const bgMask = new Uint8Array(N); const seen = new Uint8Array(N)
  for (let s = 0; s < N; s++) {
    if (L[s] < WHITE || seen[s]) continue
    const comp = []; const stack = [s]; seen[s] = 1
    while (stack.length) {
      const i = stack.pop(); comp.push(i); const x = i % W
      for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W]) if (j >= 0 && j < N && !seen[j] && L[j] >= WHITE) { seen[j] = 1; stack.push(j) }
    }
    if (comp.length >= 1000) for (const i of comp) bgMask[i] = 1
  }
  // 3. distance (chamfer 3-4) from every pixel to the nearest background one
  const INF = 1e9; const d = new Float32Array(N)
  for (let i = 0; i < N; i++) d[i] = bgMask[i] ? 0 : INF
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x; let v = d[i]
    if (x > 0) v = Math.min(v, d[i - 1] + 3)
    if (y > 0) { v = Math.min(v, d[i - W] + 3); if (x > 0) v = Math.min(v, d[i - W - 1] + 4); if (x < W - 1) v = Math.min(v, d[i - W + 1] + 4) }
    d[i] = v
  }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) {
    const i = y * W + x; let v = d[i]
    if (x < W - 1) v = Math.min(v, d[i + 1] + 3)
    if (y < H - 1) { v = Math.min(v, d[i + W] + 3); if (x < W - 1) v = Math.min(v, d[i + W + 1] + 4); if (x > 0) v = Math.min(v, d[i + W - 1] + 4) }
    d[i] = v
  }
  // 4. alpha + un-mix from white
  const rgba = Buffer.alloc(N * 4)
  for (let i = 0; i < N; i++) {
    const a = bgMask[i] ? 0 : d[i] / 3 > KEEP ? 1 : Math.max(0, Math.min(1, (WHITE - L[i]) / (WHITE - FULL)))
    for (let c = 0; c < 3; c++) rgba[i * 4 + c] = a > 0.02 ? Math.max(0, Math.min(255, Math.round((data[i * 3 + c] - (1 - a) * 255) / a))) : 0
    rgba[i * 4 + 3] = Math.round(a * 255)
  }
  await sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png({ compressionLevel: 9 }).toFile(out)
}

// The approved copy, kept apart from the template on purpose so a typo in one is caught by the other.
// French uses the typographic apostrophe (U+2019), as the site's fr.json does.
const APPROVED = {
  fr: ['Protégez-vous des crevaisons', 'N’arrêtez jamais l’aventure'],
  en: ['Protect yourself from punctures', 'Never stop the adventure'],
  nl: ['Bescherm jezelf tegen lekke banden', 'Stop nooit met avontuur'],
  de: ['Schütz dich vor Platten', 'Dein Abenteuer geht weiter'],
  es: ['Protégete de los pinchazos', 'Que nada pare tu aventura'],
  ar: ['احمِ نفسك من الثقوب', 'لا توقف مغامراتك'],
}
// the status offer: the free-shipping words, and the conditions with {date} for the shop-formatted last day
const OFFER = {
  fr: ['Livraison gratuite', 'Code MAGICFREE · jusqu’au {date} · 100 premières commandes'],
  en: ['Free shipping', 'Code MAGICFREE · until {date} · first 100 orders'],
  nl: ['Gratis verzending', 'Code MAGICFREE · t/m {date} · eerste 100 bestellingen'],
  de: ['Kostenloser Versand', 'Code MAGICFREE · bis {date} · erste 100 Bestellungen'],
  es: ['Envío gratuito', 'Código MAGICFREE · hasta el {date} · 100 primeros pedidos'],
  ar: ['شحن مجاني', 'رمز الخصم MAGICFREE · حتى {date} · لأول 100 طلب'],
}

const MARGIN = 40
const hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
const rectCircle = (r, c) => { const nx = Math.max(r.x0, Math.min(c.x, r.x1)); const ny = Math.max(r.y0, Math.min(c.y, r.y1)); return Math.hypot(nx - c.x, ny - c.y) < c.r }

const browser = await chromium.launch()
try {
  for (const loc of LOCALES) {
    for (const fmt of FORMATS) {
      const ctx = await browser.newContext({ viewport: SIZE[fmt], deviceScaleFactor: 1 })
      const page = await ctx.newPage()
      const errors = []
      page.on('pageerror', (e) => errors.push(e.message))
      page.on('requestfailed', (r) => errors.push(`request failed: ${r.url()}`))
      await page.goto(`${pathToFileURL(path.join(here, 'campaign.html')).href}#${loc}${fmt === 'status' ? '/status' : ''}`)
      await page.waitForSelector('body[data-ready="1"]', { timeout: 20000 })
      if (errors.length) throw new Error(`${loc}/${fmt}: ${errors.join('; ')}`)

      const info = await page.evaluate(() => {
        const r = (el) => { const b = el.getBoundingClientRect(); return { x0: b.left, y0: b.top, x1: b.right, y1: b.bottom } }
        const zone = document.getElementById('zone-hero').getBoundingClientRect()
        const visible = (el) => el.getBoundingClientRect().width > 0
        return {
          fonts: ['800 100px Manrope', '700 100px Manrope', '600 100px Manrope', '700 100px Cairo', '800 100px Cairo'].map((f) => [f, document.fonts.check(f)]),
          text: {
            headline: document.querySelector('.headline').textContent,
            size: document.querySelector('.badge .size').textContent,
            badge: document.querySelector('.badge').textContent,
            l1: document.getElementById('l1').textContent,
            l2: document.getElementById('l2').textContent,
            price: document.getElementById('price').textContent,
            ship: document.getElementById('ship').textContent,
            code: document.getElementById('code').textContent,
            cond: [...document.getElementById('cond').children].map((line) => line.textContent).join(' · '),
            visible: [...document.querySelectorAll('[data-text]')].filter(visible).map((el) => el.textContent).join(' | '),
          },
          boxes: [...document.querySelectorAll('[data-text]')].filter(visible).map((el) => ({ id: el.dataset.text, fs: getComputedStyle(el).fontSize, ...r(el) })),
          threats: [...document.querySelectorAll('[data-threat]')].map((el) => ({ id: el.dataset.threat, ...r(el) })),
          wheel: { x: (zone.left + zone.right) / 2, y: (zone.top + zone.bottom) / 2, r: zone.width / 2 },
          layout: window.__layout,
          dir: document.documentElement.dir,
        }
      })

      const problems = []
      const { W, H } = info.layout
      // fonts
      const missing = info.fonts.filter(([, ok]) => !ok).map(([f]) => f)
      if (missing.length) throw new Error(`${loc}/${fmt}: fonts not loaded: ${missing.join(', ')}`)
      // copy, character for character
      const [l1, l2] = APPROVED[loc]
      const want = { headline: 'Magic Inner Tube', size: '20 × 4.0', badge: '20 × 4.0', l1, l2 }
      if (fmt === 'status') Object.assign(want, { price: shopPrice(loc), ship: OFFER[loc][0], code: 'MAGICFREE', cond: OFFER[loc][1].replace('{date}', shopDate(loc)) })
      for (const k of Object.keys(want)) if (info.text[k] !== want[k]) throw new Error(`${loc}/${fmt}: ${k} is "${info.text[k]}", expected "${want[k]}"`)
      // the tube fits any 20 x 4.0 wheel: no word may tie it to one kind of bike; no address in the picture either
      if (/fat|vtt|mtb|فات|بايك/i.test(info.text.visible)) throw new Error(`${loc}/${fmt}: the card names a bike category: "${info.text.visible}"`)
      if (/https?:|www\.|\.(fr|com|nl|de|es)\b/i.test(info.text.visible)) throw new Error(`${loc}/${fmt}: the card carries an address: "${info.text.visible}"`)
      // layout
      const { layout } = info
      const groundY = (x) => layout.SLOPE * (layout.RTL ? W - x : x) + layout.GROUND_B
      const top = fmt === 'status' ? SAFE.top : MARGIN
      const bottom = fmt === 'status' ? SAFE.bottom : H - MARGIN
      for (const b of info.boxes) {
        if (b.x0 < MARGIN || b.y0 < top || b.x1 > W - MARGIN || b.y1 > bottom) problems.push(`${loc}/${fmt}: "${b.id}" leaves the safe area (${Math.round(b.x0)},${Math.round(b.y0)} → ${Math.round(b.x1)},${Math.round(b.y1)})`)
        if (rectCircle(b, info.wheel)) problems.push(`${loc}/${fmt}: "${b.id}" overlaps the tube`)
        for (const t of info.threats) if (hit(b, t)) problems.push(`${loc}/${fmt}: "${b.id}" overlaps the ${t.id}`)
        for (const o of info.boxes) if (o !== b && hit(b, o)) problems.push(`${loc}/${fmt}: "${b.id}" overlaps "${o.id}"`)
      }
      // everything written under the tube stands clear of the trail line
      for (const b of info.boxes.filter((x) => ['line2', 'price', 'chip', 'cond'].includes(x.id))) for (const x of [b.x0, b.x1]) if (b.y0 < groundY(x) + 12) problems.push(`${loc}/${fmt}: "${b.id}" touches the trail line`)
      for (const t of info.threats) if (t.x0 < 0 || t.y0 < top || t.x1 > W || t.y1 > bottom) problems.push(`${loc}/${fmt}: the ${t.id} leaves the safe area`)
      if (info.wheel.y - info.wheel.r < top || info.wheel.y + info.wheel.r > bottom) problems.push(`${loc}/${fmt}: the tube and its shield leave the safe area`)

      const out = path.join(here, fmt === 'status' ? `magic-inner-tube-status-${loc}.png` : `magic-inner-tube-campaign-${loc}.png`)
      await page.screenshot({ path: out, type: 'png' })
      if (problems.length) { process.exitCode = 1; for (const p of problems) console.log(`FAIL ${p}`) }
      console.log(`${loc}/${fmt} (${info.dir}): ${problems.length ? 'PROBLEMS' : 'ok'} -> ${path.basename(out)}  sizes ${info.boxes.map((b) => `${b.id}=${b.fs}`).join(' ')}`)
      await ctx.close()
    }
  }
} finally {
  await browser.close()
}
