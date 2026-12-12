/**
 * Shipping carton artwork — reverse-tuck box, 150 × 120 × 150 mm (L × W × H).
 *
 *   node assets-reference/packaging/build-carton.mjs      (from the repo root)
 *
 * Writes, next to this file, one SVG per variant in millimetres at 1:1:
 *   carton-150x120x150-kraft.svg   one ink (Forest) on kraft board
 *   carton-150x120x150-blanc.svg   the same ink on white board
 *   carton-150x120x150-foret.svg   Forest flood, wheat ink
 *
 * TWO RULES FROM THE OWNER (2026-11-21):
 *  - The box travels by carrier, so NOTHING on it says what is inside. No
 *    "vélo électrique", no "pièces", no product words at all — a parcel that
 *    names its contents invites theft. Only the name, the address and a thanks.
 *  - One face stays clear for the carrier's label.
 *
 * Everything is drawn from the same ingredients as the brand kit
 * (scripts/build-brand-kit.mjs): the stag path, the bolt, and Manrope outlined
 * to paths, so a print shop needs no font.
 *
 * THE DIELINE HERE IS A DRAWING, NOT A TOOL. It is a standard reverse-tuck
 * layout at the stated size so the artwork can be placed and judged; the
 * print shop's own dieline replaces the "dieline" group before printing —
 * flap shapes and glue allowances differ from one maker to the next.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import opentype from 'opentype.js'

const OUT = dirname(fileURLToPath(import.meta.url))

const P = {
  forest: '#054239',
  wheatLight: '#edebe0',
  wheatMid: '#b9a779',
}

// ── ingredients ──────────────────────────────────────────────────────────────
const stagSvg = readFileSync('public/brand/stag-symbol.svg', 'utf8')
const STAG_D = stagSvg.match(/ d="([^"]+)"/)[1]
const [, , SW, SH] = stagSvg.match(/viewBox="([^"]+)"/)[1].split(' ').map(Number)
const BOLT_D = 'M46 0 L0 62 h20 L8 118 56 44 H34 Z' // drawn in a 64 × 126 box

const loadFont = (weight) =>
  opentype.parse(
    readFileSync(`node_modules/@fontsource/manrope/files/manrope-latin-${weight}-normal.woff`).buffer.slice(0)
  )
const FONTS = { 500: loadFont(500), 600: loadFont(600), 700: loadFont(700), 800: loadFont(800) }

/** Three decimals, and never exponent notation — an SVG path parser stops at "7e-15". */
const fx = (n) => (Math.abs(n) < 1e-6 ? '0' : n.toFixed(3).replace(/\.?0+$/, ''))
const pathData = (path) =>
  path.commands
    .map((c) =>
      c.type === 'M' ? `M${fx(c.x)} ${fx(c.y)}`
      : c.type === 'L' ? `L${fx(c.x)} ${fx(c.y)}`
      : c.type === 'C' ? `C${fx(c.x1)} ${fx(c.y1)} ${fx(c.x2)} ${fx(c.y2)} ${fx(c.x)} ${fx(c.y)}`
      : c.type === 'Q' ? `Q${fx(c.x1)} ${fx(c.y1)} ${fx(c.x)} ${fx(c.y)}`
      : 'Z')
    .join('')

/** Width of a line of text in mm, with optional tracking between glyphs. */
function measure(str, size, weight, tracking = 0) {
  const font = FONTS[weight]
  if (tracking === 0) return font.getAdvanceWidth(str, size)
  return [...str].reduce((w, ch) => w + font.getAdvanceWidth(ch, size) + tracking, -tracking)
}

