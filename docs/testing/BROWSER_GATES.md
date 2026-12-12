# Browser verification of a candidate build

> How a pull request gets tested from a real browser against an artifact built
> from its own commit — with a catalogue and a database that cannot drift,
> vanish, or need a secret.
> **Last verified against the code: 2026-12-12.** If something here is wrong,
> the document is the bug — fix it in the same commit.

## The rig

Three deterministic pieces, then the suites:

```
PostgreSQL          scripts/seed-candidate.mjs   migrations + TRUNCATE + fixture inventory
Catalogue           CATALOG_SOURCE=fixture       server/catalog/fixture-catalogue.json
Server              node .output/server/index.mjs, built from THIS commit
```

The fixture catalogue is served by [`server/catalog/fixture.ts`](../../server/catalog/fixture.ts),
a fake Sanity client dispatching the same GROQ constants the production client
sends, over documents stored in the projected shape those queries return — so
the whole `parse.ts` validation pipeline runs unchanged. Six products, four
categories, six shipping methods, three promo codes (`FIXTURE10`, ten percent;
`FIXTUREFREESHIP`, free shipping; `FIXTUREEXPIRED`, free shipping past its end
date — a campaign link opened after the campaign), one article, two FAQ
entries. The six shipping methods are store pickup, two French (free in
Vienne, then standard), Benelux, a German western-postcode zone and a Spanish
zone — chosen so that EVERY Merchant feed market (FR, NL, DE, ES) carries
shipping and so clears the five-offer floor below which a feed refuses to
publish (`MINIMUM_PLAUSIBLE_OFFERS`). A feed lists a product only for a market
it can ship to, so a fixture with no German or Spanish method silently 503'd
the DE and ES feeds; that it no longer can is proven without a database by
[`tests/unit/merchant-feed.spec.ts`](../../tests/unit/merchant-feed.spec.ts),
which runs the feed's own shipping logic over the fixture and asserts each feed
market reaches five offers.

**Activation is a runtime contract, not a flag.** Setting
`CATALOG_SOURCE=fixture` at build time is inert; on the first catalogue read
the server checks, and refuses with every unmet term named, unless ALL of
these hold:

- `CANDIDATE_TEST_RIG=1` — the explicit human statement that this process is
  a test rig; no hosting provider's name is load-bearing;
- `NUXT_PUBLIC_SITE_URL` is loopback (`localhost` / `127.0.0.1` / `::1`);
- `DATABASE_URL`, when set, is loopback too;
- the process is not on Vercel (`VERCEL`/`VERCEL_ENV` unset) — defense in
  depth on top of the contract, never the only gate.

The contract is a pure function (`fixtureActivationProblems`) proven by
`tests/unit/candidateRig.spec.ts` — no rig needs booting to know it refuses.

Product image URLs in the fixture are fabrications in Sanity CDN shape (the
`@nuxt/image` sanity provider rewrites every src onto `cdn.sanity.io`, so no
local URL can reach the page). Every browser harness therefore serves those
requests from the committed
[`tests/e2e/playwright/assets/fixture-image.png`](../../tests/e2e/playwright/assets/fixture-image.png):
Playwright through its shared `test` fixture, the simulator through
`--fixture-images`.

## Running it locally

```bash
npm run dev:db                                        # embedded PostgreSQL on 5544
node scripts/seed-candidate.mjs postgres://vitesse:vitesse@localhost:5544/vitesse_dev
npx nuxi build                                        # NITRO_PRESET=node-server
CATALOG_SOURCE=fixture CANDIDATE_TEST_RIG=1 \
  DATABASE_URL=postgres://vitesse:vitesse@localhost:5544/vitesse_dev \
  AUTH_SECRET=local IP_HASH_SALT=local \
  TURNSTILE_SECRET_KEY=1x0000000000000000000000000000000AA \
  NUXT_PUBLIC_TURNSTILE_SITE_KEY=1x00000000000000000000AA \
  ADMIN_EMAILS=sim-admin@vitesse-eco.test \
  NUXT_PUBLIC_SITE_URL=http://127.0.0.1:3000 PORT=3000 node .output/server/index.mjs
```

Then, each suite (`TEST_BASE_URL` defaults to `http://127.0.0.1:3000`):

```bash
npm run test:e2e            # functional + a11y + rtl
npm run test:visual         # visual regression (needs this platform's baselines)
```

