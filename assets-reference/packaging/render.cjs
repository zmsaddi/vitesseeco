// Renders the previews to PNG and the print files to PDF.
//   node assets-reference/packaging/render.cjs      (from the repo root)
const { chromium } = require('@playwright/test')
const fs = require('fs')
const path = require('path')

const dir = __dirname

;(async () => {
  const browser = await chromium.launch()
  const page = await browser.newPage()
  // faces-*.svg are the input of assemble.cjs, not something to print or show flat.
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith('.svg') && !name.startsWith('faces-'))) {
    const svg = fs.readFileSync(path.join(dir, file), 'utf8')
    const [, w, h] = svg.match(/width="([\d.]+)mm" height="([\d.]+)mm"/)
    if (file.startsWith('apercu-')) {
      // A picture to look at: stretched to the viewport, 3 px per millimetre.
      const fluid = svg.replace(/width="[\d.]+mm" height="[\d.]+mm"/, 'style="display:block;width:100vw;height:100vh"')
      await page.setViewportSize({ width: Math.round(w * 3), height: Math.round(h * 3) })
      await page.setContent(`<html><body style="margin:0">${fluid}</body></html>`)
      await page.screenshot({ path: path.join(dir, file.replace('.svg', '.png')) })
    } else {
      // A print file: the SVG keeps its own millimetre size, so the artwork is
      // 1:1 and never stretched to a page the browser rounded to whole pixels.
      const fixed = svg.replace('<svg ', '<svg style="display:block" ')
      await page.setContent(`<html><body style="margin:0">${fixed}</body></html>`)
      await page.pdf({
        path: path.join(dir, file.replace('.svg', '.pdf')),
        width: `${w}mm`,
        height: `${h}mm`,
        printBackground: true,
        pageRanges: '1',
      })
    }
    console.log('rendered', file)
  }
  await browser.close()
})()