/** A line of text as outlined paths. anchor: start | middle | end. */
function text(str, { x, y, size, weight = 600, fill, anchor = 'start', tracking = 0 }) {
  const font = FONTS[weight]
  const w = measure(str, size, weight, tracking)
  let cx = anchor === 'middle' ? x - w / 2 : anchor === 'end' ? x - w : x
  if (tracking === 0) return `<path fill="${fill}" d="${pathData(font.getPath(str, cx, y, size))}"/>`
  let d = ''
  for (const ch of [...str]) {
    d += pathData(font.getPath(ch, cx, y, size))
    cx += font.getAdvanceWidth(ch, size) + tracking
  }
  return `<path fill="${fill}" d="${d}"/>`
}

const stag = (x, y, h, fill) =>
  `<g transform="translate(${fx(x)} ${fx(y)}) scale(${(h / SH).toFixed(6)})"><path fill-rule="evenodd" fill="${fill}" d="${STAG_D}"/></g>`
const stagW = (h) => h * (SW / SH)

/** "Vitesse ⚡ Eco" on one baseline, centred on cx. Returns the markup and its width. */
function wordmark(cx, baseline, fs, { vitesse, eco, bolt }) {
  const wV = measure('Vitesse', fs, 800)
  const wE = measure('Eco', fs, 800)
  const boltH = fs * 0.8
  const boltW = boltH * (64 / 126)
  const gapL = fs * 0.27 // the bolt leans left, so its left gap is drawn wider
  const gapR = fs * 0.17
  const total = wV + gapL + boltW + gapR + wE
  let x = cx - total / 2
  const parts = [text('Vitesse', { x, y: baseline, size: fs, weight: 800, fill: vitesse })]
  x += wV + gapL
  parts.push(
    `<g transform="translate(${fx(x)} ${fx(baseline + fs * 0.02 - boltH)}) scale(${(boltH / 126).toFixed(5)})"><path d="${BOLT_D}" fill="${bolt}" transform="skewX(-6)" transform-origin="28 59"/></g>`
  )
  x += boltW + gapR
  parts.push(text('Eco', { x, y: baseline, size: fs, weight: 800, fill: eco }))
  return { body: parts.join(''), w: total }
}

// ── geometry, in mm ──────────────────────────────────────────────────────────
const L = 150 // front and back panels
const W = 120 // side panels, and the depth of the lids
const H = 150
const M = 10 // paper margin around the flat
const GLUE = 15
const TUCK = 18
const DUST = 60
const LABEL_W = 100 // a standard 100 × 150 mm carrier label, standing upright

const X1 = M + GLUE // back panel
const X2 = X1 + L // side A
const X3 = X2 + W // front panel
const X4 = X3 + L // side B
const X5 = X4 + W
const YT = M // top of the top tuck
const YL = YT + TUCK // top lid
const Y1 = YL + W // body top
const Y2 = Y1 + H // body bottom
const YB = Y2 + W // bottom lid end
const YE = YB + TUCK
const PAGE_W = X5 + M
const PAGE_H = YE + M

/**
 * Flap outlines as path segments from (xa, yHinge) to (xb, yHinge), drawn in
 * either direction so the same code yields both the knife lines and one closed
 * outline of the whole blank. dir -1 = the flap goes up from its hinge, +1 = down.
 */
const lidSeg = (xa, xb, yHinge, dir) => {
  const s = Math.sign(xb - xa)
  const yLid = yHinge + dir * W
  const yTuck = yLid + dir * TUCK
  return `L${xa} ${yHinge}V${yLid}L${xa + 2 * s} ${yLid}Q${xa + 2 * s} ${yTuck} ${xa + 14 * s} ${yTuck}H${xb - 14 * s}Q${xb - 2 * s} ${yTuck} ${xb - 2 * s} ${yLid}L${xb} ${yLid}V${yHinge}`
}
const dustSeg = (xa, xb, yHinge, dir) => {
  const s = Math.sign(xb - xa)
  const yEnd = yHinge + dir * DUST
  const yShoulder = yEnd - dir * 8
  return `L${xa} ${yHinge}L${xa + 4 * s} ${yShoulder}Q${xa + 5 * s} ${yEnd} ${xa + 13 * s} ${yEnd}H${xb - 13 * s}Q${xb - 5 * s} ${yEnd} ${xb - 4 * s} ${yShoulder}L${xb} ${yHinge}`
}
const lid = (...a) => 'M' + lidSeg(...a).slice(1)
const dust = (...a) => 'M' + dustSeg(...a).slice(1)

