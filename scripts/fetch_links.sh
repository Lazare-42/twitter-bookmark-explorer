#!/usr/bin/env bash
# Read the pages bookmarks link to (any site, Substack via its API) and keep the
# readable article, then re-classify bookmarks on the article they link to.
# Results → $BOOKMARKS_DATA_DIR/links.json (+ links/<key>.json bodies, pdfs/<key>.pdf);
# resumable. PDFs are kept and their text (pdftotext, poppler) is the article.
#
#   scripts/fetch_links.sh                   # every link not read yet
#   LINKS_LIMIT=150 scripts/fetch_links.sh   # at most 150 (the daily sync)
#
# Plain HTTP, no browser: one request at a time, 4–8 s apart, ≥ 2 min per host,
# robots.txt honoured (see exporter/links.ts).
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="${BOOKMARKS_DATA_DIR:-/data/lazrossi/bookmarks-data}"
export ENRICHED_PATH="${ENRICHED_PATH:-$DATA_DIR/enriched.json}"
export LINKS_DIR="$DATA_DIR"
mkdir -p "$DATA_DIR"

python3 - "$ENRICHED_PATH" "$DATA_DIR" > "$DATA_DIR/link-urls.txt" <<'PY'
import json, os, sys
sys.path.insert(0, 'scripts')
from links_lib import bookmark_links, link_key, load
enriched = json.load(open(sys.argv[1]))
threads = load(os.path.join(sys.argv[2], 'threads.json'), {})
done = load(os.path.join(sys.argv[2], 'links.json'), {})
seen = set()
for b in sorted(enriched, key=lambda x: x['created_at'], reverse=True):   # newest first
    for u in bookmark_links(b, threads):
        d = done.get(link_key(u))
        stale = d and ((d['kind'] == 'page' and d.get('note') == 'application/pdf')   # met before PDF support
                       or (u.split('/')[2].removeprefix('www.') == 'github.com'          # read before the GitHub API path
                           and d.get('site') != 'GitHub' and d['kind'] != 'skip'))
        if u.startswith('http') and u not in seen and (not d or stale):
            seen.add(u)
            print(u)
PY
echo "pending links: $(wc -l < "$DATA_DIR/link-urls.txt")"

[ -d exporter/node_modules/@mozilla/readability ] || (cd exporter && npm install --no-audit --no-fund)
(cd exporter && NODE_OPTIONS="--max-old-space-size=768 ${NODE_OPTIONS:-}" ./node_modules/.bin/tsx links.ts --urls-file "$DATA_DIR/link-urls.txt" --out-dir "$DATA_DIR" ${LINKS_LIMIT:+--limit "$LINKS_LIMIT"})

# re-classify bookmarks on the article they link to (same pass as X Articles)
source scripts/run_batches.sh
run_dir="data/runs/links-$(date +%Y%m%d-%H%M%S)"
python3 scripts/reclassify_articles.py prep "$run_dir"
run_batches "$run_dir/batches" "$run_dir/cls" scripts/classify_batch.sh || true  # merge what succeeded; the rest retries next run
python3 scripts/reclassify_articles.py merge "$run_dir"
