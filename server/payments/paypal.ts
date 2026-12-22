/**
 * PayPal — a TEMPORARY direct integration, not a fourth way of thinking.
 *
 * Stripe already carries PayPal as one of its dynamic payment methods; that is
 * the destination. This module exists only because Stripe's PayPal activation
 * is sitting in a review queue and the shop sold through its own PayPal account
 * for a year before the rebuild. The moment the Stripe Dashboard shows PayPal
 * active, this bridge is removed: delete this file, the two routes that import
 * it, the `paypal` entries in `index.ts`, the checkout branch, the PayPal branch
 * of `payments/reconcile.ts` (the sweep asks PayPal before cancelling), and the
 * PAYPAL_* environment variables — but only once no PayPal order is still
 * awaiting payment, or the sweep can no longer ask about them and defers them
 * forever.
 *
 * It is REST against api-m.paypal.com with no SDK: three endpoints (create,
 * read, capture an order) and the webhook verification call. A dependency for
 * that would outlive the bridge it serves.
 *
 * The method hides itself the way Stripe's card form does: no credentials, no
 * PayPal offered. Enabling it in production is setting the environment
 * variables the old build already had; disabling it is deleting them.
 */
import { AppError, ERROR_CODES } from '../../shared/errors'
import { toDecimalString, type Cents } from '../../shared/money'
import { PAYPAL_ORDER_INTENT } from '../../shared/paypal'

const PAYPAL_API = {
  sandbox: 'https://api-m.sandbox.paypal.com',
  live: 'https://api-m.paypal.com',
} as const

/** Anything that is not exactly 'live' is sandbox — the safe misread. */
function baseUrl(): string {
  return (process.env.PAYPAL_MODE ?? '').trim().toLowerCase() === 'live'
    ? PAYPAL_API.live
    : PAYPAL_API.sandbox
}

/**
 * .trim() defends against the trailing whitespace the Vercel UI sometimes
 * appends to pasted secrets — it cost a deploy on the previous build.
 */
function credentials(): { clientId: string; clientSecret: string } | null {
  const clientId = (process.env.PAYPAL_CLIENT_ID ?? '').trim()
  const clientSecret = (process.env.PAYPAL_CLIENT_SECRET ?? '').trim()
  if (!clientId || !clientSecret) return null
  return { clientId, clientSecret }
}

/** The switch the whole bridge hangs off: credentials present = offered. */
export function paypalConfigured(): boolean {
  return credentials() !== null
}

function requireCredentials(): { clientId: string; clientSecret: string } {
  const creds = credentials()
  if (!creds) {
    throw new AppError(ERROR_CODES.SERVICE_UNAVAILABLE, {
      internal: 'PAYPAL_CLIENT_ID / PAYPAL_CLIENT_SECRET are not set',
    })
  }
  return creds
}

/**
 * OAuth tokens live ~9 hours; cached with a five-minute safety margin so a
 * token is not used at the edge of its life mid-request.
 */
let cachedToken: { value: string; expiresAt: number } | null = null