/** The whole blank as one closed shape, clockwise from the back panel's top-left corner. */
const OUTLINE =
  'M' + lidSeg(X1, X2, Y1, -1).slice(1) +
  dustSeg(X2, X3, Y1, -1) +
  `H${X4}` +
  dustSeg(X4, X5, Y1, -1) +
  `V${Y2}` +
  dustSeg(X5, X4, Y2, 1) +
  lidSeg(X4, X3, Y2, 1) +
  dustSeg(X3, X2, Y2, 1) +
  `H${X1}L${M} ${Y2 - 5}V${Y1 + 5}Z`

const CUT = [
  lid(X1, X2, Y1, -1),
  dust(X2, X3, Y1, -1),
  `M${X3} ${Y1}H${X4}`,
  dust(X4, X5, Y1, -1),
  `M${X5} ${Y1}V${Y2}`,
  dust(X4, X5, Y2, 1),
  lid(X3, X4, Y2, 1),
  dust(X2, X3, Y2, 1),
  `M${X2} ${Y2}H${X1}`,
  `M${X1} ${Y2}L${M} ${Y2 - 5}V${Y1 + 5}L${X1} ${Y1}`,
].join('')

const CREASE = [
  `M${X1} ${Y1}V${Y2}`, `M${X2} ${Y1}V${Y2}`, `M${X3} ${Y1}V${Y2}`, `M${X4} ${Y1}V${Y2}`,
  `M${X1} ${Y1}H${X3}`, `M${X4} ${Y1}H${X5}`,
  `M${X2} ${Y2}H${X5}`,
  `M${X1 + 2} ${YL}H${X2 - 2}`, `M${X3 + 2} ${YB}H${X4 - 2}`,
].join('')

/**
 * Where a flood is printed: the faces someone can see once the box is closed —
 * the four sides, the top and the underside — and no further. The flaps that
 * fold inside (dust flaps, tuck flaps, glue flap) stay bare board; the colour
 * only runs TURN mm past each crease onto them, so no bare edge shows at a fold,
 * and BLEED mm past each cut.
 */
const BLEED = 3
const TURN = 8
const floodRects = [
  [X1 - BLEED, Y1 - TURN, X5 - X1 + BLEED * 2, H + TURN * 2], // the four sides, turning onto the dust flaps
  [X1 - BLEED, YL - TURN, L + BLEED * 2, W + TURN], // the top, turning onto its tuck flap
  [X3 - BLEED, Y2, L + BLEED * 2, W + TURN], // the underside, turning onto its tuck flap
]

