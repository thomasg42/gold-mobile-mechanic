#!/usr/bin/env bash
#
# Ships v46 (2026-12-24) for Gold Mobile Mechanic:
#   On a phone, each stepper on an estimate line (labor hours, a part's cost)
#   takes the whole row. In half a row its box was about 20px wide at 390px:
#   the hours were cut off, and a part's cost box slid under its own + button,
#   so a tap on the cost added $5. Toasts ("Auto saved") no longer catch taps
#   meant for the box underneath. Found by the browser test's first real runs
#   on Thomas's Mac; that test now measures every box on a line, and its two
#   older flows were fixed for the v44 screens. Step 5 reads each live file
#   whole (serves), because `curl | grep -q` under pipefail false-failed the
#   v45 wait.
# The previous release script (v45, run 2026-12-23 22:55) is kept as
# previous-2026-12-23-v45-deploy-app.sh.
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
  docs/job-flow.css docs/sw.js
  tests/invoice-brand.test.mjs tests/phone-stays-put.test.mjs tests/tap-through.browser.mjs README.md
  00-CURRENT-deploy-app.sh previous-2026-12-23-v45-deploy-app.sh
)
git add -- "${files[@]}"
git diff --cached --check
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -q -F - <<'MSG'
Steppers get the whole row on a phone; toasts never catch a tap (v46)

On a phone, the labor hours and part cost steppers on an estimate line sat
in half a row, which left the box about 20px wide at 390px: the hours were
cut off, and a part's cost box slid under its own + button, so tapping the
cost added $5 instead of opening the box. Each stepper now takes the whole
row below 720px, with slimmer padding inside the box. The "Auto saved" toast
(3.6 s after every save) no longer catches taps meant for the box under it.

Found by the browser tap-through's first real runs (Chrome, phone layout).
The estimate flow now measures every box on a line and checks that a tap on
its middle lands on it; its estimate and clients flows were fixed for the
v44 Estimate | Invoice switch and the client grouping. The CSS test guards
both rules. The deploy wait reads each live file whole, because
`curl | grep -q` under pipefail failed on a large file that was live.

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
     && serves job-flow.css ".estimate-line-edit .line-cost" \
     && serves job-flow.css "102px)); pointer-events: none"; then
    echo "LIVE: $PAGES_URL/ ($VERSION)"
    exit 0
  fi
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
