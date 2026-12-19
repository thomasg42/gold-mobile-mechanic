#!/usr/bin/env bash
#
# Ships sign-in, Pay Now, text-the-invoice and the fleet view for Gold
# Mobile Mechanic: the shop's own sign-in card with "stay signed in on this
# phone", a Pay Now button on the customer's page (only when the card link
# matches what is owed), a Text button that opens Messages with the invoice
# link written, and per-customer trucks, money owed and a printable statement.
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
VERSION="$(sed -n 's/^const CACHE = "gold-mobile-mechanic-\(.*\)";.*/\1/p' docs/sw.js)"
[ -n "$VERSION" ] || { echo "Missing app cache version"; exit 1; }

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
echo -n "     waiting for the portal to carry Pay Now"
first_id() { node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{const c=JSON.parse(s).customers||[];process.stdout.write(c[0]?c[0].id:"")}catch{}})'; }
for attempt in $(seq 1 12); do
  id="$(curl -s "$WORKER_URL/api/portal/customers" | first_id)"
  if [ -z "$id" ]; then
    echo " — no filed invoices to check against; health only"
    break
  fi
  if curl -s "$WORKER_URL/api/portal/customers/$id" | grep -q '"payUrl"'; then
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
  deploy-signin-fleet.sh tests/voice-fallback.test.mjs tests/shop-extras.test.mjs tests/birdies-copy.test.mjs tests/invoice-brand.test.mjs \
  tests/stripe-payment-link.test.mjs tests/sync-auth.test.mjs
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -m "Sign-in card, Pay Now, text the invoice, fleet view

The shop's own sign-in card replaces the browser PIN popup: its name,
mark and color, a wrong PIN asks again on the same card, and \"Stay
signed in on this phone\" is on by default (off keeps it for this
session only). Sign out sits with Sync and Backup.

The customer's page shows Pay Now when the card link was made for
exactly what is still owed; a stale link is hidden so it cannot
overcharge. Text it opens the phone's Messages with the invoice link
(and the card link) written; the owner presses send. Every customer
card lists their trucks by unit, what they owe, and a printable
statement.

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
echo "On the phone: close and reopen the app once. It stays signed in. Open a"
echo "filed invoice, tap Text it, and check the message, but don't send it to a"
echo "customer. Open Every customer and tap Statement on one."