// ── artwork ──────────────────────────────────────────────────────────────────
function artwork(ink) {
  const { main, accent, soft } = ink
  const out = []
  const rule = (cx, y) => `<rect x="${cx - 9}" y="${y}" width="18" height="0.7" fill="${accent}"/>`

  // FRONT — the mark, large, and nothing competing with it.
  {
    const cx = X3 + L / 2
    const stagH = 70
    out.push(stag(cx - stagW(stagH) / 2, Y1 + 17, stagH, accent))
    out.push(wordmark(cx, Y1 + 112, 17.5, { vitesse: main, eco: main, bolt: accent }).body)
    out.push(rule(cx, Y1 + 122))
    out.push(text('vitesse-eco.fr', { x: cx, y: Y1 + 134, size: 5.4, weight: 700, fill: main, anchor: 'middle' }))
  }

  // BACK — nothing is printed here. It is the carrier's face: a 100 × 150 mm
  // label stands upright on it and takes its full height, so anything printed
  // would be ink nobody ever sees. Where the label goes is shown in the notes
  // layer and in the previews, not on the board.

  // SIDE A — the address, large, and the thanks.
  {
    const cx = X2 + W / 2
    const stagH = 34
    out.push(stag(cx - stagW(stagH) / 2, Y1 + 24, stagH, accent))
    out.push(text('vitesse-eco.fr', { x: cx, y: Y1 + 80, size: 11.2, weight: 800, fill: main, anchor: 'middle' }))
    out.push(rule(cx, Y1 + 90))
    out.push(text('Merci pour votre commande.', { x: cx, y: Y1 + 106, size: 4.7, weight: 700, fill: main, anchor: 'middle' }))
    out.push(text('Préparée à Poitiers, par nos soins.', { x: cx, y: Y1 + 113.5, size: 3.8, weight: 500, fill: main, anchor: 'middle' }))
  }

  // SIDE B — who to ask, and two blank lines for the packer. Nothing here names a product.
  {
    const x = X4 + 12
    const right = X5 - 12
    out.push(text('Une question ?', { x, y: Y1 + 28, size: 9.2, weight: 800, fill: main }))
    out.push(text('Écrivez-nous sur WhatsApp,', { x, y: Y1 + 38.5, size: 4.1, weight: 500, fill: main }))
    out.push(text('nous répondons vite.', { x, y: Y1 + 44.7, size: 4.1, weight: 500, fill: main }))

    // Filled in by hand or covered by a small sticker at packing.
    const by = Y1 + 56
    out.push(`<rect x="${x}" y="${by}" width="${right - x}" height="38" rx="3" fill="none" stroke="${main}" stroke-width="0.45"/>`)
    out.push(text('COMMANDE', { x: x + 5, y: by + 8, size: 2.9, weight: 700, fill: soft, tracking: 0.6 }))
    out.push(`<rect x="${x + 5}" y="${by + 15.2}" width="${right - x - 10}" height="0.3" fill="${soft}"/>`)
    out.push(text('RÉFÉRENCE', { x: x + 5, y: by + 23.5, size: 2.9, weight: 700, fill: soft, tracking: 0.6 }))
    out.push(`<rect x="${x + 5}" y="${by + 31}" width="${right - x - 10}" height="0.3" fill="${soft}"/>`)

    out.push(`<rect x="${x}" y="${Y1 + 108}" width="${right - x}" height="0.3" fill="${soft}"/>`)
    out.push(text('+33 7 45 83 00 49', { x, y: Y1 + 118, size: 5.2, weight: 800, fill: main }))
    out.push(text('contact@vitesse-eco.fr', { x, y: Y1 + 126, size: 3.9, weight: 600, fill: main }))
    out.push(text('32 Rue du Faubourg du Pont Neuf', { x, y: Y1 + 134, size: 3.1, weight: 500, fill: soft }))
    out.push(text('86000 Poitiers · France', { x, y: Y1 + 139, size: 3.1, weight: 500, fill: soft }))
  }

  // TOP LID — read from the front once closed, so it is drawn turned around here.
  {
    const cx = X1 + L / 2
    const cy = YL + W / 2
    const fs = 13
    const stagH = fs * 1.5
    const gap = fs * 0.3
    const markW = wordmark(0, 0, fs, { vitesse: main, eco: main, bolt: accent }).w
    const left = -(stagW(stagH) + gap + markW) / 2
    const lockup =
      stag(left, -stagH * 0.5 - fs * 0.08, stagH, accent) +
      wordmark(left + stagW(stagH) + gap + markW / 2, fs * 0.36, fs, { vitesse: main, eco: main, bolt: accent }).body
    out.push(`<g transform="translate(${cx} ${cy}) rotate(180)">${lockup}${text('vitesse-eco.fr', { x: 0, y: 26, size: 4.4, weight: 600, fill: soft, anchor: 'middle', tracking: 0.3 })}</g>`)
  }

  return out.join('')
}

