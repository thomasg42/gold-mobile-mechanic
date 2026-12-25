#!/usr/bin/env bash
#
# Ships v47 (2026-12-24) for Gold Mobile Mechanic:
#   A filed invoice keeps the work and the money locked until Unsubmit, but the
#   Customer & vehicle card can now be edited on it: a misspelled name, a phone
#   number a digit short, a plate or VIN typed wrong. Found on Thomas's phone
#   check: after an invoice was submitted there was no way to edit the
#   customer. Only boxes he typed in are saved on a filed invoice; an untouched
#   page read back would tidy a field, and the cloud keeps payments from
#   whichever copy is newer.
# The previous release script (v46, run 2026-12-24 10:24) is kept as
# previous-2026-12-24-v46-deploy-app.sh.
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
  docs/app.js docs/sw.js
  tests/invoice-reopen.test.mjs tests/invoice-brand.test.mjs tests/tap-through.browser.mjs README.md
  00-CURRENT-deploy-app.sh previous-2026-12-24-v46-deploy-app.sh
)
git add -- "${files[@]}"
git diff --cached --check
git status --short
if git diff --cached --quiet; then
  echo "     nothing new to commit (already committed on an earlier run)"
else
  git commit -q -F - <<'MSG'
Customer and vehicle stay correctable on a filed invoice (v47)

After an invoice was filed, the Customer & vehicle card lost its Edit button,
so a misspelled name or a phone number a digit short could only be fixed by
unsubmitting the invoice, which pulls it from the customer's view. Found on
Thomas's phone check. The card and the Edit details shortcut now work on a
filed invoice; the work and the money stay locked until Unsubmit, and the
filed bill is not touched.

On a filed invoice an autosave writes only the customer and vehicle boxes he
typed in. Reading an untouched page back tidies fields (a plate goes upper
case), and the cloud merge keeps payments from whichever copy is newer, so a
save nobody asked for could drop a payment another phone recorded. The new
test in invoice-reopen.test.mjs caught 4/4 planted faults; the browser
tap-through has a filed-invoice flow.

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
     && serves app.js "if (!detailsTyped) return false;"; then
    echo "LIVE: $PAGES_URL/ ($VERSION)"
    exit 0
  fi
  sleep 15
done
echo "Pushed, but Pages is not serving $VERSION yet. Re-check in a few minutes."; exit 1