async function accessToken(): Promise<string> {
  const now = Date.now()
  if (cachedToken && cachedToken.expiresAt > now) return cachedToken.value

  const { clientId, clientSecret } = requireCredentials()
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const response = await fetch(`${baseUrl()}/v1/oauth2/token`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Authorization: `Basic ${basic}`,
    },
    body: 'grant_type=client_credentials',
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal OAuth answered ${response.status}`,
    })
  }
  const data = (await response.json()) as { access_token: string; expires_in: number }
  cachedToken = {
    value: data.access_token,
    expiresAt: now + Math.max(0, data.expires_in - 300) * 1000,
  }
  return data.access_token
}

async function api<T>(
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown; requestId?: string }
): Promise<{ status: number; data: T }> {
  const token = await accessToken()
  const response = await fetch(`${baseUrl()}${path}`, {
    method: init.method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`,
      // PayPal's own idempotency: a retried create with the same id returns
      // the same order instead of a second one.
      ...(init.requestId ? { 'PayPal-Request-Id': init.requestId } : {}),
    },
    ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await response.text()
  let data: T
  try {
    data = (text ? JSON.parse(text) : {}) as T
  } catch {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal ${init.method} ${path} answered ${response.status} with a non-JSON body`,
    })
  }
  return { status: response.status, data }
}

export interface CreatePayPalOrderInput {
  orderNumber: string
  /** From the pricing service via the order row — never from a browser. */
  total: Cents
}

/**
 * Create a PayPal order for an already-placed local order.
 *
 * Only the total is sent, deliberately: PayPal validates an itemised breakdown
 * to the cent and rejects the whole order over a rounding disagreement it did
 * not cause. The authoritative breakdown lives on our order row; PayPal's job
 * here is to move one amount.
 *
 * invoice_id carries our order number so PayPal-side records reconcile to
 * ours, and so capture can verify the binding without trusting the browser.
 */
export async function createPayPalOrder(input: CreatePayPalOrderInput): Promise<{ paypalOrderId: string }> {
  const { status, data } = await api<{ id?: string }>(`/v2/checkout/orders`, {
    method: 'POST',
    requestId: `create:${input.orderNumber}`,
    body: {
      // AUTHORIZE, not CAPTURE: the payer's approval places a hold, and the
      // money is taken later (owner confirmation) or the hold is voided.
      intent: PAYPAL_ORDER_INTENT,
      purchase_units: [
        {
          reference_id: input.orderNumber,
          invoice_id: input.orderNumber,
          description: `Vitesse Eco ${input.orderNumber}`,
          amount: { currency_code: 'EUR', value: toDecimalString(input.total) },
        },
      ],
      application_context: {
        brand_name: 'Vitesse Eco',
        // The delivery address was collected and validated on our own form;
        // letting PayPal show a stored one would put two addresses on one sale.
        shipping_preference: 'NO_SHIPPING',
        user_action: 'PAY_NOW',
      },
    },
  })
  if (status >= 400 || !data.id) {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal createOrder for ${input.orderNumber} answered ${status}`,
    })
  }
  return { paypalOrderId: data.id }
}

interface RawPayPalOrder {
  id?: string
  status?: string
  purchase_units?: Array<{
    invoice_id?: string
    amount?: { currency_code?: string; value?: string }
    payments?: {
      captures?: Array<{ id?: string; status?: string }>
      authorizations?: Array<{ id?: string; status?: string }>
    }
  }>
  create_time?: string
  update_time?: string
}

export interface PayPalOrderState {
  status: string
  invoiceId: string | null
  amountValue: string | null
  currency: string | null
  captureId: string | null
  /** The capture's own status — COMPLETED, PENDING, DECLINED, REFUNDED… */
  captureStatus: string | null
  /** The authorization placed under an authorize-then-capture order, if any. */
  authorizationId: string | null
  /** The authorization's own status — CREATED, CAPTURED, VOIDED, DENIED, PENDING… */
  authorizationStatus: string | null
  /** When PayPal created the order (ISO 8601). */
  createTime: string | null
  /** When PayPal last changed the order, if it says — an approved, uncaptured order usually does not. */
  updateTime: string | null
}

/** PayPal's order resource, read into the fields this bridge acts on. Exported for its tests. */
export function toState(data: RawPayPalOrder): PayPalOrderState {
  const unit = data.purchase_units?.[0]
  return {
    status: data.status ?? 'UNKNOWN',
    invoiceId: unit?.invoice_id ?? null,
    amountValue: unit?.amount?.value ?? null,
    currency: unit?.amount?.currency_code ?? null,
    captureId: unit?.payments?.captures?.[0]?.id ?? null,
    captureStatus: unit?.payments?.captures?.[0]?.status ?? null,
    authorizationId: unit?.payments?.authorizations?.[0]?.id ?? null,
    authorizationStatus: unit?.payments?.authorizations?.[0]?.status ?? null,
    createTime: data.create_time ?? null,
    updateTime: data.update_time ?? null,
  }
}

/** As getPayPalOrder, but an order PayPal does not know is null rather than an error. */
export async function findPayPalOrder(paypalOrderId: string): Promise<PayPalOrderState | null> {
  const { status, data } = await api<RawPayPalOrder>(
    `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
    { method: 'GET' }
  )
  if (status === 404) return null
  if (status >= 400) {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal getOrder ${paypalOrderId} answered ${status}`,
    })
  }
  return toState(data)
}

