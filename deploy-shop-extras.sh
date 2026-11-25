#!/usr/bin/env bash
#
# Ships the shop extras for Gold Mobile Mechanic: vehicle inspection,
# discount, payments ledger (partial pay, refunds, paid in full), billing
# statuses, owner-only profit, invoice QR, service reminders, customer CSV.
# Also ships the pending white-label pass (shop name read from docs/brand.js
# and SHOP_NAME on the Worker), which was sitting uncommitted in this copy.
#
# Run from YOUR OWN terminal: Claude Code has no wrangler or git push
# credentials. Nothing here texts, emails, or charges anyone.
#
# ORDER: preflight → tests → Worker → app. The Worker goes first: the old app
# ignores the new portal fields, so nothing in the field breaks in between.
# No database migration: every new field lives inside the job's JSON.
# Safe to re-run.
set -euo pipefail
cd "$(dirname "$0")"

WORKER_URL="https://gold-mobile-mechanic-sync.forevergoldai.workers.dev"
PAGES_URL="https://thomasg42.github.io/gold-mobile-mechanic"
VERSION="v38-shop-extras"

echo "==> 1/5  Preflight: GitHub must not be ahead of this copy"
git fetch --quiet origin main
if ! git merge-base --is-ancestor origin/main HEAD; then
  echo "     STOP: GitHub main has commits this copy doesn't. Nothing was deployed."
  echo "     Pull them in first (git pull --ff-only), then run this again."
  exit 1
fi
echo "     ok"

echo
echo "==> 2/5  Tests"
node --test tests/*.test.mjs

echo
echo "==> 3/5  Ship the Worker"
npx wrangler deploy --config wrangler.sync.jsonc
echo -n "     waiting for the portal to carry payments"
first_id() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const c=JSON.parse(s).customers||[];process.stdout.write(c[0]?c[0].id:"")}catch{}})'; }
for attempt in $(seq 1 12); do
  id="$(curl -s "$WORKER_URL/api/portal/customers" | first_id)"
  if [ -z "$id" ]; then
    echo " — no filed invoices to check against; health only"
    break
  fi
  if curl -s "$WORKER_URL/api/portal/customers/$id" | grep -q '"paidCents"'; then
    echo " — live"
    break
  fi
  if [ "$attempt" = 12 ]; then
    echo
    echo "     STOP: the Worker isn't serving the new portal fields yet. The app was NOT pushed."
    exit 1
  fi
  echo -n "."
  sleep 5
done
echo -n "     health: "
curl -s "$WORKER_URL/api/health"
echo

echo
echo "==> 4/5  Ship the app to GitHub Pages"
git add docs sync-worker/index.ts sync-worker/assistant.ts wrangler.sync.jsonc README.md \
  deploy-shop-extras.sh tests/shop-extras.test.mjs tests/birdies-copy.test.mjs tests/invoice-brand.test.mjs \
  tests/stripe-payment-link.test.mjs
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -m "Shop extras: inspection, payments, discount, reminders, invoice QR

Walkaround inspection rated Good / Watch / Needs work, with a note and a
photo per item. Needs-work items drop onto the estimate at \$0 for the
mechanic to price. The customer's link shows ratings and notes, never
photos.

Discount in dollars or percent, taken off before tax. A payments ledger
on every filed invoice: partial payments, refunds, paid in full, removed
rows kept as tombstones. Terms (due on receipt, net 7/15/30) drive a Past
due status; Warranty, Written off and Void can be set by hand. The job
board filters by Owed / Past due / Paid and lists service reminders
coming due. Owner-only profit view. Odometer and unit # on the vehicle.
A QR code on the printed invoice opens the customer's link, made on the
phone with a vendored MIT encoder. Customer list downloads as CSV.

Also ships the pending white-label pass: shop name comes from brand.js
and SHOP_NAME, and the offline cache only clears this app's own caches,
so a second shop's app on the same github.io origin keeps its copy.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
fi
git push origin main

echo
echo "==> 5/5  Wait for Pages to serve the new version"
for attempt in $(seq 1 40); do
  if curl -s "$PAGES_URL/sw.js?nocache=$RANDOM" | grep -q "$VERSION" \
     && curl -s "$PAGES_URL/shop-extras.js?nocache=$RANDOM" | grep -q "ShopExtras"; then
    echo "     LIVE: $PAGES_URL/"
    break
  fi
  if [ "$attempt" = 40 ]; then
    echo "     Pages has not served the new version yet. Re-check in a few minutes:"
    echo "     curl -s \"$PAGES_URL/sw.js\" | head -1   (expect $VERSION)"
    exit 1
  fi
  sleep 15
done

echo
echo "On the phone: close and reopen the app once. Open a test job, rate one"
echo "inspection item, record a \$1 payment, then remove it. Check the customer"
echo "link YOURSELF before any customer sees it."
