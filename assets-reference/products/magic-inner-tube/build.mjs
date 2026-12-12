// Magic Inner Tube — product images, re-renderable.
//
//   node assets-reference/products/magic-inner-tube/build.mjs [source.png]
//
// Writes, next to this file:
//   product-clean.png            the photo on pure #FFFFFF, tightly cropped (intermediate, used by both images)
//   magic-inner-tube-main.png    1600x1600 Merchant Center main image: product only, pure white, ~88% fill
//   magic-inner-tube-feature.png 1600x1600 designed card, rendered from feature.html by Playwright/Chromium
//
// The source photo is tightly cropped: the ring's outer edge is clipped by a few pixels at the right
// border and its contact shadow is cut at the bottom border. Both are rebuilt here before flattening,
// otherwise a hard vertical / horizontal cut shows once the photo sits on a larger white canvas.

import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import sharp from 'sharp'
import { chromium } from 'playwright'

const here = path.dirname(fileURLToPath(import.meta.url))
const SRC = path.resolve(process.argv[2] ?? path.join(here, 'source-photo.png'))
const OUT_CLEAN = path.join(here, 'product-clean.png')
const OUT_MAIN = path.join(here, 'magic-inner-tube-main.png')
const OUT_FEATURE = path.join(here, 'magic-inner-tube-feature.png')

const CANVAS = 1600
const FILL = 0.88 // longest side of the product / canvas side (Merchant Center: roughly 75-90%)

// Tone curve: identity below T0, then a straight ramp that reaches 255 at WP. The far background of the
// source measures 248-250 per channel (isolated noise pixels down to 245), so WP = 244 sends all of it to exactly 255 while the shadow tail
// (237-243) fades smoothly into white instead of stopping at a visible box edge.
const T0 = 160
const WP = 244

// ---------- read ----------
const { data: src, info } = await sharp(SRC).removeAlpha().toColourspace('srgb').raw().toBuffer({ resolveWithObject: true })
const W = info.width
const H = info.height
const lumAt = (buf, w, x, y) => { const i = (y * w + x) * 3; return 0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2] }
const lum = (x, y) => lumAt(src, W, x, y)

// background level, per channel: median of the four 24x24 corners
const bg = [0, 1, 2].map((c) => {
  const v = []
  for (const [cx, cy] of [[0, 0], [W - 24, 0], [0, H - 24], [W - 24, H - 24]])
    for (let y = cy; y < cy + 24; y++) for (let x = cx; x < cx + 24; x++) v.push(src[(y * W + x) * 3 + c])
  v.sort((a, b) => a - b)
  return v[v.length >> 1]
})

// ---------- extended working canvas ----------
const P = 48 // padding on every side
const EW = W + 2 * P
const EH = H + 2 * P
const ext = new Float32Array(EW * EH * 3)
for (let i = 0; i < EW * EH; i++) { ext[i * 3] = bg[0]; ext[i * 3 + 1] = bg[1]; ext[i * 3 + 2] = bg[2] }
for (let y = 0; y < H; y++) for (let x = 0; x < W; x++)
  for (let c = 0; c < 3; c++) ext[((y + P) * EW + x + P) * 3 + c] = src[(y * W + x) * 3 + c]
const setE = (x, y, c, v) => { ext[((y + P) * EW + x + P) * 3 + c] = v } // source coordinates
const getS = (x, y, c) => src[(y * W + x) * 3 + c]

