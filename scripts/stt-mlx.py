"""Private loopback MLX Whisper endpoint + Smart Turn end-of-turn judge. No audio/transcript request logging or persistence."""
import asyncio
import io
import os
import subprocess
import sys
import tempfile
import time
import wave as wavemod
from array import array
from pathlib import Path
from contextlib import asynccontextmanager
import mlx_whisper
from stt_prompt_guard import transcribe_text
from fastapi import FastAPI, File, Form, HTTPException, Request, UploadFile
import uvicorn
MODEL = os.environ.get('STT_MLX_MODEL', 'mlx-community/whisper-small-mlx')

# --- Smart Turn v3 (pipecat-ai): end-of-turn probability, ONNX int8, 16 kHz mono, BSD-2-Clause ---
TURN_ENABLED = os.environ.get('TURN_ENABLED', '1') == '1'
TURN_MODEL_DIR = Path(os.environ.get('TURN_MODEL_DIR') or Path.home() / 'agent-fleet/models/smart-turn')
TURN_ONNX_NAME = os.environ.get('TURN_ONNX_NAME', 'smart-turn-v3.2-cpu.onnx')
TURN_SRC_URL = 'https://github.com/pipecat-ai/smart-turn (BSD-2-Clause)'
turn_state = {'session': None, 'extractor': None}

lock = asyncio.Lock()
@asynccontextmanager
async def lifespan(app):
    # Load once before serving; requests share one cached model and run serially.
    from mlx_whisper.transcribe import ModelHolder
    import mlx.core as mx
    ModelHolder.get_model(MODEL, mx.float16)
    # Smart Turn loads after transcription is ready, so an missing model file never disturbs dictation.
    if TURN_ENABLED:
        try: _load_smart_turn()
        except Exception: pass  # /health says turn:false; /v1/turn-complete answers with a clear 503
    yield
app = FastAPI(lifespan=lifespan)
@app.get('/health')
def health():
    result = {'ok': True, 'model': MODEL, 'language': 'en', 'turn': turn_state['session'] is not None}
    if turn_state['session'] is not None: result['turn_model'] = TURN_ONNX_NAME
    return result
@app.post('/v1/audio/transcriptions')
async def transcribe(file: UploadFile = File(...), prompt: str = Form(''), language: str = Form('en')):
    if language != 'en':
        raise HTTPException(400, 'Only English is enabled.')
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(suffix=Path(file.filename or 'audio.webm').suffix, delete=False) as output:
            temporary = output.name
            size = 0
            while chunk := await file.read(65536):
                size += len(chunk)
                if size > 12 * 1024 * 1024:
                    raise HTTPException(413, 'Audio too large.')
                output.write(chunk)
        async with lock:
            # MLX GPU streams belong to the loading thread; this private single-worker service serializes inference here.
            # Silence and room noise make Whisper invent subtitle boilerplate ("thanks for watching, please subscribe") and loop on it.
            # Do not carry text between windows, and let Whisper's own no-speech / repetition checks reject such audio.
            text = transcribe_text(mlx_whisper.transcribe, temporary, prompt[:8192], path_or_hf_repo=MODEL, language='en', verbose=None, temperature=0.0,
                                            condition_on_previous_text=False, no_speech_threshold=0.5, compression_ratio_threshold=2.0, logprob_threshold=-1.0)
        return {'text': text, 'language': 'en'}
    except HTTPException:
        raise
    except Exception:
        raise HTTPException(500, 'Local transcription failed.') from None
    finally:
        await file.close()
        if temporary:
            Path(temporary).unlink(missing_ok=True)


# --- Smart Turn v3: end-of-turn probability for the voice tab (pipecat-ai/smart-turn-v3, BSD-2-Clause) ---

def _load_smart_turn():
    onnx_path = TURN_MODEL_DIR / TURN_ONNX_NAME
    if not onnx_path.exists():
        raise FileNotFoundError(f'{onnx_path} is missing; download it from pipecat-ai/smart-turn-v3 (hf download).')
    # The reference implementation is the pipecat-ai/smart-turn inference.py: a transformers
    # WhisperFeatureExtractor(chunk_length=8) plus onnxruntime. Same libraries, so features match by construction.
    from transformers import WhisperFeatureExtractor
    import onnxruntime as ort
    so = ort.SessionOptions()
    so.execution_mode = ort.ExecutionMode.ORT_SEQUENTIAL
    so.inter_op_num_threads = 1
    so.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    turn_state['session'] = ort.InferenceSession(str(onnx_path), sess_options=so)
    turn_state['extractor'] = WhisperFeatureExtractor(chunk_length=8)


