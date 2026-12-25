# Gold Mobile Mechanic

Installable GitHub Pages app for running vehicle jobs from clock-in through
invoice handoff.

- Canonical live app: <https://thomasg42.github.io/gold-mobile-mechanic/>
- Public source: <https://github.com/thomasg42/gold-mobile-mechanic>
- Job/time data: private Cloudflare D1 ledger behind an authenticated sync API
- Receipt images: private D1 receipt records, cached in IndexedDB on each phone

GitHub Pages is the only user-facing app URL. Each phone is paired once with the
owner PIN and stores a device token, which it sends to the hidden API as an
authorization header; neither the PIN nor the token is ever committed to GitHub.
D1 is the source of truth for jobs, timer intervals, append-only clock events,
and receipt files. Each phone keeps a last-known recovery copy and queues
changes while offline.

## Pairing and the sync gate

Every route that can read or change a customer's record requires a paired
device. Three routes are public on purpose: `/api/health`, `/api/public/*`
(the website's booking calendar), and `/api/portal/*`, the customer invoice
portal, which publishes filed bills and deliberately withholds phone numbers,
email addresses, receipts, cost basis, the clock ledger, and any job still in
progress — with one exception: `/api/portal/estimates/:token` serves a sent
estimate (first name, vehicle, priced lines, the mechanic's note) to whoever
holds its link, and takes the customer's signed answer. It is never listed;
the token is 128 random bits, and pulling the estimate back kills the link.
See "Estimates and customer approval" below.

Pairing a phone: open the app, enter the six-digit PIN when it asks. Once, per
device. The PIN is exchanged at `POST /api/pair` for a device token — an HMAC of
a random per-device id keyed on the PIN — and the token is what every later
request carries. The PIN itself is never stored on the phone and never becomes
the API credential, so the value sent a hundred times a day is a full signature
rather than six guessable digits. `/api/pair` is capped at eight attempts an
hour per caller.

**This gate was missing between 2026-07-31 and 2026-09-12.** It was removed in
4617d89 as "low-stakes; open access is fine" — true of a database with no real
customers in it, and untrue by the time it had six. For those six weeks
`GET /api/jobs` returned every customer name, phone number, cost basis and clock
entry to anyone who read the Worker URL out of this public repository's
JavaScript. If that window matters for a disclosure or a customer conversation,
that is the date range.

Rotating the PIN (do this if a phone is lost — it revokes every paired device at
once, and each one re-pairs by entering the new PIN):

```bash
wrangler secret put OWNER_PIN --config wrangler.sync.jsonc
```

Never commit a PIN, a device token or a Worker secret to this repository, the
wiki, or a log.

## Operator workflow

1. **Add invoice** opens the sheet. Every car already on the ledger is listed
   at the top — tap one and the customer and vehicle fill themselves in. Fill
   the rest by thumb, or tap **Talk to Anya** and just say it, all in one go if
   you want: she takes every field out of what you said, asks only for what is
   genuinely still missing, and writes each answer into the real form input as
   you go. Anything you mention that is not a field — a worn part, something to
   check next visit — goes to the notes that print on the invoice. She reads the
   sheet back and saves nothing until you say yes, and starts the clock on the
   new job if you told her to. The server assigns a durable
   `GMM-YYYYMMDD-XXXX` job ID.
2. Clock in. Pause/resume as needed. Every action writes both the current
   interval and an append-only clock-history event. A unique mutation ID makes
   retries safe if mobile service drops after the server receives an action.
3. Take receipt photos from the phone camera. Images are stored under
   `jobs/{jobId}/receipts/` and their vendor, amount, filename, MIME type, and
   timestamp are stored with the job.
4. Save the mechanic's suggestions. They print directly on the invoice.
4a. Correct anything, any time. Every card on a work order carries an Edit
   button — customer name, caller's phone, email, vehicle, plate, agreed work,
   materials, hourly rate, and suggestions are all editable after creation and
   sync back to the cloud ledger on save.
5. Clock out at the bottom of the job. This freezes billable work time.
6. Review the receipt folder. Invoice creation stays locked until clock-out and
   this explicit review are both complete.
7. Create the invoice. Labor is calculated from work seconds × hourly rate;
   agreed materials are added separately. Download or share the invoice with
   embedded receipt images, or open the prepared customer email.
8. Send the customer their invoice link. The filed-invoice card shows a
   permanent portal link — `portal.html#customer/<id>` — that opens straight to
   that one customer's filed invoices. **Copy link** puts it on the clipboard,
   and the prepared email already carries it. The `<id>` is a hash of the
   customer's name and phone (matching the sync worker), so correcting either
   one afterward mints a new link.
9. Unsubmit an invoice if something has to change. **Unsubmit invoice** (on the
   filed-invoice card and at the bottom of the work order) reopens the job
   clocked out, withdraws the filed invoice so it leaves the customer portal,
   and unlocks every field. Billable time, intervals, and the clock ledger are
   untouched. Fix what's needed, clock back in if you owe more time, then hit
   Finish Project to file it again.
10. Fix the customer or vehicle on a filed invoice without unsubmitting
   (v47). The Customer & vehicle card and **Edit details** still work after
   filing: name, phone, email, vehicle, plate, VIN. The work and the money
   stay locked, and the filed bill is untouched. Only boxes he typed in are
   saved there, because the cloud keeps `payments` from whichever copy is
   newer and an untouched page read back would tidy a field. A new name or
   phone gives the customer a new portal link (step 8).

The app does not claim an email was sent before the phone's mail/share sheet
confirms it. Fully automatic Gmail sending is a separate connected-backend
feature and must retain the sending authorization gate.

## Put the GitHub app on a phone

- iPhone: open the paired GitHub Pages link in Safari, tap **Share**, then
  **Add to Home Screen**.
- Android: open the paired GitHub Pages link in Chrome, open the browser
  menu, then choose
  **Install app** or **Add to Home screen**.

The pairing fragment is stripped immediately after the key is stored locally.
The cloud ledger then returns after reloads, app restarts, deployments, and
device changes. **Backup data** remains available as a second recovery path.

## Architecture

| Layer | Implementation |
|---|---|
| Canonical phone UI | Static PWA under `docs/`, hosted by GitHub Pages |
| Private sync API | Cloudflare Worker; implementation endpoint, never the app URL |
| Authoritative job state | Private D1 records, one JSON ledger per job |
| Authoritative receipt images | Private D1 receipt records |
| Mobile recovery | LocalStorage/IndexedDB cache plus pending job and receipt queues |
| Clock history | Time intervals plus append-only `eventHistory` records |
| Offline shell | Service worker; queued changes replay when online |
| Source control | Public GitHub repository, `main` |

## Source map

```text
app/
  MechanicApp.tsx                 Server-backed job-board and job-detail UI
  globals.css                     Charcoal, paper, and antique-gold design system
  api/jobs/route.ts               List and create jobs
  api/jobs/[jobId]/route.ts       Read/update suggestions, email, receipt review
  api/jobs/[jobId]/timer/route.ts Clock-in, break start/end, clock-out state machine
  api/jobs/[jobId]/receipts/      Camera receipt upload to R2
  api/jobs/[jobId]/invoice/       Invoice validation and calculation
  api/receipts/[receiptId]/       Private receipt retrieval
db/
  schema.ts                       Jobs, entries, materials, receipts, invoices
  store.ts                        Bindings and idempotent runtime schema
  jobs.ts                         Job hydration and billable-time calculation
drizzle/                          Deployable D1 migration
public/og.png                     Matching charcoal/gold social card
tests/rendered-html.test.mjs      Product-shell and workflow contract checks
docs/
  index.html                      Canonical GitHub Pages phone shell
  styles.css                      Matching responsive charcoal/gold design
  sync-auth.js                    Device pairing: the PIN exchange and the Authorization header
  app.js                          Cloud sync, offline recovery, timers, receipts, invoices
  assistant.js                    Anya: the sheet conversation, and the chat that can act on a job
  voice.js                        The spoken turn — mic, silence detection, type-instead
  voice-config.js                 Wording for the scripted receipt and closeout interviews
  icon-192.png / icon-512.png      Home-screen and install icons
  manifest.webmanifest            Home-screen installation metadata
  sw.js                           Offline application shell
tests/github-pages.test.mjs       Public phone-edition contract checks
sync-worker/
  index.ts                        Authenticated jobs and receipts API; owns the pairing gate
  assistant.ts                    Anya's Anthropic proxy — holds the API key, runs no job changes
  migrations/                     Private durable D1 schema
wrangler.sync.jsonc               Backend deployment configuration
```

## Data model

- `jobs`: customer, vehicle, labor rate, agreed work, suggestions, status,
  receipt-review flag, start/end timestamps.
- `time_entries`: `work` or `break`, with independent start/end timestamps, and
  a `voided` tombstone. A worked time removed by hand is tombstoned rather than
  deleted: the Worker merges `timeEntries` as a union of ids, so a spliced row
  would be handed straight back on the next sync and billed again. `voided` is
  monotonic in that merge — once true, a phone still holding the live copy
  cannot turn it back off.
- `eventHistory`: append-only clock-in, pause, resume, and clock-out records
  stored with each synchronized job, plus `time_added` / `time_edited` /
  `time_removed` for hand-entered work. Those three are deliberately NOT posted
  to `/api/jobs/:id/events` — that route accepts `clock_in` and `clock_out`
  only — and they are labelled "by hand" wherever they are shown. A hand entry
  is not a tap and the audit trail never claims it was.
- `materials`: agreed description, quantity, and unit cost.
- `receipts`: job ownership, image bytes, MIME type, filename, vendor, amount,
  and timestamp.
- `invoices`: one invoice per job, calculated labor/material/total cents,
  recipient email, status, and timestamp. Since estimates: `quotedCents` and
  `quotedLines` (approved estimate parts/fees), `shopSuppliesCents`, `taxCents`,
  `depositCents`, `balanceDueCents`, and `flatLabor` (labor came from an
  approved estimate rather than hours × rate).
- `estimate` (inside the job body): `status` (`draft` → `sent` → `responded`),
  `token`, `lines` (`kind` labor/part/fee, `description`, `quantity`,
  `unitCents`, `decision`), `taxRatePct`, `shopSuppliesPct`, `depositCents`
  (asked for), `notes`, `sentAt`, `respondedAt`, `signatureName`,
  `convertedAt`, `appliedScope`. Job-level `taxRatePct`, `shopSuppliesPct`,
  `depositCents` (received), `quotedLines` and `flatLaborFromEstimate` are what
  the invoice bills.

Money is stored as integer cents. Timestamps are stored as ISO UTC values.

## Timer state machine

```text
draft
  -> clock_in -> in_progress
  -> break_start -> on_break
  -> break_end -> in_progress
  -> clock_out -> completed
  -> receipt review + create invoice -> invoiced
```

Invalid transitions return HTTP `409`. Clock-out is unavailable during a break.

### Work he did without touching the clock

Under the timer on every work order is a **time sheet**: one row per span he
actually worked — date, clock in, clock out, **Done** — added as many times as
he wants. A saved row is billable time exactly like a tapped clock-in, and it
takes a job that was never clocked into from `draft` to `clocked_out`, which is
what enables Finish Project.

It refuses rather than guesses, because every row is money on a customer's
invoice:

| Refused | Why |
|---|---|
| A span overlapping one already saved | Bills the same minutes twice; the message names the clash |
| A start or end in the future | Bills hours nobody has worked yet (a minute of slack for clock drift) |
| A missing date, clock-in, or clock-out | A row that looked saved but was not is a day billed at zero |
| Longer than 24 hours | A typo, not a shift — split it |

A clock-out earlier in the day than the clock-in is read as a shift that ran
**past midnight**, not as a typo, and the toast says "next day".

The span he is currently standing in shows as *On the clock now*: its start is
correctable, it has no remove button, and correcting it never creates a second
span. Unsaved rows live outside the job, so a Done on one row never wipes
another row he was halfway through typing — and nothing reaches the invoice
until that row's own Done.

## Anya

Two surfaces, one model, one endpoint group on the Worker. **The phone never
holds an API key** — every turn goes to `/api/assistant/*`, which is locked to
the GitHub Pages origin and rate-limited per caller, exactly like the voice
routes.

| Surface | Where | What it does |
|---|---|---|
| **Talk to Anya** | Top of the Add invoice sheet | Fills the sheet by conversation (`/api/assistant/invoice`). Returns structured JSON, never prose — a misheard sentence cannot land in a customer record as if it were a value. |
| **Ask Anya** | Board only | A real chat (`/api/assistant/chat`). Repair help with the video first, and she can act on the open job. Taken off the vehicle screen on 2026-11-16 (Thomas): on a job, Anya's work is the invoice, not a chat. |
| **AI book time & parts** | Estimate card, and automatically once when a job is created | One structured call (`/api/assistant/estimate`). See "AI estimate" below. |

Both stay hidden until `GET /api/health` reports `assistant: true`, so a button
that would always fail is never shown.

### What she can actually do, and who runs it

Web search runs on Anthropic's servers. Every job-changing tool runs **on the
phone** — the Worker returns the call unexecuted, the app applies it through the
same function the button calls, and the outcome goes back as a tool result. The
Worker never touches a job: the phone is what holds the offline queue, the sync
state and the timer, and a change made around it is a change the app does not
know it made.

| Tool | What it does | Refuses when |
|---|---|---|
| `clock_in` | Starts billable time | Already on the clock, or no job open |
| `clock_out` | Stops billable time | Not on the clock |
| `log_worked_time` | Records a span he worked but never clocked | Overlap, future time, missing date/start/end — the same refusals as the button |
| `add_note` | Appends to the notes that print on the invoice | Empty note |
| `set_agreed_work` | Replaces what the invoice bills against | Empty description |

A refusal goes back as `is_error`, so she reports what actually happened. "You're
on the clock" said over a clock that never started is unbilled labour.

Nothing is possible when no job is open, and everything is refused on a job whose
invoice is already filed — she says to unsubmit it first.

### Phone first

This is used one-handed, outdoors, on a phone, with the truck still in front of
him. The layout is built at phone width and only widens past 620px. Three rules
in `styles.css` are load-bearing and are pinned by a test, because all three fail
silently: 16px minimum on any input (below that iOS zooms the page on focus and
never zooms back), `dvh` rather than `vh` (or the keyboard buries the composer),
and `env(safe-area-inset-bottom)` on the composer (or it sits under the home
indicator). Tap targets are 48px and up.

**Two rules in her prompts are not decoration, and must not be softened:**

- **Pricing is never invented.** The agent asks for the labor rate and uses
  exactly what it is told. It never suggests one.
- **Specs are never guessed.** A torque figure, capacity, clearance or
  tightening sequence must come from a source the agent actually searched that
  turn, or it has to say it could not confirm it. A wrong torque number on a
  steering or suspension fastener is a safety failure, not a bad answer.

The Worker also overrules the model on completeness: `ready` is refused while
any of customer name, make, model, agreed work or labor rate is blank, and the
form's own validation still runs on submit. The model's opinion is an opinion.

### Turning it on

```bash
wrangler secret put ANTHROPIC_API_KEY --config wrangler.sync.jsonc
wrangler deploy --config wrangler.sync.jsonc
curl -s https://gold-mobile-mechanic-sync.forevergoldai.workers.dev/api/health
# -> {"ok":true,...,"assistant":true,"locked":true}
```

`locked` reports whether `OWNER_PIN` is set. If it is ever `false`, the Worker
refuses every protected route rather than serving them — a deploy that lost its
secret fails closed and is visible here.

### When the voice stops working

`"voice":true` in `/api/health` means an ElevenLabs key is SET, not that it
WORKS. If the key expires or the plan lapses, every `/api/voice/*` call returns
502 and the app falls back to the phone's own speech engine, saying so in the
panel. Confirm with:

```bash
curl -s -X POST -H "Origin: https://thomasg42.github.io" \
  -H "Content-Type: application/json" -d '{"text":"test"}' \
  https://gold-mobile-mechanic-sync.forevergoldai.workers.dev/api/voice/tts
```

A JSON error rather than audio bytes means the key, not the app, is the
problem. (This route now also requires a paired device; add
`-H "Authorization: Bearer <token>"` from a paired phone to test it end to end.)

Costs run on the Anthropic API: Claude Opus 5 tokens on every turn, plus a
billable web search per shop-mode lookup. The per-caller cap
(`ASSISTANT_RATE_LIMIT`) is a runaway guard, not a budget — set a spend limit
in the Anthropic console if that matters.

## Estimates and customer approval

The **Estimate & approval** card on every open job prices the work line by
line — **Labor** (hours × rate, defaulting to the job's rate), **Part**,
**Fee** — with a sales tax %, shop supplies % of labor, a deposit to ask for,
and a note. **Saved jobs** keep a set of lines for reuse (on this phone only).

1. **Send for approval** mints a 128-bit token; **Share link** waits until the
   job has actually reached the cloud (a link shared offline would be dead),
   then opens the share sheet with a ready-to-send text.
2. The customer opens `portal.html#estimate/TOKEN`, approves or declines each
   line (or **Approve all**), types their full name and ticks the agreement
   box. The Worker requires every line answered, a name, and the box, and an
   answer is final for that link (409 after).
3. **Check for answer** pulls it in. **Put approved work on the invoice**
   copies the approved lines onto the job: approved labor becomes a flat labor
   charge (the labor card says so and offers **Bill by the timer instead**),
   approved parts and fees bill as quoted lines, receipts still add on top,
   tax/supplies carry over, and the approved scope is added to the agreed
   work once (a later approval replaces it, never stacks it).
4. **Pull back to edit** / **Change & resend** clears the token — the old link
   stops working — and a resend starts a fresh approval.

**Protecting the answer.** The customer's answer is written by the Worker,
not a phone, so two rules keep it: `mergeEstimate` keeps a stored answer when
a phone pushes an older copy of the same link still marked `sent`, and every
write to a job row (phone save or customer answer) is a compare-and-swap on
the row's previous contents, retried up to four times and otherwise answered
`503` so the phone keeps the job queued.

**Deposits and tax.** **Deposit received** (cash or card already taken) comes
off the balance due on the invoice, the portal, the email, and the Stripe link,
which charges the balance. A deposit that covers the whole bill gets a plain
"nothing left to charge" instead of a Stripe error. Tax and shop supplies can
also be set straight on the running invoice for jobs with no estimate; both
default to 0% (Montana has no sales tax).

## AI estimate (book time & parts)

When a job is created — by the form or by **Ask Anya to create invoice** — and
it has a make, model and agreed work, the phone asks the Worker once for an AI
estimate. **AI book time & parts** on the estimate card asks again (a redo
replaces the AI's own lines and keeps every line typed by hand).

- **One call, no tools, never retried.** `POST /api/assistant/estimate` with the
  vehicle and the work → Claude Opus 5.5 at low effort, structured JSON, the
  server-side refusal fallback on (`fallbacks: "default"`). Behind the PIN gate,
  app origin only, and the shared assistant rate limit (40 per 5 minutes).
- **What comes back, per job:** a title, AI-estimated flat-rate hours, the
  parts, and the consumables people forget (sealant, gaskets, fluids, one-time
  hardware), each part with a rough retail price range (since 2026-12-23).
  Hours outside (0, 40] are dropped, never shown; a price that is negative,
  unreadable or over $5,000 comes back as $0; extra fields never pass.
- **What lands on the phone (v44):** one labor line per job at book hours plus
  the shop's labor % (gear) times the job's rate, and a part line per part and
  consumable at the high side of the AI's range plus the shop's parts markup
  (gear). No range came back: $0, for him to price. Hours and part costs step
  up and down; what the shop makes shows to the owner only. On a phone each
  stepper takes the whole row (v46), so the number stays readable and a
  part's cost box never sits under its own + button.
- **It is an AI estimate, never book time.** Every AI line is tagged
  "AI estimate — verify"; the estimate will not send until every line is
  priced; sending with AI lines asks "Did you check them?" first. The model
  never prices labor or totals: labor money is always the app's math from his
  own rate and percentages.
- **No licensed labor guide feeds it.** The CHARM tables in the vault are
  internal-only and stay off a customer-facing app (Thomas's rule in
  `Cars/book-times/README.md`). They are used as an answer key instead:
  `tools/check-ai-hours.mjs` runs the estimator on eight E30 jobs and prints
  the AI's miss against real book time and whether its part prices look sane,
  then three hostile cases (a prompt injection, vague work, cheap-price
  pressure) that fail the run if the model is steered. It makes 11 billed
  calls (about $0.30), so run it on purpose; it reads the CSV from the vault
  and copies none of it here. `tests/ai-hostile-output.test.mjs` checks, for
  free, that whatever the model returns stays text and never becomes money.

## Card payments (Stripe link)

Every filed invoice has **or send Stripe link**, and tapping **Share invoice**
offers it as a follow-up. One tap, and the Worker:

1. reads the bill from the cloud copy of the invoice (never from the phone's
   request — the phone syncs first),
2. finds the Stripe customer by email or creates one (name, email, phone),
3. creates the invoice line plus a **Card processing fee** line,
4. creates a single-use, card-only Payment Link tagged with the job and
   invoice number, and stores it in `stripe_payment_links`,

then the phone opens the share sheet with a ready-to-send text. The same bill
tapped twice returns the same link. A reopened and refiled bill gets a new link
and the old one is switched off at Stripe.

**The fee.** Stripe takes its cut of the *gross* charge, so the fee is grossed
up: `total = ceil((bill + 30¢) / (1 − 2.9%))`. That leaves the shop the exact
bill — except that it is capped at **3% of the bill** (the Visa surcharge
ceiling), which costs the shop at most about 30¢ on small bills. Standard
payouts to the bank are free, so there is no deposit fee to add unless Instant
Payouts are used. All four numbers are Worker vars with these defaults:
`STRIPE_FEE_PERCENT=2.9`, `STRIPE_FEE_FIXED_CENTS=30`,
`STRIPE_PAYOUT_FEE_PERCENT=0` (1.5 for Instant Payouts), `CARD_FEE_CAP_PERCENT=3`
(0 removes the cap).

**Turning it on:** `./deploy-stripe-link.sh` from your own terminal. It applies
migration 0005, asks for a restricted Stripe key (write on Customers, Products,
Prices, Payment Links only), deploys the Worker, then ships the app.
`/api/health` reports `cardPayments: true` once the key is set — that means the
key is present, not that Stripe accepts it; the first real link is the test.

## Local development

Requirements: Node 22.13 or newer.

Server-backed reference:

```bash
npm install
npm run dev
```

GitHub Pages phone edition:

```bash
python3 -m http.server 8000 --directory docs
```

Open `http://localhost:8000`. Localhost is allowed by the sync API for testing.

## Validation

```bash
npm test
npm run test:pages
npx tsc --noEmit
npm run lint
npm audit --omit=dev
```

Verified on July 26, 2026:

- Production build passes.
- Two Node tests pass.
- Strict TypeScript passes.
- ESLint passes.
- Production dependency audit reports zero known vulnerabilities.
- Full real API lifecycle passes:
  create → clock in → break start/end → receipt upload/retrieval → suggestions →
  clock out → receipt review → invoice.
- The GitHub Pages contract covers authenticated cloud persistence, device-local
  recovery, receipt backup/restore, clock history, install metadata, and an
  offline shell.
- The pause/restart test creates a job, clocks in, pauses, fully restarts the
  runtime, verifies the open break and history, resumes, clocks out, restarts
  again, and verifies all four clock events and all three intervals.

## Publishing

GitHub Pages serves the only live app from `main:/docs`. The Worker is a hidden,
authenticated persistence API and must not be presented as a user-facing URL.
A normal push to `main` publishes the app after GitHub finishes its Pages build.

## Reusing this for another service business

The customer-facing invoice, estimate text, card-payment text, and the name on
the Stripe charge all read one shop record. This deployment is Gold Mobile
Mechanic: `docs/brand.js` on the phone, and `SHOP_NAME` in `wrangler.sync.jsonc`
on the charge. Jay Smith's ready copy is
`FGA-AIOS/clients/birdies-fleet-service/operations/invoice-brand.js`. It is not
loaded here. Copying that file over `docs/brand.js` and setting `SHOP_NAME` is
the rebrand. It does not create his ledger, PIN, or Stripe account.

1. Copy the repository into a new isolated project.
2. Replace `docs/brand.js` and set `SHOP_NAME`. Leave the phone blank until that shop's number is confirmed.
3. Update both the GitHub Pages files in `docs/` and the server-backed reference
   when the workflow itself changes.
4. Publish `/docs` through a new GitHub Pages repository.
5. Provision a separate Worker, database, and sync secret. Never reuse another
   business's storage or credentials.
6. Build and run the full lifecycle before deployment.
7. Add direct email only through an authorized backend with explicit sending
   controls.
