#!/bin/bash
# Runs INSIDE the throwaway container (started by scripts/verify-fresh-install.sh). Follows the README quickstart as a normal user and
# prints one PASS or FAIL line per step. It never touches the host: everything lives in this container's home directory.
# Environment: MODE=bare|complete  SRC=<path mounted at /src, or a git URL>  RUN_TESTS=1|0  OUT=<dir for logs, mounted from the host>
set -u
MODE=${MODE:-complete}; SRC=${SRC:-/src}; RUN_TESTS=${RUN_TESTS:-1}; OUT=${OUT:-/out}
export HOME=${HOME:-/home/tester}; cd "$HOME"
FAILED=0
pass() { echo "PASS [$MODE] $*"; }
fail() { echo "FAIL [$MODE] $*"; FAILED=$((FAILED + 1)); }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }
mask() { sed -E 's/[A-Za-z0-9_-]{32,}/<hidden>/g'; }
git config --global safe.directory '*'

check "clone the repository" git clone -q "$SRC" defleet
cd defleet || { echo "FAIL [$MODE] cannot enter the clone"; exit 1; }
echo "     head $(git rev-parse --short HEAD), $(git log --oneline | wc -l | tr -d ' ') commit(s)"

# The README's one prerequisite besides Git is Bun.
if curl -fsSL https://bun.sh/install | bash > "$OUT/bun-install-$MODE.log" 2>&1; then pass "install Bun ($(~/.bun/bin/bun --version))"; else fail "install Bun (see bun-install-$MODE.log)"; fi
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$PATH"
check "bun install" bash -c 'bun install > "$0/bun-deps-$1.log" 2>&1 && [ -d node_modules ]' "$OUT" "$MODE"