// ---------- 1. rebuild the ring edge clipped at the right border ----------
// The ring is symmetric about a near-vertical axis. Measure the axis on rows just above and below the
// clipped band (outer-edge crossings of lum 170 on both sides), fit x = a + b*y, then mirror the intact
// left edge across it. A fading offset keeps the join with the last real column seamless.
const clipped = []
for (let y = 0; y < H; y++) if (lum(W - 1, y) < 247) clipped.push(y)
if (clipped.length) {
  const cross = (y, fromLeft) => {
    if (fromLeft) { for (let x = 0; x < W - 1; x++) { const a = lum(x, y); const b = lum(x + 1, y); if (a >= 170 && b < 170) return x + (a - 170) / (a - b) } }
    else { for (let x = W - 1; x > 0; x--) { const a = lum(x, y); const b = lum(x - 1, y); if (a >= 170 && b < 170) return x - (a - 170) / (a - b) } }
    return null
  }
  const y0 = clipped[0]
  const y1 = clipped[clipped.length - 1]
  const pts = []
  for (const y of [...range(y0 - 160, y0 - 12, 4), ...range(y1 + 12, y1 + 160, 4)]) {
    if (y < 0 || y >= H) continue
    const l = cross(y, true); const r = cross(y, false)
    if (l != null && r != null) pts.push([y, (l + r) / 2])
  }
  const n = pts.length
  const my = pts.reduce((s, p) => s + p[0], 0) / n
  const mx = pts.reduce((s, p) => s + p[1], 0) / n
  const b = pts.reduce((s, p) => s + (p[0] - my) * (p[1] - mx), 0) / pts.reduce((s, p) => s + (p[0] - my) ** 2, 0)
  const a = mx - b * my
  const axis = (y) => a + b * y
  console.log(`right edge: ${clipped.length} clipped rows (${y0}-${y1}); axis x = ${a.toFixed(2)} + ${b.toFixed(5)}*y from ${n} rows`)

  const RX = 12 // rebuilt columns
  const sampleMirror = (xf, y, c) => {
    if (xf < 0) return bg[c]
    const x0 = Math.floor(xf); const t = xf - x0
    const v0 = getS(Math.min(W - 1, x0), y, c); const v1 = getS(Math.min(W - 1, x0 + 1), y, c)
    return v0 * (1 - t) + v1 * t
  }
  for (let y = Math.max(0, y0 - 16); y <= Math.min(H - 1, y1 + 16); y++) {
    const ax2 = 2 * axis(y)
    for (let c = 0; c < 3; c++) {
      const m0 = sampleMirror(ax2 - (W - 1), y, c)
      const d = getS(W - 1, y, c) - m0
      const depth = bg[c] - m0 // how far the joining mirrored pixel is from background
      for (let k = 1; k <= RX; k++) {
        const x = W - 1 + k
        const m = sampleMirror(ax2 - x, y, c)
        // the offset follows the mirrored edge's own darkness, so it is gone where that edge reaches
        // background: no soft tail is painted outside the ring
        const w = depth > 8 ? Math.max(0, Math.min(1, (bg[c] - m) / depth)) : 0
        setE(x, y, c, m + d * w)
      }
    }
  }
}

// ---------- 2. let the contact shadow fade out below the bottom border ----------
// Quadratic ease-out from the last real row to the background over N rows: its starting slope
// (2*(bg-v)/N) matches the slope the shadow already has, so there is no plateau and no step.
{
  const N = 18
  for (let x = -P; x < W + P; x++) {
    for (let c = 0; c < 3; c++) {
      const v0 = ext[((H - 1 + P) * EW + x + P) * 3 + c]
      for (let k = 1; k <= N + 4; k++) {
        const t = Math.min(1, k / N)
        setE(x, H - 1 + k, c, bg[c] + (v0 - bg[c]) * (1 - t) ** 2)
      }
    }
  }
}

// ---------- 3. flatten to pure white ----------
const curve = (v) => (v <= T0 ? v : v >= WP ? 255 : T0 + ((v - T0) * (255 - T0)) / (WP - T0))
const clean = Buffer.alloc(EW * EH * 3)
for (let i = 0; i < clean.length; i++) clean[i] = Math.max(0, Math.min(255, Math.round(curve(ext[i]))))

// bounding box of everything that is not pure white
const bbox = (buf, w, h, thr) => {
  let x0 = w; let y0 = h; let x1 = -1; let y1 = -1
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 3
    if (Math.min(buf[i], buf[i + 1], buf[i + 2]) < thr) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y }
  }
  return { x0, y0, x1, y1, w: x1 - x0 + 1, h: y1 - y0 + 1 }
}
const all = bbox(clean, EW, EH, 255)
const M = 8
const crop = { left: all.x0 - M, top: all.y0 - M, width: all.w + 2 * M, height: all.h + 2 * M }
await sharp(clean, { raw: { width: EW, height: EH, channels: 3 } })
  .extract(crop)
  .png({ compressionLevel: 9 })
  .toFile(OUT_CLEAN)
console.log(`product-clean.png ${crop.width}x${crop.height} (non-white bbox ${all.w}x${all.h})`)

