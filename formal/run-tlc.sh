#!/usr/bin/env bash
# Runs TLC on every model. MC.cfg must pass; MC_bug.cfg and every further
# MC_bug_<name>.cfg (the same model with one safeguard removed) must produce a
# counterexample. A folder may hold a second module checked on its own: its
# configurations carry the module's name as a prefix (<Module>_MC.cfg,
# <Module>_MC_bug.cfg, <Module>_MC_bug_<name>.cfg).
#
# Writes machine-readable results to verification/reports/tlc.json, in model
# order and, within a model, MC, MC_bug, then MC_bug_<name> by name, however
# the runs were scheduled. Requires Java 11+. Exits non-zero if any run does
# not match its expectation.
#
# The runs are independent, so several run at once:
#   TLC_JOBS      how many TLC processes run at a time (default: see below)
#   TLC_WORKERS   TLC worker threads per process (default: the core count)
# TLC_JOBS=1 TLC_WORKERS=auto is the old one-after-another behaviour.
set -u
SELF="$(cd "$(dirname "$0")" && pwd)/$(basename "$0")"
cd "$(dirname "$0")"
JAR=.tools/tla2tools.jar

# One run: run-tlc.sh --one <index> <dir> <module> <cfg> <workers> <outdir>
# Writes <outdir>/<index>.json (one report entry) and <outdir>/<index>.txt (one console line).
if [ "${1:-}" = "--one" ]; then
  i=$2; dir=$3; mod=$4; cfg=$5; workers=$6; outdir=$7
  # Each run works in a copy of its model's folder, with its own Java temporary directory: TLC 1.7 writes beside
  # the model and extracts its standard modules (Naturals.tla, ...) into java.io.tmpdir, and runs at the same time
  # once read each other's half-written files there.
  jar="$(pwd)/$JAR"
  work=$(mktemp -d "${TMPDIR:-/tmp}/tlc-$dir-$cfg.XXXXXX")
  cp "$dir"/*.tla "$dir"/*.cfg "$work"/
  out=$(cd "$work" && java -XX:+UseParallelGC -Djava.io.tmpdir="$work" -cp "$jar" tlc2.TLC -deadlock -workers "$workers" \
        -metadir "$work/states" -config "$cfg.cfg" "$mod.tla" 2>&1)
  # The states TLC kept on disk (up to gigabytes for the larger models) are not needed once it has reported.
  rm -rf "$work"
  states=$(echo "$out" | grep -Eo '[0-9]+ distinct states found' | tail -1 | grep -Eo '^[0-9]+')
  detail=""
  tail=""
  if echo "$out" | grep -q "Model checking completed. No error has been found."; then
    # A completed check always reports how many states it explored; a log without that did not come from a real run.
    if [ -n "$states" ]; then res=pass; else res=error; detail="TLC reported success without a state count"; fi
  elif echo "$out" | grep -Eq "Invariant .* is violated|Temporal properties were violated|Action property .* is violated"; then
    res=violated
    detail=$(echo "$out" | grep -Eo 'Invariant [A-Za-z]+ is violated|Action property [A-Za-z]+ is violated|Temporal properties were violated' | head -1)
  else res=error; detail="TLC did not complete"; tail=$(echo "$out" | tail -25); fi
  want=pass; case "$cfg" in MC_bug*|*_MC_bug*) want=violated;; esac
  ok=ok; [ "$res" = "$want" ] || ok=FAIL
  checks=$(grep -E '^(INVARIANTS|PROPERTIES)' "$dir/$cfg.cfg" | sed -E 's/^(INVARIANTS|PROPERTIES) *//' | tr '\n' ' ' | sed -E 's/ +$//; s/ +/","/g')
  printf '{"model":"%s","config":"%s.cfg","expected":"%s","result":"%s","checks":["%s"],"states":%s,"detail":"%s"}' \
    "$dir" "$cfg" "$want" "$res" "$checks" "${states:-null}" "$detail" > "$outdir/$i.json.part"
  line=$(printf '%-5s %-15s %-7s %s %s (%s distinct states)' "$ok" "$dir" "$cfg" "$res" "$detail" "${states:-?}")
  printf '%s\n' "$line" > "$outdir/$i.txt"
  mv "$outdir/$i.json.part" "$outdir/$i.json"
  # One write per run, so lines of runs finishing together do not interleave.
  if [ -n "$tail" ]; then printf '%s\n%s\n' "$tail" "$line"; else printf '%s\n' "$line"; fi
  exit 0
fi

SHA=936a262061c914694dfd669a543be24573c45d5aa0ff20a8b96b23d01e050e88
# v1.7.4, the latest stable release: its file is never rebuilt (v1.8.0 is a rolling pre-release whose jar changes).
URL=https://github.com/tlaplus/tlaplus/releases/download/v1.7.4/tla2tools.jar
REPORT="${TLC_REPORT:-$PWD/../verification/reports/tlc.json}"
mkdir -p .tools ../verification/reports
# Downloaded to a temporary name, retried, and installed only once its checksum matches: a throttled or failed
# download (GitHub answers with an error page) never becomes the jar. A jar that does not match is fetched again.
verify() { echo "$SHA  $1" | shasum -a 256 -c - >/dev/null 2>&1; }
if ! { [ -f "$JAR" ] && verify "$JAR"; }; then
  rm -f "$JAR"
  tmp="$JAR.download.$$"
  curl -fsSL --retry 5 --retry-delay 3 --retry-all-errors -o "$tmp" "$URL" || { rm -f "$tmp"; echo "could not download tla2tools.jar from $URL"; exit 2; }
  verify "$tmp" || { rm -f "$tmp"; echo "tla2tools.jar checksum mismatch"; exit 2; }
  mv "$tmp" "$JAR"