export async function getPayPalOrder(paypalOrderId: string): Promise<PayPalOrderState> {
  const { status, data } = await api<RawPayPalOrder>(
    `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}`,
    { method: 'GET' }
  )
  if (status >= 400) {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal getOrder ${paypalOrderId} answered ${status}`,
    })
  }
  return toState(data)
}

/**
 * Capture an approved order. The customer is charged here and only here.
 *
 * ORDER_ALREADY_CAPTURED is success wearing an error status: the money moved
 * on an earlier attempt (a double click, a webhook race), and the caller needs
 * the capture id, not an exception — so it is answered with a re-read.
 */
export async function capturePayPalOrder(paypalOrderId: string): Promise<PayPalOrderState> {
  const { status, data } = await api<RawPayPalOrder & { details?: Array<{ issue?: string }> }>(
    `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/capture`,
    { method: 'POST', requestId: `capture:${paypalOrderId}` }
  )
  if (status >= 400) {
    const issue = data.details?.[0]?.issue
    if (issue === 'ORDER_ALREADY_CAPTURED') return getPayPalOrder(paypalOrderId)
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal capture ${paypalOrderId} answered ${status}${issue ? ` (${issue})` : ''}`,
    })
  }
  return toState(data)
}

/**
 * Authorize an approved order: place a hold on the payer's funds without
 * taking them. The order moves to COMPLETED and gains an authorization at
 * purchase_units[0].payments.authorizations[0], which toState reads.
 *
 * ORDER_ALREADY_AUTHORIZED is success wearing an error status, like
 * ORDER_ALREADY_CAPTURED above: a double click or a webhook race placed the
 * hold on an earlier attempt, and the caller needs the authorization id, not an
 * exception — so it is answered with a re-read.
 * (POST /v2/checkout/orders/{id}/authorize — developer.paypal.com Orders v2.)
 */
export async function authorizePayPalOrder(paypalOrderId: string): Promise<PayPalOrderState> {
  const { status, data } = await api<RawPayPalOrder & { details?: Array<{ issue?: string }> }>(
    `/v2/checkout/orders/${encodeURIComponent(paypalOrderId)}/authorize`,
    { method: 'POST', requestId: `authorize:${paypalOrderId}` }
  )
  if (status >= 400) {
    const issue = data.details?.[0]?.issue
    if (issue === 'ORDER_ALREADY_AUTHORIZED') return getPayPalOrder(paypalOrderId)
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal authorize ${paypalOrderId} answered ${status}${issue ? ` (${issue})` : ''}`,
    })
  }
  return toState(data)
}

/** The payments-v2 authorization / capture resource — a flat object, not an order. */
interface RawPayPalAuthorization {
  id?: string
  status?: string
  invoice_id?: string
  amount?: { currency_code?: string; value?: string }
  links?: Array<{ href?: string; rel?: string; method?: string }>
  create_time?: string
  update_time?: string
}

/** The capture id sits in the authorization's HATEOAS links as /payments/captures/{id}. */
function captureIdFromLinks(links: RawPayPalAuthorization['links']): string | null {
  for (const link of links ?? []) {
    const match = /\/payments\/captures\/([^/?#]+)/.exec(link.href ?? '')
    if (match) return match[1] ?? null
  }
  return null
}

/** The payments-v2 capture resource read as our order state (captureId/captureStatus). */
function captureToState(data: RawPayPalAuthorization): PayPalOrderState {
  return {
    status: data.status ?? 'UNKNOWN',
    invoiceId: data.invoice_id ?? null,
    amountValue: data.amount?.value ?? null,
    currency: data.amount?.currency_code ?? null,
    captureId: data.id ?? null,
    captureStatus: data.status ?? null,
    authorizationId: null,
    authorizationStatus: null,
    createTime: data.create_time ?? null,
    updateTime: data.update_time ?? null,
  }
}

/** The payments-v2 authorization resource read as our order state. */
function authorizationToState(data: RawPayPalAuthorization): PayPalOrderState {
  // A CAPTURED (or PARTIALLY_CAPTURED) authorization's money has moved; that is
  // what a re-read after AUTHORIZATION_ALREADY_CAPTURED must report. The capture
  // id, when PayPal links one, is recovered from the authorization's links.
  const captured = data.status === 'CAPTURED' || data.status === 'PARTIALLY_CAPTURED'
  return {
    status: data.status ?? 'UNKNOWN',
    invoiceId: data.invoice_id ?? null,
    amountValue: data.amount?.value ?? null,
    currency: data.amount?.currency_code ?? null,
    captureId: captureIdFromLinks(data.links),
    captureStatus: captured ? 'COMPLETED' : null,
    authorizationId: data.id ?? null,
    authorizationStatus: data.status ?? null,
    createTime: data.create_time ?? null,
    updateTime: data.update_time ?? null,
  }
}

/** Read an authorization resource (GET /v2/payments/authorizations/{id}). */
export async function getAuthorization(authorizationId: string): Promise<PayPalOrderState> {
  const { status, data } = await api<RawPayPalAuthorization>(
    `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}`,
    { method: 'GET' }
  )
  if (status >= 400) {
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal getAuthorization ${authorizationId} answered ${status}`,
    })
  }
  return authorizationToState(data)
}

