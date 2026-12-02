#!/bin/bash
# Records docs/media/fleet-tour-silent.mp4 and docs/media/fleet-tour-music.mp4: a 2–3 minute guided tour,
# run against a throwaway demo hub with made-up agents and data, then converted with ffmpeg.
# Needs: bun, node, ffmpeg/ffprobe, and playwright-core (bun install) plus a Chrome/Chromium binary.
#
# TOUR_SPEED=8 runs a fast rehearsal. Default (1) keeps the published captions readable.
# MUSIC_SRC=/path/to/mixkit-deep-urban-623.mp3 uses the credited track from a local file; without it the
# same track is taken from the current docs/media/fleet-tour-music.mp4 (never committed as audio alone).
# Per-scene stills and scenes.json stay in QA for visual and privacy review; they are not part of the repo.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.bun/bin:$PATH"
WORK="$(mktemp -d)"
QA="${QA_OUT:-$(mktemp -d "${TMPDIR:-/tmp}/fleet-tour-qa.XXXXXX")}"
mkdir -p "$QA" "$WORK/out"
export PLAYWRIGHT_CORE="${PLAYWRIGHT_CORE:-$PWD/node_modules/playwright-core}"
MEDIA_DIR="${MEDIA_DIR:-docs/media}"
MIN_SECONDS="${MIN_SECONDS:-120}"
SILENT_PARTIAL="$MEDIA_DIR/.fleet-tour-silent.mp4.partial"
MUSIC_PARTIAL="$MEDIA_DIR/.fleet-tour-music.mp4.partial"
mkdir -p "$MEDIA_DIR"
cleanup() {
  local status=$?
  rm -f "$SILENT_PARTIAL" "$MUSIC_PARTIAL"
  if [ "$status" -ne 0 ]; then
    echo "recording failed (exit $status)." >&2
    echo "  clips, stills and scenes.json kept in: $WORK/out" >&2
    echo "  QA is kept in: $QA" >&2
  else
    rm -rf "$WORK"
  fi
  exit "$status"
}
trap cleanup EXIT

if [ -z "${CHROME:-}" ]; then
  CHROME="$(ls -d "$HOME"/Library/Caches/ms-playwright/chromium_headless_shell-*/*/chrome-headless-shell 2>/dev/null | tail -1 || true)"
  [ -n "$CHROME" ] || CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
fi
export CHROME TOUR_SPEED="${TOUR_SPEED:-1}"
OUT="$WORK/out"
export OUT QA="$QA"
if [ ! -x "$CHROME" ]; then
  echo "No browser to record with. Set CHROME to a Chrome or Chromium binary (tried: $CHROME)." >&2
  exit 1
fi
if [ ! -d "$PLAYWRIGHT_CORE" ]; then
  echo "playwright-core not found at $PLAYWRIGHT_CORE. Run: bun install --frozen-lockfile" >&2
  exit 1
fi

bun scripts/record-demo.ts

echo "converting the desktop and phone clips"
ffmpeg -y -loglevel error \
  -ss 0.7 -i "$OUT/main.webm" -i "$OUT/phone.webm" \
  -filter_complex "[0:v]scale=1280:720,fps=25,format=yuv420p[a];[1:v]scale=-2:720,pad=1280:720:(ow-iw)/2:0:color=0x0c0c0b,fps=25,format=yuv420p[b];[a][b]concat=n=2:v=1:a=0[v]" \
  -map "[v]" -c:v libx264 -crf 22 -preset medium -movflags +faststart -f mp4 "$SILENT_PARTIAL"
mv -f "$SILENT_PARTIAL" "$MEDIA_DIR/fleet-tour-silent.mp4"

# The credited track. The source mp3 is not in the repo; a clean checkout carries the track inside the
# existing music mp4, so extract that when no local source is given. The extracted audio is never committed.
# Trim it to a fixed 120 s first: the file we extract from is the previous build's output, so without a fixed
# loop period a one-second longer take would change how many times the track repeats.
TRACK="$WORK/track.m4a"
if [ -n "${MUSIC_SRC:-}" ]; then
  TRACK="$MUSIC_SRC"
elif [ -f "$MEDIA_DIR/fleet-tour-music.mp4" ]; then
  ffmpeg -y -loglevel error -i "$MEDIA_DIR/fleet-tour-music.mp4" -vn -c:a copy -t 120 "$TRACK"
else
  echo "No music source: set MUSIC_SRC, or restore docs/media/fleet-tour-music.mp4." >&2
  exit 1
fi
echo "building the music version from the credited track"
python3 scripts/add-tour-music.py "$TRACK" --video "$MEDIA_DIR/fleet-tour-silent.mp4" --output "$MUSIC_PARTIAL" >/dev/null
mv -f "$MUSIC_PARTIAL" "$MEDIA_DIR/fleet-tour-music.mp4"

for f in "$MEDIA_DIR/fleet-tour-silent.mp4" "$MEDIA_DIR/fleet-tour-music.mp4"; do
  dur="$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$f")"
  size="$(stat -f%z "$f")"
  audio="$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$f" | tr -d '\n')"
  echo "$f  ${dur}s  $((size / 1024 / 1024)) MB  audio=[${audio:-none}]"
  awk -v d="$dur" -v lo="$MIN_SECONDS" 'BEGIN { if (d < lo || d > 200) { print "duration " d "s is outside the " lo "-200s target" > "/dev/stderr"; exit 1 } }'
  [ "$size" -lt $((16 * 1024 * 1024)) ] || { echo "$f is over 16 MB" >&2; exit 1; }
done
case "$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$MEDIA_DIR/fleet-tour-silent.mp4")" in
  "") ;;
  *) echo "the silent video must have no audio stream" >&2; exit 1 ;;
esac
[ "$(ffprobe -v error -select_streams a -show_entries stream=codec_name -of csv=p=0 "$MEDIA_DIR/fleet-tour-music.mp4")" = "aac" ] \
  || { echo "the music video must carry the credited track (one AAC stream)" >&2; exit 1; }

echo "stills and scene timestamps: $QA"
