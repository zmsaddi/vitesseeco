# Vitesse Eco

> **Branch:** the cutover has happened and **production builds from `master`**
> — so this codebase is what vitesse-eco.fr serves. `origin/rebuild` is the
> pre-cutover branch, frozen at `d548f17` and behind `master`; its Vercel preview
> alias is gone (410), so nothing should point at it — the Stripe test-mode
> webhook that did was disabled on 2026-10-05. A local `master` checked out
> before the cutover is the old root-level structure and is not what ships;
> check `git ls-remote origin master rebuild` before believing otherwise.
> **Last verified against the code:** 2026-12-12.
> Every path, command and variable below was checked to exist. If something here
> is wrong, the document is the bug — fix it in the same commit.

Electric-mobility retailer in Poitiers, France. Bikes, parts, accessories, kids.

| | |
|---|---|
| **Domain** | vitesse-eco.fr · Vercel · GitHub `zmsaddi/vitesseeco` |
| **Contact** | contact@vitesse-eco.fr · +33 7 45 83 00 49 · wa.me/33745830049 |
| **Address** | 32 Rue du Faubourg du Pont Neuf, 86000 Poitiers |
| **Company** | VITESSE ECO SAS · SIREN 100 732 247 · TVA FR43 100 732 247 |
| **Markets** | FR (primary) · BE · NL · DE · ES |
| **Languages** | fr (default) · en · nl · de · es · ar — 931 keys × 6, kept in sync by a gate |
| **Catalogue** | Sanity `2jvnjf0c` / `production` — 146 products, one per colour |
| **Node** | v24 |

---

## Hard rules

1. **Answer the user in Arabic.** Always.
2. **Nothing is done until it has been run.** Not "typechecks", not "tests pass" —
   run against a production build with real data. The method is a portable skill:
   [`skills/reality-check/`](skills/reality-check/).
3. **Never invent an EAN/GTIN.** Assignment happens only inside the owner's
   licensed GS1 prefix, via `cms/scripts/assign-gtins.mjs`.
4. **The Sanity dataset is public today.** No customer data may ever be written
   into it. Identity, addresses and orders live in PostgreSQL.
5. **Run the gates before every commit:** `check:langs`, `check:hex`,
   `check:invariants`, `check:docs`. They are cheap and each has caught a real
   defect — `check:docs` caught four broken links and five drifted counts in
   this document alone.
6. **PowerShell 5.1: never put `"` inside a git commit message.** Use a bash
   heredoc with `git commit -F -`.
7. **Money is asserted in the database, never in the UI.** A page can say
   "confirmed" while nothing was written.
8. **One product = one colour.** No variants array; colours of a model are linked
   by `modelFamily`.

---

## Before you write code

Six habits, each of which exists because its absence cost something here.

1. **Name the domain first, then find who already owns the rule.** Money lives
   in `shared/money.ts`; stock in `server/services/stock.ts`; order status in
   `orderState.ts`; the delivery footprint in `shared/markets.ts`. A rule
   implemented twice will disagree eventually — a page once promised delivery to
   three countries while the feed promised six.
2. **Never trust money, quantity or availability from a browser.** The cart
   schema takes `{ productId, quantity }` and a promo *code*. Everything else is
   recomputed server-side. Do not add a field that lets a client state a price.
3. **Keep the two stores apart.** Sanity owns the catalogue and is **public** —
   an unauthenticated query returns it. PostgreSQL owns identity, addresses,
   orders and stock. Nothing crosses.
4. **Never bypass the transactional stock path.** Reserve and consume through
   `server/services/stock.ts`, inside a transaction that locks the row. A
   reservation is not a decrement, and cancelling a paid order restocks.
5. **Test the candidate, never a deployment.** Build the commit, serve it, then
   point the gate at it. "It works on vitesse-eco.fr" says nothing about the
   code you just wrote — that mistake kept a pipeline red for ten days without
   anyone being able to tell.
6. **Read [docs/architecture/CURRENT.md](docs/architecture/CURRENT.md) before a
   structural change.** It is the only document that describes the system as it
   is; everything in `docs/archive/` describes a state that has passed.

---

## Commands

```bash
npm run dev                 # dev server
npm run build               # production build — clear .nuxt first if in any doubt
npm run test                # unit + integration (integration needs a database)
npm run test:unit           # the unit suite, no database needed
npm run dev:db              # embedded PostgreSQL on 5544 + migrations, data in .devdb/
npm run migrate             # apply SQL migrations to $DATABASE_URL — idempotent; the prod release step
npm run seed:inventory      # stock rows from the live catalogue
npm run simulate -- <url>   # browser sweep: 19 pages × 6 locales, feeds, purchase path
npm run test:money -- <url> # the critical path, asserted in the database
npm run test:e2e            # Playwright candidate gates: functional + axe + RTL/reflow
npm run test:visual         # visual regression against the committed Linux baselines
npm run check:langs         # locale sync, no linked-message @, placeholder parity
npm run check:hex           # no raw hex in .vue — fails if it scans nothing
npm run check:invariants    # 18 project rules
npm run check:feeds         # feeds parse and refuse to publish an empty catalogue
npx nuxi typecheck
```

