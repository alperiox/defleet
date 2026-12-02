#!/bin/bash
# The release gate: does a stranger's first install work? Clones the given repository inside a throwaway Ubuntu container, follows the README
# quickstart as a normal user and prints one PASS or FAIL line per step. It runs twice: a BARE container (no optional tools, no init process)
# and a COMPLETE one (rsync, python3, sqlite3, ffmpeg, procps installed, started with --init) in which the whole test suite must pass. The
# complete container also drives the web UI and the dictation path with Playwright (AGEN-150); node and chromium are installed inside it only.
# It starts no real agent and calls no model. It leaves nothing behind except the base ubuntu image.
#
# Usage: scripts/verify-fresh-install.sh <repo-path-or-git-url> [--skip-tests] [--no-ui] [--root] [--only bare|complete]
#   Release gate: export first (bun scripts/export-public.ts <dir> --git-init), then run this on <dir>. Needs Docker.
set -u
IMAGE=ubuntu:24.04
SRC=""; RUN_TESTS=1; USER_MODE=tester; ONLY=""; UI_SMOKE=1
while [ $# -gt 0 ]; do
  case "$1" in
    --skip-tests) RUN_TESTS=0 ;;
    --no-ui) UI_SMOKE=0 ;;
    --root) USER_MODE=root ;;
    --only) ONLY=${2:-}; shift ;;
    -h|--help) sed -n 2,9p "$0"; exit 0 ;;
    -*) echo "unknown option: $1" >&2; exit 2 ;;
    *) SRC=$1 ;;
  esac
  shift
done
[ -n "$SRC" ] || { echo "usage: scripts/verify-fresh-install.sh <repo-path-or-git-url> [--skip-tests] [--root] [--only bare|complete]" >&2; exit 2; }
command -v docker >/dev/null 2>&1 || { echo "this check needs Docker: install it and start it" >&2; exit 2; }
docker info >/dev/null 2>&1 || { echo "Docker is installed but not running: start it and try again" >&2; exit 2; }
HERE=$(cd "$(dirname "$0")" && pwd)
MOUNT=""; CLONE_FROM=$SRC
case "$SRC" in
  http://*|https://*|git@*|ssh://*) ;;
  *) [ -d "$SRC/.git" ] || { echo "$SRC is not a git repository (use scripts/export-public.ts ... --git-init, or pass a git URL)" >&2; exit 2; }
     MOUNT=$(cd "$SRC" && pwd); CLONE_FROM=/src ;;
esac
WORK=$(mktemp -d "${TMPDIR:-/tmp}/fresh-install.XXXXXX"); chmod 777 "$WORK"
trap 'docker ps -aq --filter "label=fleet-gate=$$" | xargs docker rm -f >/dev/null 2>&1; rm -rf "$WORK"' EXIT
# Cleanup is judged on what THIS run started (its containers, by id and label), never on host-wide lists, so a second gate or any other Docker work on the same host cannot make it fail.
MY_CIDS=""; MY_VOLS=""; BASE_ID=""
docker image inspect "$IMAGE" >/dev/null 2>&1 && echo "base image $IMAGE is already present" || echo "pulling the base image $IMAGE (kept afterwards: it is the only thing this script leaves)"

