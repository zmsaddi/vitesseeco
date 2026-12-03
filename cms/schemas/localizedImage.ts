import { defineType } from 'sanity'

/**
 * One image per language — for pictures that carry words.
 *
 * A campaign visual with "Protégez-vous des crevaisons" written on it is a
 * French picture; showing it on the Dutch page puts French in front of a Dutch
 * customer. Each language gets its own file, and a language left empty shows
 * no campaign image at all rather than another language's.
 */
const languages = [
  { name: 'fr', title: '🇫🇷 FR' },
  { name: 'en', title: '🇬🇧 EN' },
  { name: 'nl', title: '🇳🇱 NL' },
  { name: 'de', title: '🇩🇪 DE (+ AT)' },
  { name: 'es', title: '🇪🇸 ES' },
  { name: 'ar', title: '🇸🇦 AR' },
]

export default defineType({
  name: 'localizedImage',
  title: 'صورة لكل لغة',
  type: 'object',
  options: { collapsible: true, collapsed: false },
  fields: languages.map(({ name, title }) => ({
    name,
    title,
    type: 'image',
    options: { hotspot: true },
    fields: [{ name: 'altText', title: 'نص بديل (Alt)', type: 'string' }],
  })),
})
