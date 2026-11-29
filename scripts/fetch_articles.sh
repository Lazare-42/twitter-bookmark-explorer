#!/usr/bin/env bash
# Fetch the full body of every bookmarked X Article not yet fetched, then
# re-classify those bookmarks on it. Results → $BOOKMARKS_DATA_DIR/articles.json
# (resumable; the site merges it at runtime).
#
#   scripts/fetch_articles.sh                    # all pending (the retro-active backfill)
#   ARTICLES_LIMIT=100 scripts/fetch_articles.sh   # at most 100 bookmarks (the daily sync)
#
# Pending = bookmarks the ingest flagged as articles, plus — for bookmarks ingested
# before article support — likely ones: an /i/article/ link, a quote, or almost no text.
# Articles stored before structured `blocks` existed are fetched again.
# Shares the X browser profile with the exporter → takes the same lock.
set -euo pipefail
cd "$(dirname "$0")/.."

DATA_DIR="${BOOKMARKS_DATA_DIR:-/data/lazrossi/bookmarks-data}"
export ENRICHED_PATH="${ENRICHED_PATH:-$DATA_DIR/enriched.json}"
export ARTICLES_PATH="$DATA_DIR/articles.json"
export X_PROFILE="${X_PROFILE:-$DATA_DIR/x-profile}"
mkdir -p "$DATA_DIR"

if [ -z "${BROWSER_LOCK_HELD:-}" ]; then
  exec 9>"$DATA_DIR/.browser.lock"
  flock -w 43200 9
fi

python3 - "$ENRICHED_PATH" "$ARTICLES_PATH" > "$DATA_DIR/article-ids.txt" <<'PY'
import json, os, re, sys
enriched = json.load(open(sys.argv[1]))
done = json.load(open(sys.argv[2])) if os.path.exists(sys.argv[2]) else {}
def pending(b):
    if b['id'] in done:              # re-fetch articles stored before `blocks` existed
        a = done[b['id']].get('article')
        return bool(a) and 'blocks' not in a
    if 'article' in b:               # ingested with article support: exact
        return bool(b['article'])
    return (any('/i/article/' in u for u in b.get('links') or [])
            or bool(b.get('quoted'))
            or (len(re.sub(r'https?://\S+', '', b.get('text', '')).strip()) < 60 and not b.get('media')))
for b in sorted(enriched, key=lambda x: x['created_at'], reverse=True):
    if pending(b):
        print(b['id'])
PY
echo "pending article checks: $(wc -l < "$DATA_DIR/article-ids.txt")"

[ -d exporter/node_modules ] || (cd exporter && npm install --no-audit --no-fund)
(cd exporter && NODE_OPTIONS="--max-old-space-size=768 ${NODE_OPTIONS:-}" xvfb-run -a ./node_modules/.bin/tsx articles.ts \
  --ids-file "$DATA_DIR/article-ids.txt" --out "$ARTICLES_PATH" ${ARTICLES_LIMIT:+--limit "$ARTICLES_LIMIT"})

# re-classify the ones whose body we now have
source scripts/run_batches.sh
run_dir="data/runs/articles-$(date +%Y%m%d-%H%M%S)"
python3 scripts/reclassify_articles.py prep "$run_dir"
run_batches "$run_dir/batches" "$run_dir/cls" scripts/classify_batch.sh || true  # merge what succeeded; the rest retries next run
python3 scripts/reclassify_articles.py merge "$run_dir"
