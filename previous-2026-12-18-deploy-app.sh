#!/usr/bin/env bash
# Ships the phone app (docs/) to GitHub Pages after the tests pass, then waits
# until the live service worker carries the new cache name. App-only: the
# Worker is not touched. Run from YOUR terminal.
# Current change (2026-12-18): work order drafts, navigation, clock and offline saves.
set -euo pipefail
cd "$(dirname "$0")"
PAGES_URL="https://thomasg42.github.io/gold-mobile-mechanic"
VERSION="$(sed -n 's/^const CACHE = "gold-mobile-mechanic-\(.*\)";.*/\1/p' docs/sw.js)"
[ -n "$VERSION" ] || { echo "Missing app cache version"; exit 1; }

git fetch --quiet origin main
[[ "$(git branch --show-current)" == main && "$(git rev-parse HEAD)" == "$(git rev-parse origin/main)" ]] || { echo "STOP: reconcile main with GitHub first."; exit 1; }
git diff --cached --quiet || { echo "STOP: existing staged edits."; exit 1; }
node --test tests/*.test.mjs
files=(docs/app.js docs/shop-extras.js docs/sw.js tests/invoice-brand.test.mjs tests/shop-extras.test.mjs tests/tap-through.browser.mjs 00-CURRENT-deploy-app.sh)
git add -- "${files[@]}"
git diff --cached --check
git diff --cached --quiet || git commit -qm "Keep work orders in place and protect pending saves ($VERSION)" -- "${files[@]}"
git push --quiet origin main
for i in $(seq 1 40); do
  curl -s "$PAGES_URL/sw.js?nocache=$RANDOM" | grep -q "$VERSION" && { echo "LIVE: $PAGES_URL/ ($VERSION)"; exit 0; }
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
