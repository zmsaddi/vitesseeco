// Magic Inner Tube campaign: the photographic pieces the template composites.
//
//   tube-ring.png        the tube cut-out with the small folded tube removed (the ring behind it rebuilt)
//   threat-nail.png      steel wire nail, point to the left
//   threat-rose.png      rose stem, thorns to the left
//   threat-goathead.png  one goathead burr (Tribulus terrestris), a horn to the left
//   threats.js           their sizes and anchors (the leftmost point: the tip that meets the shield)
//
// Every threat faces LEFT because the template draws each one in a frame whose -x axis points at the tube.
//
// The three sources in sources/ are AI-generated studio photographs on white (Figma generate_image,
// gpt-image-2.5-flare, generated for this campaign on 2026-12-03), not stock and not scraped.

import fs from 'node:fs/promises'
import path from 'node:path'
import sharp from 'sharp'

// ---------- the ring without the folded tube ----------
// The folded tube stands in front of the ring between about 28 and 60 degrees (0 = right, clockwise, from the
// ring centre). That wedge is replaced by the ring's own mirror image (180 - angle), sampled at the same
// fraction of the way from the inner edge to the outer edge, so the two edges line up although the hole is
// not exactly centred in the ring. A 6-degree feather blends it into the original on both sides.
export async function makeRing (src, out, P) {
  const { data, info } = await sharp(src).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const W = info.width; const H = info.height
  const cm = { x: (P.ox + P.ix) / 2, y: (P.oy + P.iy) / 2 }
  const rIn = (ux, uy) => P.iR + (P.ix - cm.x) * ux + (P.iy - cm.y) * uy // first order: the circle seen from cm
  const rOut = (ux, uy) => P.oR + (P.ox - cm.x) * ux + (P.oy - cm.y) * uy
  const A0 = 20; const A1 = 67; const F = 6
  // premultiplied bilinear sample
  const sample = (x, y) => {
    const x0 = Math.floor(x); const y0 = Math.floor(y); const fx = x - x0; const fy = y - y0
    const acc = [0, 0, 0, 0]
    for (const [dx, dy, w] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]]) {
      const xx = x0 + dx; const yy = y0 + dy
      if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue
      const i = (yy * W + xx) * 4; const a = data[i + 3] / 255
      acc[0] += data[i] * a * w; acc[1] += data[i + 1] * a * w; acc[2] += data[i + 2] * a * w; acc[3] += a * w
    }
    return acc
  }
  const outBuf = Buffer.from(data)
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const dx = x - cm.x; const dy = y - cm.y
      const th = (Math.atan2(dy, dx) * 180) / Math.PI
      const wgt = th >= A0 && th <= A1 ? 1 : th > A0 - F && th < A0 ? (th - (A0 - F)) / F : th > A1 && th < A1 + F ? (A1 + F - th) / F : 0
      if (wgt <= 0) continue
      const r = Math.hypot(dx, dy); const ux = dx / r; const uy = dy / r
      const t = (r - rIn(ux, uy)) / (rOut(ux, uy) - rIn(ux, uy))
      const sx = -ux; const sy = uy // the mirror direction, 180 - angle
      const rs = rIn(sx, sy) + t * (rOut(sx, sy) - rIn(sx, sy))
      const s = sample(cm.x + sx * rs, cm.y + sy * rs)
      const i = (y * W + x) * 4; const a0 = data[i + 3] / 255
      const pr = [data[i] * a0, data[i + 1] * a0, data[i + 2] * a0, a0]
      const m = [0, 1, 2, 3].map((k) => wgt * s[k] + (1 - wgt) * pr[k])
      const a = m[3]
      outBuf[i + 3] = Math.round(a * 255)
      for (let k = 0; k < 3; k++) outBuf[i + k] = a > 0.004 ? Math.max(0, Math.min(255, Math.round(m[k] / a))) : 0
    }
  }
  await sharp(outBuf, { raw: { width: W, height: H, channels: 4 } }).png({ compressionLevel: 9 }).toFile(out)
}

