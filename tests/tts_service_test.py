"""Stdlib-only service protocol/cache/concurrency tests; no model download needed."""
import importlib.util
import io
import json
import os
import subprocess
import sys
import threading
import time
import unittest
from unittest.mock import patch
import urllib.error
import urllib.request
import wave
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "tts-service.py"
spec = importlib.util.spec_from_file_location("fleet_tts", SCRIPT)
service = importlib.util.module_from_spec(spec)
spec.loader.exec_module(service)


class Engine:
    def __init__(self):
        self.calls = []
        self.active = 0
        self.peak = 0

    def render(self, text, voice):
        self.active += 1
        self.peak = max(self.peak, self.active)
        self.calls.append((text, voice))
        time.sleep(0.01)
        out = io.BytesIO()
        with wave.open(out, "wb") as wav:
            wav.setparams((1, 2, 24000, 0, "NONE", "not compressed"))
            wav.writeframes(b"\0\0" * 2400)
        self.active -= 1
        return out.getvalue()


class ServiceTest(unittest.TestCase):
    def setUp(self):
        self.engine = Engine()
        self.server = service.SpeechServer(("127.0.0.1", 0), self.engine, cache_size=2)
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()
        self.url = f"http://127.0.0.1:{self.server.server_port}"

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()

    def post(self, body):
        request = urllib.request.Request(self.url + "/speak", json.dumps(body).encode(), {"Content-Type": "application/json"})
        return urllib.request.urlopen(request, timeout=5)

    def test_health_wav_validation_and_lru(self):
        with urllib.request.urlopen(self.url + "/health") as response:
            self.assertEqual(json.load(response)["sampleRate"], 24000)
        for body in [{"text": ""}, {"text": "x" * 1501}, {"text": "hi", "voice": "unknown"}, []]:
            with self.assertRaises(urllib.error.HTTPError) as caught:
                self.post(body)
            self.assertEqual(caught.exception.code, 400)
        for text, voice in [("First", "mira"), ("First", "mira"), ("First", "juno"), ("Third", "mira"), ("First", "mira")]:
            with self.post({"text": text, "voice": voice}) as response:
                self.assertEqual(response.headers["Content-Type"], "audio/wav")
                self.assertIn("no-store", response.headers["Cache-Control"])
                self.assertGreaterEqual(int(response.headers["X-TTS-Ms"]), 0)
                with wave.open(io.BytesIO(response.read())) as wav:
                    self.assertEqual((wav.getframerate(), wav.getnchannels(), wav.getsampwidth()), (24000, 1, 2))
        self.assertEqual(len(self.engine.calls), 4)
        self.assertEqual(len(self.server.cache), 2)

    def test_serializes_generation_and_coalesces_duplicate_cache_requests(self):
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda _: self.post({"text": "Same"}).close(), range(4)))
        self.assertEqual(self.engine.peak, 1)
        self.assertEqual(self.engine.calls, [("Same", "mira")])
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda i: self.post({"text": str(i)}).close(), range(4)))
        self.assertEqual(self.engine.peak, 1)

    def test_default_port_avoids_stt_and_measurement_process_disables_cache(self):
        with patch.dict(os.environ, {"HUB_TTS_MODEL_DIR": "fixture", "HUB_TTS_ENGINE": "woof"}):
            for key in ["HUB_TTS_PORT", "TTS_PORT", "HUB_TTS_VOICE", "TTS_VOICE", "HUB_TTS_CACHE_SIZE"]:
                os.environ.pop(key, None)
            with patch.object(service, "WoofEngine") as engine, patch.object(service, "SpeechServer") as server:
                server.return_value.__enter__.return_value.serve_forever.side_effect = KeyboardInterrupt
                service.main()
                self.assertEqual(server.call_args.args, (("127.0.0.1", 18116), engine.return_value, "juno", 8))
            measure_spec = importlib.util.spec_from_file_location("tts_measure", SCRIPT.with_name("tts-measure.py"))
            measure = importlib.util.module_from_spec(measure_spec)
            measure_spec.loader.exec_module(measure)
            import tempfile
            with tempfile.TemporaryDirectory() as directory, patch.object(measure.subprocess, "Popen") as process, patch.object(measure.urllib.request, "urlopen") as health:
                health.return_value.__enter__.return_value.status = 200
                measure.start_server("fixture-venv", "woof", "mira", Path(directory))
                env = process.call_args.kwargs["env"]
                self.assertEqual(env["HUB_TTS_PORT"], "18117")
                self.assertEqual(env["HUB_TTS_CACHE_SIZE"], "0")
                self.assertEqual(env["HUB_TTS_VOICE"], "mira")

    def test_unknown_engine_fails_clearly_before_model_loading(self):
        result = subprocess.run([sys.executable, "-B", str(SCRIPT)], env={**os.environ, "HUB_TTS_ENGINE": "other"}, capture_output=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b"HUB_TTS_ENGINE must be supertonic or woof", result.stderr)


if __name__ == "__main__":
    unittest.main()


class DefaultEngineTest(unittest.TestCase):
    def test_supertonic_with_voice_m1_is_the_default(self):
        with patch.dict(os.environ, {}):
            for key in ["HUB_TTS_ENGINE", "HUB_TTS_VOICE", "TTS_VOICE", "HUB_TTS_PORT", "TTS_PORT", "HUB_TTS_CACHE_SIZE"]:
                os.environ.pop(key, None)
            with patch.object(service, "SupertonicEngine") as engine, patch.object(service, "SpeechServer") as server:
                server.return_value.__enter__.return_value.serve_forever.side_effect = KeyboardInterrupt
                service.main()
                engine.assert_called_once_with("M1")
                self.assertEqual(server.call_args.args[2], "M1")

    def test_voice_must_belong_to_the_engine(self):
        env = {"HUB_TTS_ENGINE": "supertonic", "HUB_TTS_VOICE": "juno"}
        with patch.dict(os.environ, env), self.assertRaises(ValueError):
            service.main()


class PostProcessingTest(unittest.TestCase):
    def test_speakable_text(self):
        self.assertEqual(service.speakable("Message to claude-laptop: host it"), "Message to claude laptop, host it")
        self.assertEqual(service.speakable("3-5 items"), "3-5 items")

    def test_glitch_count_and_silence_squeeze(self):
        import numpy as np
        tone = (0.3 * np.sin(np.linspace(0, 2000, 24000))).astype("float32")
        self.assertEqual(service.count_glitches(tone), 0)
        spiky = tone.copy()
        spiky[100], spiky[101] = 0.9, -0.9
        self.assertGreater(service.count_glitches(spiky), 0)
        padded = np.concatenate([tone, np.zeros(24000, dtype="float32"), tone])
        squeezed = service.squeeze_silences(padded)
        self.assertLess(len(squeezed), len(padded) - 24000 * 0.5)
        self.assertGreater(len(squeezed), len(tone) * 2)
