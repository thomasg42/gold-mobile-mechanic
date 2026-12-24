#!/usr/bin/env bash
#
# Ships the guided job flow (v44, 2026-12-23) for Gold Mobile Mechanic:
#   New Job wizard, tabbed work order, Recommend -> estimate, the app's own
#   pricing math (labor % and parts markup from the gear), Estimate | Invoice
#   switch, home 1-2-3 (clients & vehicles, job cards, appointments), the
#   estimate/invoice paper in the mechanic's own layout, Birdie's Finish
#   invoice check + payment-link prompt, VIN and fine print on the portal.
# Also carries the unshipped 2026-12-18 work (work order drafts, navigation,
# clock and offline saves), which v44 was built on.
#
# Run from YOUR terminal (Claude Code has no wrangler or git push access).
# ORDER: preflight -> tests -> Worker -> app. The Worker goes first: the live
# v42 app ignores the new part prices and portal fields, so it keeps working.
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
echo "==> 3/5  Ship the Worker (AI part prices for the estimate, VIN + fine print on the portal)"
npx wrangler deploy --config wrangler.sync.jsonc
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
  docs/app.js docs/index.html docs/job-flow.js docs/job-flow.css docs/shop-extras.js docs/sw.js
  docs/portal.html docs/portal.js docs/styles.css
  sync-worker/assistant.ts sync-worker/index.ts
  tests/ai-estimate.test.mjs tests/anya-agent.test.mjs tests/estimate-approval.test.mjs
  tests/github-pages.test.mjs tests/invoice-brand.test.mjs tests/shop-extras.test.mjs
  tests/job-flow.test.mjs tests/tap-through.browser.mjs
  00-CURRENT-deploy-app.sh previous-2026-12-18-deploy-app.sh
)
git add -- "${files[@]}"
git diff --cached --check
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -q -F - <<'MSG'
Guided job flow: wizard, tabbed work order, the app's own pricing (v44)

New job asks one thing at a time (car, repair or inspection, the work).
The work order folds into tabs, one open at a time: customer and vehicle
history, inspection, the Estimate | Invoice document, clock, parts.
Recommend sends the inspection picks to the AI; the AI returns book time
and rough high-side part prices only, and the app adds the shop's labor %
and parts markup from the gear. Hours and prices step up and down; what
the shop makes shows to the owner, never the customer. Home is 1-2-3:
clients and vehicles, job cards, appointments. The estimate and invoice
print in the mechanic's own layout (shop block, logo, scan code, VIN,
parts and labor tables, fine print, Balance Due). Birdie's Finish invoice
check and payment-link prompt now live in the shared code. The portal
shows the VIN and the shop's fine print. Includes the unshipped 12-18
work order drafts, navigation and offline saves.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
MSG
fi
git push --quiet origin main

echo
echo "==> 5/5  Wait for Pages to serve $VERSION"
for attempt in $(seq 1 40); do
  if curl -s "$PAGES_URL/sw.js?nocache=$RANDOM" | grep -q "$VERSION" \
     && curl -s "$PAGES_URL/job-flow.js?nocache=$RANDOM" | grep -q "root.JobFlow"; then
    echo "LIVE: $PAGES_URL/ ($VERSION)"
    exit 0
  fi
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