// ── the non-printing layers ──────────────────────────────────────────────────
const NOTE = '#c026d3'
const dielineLayer =
  `<g id="dieline" fill="none" stroke-linecap="round" stroke-linejoin="round">` +
  `<path d="${CUT}" stroke="#1d4ed8" stroke-width="0.3"/>` +
  `<path d="${CREASE}" stroke="#dc2626" stroke-width="0.3" stroke-dasharray="1.6 1.2"/>` +
  `</g>`

/**
 * Notes for the print shop, which reads Arabic (owner, 2026-11-21). They are
 * live text, not outlines: Arabic needs shaping, which the outliner used for
 * the artwork does not do, and a guide layer has no reason to be outlined.
 */
function notesLayer() {
  const out = []
  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;')
  const tag = (label, x, y, size = 3) =>
    `<text x="${x}" y="${y}" font-family="Tahoma, Arial, sans-serif" font-size="${size}" font-weight="700" fill="${NOTE}" text-anchor="middle" direction="rtl">${esc(label)}</text>`
  // The owner's rule for the print shop's copy (2026-11-21): a reserved area is
  // named "empty space" and nothing more. What it is for — the carrier's label
  // on the back, the sorting mark at the foot of side A — is our business, said
  // in this file's comments and never in what the printer reads.
  out.push(tag('الظهر · مساحة فارغة', X1 + L / 2, Y1 + H / 2 - 3.5))
  out.push(tag('بلا أي طباعة', X1 + L / 2, Y1 + H / 2 + 3.5))
  out.push(tag('الجانب أ · 120 × 150 مم', X2 + W / 2, Y1 + 6))
  out.push(tag('الواجهة · 150 × 150 مم', X3 + L / 2, Y1 + 6))
  out.push(tag('الجانب ب · 120 × 150 مم', X4 + W / 2, Y1 + 6))
  out.push(tag('الغطاء العلوي · الرسم مقلوب هنا ليُقرأ من جهة الواجهة بعد الطيّ', X1 + L / 2, YL + 7))
  out.push(tag('القاعدة · بلا طباعة', X3 + L / 2, Y2 + W / 2))
  out.push(tag('لصق', M + GLUE / 2, Y1 + H / 2, 2.6))
  // For us: this is where the French sorting mark (Triman / Info-tri) goes. It is
  // mandatory on household packaging sold in France, its official artwork comes
  // from the eco-organisation the company adheres to, and it sits on a face
  // that stays visible. For the printer it is an empty space.
  const tw = 86
  const th = 24
  const tx = X2 + (W - tw) / 2
  const ty = Y1 + 121
  out.push(`<rect x="${tx}" y="${ty}" width="${tw}" height="${th}" rx="2" fill="none" stroke="${NOTE}" stroke-width="0.3" stroke-dasharray="1.5 1.2"/>`)
  out.push(tag('مساحة فارغة · بلا طباعة', tx + tw / 2, ty + 10))
  out.push(tag('86 × 24 مم', tx + tw / 2, ty + 17))
  out.push(tag('قالب القصّ إرشادي: علبة بلسانين متعاكسين 150 × 120 × 150 مم. قالب المطبعة يحل محل هذه الطبقة قبل الطباعة. الأزرق قصّ · الأحمر المتقطع طيّ · البنفسجي ملاحظات لا تُطبع.', PAGE_W / 2, YE + 6))
  return `<g id="notes">${out.join('')}</g>`
}

// ── the three variants ───────────────────────────────────────────────────────
const CLAIR = { main: P.forest, accent: P.forest, soft: P.forest }
const VARIANTS = {
  kraft: { title: 'Kraft — une encre Forest sur carton kraft', flood: null, board: '#c9a77c', ink: CLAIR },
  blanc: { title: 'Blanc — une encre Forest sur carton blanc', flood: null, board: '#ffffff', ink: CLAIR },
  foret: { title: 'Forêt — aplat Forest, encre blé', flood: P.forest, board: '#ffffff', ink: { main: P.wheatLight, accent: P.wheatMid, soft: P.wheatMid } },
}

