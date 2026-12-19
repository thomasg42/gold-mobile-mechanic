#!/usr/bin/env bash
# Ships the phone app (docs/) to GitHub Pages after the tests pass, then waits
# until the live service worker carries the new cache name. App-only: the
# Worker is not touched. Run from YOUR terminal.
# Current change (2026-12-18): inspection sections stay open while rating.
set -euo pipefail
cd "$(dirname "$0")"
PAGES_URL="https://thomasg42.github.io/gold-mobile-mechanic"
VERSION="$(sed -n 's/^const CACHE = "gold-mobile-mechanic-\(.*\)";.*/\1/p' docs/sw.js)"
[ -n "$VERSION" ] || { echo "Missing app cache version"; exit 1; }

git fetch --quiet origin main
git merge-base --is-ancestor origin/main HEAD || { echo "STOP: GitHub has commits this copy doesn't. Nothing deployed."; exit 1; }
node --test tests/*.test.mjs >/dev/null && echo "tests ok"
git add -A docs tests 00-CURRENT-deploy-app.sh previous-2026-12-18-reconcile-then-deploy.sh 00-CURRENT-reconcile-then-deploy.sh
git diff --cached --quiet || git commit -qm "Inspection sections stay open while rating ($VERSION)"
git push --quiet origin main
for i in $(seq 1 40); do
  curl -s "$PAGES_URL/sw.js?nocache=$RANDOM" | grep -q "$VERSION" && { echo "LIVE: $PAGES_URL/ ($VERSION)"; exit 0; }
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
