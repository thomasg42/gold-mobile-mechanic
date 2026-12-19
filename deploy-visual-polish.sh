#!/usr/bin/env bash
# Visual-only release for BOTH existing invoice apps. No Worker/credential changes.
# Fresh public clones avoid publishing pending local features or private files.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
cd "$HERE"
node --test tests/*.test.mjs
WORK="$(mktemp -d "${TMPDIR:-/tmp}/invoice-visual-publish.XXXXXX")"
echo "Release checkouts: $WORK"
for APP in gold-mobile-mechanic birdies-fleet-app; do
  REPO="thomasg42/$APP"
  git clone -q "https://github.com/$REPO.git" "$WORK/$APP"
  TARGET="$WORK/$APP"
  cp "$HERE/docs/visual-polish.css" "$HERE/docs/ui-labels.js" "$TARGET/docs/"
  python3 - "$TARGET/docs" <<'PY'
from pathlib import Path
import sys,re
p=Path(sys.argv[1])
for name in ['index.html','portal.html']:
 f=p/name;s=f.read_text()
 if './visual-polish.css' not in s:s=s.replace('<link rel="stylesheet" href="./styles.css">','<link rel="stylesheet" href="./styles.css">\n  <link rel="stylesheet" href="./visual-polish.css">')
 if './ui-labels.js' not in s:s=s.replace('</body>','  <script src="./ui-labels.js"></script>\n</body>')
 s=s.replace(', maximum-scale=1','');f.write_text(s)
f=p/'sw.js';s=f.read_text()
assert re.search(r'const CACHE = "(?:gold-mobile-mechanic|birdies-fleet-service)-v(?:38-shop-extras|39-signin-fleet|40-visual-polish)"',s), 'Unexpected release baseline; review before publishing'
s=re.sub(r'-v\d+[^"\n]*";', '-v40-visual-polish";',s,count=1)
if './visual-polish.css' not in s:s=s.replace('  "./styles.css",','  "./styles.css",\n  "./visual-polish.css",\n  "./ui-labels.js",')
if (p/'logo.png').exists() and './logo.png' not in s:s=s.replace('  "./icon-192.png",','  "./logo.png",\n  "./icon-192.png",')
f.write_text(s)
assert './visual-polish.css' in (p/'index.html').read_text()
assert './ui-labels.js' in (p/'portal.html').read_text()
PY
  node --check "$TARGET/docs/ui-labels.js"
  git -C "$TARGET" diff --check
  git -C "$TARGET" add docs/index.html docs/portal.html docs/sw.js docs/visual-polish.css docs/ui-labels.js
  if ! git -C "$TARGET" diff --cached --quiet; then
    git -C "$TARGET" commit -q -m "Fix invoice app label contrast and responsive alignment"
    git -C "$TARGET" push origin HEAD:main
  fi
  echo "$APP $(git -C "$TARGET" rev-parse HEAD)"
  # Verify all five served files, not just a version marker or HTTP 200.
  python3 - "$TARGET/docs" "https://thomasg42.github.io/$APP/" <<'PY'
import sys,time,urllib.request,hashlib
from pathlib import Path
p=Path(sys.argv[1]);base=sys.argv[2]
names=['index.html','portal.html','sw.js','visual-polish.css','ui-labels.js']
for attempt in range(40):
 try:
  assert all(urllib.request.urlopen(base+n+'?visual='+str(time.time_ns()),timeout=20).read()==(p/n).read_bytes() for n in names)
  print('Verified served bytes for all five files: '+base);break
 except Exception:
  if attempt==39:raise SystemExit('Pushed; served-byte verification timed out: '+base)
  time.sleep(10)
PY
done
