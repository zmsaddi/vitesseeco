# What is true right now

> The one document that describes the system as it stands. If anything in
> [../archive/](../archive/) disagrees with this file, this file wins — that
> material describes a rebuild that finished and a cutover that happened.
>
> **Verified against the code and against `git`:** 2026-12-12.
> Every count and path below was produced by a command. If one is wrong, the
> document is the bug — fix it in the same commit.

---

## 1. Where the site comes from

| | |
|---|---|
| Production | `vitesse-eco.fr`, built from **`master`** on Vercel |
| `origin/rebuild` | **frozen at `d548f17`, behind `master`** — the cutover branch (2026-07-30); `master` has moved on and rebuild's Vercel preview alias is gone (410). Nothing should point at it |
| `origin/master-legacy` | the pre-cutover tree, kept for history. Do not build from it |
| `origin/paypal-sandbox-test` | an unmerged experiment. Not part of the running system |

`rebuild` was the development line through the cutover, and the deployment and
CI were both wired to it then. It has not advanced since `d548f17`; `master`
has. So the two are **no longer the same commit** — confirm with
`git ls-remote origin master rebuild` — and nothing should build from or point
at `rebuild`. Work on a topic branch and merge to `master`.

A local `master` checked out before 2026-07-30 is the old root-level structure
and is **not** what ships. Check `git ls-remote origin master rebuild` before
believing otherwise.

---

## 2. What runs the checks

**One workflow: [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml).**
It runs on `master` and `rebuild`, on push and on pull request.

| Job | Proves |
|---|---|
| `static` | locale parity · no raw hex · 18 invariants · documentation · Merchant feed guard · types |
| `unit` | pure logic, no I/O |
| `integration` | against **real PostgreSQL 17**, then `scripts/assert-suite-ran.mjs` proves they ran and cleared the expected floor, not skipped |
| `build` | production build and the bundle budget |
| `candidate` | builds **this commit**, seeds a real PostgreSQL and the committed fixture catalogue (`CATALOG_SOURCE=fixture` — no secret needed; activation is a runtime contract: `CANDIDATE_TEST_RIG=1` + loopback site/database, and never on Vercel), serves it on `127.0.0.1:3000`, then runs the 6-locale simulator, the frontend gate, the money gate, and the four Playwright suites (functional · axe · RTL/reflow · visual) against it |
| `production-smoke` | Lighthouse against the live site. Advisory, and **not** a statement about the commit — Vercel deploys in parallel with this workflow |

The rule that shapes it: **a commit is tested by an artifact built from that
commit.** Until 2026-08-08 the E2E job pointed at a live alias and discovered
zero tests, so the pipeline was red on every push and could not have failed a
regression anyway.

---

## 3. Who owns which fact

| Fact | Owner | Never |
|---|---|---|
| Catalogue: products, colours, copy, images | **Sanity** `2jvnjf0c` / `production` | never holds a customer, an order or an address |
| Identity, addresses, orders, stock, sessions, rate limits | **PostgreSQL** (Neon) | never mirrors catalogue text |
| Prices as displayed | derived from Sanity by `server/services/pricing.ts` | never sent by a browser |
| Money on a placed order | frozen onto the order row at placement | never recomputed from today's rules |
| Which basket lines a promo code covers | `shared/promoScope.ts` — product ids plus product types (`bike` covers every bike); a % or fixed code is taken from the covered lines only, free shipping needs every line covered | never a second copy of the rule: pricing and the campaign banner both call it |
| What a direct purchase ("buy now") buys | **the URL** — `/commande?buy=<productId>&qty=<n>[&promo=<code>]`, written by `shared/buyNow.ts`, read by `shared/readBuyNow.ts` with the order endpoint's own schemas; the order carries `directPurchase`, and `server/api/checkout/start.post.ts` writes the same line into the address Stripe returns to, so `/commande/confirmation` knows it from its URL even in a tab a bank's app opened | never the basket: a direct purchase neither reads nor changes it, and its confirmation never empties it; a link that does not read is called broken, never turned into a basket checkout |
| Campaign short links (`/magic`, `/nl/magic`…) | **`shared/shortLinks.ts`** — one word per campaign, applied to every locale prefix as a route rule in `nuxt.config.ts`: a 302 to the direct purchase above, built with `shared/buyNow.ts` | never a 301 (the target changes with the campaign); never a hand-written checkout URL |
| Whether an online order was paid | **the provider** — the sweep asks Stripe (or reads the PayPal capture) before cancelling (`server/payments/reconcile.ts`); a webhook that failed is re-claimed by the provider's retry (`server/services/webhookClaims.ts`) | never cancelled on our database's word alone; a payment that lands after its hold expired takes its stock from the order lines (`takeStockForLatePayment`) |
| How long an online order holds its stock | `server/services/stock.ts` — 30 minutes from placement (`shared/holds.ts`), stretched to the expiry of the Stripe session opened over it (`stretchLiveHold`, called when the session is attached). The PayPal bridge holds by its own rule (`holdForPayment`): a capture stretches a live hold by 10 minutes or takes a lapsed one again if its units are still free, and a capture under PayPal review keeps its units 72 hours (`holdStockForPayPalCapture`, `holdStockForPayPalReview` in `server/services/orders.ts`) | never offered for payment again once lapsed: a replayed checkout, card or PayPal, whose hold has lapsed closes that attempt (`errors.order_closed`) and the customer starts a fresh order; a PayPal capture whose units are gone is refused before any money moves. Not a promise that no money arrives after a hold: a Stripe delayed method (SEPA) settling days after its session, a webhook reconciled late, a PayPal capture taken earlier or cleared after its review hold all land late, and each takes its units through `takeStockForLatePayment`, which writes OVERSOLD on the order when they are gone |
| Payment Link sales (sold outside the shop, e.g. the Vienna pickup link) | **Stripe** — the session, and the invoice id written back onto its PaymentIntent | never an order row, never a stock movement; invoiced from `/admin/factures` (`server/payments/linkInvoices.ts`) for ANY link; per-link settings are the link's own Stripe metadata (`delivery_fee_cents`), the customer message and receipt follow the billing country's language with a signed bon de livraison stored as a private `dispute_evidence` file (`server/payments/handover.ts`) |

