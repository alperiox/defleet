"""Measure Smart Turn v3 through the running STT service /v1/turn-complete endpoint.

Sends each `say` clip, the human's real fragments, trailing-silence variants, a noisy clip
and the 3-second-silence probe. Writes JSON (probabilities, threshold and error counts) to
artifacts/turn/measurements.json and prints a table. Latency comes from the endpoint's `ms`.
"""
import json
import subprocess
import urllib.request
from pathlib import Path

BASE = "http://127.0.0.1:18114/v1/turn-complete"
OUT = Path(__file__).resolve().parent.parent / "artifacts" / "turn"

CLIPS = [
    # (name, file, expect_complete, note)
    ("complete-1", "complete-1.wav", True, "say Samantha: Can you check up on the workspace named han-test?"),
    ("complete-2", "complete-2.wav", True, "say Samantha: What tasks are open in the workspace?"),
    ("complete-3", "complete-3.wav", True, "say Samantha: How many agents are online right now?"),
    ("complete-4", "complete-4.wav", True, "say Samantha: Is there anything waiting for me right now?"),
    ("complete-5", "complete-5.wav", True, "say Karen: What did the usage report say today?"),
    ("complete-6", "complete-6.wav", True, "say Karen: Talk to codex one about the release."),
    ("trunc-1", "trunc-1.wav", False, "say Samantha: Can you check up on the"),
    ("trunc-2", "trunc-2.wav", False, "say Samantha: What tasks are open in"),
    ("trunc-3", "trunc-3.wav", False, "say Samantha: Um, so I was wondering"),
    ("trunc-4", "trunc-4.wav", False, "say Karen: Can you?"),
    ("trunc-5", "trunc-5.wav", False, "say Karen: on the workspace named han test."),
]


def judge(path):
    body = Path(path).read_bytes()
    request = urllib.request.Request(BASE, data=body, headers={"content-type": "audio/wav"})
    try:
        with urllib.request.urlopen(request, timeout=120) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as e:
        return {"probability": None, "complete": None, "error": f"{e.code}: {e.read().decode()[:120]}"}
    except Exception as e:
        return {"probability": None, "complete": None, "error": str(e)[:120]}


def resample_to(src, dst, seconds_appended=0.0, noise_gain=0.0):
    import wave as wavemod
    import numpy as np
    with wavemod.open(src, "rb") as w:
        audio = np.frombuffer(w.readframes(w.getnframes()), dtype=np.int16).astype(np.float32)
    if noise_gain > 0:
        noise = np.random.default_rng(7).normal(0, 32767 * noise_gain, size=audio.size)
        mixed = np.clip(audio + noise, -32768, 32767)
        audio = mixed.astype(np.int16)
    tail = int(16000 * seconds_appended)
    if tail:
        audio = np.concatenate([audio, np.zeros(tail, dtype=np.int16)])
    out = wavemod.open(dst, "wb")
    out.setnchannels(1); out.setsampwidth(2); out.setframerate(16000)
    out.writeframes(audio.astype(np.int16).tobytes()); out.close()


def main():
    OUT.mkdir(parents=True, exist_ok=True)
    rows = []
    # human's real fragments read as complete "sentences" by `say`, though semantically unfinished:
    human_real = {"human-frag-Can you?": "Can you?", "human-frag-on the workspace named han-test": "on the workspace named han-test", "human-frag-Um...": "Um"}
    for name, file, expect, note in CLIPS:
        result = judge("/tmp/turn-clips/" + file)
        rows.append({"clip": name, "expect_complete": expect, **result, "note": note})
    for name, text in {"human-frag-1": "Can you?", "human-frag-2": "on the workspace named han test.", "human-frag-3": "Um"}.items():
        subprocess.run(["say", "-v", "Samantha", "-o", f"/tmp/turn-clips/{name}.wav", "--data-format=LEI16@16000", text], check=True)
        result = judge(f"/tmp/turn-clips/{name}.wav")
        rows.append({"clip": name, "expect_complete": False, **result, "note": f"human's real fragment spoken verbatim: {text!r}"})

    # trailing silence on one complete and one truncated clip
    for base in ("complete-1", "trunc-2"):
        for tail in (0.2, 0.4, 0.8):
            dst = f"/tmp/turn-clips/{base}-tail{int(tail*100)}.wav"
            resample_to(f"/tmp/turn-clips/{base}-raw.wav", dst, seconds_appended=tail)
            result = judge(dst)
            rows.append({"clip": f"{base}-tail{int(tail*100)}ms", "expect_complete": None, **result, "note": f"{base} with {tail}s trailing silence"})

    # background noise under a complete sentence (rng 7, ~ -6dBFS relative standard deviation)
    dst = "/tmp/turn-clips/complete-1-noise.wav"
    resample_to("/tmp/turn-clips/complete-1-raw.wav", dst, noise_gain=0.02)
    rows.append({"clip": "complete-1-noise", "expect_complete": None, **judge(dst), "note": "complete-1 with added gaussian noise (sd 2% FS)"})

    # pure 3 s silence (written by the wave module, so the header is canonical)
    import wave as wavemod
    silent = "/tmp/turn-clips/silence-3s.wav"
    with wavemod.open(silent, "wb") as w:
        w.setnchannels(1); w.setsampwidth(2); w.setframerate(16000)
        w.writeframes(b"\x00\x00" * 16000 * 3)
    rows.append({"clip": "silence-3s", "expect_complete": None, **judge(silent), "note": "3 s of digital silence"})

    # warm latency: three more calls on complete-1
    latencies = [judge("/tmp/turn-clips/complete-1.wav")["ms"] for _ in range(3)]
    rows.append({"clip": "latency-warm", **{"ms": int(sum(latencies) / len(latencies))}, "expect_complete": None, "note": f"warm mean of {latencies}"})

    OUT.mkdir(parents=True, exist_ok=True)
    (OUT / "measurements.json").write_text(json.dumps(rows, indent=2))
    print(json.dumps(rows, indent=2))


if __name__ == "__main__":
    main()