The simulation and Playwright commands need a running server. Point them at
`node .output/server/index.mjs`, not at `nuxt dev` — a dev server that renders
client-side cannot show a server-side rendering defect. The deterministic
candidate rig behind them — fixture catalogue (`CATALOG_SOURCE=fixture`),
seeded PostgreSQL (`scripts/seed-candidate.mjs`), snapshot policy — is
documented in [docs/testing/BROWSER_GATES.md](docs/testing/BROWSER_GATES.md).

**After any deploy whose commit adds a migration, run `npm run migrate` against the
production `DATABASE_URL` (Neon).** Prod is NOT migrated automatically. Migrations are
idempotent, so replaying every file is a safe no-op on a current database. Skipping
this once took the whole shop down — every `insert into orders` 500'd because a column
the release had added did not exist in prod, and the failure surfaced only as a generic
"on our side" 500. It is a release step, not an optional one.

---

## Structure

```
app/                       ← Nuxt 4 layout: everything client-facing
  pages/                   ← 32 pages, incl. admin/ (6) compte/ (4) commande/ (2)
  components/              ← BrandBolt, BrandMark, CampaignCode, CaptchaWidget, ContactLink, MagicCampaign, MagicCampaignOverlay (client-only), MarketSuggestion, SignaturePad, SiteHeader, SiteFooter
  composables/             ← useCart, useFormatDate (locale + Europe/Paris pinned), useFormatPrice, useWishlist
  layouts/ middleware/ plugins/
server/
  api/                     ← 43 routes. Every one declares access + rate limit via defineRoute
    account/ admin/ auth/ cart/ catalog/ checkout/ content/ contact cron/ webhooks/
  routes/                  ← 10 machine files: sitemap, robots, llms.txt, 4 feeds, catalog.csv, blog.xml
  catalog/                 ← Sanity reads: client (cached, token-gated), queries, parse, types — or the committed fixture catalogue under CATALOG_SOURCE=fixture (runtime contract: CANDIDATE_TEST_RIG=1 + loopback site/db, never on Vercel)
  db/                      ← Drizzle schema + migrations. Driver chosen by URL shape.
  security/                ← handler (defineRoute), session, crypto, rateLimit, request, headers, captcha
  services/                ← orders, stock, pricing, promo, orderState, audit, maintenance
  payments/                ← adapter registry (index.ts): stripe | cod | in_store — linkInvoices + handover invoice Payment Link sales from admin/factures — plus paypal, a TEMPORARY direct bridge until Stripe's own PayPal activates (removal recipe in server/payments/paypal.ts)
  feeds/ middleware/ plugins/
shared/                    ← used by BOTH sides: money, locales, markets, schemas, errors, organisation, receiptLanguage, campaign, promoScope
i18n/locales/              ← 6 files × 931 keys
cms/                       ← Sanity Studio, its own app and package.json, excluded from Vercel
scripts/                   ← the gates + dev-db + seed-inventory + seed-candidate + redact-sanity-order-pii
tests/                     ← unit/ (32 files) integration/ (16 suites, real PostgreSQL) e2e/ (5 browser gates + playwright/ candidate specs)
skills/reality-check/      ← the portable working method
docs/                      ← see docs/README.md
```

There is **no** root-level `pages/`, `components/`, `stores/` or `plugins/` on
this branch. State lives in composables; there is no Pinia.

---

## How a request is served

**Every browser-facing API route is declared with `defineRoute`**
(`server/security/handler.ts`), which states its access level and rate limit as
data rather than as remembered discipline. The scheduled sweep is the one
deliberate exception, explained below.

```ts
export default defineRoute({
  access: 'admin',          // 'public' | 'customer' | 'admin'
  rateLimit: 'write',
  body: someZodSchema,
  handler: async ({ body, customer, market }) => { … },
})
```

- `access: 'admin'` checks the `ADMIN_EMAILS` allowlist. An invariant rule fails
  the build if any file under `api/admin/` lacks a guard.
- State-changing requests are checked by `assertSameOrigin`, which compares
  `Origin` against **the request's own Host** first. A static allowlist alone
  once rejected every write on the platform alias while the primary domain
  looked perfectly healthy.
- Rate limits are keyed on the route path, never on caller-supplied input.
- Errors are `AppError` with a code and a `messageKey`; the shape is identical in
  development and production so consumers can parse it.