fi

MODELS="${TLC_MODELS:-approval:Approval execution:Execution budget:Budget budget:Sessions budget:ModelCalls isolation:Isolation classification:Classification classification:IntentLink cache:Cache}"

# Every run, in report order: "<index> <dir> <module> <cfg>".
jobs=""
n=0
for m in $MODELS; do
  dir=${m%%:*}; mod=${m##*:}
  # A model this tree does not have (an older checkout of formal/) is not run.
  [ -f "$dir/$mod.tla" ] || continue
  # A module with its own <Module>_MC.cfg uses configurations with that prefix; otherwise the plain ones.
  pre=""; [ -f "$dir/${mod}_MC.cfg" ] && pre="${mod}_"
  # MC, then every other configuration: MC_<name>.cfg checks more properties of the model (expected to pass),
  # MC_bug*.cfg plants a bug (expected to be caught).
  extra=$(cd "$dir" && ls "${pre}"MC_*.cfg 2>/dev/null | sed 's/\.cfg$//' | grep -vx "${pre}MC_bug" | sort)
  for cfg in "${pre}MC" "${pre}MC_bug" $extra; do
    [ -f "$dir/$cfg.cfg" ] || continue
    n=$((n + 1))
    jobs="$jobs$n $dir $mod $cfg
"
  done
done

cores=$(getconf _NPROCESSORS_ONLN 2>/dev/null || sysctl -n hw.ncpu 2>/dev/null || echo 2)
# Most runs are small (start-up bound); the largest (isolation's MC.cfg, whose liveness check is
# single-threaded) takes most of the time whatever else runs, so it starts first. Every process may
# use every core: when the small runs are done, the largest has the machine to itself. Fixing the
# threads at cores / processes instead left it with two threads and doubled the run (docs/verification.md).
default_jobs=$(( cores / 2 )); [ "$default_jobs" -ge 1 ] || default_jobs=1
par=${TLC_JOBS:-$default_jobs}
[ "$par" -gt "$n" ] && par=$n
[ "$par" -ge 1 ] || par=1
workers=${TLC_WORKERS:-$cores}
[ "$workers" = auto ] || [ "$workers" -ge 1 ] || workers=1

results=$(mktemp -d "${TMPDIR:-/tmp}/yomorai-tlc.XXXXXX")
trap 'rm -rf "$results"' EXIT
# Largest first: the state counts of the previous report (when there is one) order the runs.
cost() {
  [ -f "$REPORT" ] || { echo 0; return; }
  grep -F "\"model\":\"$1\",\"config\":\"$2.cfg\"" "$REPORT" | grep -Eo '"states":[0-9]+' | grep -Eo '[0-9]+' | head -1 | grep . || echo 0
}
printf '%s' "$jobs" | while read -r idx dir mod cfg; do
  [ -n "$idx" ] && echo "$(cost "$dir" "$cfg") $idx $dir $mod $cfg"
done | sort -k1,1nr -k2,2n | awk -v w="$workers" -v o="$results" 'NF { print $2, $3, $4, $5, w, o }' \
  | xargs -P "$par" -n 6 bash "$SELF" --one

fail=0
printf '[' > "$REPORT"
printf '%s' "$jobs" | while read -r idx dir mod cfg; do
  [ -n "$idx" ] || continue
  [ "$idx" = 1 ] || printf ',' >> "$REPORT"
  if [ -f "$results/$idx.json" ]; then
    entry=$(cat "$results/$idx.json")
  else
    # The run did not report at all (killed, or the runner itself failed): never a pass.
    want=pass; case "$cfg" in MC_bug*|*_MC_bug*) want=violated;; esac
    checks=$(grep -E '^(INVARIANTS|PROPERTIES)' "$dir/$cfg.cfg" | sed -E 's/^(INVARIANTS|PROPERTIES) *//' | tr '\n' ' ' | sed -E 's/ +$//; s/ +/","/g')
    entry=$(printf '{"model":"%s","config":"%s.cfg","expected":"%s","result":"error","checks":["%s"],"states":null,"detail":"TLC did not complete"}' "$dir" "$cfg" "$want" "$checks")
    printf 'FAIL  %-15s %-7s error TLC did not complete (? distinct states)\n' "$dir" "$cfg"
  fi
  printf '\n  %s' "$entry" >> "$REPORT"
done
printf '\n]\n' >> "$REPORT"

# Judge from the report itself: every entry must have its expected result.
while read -r idx dir mod cfg; do
  [ -n "$idx" ] || continue
  if [ ! -f "$results/$idx.txt" ] || ! grep -q '^ok ' "$results/$idx.txt"; then fail=1; fi
done <<EOF
$jobs
EOF
exit $fail
