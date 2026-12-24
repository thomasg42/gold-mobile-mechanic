#!/usr/bin/env bash
#
# Ships v45 (2026-12-23 eval fixes) for Gold Mobile Mechanic:
#   With the phone keyboard up, the field he is typing in now lands below the
#   top bar AND the open tab's riding header (v44 counted only the bar), and
#   a jump to a card ("Edit details") stops below both. "All clients" goes
#   back to the same spot in the client list, on that client. Adds the eval's new
#   checks: the phone tap-through (every tab, pick, stepper, chip, home tab,
#   wizard choice), hostile AI output (Worker, phone, paper, portal), and the
#   browser tap-through updated for the v44 tabs.
#   Smooth on the phone (Thomas, same day): typed work saves the moment iOS
#   takes the app off the screen, and the next open comes back on the same
#   job, tab, scroll and half-typed boxes (New Job wizard step too). The
#   phone's own copy draws first, so a weak signal never blanks the job list
#   or stalls + New job; a late cloud copy neither wipes his typing nor gets
#   overwritten by an old screen. No double-tap zoom, no sideways text
#   inflation, no live blur behind the sticky bar.
# The previous release script (v44, run 2026-12-23 19:40) is kept as
# previous-2026-12-23-v44-deploy-app.sh.
#
# Run from YOUR terminal (Claude Code has no wrangler or git push access).
# ORDER: preflight -> tests -> Worker (only if its code changed) -> app.
# No database migration. Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")"

WORKER_URL="https://gold-mobile-mechanic-sync.forevergoldai.workers.dev"
PAGES_URL="https://thomasg42.github.io/gold-mobile-mechanic"
VERSION="$(sed -n 's/^const CACHE = "gold-mobile-mechanic-\(.*\)";.*/\1/p' docs/sw.js)"
[ -n "$VERSION" ] || { echo "Missing app cache version"; exit 1; }

echo "==> 1/5  Preflight: on main, nothing staged, GitHub not ahead of this copy"
[ "$(git branch --show-current)" = main ] || { echo "     STOP: not on main."; exit 1; }
git diff --cached --quiet || { echo "     STOP: there are staged edits already. Nothing was deployed."; exit 1; }
git fetch --quiet origin main
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "     STOP: GitHub main has commits this copy doesn't. Nothing was deployed."
  echo "     Pull them in first (git pull --ff-only), then run this again."
  exit 1
fi
echo "     ok ($VERSION)"

echo
echo "==> 2/5  Tests (Gold and Birdie's copies)"
node --test tests/*.test.mjs

echo
echo "==> 3/5  The Worker"
# The live Worker was deployed from what is on GitHub main. Unchanged code is
# not redeployed.
if git diff --quiet origin/main -- sync-worker/ wrangler.sync.jsonc; then
  echo "     Worker code unchanged since the last deploy: not redeployed"
else
  npx wrangler deploy --config wrangler.sync.jsonc
fi
echo -n "     checking the Worker"
for attempt in $(seq 1 12); do
  if curl -s "$WORKER_URL/api/health" | grep -q '"assistant":true'; then
    echo " — up, assistant key present"
    break
  fi
  if [ "$attempt" = 12 ]; then
    echo
    echo "     STOP: the Worker health doesn't report assistant:true. The app was NOT pushed."
    echo "     Check: curl -s $WORKER_URL/api/health   (expect \"assistant\":true)"
    exit 1
  fi
  echo -n "."
  sleep 5
done

echo
echo "==> 4/5  Ship the app to GitHub Pages"
files=(
  docs/app.js docs/job-flow.css docs/styles.css docs/sw.js
  tests/invoice-brand.test.mjs tests/tap-through-phone.test.mjs tests/ai-hostile-output.test.mjs
  tests/phone-stays-put.test.mjs
  tests/tap-through.browser.mjs tools/check-ai-hours.mjs README.md
  00-CURRENT-deploy-app.sh previous-2026-12-23-v44-deploy-app.sh
)
git add -- "${files[@]}"
git diff --cached --check
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -q -F - <<'MSG'
Keyboard clear of the riding header; app stays put on the phone (v45)

With the phone keyboard up, the field being typed in now scrolls clear of
the top bar and the open tab's sticky header; v44 counted only the bar, so
a field could sit under the header. A jump to a card stops below both
(scroll-padding-top from the measured bar plus the header). "All clients"
returns to the same spot in a long client list, on the client he opened,
as Back already did on the job cards.

New checks from the 2026-12-23 eval: a phone tap-through of every tab,
inspection pick, stepper, rate chip, home tab and wizard choice (no
redraws, drafts kept, one save per tap), proven to fail on six planted
bugs; hostile AI output (extra labor money, runaway and Infinity numbers,
oversize lists, markup in every text field) checked through the Worker,
the work order, the paper and the customer portal, proven on seven
planted bugs; and the browser tap-through updated for the v44 tabs.

Smooth on the phone: typed work is saved the moment iOS takes the app off
the screen (visibilitychange/pagehide), and the screen is noted: job, open
tab, scroll, open panels, half-typed payment, reminder and time-sheet boxes,
and the New Job wizard step. The next open, even a home-screen app starting
over at its first page, comes back there. The phone's own copy is drawn
before the cloud answers, so a weak signal never blanks the job list, and
+ New job opens on the tap. A cloud sync saves the open page first only when
he typed since it was drawn, and redraws a page whose job the cloud
replaced, so neither his typing nor another phone's change is lost. An
empty phone says its jobs are on the way instead of "none". No double-tap
zoom (touch-action), no sideways text inflation, and a solid top bar
without a per-frame blur. Ten new tests (nine on the phone harness, one
on the CSS), proven on nineteen planted bugs, and four browser flows.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
MSG
fi
git push --quiet origin main

echo
echo "==> 5/5  Wait for Pages to serve $VERSION"
# serves FILE TEXT: the live FILE contains TEXT. It reads the whole file before
# matching. Never write `curl ... | grep -q` here: grep -q quits at the first
# match, curl's next write fails (exit 23), and pipefail turns a live page into
# ten minutes of "not serving yet" (v45 deploy, 2026-12-23, on styles.css).
serves() {
  local body
  body="$(curl -s "$PAGES_URL/$1?nocache=$RANDOM")" || return 1
  [[ "$body" == *"$2"* ]]
}
for attempt in $(seq 1 40); do
  if serves sw.js "$VERSION" \
     && serves job-flow.css "scroll-padding-top" \
     && serves styles.css "touch-action: manipulation" \
     && serves app.js "gold-mobile-mechanic-screen-v1"; then
    echo "LIVE: $PAGES_URL/ ($VERSION)"
    exit 0
  fi
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
