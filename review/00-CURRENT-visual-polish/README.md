# Invoice app visual review, 2026-11-25

Lane 2 (Codex). Thomas authorized both apps and publication.

## Scope
Visual-only shared `docs/visual-polish.css` and `docs/ui-labels.js`, loaded by the owner app and customer portal. Inactive filter labels now use dark ink on light surfaces; dark fleet cards have explicit readable text. Native hover hints supplement visible labels. Header actions wrap on phones, cards and bubbles share gutters, dialog headers wrap, short sign-in screens scroll, photos use contain, and job cards are opaque so swipe actions do not bleed through. Gold keeps its gold palette; Birdie’s buttons use its orange palette. Pinch zoom restored. Offline shell bumped to v40 and Birdie’s logo included.

## Verification
- Shared suite: 76/76 passed, zero skipped.
- Browser: 32 fully loaded screen/viewport checks (each app’s board, job, customer directory, customer invoice at 320, 390, 844 landscape, 1280 desktop). No page overflow, clipped form controls, or failed inline images.
- New invoice dialog checked at all four sizes, including close control. Receipt popup opened/closed; keyboard focus stayed in its form. Customer grouping and edit details exercised with synthetic records.
- Screenshots are local sample-data previews, not real customer records. Reviewed both existing 512px install icons. Birdie’s logo remains the existing crop of its business card; no new imagery or generation.
- Responsive desktop browser previews, not a physical iPhone/Android test. No real invoice sent, paid, deleted, or created. No paid voice/AI call.

## Publication
Published and verified 2026-11-25 09:38 MST.
- Gold: `32b11bdd4c7ba1a2c2d8c4feff80f677c3ced592`, https://thomasg42.github.io/gold-mobile-mechanic/
- Birdie’s: `55ed4f1c0ad033437df0cd2b9da13d4d23c4962a`, https://thomasg42.github.io/birdies-fleet-app/
- All five served files matched release checkout bytes for each app: index.html, portal.html, sw.js, visual-polish.css, ui-labels.js. Pages source confirmed `main:/docs` for both.
- Live Gold phone labels/colors/hover-title attributes checked; live Birdie’s sign-in checked at 320/390/844/1280, including short landscape and loaded logo. Real sign-in credentials were not used.
- Published from fresh public checkouts, preserving Gold’s live v38 feature baseline and Birdie’s v39 baseline. v40 is a visual cache version, not evidence that Gold’s pending v39 feature/backend release shipped.

Rollback: revert only the named visual commit in its public repo, then bump that app’s cache name forward and verify Pages. Do not reset the canonical dirty checkout.


## Canonical publisher
`FGA-AIOS/forever-gold-agency/gold-mobile-mechanic/operations/job-clock-invoice-app/deploy-visual-polish.sh` publishes both with tests and exact verification of all five served files. No Worker or credentials are deployed.