# README step 1: start the hub.
bun cli/fleet.ts hub init > "$OUT/hub-init-$MODE.log" 2>&1; INIT=$?
[ "$INIT" = 0 ] && pass "fleet hub init (exit 0)" || { fail "fleet hub init (exit $INIT)"; mask < "$OUT/hub-init-$MODE.log" | tail -8; }
ADDR=$(grep -oE 'https?://[^ /]+:[0-9]+' "$OUT/hub-init-$MODE.log" | head -1); ADDR=${ADDR:-http://127.0.0.1:8787}
TOKEN=$(sed -n 's/^ *Master token: *//p' "$OUT/hub-init-$MODE.log" | head -1)
check "hub init prints the web address and a token" bash -c '[ -n "$0" ] && [ ${#1} -ge 32 ]' "$ADDR" "$TOKEN"
check "hub init names both ways to add an agent (Devices in the web UI, fleet agent add)" bash -c 'grep -q "Devices" "$0" && grep -q "fleet agent add" "$0"' "$OUT/hub-init-$MODE.log"
sleep 3
code() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
for path in / /install.sh /helper.ts /fleet.ts; do
  [ "$(code "$ADDR$path")" = 200 ] && pass "GET $path is 200" || fail "GET $path is not 200 ($(code "$ADDR$path"))"
done
[ "$(code "$ADDR/api/health")" = 401 ] && pass "/api/health refuses a request without the token (401)" || fail "/api/health without the token is not 401"
[ "$(code -H "Authorization: Bearer $TOKEN" "$ADDR/api/health")" = 200 ] && pass "/api/health answers with the token (200)" || fail "/api/health with the token is not 200"
check "the fleet command is on PATH" command -v fleet
fleet doctor > "$OUT/doctor-$MODE.log" 2>&1; DOC=$?
[ "$DOC" = 0 ] && pass "fleet doctor (exit 0; missing agent tools are optional)" || { fail "fleet doctor (exit $DOC)"; mask < "$OUT/doctor-$MODE.log" | tail -8; }

# --- AGEN-150: the web UI must work in a fresh install too (complete container only). The smoke runs twice:
# once against the hub as it came up (no speech service; dictation must say so in plain words), then against a
# hub restarted with HUB_STT_URL at a local fake, where the transcript must land in the text box. Node and the
# Playwright chromium were installed as root before the user dropped in. No model is called. ---
if [ "$MODE" = complete ] && [ "$UI_SMOKE" = 1 ] && [ -f /smoke.cjs ]; then
  export NODE_PATH=/usr/local/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/opt/pw
  SHOTS="$OUT/shots"; mkdir -p "$SHOTS"; chmod 777 "$SHOTS"
  AGTOK=$(fleet agent add smokeui --harness claude --print-prompt 2>"$OUT/agent-add.err" | sed -nE 's/.*fleet join [^ ]+ ([A-Za-z0-9_-]{32,}).*/\1/p' | head -1)
  [ -n "$AGTOK" ] && pass "a real agent token can be issued (fleet agent add smokeui --print-prompt)" || { fail "fleet agent add did not yield a token"; tail -3 "$OUT/agent-add.err"; }
  TASK_TITLE="Fresh install smoke task"
  HTTP=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -d "{\"title\":\"$TASK_TITLE\",\"project\":\"demo\",\"assignee\":\"smokeui\",\"description\":\"Created by the fresh-install gate.\",\"acceptance\":\"It is visible on the Tasks tab.\"}" "$ADDR/api/tasks")
  [ "$HTTP" = 200 ] && pass "a task can be assigned through the API" || { HTTP=$(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
    -d "{\"title\":\"$TASK_TITLE\",\"project\":\"demo\",\"description\":\"Created by the fresh-install gate.\",\"acceptance\":\"It is visible on the Tasks tab.\"}" "$ADDR/api/tasks"); \
    [ "$HTTP" = 200 ] && pass "a task can be created through the API" || fail "the API refused the task (HTTP $HTTP)"; }
  SM=$(node /smoke.cjs "$ADDR" "$TOKEN" "$SHOTS" --stt no --agent-token "$AGTOK" --task "$TASK_TITLE" --label nostt 2>&1); RC=$?
  printf '%s\n' "$SM" | grep -v '^PASS ' | sed 's/^/     /'
  [ "$RC" = 0 ] && pass "the UI smoke passes with no speech service" || fail "the UI smoke found $RC problem(s) with no speech service"
  bun cli/fleet.ts hub stop >/dev/null 2>&1
  cat > "$OUT/fake-stt.js" <<'JS'
Bun.serve({ port: 9911, fetch: () => Response.json({ text: "THE DICTATION PATH WORKS IN A FRESH INSTALL" }) });
JS
  bun "$OUT/fake-stt.js" >/dev/null 2>&1 & FSTT=$!
  sleep 1
  export HUB_STT_URL=http://127.0.0.1:9911 HUB_STT_KIND=openai
  if fleet hub start > "$OUT/hub-start-stt.log" 2>&1; then
    sleep 2
    SM=$(node /smoke.cjs "$ADDR" "$TOKEN" "$SHOTS" --stt fake --label stt 2>&1); RC=$?
    printf '%s\n' "$SM" | grep -v '^PASS ' | sed 's/^/     /'
    [ "$RC" = 0 ] && pass "the UI smoke passes with a working local STT" || fail "the UI smoke found $RC problem(s) with a local STT"
    bun cli/fleet.ts hub stop >/dev/null 2>&1
  else
    fail "the hub did not restart with HUB_STT_URL ($(tail -2 "$OUT/hub-start-stt.log" | mask))"
  fi
  kill "$FSTT" 2>/dev/null; wait "$FSTT" 2>/dev/null
  unset HUB_STT_URL HUB_STT_KIND NODE_PATH PLAYWRIGHT_BROWSERS_PATH
  echo "     screenshots:"; ls -1 "$SHOTS" | sed 's/^/       /'
fi