// ---------- 4. main image (Merchant Center) ----------
const { data: cdata, info: cinfo } = await sharp(OUT_CLEAN).raw().toBuffer({ resolveWithObject: true })
const vis = bbox(cdata, cinfo.width, cinfo.height, 250) // what reads as product (+ the core of its shadow)
const scale = (CANVAS * FILL) / Math.max(vis.w, vis.h)
const rw = Math.round(cinfo.width * scale)
const rh = Math.round(cinfo.height * scale)
const resized = await sharp(OUT_CLEAN).resize(rw, rh, { kernel: 'lanczos3' }).raw().toBuffer()
const cxv = ((vis.x0 + vis.x1 + 1) / 2) * scale
const cyv = ((vis.y0 + vis.y1 + 1) / 2) * scale
const left = Math.round(CANVAS / 2 - cxv)
const top = Math.round(CANVAS / 2 - cyv)
const main = Buffer.alloc(CANVAS * CANVAS * 3, 255)
for (let y = 0; y < rh; y++) {
  const ty = y + top
  if (ty < 0 || ty >= CANVAS) continue
  for (let x = 0; x < rw; x++) {
    const tx = x + left
    if (tx < 0 || tx >= CANVAS) continue
    for (let c = 0; c < 3; c++) main[(ty * CANVAS + tx) * 3 + c] = resized[(y * rw + x) * 3 + c]
  }
}
await sharp(main, { raw: { width: CANVAS, height: CANVAS, channels: 3 } })
  .png({ compressionLevel: 9 })
  .toFile(OUT_MAIN)
console.log(`main: scale ${scale.toFixed(4)}, product ${Math.round(vis.w * scale)}x${Math.round(vis.h * scale)} px = ${((vis.w * scale) / CANVAS * 100).toFixed(1)}% x ${((vis.h * scale) / CANVAS * 100).toFixed(1)}% of the frame`)

// ---------- 5. feature card (HTML -> Chromium) ----------
const browser = await chromium.launch()
try {
  const ctx = await browser.newContext({ viewport: { width: CANVAS, height: CANVAS }, deviceScaleFactor: 1 })
  const page = await ctx.newPage()
  await page.goto(pathToFileURL(path.join(here, 'feature.html')).href)
  await page.evaluate(async () => { await document.fonts.ready; await Promise.all([...document.images].map((i) => i.decode())) })
  const fontsOk = await page.evaluate(() => ['800 100px Manrope', '600 100px Manrope', '700 100px Manrope'].map((f) => document.fonts.check(f, 'Magic Inner Tube 20 × 4.0')))
  if (fontsOk.includes(false)) throw new Error(`Manrope did not load: ${fontsOk}`)
  // layout guard: no text box may cross the product box, nothing may leave the canvas
  const boxes = await page.evaluate(() => {
    const r = (el) => { const b = el.getBoundingClientRect(); return { x0: b.left, y0: b.top, x1: b.right, y1: b.bottom } }
    return { product: r(document.querySelector('[data-product]')), text: [...document.querySelectorAll('[data-text]')].map((el) => ({ id: el.dataset.text, ...r(el), sw: el.scrollWidth, cw: el.clientWidth })) }
  })
  const hit = (a, b) => a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1
  for (const t of boxes.text) {
    if (hit(t, boxes.product)) throw new Error(`"${t.id}" overlaps the product box`)
    if (t.x0 < 0 || t.y0 < 0 || t.x1 > CANVAS || t.y1 > CANVAS) throw new Error(`"${t.id}" leaves the canvas`)
    if (t.sw > t.cw + 1) throw new Error(`"${t.id}" is clipped (${t.sw} > ${t.cw})`)
  }
  console.log('feature layout:', JSON.stringify(boxes))
  await page.screenshot({ path: OUT_FEATURE, type: 'png' })
} finally {
  await browser.close()
}

// ---------- 6. checks ----------
const sample = async (file, pts) => {
  const { data: d, info: i } = await sharp(file).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const meta = await sharp(file).metadata()
  console.log(`${path.basename(file)}: ${i.width}x${i.height}, ${meta.channels} channels, ${meta.space}`)
  for (const [name, x, y] of pts) { const k = (y * i.width + x) * 3; console.log(`  ${name.padEnd(16)} (${x},${y}) = ${d[k]},${d[k + 1]},${d[k + 2]}`) }
}
const s = (x, y) => [Math.round(x * scale + left), Math.round(y * scale + top)] // clean-crop coords -> main coords
const holeC = s((vis.x0 + vis.x1) / 2, (vis.y0 + vis.y1) / 2)
await sample(OUT_MAIN, [
  ['top-left', 0, 0], ['top-right', CANVAS - 1, 0], ['bottom-left', 0, CANVAS - 1], ['bottom-right', CANVAS - 1, CANVAS - 1],
  ['ring hole', ...holeC],
])

function range (a, b, step) { const r = []; for (let v = a; v <= b; v += step) r.push(v); return r }
