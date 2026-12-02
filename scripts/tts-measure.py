"""Measure scripts/tts-service.py on the local Mac: cold/warm first-audio latency and RTF.

Usage (from the worktree, with the same venv the service runs in):
  ~/agent-fleet/.venv-tts/bin/python scripts/tts-measure.py \
      --venv ~/agent-fleet/.venv-tts --out artifacts/tts [--engine woof] [--voice juno]

The script owns the server process: for the cold runs it spawns a fresh service per length
(model load included, like a real boot), for the warm runs one long-lived process serves all
lengths. Prints a JSON summary; sample wavs land in --out. No text is sent anywhere but 127.0.0.1.
"""
import argparse
import json
import os
import signal
import statistics
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

PORT = int(os.environ.get("TTS_PORT", "18117"))  # private measure port, away from the TTS service on 18116
BASE = f"http://127.0.0.1:{PORT}"

SENTENCES = {
    "1": ["I checked the task and it is ready for review."],
    "3": [
        "The build is green.",
        "Two agents are busy on the review.",
        "I will post the numbers as soon as it lands.",
    ],
    "8": [
        "Hello, and thanks for calling the fleet desk.",
        "This is the eight sentence sample.",
        "The build finished about an hour ago.",
        "Three agents are busy on the review.",
        "Two more are reading the spec for the voice tab.",
        "These measurements run cold and warm.",
        "Nothing here needs the GPU.",
        "I will post the numbers when everything lands.",
    ],
}


def start_server(venv, engine, voice, workdir):
    env = dict(os.environ)
    env["HUB_TTS_PORT"] = str(PORT)
    env["HUB_TTS_CACHE_SIZE"] = "0"  # Measure generation, not repeated-response cache hits.
    env["HUB_TTS_ENGINE"] = engine
    if voice:
        env["HUB_TTS_VOICE"] = voice
    log = open(workdir / f"server-{engine}-{voice or 'default'}.log", "wb")
    proc = subprocess.Popen([f"{Path(venv).expanduser()}/bin/python", str(Path(__file__).parent / "tts-service.py")], stdout=log, stderr=log, env=env)
    t0 = time.monotonic()
    while True:
        try:
            with urllib.request.urlopen(f"{BASE}/health", timeout=2) as r:
                if r.status == 200:
                    break
        except Exception:
            if time.monotonic() - t0 > 180:
                proc.send_signal(signal.SIGKILL)
                raise RuntimeError("server did not become healthy in 180 s") from None
            time.sleep(0.2)
    return proc, time.monotonic() - t0


def stop_server(proc):
    proc.send_signal(signal.SIGTERM)
    try:
        proc.wait(timeout=15)
    except subprocess.TimeoutExpired:
        proc.kill()
    return rss_kb(proc)


def rss_kb(proc):
    try:
        out = subprocess.run(["ps", "-o", "rss=", "-p", str(proc.pid)], capture_output=True, text=True, timeout=10)
        return int(out.stdout.strip().split()[0])
    except Exception:
        return None


def speak(text):
    body = json.dumps({"text": text}).encode()
    request = urllib.request.Request(f"{BASE}/speak", data=body, headers={"content-type": "application/json"})
    t0 = time.monotonic()
    with urllib.request.urlopen(request, timeout=300) as r:
        wav = r.read()
        headers = {k.lower(): v for k, v in r.headers.items()}
    return wav, (time.monotonic() - t0) * 1000, headers


def run_lengths():
    rows = {}
    for length, parts in SENTENCES.items():
        wav, total_ms, headers = speak(" ".join(parts))
        synthesis_ms = float(headers.get("x-tts-synthesis-ms") or total_ms)
        audio_seconds = float(headers.get("x-tts-audio-seconds") or 0) or max(0.01, round(len(wav) / 2 / 24000, 2))
        rows[length] = {"total_ms": round(total_ms), "synthesis_ms": round(synthesis_ms), "audio_seconds": round(audio_seconds, 2), "rtf": round((synthesis_ms / 1000) / audio_seconds, 3), "bytes": len(wav)}
        rows[length]["wav"] = wav
    return rows


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--venv", default=os.environ.get("VENV", str(Path.home() / "agent-fleet" / ".venv-tts")))
    parser.add_argument("--out", default="artifacts/tts")
    parser.add_argument("--engine", default=os.environ.get("HUB_TTS_ENGINE", "woof"))
    parser.add_argument("--voice", default=os.environ.get("TTS_VOICE", "juno"))
    args = parser.parse_args()
    workdir = Path(args.out) / f"{args.engine}-{args.voice or 'default'}"
    workdir.mkdir(parents=True, exist_ok=True)
    result = {"engine": args.engine, "voice": args.voice, "port": PORT, "machine": subprocess.run(["uname", "-m"], capture_output=True, text=True).stdout.strip()}

    # Cold: one fresh process per length; first audio includes the model load (spawn-to-first-byte).
    for length, parts in SENTENCES.items():
        proc, boot_s = start_server(args.venv, args.engine, args.voice, workdir)
        try:
            row = run_lengths()[length]
            row["boot_healthy_ms"] = round(boot_s * 1000)
            row["memory_rss_kb"] = rss_kb(proc)
            result[f"cold_{length}"] = row
            (workdir / f"cold-{length}.wav").write_bytes(row.pop("wav"))
        finally:
            stop_server(proc)

    # Warm: one long-lived process; three shots per length after three throwaway warm-ups.
    proc, _ = start_server(args.venv, args.engine, args.voice, workdir)
    try:
        run_lengths()  # warm the caches; large round already ran cold
        for length, parts in SENTENCES.items():
            shots = []
            last_wav = b""
            for _ in range(3):
                row = run_lengths()[length]
                shots.append({k: row[k] for k in ("synthesis_ms", "total_ms", "audio_seconds", "rtf")})
                last_wav = row["wav"]
            median = {k: round(statistics.median(s[k] for s in shots), 3) for k in shots[0]}
            median["memory_rss_kb"] = rss_kb(proc)
            result[f"warm_{length}"] = {"median": median, "shots": shots}
            (workdir / f"warm-{length}.wav").write_bytes(last_wav)
    finally:
        stop_server(proc)

    print(json.dumps(result, indent=2) + "\nsample wavs in " + str(workdir))


if __name__ == "__main__":
    main()