def _pcm16_bytes_to_float(raw: bytes):
    samples = array('h')
    samples.frombytes(raw)   # WAV is little-endian PCM16; every mainstream platform is little-endian
    peak = max(1, max(abs(v) for v in samples) if len(samples) else 1)
    scale = 1.0 if peak <= 32000 else 32000.0 / peak  # only normalize when clipping was already possible
    return [v * scale / 32768.0 for v in samples]


def _decode_from_bytes(audio_bytes: bytes, suffix: str = '.wav'):
    """Raw PCM16 WAV goes through stdlib wave; anything else through ffmpeg's decode (file,pipe protocols only)."""
    import numpy as np
    if suffix in ('.wav', '.wave') and len(audio_bytes) > 44:
        try:
            with wavemod.open(io.BytesIO(audio_bytes), 'rb') as w:
                if w.getframerate() == 16000 and w.getnchannels() == 1 and w.getsampwidth() == 2:
                    frames = w.readframes(w.getnframes())
                    return np.array(_pcm16_bytes_to_float(frames), dtype=np.float32)
        except (wavemod.Error, EOFError):
            pass  # fall through to ffmpeg (container oddities, broken headers)
    with tempfile.NamedTemporaryFile(suffix=suffix or '.bin', delete=False) as spool:
        spool.write(audio_bytes)
        input_path = spool.name
    try:
        process = subprocess.run(
            ['ffmpeg', '-v', 'error', '-protocol_whitelist', 'file,pipe', '-format_whitelist', 'wav,ogg,matroska,webm',
             '-i', input_path, '-vn', '-ac', '1', '-ar', '16000', '-f', 's16le', 'pipe:1'],
            capture_output=True, timeout=30)
        if process.returncode != 0 or not process.stdout:
            raise HTTPException(400, 'Audio could not be decoded for turn detection. Try a new recording.')
        return np.array(_pcm16_bytes_to_float(process.stdout), dtype=np.float32)
    except subprocess.TimeoutExpired:
        raise HTTPException(400, 'Audio could not be decoded for turn detection. Try a new recording.') from None
    finally:
        Path(input_path).unlink(missing_ok=True)


def _predict_turn_probability(audio):
    """The reference predict_endpoint (pipecat-ai/smart-turn inference.py): pad/trim to 8 s, Whisper log-mel, sigmoid."""
    import numpy as np
    if audio.size > 8 * 16000:
        audio = audio[-8 * 16000:]                      # keep the end (the model judges the last complete phrase)
    elif audio.size < 8 * 16000:
        audio = np.concatenate([np.zeros(8 * 16000 - audio.size, dtype=np.float32), audio])  # pad at the front
    inputs = turn_state['extractor'](audio, sampling_rate=16000, return_tensors='np', padding='max_length',
                                     max_length=8 * 16000, truncation=True, do_normalize=True)
    features = inputs.input_features.squeeze(0).astype(np.float32)
    features = np.expand_dims(features, axis=0)
    outputs = turn_state['session'].run(None, {'input_features': features})
    return float(outputs[0][0].item())


@app.post('/v1/turn-complete')
async def turn_complete(request: Request, file: UploadFile = File(None)):
    """{probability, complete, ms}: probability that the speaker has finished their turn."""
    if turn_state['session'] is None:
        raise HTTPException(503, 'Turn detection is not loaded on this service (TURN_ENABLED=0 or the model file is missing).')
    started = time.monotonic()
    suffix, content = '.wav', b''
    if file is not None and (file.filename or file.content_type):
        suffix = Path(file.filename or 'audio.webm').suffix or '.wav'
        size = 0
        chunks = []
        while chunk := await file.read(65536):
            size += len(chunk)
            if size > 12 * 1024 * 1024:
                raise HTTPException(413, 'Audio too large.')
            chunks.append(chunk)
        content = b''.join(chunks)
    else:
        content = await request.body()
        suffix = 'wav' in (request.headers.get('content-type') or '') and '.wav' or (request.headers.get('x-audio-format') or '.wav')
        if suffix != '.wav' and not suffix.startswith('.'): suffix = '.' + suffix
    if not content:
        raise HTTPException(400, 'Audio is empty.')
    async with lock:  # serial with transcription: one worker serves both endpoints
        audio = await asyncio.to_thread(_decode_from_bytes, content, suffix)
        try:
            probability = await asyncio.to_thread(_predict_turn_probability, audio)
        except Exception:
            raise HTTPException(500, 'Turn detection failed.') from None
    return {'probability': round(probability, 4), 'complete': probability >= 0.5,
            'ms': round((time.monotonic() - started) * 1000)}

if __name__ == '__main__':
    uvicorn.run(app, host='127.0.0.1', port=int(os.environ.get('STT_PORT', '18104')), access_log=False, log_level='warning')
