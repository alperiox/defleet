#!/usr/bin/env python3
"""Loopback-only local TTS (Supertonic 3 by default, Underdog Woof optional). No transcript/audio files or request logging."""
import io
import json
import os
import re
import sys
import threading
import time
import wave
from collections import OrderedDict
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

VOICES = ("mira", "juno")
SUPERTONIC_VOICES = ("M1", "M2", "M3", "M4", "M5", "F1", "F2", "F3", "F4", "F5")
MAX_TEXT = 1500
MAX_BODY = 16384


MAX_SEEDS = 3
RATE = 24000


def speakable(text):
    """Make written text easier for the model: hyphenated names and labels read badly ("claude-laptop:")."""
    text = re.sub(r"(?<=[A-Za-z])-(?=[A-Za-z])", " ", text)
    return re.sub(r"\s*:\s*", ", ", text)


def count_glitches(audio):
    """Clean speech has no sample-to-sample jumps this large; derailed generations do (clicks and stutters)."""
    import numpy as np
    return int((np.abs(np.diff(audio)) > 0.5).sum())


def squeeze_silences(audio, longest=0.35, rate=RATE):
    """Cap pauses between phrases (Woof leaves 0.6-0.8 s) so replies do not drag; keep a natural gap."""
    import numpy as np
    window = int(0.02 * rate)
    smooth = np.sqrt(np.convolve(audio * audio, np.ones(window) / window, mode="same"))
    quiet = smooth < 0.005
    keep = np.ones(len(audio), dtype=bool)
    start = None
    limit = int(longest * rate)
    for index, flag in enumerate(np.append(quiet, False)):
        if flag and start is None:
            start = index
        elif not flag and start is not None:
            if index - start > limit:
                keep[start + limit:index] = False
            start = None
    return audio[keep]


class WoofEngine:
    name = "woof"
    voices = VOICES
    rate = 24000
    credit = "Voice by Underdog Woof"

    def __init__(self, model_dir, voice):
        root = Path(model_dir).expanduser().resolve()
        if not (root / "underdog_woof" / "__init__.py").is_file():
            raise ValueError("HUB_TTS_MODEL_DIR must contain the downloaded underdog_woof package")
        sys.path.insert(0, str(root))
        from underdog_woof import Woof
        self.factory = Woof
        self.models = {voice: Woof(voice=voice)}

    def render(self, text, voice):
        # The server lock protects both global Woof RNG and alternate-voice loading.
        import numpy as np
        if voice not in self.models:
            self.models[voice] = self.factory(voice=voice)
        text = speakable(text)
        best = None
        # Woof occasionally derails on odd tokens (a stall-and-retry inside the model, audible as glitches): try other seeds.
        for seed in range(MAX_SEEDS):
            audio = np.asarray(self.models[voice](text, seed=seed), dtype=np.float32)
            if audio.ndim != 1 or not 0 < audio.size <= 24000 * 300:
                raise ValueError("Invalid generated audio")
            glitches = count_glitches(audio)
            if best is None or glitches < best[0]:
                best = (glitches, audio)
            if glitches == 0:
                break
        audio = squeeze_silences(best[1])
        pcm = (np.clip(np.nan_to_num(audio), -1, 1) * 32767).astype("<i2").tobytes()
        result = io.BytesIO()
        with wave.open(result, "wb") as wav:
            wav.setnchannels(1)
            wav.setsampwidth(2)
            wav.setframerate(24000)
            wav.writeframes(pcm)
        return result.getvalue()


def wav_bytes(audio, rate):
    import numpy as np
    pcm = (np.clip(np.nan_to_num(audio), -1, 1) * 32767).astype("<i2").tobytes()
    result = io.BytesIO()
    with wave.open(result, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(rate)
        wav.writeframes(pcm)
    return result.getvalue()


class SupertonicEngine:
    """Supertone/supertonic-3 on ONNX Runtime (CPU). OpenRAIL-M; weights download into the Hugging Face cache on first start."""
    name = "supertonic"
    voices = SUPERTONIC_VOICES
    credit = "Voice by Supertonic"

    def __init__(self, voice):
        from supertonic import TTS
        self.tts = TTS(auto_download=True)
        self.rate = int(getattr(self.tts, "sample_rate", 44100) or 44100)
        self.styles = {voice: self.tts.get_voice_style(voice_name=voice)}

    def render(self, text, voice):
        import numpy as np
        if voice not in self.styles:
            self.styles[voice] = self.tts.get_voice_style(voice_name=voice)
        text = speakable(text)
        best = None
        for _ in range(2):
            wav, _duration = self.tts.synthesize(text, voice_style=self.styles[voice], lang="en")
            audio = np.asarray(wav, dtype=np.float32).reshape(-1)  # the SDK returns a (1, samples) batch
            if not 0 < audio.size <= self.rate * 300:
                raise ValueError("Invalid generated audio")
            glitches = count_glitches(audio)
            if best is None or glitches < best[0]:
                best = (glitches, audio)
            if glitches == 0:
                break
        return wav_bytes(squeeze_silences(best[1], rate=self.rate), self.rate)


class SpeechServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, address, engine, voice="mira", cache_size=8):
        self.voices = getattr(engine, "voices", VOICES)
        if voice not in self.voices or not 0 <= cache_size <= 64:
            raise ValueError("Unknown voice for this engine; cache size must be 0..64")
        self.engine = engine
        self.voice = voice
        self.cache_size = cache_size
        self.cache = OrderedDict()
        self.lock = threading.Lock()
        super().__init__(address, SpeechHandler)

    def speak(self, text, voice):
        with self.lock:
            key = (text, voice)
            if key in self.cache:
                self.cache.move_to_end(key)
                return self.cache[key]
            audio = self.engine.render(text, voice)
            if self.cache_size:
                self.cache[key] = audio
                while len(self.cache) > self.cache_size:
                    self.cache.popitem(last=False)
            return audio


