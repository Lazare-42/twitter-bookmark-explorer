# shellcheck shell=bash
# run_batches <batch_dir> <out_dir> <script>: run <script> on every batch, 6 at a
# time, retrying the missing ones up to 3 times. Sourced by ingest.sh and fetch_articles.sh.
run_batches() {
  local bdir="$1" cdir="$2" script="$3"
  local n total tries
  total=$(ls "$bdir" 2>/dev/null | wc -l)
  [ "$total" -eq 0 ] && return 0
  for tries in 1 2 3; do
    ls "$bdir" | sed 's/\.json$//' \
      | BATCH_DIR="$bdir" CLS_DIR="$cdir" xargs -P 6 -I{} "$script" {} || true  # xargs exits 123 on any failed batch; the count below decides
    n=$(ls "$cdir" | grep -c '\.json$' || true)
    [ "$n" -eq "$total" ] && return 0
    echo "retry: $n/$total done"
    [ "$tries" -lt 3 ] && sleep 60
  done
  echo "ERROR: only $n/$total batches classified" >&2
  return 1
}