/**
 * Capture an authorization — the customer is charged here. Returns the capture
 * (captureId/captureStatus) the paid flip records.
 *
 * AUTHORIZATION_ALREADY_CAPTURED is success wearing an error status: the money
 * moved on an earlier attempt, and the caller needs the capture, not an
 * exception — so it is answered with a re-read of the authorization.
 * (POST /v2/payments/authorizations/{id}/capture — developer.paypal.com Payments v2.)
 */
export async function captureAuthorization(authorizationId: string): Promise<PayPalOrderState> {
  const { status, data } = await api<RawPayPalAuthorization & { details?: Array<{ issue?: string }> }>(
    `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/capture`,
    { method: 'POST', requestId: `auth-capture:${authorizationId}` }
  )
  if (status >= 400) {
    const issue = data.details?.[0]?.issue
    if (issue === 'AUTHORIZATION_ALREADY_CAPTURED') return getAuthorization(authorizationId)
    throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
      internal: `PayPal capture of authorization ${authorizationId} answered ${status}${issue ? ` (${issue})` : ''}`,
    })
  }
  return captureToState(data)
}

/**
 * Void an authorization — release the hold without charging. PayPal answers 204
 * with no body.
 *
 * AUTHORIZATION_VOIDED is tolerated: the hold is already gone (voided earlier,
 * or expired past its honour period), which is the state void aims at. Every
 * other failure — including an authorization already captured, which a void
 * must not swallow — throws.
 * (POST /v2/payments/authorizations/{id}/void — developer.paypal.com Payments v2.)
 */
export async function voidAuthorization(authorizationId: string): Promise<void> {
  const { status, data } = await api<{ details?: Array<{ issue?: string }> }>(
    `/v2/payments/authorizations/${encodeURIComponent(authorizationId)}/void`,
    { method: 'POST', requestId: `void:${authorizationId}` }
  )
  if (status < 400) return
  const issue = data.details?.[0]?.issue
  if (issue === 'AUTHORIZATION_VOIDED') return
  throw new AppError(ERROR_CODES.PAYMENT_PROVIDER_ERROR, {
    internal: `PayPal void of authorization ${authorizationId} answered ${status}${issue ? ` (${issue})` : ''}`,
  })
}

/**
 * Verify a webhook by replaying it to PayPal's verification endpoint.
 *
 * True only when PayPal explicitly answers SUCCESS; every failure mode —
 * missing header, missing PAYPAL_WEBHOOK_ID, network error, any other
 * verification_status — is a rejection. A webhook is never accepted
 * optimistically.
 */
export async function verifyPayPalWebhook(
  headers: Record<string, string | undefined>,
  rawBody: string
): Promise<boolean> {
  const webhookId = (process.env.PAYPAL_WEBHOOK_ID ?? '').trim()
  if (!webhookId) {
    console.error('[paypal] PAYPAL_WEBHOOK_ID is not set — webhook rejected')
    return false
  }

  const transmissionId = headers['paypal-transmission-id']
  const transmissionTime = headers['paypal-transmission-time']
  const transmissionSig = headers['paypal-transmission-sig']
  const certUrl = headers['paypal-cert-url']
  const authAlgo = headers['paypal-auth-algo']
  if (!transmissionId || !transmissionTime || !transmissionSig || !certUrl || !authAlgo) return false

  let event: unknown
  try {
    event = JSON.parse(rawBody)
  } catch {
    return false
  }

  try {
    const { status, data } = await api<{ verification_status?: string }>(
      `/v1/notifications/verify-webhook-signature`,
      {
        method: 'POST',
        body: {
          transmission_id: transmissionId,
          transmission_time: transmissionTime,
          transmission_sig: transmissionSig,
          cert_url: certUrl,
          auth_algo: authAlgo,
          webhook_id: webhookId,
          webhook_event: event,
        },
      }
    )
    return status < 400 && data.verification_status === 'SUCCESS'
  } catch (error) {
    console.error('[paypal] webhook verification errored', error)
    return false
  }
}

