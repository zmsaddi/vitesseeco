import product from './product'
import category from './category'
import brand from './brand'
import homePage from './homePage'
import aboutPage from './aboutPage'
import contactPage from './contactPage'
import legalPages from './legalPages'
import promoCode from './promoCode'
import testimonial from './testimonial'
import siteSettings from './siteSettings'
import shippingMethod from './shippingMethod'
import order from './order'
import contactMessage from './contactMessage'
import paymentMethod from './paymentMethod'
import faq from './faq'
import article from './article'
import landingPage from './landingPage'
import localizedString from './localizedString'
import localizedText from './localizedText'
import localizedImage from './localizedImage'
import seoFields from './seoFields'

export const schemaTypes = [
  // Object types (must be first)
  localizedString,
  localizedText,
  localizedImage,
  seoFields,

  // Documents
  product,
  category,
  brand,
  promoCode,
  testimonial,
  shippingMethod,
  order,
  paymentMethod,
  contactMessage,
  faq,
  article,
  landingPage,

  // Singletons (pages)
  homePage,
  aboutPage,
  contactPage,
  legalPages,
  siteSettings,
]