**The Sanity dataset is public today.** An unauthenticated query returns the
catalogue. That is why no customer data may ever be written into it, and why
making it private is still an open owner decision — the step exists in
[the cutover record](../archive/rebuild/CUTOVER.md) and was deliberately not
taken.

---

## 4. The invariants, and what enforces each

Carried forward from the rebuild contract because they are still true. The
enforcement column is the part that matters: a rule nothing checks is a wish.

| # | Invariant | Enforced by |
|---|---|---|
| I1 | Money is integer cents; floats never touch a price | `shared/money.ts` is the only arithmetic; `tests/unit/money.spec.ts` |
| I2 | One owner per fact, nothing mirrored between stores | §3 above; the catalogue client is read-only |
| I3 | No customer PII leaves PostgreSQL | hard rule in [CLAUDE.md](../../CLAUDE.md); `scripts/redact-sanity-order-pii.mjs` exists because it once did |
| I4 | Every request body is parsed by a Zod schema before use | `defineRoute({ body })` in `server/security/handler.ts` |
| I5 | Every quantity, price and total is recomputed server-side | the cart schema accepts `{ productId, quantity }` and a promo **code**, nothing else |
| I6 | Stock changes only inside a transaction that locks the row | `server/services/stock.ts`; `tests/integration/stock.spec.ts` |
| I7 | Every browser-facing route declares access and rate limit as data | `defineRoute`; invariant 7 fails the build on an unguarded admin route |
| I8 | Only a public route may be held by a shared cache | `defineRoute` throws at module load; invariant 17 |
| I9 | Dates and money pin an explicit locale and timezone | invariant rule; the server runs in UTC and the shop is in Paris |

---

## 5. The shape of the code

```
app/          32 pages · 11 components · 4 composables — everything client-facing
server/
  api/        43 routes, each declaring access + rate limit via defineRoute
  routes/     10 machine files: sitemap, robots, llms.txt, 4 feeds, catalog.csv, blog.xml
  catalog/    Sanity reads: cached, token-gated — or the committed fixture catalogue under CATALOG_SOURCE=fixture (test rigs only)
  db/         Drizzle schema + 4 migration files
  payments/   adapter registry — cod · in_store · stripe · paypal (a TEMPORARY direct bridge while Stripe's own PayPal support awaits activation; removal recipe in server/payments/paypal.ts)
  security/   handler, session, crypto, rateLimit, request, headers, captcha
  services/   orders · pricing · stock · promo · orderState · audit · maintenance
shared/       used by BOTH sides: money, locales, markets, schemas, errors, organisation, campaign (the home page's running promotion and the pure rule for what it may claim), promoScope (which lines a code covers — by product id or by product type — read by the till and the banner alike)
tests/        32 unit files · 16 integration files · 5 browser gates · Playwright candidate specs (e2e/playwright/)
scripts/      15 gate and tooling scripts
cms/          Sanity Studio — its own app, excluded from the Vercel build
```

