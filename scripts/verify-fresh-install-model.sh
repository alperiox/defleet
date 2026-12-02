#!/bin/bash
# Optional real-model fresh-install check (AGEN-149): runs only when an API key env file is explicitly given.
# Usage: scripts/verify-fresh-install-model.sh <repo-path> <key-env-file> [model]
set -euo pipefail
SRC=${1:-}
KEY_FILE=${2:-}
MODEL=${3:-opencode-go/glm-5.3-flash}
if [ -z "$SRC" ] || [ -z "$KEY_FILE" ]; then
  echo "SKIP: pass <repo-path> and <key-env-file> to run the optional real-model Docker check."
  exit 0
fi
[ -e "$SRC/.git" ] || { echo "FAIL: $SRC is not a git repository" >&2; exit 2; }
[ -f "$KEY_FILE" ] || { echo "FAIL: key file not found: $KEY_FILE" >&2; exit 2; }
command -v docker >/dev/null 2>&1 || { echo "FAIL: Docker is required" >&2; exit 2; }

TMP_CLONE=""
trap '[ -n "$TMP_CLONE" ] && rm -rf "$TMP_CLONE"' EXIT
if [ -f "$SRC/.git" ]; then
  TMP_CLONE=$(mktemp -d "${TMPDIR:-/tmp}/fresh-model-src.XXXXXX")
  git clone --quiet "$SRC" "$TMP_CLONE"
  chmod -R a+rX "$TMP_CLONE"
  SRC_ABS="$TMP_CLONE"
else
  SRC_ABS=$(cd "$SRC" && pwd)
fi
KEY_ABS=$(cd "$(dirname "$KEY_FILE")" && pwd)/$(basename "$KEY_FILE")

docker run --rm --init --env-file "$KEY_ABS" --name "defleet-fresh-model-$$" -v "$SRC_ABS:/src:ro" ubuntu:24.04 bash -c '
set -euo pipefail
APT="-o Acquire::Check-Date=false -o Acquire::Check-Valid-Until=false"
for i in 1 2 3; do apt-get $APT update -qq >/dev/null 2>&1 && break; sleep 4; done
DEBIAN_FRONTEND=noninteractive apt-get $APT install -y -qq git curl unzip ca-certificates python3 procps rsync sqlite3 >/dev/null 2>&1
useradd -m tester
su tester -c "export OPENCODE_API_KEY=\"\$OPENCODE_API_KEY\" MODEL=\"'"$MODEL"'\"; bash -s" <<'\''INNER'\''
set -euo pipefail
export HOME=/home/tester; cd "$HOME"
git config --global safe.directory "*"
git clone -q /src defleet && cd defleet
curl -fsSL https://bun.sh/install | bash >/dev/null 2>&1
export PATH="$HOME/.bun/bin:$HOME/.local/bin:$HOME/.opencode/bin:$PATH"
bun install >/dev/null 2>&1
timeout 120 bun cli/fleet.ts hub init >/tmp/hub-init.log 2>&1
ADDR=http://127.0.0.1:8787
sleep 3
TOK=$(bun cli/fleet.ts hub token | head -1)
curl -fsSL https://opencode.ai/v2/install | bash >/dev/null 2>&1
mkdir -p ~/work
fleet agent add fresh-agent --harness opencode --dir ~/work --model "$MODEL" >/dev/null
sleep 4
curl -sf -X POST -H "Authorization: Bearer $TOK" -H "content-type: application/json" \
  -d '\''{"text":"Reply with exactly the word PONG and nothing else."}'\'' "$ADDR/api/dm/fresh-agent" >/dev/null
cat > /tmp/poll.ts <<'\''TS'\''
const A=process.argv[2],T=process.argv[3];
const h={Authorization:"Bearer "+T};
const st=await (await fetch(A+"/api/state",{headers:h})).json();
const ag=(st.agents||[]).find((a:any)=>a.name==="fresh-agent");
if(!ag){console.log("FAIL agent not in state");process.exit(1)}
const thread="dm:"+[ag.id,"human"].sort().join(":");
const t0=Date.now();
while(Date.now()-t0<240000){
  const r=await (await fetch(A+"/api/thread?thread="+encodeURIComponent(thread)+"&limit=20",{headers:h})).json();
  const reply=(r.messages||[]).find((m:any)=>m.from!=="human"&&m.text);
  if(reply){console.log("PASS real-model DM reply after",Math.round((Date.now()-t0)/1000),"s:",JSON.stringify(reply.text.slice(0,120)));process.exit(0)}
  await Bun.sleep(5000);
}
console.log("FAIL no DM reply within 240s");process.exit(2);
TS
bun /tmp/poll.ts "$ADDR" "$TOK"
INNER
' 2>&1 | python3 -c '
import sys, re
k = ""
for l in open("'"$KEY_ABS"'"):
    if l.startswith("OPENCODE_API_KEY="): k = l.split("=", 1)[1].strip().strip("\"\x27")
for line in sys.stdin:
    if k: line = line.replace(k, "<key>")
    line = re.sub(r"\b[A-Za-z0-9_-]{40,}\b", "<hidden>", line)
    sys.stdout.write(line); sys.stdout.flush()
'