FAILED=0
run_mode() {   # <bare|complete>
  local mode=$1 extra=() tools="git curl unzip ca-certificates python3"
  [ "$mode" = complete ] && { tools="$tools rsync sqlite3 ffmpeg procps xz-utils"; extra=(--init); }
  echo; echo "=== $mode container: $([ "$mode" = complete ] && echo "optional tools installed, --init" || echo "no optional tools, no init process"), user $USER_MODE ==="
  mkdir -p "$WORK/$mode"; chmod 777 "$WORK/$mode"
  local mounts=(-v "$HERE/fresh-install-inner.sh:/inner.sh:ro" -v "$WORK/$mode:/out")
  [ -n "$MOUNT" ] && mounts+=(-v "$MOUNT:/src:ro")
  [ "$mode" = complete ] && mounts+=(-v "$HERE/fresh-install-ui-smoke.cjs:/smoke.cjs:ro")
  # PID 1 is `sleep infinity`, which never reaps a child: that is what "no init process" means. (--init puts a real init in front of it.)
  local name="defleet-fresh-$mode-$$"
  local cid; cid=$(docker run -d --rm --label "fleet-gate=$$" ${extra[@]+"${extra[@]}"} --name "$name" "${mounts[@]}" -e MODE="$mode" -e SRC="$CLONE_FROM" -e RUN_TESTS="$RUN_TESTS" -e UI_SMOKE="$UI_SMOKE" -e OUT=/out "$IMAGE" sleep infinity) || { echo "  FAIL could not start the $mode container"; FAILED=$((FAILED + 1)); return; }
  MY_CIDS="$MY_CIDS $cid"
  MY_VOLS="$MY_VOLS $(docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{end}}{{end}}' "$cid" 2>/dev/null)"
  [ -n "$BASE_ID" ] || BASE_ID=$(docker inspect -f '{{.Image}}' "$cid" 2>/dev/null)
  docker exec -e MODE="$mode" -e SRC="$CLONE_FROM" -e RUN_TESTS="$RUN_TESTS" -e UI_SMOKE="$UI_SMOKE" -e OUT=/out "$name" bash -c "
    set -e
    apt-get update -qq >/dev/null && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $tools >/dev/null 2>&1
    if [ '$mode' = complete ] && [ '$UI_SMOKE' = 1 ]; then
      # The UI smoke needs node and the chromium playwright drives; installed here, as root, inside this throwaway container only (both user modes, so --root works with the UI smoke too).
      ARCH=\$(uname -m); [ \"\$ARCH\" = aarch64 ] && NA=arm64 || NA=x64
      curl -fsSL https://nodejs.org/dist/v22.11.0/node-v22.11.0-linux-\$NA.tar.xz | tar -xJ -C /usr/local --strip-components=1
      npm i -g playwright@1.64.1 >/dev/null 2>&1
      if PLAYWRIGHT_BROWSERS_PATH=/opt/pw npx playwright install --with-deps chromium > /out/playwright-install.log 2>&1; then chmod -R a+rX /opt/pw; else
        echo 'FAIL [complete] the playwright chromium install failed'; tail -5 /out/playwright-install.log; exit 1; fi
    fi
    if [ '$USER_MODE' = root ]; then export HOME=/root; bash /inner.sh
    else useradd -m tester && chmod 777 /out
      su tester -c 'bash /inner.sh'
    fi
  " 2>&1 | sed "s/^/  /"
  local rc=${PIPESTATUS[0]}
  docker rm -f "$name" >/dev/null 2>&1
  [ "$rc" = 0 ] || FAILED=$((FAILED + 1))
}
[ -z "$ONLY" ] || [ "$ONLY" = bare ] && run_mode bare
[ -z "$ONLY" ] || [ "$ONLY" = complete ] && run_mode complete

if [ "$RUN_TESTS" = 1 ] && [ -f "$WORK/bare/suite-fails-bare.txt" ]; then
  echo; echo "=== bare container test failures (each must be explained by an optional tool) ==="
  n=$(wc -l < "$WORK/bare/suite-fails-bare.txt" | tr -d ' ')
  if [ -f "$WORK/complete/suite-fails-complete.txt" ]; then
    unexplained=$(comm -23 "$WORK/bare/suite-fails-bare.txt" "$WORK/complete/suite-fails-complete.txt" | wc -l | tr -d ' ')
    explained=$((n - $(comm -12 "$WORK/bare/suite-fails-bare.txt" "$WORK/complete/suite-fails-complete.txt" | wc -l | tr -d ' ')))
    echo "  $n failure(s) in the bare container; $explained pass once rsync, sqlite3, ffmpeg and procps are installed and the container has an init process"
    # Every bare-only failure must be explained by a named optional tool. One that matches no pattern FAILS the gate: it may be a real regression.
    UNCLASSIFIED=0
    while IFS= read -r t; do
      case "$t" in
        *[Bb]ackup*) hint="needs rsync and sqlite3" ;;
        *[Aa]udio*|*[Tt]ranscri*|*STT*|*[Vv]oice*|*[Pp]laylist*) hint="needs ffmpeg" ;;
        *) hint=""; UNCLASSIFIED=$((UNCLASSIFIED + 1)) ;;
      esac
      if [ -n "$hint" ]; then echo "    - $t  [$hint]"; else echo "    - UNCLASSIFIED (no optional tool explains it): $t"; fi
    done < <(comm -23 "$WORK/bare/suite-fails-bare.txt" "$WORK/complete/suite-fails-complete.txt" | sed -E 's/^\(fail\) //')
    [ "$UNCLASSIFIED" = 0 ] || { echo "  FAIL $UNCLASSIFIED bare-only failure(s) are not explained by an optional tool"; FAILED=$((FAILED + 1)); }
    comm -12 "$WORK/bare/suite-fails-bare.txt" "$WORK/complete/suite-fails-complete.txt" | sed 's/^/  STILL FAILING WITH THE TOOLS: /'
    [ "$(comm -12 "$WORK/bare/suite-fails-bare.txt" "$WORK/complete/suite-fails-complete.txt" | wc -l | tr -d ' ')" = 0 ] || FAILED=$((FAILED + 1))
  else
    sed 's/^/  /' "$WORK/bare/suite-fails-bare.txt" | head -30
  fi
fi

# Nothing may be left behind. Judged on this run only: its containers are gone, the volumes they used are gone, and they ran on the base image (so no image was created).
LEFT=$(docker ps -a -q --filter "label=fleet-gate=$$")
VOL_LEFT=""; for v in $MY_VOLS; do docker volume inspect "$v" >/dev/null 2>&1 && VOL_LEFT="$VOL_LEFT $v"; done
IMG_OK=1
BASE_NOW=$(docker image inspect -f '{{.Id}}' "$IMAGE" 2>/dev/null)
[ -z "$BASE_ID" ] || [ "$BASE_ID" = "$BASE_NOW" ] || IMG_OK=0
echo; if [ -z "$LEFT" ] && [ -z "$VOL_LEFT" ] && [ "$IMG_OK" = 1 ]; then echo "PASS cleanup: this run left no container or volume behind and used only the base image $IMAGE"; else echo "FAIL cleanup: containers [$LEFT] volumes [$VOL_LEFT] base image changed [$([ "$IMG_OK" = 1 ] && echo no || echo yes)]"; FAILED=$((FAILED + 1)); fi
echo; [ "$FAILED" = 0 ] && echo "RESULT: PASS (a fresh install of $SRC works)" || echo "RESULT: FAIL ($FAILED problem(s) above)"
[ "$FAILED" = 0 ]