Dependency direction inside `services/`, checked by reading the imports:
`orders → orderState, stock, promo, pricing`; `pricing → stock, promo`; and
`stock`, `promo`, `orderState` import no sibling. There are no cycles.

---

## 6. Rendering

`ssr: true`, unconditionally, in [`nuxt.config.ts`](../../nuxt.config.ts).

It used to read `process.env.VERCEL === '1'`, a workaround from the first
foundation commit that outlived its reason. The effect was that a local
production build served a 3,027-byte shell with no title and no canonical,
while the same build with the variable served 17,986 bytes with both — so any
gate reading server-rendered HTML proved nothing unless an undocumented
variable happened to be set.

Locale routing is `prefix_except_default`: `/produits` is French, `/nl/produits`
is Dutch. `shared/locales.ts` owns hreflang, alternates and negotiation.
Price is a function of the URL, never of the visitor's IP — EU Regulation
2018/302 forbids the redirect, and Merchant Center suspends accounts whose feed
price differs from the crawled page.

---

## 7. Known open, as of this date

| | |
|---|---|
| Sanity dataset is public | An owner decision, recorded in the cutover archive. Nothing may be written into it that a stranger must not read |
| Lighthouse assertion phase is broken | `@lhci/cli@0.13.x` on Node 24 dies with `normalizeAssertion is not a function` after collection; the `production-smoke` job is advisory (`continue-on-error`) so nothing blocks on it. Separate CI debt, to be fixed in its own change |
| Four moderate advisories | `drizzle-kit`'s esbuild chain. The advisory concerns esbuild's development server; nothing here runs it, and the fix is a major bump of the migration CLI |
| Email | No mail reaches customers. Password reset and order email are built against an account that does not exist yet. The OWNER is told of every paid order (including one the sweep reconciles, with any stock shortfall), every cash order placed, every Payment Link sale (once per session, however often its event is redelivered), and any Stripe or PayPal payment that lands on a cancelled order, by `server/services/notify.ts` — Telegram and/or Resend email, each live only once its variables are set in Vercel. The two channels carry different things because they are different recipients: the Resend email (a processor under its DPA with the EU standard clauses) is a pointer — order number, amount, items, payment and handover method, postcode and town, the admin link, no name, email, phone or street — while Telegram (no processor agreement) gets a ping that says what happened and links to the admin list, nothing about the customer or the order. The privacy policy says exactly this. An admin cancelling an unpaid online order first expires its Checkout Session and is refused while the provider reports money paid, travelling or unconfirmed; every admin status change carries the status the page showed, and is refused if the order moved since |
| Payment Link sales bypass stock | A link sale has no order and moves no stock; if its units share the shop's stock, the count is corrected by hand in `/admin/stock` |
| The counter tablet in a customer's hands | `/admin/factures` keeps the customer on their own screen through a reload, a pull-down, the back gesture and a history-menu jump within the same page load (a `vs_handed_over` cookie the server reads, and a history entry vue-router owns). It cannot close the rest of the browser — another tab, another admin address typed into the bar, a history-menu jump to a page loaded earlier in the tab (that jump leaves the page with no event, no guard and no reload) — so the device is handed over under Guided Access (iPadOS) or screen pinning (Android) |
| Direct PayPal is a bridge | Stripe's PayPal method is pending activation review, so the pre-rebuild direct integration is bridged back (`server/payments/paypal.ts`, gated on its env keys). When the Stripe Dashboard shows PayPal active: enable it there, wait until no PayPal order is awaiting payment, then apply the removal recipe at the top of that file — the PAYPAL_* variables go last, because without them the sweep can no longer ask PayPal about an open order and defers it forever |

---

## 8. Where to look next

- **Rules to follow while coding:** [../../CLAUDE.md](../../CLAUDE.md)
- **Why something is the way it is:** [../adr/](../adr/)
- **Frontend findings and the mobile-first contract:** [../FRONTEND_MOBILE_FIRST_AUDIT_AND_PLAN.md](../FRONTEND_MOBILE_FIRST_AUDIT_AND_PLAN.md)
- **How the rebuild was done and how it went live:** [../archive/rebuild/](../archive/rebuild/) — history, not instructions
- **How not to ship a green build that is broken:** [../../skills/reality-check/SKILL.md](../../skills/reality-check/SKILL.md)