- **`server/api/cron/maintenance.ts` is deliberately outside `defineRoute`.** A platform
  scheduler has no origin and no stable address, so it authenticates with a
  shared secret compared in constant time. Its filename carries no method suffix
  because Vercel Cron issues a **GET**, and a POST-only handler would answer 405
  forever while the dashboard reported the job as healthy.

---

## Money

- **Cents, always.** `shared/money.ts` is the only place arithmetic happens.
  Blank input parses to `null`, never `0` — that distinction once published a
  product at €0.00.
- **Price is a function of the URL** (host + locale), never of the visitor's IP.
  EU Regulation 2018/302 forbids the redirect, and Merchant Center suspends
  accounts whose feed price differs from the crawled page.
- **Market and VAT are frozen onto the order** at placement. They are never
  recomputed later from today's rules.
- **Stock moves under a row lock.** A reservation is taken at checkout and
  *consumed* on payment; cash-on-delivery holds get a 14-day TTL, online 30
  minutes, stretched to the expiry of the Stripe session opened over it. A
  replayed checkout, card or PayPal, never offers payment again over a lapsed
  hold: it closes the attempt and the customer starts a fresh order. That is
  not a promise that money never arrives after a hold. The PayPal bridge, at
  capture, stretches a live hold or takes a lapsed one again if its units are
  still free, and refuses the capture uncharged otherwise; a capture under
  PayPal review keeps its units 72 hours. Payments that do land after their
  hold — a Stripe delayed method (SEPA) settling days later, a webhook
  reconciled late, a PayPal capture taken earlier or cleared after its review
  hold — are never refused: they take their units through
  `takeStockForLatePayment`, which writes OVERSOLD on the order when the units
  are gone. Cancelling a paid order restocks.
- Payment methods: `cod` and `in_store` need no keys; `stripe` hides itself until
  its keys exist.

---

## Markets and locales

`shared/markets.ts` is the single table. A market is *servable* if it is primary
or has a domain configured — BE and LU are priceable but not independently
servable, which is why they do not appear in Studio pickers.

Locale routing is `prefix_except_default`: `/produits` is French, `/nl/produits`
is Dutch. `shared/locales.ts` owns hreflang, alternates and negotiation.

**Dates and money must pin an explicit locale and timezone.** Vercel runs in UTC
and the shop is in Paris; `toLocaleDateString(undefined, …)` also produces
English month names on a server. An invariant rule enforces this.

---

## Testing

| Layer | What it proves | Command |
|---|---|---|
| unit | pure logic — money, locales, markets, schemas, parsing | `test:unit` |
| integration | concurrency, locking, transactions — against a **real** PostgreSQL | `test:integration` |
| simulate | 19 pages × 6 locales in a real browser: raw keys, hydration, 5xx, empty pages, price drift | `simulate` |
| money-path | the critical journey asserted in the database, including reversal and a second identity | `test:money` |

Integration tests must route through `db()`, the production accessor. A harness
that opens its own connection leaves the production connection path untested —
that is how a driver that could only speak to one vendor's proxy passed eighty
"real database" tests.

**What the gates taught — do not relearn these.** Each cost real time here.

1. **A gate early in a sequential CI job hides every gate behind it.** The
   `candidate` job runs the simulator first; when it failed, the job stopped
   and the frontend, money, Playwright, axe, RTL and visual steps never ran —
   red for ten days while five gates sat untested. So: never leave a red gate
   "to look at later", and when you fix one, re-run the WHOLE job — re-greening
   the simulator once surfaced three dormant failures in the steps it had been
   masking.
2. **No fixed sleeps in a browser gate.** Data that loads AFTER navigation —
   the basket fetches `/api/cart/price` once mounted — must be awaited by
   condition (`waitForFunction` / `page.waitForResponse` / `expect.poll` / a
   web-first assertion), never `page.waitForTimeout`, which passes on a fast
   machine and flakes under CI load. A 2.5s sleep in the simulator is exactly
   how the basket-price check produced a false "price differs".
3. **`gh run watch` and `--exit-status` can report success on a run that
   concluded in failure** (an advisory job that "skipped" masks it). Before you
   call CI green, confirm each job's own conclusion.

The feed-coverage and visual-baseline rules the candidate rig depends on live
where the rig is documented:
[docs/testing/BROWSER_GATES.md](docs/testing/BROWSER_GATES.md).

---

## Environment

See [.env.example](.env.example) — it lists exactly the variables the code reads,
nothing aspirational. The ones without a `#` are required for a working shop.

---

## Where to look next

- **What is true right now:** [docs/architecture/CURRENT.md](docs/architecture/CURRENT.md)
- **How the rebuild was done and how it went live:** [docs/archive/rebuild/](docs/archive/rebuild/) — history, not instructions
- **Why something is the way it is:** [docs/adr/](docs/adr/)
- **How not to ship a green build that is broken:** [skills/reality-check/SKILL.md](skills/reality-check/SKILL.md)
