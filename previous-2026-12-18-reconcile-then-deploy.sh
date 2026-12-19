#!/usr/bin/env bash
#
# 2026-12-18 eval finding: the live app is v40 (visual polish on the OLD v38
# features). This copy holds the unreleased v39 work (sign-in card, Pay Now,
# text the invoice, fleet view) plus the same visual polish, and the cache is
# bumped to v41 so phones actually pick it up.
#
# GitHub has one commit this copy lacks (32b11bd, visual polish), so
# deploy-signin-fleet.sh would STOP at its preflight. This script commits the
# local work, merges that commit keeping this copy's files (this copy already
# contains every change in it; rehearsed in a temp clone, result identical),
# then runs the normal deploy (tests -> Worker -> app -> live check).
#
# Run from YOUR terminal. Nothing here texts, emails or charges anyone.
set -euo pipefail
cd "$(dirname "$0")"

echo "==> Commit local work"
git add -A docs tests sync-worker deploy-signin-fleet.sh deploy-visual-polish.sh review 00-CURRENT-reconcile-then-deploy.sh
git diff --cached --quiet || git commit -qm "v41: sign-in, Pay Now, text invoice, fleet view + visual polish; cache bump"

echo "==> Merge GitHub's visual-polish commit (keep this copy's files)"
git fetch --quiet origin main
git merge --no-edit -X ours origin/main
node --test tests/*.test.mjs >/dev/null && echo "     tests ok"

echo "==> Deploy"
bash ./deploy-signin-fleet.sh
