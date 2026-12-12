/**
 * Bring EVERY product image — main and additional — up to Google's ≥500×500 px
 * recommendation.
 *
 * Merchant Center flags a product image below 500 px on its short side, and from
 * 31 Jan 2027 that becomes a disapproval, not a warning. A few of ours were just
 * under: a brackets shot (564×491), a display shot (600×459) and one bike's
 * seven portrait photos (474×1024), because the supplier files were that size.
 * There is no higher-resolution original to swap in, so this upscales the short
 * side to 512 px with a Lanczos filter (sharp), preserving the full composition:
 * no white bars, no crop. A single-digit-percent enlargement is imperceptible and
 * clears the requirement; a genuinely higher-resolution photo can replace it at
 * any time.
 *
 * Idempotent: it processes only images still below 500 px, so a second run is a
 * no-op once every image is large enough.
 *
 * `sharp` is not a cms/ dependency; Node resolves it from the repo-root
 * node_modules, where the web build already relies on it.
 *
 * Run from cms/:
 *   npx sanity exec scripts/upscale-undersized-product-images.mjs --with-user-token
 */
import { getCliClient } from 'sanity/cli'
import sharp from 'sharp'

const client = getCliClient({ apiVersion: '2024-01-01' })
const MIN = 500
const TARGET_SHORT = 512

// Each product that still has an under-500 image, with those images keyed.
const products = await client.fetch(
  `*[_type == "product" && count(images[defined(asset) &&
      (asset->metadata.dimensions.width < ${MIN} || asset->metadata.dimensions.height < ${MIN})]) > 0]{
      _id, "slug": slug.current,
      "imgs": images[defined(asset) &&
        (asset->metadata.dimensions.width < ${MIN} || asset->metadata.dimensions.height < ${MIN})]{
          "key": _key, "url": asset->url,
          "w": asset->metadata.dimensions.width, "h": asset->metadata.dimensions.height
        }
    }`
)

const images = products.flatMap((product) =>
  product.imgs.map((img) => ({ productId: product._id, slug: product.slug, ...img }))
)

if (images.length === 0) {
  console.log('Every product image is already ≥500 px — nothing to do.')
  process.exit(0)
}

let fixed = 0
for (const image of images) {
  if (!image.key) {
    console.error(`⚠️  ${image.slug}: an image has no _key — skipped (patch would be unsafe)`)
    continue
  }
  const response = await fetch(image.url)
  if (!response.ok) {
    console.error(`⚠️  ${image.slug}: could not download image (${response.status}) — skipped`)
    continue
  }
  const input = Buffer.from(await response.arrayBuffer())
  const scale = TARGET_SHORT / Math.min(image.w, image.h)
  const width = Math.round(image.w * scale)
  const height = Math.round(image.h * scale)

  const output = await sharp(input)
    .resize(width, height, { kernel: 'lanczos3' })
    .webp({ quality: 90 })
    .toBuffer()

  const asset = await client.assets.upload('image', output, {
    filename: `${image.slug}-${width}x${height}.webp`,
    contentType: 'image/webp',
  })

  await client
    .patch(image.productId)
    .set({ [`images[_key=="${image.key}"].asset`]: { _type: 'reference', _ref: asset._id } })
    .commit()

  fixed += 1
  console.log(`✅ ${image.slug}: ${image.w}×${image.h} → ${width}×${height}  (${asset._id})`)
}

console.log(`\nUpscaled ${fixed} image(s).`)
