// Shows the box FOLDED, two views per variant, so every face can be checked
// where it will really sit: which are seen, which way up, and what the label covers.
//   node assets-reference/packaging/assemble.cjs      (from the repo root, after build-carton.mjs)
//
// The folding is the reverse-tuck's own: the top lid hinges on the back panel,
// so it lands on top turned half a turn from how it lies in the flat; panel
// order around the box is back → side A → front → side B.
const { chromium } = require('@playwright/test')
const fs = require('fs')
const path = require('path')

const dir = __dirname
// The same numbers as build-carton.mjs, in mm.
const L = 150, W = 120, H = 150, M = 10, GLUE = 15, TUCK = 18
const X1 = M + GLUE, X2 = X1 + L, X3 = X2 + W, X4 = X3 + L
const YL = M + TUCK, Y1 = YL + W, Y2 = Y1 + H

const S = 3 // px per mm
const face = (svg, x, y, w, h, transform, extra = '') => {
  const cropped = svg.replace(/width="[\d.]+mm" height="[\d.]+mm" viewBox="[^"]+"/, `width="${w * S}" height="${h * S}" viewBox="${x} ${y} ${w} ${h}"`)
  return `<div class="face" style="width:${w * S}px;height:${h * S}px;margin:${(-h * S) / 2}px 0 0 ${(-w * S) / 2}px;transform:${transform}">${extra ? cropped.replace('<svg ', `<svg style="${extra}" `) : cropped}</div>`
}

function box(svg, view) {
  const faces = [
    face(svg, X3, Y1, L, H, `translateZ(${(W / 2) * S}px)`), // front
    face(svg, X1, Y1, L, H, `rotateY(180deg) translateZ(${(W / 2) * S}px)`), // back
    face(svg, X4, Y1, W, H, `rotateY(90deg) translateZ(${(L / 2) * S}px)`), // side B, to the right of the front
    face(svg, X2, Y1, W, H, `rotateY(-90deg) translateZ(${(L / 2) * S}px)`), // side A, to its left
    // The lid hinges on the back: once folded over, what was its hinge edge in
    // the flat lies at the back of the top, so the flat artwork is turned half a turn.
    face(svg, X1, YL, L, W, `rotateX(90deg) translateZ(${(H / 2) * S}px)`, 'transform:rotate(180deg)'),
  ]
  return `<div class="scene"><div class="box" style="transform:${view}">${faces.join('')}</div></div>`
}

;(async () => {
  const browser = await chromium.launch()
  const page = await browser.newPage({ viewport: { width: 1500, height: 760 } })
  for (const file of fs.readdirSync(dir).filter((n) => /^faces-.*\.svg$/.test(n))) {
    const name = file.replace(/^faces-|\.svg$/g, '')
    const withLabel = fs.readFileSync(path.join(dir, file), 'utf8')
    // Two pictures: ours, with a stand-in label on the back, and the print
    // shop's, where the back is simply empty — its copy never says what a
    // reserved area is for.
    const empty = withLabel.replace(/<g id="label-mock">.*?<\/g>/s, '')
    if (empty === withLabel) throw new Error(`${file}: no label stand-in to remove`)
    for (const [svg, suffix, backCaption] of [
      [withLabel, '', 'الظهر (ملصق شركة الشحن) · الجانب أ · الغطاء'],
      [empty, '-vide', 'الظهر (مساحة فارغة) · الجانب أ · الغطاء'],
    ]) {
    await page.setContent(`<html><head><style>
      body{margin:0;background:#e7e5e4;display:flex;height:100vh;font-family:Tahoma,Arial,sans-serif}
      .cell{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center}
      .cap{color:#57534e;font-size:20px;margin-top:8px}
      .scene{width:700px;height:640px;perspective:2600px;position:relative}
      .box{position:absolute;left:50%;top:52%;transform-style:preserve-3d}
      .face{position:absolute;left:0;top:0;backface-visibility:hidden;box-shadow:inset 0 0 0 1px rgba(0,0,0,.18)}
      .face svg{display:block}
    </style></head><body>
      <div class="cell"><div class="cap" dir="rtl">الواجهة · الجانب ب · الغطاء</div>${box(svg, 'rotateX(-24deg) rotateY(-34deg)')}</div>
      <div class="cell"><div class="cap" dir="rtl">${backCaption}</div>${box(svg, 'rotateX(-24deg) rotateY(146deg)')}</div>
    </body></html>`)
    await page.screenshot({ path: path.join(dir, `monte-${name}${suffix}.png`) })
    }
    console.log('assembled', name)
  }
  await browser.close()
})()