The admin specs in `functional/` sign in as `sim-admin@vitesse-eco.test` and
need `DATABASE_URL` — the loopback database the server was started with — to
mark that address verified, the one step the rig cannot do by email
([`tests/e2e/playwright/helpers/admin.ts`](../../tests/e2e/playwright/helpers/admin.ts)). They log
in once per file: credential routes allow eight calls a quarter of an hour, so
a run repeated within that window is refused until it passes (or until the
rig's `rate_limits` rows are cleared, as the money gate does).

The buy-now spec needs the same `DATABASE_URL`: it reads its cash order back
from PostgreSQL — one line, the product bought, nothing from the basket.

**Re-seed between full runs.** The checkout journey places a real cash order
and holds real stock; a second run against the leftovers asserts stock counts
that are no longer true. `seed-candidate` is the reset button — it truncates
everything and rewrites the fixture inventory, and it accepts a LOOPBACK
database only (`localhost`, `127.0.0.1`, `::1`), refused before any connection
opens. A database's name buys no trust, and there is no override flag.

The seed also feeds the two existing money/simulator gates:

```bash
node tests/e2e/money-path.mjs http://127.0.0.1:3000 postgres://vitesse:vitesse@localhost:5544/vitesse_dev
node tests/e2e/simulate.mjs http://127.0.0.1:3000 --locales fr,nl,de,es,en,ar \
  --fixture-images tests/e2e/playwright/assets/fixture-image.png
npm run verify:frontend -- http://127.0.0.1:3000
```

## What each suite owns

| Suite | Project | Owns |
|---|---|---|
| [`functional/`](../../tests/e2e/playwright/functional) | `functional` | the journey home → listing → PDP → basket → repricing → checkout (COD) → confirmation; "buy now" — one product from its page to a placed order with the basket left exactly as it was, a campaign link's free-shipping code, a refused code said and replaced, a broken link called broken; sold-out, colour siblings, undo, promo; the server-price-authority contract; what the customer is told when a request is refused or fails — the field at fault, how long a rate limit lasts, and never an empty page in place of a failed load; the invoice page on a counter tablet (the customer's screen through reload, back and history-menu jumps within the same page load; a jump to a page loaded earlier in the tab is the device lock's to close, not the page's) |
| [`a11y/`](../../tests/e2e/playwright/a11y) | `a11y` | axe WCAG 2.0/2.1 A+AA on home, listing, PDP, cart, checkout, the "buy now" checkout (with a refused code on screen), login — zero violations, blocking |
| [`rtl/`](../../tests/e2e/playwright/rtl) | `rtl` | `lang`/`dir`, geometric mirroring (header, popover alignment, inline icon order), what must NOT mirror (brand artwork, digits, phone numbers), Arabic funnel content, and reflow at 320/390/1366 in fr and ar |
| [`visual/`](../../tests/e2e/playwright/visual) | `visual` | eight screenshots: home/listing/PDP/cart/checkout mobile, home/PDP desktop, Arabic PDP mobile |

Division of labour with the standalone gates is deliberate:
**Playwright proves the customer's screen; [`money-path.mjs`](../../tests/e2e/money-path.mjs)
proves the database** — totals, VAT freezing, reservation TTLs, the shelf
dropping on payment, restocking on cancellation, a second identity refused.
Neither duplicates the other, and both run in CI against the same commit.

## The shared harness

Every spec imports `test` from
[`tests/e2e/playwright/helpers/test.ts`](../../tests/e2e/playwright/helpers/test.ts),
which gives it:

- **catalogue-image interception** (committed PNG, byte-identical every run);
- **hydration-aware navigation** — `page.goto` waits until Nuxt has finished
  hydrating (not merely Vue's mount mark: a page's async setup hydrates after
  it), so a click can never land on a server-rendered button with no handler
  (the false negative the old simulator produced under load);
- **an error monitor** — `pageerror`, unexpected `console.error`, first-party
  5xx: any of them fails the test that caused them, visible assertions
  notwithstanding. The tolerated console patterns are enumerated in the file,
  each with its reason; the list is the entire policy.
- **fresh state** — Playwright gives each test its own context; `seedCart`
  writes a basket rather than inheriting one. Each test is also its own
  visitor to the rate limiter: `clientAddress` is a fresh documentation-range
  address sent as `x-real-ip` on every first-party request, so rerunning one
  spec (`--repeat-each`, UI mode) cannot spend the login or sign-up budget
  another run needs. `page.request` calls pass it themselves.

Fixture identities live in
[`tests/e2e/playwright/helpers/catalogue.ts`](../../tests/e2e/playwright/helpers/catalogue.ts)
and are read from the same JSON the server serves. `fixture-bike-in-stock` belongs
to the journey spec alone — it is the only product whose stock a spec may
change; every read-only spec uses `fixture-bike-sibling`.

## Accessibility exclusions

None exist. If one ever becomes unavoidable it must name the selector, the
rule, the reason and the finding that tracks it, inside
[`a11y.spec.ts`](../../tests/e2e/playwright/a11y/a11y.spec.ts) — a global
disable is not an exclusion, it is the gate being turned off.

## Visual snapshot policy

- Baselines are **committed for Linux** under
  `tests/e2e/playwright/visual/__screenshots__/linux/` — the platform CI runs.
  Windows/macOS runs write their own platform's baselines locally and git
  ignores them.
- **CI never updates a snapshot.** It compares, fails, and uploads the diff
  (`Keep the evidence` step). A missing baseline is a failure too.
- To update after an INTENDED visual change: run
  `npm run test:visual:update` on a Linux-compatible environment (the CI
  runner itself works: download the `playwright-evidence` artifact's actual
  images, review them with eyes, commit them as the new baselines), and say in
  the commit message what changed and why.
- Determinism levers, all already wired: fixture data, local images, DPR 1,
  reduced motion, disabled animations, `document.fonts.ready`, and a mask over
  the one third-party paint (the Turnstile iframe on checkout).

## What can and cannot fail this gate

Failing is the point — every suite has been observed failing before it was
trusted (a wrong stock count, an injected alt-less image, a flipped `dir`
expectation, a 2000px block, a renamed heading; see the introducing PR for the
evidence). What CANNOT fail it: a missing `SANITY_TOKEN`, an empty shop, or a
Vercel preview's environment — the rig does not use any of them. If the
fixture itself breaks, `global-setup.ts` fails every suite with instructions
instead of letting them skip.