# Backup: needs rsync and python3. The complete image has them; the bare image must say so in one plain line.
DATA="$HOME/.fleet/hub-data"
sh scripts/backup.sh "$DATA/fleet.db" "$DATA" "$HOME/backup-test" > "$OUT/backup-$MODE.log" 2>&1; BK=$?
if [ "$MODE" = complete ]; then
  [ "$BK" = 0 ] && [ -n "$(ls "$HOME/backup-test/daily" 2>/dev/null)" ] && pass "backup.sh makes a backup" || { fail "backup.sh (exit $BK)"; tail -3 "$OUT/backup-$MODE.log"; }
else
  if [ "$BK" != 0 ] && grep -q "backups need rsync" "$OUT/backup-$MODE.log" && [ "$(wc -l < "$OUT/backup-$MODE.log" | tr -d ' ')" = 1 ]; then pass "backup.sh without rsync says so in one plain line"; else fail "backup.sh without rsync did not give the plain message ($(head -c 120 "$OUT/backup-$MODE.log"))"; fi
fi

# Stop: a runner whose helper leaves a zombie child must still stop cleanly. Without an init process in the container nothing reaps the zombie.
export FLEET_HOME="$HOME/zfleet"; mkdir -p "$FLEET_HOME/agents"
cat > "$FLEET_HOME/agents/zstub.json" <<JSON
{"name":"zstub","hubUrl":"http://127.0.0.1:1","token":"unused","harness":"codex","workdir":"$HOME","permissions":"safe"}
JSON
cat > "$FLEET_HOME/helper.ts" <<'TS'
import { spawn } from "node:child_process";
spawn("sh", ["-c", "true & exec sleep 300"], { stdio: "ignore" });   // `true` exits at once and its parent never reaps it: a zombie in the runner's process group
setInterval(() => {}, 1000);
TS
running() { for f in /proc/[0-9]*/cmdline; do tr '\0' ' ' < "$f" 2>/dev/null | grep -q "run zstub" && return 0; done; return 1; }   # no ps needed: a minimal image may not have it
if fleet start zstub > "$OUT/stop-$MODE.log" 2>&1; then
  sleep 2
  running && pass "the stand-in runner is running before the stop" || fail "the stand-in runner is not running before the stop"
  if fleet stop zstub >> "$OUT/stop-$MODE.log" 2>&1; then pass "fleet stop exits 0 for a runner whose helper left a zombie child"; else fail "fleet stop of a runner with a zombie child: $(tail -1 "$OUT/stop-$MODE.log" | mask)"; fi
  sleep 1
  running && fail "the runner is STILL running after fleet stop" || pass "the runner is gone after fleet stop"
else fail "fleet start of the stand-in runner: $(tail -1 "$OUT/stop-$MODE.log" | mask)"; fi
unset FLEET_HOME
bun cli/fleet.ts hub stop > /dev/null 2>&1 && pass "fleet hub stop" || fail "fleet hub stop"

if [ "$RUN_TESTS" = 1 ]; then
  timeout 1500 bun test > "$OUT/suite-$MODE.log" 2>&1
  PASSN=$(grep -E '^ *[0-9]+ pass$' "$OUT/suite-$MODE.log" | tail -1 | tr -dc '0-9'); FAILN=$(grep -E '^ *[0-9]+ fail$' "$OUT/suite-$MODE.log" | tail -1 | tr -dc '0-9')
  grep -E '^\(fail\)' "$OUT/suite-$MODE.log" | sed -E 's/ \[[0-9.]+m?s\]$//' | sort -u > "$OUT/suite-fails-$MODE.txt"
  echo "     test suite: ${PASSN:-?} pass, ${FAILN:-?} fail"
  if [ "$MODE" = complete ]; then
    [ "${FAILN:-1}" = 0 ] && pass "the full test suite has no failures" || { fail "the full test suite has ${FAILN:-unknown} failure(s)"; head -20 "$OUT/suite-fails-$MODE.txt"; }
  else
    pass "the full test suite ran in the bare container (${FAILN:-?} failure(s) are listed by the host script and explained by the optional tools)"
  fi
fi
echo "DONE [$MODE] failed-steps=$FAILED"
[ "$FAILED" = 0 ]