/**
 * The one webhook event that moves money for this flow. Everything else —
 * approvals, refund lifecycle, disputes — is acknowledged and left to the
 * capture endpoint and the admin. The capture endpoint is the primary paid
 * path; the webhook is the safety net for a tab closed between approval and
 * capture.
 */
export function paidOrderNumberFromWebhook(rawBody: string): string | null {
  let parsed: {
    event_type?: string
    resource?: {
      invoice_id?: string
      purchase_units?: Array<{ invoice_id?: string; payments?: { captures?: Array<{ status?: string }> } }>
    }
  }
  try {
    parsed = JSON.parse(rawBody)
  } catch {
    return null
  }
  if (parsed.event_type !== 'PAYMENT.CAPTURE.COMPLETED' && parsed.event_type !== 'CHECKOUT.ORDER.COMPLETED') {
    return null
  }
  // An order completes with its capture, and that capture can still be PENDING
  // (a PayPal review) or DECLINED — not money to ship against. A held capture
  // that clears sends its own PAYMENT.CAPTURE.COMPLETED, which is.
  if (parsed.event_type === 'CHECKOUT.ORDER.COMPLETED') {
    const capture = parsed.resource?.purchase_units?.[0]?.payments?.captures?.[0]
    if (capture && capture.status !== 'COMPLETED') return null
  }
  // The two event shapes put the invoice id in different places.
  return parsed.resource?.invoice_id ?? parsed.resource?.purchase_units?.[0]?.invoice_id ?? null
}

/**
 * The capture a paid event reports — the same id the capture endpoint records,
 * so the two paths name one payment the same way. A capture event IS the
 * capture; an order event carries it inside its purchase unit.
 */
export function captureIdFromWebhook(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as {
      event_type?: string
      resource?: { id?: string; purchase_units?: Array<{ payments?: { captures?: Array<{ id?: string }> } }> }
    }
    if (parsed.event_type === 'PAYMENT.CAPTURE.COMPLETED') return parsed.resource?.id ?? null
    return parsed.resource?.purchase_units?.[0]?.payments?.captures?.[0]?.id ?? null
  } catch {
    return null
  }
}

/**
 * The authorization a PAYMENT.AUTHORIZATION.CREATED event reports — the webhook
 * safety net for an approval whose authorize call never reached us. The
 * authorization resource carries our order number in invoice_id, the id we
 * capture or void later.
 */
export function authorizationFromWebhook(rawBody: string): { orderNumber: string; authorizationId: string } | null {
  try {
    const parsed = JSON.parse(rawBody) as { event_type?: string; resource?: { id?: string; invoice_id?: string } }
    if (parsed.event_type !== 'PAYMENT.AUTHORIZATION.CREATED') return null
    const orderNumber = parsed.resource?.invoice_id
    const authorizationId = parsed.resource?.id
    if (!orderNumber || !authorizationId) return null
    return { orderNumber, authorizationId }
  } catch {
    return null
  }
}

/**
 * The order a PAYMENT.AUTHORIZATION.VOIDED event names — PayPal voided the hold
 * (or it expired past its honour period), so our authorized order is released.
 * Matched by invoice_id, like the capture events.
 */
export function voidedOrderNumberFromWebhook(rawBody: string): string | null {
  try {
    const parsed = JSON.parse(rawBody) as { event_type?: string; resource?: { invoice_id?: string } }
    if (parsed.event_type !== 'PAYMENT.AUTHORIZATION.VOIDED') return null
    return parsed.resource?.invoice_id ?? null
  } catch {
    return null
  }
}