// ---------- a studio photo on white, cut out ----------
// Background: everything connected to the border whose three channels are all >= 246 (the generated white is
// 253-255). The two pixels next to it get an alpha from how far they are from white and their colour un-mixed
// from white, so no pale fringe is left on the dark scene. Only one connected object is kept (pick: 'largest',
// or 'centre' for the one whose centre is nearest the image centre).
async function cutoutWhite (src, { pick = 'largest' } = {}) {
  const { data, info } = await sharp(src).removeAlpha().raw().toBuffer({ resolveWithObject: true })
  const W = info.width; const H = info.height; const N = W * H
  const white = (i) => data[i * 3] >= 246 && data[i * 3 + 1] >= 246 && data[i * 3 + 2] >= 246
  const bg = new Uint8Array(N); const stack = []
  for (let x = 0; x < W; x++) for (const y of [0, H - 1]) { const i = y * W + x; if (!bg[i] && white(i)) { bg[i] = 1; stack.push(i) } }
  for (let y = 0; y < H; y++) for (const x of [0, W - 1]) { const i = y * W + x; if (!bg[i] && white(i)) { bg[i] = 1; stack.push(i) } }
  while (stack.length) {
    const i = stack.pop(); const x = i % W
    for (const j of [x > 0 ? i - 1 : -1, x < W - 1 ? i + 1 : -1, i - W, i + W]) if (j >= 0 && j < N && !bg[j] && white(j)) { bg[j] = 1; stack.push(j) }
  }
  // foreground components (8-connected), keep one
  const comp = new Int32Array(N).fill(-1); const comps = []
  for (let s = 0; s < N; s++) {
    if (bg[s] || comp[s] >= 0) continue
    const id = comps.length; let n = 0; let sx = 0; let sy = 0; comp[s] = id; const st = [s]
    while (st.length) {
      const i = st.pop(); const x = i % W; const y = (i - x) / W; n++; sx += x; sy += y
      for (let ddy = -1; ddy <= 1; ddy++) for (let ddx = -1; ddx <= 1; ddx++) {
        const xx = x + ddx; const yy = y + ddy
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue
        const j = yy * W + xx; if (!bg[j] && comp[j] < 0) { comp[j] = id; st.push(j) }
      }
    }
    comps.push({ id, n, cx: sx / n, cy: sy / n })
  }
  const big = comps.filter((c) => c.n > 2000)
  const keep = pick === 'centre'
    ? big.sort((a, b) => Math.hypot(a.cx - W / 2, a.cy - H / 2) - Math.hypot(b.cx - W / 2, b.cy - H / 2))[0]
    : big.sort((a, b) => b.n - a.n)[0]
  // distance to the background, in pixels (two-pass chamfer, good enough for a 2 px band)
  const d = new Float32Array(N)
  for (let i = 0; i < N; i++) d[i] = bg[i] ? 0 : 1e9
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) { const i = y * W + x; let v = d[i]; if (x > 0) v = Math.min(v, d[i - 1] + 1); if (y > 0) v = Math.min(v, d[i - W] + 1); d[i] = v }
  for (let y = H - 1; y >= 0; y--) for (let x = W - 1; x >= 0; x--) { const i = y * W + x; let v = d[i]; if (x < W - 1) v = Math.min(v, d[i + 1] + 1); if (y < H - 1) v = Math.min(v, d[i + W] + 1); d[i] = v }
  const rgba = Buffer.alloc(N * 4)
  for (let i = 0; i < N; i++) {
    if (bg[i] || comp[i] !== keep.id) continue
    const L = 0.299 * data[i * 3] + 0.587 * data[i * 3 + 1] + 0.114 * data[i * 3 + 2]
    const a = d[i] > 2 ? 1 : Math.max(0, Math.min(1, (254 - L) / (254 - 190)))
    for (let c = 0; c < 3; c++) rgba[i * 4 + c] = a > 0.02 ? Math.max(0, Math.min(255, Math.round((data[i * 3 + c] - (1 - a) * 254) / a))) : 0
    rgba[i * 4 + 3] = Math.round(a * 255)
  }
  return sharp(rgba, { raw: { width: W, height: H, channels: 4 } }).png()
}

// rotate (degrees, clockwise), trim to the object, scale its longest side to `size`, find the leftmost tip
async function finish (img, { rotate, size }, out) {
  let buf = await img.toBuffer()
  buf = await sharp(buf).rotate(rotate, { background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
  buf = await sharp(buf).trim({ threshold: 1, background: { r: 0, g: 0, b: 0, alpha: 0 } }).png().toBuffer()
  const m = await sharp(buf).metadata()
  const k = size / Math.max(m.width, m.height)
  const w = Math.round(m.width * k); const h = Math.round(m.height * k)
  const { data } = await sharp(buf).resize(w, h, { kernel: 'lanczos3' }).raw().toBuffer({ resolveWithObject: true })
  await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png({ compressionLevel: 9 }).toFile(out)
  let ax = -1; const ys = []
  for (let x = 0; x < w && ax < 0; x++) for (let y = 0; y < h; y++) if (data[(y * w + x) * 4 + 3] > 140) { ax = x; ys.push(y) }
  return { w, h, ax, ay: ys.reduce((s, v) => s + v, 0) / ys.length }
}

export async function makeThreats (dir) {
  const S = (f) => path.join(dir, 'sources', f)
  const O = (f) => path.join(dir, f)
  const meta = {
    // the nail lies point lower-left to head upper-right at about -22 degrees: turn it level, point left
    nail: { file: 'threat-nail.png', ...await finish(await cutoutWhite(S('gen-nail.png')), { rotate: 22.2, size: 340 }, O('threat-nail.png')) },
    // thorns point up and hook right: a quarter turn anticlockwise puts them on the left, facing the shield
    rose: { file: 'threat-rose.png', ...await finish(await cutoutWhite(S('gen-rose-stem.png')), { rotate: -90, size: 400 }, O('threat-rose.png')) },
    // the middle burr of three, horns up-left and up-right: turn its left horn to point left
    goathead: { file: 'threat-goathead.png', ...await finish(await cutoutWhite(S('gen-goatheads.png'), { pick: 'centre' }), { rotate: -56, size: 200 }, O('threat-goathead.png')) },
  }
  await fs.writeFile(O('threats.js'), `// written by threat-assets.mjs - sizes and tips of the threat cut-outs\nwindow.THREAT_ASSETS = ${JSON.stringify(meta, null, 2)}\n`)
  return meta
}