for (const [name, variant] of Object.entries(VARIANTS)) {
  const open = `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE_W}mm" height="${PAGE_H}mm" viewBox="0 0 ${PAGE_W} ${PAGE_H}">`
  const art = `<g id="artwork">${artwork(variant.ink)}</g>`

  // The print file: artwork, with the dieline and the notes as their own groups.
  const flood = variant.flood
    ? `<g id="flood" fill="${variant.flood}">${floodRects.map(([x, y, w, h]) => `<rect x="${x}" y="${y}" width="${w}" height="${h}"/>`).join('')}</g>`
    : ''
  const print =
    open +
    `<title>Vitesse Eco — carton 150 × 120 × 150 mm — ${variant.title}</title>` +
    flood + art + dielineLayer + notesLayer() +
    `</svg>`
  writeFileSync(join(OUT, `carton-150x120x150-${name}.svg`), print)

  // The previews: the same artwork on a drawn board, for looking at, not printing.
  // The flood is clipped to the blank, so the bare flaps show as they will be.
  const board =
    `<defs><clipPath id="blank"><path d="${OUTLINE}"/></clipPath></defs>` +
    `<path d="${OUTLINE}" fill="${variant.board}"/>` +
    (flood ? `<g clip-path="url(#blank)">${flood}</g>` : '')
  // A stand-in for the carrier's label, where it will be stuck.
  const lx = X1 + (L - LABEL_W) / 2
  const bars = Array.from({ length: 34 }, (_, i) => `<rect x="${lx + 14 + i * 2.1}" y="${Y1 + 96}" width="${i % 3 === 0 ? 1.3 : 0.7}" height="26" fill="#1f2937"/>`).join('')
  const label =
    `<g id="label-mock"><rect x="${lx}" y="${Y1}" width="${LABEL_W}" height="${H}" fill="#ffffff" stroke="#9ca3af" stroke-width="0.4"/>` +
    `<rect x="${lx + 8}" y="${Y1 + 10}" width="46" height="5" fill="#9ca3af"/><rect x="${lx + 8}" y="${Y1 + 20}" width="70" height="3" fill="#d1d5db"/>` +
    `<rect x="${lx + 8}" y="${Y1 + 27}" width="58" height="3" fill="#d1d5db"/><rect x="${lx + 8}" y="${Y1 + 34}" width="64" height="3" fill="#d1d5db"/>` +
    `<rect x="${lx + 8}" y="${Y1 + 50}" width="84" height="0.5" fill="#9ca3af"/>` +
    `<rect x="${lx + 8}" y="${Y1 + 60}" width="52" height="7" fill="#374151"/><rect x="${lx + 8}" y="${Y1 + 73}" width="76" height="3" fill="#d1d5db"/>` +
    bars + `</g>`

  const flat =
    open +
    `<rect width="${PAGE_W}" height="${PAGE_H}" fill="#e7e5e4"/>` +
    `<path d="${OUTLINE}" fill="#000" opacity="0.10" transform="translate(1.2 1.6)"/>` +
    board + art +
    `<g opacity="0.55">${dielineLayer}</g>` +
    `</svg>`
  writeFileSync(join(OUT, `apercu-${name}.svg`), flat)

  // The same board without the dieline and with the label on, cut into faces by
  // assemble.cjs to show the box folded.
  writeFileSync(join(OUT, `faces-${name}.svg`), open + board + art + label + `</svg>`)

  console.log(`${name.padEnd(6)} carton-150x120x150-${name}.svg  ${(print.length / 1024).toFixed(0)} KB  ${PAGE_W} × ${PAGE_H} mm`)
}