class SpeechHandler(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass  # A path or error may contain user text; never log requests.

    def send(self, status, data, mime="application/json", extra=None):
        if mime == "application/json":
            data = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        for name, value in (extra or {}).items():
            self.send_header(name, value)
        self.end_headers()
        try:
            self.wfile.write(data)
        except (BrokenPipeError, ConnectionResetError):
            pass  # The hub may have cancelled or hit its timeout.

    def do_GET(self):
        if self.path != "/health":
            return self.send(404, {"error": "Not found"})
        engine = self.server.engine
        self.send(200, {"ok": True, "engine": getattr(engine, "name", "woof"), "voice": self.server.voice,
                        "sampleRate": getattr(engine, "rate", 24000), "credit": getattr(engine, "credit", "Voice by Underdog Woof")})

    def do_POST(self):
        if self.path != "/speak":
            return self.send(404, {"error": "Not found"})
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size <= MAX_BODY:
                raise ValueError()
            if self.headers.get("Content-Type", "").split(";")[0].strip() != "application/json":
                raise ValueError()
            body = json.loads(self.rfile.read(size))
            text = body.get("text")
            voice = body.get("voice", self.server.voice)
            if not isinstance(text, str) or not text.strip() or len(text) > MAX_TEXT or voice not in self.server.voices:
                raise ValueError()
        except (ValueError, TypeError, AttributeError):
            return self.send(400, {"error": "Expected text (1..1500 characters) and optional voice for this engine"})
        started = time.perf_counter()
        try:
            audio = self.server.speak(text, voice)
        except Exception:
            return self.send(500, {"error": "Speech generation failed"})
        elapsed = str(round((time.perf_counter() - started) * 1000))
        self.send(200, audio, "audio/wav", {"X-TTS-Ms": elapsed,
                  "X-TTS-Synthesis-Ms": elapsed, "X-TTS-Engine": getattr(self.server.engine, "name", "woof"), "X-TTS-Voice": voice,
                  "X-TTS-Audio-Seconds": f"{(len(audio) - 44) / (2 * getattr(self.server.engine, 'rate', 24000)):.2f}"})


def main():
    kind = os.environ.get("HUB_TTS_ENGINE", "supertonic")
    if kind not in ("supertonic", "woof"):
        raise ValueError("HUB_TTS_ENGINE must be supertonic or woof")
    voice = os.environ.get("HUB_TTS_VOICE", os.environ.get("TTS_VOICE", "M1" if kind == "supertonic" else "juno"))
    if voice not in (SUPERTONIC_VOICES if kind == "supertonic" else VOICES):
        raise ValueError("HUB_TTS_VOICE is not a voice of the " + kind + " engine")
    port = int(os.environ.get("HUB_TTS_PORT", os.environ.get("TTS_PORT", "18116")))
    if not 0 <= port <= 65535:
        raise ValueError("HUB_TTS_PORT must be 0..65535")
    cache_size = int(os.environ.get("HUB_TTS_CACHE_SIZE", "8"))
    if not 0 <= cache_size <= 64:
        raise ValueError("HUB_TTS_CACHE_SIZE must be 0..64")
    if kind == "woof":
        directory = os.environ.get("HUB_TTS_MODEL_DIR") or os.environ.get("WOOF_MODEL_DIR")
        if not directory:
            raise ValueError("Set HUB_TTS_MODEL_DIR to the downloaded Underdog-Woof repository directory")
        engine = WoofEngine(directory, voice)
    else:
        engine = SupertonicEngine(voice)
    with SpeechServer(("127.0.0.1", port), engine, voice, cache_size) as server:
        print(f"{kind} TTS ready on http://127.0.0.1:{server.server_port}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    try:
        main()
    except (ValueError, ImportError, OSError) as error:
        print(f"TTS setup error: {error}", file=sys.stderr)
        sys.exit(1)
