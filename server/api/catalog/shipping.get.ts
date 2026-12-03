/**
 * Delivery options for a destination.
 *
 * Only methods that will actually be accepted at checkout are returned. Quoting
 * one the order endpoint later refuses walks the customer to the payment step
 * before failing — which is what the previous build did for every German and
 * Spanish address, by falling back to the French methods.
 */
import { z } from 'zod'
import { defineRoute } from '../../security/handler'
import { basketClassFor, getProductsByIds, shippingMethodsFor } from '../../catalog'
import { LIMITS, countrySchema, localeSchema, postalCodeSchema, productIdSchema } from '../../../shared/schemas'
import { toDecimalString } from '../../../shared/money'
import type { LocaleCode } from '../../../shared/locales'

export default defineRoute({
  access: 'public',
  rateLimit: 'lookup',
  query: z
    .object({
      country: countrySchema,
      postalCode: postalCodeSchema.optional(),
      locale: localeSchema.default('fr'),
      /**
       * The ids of the basket being quoted, comma-separated. Only ids: whether
       * each is a parcel is read from the catalogue, and pricing re-checks the
       * method against the same basket before anything is charged. Absent, the
       * basket is treated as bulky — the methods every earlier client was shown.
       */
      products: z
        .string()
        .max(2_000)
        .transform((value) => [...new Set(value.split(',').map((id) => id.trim()).filter(Boolean))])
        .pipe(z.array(productIdSchema).max(LIMITS.MAX_CART_LINES))
        .optional(),
    })
    .strict(),
  handler: async ({ query, market }) => {
    const ids = query.products ?? []
    const basketClass =
      ids.length > 0
        ? basketClassFor(await getProductsByIds(ids, query.locale as LocaleCode, market), ids)
        : undefined
    const methods = await shippingMethodsFor(
      { country: query.country, ...(query.postalCode ? { postalCode: query.postalCode } : {}) },
      query.locale as LocaleCode,
      basketClass
    )

    // Cents stay server-side; the wire carries a decimal string the client
    // formats per locale, so no float ever round-trips through JSON.
    return {
      methods: methods.map((method) => ({
        code: method.code,
        name: method.name,
        description: method.description,
        price: toDecimalString(method.price),
        priceCents: method.price,
        freeAbove: method.freeAbove === null ? null : toDecimalString(method.freeAbove),
        estimatedDays: method.estimatedDays,
        // Lets checkout withhold cash on delivery from a parcel sent by post;
        // the server refuses it again whatever the browser shows.
        shippingClass: method.shippingClass,
      })),
    }
  },
})
