import { wavRecorder, encodeWavBlob, resampleTo16k } from './voice.js';
import { VOICE_LIMITS } from './voice-core.js';
import { createVad, isNoiseOrHallucination, trimTrailingSilence } from './voice-vad.js';
import {createVoicePlayback} from './voice-playback.js';
import {voicePreferences,mergeLiveSnapshot} from './voice-live-state.js';
import { matchVoiceActionDecision, voiceActionTitle, voiceActionResult, voiceApprovalBody } from './voice-actions.js';
import {
  createEndpointStateMachine,
  isFillerUtterance,
  VOICE_THRESHOLDS,
  PROBABILITY_THRESHOLD,
  PAUSE_SILENCE_MS,
  HARD_FALLBACK_SILENCE_MS,
  NO_JUDGE_SILENCE_MS,
  MAX_UTTERANCE_MS,
  BARGE_IN_MIN_MIC_RMS,
  BARGE_IN_ECHO_MULTIPLIER,
  BARGE_IN_SUSTAINED_MS,
} from './voice-endpoint.js';

export function formatTimings(t) {
  if (!t) return '';
  const parts=[];
  for(const [key,label] of [['listenMs','listen'],['sttMs','stt'],['thinkMs','think'],['ttsMs','speak']]){
    const value=key==='ttsMs'?(t.ttsMs??t.speakMs):t[key];
    if(!Number.isFinite(value)||value<0)continue;
    let detail='';
    if(key==='sttMs'){
      const extra=[];
      if(Number.isFinite(t.sttServerMs))extra.push(`server ${(t.sttServerMs/1000).toFixed(1)} s`);
      if(Number.isFinite(t.uploadBytes))extra.push(`${Math.round(t.uploadBytes/1024)} KB`);
      if(extra.length)detail=` (${extra.join(', ')})`;
    }
    if(key==='ttsMs'&&t.ttsFirstMs!=null){
      detail=` (first ${(t.ttsFirstMs/1000).toFixed(1)} s)`;
    }
    parts.push(`${label} ${(value/1000).toFixed(1)} s${detail}`);
  }
  if ((t.ttsMs == null && t.speakMs == null) && t.ttsFirstMs != null) {
    parts.push(`speak … (first ${(t.ttsFirstMs/1000).toFixed(1)} s)`);
  }
  return parts.join(' · ');
}

export function splitReplyIntoSentences(text) {
  if (!text || typeof text !== 'string') return [];
  let s = text.trim();
  if (!s) return [];

  const SENTINEL = '\uE000';
  // Protect numbers with decimals (e.g. 3.5, 1.0, 44.1)
  s = s.replace(/(\d+)\.(\d+)/g, `$1${SENTINEL}$2`);

  // Protect common abbreviations
  const abbrevs = [
    'e.g.', 'i.e.', 'etc.', 'vs.', 'mr.', 'mrs.', 'ms.', 'dr.', 'prof.',
    'sr.', 'jr.', 'approx.', 'est.', 'min.', 'sec.', 'u.s.', 'u.k.', 'dept.'
  ];
  for (const abb of abbrevs) {
    const esc = abb.replace(/\./g, '\\.');
    const re = new RegExp('\\b' + esc, 'gi');
    s = s.replace(re, (m) => m.replace(/\./g, SENTINEL));
  }

  // Protect single-letter initials like "J. Doe" or "A. B."
  s = s.replace(/\b([A-Za-z])\./g, `$1${SENTINEL}`);

  // Split on sentence terminals: . ! ? followed by whitespace or end of string
  const rawParts = s
    .split(/(?<=[.!?]+)(?:\s+|$)/)
    .map((p) => p.replace(new RegExp(SENTINEL, 'g'), '.').trim())
    .filter(Boolean);

  if (rawParts.length === 0) return [];

  // Merge short fragments (< 25 characters) into the next sentence
  const chunks = [];
  for (let i = 0; i < rawParts.length; i++) {
    let p = rawParts[i];
    while (p.length < 25 && i + 1 < rawParts.length) {
      i++;
      p = p + ' ' + rawParts[i];
    }
    chunks.push(p);
  }

  // If the last chunk is very short and we have previous chunks, merge it backward
  if (chunks.length > 1 && chunks[chunks.length - 1].length < 25) {
    const last = chunks.pop();
    chunks[chunks.length - 1] = chunks[chunks.length - 1] + ' ' + last;
  }

  // Cap each chunk at 1500 characters
  const result = [];
  for (const c of chunks) {
    if (c.length <= 1500) {
      result.push(c);
    } else {
      let rem = c;
      while (rem.length > 1500) {
        let idx = rem.lastIndexOf(' ', 1500);
        if (idx <= 0) idx = 1500;
        result.push(rem.slice(0, idx).trim());
        rem = rem.slice(idx).trim();
      }
      if (rem) result.push(rem);
    }
  }

  return result;
}

export function stripVoiceProvenance(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/\s*\[Sent by you via voice\]\s*/gi, ' ').trim();
}

let globalPlaybackAudioCtx = null;

export function getPlaybackAudioContext() {
  if (typeof window === 'undefined') return null;
  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtx) return null;
  if (!globalPlaybackAudioCtx || globalPlaybackAudioCtx.state === 'closed') {
    globalPlaybackAudioCtx = new AudioCtx();
  }
  if (globalPlaybackAudioCtx.state === 'suspended') {
    void globalPlaybackAudioCtx.resume().catch(() => {});
  }
  return globalPlaybackAudioCtx;
}

export async function decodeAudioBuffer(audioCtx, arrayBuffer) {
  if (!audioCtx || !audioCtx.decodeAudioData) {
    throw new Error('decodeAudioData not supported');
  }
  return new Promise((resolve, reject) => {
    const copy = arrayBuffer.slice(0);
    const res = audioCtx.decodeAudioData(
      copy,
      (buf) => resolve(buf),
      (err) => reject(err),
    );
    if (res && typeof res.then === 'function') {
      res.then(resolve).catch(reject);
    }
  });
}

export function playPipelinedSpeech({
  api,
  text,
  run,
  isCurrentRun,
  onFirstAudio,
  onDone,
}) {
  const sentences = splitReplyIntoSentences(text);
  if (sentences.length === 0) {
    if (isCurrentRun()) onDone?.(0);
    return { stop: () => {}, inFlightCount: 0 };
  }

  let aborted = false;
  const abortController = new AbortController();
  const ttsStart = performance.now();
  let firstAudioReported = false;
  let doneReported = false;

  const audioCtx = getPlaybackAudioContext();
  const scheduledSources = [];
  let playbackScheduledEndTime = 0;
  let activeUtterance = null;
  let fallbackMode = false;
  let fallbackPendingTimer = null;
  let playbackEndTimer = null;

  function stop() {
    if (aborted) return;
    aborted = true;
    try {
      abortController.abort();
    } catch {}
    if (fallbackPendingTimer) {
      clearTimeout(fallbackPendingTimer);
      fallbackPendingTimer = null;
    }
    if (playbackEndTimer) {
      clearTimeout(playbackEndTimer);
      playbackEndTimer = null;
    }
    for (const src of scheduledSources) {
      try {
        src.stop();
        src.disconnect();
      } catch {}
    }
    scheduledSources.length = 0;
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
      activeUtterance = null;
    }
  }

  const chunks = sentences.map((s, i) => ({
    index: i,
    text: s,
    status: 'pending',
    buffer: null,
  }));

  let nextFetchIndex = 0;
  let activeFetches = 0;
  let nextPlayIndex = 0;

  function reportFirstAudioIfNeeded() {
    if (!firstAudioReported && !aborted && isCurrentRun()) {
      firstAudioReported = true;
      const firstMs = Math.max(1, Math.round(performance.now() - ttsStart));
      onFirstAudio?.(firstMs);
    }
  }

  function checkCompletion() {
    if (aborted || !isCurrentRun() || doneReported) return;
    if (!fallbackMode && nextPlayIndex < chunks.length) return;
    doneReported = true;
    const totalMs = Math.round(performance.now() - ttsStart);
    onDone?.(totalMs);
  }

  function startFallbackFrom(startIndex) {
    if (fallbackMode || aborted) return;
    fallbackMode = true;
    try {
      abortController.abort();
    } catch {}

    const remainingSentences = sentences.slice(startIndex);
    const fallbackText = remainingSentences.join(' ');
    if (!fallbackText) {
      checkCompletion();
      return;
    }

    const now = audioCtx ? audioCtx.currentTime : 0;
    const remainingAudioTimeMs = audioCtx && playbackScheduledEndTime > now
      ? Math.max(0, (playbackScheduledEndTime - now) * 1000)
      : 0;

    fallbackPendingTimer = setTimeout(() => {
      if (aborted || !isCurrentRun()) return;
      if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.SpeechSynthesisUtterance) {
        try {
          const UtteranceClass = window.SpeechSynthesisUtterance;
          const utterance = new UtteranceClass(fallbackText);
          activeUtterance = utterance;
          const voices = window.speechSynthesis.getVoices?.() || [];
          const enVoice = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith('en'));
          if (enVoice) {
            try {
              utterance.voice = enVoice;
            } catch {}
          }

          utterance.onstart = () => {
            reportFirstAudioIfNeeded();
          };
          const finishFallback = () => {
            if (aborted || !isCurrentRun()) return;
            activeUtterance = null;
            checkCompletion();
          };
          utterance.onend = finishFallback;
          utterance.onerror = finishFallback;
          window.speechSynthesis.speak(utterance);
          return;
        } catch {}
      }
      checkCompletion();
    }, remainingAudioTimeMs);
  }

  function scheduleChunk(chunk) {
    if (aborted || !isCurrentRun()) return;
    if (!audioCtx) {
      startFallbackFrom(chunk.index);
      return;
    }

    const buffer = chunk.buffer;
    const now = audioCtx.currentTime;
    const startAt = Math.max(now + 0.005, playbackScheduledEndTime);
    playbackScheduledEndTime = startAt + buffer.duration;

    const source = audioCtx.createBufferSource();
    source.buffer = buffer;

    const gainNode = audioCtx.createGain();
    const fadeDuration = 0.002;
    if (buffer.duration > fadeDuration * 2) {
      gainNode.gain.setValueAtTime(0, startAt);
      gainNode.gain.linearRampToValueAtTime(1, startAt + fadeDuration);
      gainNode.gain.setValueAtTime(1, Math.max(startAt + fadeDuration, startAt + buffer.duration - fadeDuration));
      gainNode.gain.linearRampToValueAtTime(0, startAt + buffer.duration);
    }

    source.connect(gainNode);
    gainNode.connect(audioCtx.destination);

    source.start(startAt);
    source.stop(startAt + buffer.duration);
    scheduledSources.push(source);

    source.onended = () => {
      const idx = scheduledSources.indexOf(source);
      if (idx !== -1) scheduledSources.splice(idx, 1);
      if (scheduledSources.length === 0 && nextPlayIndex >= chunks.length && !fallbackMode) {
        checkCompletion();
      }
    };

    if (!firstAudioReported) {
      const delayToStart = Math.max(0, (startAt - now) * 1000);
      setTimeout(() => {
        if (!aborted && isCurrentRun()) {
          reportFirstAudioIfNeeded();
        }
      }, delayToStart);
    }

    resetPlaybackEndTimer();
  }

  function resetPlaybackEndTimer() {
    if (playbackEndTimer) {
      clearTimeout(playbackEndTimer);
      playbackEndTimer = null;
    }
    if (aborted || fallbackMode) return;
    if (nextPlayIndex < chunks.length) return;

    if (!audioCtx) {
      checkCompletion();
      return;
    }

    const now = audioCtx.currentTime;
    const remainingMs = Math.max(0, (playbackScheduledEndTime - now) * 1000);
    playbackEndTimer = setTimeout(() => {
      checkCompletion();
    }, remainingMs + 30);
  }

  function playReadyChunks() {
    if (aborted || fallbackMode) return;
    while (nextPlayIndex < chunks.length) {
      const chunk = chunks[nextPlayIndex];
      if (chunk.status === 'ready' && chunk.buffer) {
        scheduleChunk(chunk);
        nextPlayIndex++;
      } else if (chunk.status === 'failed') {
        startFallbackFrom(nextPlayIndex);
        break;
      } else {
        break;
      }
    }
    if (nextPlayIndex >= chunks.length && !fallbackMode) {
      resetPlaybackEndTimer();
    }
  }

  async function fetchChunk(chunk) {
    chunk.status = 'fetching';
    activeFetches++;
    try {
      const res = await api(
        '/api/voice/speak',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: chunk.text }),
          signal: abortController.signal,
        },
        true,
      );
      if (!res || !res.ok) {
        throw new Error(`Speak API error: ${res?.status || 'unknown'}`);
      }
      const arrayBuffer = await res.arrayBuffer();
      if (aborted || !isCurrentRun()) return;

      if (!audioCtx) {
        throw new Error('AudioContext unavailable');
      }
      const audioBuffer = await decodeAudioBuffer(audioCtx, arrayBuffer);
      if (aborted || !isCurrentRun()) return;

      chunk.buffer = audioBuffer;
      chunk.status = 'ready';
    } catch (err) {
      if (aborted) return;
      chunk.status = 'failed';
    } finally {
      activeFetches--;
      if (!aborted && isCurrentRun()) {
        playReadyChunks();
        pumpFetches();
      }
    }
  }

  function pumpFetches() {
    if (aborted || fallbackMode) return;
    const maxInFlight = (nextPlayIndex > 0 || chunks[0].status === 'ready') ? 2 : 1;
    while (activeFetches < maxInFlight && nextFetchIndex < chunks.length) {
      const chunk = chunks[nextFetchIndex++];
      void fetchChunk(chunk);
    }
  }

  pumpFetches();

  return {
    stop,
    get inFlightCount() {
      return activeFetches;
    },
  };
}

export function createVoiceTab({ api, getWorkspaceId }) {
  let preferences;
  try { preferences=voicePreferences(JSON.parse(localStorage.getItem('fleet-voice-preferences')||'null')); }
  catch { preferences=voicePreferences(null); }
  let live = null;
  let liveAudioContext = null;
  let sharedPlayback=null,pendingSound=null;
  const uaFamily=/iPad|iPhone|iPod/.test(navigator.userAgent)?'ios':/Safari/.test(navigator.userAgent)&&!/Chrome/.test(navigator.userAgent)?'safari':/Chrome/.test(navigator.userAgent)?'chromium':'other';
  function soundDiagnostic(event){if(event.reason!=='ok'&&event.kind==='sound'&&event.state!=='running')liveSoundBlocked=true;liveDiagnostics.push({...event,state:event.state||liveAudioContext?.state||'absent',family:uaFamily});liveDiagnostics=liveDiagnostics.slice(-64);render();}
  function primeSound(){
    sharedPlayback?.close();
    sharedPlayback=createVoicePlayback({onDiagnostic:soundDiagnostic});
    liveAudioContext=sharedPlayback.context;
  }
  function blockedSound(audio,error){if(activeAudio!==audio)return;pendingSound=audio;liveSoundBlocked=true;soundDiagnostic({kind:'sound',stage:'classic_play',reason:['NotAllowedError','NotSupportedError','AbortError'].includes(error?.name)?error.name:'MediaError',state:liveAudioContext?.state||'unknown'});}
  function enableSound(){
    if(live){sharedPlayback?.unlock();live.enableSound();return;}
    if(!sharedPlayback)return;
    // The retry and context resume both start in this click, before any await.
    const attempt=sharedPlayback.unlock();
    void attempt.then(results=>{liveSoundBlocked=results.some(r=>r.status==='rejected');if(!liveSoundBlocked)pendingSound=null;render();});
  }
  let liveInterruptible = false;
  const actionDecisions=new Map();
  let liveError = false;
  let liveSoundBlocked=false;
  let lastLiveTurnAt = null;
  let liveDiagnostics = [];
  const liveInputsSeen = new Set();
  function savePreferences(){try{localStorage.setItem('fleet-voice-preferences',JSON.stringify(preferences));}catch{}}
  async function startLiveConversation() {
    stopAll();
    if(!window.isSecureContext || !navigator.mediaDevices?.getUserMedia){fail('Live voice requires HTTPS and microphone support. (code: support/unavailable)');return;}
    liveDiagnostics=[];
    // Unlock WebAudio in the Start click, before token/network awaits (Safari/iOS).
    try{primeSound();}
    catch{liveError=true;fail('Audio playback is unavailable. Use Classic mode. (code: audio_context/unavailable)');return;}

    const run=epoch;
    mode='conversation';convState='preparing';liveError=false;actionDecisions.clear();turns=[];lastTranscript='';pendingTurn=null;noiseNotice=null;pendingAction=null;currentSessionId=null;liveInputsSeen.clear();lastLiveTurnAt=null;render();
    try {
      soundDiagnostic({kind:'stage',stage:'bundle_load',reason:'starting'});
      let bundleTimer;
      const modulePromise=import('/voice-live.js');
      const module=await Promise.race([modulePromise,new Promise((_,reject)=>{bundleTimer=setTimeout(()=>reject(new DOMException('','TimeoutError')),30000);})]).finally(()=>clearTimeout(bundleTimer));
      const {createLiveVoice}=module;
      if(run!==epoch)return;
      live=createLiveVoice({api,audioContext:liveAudioContext,decoderElement:sharedPlayback.element,
        onDiagnostic(event){if(run===epoch)soundDiagnostic(event);},
        onSoundBlocked(value){if(run===epoch){liveSoundBlocked=value;render();}},
        onSession(id){if(run===epoch)currentSessionId=id;},
        onState(value,canInterrupt){if(run!==epoch)return;convState=value;liveInterruptible=canInterrupt;render();},
        onCredit(engine){if(run!==epoch)return;const credit=container?.querySelector('#voice-credit');if(credit)credit.textContent=engine==='woof'?'Voice by Underdog Woof':'Voice by Supertonic';},
        async onSnapshot(snapshot){
          if(run!==epoch)return;
          if(snapshot.pendingAction){
            const fresh=pendingAction?.id!==snapshot.pendingAction.id;
            pendingAction=snapshot.pendingAction;
            const decided=actionDecisions.get(pendingAction.id);if(decided?.payloadHash===pendingAction.payloadHash)Object.assign(pendingAction,decided);
            if(fresh)startExpiryTimer();
          }
          if(snapshot.turn?.createdAt && snapshot.turn.createdAt!==lastLiveTurnAt){lastLiveTurnAt=snapshot.turn.createdAt;void loadSessions();}
          turns=mergeLiveSnapshot(turns,snapshot);
          for(const turn of turns)if(turn.action?.id===pendingAction?.id)turn.action=pendingAction;
          if(snapshot.inputs?.length)lastTranscript=snapshot.inputs.at(-1).text;
          render();
          for(const input of snapshot.inputs||[]){
            if(liveInputsSeen.has(input.id))continue;
            liveInputsSeen.add(input.id);
            if(pendingAction?.status!=='pending'||pendingAction.requiresButton||input.pendingActionId!==pendingAction.id)continue;
            const card=container?.querySelector(`[data-action-id="${pendingAction.id}"]`);
            const decision=matchVoiceActionDecision(input.text,!!card&&!card.hidden);
            if(decision==='approve')await approveVoiceAction(pendingAction,false);
            if(decision==='cancel')await cancelVoiceAction(pendingAction,false);
          }
        },
        onError(message){if(run!==epoch)return;liveError=true;fail(message);},
      });
      await live.start({workspaceId:getWorkspaceId?.()||undefined,save:!dontSave,interruption:preferences.interruption});
    }catch(error){if(run===epoch){liveError=true;const reason=error?.name==='TimeoutError'?'TimeoutError':'load_failed';soundDiagnostic({kind:'failure',stage:'bundle_load',reason});fail('Live voice could not load. Reload or use Classic mode. (code: bundle_load/'+reason+')');}}
  }
  let mode = 'idle'; // 'idle' | 'conversation' | 'ptt'
  let state = 'idle'; // 'idle' | 'listening' | 'transcribing' | 'thinking' | 'speaking' | 'error'
  let convState = 'listening'; // 'listening' | 'hearing' | 'thinking' | 'speaking'
  let errorMessage = '';
  let currentSessionId = null;
  let dontSave = false;
  let turns = [];
  let sessions = [];
  let historyOpen = false;
  let pendingTurn = null; // null | { status: 'transcribing' | 'sending' | 'holding' | 'error', userText: string, statusText?: string, errorText?: string, retryFn?: Function }
  let endpointSm = null;
  let showDiagnostics = false;
  let lastDiagInfo = null;
  let activeJudgeController = null;
  let ttsController = null;
  let noiseNotice = null; // null | string ("didn't catch that")
  let noiseTimer = null;
  let lastTranscript = '';
  const actionCardNodes = new Map();
  const turnNodes = new Map();
  let turnFingerprint = '';

  // Patch a card in place: pending buttons retain their nodes and event listeners.
  function patchCardNode(node, fresh) {
    if(node.nodeType===Node.TEXT_NODE){if(node.nodeValue!==fresh.nodeValue)node.nodeValue=fresh.nodeValue;return;}
    for(const attr of [...node.attributes])if(!fresh.hasAttribute(attr.name))node.removeAttribute(attr.name);
    for(const attr of [...fresh.attributes])if(node.getAttribute(attr.name)!==attr.value)node.setAttribute(attr.name,attr.value);
    const children=[...fresh.childNodes];
    for(let i=0;i<children.length;i++){
      const child=children[i],old=node.childNodes[i];
      if(!old)node.append(child);
      else if(old.nodeType!==child.nodeType||old.nodeName!==child.nodeName)old.replaceWith(child);
      else patchCardNode(old,child);
    }
    while(node.childNodes.length>children.length)node.lastChild.remove();
  }
  function text(node,value){const next=String(value??'');if(node.textContent!==next)node.textContent=next;}
  function element(tag,cls,value){const node=document.createElement(tag);node.className=cls;if(value!==undefined)text(node,value);return node;}
  let pendingAction = null; // null | { id, sessionId, workspaceId, kind, target, agent, project, title, description, acceptance, assignee, text, payloadHash, createdAt, expiresAt, status, serverMsg?: string }
  let expiryTimer = null;

  function clearExpiryTimer() {
    if (expiryTimer) {
      clearInterval(expiryTimer);
      expiryTimer = null;
    }
  }

  function startExpiryTimer() {
    clearExpiryTimer();
    if (!pendingAction || pendingAction.status !== 'pending') return;
    expiryTimer = setInterval(() => {
      if (!pendingAction || pendingAction.status !== 'pending') {
        clearExpiryTimer();
        return;
      }
      const remaining = Math.max(0, Math.ceil((pendingAction.expiresAt - Date.now()) / 1000));
      if (remaining <= 0) {
        pendingAction.status = 'expired';
        clearExpiryTimer();
        render();
        return;
      }
      const countdownEl = container?.querySelector(`#voice-action-countdown-${pendingAction.id}`);
      if (countdownEl) {
        const mins = Math.floor(remaining / 60);
        const secs = remaining % 60;
        countdownEl.textContent = `Expires in ${mins}:${secs.toString().padStart(2, '0')}`;
      }
    }, 1000);
  }

  let activePlayer = null;
  let activeAudio = null;
  let activeUtterance = null;
  let lastTtsMs = null;

  let recorder = null;
  let stream = null;
  let audioCtx = null;
  let analyser = null;
  let vad = null;
  let vadTimer = null;
  let pttTimer = null;
  let recordStart = 0;
  let recordDurationMs = 0;
  let controller = null;
  let epoch = 0;
  let simulatedEnergy = null;
  let pcmPreRoll = [];
  let pcmPreRollSamples = 0;
  let pcmUtterance = [];
  let pcmProcessor = null;
  let pcmMute = null;
  let pttChunks = [];
  let pttSize = 0;
  let container = null;

  function setVoiceState(nextState, msg = '') {
    state = nextState;
    if (msg) errorMessage = msg;
    render();
  }

  function updateTitle() {
    document.title = document.title.replace(/^● Voice · /, '');
    if ((mode === 'ptt' && state === 'listening') || (mode === 'conversation' && convState !== 'speaking')) {
      document.title = '● Voice · ' + document.title;
    }
  }

  function capturePttLevel() {
    if (!analyser || state !== 'listening') return;
    const samples = new Uint8Array(analyser.fftSize);
    analyser.getByteTimeDomainData(samples);
    let sum = 0;
    for (let i = 0; i < samples.length; i++) {
      const v = (samples[i] - 128) / 128;
      sum += v * v;
    }
    const rms = Math.sqrt(sum / samples.length);
    const meter = container?.querySelector('#voice-level-meter');
    if (meter) meter.value = Math.min(1, rms * 4);
    if (mode === 'ptt' && state === 'listening') {
      requestAnimationFrame(capturePttLevel);
    }
  }

  function updateTimerDisplay() {
    const timerEl = container?.querySelector('#voice-timer');
    if (!timerEl) return;
    const elapsed = Math.floor((performance.now() - recordStart) / 1000);
    const mins = Math.floor(elapsed / 60);
    const secs = String(elapsed % 60).padStart(2, '0');
    timerEl.textContent = `${mins}:${secs}`;
  }

  function stopSpokenReply() {
    pendingSound=null;liveSoundBlocked=false;
    if (ttsController) {
      try { ttsController.abort(); } catch {}
      ttsController = null;
    }
    if (activePlayer) {
      try {
        activePlayer.stop();
      } catch {}
      activePlayer = null;
    }
    if (activeAudio) {
      try {
        activeAudio.pause();
        activeAudio.currentTime = 0;
      } catch {}
      activeAudio = null;
    }
    if (typeof window !== 'undefined' && window.speechSynthesis) {
      try {
        window.speechSynthesis.cancel();
      } catch {}
      activeUtterance = null;
    }
  }

  function cleanupAudioResources() {
    clearInterval(pttTimer);
    pttTimer = null;
    if (vadTimer) {
      clearInterval(vadTimer);
      vadTimer = null;
    }
    if (activeJudgeController) {
      try { activeJudgeController.abort(); } catch {}
      activeJudgeController = null;
    }
    if (endpointSm) {
      endpointSm.reset();
      endpointSm = null;
    }
    if (vad) {
      vad.reset();
      vad = null;
    }
    if (pcmProcessor) {
      try {
        pcmProcessor.disconnect();
        pcmProcessor.onaudioprocess = null;
      } catch {}
      pcmProcessor = null;
    }
    if (pcmMute) {
      try {
        pcmMute.disconnect();
      } catch {}
      pcmMute = null;
    }
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    if (audioCtx) {
      if(audioCtx!==liveAudioContext)void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    analyser = null;
  }

  function stopAll() {
    epoch++;
    live?.stop(); live=null; liveInterruptible=false;liveSoundBlocked=false;
    sharedPlayback?.close();sharedPlayback=null;pendingSound=null;liveAudioContext=null;
    clearTimeout(noiseTimer);
    noiseTimer = null;
    clearExpiryTimer();
    if (pendingTurn && (pendingTurn.status === 'transcribing' || pendingTurn.status === 'holding')) {
      pendingTurn = null;
    }
    if (controller) {
      try { controller.abort(); } catch {}
      controller = null;
    }
    stopSpokenReply();
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state === 'recording') {
        try { recorder.stop(); } catch {}
      }
      recorder = null;
    }
    cleanupAudioResources();
    pcmPreRoll = [];
    pcmPreRollSamples = 0;
    pcmUtterance = [];
    pttChunks = [];
    pttSize = 0;
    simulatedEnergy = null;
    mode = 'idle';
    state = 'idle';
    convState = 'listening';
    errorMessage = '';
    render();
  }

  function fail(msg) {
    epoch++;
    live?.stop(); live=null; liveInterruptible=false;liveSoundBlocked=false;
    sharedPlayback?.close();sharedPlayback=null;pendingSound=null;liveAudioContext=null;
    if (controller) {
      try { controller.abort(); } catch {}
      controller = null;
    }
    stopSpokenReply();
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      if (recorder.state === 'recording') {
        try { recorder.stop(); } catch {}
      }
      recorder = null;
    }
    cleanupAudioResources();
    pcmPreRoll = [];
    pcmPreRollSamples = 0;
    pcmUtterance = [];
    pttChunks = [];
    pttSize = 0;
    simulatedEnergy = null;
    mode = 'idle';
    errorMessage = msg;
    state = 'error';
    render();
  }

  // -------------------------------------------------------------
  // Hands-free conversation mode (VAD, auto-listen, barge-in)
  // -------------------------------------------------------------

  async function startConversation() {
    if (mode === 'conversation') return;
    if(preferences.transport==='live')return startLiveConversation();
    if (!window.isSecureContext) {
      fail('Voice requires HTTPS (or localhost). Open the secure hub address.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      fail('This browser does not support microphone recording.');
      return;
    }

    stopAll();
    try{primeSound();}catch{fail('Sound is unavailable. (code: audio_context/unavailable)');return;}
    const run = ++epoch;
    mode = 'conversation';
    convState = 'listening';
    errorMessage = '';
    render();

    try {
      const acquired = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));

      if (run !== epoch || mode !== 'conversation') {
        acquired.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = acquired;

      const Audio = window.AudioContext || window.webkitAudioContext;
      audioCtx = liveAudioContext;
      void audioCtx.resume().catch(()=>{});
      analyser = audioCtx.createAnalyser();
      analyser.fftSize = 512;
      const source = audioCtx.createMediaStreamSource(stream);
      source.connect(analyser);

      pcmPreRoll = [];
      pcmPreRollSamples = 0;
      pcmUtterance = [];

      pcmProcessor = audioCtx.createScriptProcessor(4096, 1, 1);
      pcmMute = audioCtx.createGain();
      pcmMute.gain.value = 0;
      source.connect(pcmProcessor);
      pcmProcessor.connect(pcmMute);
      pcmMute.connect(audioCtx.destination);

      pcmProcessor.onaudioprocess = (e) => {
        if (run !== epoch || mode !== 'conversation') return;
        const input = e.inputBuffer.getChannelData(0);
        const block = new Float32Array(input);
        if (convState === 'hearing' || convState === 'holding') {
          pcmUtterance.push(block);
        } else {
          pcmPreRoll.push(block);
          pcmPreRollSamples += block.length;
          // Speech is only confirmed after minSpeechMs, and soft onsets ("wh", "th") sit under the energy threshold: keep enough audio before the trigger that the first word survives.
          const maxPreRoll = Math.ceil((audioCtx?.sampleRate || 48000) * 1.2);
          while (pcmPreRoll.length > 1 && (pcmPreRollSamples - pcmPreRoll[0].length) >= maxPreRoll) {
            pcmPreRollSamples -= pcmPreRoll.shift().length;
          }
        }
      };

      endpointSm = createEndpointStateMachine({
        probabilityThreshold: PROBABILITY_THRESHOLD,
        pauseSilenceMs: PAUSE_SILENCE_MS,
        hardFallbackSilenceMs: HARD_FALLBACK_SILENCE_MS,
        noJudgeSilenceMs: NO_JUDGE_SILENCE_MS,
        maxUtteranceMs: MAX_UTTERANCE_MS,
        minSpeechMs: 0,
        onTriggerJudge: ({ requestId, durationMs }) => {
          if (run !== epoch || mode !== 'conversation') return;
          void triggerJudgeUpload(run, requestId, durationMs);
        },
        onHolding: ({ text, statusText }) => {
          if (run !== epoch || mode !== 'conversation') return;
          convState = 'holding';
          if (text) {
            pendingTurn = { status: 'holding', userText: text, statusText: statusText || 'Waiting for you to finish' };
          }
          render();
        },
        onTurnComplete: ({ text, reason, durationMs }) => {
          if (run !== epoch || mode !== 'conversation') return;
          vad?.setState('thinking');
          void handleEndpointTurnComplete(run, text, durationMs, reason);
        },
        onSpeechStart: () => {
          if (run !== epoch || mode !== 'conversation') return;
          convState = 'hearing';
          render();
        },
        onSpeechResume: () => {
          if (run !== epoch || mode !== 'conversation') return;
          convState = 'hearing';
          vad?.setState('hearing');
          render();
        },
      });
      endpointSm.startListening();

      vad = createVad({
        initialState: 'listening',
        minEnergyThreshold: 0.02,
        speechMultiplier: 1.8,
        bargeInMultiplier: BARGE_IN_ECHO_MULTIPLIER,
        minBargeInEnergy: BARGE_IN_MIN_MIC_RMS,
        minBargeInSpeechMs: BARGE_IN_SUSTAINED_MS,
        minSpeechMs: 300,
        silenceDurationMs: 30000,
        maxUtteranceMs: 30000,
        getPlaybackRms: () => sharedPlayback?.getPlaybackRms?.() ?? 0,
        onSpeechStart: () => {
          if (run !== epoch || mode !== 'conversation') return;
          convState = 'hearing';
          if (!pcmUtterance.length) {
            pcmUtterance = [...pcmPreRoll];
            pcmPreRoll = [];
            pcmPreRollSamples = 0;
          }
          if (endpointSm?.startHearing) {
            endpointSm.startHearing(performance.now());
          } else {
            endpointSm?.processFrame(true, performance.now());
          }
          render();
        },
        onSpeechEnd: () => {
          if (run !== epoch || mode !== 'conversation') return;
        },
        onBargeIn: () => {
          if (run !== epoch || mode !== 'conversation') return;
          stopSpokenReply();
          convState = 'hearing';
          vad.setState('hearing');
          endpointSm?.reset();
          endpointSm?.startListening();
          if (endpointSm?.startHearing) {
            endpointSm.startHearing(performance.now());
          } else {
            endpointSm?.processFrame(true, performance.now());
          }
          pcmUtterance = [...pcmPreRoll];
          pcmPreRoll = [];
          pcmPreRollSamples = 0;
          render();
        },
        onBargeInDiagnostic: (info) => {
          lastDiagInfo = info;
          updateDiagnosticsDisplay();
        },
        onEnergy: (energy) => {
          const meter = container?.querySelector('#voice-level-meter');
          if (meter) meter.value = Math.min(1, energy * 4);
        },
      });

      const sampleSamples = new Uint8Array(analyser.fftSize);
      vadTimer = setInterval(() => {
        if (run !== epoch || mode !== 'conversation' || !analyser || !vad) return;
        analyser.getByteTimeDomainData(sampleSamples);
        let sum = 0;
        for (let i = 0; i < sampleSamples.length; i++) {
          const v = (sampleSamples[i] - 128) / 128;
          sum += v * v;
        }
        const rms = simulatedEnergy !== null ? simulatedEnergy : Math.sqrt(sum / sampleSamples.length);
        const now = performance.now();
        const playbackRms = sharedPlayback?.getPlaybackRms?.() ?? 0;
        vad.processFrame(rms, now, playbackRms);
        if (convState === 'hearing' || convState === 'holding') {
          const isSpeech = rms >= (vad.threshold || 0.02);
          endpointSm?.processFrame(isSpeech, now);
        }
      }, 35);

      render();
    } catch (e) {
      if (run !== epoch) return;
      const msg = e.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Allow it in your browser and try again.'
        : e.name === 'NotFoundError'
        ? 'No microphone was found. Connect one and try again.'
        : e.name === 'NotReadableError'
        ? 'The microphone is busy. Close other recordings and try again.'
        : 'Could not access microphone: ' + (e.message || e.name);
      fail(msg);
    }
  }

  function updateDiagnosticsDisplay() {
    const diagLine = container?.querySelector('#voice-barge-in-diagnostics');
    if (!diagLine) return;
    if (showDiagnostics && mode === 'conversation' && convState === 'speaking') {
      diagLine.hidden = false;
      const micVal = (lastDiagInfo?.micRms ?? 0).toFixed(3);
      const echoVal = (lastDiagInfo?.expectedEcho ?? 0).toFixed(3);
      const threshVal = (lastDiagInfo?.threshold ?? BARGE_IN_MIN_MIC_RMS).toFixed(3);
      diagLine.textContent = `Mic: ${micVal} | Echo: ${echoVal} | Thresh: ${threshVal}`;
    } else {
      diagLine.hidden = true;
    }
  }

  async function triggerJudgeUpload(run, requestId, durationMs) {
    if (run !== epoch || mode !== 'conversation') return;

    let chunksSnapshot = pcmUtterance.slice();
    if (!chunksSnapshot.length && simulatedEnergy !== null) {
      chunksSnapshot = [new Float32Array(4800)];
    }
    if (!chunksSnapshot.length) {
      endpointSm?.onJudgeResult({ requestId, text: '', endOfTurn: undefined });
      return;
    }

    const inputSampleRate = audioCtx ? audioCtx.sampleRate : 48000;
    let trimmed = trimTrailingSilence(chunksSnapshot, inputSampleRate, 400, 300);
    if ((!trimmed || !trimmed.length) && simulatedEnergy !== null) {
      trimmed = new Float32Array(4800);
    }
    if (!trimmed || !trimmed.length) {
      endpointSm?.onJudgeResult({ requestId, text: '', endOfTurn: undefined });
      return;
    }

    const resampled = await resampleTo16k(trimmed, inputSampleRate);
    if (run !== epoch || mode !== 'conversation') return;
    let blob = encodeWavBlob(resampled, 16000);
    if ((!blob || !blob.size) && simulatedEnergy !== null) {
      blob = new Blob([new ArrayBuffer(16044)], { type: 'audio/wav' });
    }
    if (!blob || !blob.size) {
      endpointSm?.onJudgeResult({ requestId, text: '', endOfTurn: undefined });
      return;
    }

    if (activeJudgeController) {
      try { activeJudgeController.abort(); } catch {}
      activeJudgeController = null;
    }
    const currentController = new AbortController();
    activeJudgeController = currentController;

    try {
      const res = await api(
        '/api/voice/transcribe',
        {
          method: 'POST',
          headers: { 'content-type': 'audio/wav', 'x-voice-judge': '1' },
          body: blob,
          signal: currentController.signal,
        },
        true,
      );
      if (run !== epoch || mode !== 'conversation') return;
      if (res.ok) {
        const d = await res.json().catch(() => ({}));
        const text = String(d.text || '').trim();
        endpointSm?.onJudgeResult({ requestId, text, endOfTurn: d.endOfTurn });
      } else {
        endpointSm?.onJudgeResult({ requestId, text: '', endOfTurn: undefined });
      }
    } catch (e) {
      if (run !== epoch || mode !== 'conversation') return;
      endpointSm?.onJudgeResult({ requestId, text: '', endOfTurn: undefined });
    } finally {
      if (activeJudgeController === currentController) {
        activeJudgeController = null;
      }
    }
  }

  async function handleEndpointTurnComplete(run, text, durationMs, reason) {
    if (run !== epoch || mode !== 'conversation') return;

    let finalText = (text || '').trim();

    // If text was not yet obtained (e.g. hard fallback without judge result)
    if (!finalText && (pcmUtterance.length || simulatedEnergy !== null)) {
      pendingTurn = { status: 'transcribing', userText: '…' };
      render();
      const chunksToSend = pcmUtterance.length ? pcmUtterance : [new Float32Array(4800)];
      pcmUtterance = [];
      pcmPreRoll = [];
      pcmPreRollSamples = 0;
      const inputSampleRate = audioCtx ? audioCtx.sampleRate : 48000;
      let trimmed = trimTrailingSilence(chunksToSend, inputSampleRate, null, 300);
      if ((!trimmed || !trimmed.length) && simulatedEnergy !== null) {
        trimmed = new Float32Array(4800);
      }
      if (trimmed && trimmed.length) {
        const resampled = await resampleTo16k(trimmed, inputSampleRate);
        if (run !== epoch || mode !== 'conversation') return;
        let blob = encodeWavBlob(resampled, 16000);
        if ((!blob || !blob.size) && simulatedEnergy !== null) {
          blob = new Blob([new ArrayBuffer(16044)], { type: 'audio/wav' });
        }
        if (blob && blob.size) {
          const res = await api(
            '/api/voice/transcribe',
            {
              method: 'POST',
              headers: { 'content-type': 'audio/wav' },
              body: blob,
            },
            true,
          );
          if (res.ok) {
            const d = await res.json().catch(() => ({}));
            finalText = String(d.text || '').trim();
          }
        }
      }
    } else {
      pcmUtterance = [];
      pcmPreRoll = [];
      pcmPreRollSamples = 0;
    }

    if (!finalText || isNoiseOrHallucination(finalText)) {
      pendingTurn = null;
      noiseNotice = "didn't catch that";
      convState = 'listening';
      vad?.setState('listening');
      endpointSm?.startListening();
      render();
      clearTimeout(noiseTimer);
      noiseTimer = setTimeout(() => {
        if (noiseNotice === "didn't catch that") {
          noiseNotice = null;
          render();
        }
      }, 4000);
      return;
    }

    // Spoken approval / cancel check when an approval card is pending
    if (pendingAction && pendingAction.status === 'pending' && !pendingAction.requiresButton) {
      const cardEl = container?.querySelector(`[data-action-id="${pendingAction.id}"]`);
      const cardVisible = !!cardEl && !cardEl.hidden;
      const decision = matchVoiceActionDecision(finalText, cardVisible);
      if (decision === 'approve') {
        pendingTurn = null;
        lastTranscript = finalText;
        render();
        await approveVoiceAction(pendingAction, true);
        return;
      } else if (decision === 'cancel') {
        pendingTurn = null;
        lastTranscript = finalText;
        render();
        await cancelVoiceAction(pendingAction, true);
        return;
      }
    }

    noiseNotice = null;
    lastTranscript = finalText;
    pendingTurn = {
      status: 'sending',
      userText: finalText,
      statusText: 'heard you, thinking…',
      durationMs,
    };
    convState = 'thinking';
    render();

    const thinkStart = performance.now();
    controller = new AbortController();
    try {
      const wsId = getWorkspaceId ? getWorkspaceId() : undefined;
      const payload = {
        sessionId: currentSessionId || undefined,
        text: finalText,
        save: !dontSave,
        workspaceId: wsId || undefined,
        ttsMs: lastTtsMs ?? undefined,
      };

      const res = await api(
        '/api/voice/turn',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
        true,
      );
      if (run !== epoch || mode !== 'conversation') return;
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        pendingTurn = {
          status: 'error',
          userText: finalText,
          errorText: d.error || 'Voice turn request failed.',
          retryFn: () => void handleEndpointTurnComplete(run, finalText, durationMs, reason),
        };
        convState = 'listening';
        vad?.setState('listening');
        endpointSm?.startListening();
        render();
        return;
      }

      const thinkMs = Math.round(performance.now() - thinkStart);
      if (d.sessionId) currentSessionId = d.sessionId;

      if (d.pendingAction) {
        pendingAction = d.pendingAction;
        startExpiryTimer();
      }

      const newTurn = {
        userText: finalText,
        agentReply: d.reply || '',
        toolCalls: d.toolCalls || [],
        action: d.pendingAction || null,
        actionAvailability: d.actionAvailability || null,
        timings: {
          listenMs: Math.round(durationMs),
          sttMs: d.timings?.sttMs ?? null,
          thinkMs: d.timings?.thinkMs ?? thinkMs,
          ttsMs: null,
        },
        createdAt: Date.now(),
      };
      turns.push(newTurn);
      pendingTurn = null;
      render();

      if (!dontSave) {
        void loadSessions();
      }

      await playSpokenReply(run, newTurn);
    } catch (e) {
      if (run !== epoch || mode !== 'conversation') return;
      pendingTurn = {
        status: 'error',
        userText: finalText,
        errorText: 'The voice assistant could not process your request. Try again.',
        retryFn: () => void handleEndpointTurnComplete(run, finalText, durationMs, reason),
      };
      convState = 'listening';
      vad?.setState('listening');
      endpointSm?.startListening();
      render();
    }
  }

  async function finishUtteranceAndProcess(run, durationMs, trailingSilenceMs) {
    if (run !== epoch || mode !== 'conversation') return;
    const chunksToSend = pcmUtterance.length ? pcmUtterance : pcmPreRoll;
    pcmUtterance = [];
    pcmPreRoll = [];
    pcmPreRollSamples = 0;

    pendingTurn = { status: 'transcribing', userText: '…' };
    noiseNotice = null;
    render();

    const inputSampleRate = audioCtx ? audioCtx.sampleRate : 48000;
    const trimmed = trimTrailingSilence(chunksToSend, inputSampleRate, trailingSilenceMs, 300);
    if (!trimmed || !trimmed.length) {
      pendingTurn = null;
      convState = 'listening';
      vad?.setState('listening');
      render();
      return;
    }

    const resampled = await resampleTo16k(trimmed, inputSampleRate);
    if (run !== epoch || mode !== 'conversation') {
      if (pendingTurn?.status === 'transcribing') pendingTurn = null;
      return;
    }
    const blob = encodeWavBlob(resampled, 16000);
    if (!blob.size) {
      pendingTurn = null;
      convState = 'listening';
      vad?.setState('listening');
      render();
      return;
    }
    void handleUtteranceBlob(run, blob, durationMs);
  }

  async function handleUtteranceBlob(run, blob, durationMs) {
    const sttStart = performance.now();
    controller = new AbortController();
    let text = '';
    let sttMs = 0;
    let sttServerMs = null;
    const uploadBytes = blob.size;

    try {
      const res = await api(
        '/api/voice/transcribe',
        {
          method: 'POST',
          headers: { 'content-type': 'audio/wav' },
          body: blob,
          signal: controller.signal,
        },
        true,
      );
      sttMs = Math.round(performance.now() - sttStart);
      if (run !== epoch || mode !== 'conversation') {
        if (pendingTurn?.status === 'transcribing') pendingTurn = null;
        return;
      }
      if (res.ok) {
        const d = await res.json().catch(() => ({}));
        text = String(d.text || '').trim();
        if (typeof d.ms === 'number') {
          sttServerMs = d.ms;
        }
      }
    } catch (e) {
      if (run !== epoch || mode !== 'conversation') {
        if (pendingTurn?.status === 'transcribing') pendingTurn = null;
        return;
      }
    }

    // Ignore hallucinated/empty STT results (e.g. empty, "you", "thank you.", etc.) instead of sending to brain.
    if (!text || isNoiseOrHallucination(text)) {
      pendingTurn = null;
      noiseNotice = "didn't catch that";
      convState = 'listening';
      vad?.setState('listening');
      render();
      clearTimeout(noiseTimer);
      noiseTimer = setTimeout(() => {
        if (noiseNotice === "didn't catch that") {
          noiseNotice = null;
          render();
        }
      }, 4000);
      return;
    }

    // Spoken approval / cancel check when an approval card is pending
    if (pendingAction && pendingAction.status === 'pending' && !pendingAction.requiresButton) {
      const cardEl = container?.querySelector(`[data-action-id="${pendingAction.id}"]`);
      const cardVisible = !!cardEl && !cardEl.hidden;
      const decision = matchVoiceActionDecision(text, cardVisible);
      if (decision === 'approve') {
        pendingTurn = null;
        lastTranscript = text;
        render();
        await approveVoiceAction(pendingAction, true);
        return;
      } else if (decision === 'cancel') {
        pendingTurn = null;
        lastTranscript = text;
        render();
        await cancelVoiceAction(pendingAction, true);
        return;
      }
    }

    // Valid utterance: append user bubble marked as sending before /api/voice/turn is sent!
    noiseNotice = null;
    lastTranscript = text;
    pendingTurn = {
      status: 'sending',
      userText: text,
      statusText: 'heard you, thinking…',
      durationMs,
      sttMs,
    };
    render();

    const thinkStart = performance.now();
    controller = new AbortController();
    try {
      const wsId = getWorkspaceId ? getWorkspaceId() : undefined;
      const payload = {
        sessionId: currentSessionId || undefined,
        text,
        save: !dontSave,
        workspaceId: wsId || undefined,
        sttMs,
        ttsMs: lastTtsMs ?? undefined,
      };

      const res = await api(
        '/api/voice/turn',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
        true,
      );
      if (run !== epoch || mode !== 'conversation') return;
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        pendingTurn = {
          status: 'error',
          userText: text,
          errorText: d.error || 'Voice turn request failed.',
          retryFn: () => void retryHandsFreeTurn(run, text, durationMs, sttMs, sttServerMs, uploadBytes),
        };
        convState = 'listening';
        vad?.setState('listening');
        render();
        return;
      }

      const thinkMs = Math.round(performance.now() - thinkStart);
      if (d.sessionId) currentSessionId = d.sessionId;

      if (d.pendingAction) {
        pendingAction = d.pendingAction;
        startExpiryTimer();
      }

      const newTurn = {
        userText: text,
        agentReply: d.reply || '',
        toolCalls: d.toolCalls || [],
        action: d.pendingAction || null,
        actionAvailability: d.actionAvailability || null,
        timings: {
          listenMs: Math.round(durationMs),
          sttMs: d.timings?.sttMs ?? sttMs,
          sttServerMs: sttServerMs ?? null,
          uploadBytes: uploadBytes ?? null,
          thinkMs: d.timings?.thinkMs ?? thinkMs,
          ttsMs: null,
        },
        createdAt: Date.now(),
      };
      turns.push(newTurn);
      pendingTurn = null;
      render();

      if (!dontSave) {
        void loadSessions();
      }

      await playSpokenReply(run, newTurn);
    } catch (e) {
      if (run !== epoch || mode !== 'conversation') return;
      pendingTurn = {
        status: 'error',
        userText: text,
        errorText: 'The voice assistant could not process your request. Try again.',
        retryFn: () => void retryHandsFreeTurn(run, text, durationMs, sttMs, sttServerMs, uploadBytes),
      };
      convState = 'listening';
      vad?.setState('listening');
      render();
    }
  }

  async function retryHandsFreeTurn(run, text, durationMs, sttMs, sttServerMs = null, uploadBytes = null) {
    if (run !== epoch) return;
    pendingTurn = {
      status: 'sending',
      userText: text,
      statusText: 'heard you, thinking…',
      durationMs,
      sttMs,
    };
    render();

    const thinkStart = performance.now();
    controller = new AbortController();
    try {
      const wsId = getWorkspaceId ? getWorkspaceId() : undefined;
      const payload = {
        sessionId: currentSessionId || undefined,
        text,
        save: !dontSave,
        workspaceId: wsId || undefined,
        sttMs,
        ttsMs: lastTtsMs ?? undefined,
      };

      const res = await api(
        '/api/voice/turn',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
        true,
      );
      if (run !== epoch) return;
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        pendingTurn = {
          status: 'error',
          userText: text,
          errorText: d.error || 'Voice turn request failed.',
          retryFn: () => void retryHandsFreeTurn(run, text, durationMs, sttMs, sttServerMs, uploadBytes),
        };
        render();
        return;
      }

      const thinkMs = Math.round(performance.now() - thinkStart);
      if (d.sessionId) currentSessionId = d.sessionId;

      if (d.pendingAction) {
        pendingAction = d.pendingAction;
        startExpiryTimer();
      }

      const newTurn = {
        userText: text,
        agentReply: d.reply || '',
        toolCalls: d.toolCalls || [],
        action: d.pendingAction || null,
        actionAvailability: d.actionAvailability || null,
        timings: {
          listenMs: Math.round(durationMs),
          sttMs: d.timings?.sttMs ?? sttMs,
          sttServerMs: sttServerMs ?? null,
          uploadBytes: uploadBytes ?? null,
          thinkMs: d.timings?.thinkMs ?? thinkMs,
          ttsMs: null,
        },
        createdAt: Date.now(),
      };
      turns.push(newTurn);
      pendingTurn = null;
      render();

      if (!dontSave) {
        void loadSessions();
      }

      await playSpokenReply(run, newTurn);
    } catch (e) {
      if (run !== epoch) return;
      pendingTurn = {
        status: 'error',
        userText: text,
        errorText: 'The voice assistant could not process your request. Try again.',
        retryFn: () => void retryHandsFreeTurn(run, text, durationMs, sttMs, sttServerMs, uploadBytes),
      };
      render();
    }
  }

  async function playSpokenReply(run, turn) {
    convState = 'speaking';
    vad?.setState('speaking');
    pcmPreRoll = [];
    pcmPreRollSamples = 0;
    pcmUtterance = [];
    render();

    const spokenReply = stripVoiceProvenance(turn.agentReply);
    if (!spokenReply) {
      if (run === epoch && mode === 'conversation') {
        onConversationTurnFinished(run);
      }
      return;
    }

    activePlayer = playPipelinedSpeech({
      api,
      text: spokenReply,
      run,
      isCurrentRun: () => run === epoch && mode === 'conversation',
      onFirstAudio: (firstMs) => {
        if (run === epoch && mode === 'conversation') {
          turn.timings.ttsFirstMs = firstMs;
          render();
        }
      },
      onDone: (totalMs) => {
        if (run === epoch && mode === 'conversation') {
          activePlayer = null;
          lastTtsMs = totalMs;
          turn.timings.ttsMs = totalMs;
          onConversationTurnFinished(run);
        }
      },
    });
  }

  function onConversationTurnFinished(run) {
    if (run !== epoch || mode !== 'conversation') return;
    activeAudio = null;
    activeUtterance = null;
    ttsController = null;
    convState = 'listening';
    vad?.setState('listening');
    endpointSm?.startListening();
    render();
  }

  // -------------------------------------------------------------
  // Push-to-Talk (PTT) secondary mode
  // -------------------------------------------------------------

  async function startListening() {
    if (mode === 'conversation') return;
    if (['listening', 'transcribing', 'thinking'].includes(state)) return;
    if (!window.isSecureContext) {
      fail('Voice requires HTTPS (or localhost). Open the secure hub address.');
      return;
    }
    if (!navigator.mediaDevices?.getUserMedia) {
      fail('This browser does not support microphone recording.');
      return;
    }
    stopAll();
    try{primeSound();}catch{fail('Sound is unavailable. (code: audio_context/unavailable)');return;}

    const run = ++epoch;
    mode = 'ptt';
    state = 'listening';
    errorMessage = '';
    render();

    try {
      const acquired = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (run !== epoch) {
        acquired.getTracks().forEach((t) => t.stop());
        return;
      }
      stream = acquired;

      const type = window.MediaRecorder && ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/webm'].find((m) => MediaRecorder.isTypeSupported(m));
      recorder = type ? new MediaRecorder(stream, { mimeType: type }) : wavRecorder(stream,liveAudioContext);
      pttChunks = [];
      pttSize = 0;

      recorder.ondataavailable = (event) => {
        if (run !== epoch || !event.data.size) return;
        pttSize += event.data.size;
        if (pttSize > VOICE_LIMITS.maxBytes) {
          fail('Recording reached the 12 MiB limit. Try a shorter message.');
          return;
        }
        pttChunks.push(event.data);
      };

      recorder.onerror = () => {
        if (run === epoch) fail('The microphone recording failed. Try again.');
      };

      recorder.onstop = () => void processPttAudio(run);

      try {
        const Audio = window.AudioContext || window.webkitAudioContext;
        audioCtx = liveAudioContext;
        void audioCtx.resume().catch(()=>{});
        analyser = audioCtx.createAnalyser();
        audioCtx.createMediaStreamSource(stream).connect(analyser);
        capturePttLevel();
      } catch {}

      recorder.start(250);
      recordStart = performance.now();
      pttTimer = setInterval(() => {
        if (performance.now() - recordStart >= VOICE_LIMITS.maxSeconds * 1000 - 500) {
          stopListening();
        } else {
          updateTimerDisplay();
        }
      }, 200);

      render();
    } catch (e) {
      if (run !== epoch) return;
      const msg = e.name === 'NotAllowedError'
        ? 'Microphone permission was denied. Allow it in your browser and try again.'
        : e.name === 'NotFoundError'
        ? 'No microphone was found. Connect one and try again.'
        : e.name === 'NotReadableError'
        ? 'The microphone is busy. Close other recordings and try again.'
        : 'Could not access microphone: ' + (e.message || e.name);
      fail(msg);
    }
  }

  function stopListening() {
    if (state !== 'listening' || !recorder) return;
    recordDurationMs = performance.now() - recordStart;
    state = 'transcribing';
    pendingTurn = { status: 'transcribing', userText: '…' };
    noiseNotice = null;
    clearInterval(pttTimer);
    pttTimer = null;
    recorder.stop();
    if (stream) {
      stream.getTracks().forEach((t) => t.stop());
      stream = null;
    }
    if (audioCtx) {
      if(audioCtx!==liveAudioContext)void audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    analyser = null;
    render();
  }

  async function processPttAudio(run) {
    if (run !== epoch) return;
    const blob = new Blob(pttChunks, { type: recorder?.mimeType || pttChunks[0]?.type || 'audio/webm' });
    pttChunks = [];
    recorder = null;

    if (!blob.size) {
      pendingTurn = null;
      fail('No audio was recorded. Try again.');
      return;
    }

    const uploadBytes = blob.size;
    const sttStart = performance.now();
    controller = new AbortController();
    try {
      const response = await api(
        '/api/voice/transcribe',
        {
          method: 'POST',
          headers: { 'content-type': blob.type || 'audio/webm' },
          body: blob,
          signal: controller.signal,
        },
        true,
      );
      const sttMs = Math.round(performance.now() - sttStart);
      const data = await response.json().catch(() => ({}));
      const sttServerMs = typeof data.ms === 'number' ? data.ms : null;
      if (run !== epoch) return;
      if (!response.ok) {
        pendingTurn = null;
        fail(data.error || 'The local speech service could not transcribe this recording.');
        return;
      }
      const text = String(data.text || '').trim();
      if (!text || isNoiseOrHallucination(text)) {
        pendingTurn = null;
        noiseNotice = "didn't catch that";
        state = 'idle';
        mode = 'idle';
        render();
        clearTimeout(noiseTimer);
        noiseTimer = setTimeout(() => {
          if (noiseNotice === "didn't catch that") {
            noiseNotice = null;
            render();
          }
        }, 4000);
        return;
      }

      // Spoken approval / cancel check when an approval card is pending
      if (pendingAction && pendingAction.status === 'pending' && !pendingAction.requiresButton) {
        const cardEl = container?.querySelector(`[data-action-id="${pendingAction.id}"]`);
        const cardVisible = !!cardEl && !cardEl.hidden;
        const decision = matchVoiceActionDecision(text, cardVisible);
        if (decision === 'approve') {
          pendingTurn = null;
          lastTranscript = text;
          state = 'idle';
          mode = 'idle';
          render();
          await approveVoiceAction(pendingAction, false);
          return;
        } else if (decision === 'cancel') {
          pendingTurn = null;
          lastTranscript = text;
          state = 'idle';
          mode = 'idle';
          render();
          await cancelVoiceAction(pendingAction, false);
          return;
        }
      }

      noiseNotice = null;
      lastTranscript = text;
      void runPttTurn(run, text, recordDurationMs, sttMs, sttServerMs, uploadBytes);
    } catch (e) {
      if (run === epoch && e.name !== 'AbortError') {
        pendingTurn = null;
        fail('The speech service could not be reached. Try again.');
      }
    }
  }

  async function runPttTurn(run, text, listenMs, sttMs, sttServerMs = null, uploadBytes = null) {
    state = 'thinking';
    pendingTurn = {
      status: 'sending',
      userText: text,
      statusText: 'heard you, thinking…',
      listenMs,
      sttMs,
    };
    render();
    const thinkStart = performance.now();
    controller = new AbortController();

    try {
      const wsId = getWorkspaceId ? getWorkspaceId() : undefined;
      const payload = {
        sessionId: currentSessionId || undefined,
        text,
        save: !dontSave,
        workspaceId: wsId || undefined,
        sttMs,
        ttsMs: lastTtsMs ?? undefined,
      };
      const response = await api(
        '/api/voice/turn',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        },
        true,
      );
      const data = await response.json().catch(() => ({}));
      if (run !== epoch) return;
      if (!response.ok) {
        pendingTurn = {
          status: 'error',
          userText: text,
          errorText: data.error || 'Voice turn request failed.',
          retryFn: () => void runPttTurn(run, text, listenMs, sttMs, sttServerMs, uploadBytes),
        };
        state = 'idle';
        render();
        return;
      }

      const clientThinkMs = Math.round(performance.now() - thinkStart);
      if (data.sessionId) currentSessionId = data.sessionId;

      if (data.pendingAction) {
        pendingAction = data.pendingAction;
        startExpiryTimer();
      }

      const newTurn = {
        userText: text,
        agentReply: data.reply || '',
        toolCalls: data.toolCalls || [],
        action: data.pendingAction || null,
        actionAvailability: data.actionAvailability || null,
        timings: {
          listenMs: data.timings?.listenMs ?? Math.round(listenMs),
          sttMs: data.timings?.sttMs ?? sttMs,
          sttServerMs: sttServerMs ?? null,
          uploadBytes: uploadBytes ?? null,
          thinkMs: data.timings?.thinkMs ?? clientThinkMs,
          ttsMs: data.timings?.ttsMs ?? null,
        },
        createdAt: Date.now(),
      };
      turns.push(newTurn);
      pendingTurn = null;
      render();

      if (!dontSave) {
        void loadSessions();
      }

      void playPttTTSOrIdle(run, newTurn);
    } catch (e) {
      if (run === epoch && e.name !== 'AbortError') {
        pendingTurn = {
          status: 'error',
          userText: text,
          errorText: 'The voice assistant could not process your request. Try again.',
          retryFn: () => void runPttTurn(run, text, listenMs, sttMs, sttServerMs, uploadBytes),
        };
        state = 'idle';
        render();
      }
    }
  }

  async function playPttTTSOrIdle(run, turn) {
    const spokenReply = stripVoiceProvenance(turn.agentReply);
    if (!spokenReply) {
      if (run === epoch) {
        mode = 'idle';
        state = 'idle';
        render();
      }
      return;
    }

    state = 'speaking';
    render();

    activePlayer = playPipelinedSpeech({
      api,
      text: spokenReply,
      run,
      isCurrentRun: () => run === epoch,
      onFirstAudio: (firstMs) => {
        if (run === epoch) {
          turn.timings.ttsFirstMs = firstMs;
          render();
        }
      },
      onDone: (totalMs) => {
        if (run === epoch) {
          activePlayer = null;
          lastTtsMs = totalMs;
          turn.timings.ttsMs = totalMs;
          mode = 'idle';
          state = 'idle';
          render();
        }
      },
    });
  }

  // -------------------------------------------------------------
  // Session history & management
  // -------------------------------------------------------------

  async function loadSessions() {
    try {
      const res = await api('/api/voice/sessions');
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        sessions = data.sessions || (Array.isArray(data) ? data : []);
        renderSessions();
      }
    } catch {}
  }

  async function openSession(id) {
    stopAll();
    pendingTurn = null;
    noiseNotice = null;
    try {
      const res = await api('/api/voice/sessions/' + encodeURIComponent(id));
      if (res.ok) {
        const data = await res.json().catch(() => ({}));
        const s = data.session || data;
        currentSessionId = s.id;
        pendingAction = data.pendingAction || s.pendingAction || null;
        if (pendingAction && pendingAction.status === 'pending') {
          startExpiryTimer();
        }
        turns = (s.turns || []).map((t) => ({
          userText: t.userText || t.humanText || t.text || '',
          agentReply: t.agentReply || t.reply || '',
          toolCalls: t.toolCalls || [],
          action: t.action || t.pendingAction || null,
          timings: t.timings || {},
          createdAt: t.createdAt || Date.now(),
        }));
        if (pendingAction && turns.length && !turns.some((t) => t.action?.id === pendingAction.id)) {
          turns[turns.length - 1].action = pendingAction;
        }
        if (historyOpen) {
          historyOpen = false;
        }
        render();
        const body = document.getElementById('body');
        if (body) body.scrollTop = 0;
      } else {
        fail('Could not open session.');
      }
    } catch (e) {
      fail('Failed to load session details.');
    }
  }

  async function deleteSession(id) {
    try {
      const res = await api('/api/voice/sessions/' + encodeURIComponent(id), { method: 'DELETE' });
      if (res.ok) {
        if (currentSessionId === id) {
          currentSessionId = null;
          turns = [];
          pendingTurn = null;
          noiseNotice = null;
          lastTranscript = '';
          pendingAction = null;
          clearExpiryTimer();
        }
        await loadSessions();
        render();
      }
    } catch (e) {
      fail('Failed to delete session.');
    }
  }

  async function deleteAllSessions() {
    if (!window.confirm('Delete all voice transcripts?')) return;
    try {
      const res = await api('/api/voice/sessions', { method: 'DELETE' });
      if (res.ok) {
        currentSessionId = null;
        turns = [];
        sessions = [];
        pendingTurn = null;
        noiseNotice = null;
        lastTranscript = '';
        pendingAction = null;
        clearExpiryTimer();
        render();
      }
    } catch (e) {
      fail('Failed to delete all sessions.');
    }
  }

  function newSession() {
    stopAll();
    currentSessionId = null;
    turns = [];
    pendingTurn = null;
    noiseNotice = null;
    lastTranscript = '';
    pendingAction = null;
    clearExpiryTimer();
    render();
  }

  async function speakConfirmation(phrase) {
    if (mode !== 'conversation') return;
    convState = 'speaking';
    vad?.setState('speaking');
    render();
    try {
      const speakRes = await api(
        '/api/voice/speak',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ text: phrase }),
        },
        true,
      );
      if (speakRes && speakRes.ok) {
        const blob = await speakRes.blob();
        if (blob && blob.size > 0) {
          const audio = sharedPlayback.source(blob);
          activeAudio = audio;
          await new Promise((res) => {
            audio.onended = res;
            audio.onerror = ()=>blockedSound(audio);
            audio.play().catch(error=>blockedSound(audio,error));
          });
          activeAudio = null;
        }
      } else if (typeof window !== 'undefined' && 'speechSynthesis' in window && window.SpeechSynthesisUtterance) {
        await new Promise((res) => {
          const utt = new SpeechSynthesisUtterance(phrase);
          utt.onend = res;
          utt.onerror = res;
          window.speechSynthesis.speak(utt);
        });
      }
    } catch {}
    if (mode === 'conversation') {
      convState = 'listening';
      vad?.setState('listening');
      endpointSm?.startListening();
      render();
    }
  }

  function settleVoiceAction(action,status,serverMsg){
    const result={payloadHash:action.payloadHash,status,serverMsg};
    if(status==='sent'||status==='cancelled'){
      actionDecisions.set(action.id,result);
      if(actionDecisions.size>32)actionDecisions.delete(actionDecisions.keys().next().value);
    }
    // Polling may replace the object while the human request is in flight.
    for(const record of [action,pendingAction,actionCardNodes.get(action.id)?.action,...turns.map(t=>t.action)]){
      if(record?.id===action.id&&record.payloadHash===action.payloadHash)Object.assign(record,result);
    }
  }

  async function approveVoiceAction(action, isSpoken = false) {
    if (!action || action.status !== 'pending') return;
    const body = voiceApprovalBody(action, isSpoken);
    if (!body) return;
    try {
      const res = await api(
        `/api/voice/actions/${encodeURIComponent(action.id)}/approve`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        },
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        settleVoiceAction(action,'sent',voiceActionResult(action,data));
        clearExpiryTimer();
        render();
        if (isSpoken && mode === 'conversation') {
          void speakConfirmation(action.serverMsg);
        }
      } else {
        settleVoiceAction(action,'failed',data.error||'Approval failed.');
        clearExpiryTimer();
        render();
      }
    } catch (e) {
      settleVoiceAction(action,'failed','Approval network error.');
      clearExpiryTimer();
      render();
    }
  }

  async function cancelVoiceAction(action, isSpoken = false) {
    if (!action || action.status !== 'pending') return;
    try {
      const res = await api(
        `/api/voice/actions/${encodeURIComponent(action.id)}/cancel`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({
            sessionId: action.sessionId,
            payloadHash: action.payloadHash,
          }),
        },
        true,
      );
      const data = await res.json().catch(() => ({}));
      if (res.ok) {
        settleVoiceAction(action,'cancelled','Action cancelled.');
        clearExpiryTimer();
        render();
        if (isSpoken && mode === 'conversation') {
          void speakConfirmation('Cancelled.');
        }
      } else {
        settleVoiceAction(action,'failed',data.error||'Cancellation failed.');
        clearExpiryTimer();
        render();
      }
    } catch (e) {
      settleVoiceAction(action,'failed','Cancellation network error.');
      clearExpiryTimer();
      render();
    }
  }

  function renderActionCard(action) {
    const act = (pendingAction && pendingAction.id === action.id) ? pendingAction : action;
    const card = document.createElement('div');
    card.className = 'voice-action-card';
    card.setAttribute('data-action-id', act.id);

    const header = document.createElement('div');
    header.className = 'voice-action-header';

    const targetEl = document.createElement('div');
    targetEl.className = 'voice-action-target';
    // AGEN-69: message/task cards name the TARGET workspace in the target line when it is not the one this tab sends.
    const crossWorkspace = !!act.workspaceId && act.workspaceId !== (getWorkspaceId?.() || 'default');
    const namesTarget = crossWorkspace && (act.kind === 'message' || act.kind === 'task');
    targetEl.textContent = voiceActionTitle(act) + (namesTarget ? ` · ${act.workspaceName || act.workspaceId}` : '');
    header.append(targetEl);

    if (act.status === 'pending') {
      const remaining = Math.max(0, Math.ceil((act.expiresAt - Date.now()) / 1000));
      if (remaining <= 0) {
        act.status = 'expired';
      }
    }

    if (act.status === 'pending') {
      const countdown = document.createElement('span');
      countdown.className = 'voice-action-countdown';
      countdown.id = `voice-action-countdown-${act.id}`;
      const remaining = Math.max(0, Math.ceil((act.expiresAt - Date.now()) / 1000));
      const mins = Math.floor(remaining / 60);
      const secs = remaining % 60;
      countdown.textContent = `Expires in ${mins}:${secs.toString().padStart(2, '0')}`;
      header.append(countdown);
    } else {
      const badge = document.createElement('span');
      badge.className = 'voice-action-status-badge';
      badge.setAttribute('data-status', act.status);
      badge.textContent = act.status === 'sent' && act.kind === 'action'
        ? (act.action === 'stop_agent' ? 'REQUESTED' : act.action === 'launch_agent' ? 'QUEUED' : 'DONE')
        : act.status.toUpperCase();
      header.append(badge);
    }

    card.append(header);
    if ((act.workspaceName || act.workspaceId) && !namesTarget) {
      const workspace = document.createElement('div');
      const same = act.workspaceId === (getWorkspaceId?.() || 'default');
      workspace.className = 'voice-action-workspace' + (same ? ' same-workspace' : '');
      workspace.textContent = `Workspace: ${act.workspaceName || act.workspaceId}`;
      card.append(workspace);
    }
    if (act.requiresButton) {
      const warning = document.createElement('div');
      warning.className = 'voice-action-warning';
      warning.textContent = (act.warning || 'Review this action carefully.') + '\nApprove with the button; spoken approval is disabled.';
      card.append(warning);
    }

    // Payload body
    if (act.kind === 'action') {
      const summary = document.createElement('div');
      summary.className = 'voice-action-text';
      summary.textContent = String(act.summary || '').replace(/\[Sent by you via voice\]/g, '');
      card.append(summary);
    } else if (act.kind === 'message') {
      const textEl = document.createElement('div');
      textEl.className = 'voice-action-text';
      textEl.textContent = stripVoiceProvenance(act.text) || '';
      card.append(textEl);
    } else {
      const taskEl = document.createElement('div');
      taskEl.className = 'voice-action-task-details';
      if (act.title) {
        const titleEl = document.createElement('div');
        titleEl.className = 'voice-action-task-title';
        titleEl.textContent = stripVoiceProvenance(act.title);
        taskEl.append(titleEl);
      }
      if (act.description) {
        const descEl = document.createElement('div');
        descEl.className = 'voice-action-task-field';
        descEl.textContent = `Description: ${stripVoiceProvenance(act.description)}`;
        taskEl.append(descEl);
      }
      if (act.acceptance) {
        const accEl = document.createElement('div');
        accEl.className = 'voice-action-task-field';
        accEl.textContent = `Acceptance: ${stripVoiceProvenance(act.acceptance)}`;
        taskEl.append(accEl);
      }
      if (act.assignee) {
        const assEl = document.createElement('div');
        assEl.className = 'voice-action-task-field';
        assEl.textContent = `Assignee: ${stripVoiceProvenance(act.assignee)}`;
        taskEl.append(assEl);
      }
      card.append(taskEl);
    }

    // Action buttons or server message
    if (act.status === 'pending') {
      const btnsRow = document.createElement('div');
      btnsRow.className = 'voice-action-btns';

      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'voice-action-approve-btn';
      approveBtn.textContent = 'Approve';
      approveBtn.setAttribute('aria-label', 'Approve action');
      approveBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void approveVoiceAction(actionCardNodes.get(act.id)?.action || act, false);
      });

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'voice-action-cancel-btn';
      cancelBtn.textContent = 'Cancel';
      cancelBtn.setAttribute('aria-label', 'Cancel action');
      cancelBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void cancelVoiceAction(actionCardNodes.get(act.id)?.action || act, false);
      });

      btnsRow.append(approveBtn, cancelBtn);
      card.append(btnsRow);
    } else if (act.serverMsg) {
      const msgEl = document.createElement('div');
      msgEl.className = 'voice-action-server-msg';
      msgEl.textContent = act.serverMsg;
      card.append(msgEl);
    }

    const cached=actionCardNodes.get(act.id);
    if(cached){cached.action=act;patchCardNode(cached.node,card);return cached.node;}
    actionCardNodes.set(act.id,{node:card,action:act});
    return card;
  }

  function renderToolCard(tool) {
    const card = document.createElement('div');
    card.className = 'voice-tool-card';

    const header = document.createElement('div');
    header.className = 'voice-tool-header';

    const badge = document.createElement('span');
    badge.className = 'voice-tool-badge';
    badge.textContent = 'TOOL';

    const name = document.createElement('strong');
    name.className = 'voice-tool-name';
    name.textContent = tool.name || 'tool';

    const args = document.createElement('span');
    args.className = 'voice-tool-args sm muted';
    const argsStr = typeof tool.args === 'object' ? JSON.stringify(tool.args) : String(tool.args || '');
    args.textContent = argsStr.length > 80 ? argsStr.slice(0, 80) + '…' : argsStr;

    header.append(badge, name, args);

    const result = document.createElement('div');
    result.className = 'voice-tool-result sm';
    const resStr = typeof tool.result === 'object' ? JSON.stringify(tool.result, null, 2) : String(tool.result ?? '(completed)');
    result.textContent = resStr;

    card.append(header, result);
    return card;
  }

  function renderTurns() {
    const list = container?.querySelector('#voice-turns');
    const empty = container?.querySelector('#voice-empty');
    if (!list || !empty) return;

    if (!turns.length && !pendingTurn && !noiseNotice) {
      empty.hidden = false;
      list.replaceChildren();turnNodes.clear();actionCardNodes.clear();turnFingerprint="";
      return;
    }

    empty.hidden = true;
    const items = [];

    const chat=container.querySelector('#voice-chat');
    const atBottom=!chat || chat.scrollHeight-chat.scrollTop-chat.clientHeight<48;
    const fingerprint=JSON.stringify([turns,pendingTurn,noiseNotice]);
    const changed=fingerprint!==turnFingerprint;turnFingerprint=fingerprint;
    const activeTurns=new Set(),activeCards=new Set();
    for (const turn of turns) {
      const key=turn.liveInputId ? `${currentSessionId}:${turn.liveInputId}` : turn;
      activeTurns.add(key);
      let view=turnNodes.get(key);
      if(!view){
        const group=element('div','voice-turn-group');
        const user=element('div','msg first me voice-user-msg');
        const userBubble=element('div','bubble voice-user-bubble');user.append(element('div','who','You'),userBubble);
        const tools=element('div','voice-turn-tools');tools.style.display='contents';
        const agent=element('div','msg voice-agent-msg');
        const agentBubble=element('div','bubble voice-agent-bubble');
        const timings=element('div','voice-timings sm muted');
        const notice=element('div','voice-action-availability-notice');
        agent.append(element('div','who','Assistant'),agentBubble);
        const actions=element('div','voice-turn-action');actions.style.display='contents';
        group.append(user,tools,agent,actions);
        view={group,userBubble,tools,agentBubble,timings,notice,actions,toolsSignature:''};turnNodes.set(key,view);
      }
      const rawReply=typeof turn.agentReply==='string'?turn.agentReply:'';
      const reply=rawReply.trim()?rawReply:'';
      const waiting=!!turn.replyPending&&mode==='conversation';
      text(view.userBubble,turn.userText);text(view.agentBubble,reply||(waiting?'Thinking…':''));
      const agent=view.agentBubble.parentElement;
      // Empty rows must be absent, not merely hidden: retain the cached node for a later draft.
      if(reply||waiting){if(!agent.parentElement)view.group.insertBefore(agent,view.actions);}else agent.remove();
      view.agentBubble.classList.toggle('voice-thinking-placeholder',!reply&&waiting);
      const toolsSignature=JSON.stringify(turn.toolCalls||[]);
      if(toolsSignature!==view.toolsSignature){view.tools.replaceChildren(...(turn.toolCalls||[]).map(renderToolCard));view.toolsSignature=toolsSignature;}
      const timingText=formatTimings(turn.timings);text(view.timings,timingText);
      if(timingText){if(!view.timings.parentElement)view.agentBubble.parentElement.insertBefore(view.timings,view.notice.parentElement?view.notice:null);}else view.timings.remove();
      const unavailable=turn.actionAvailability?.available===false;
      text(view.notice,unavailable?(turn.actionAvailability.message||"I can't send things while this session isn't being saved; turn off Don't save and ask again."):'');if(unavailable){if(!view.notice.parentElement)view.agentBubble.parentElement.append(view.notice);}else view.notice.remove();
      if(turn.action){
        activeCards.add(turn.action.id);
        const card=renderActionCard(turn.action);
        if(view.actions.firstChild!==card)view.actions.replaceChildren(card);
      }else if(view.actions.firstChild)view.actions.replaceChildren();
      items.push(view.group);
    }
    for(const key of turnNodes.keys())if(!activeTurns.has(key))turnNodes.delete(key);
    for(const key of actionCardNodes.keys())if(!activeCards.has(key))actionCardNodes.delete(key);

    // Pending turn (placeholder "…" while transcribing, or user text marked "sending", or failed with retry)
    if (pendingTurn) {
      const group = document.createElement('div');
      group.className = 'voice-turn-group voice-pending-group';

      const userMsg = document.createElement('div');
      const msgClass = ['msg', 'first', 'me', 'voice-user-msg'];
      if (pendingTurn.status === 'sending') msgClass.push('sending');
      if (pendingTurn.status === 'transcribing') msgClass.push('transcribing');
      if (pendingTurn.status === 'holding') msgClass.push('holding');
      if (pendingTurn.status === 'error') msgClass.push('error');
      userMsg.className = msgClass.join(' ');

      const userWho = document.createElement('div');
      userWho.className = 'who';
      userWho.textContent = 'You';

      const userBubble = document.createElement('div');
      const bubbleClass = ['bubble', 'voice-user-bubble'];
      if (pendingTurn.status === 'sending') bubbleClass.push('sending');
      if (pendingTurn.status === 'transcribing') bubbleClass.push('placeholder');
      if (pendingTurn.status === 'holding') bubbleClass.push('holding');
      if (pendingTurn.status === 'error') bubbleClass.push('error');
      userBubble.className = bubbleClass.join(' ');
      userBubble.textContent = pendingTurn.userText;

      userMsg.append(userWho, userBubble);

      if (pendingTurn.status === 'sending' || pendingTurn.status === 'holding') {
        const statusEl = document.createElement('div');
        statusEl.className = 'voice-turn-status sm muted';
        statusEl.textContent = pendingTurn.statusText || (pendingTurn.status === 'holding' ? 'Waiting for you to finish' : 'heard you, thinking…');
        userMsg.append(statusEl);
      } else if (pendingTurn.status === 'error') {
        const errRow = document.createElement('div');
        errRow.className = 'voice-turn-error sm';
        const errMsg = document.createElement('span');
        errMsg.className = 'voice-turn-error-text';
        errMsg.textContent = pendingTurn.errorText || 'Voice turn request failed.';
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'voice-retry-btn';
        retryBtn.textContent = 'Retry';
        retryBtn.setAttribute('aria-label', 'Retry turn');
        retryBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (pendingTurn?.retryFn) pendingTurn.retryFn();
        });
        errRow.append(errMsg, retryBtn);
        userMsg.append(errRow);
      }

      group.append(userMsg);
      items.push(group);
    }

    // Noise notice: "didn't catch that"
    if (noiseNotice) {
      const noticeRow = document.createElement('div');
      noticeRow.className = 'voice-noise-notice sm muted';
      noticeRow.textContent = noiseNotice;
      items.push(noticeRow);
    }

    // Preserve already-ordered groups. Never detach an existing card for a state render.
    let cursor=list.firstChild;
    for(const item of items){
      if(item===cursor)cursor=cursor.nextSibling;
      else list.insertBefore(item,cursor);
    }
    while(cursor){const next=cursor.nextSibling;cursor.remove();cursor=next;}
    if(chat&&changed&&atBottom)chat.scrollTop=chat.scrollHeight;
  }

  function renderSessions() {
    const list = container?.querySelector('#voice-sessions-list');
    const badge = container?.querySelector('#voice-history-badge');
    if (badge) {
      badge.textContent = String(sessions.length);
    }
    if (!list) return;

    if (!sessions.length) {
      list.replaceChildren(
        Object.assign(document.createElement('div'), {
          className: 'voice-sessions-empty sm muted',
          textContent: 'No saved transcripts.',
        }),
      );
      return;
    }

    const rows = sessions.map((s) => {
      const row = document.createElement('div');
      row.className = 'voice-session-row' + (s.id === currentSessionId ? ' active' : '');

      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'voice-session-open-btn';
      openBtn.setAttribute('aria-label', 'Open transcript: ' + (s.title || s.firstWords || s.id));

      const title = document.createElement('div');
      title.className = 'voice-session-title';
      title.textContent = s.title || s.firstWords || ('Session ' + s.id.slice(0, 8));

      const meta = document.createElement('div');
      meta.className = 'voice-session-meta sm muted';
      const dateStr = s.createdAt
        ? new Date(s.createdAt).toLocaleDateString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
        : '';
      const countStr = s.turnCount != null ? ` · ${s.turnCount} ${s.turnCount === 1 ? 'turn' : 'turns'}` : '';
      meta.textContent = dateStr + countStr;

      openBtn.append(title, meta);
      openBtn.addEventListener('click', () => void openSession(s.id));

      const delBtn = document.createElement('button');
      delBtn.type = 'button';
      delBtn.className = 'ghost voice-session-del-btn';
      delBtn.textContent = '×';
      delBtn.setAttribute('aria-label', 'Delete transcript ' + s.id);
      delBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void deleteSession(s.id);
      });

      row.append(openBtn, delBtn);
      return row;
    });

    list.replaceChildren(...rows);
  }

  function render() {
    if (!container) return;
    updateTitle();

    const activeState = mode === 'conversation' ? convState : state;
    container.dataset.mode = mode;
    container.dataset.state = activeState;

    const viewRoot = container.querySelector('.voice-view');
    if (viewRoot) {
      viewRoot.classList.toggle('show-history', historyOpen);
    }

    const histBtn = container.querySelector('#voice-toggle-history-btn');
    if (histBtn) {
      histBtn.setAttribute('aria-expanded', String(historyOpen));
    }

    const saveToggle = container.querySelector('#voice-dont-save');
    if (saveToggle) {
      saveToggle.checked = dontSave;
      saveToggle.disabled=preferences.transport==='live'&&mode!=='idle';
    }

    const transport=container.querySelector('#voice-transport');
    const setup=container.querySelector('#voice-audio-setup');
    if(transport){transport.value=preferences.transport;transport.disabled=mode!=='idle';}
    if(setup){setup.value=preferences.interruption;setup.disabled=mode!=='idle';setup.parentElement.hidden=preferences.transport!=='live';}
    const fallback=container.querySelector('#voice-classic-fallback');
    if(fallback)fallback.hidden=!liveError;
    const enableSound=container.querySelector('#voice-enable-sound');if(enableSound)enableSound.hidden=!liveSoundBlocked;
    const interrupt=container.querySelector('#voice-live-interrupt');
    if(interrupt){interrupt.hidden=preferences.transport!=='live'||mode!=='conversation';interrupt.disabled=!liveInterruptible;}
    const diagToggle = container.querySelector('#voice-diag-toggle');
    if (diagToggle) diagToggle.checked = showDiagnostics;
    const interruptBtn = container.querySelector('#voice-interrupt-btn');
    if (interruptBtn) {
      interruptBtn.hidden = preferences.transport === 'live' || mode !== 'conversation' || convState !== 'speaking';
    }
    const diagLine = container.querySelector('#voice-barge-in-diagnostics');
    if (diagLine) {
      if (showDiagnostics && mode === 'conversation' && convState === 'speaking') {
        diagLine.hidden = false;
        const micVal = (lastDiagInfo?.micRms ?? 0).toFixed(3);
        const echoVal = (lastDiagInfo?.expectedEcho ?? 0).toFixed(3);
        const threshVal = (lastDiagInfo?.threshold ?? BARGE_IN_MIN_MIC_RMS).toFixed(3);
        diagLine.textContent = `Mic: ${micVal} | Echo: ${echoVal} | Thresh: ${threshVal}`;
      } else {
        diagLine.hidden = true;
      }
    }
    // Hands-free conversation state row & controls
    const stateRow = container.querySelector('#voice-state-row');
    const stateLine = container.querySelector('#voice-state-line');
    const stateLabel = container.querySelector('#voice-state-label');
    const actionsRow = container.querySelector('#voice-actions-row');
    const convBtn = container.querySelector('#voice-conversation-btn');
    const micBtn = container.querySelector('#voice-mic-btn');
    const micLabel = container.querySelector('#voice-mic-label');
    const cancelBtn = container.querySelector('#voice-cancel-btn');
    const meterRow = container.querySelector('#voice-meter-row');
    const meterHint = container.querySelector('#voice-meter-hint');
    const statusBanner = container.querySelector('#voice-status-banner');
    const statusText = container.querySelector('#voice-status-text');

    if (mode === 'conversation') {
      if (stateRow) {
        stateRow.hidden = false;
        stateRow.dataset.convState = convState;
      }
      if (stateLine) {
        stateLine.dataset.state = convState;
      }
      if (stateLabel) {
        if(convState==='preparing')stateLabel.textContent='Preparing voice…';
        else if(convState==='microphone')stateLabel.textContent='Allow microphone access…';
        else if(convState==='warming') stateLabel.textContent='Warming up, one moment...';
        else if (convState === 'connecting') stateLabel.textContent = 'Connecting…';
        else if(convState === 'reconnecting') stateLabel.textContent = 'Reconnecting…';
        else if (convState === 'listening') stateLabel.textContent = 'Listening';
        else if (convState === 'hearing') stateLabel.textContent = 'Hearing you';
        else if (convState === 'holding') stateLabel.textContent = 'Waiting for you to finish';
        else if (convState === 'thinking') stateLabel.textContent = 'Thinking';
        else if (convState === 'speaking') stateLabel.textContent = 'Speaking';
      }
      if (actionsRow) actionsRow.hidden = true;
      if (meterRow) meterRow.hidden = preferences.transport==='live';
      if (meterHint) {
        if (convState === 'listening') meterHint.textContent = 'Listening…';
        else if (convState === 'hearing') meterHint.textContent = 'Hearing you…';
        else if (convState === 'holding') meterHint.textContent = 'Waiting for you to finish…';
        else if (convState === 'thinking') meterHint.textContent = 'Thinking…';
        else if (convState === 'speaking') meterHint.textContent = 'Speaking…';
      }
    } else {
      if (stateRow) stateRow.hidden = true;
      if (actionsRow) actionsRow.hidden = false;
      if (convBtn) convBtn.hidden = state !== 'idle' && state !== 'error';

      if(micBtn)micBtn.hidden=preferences.transport==='live';
      if (micBtn && micLabel) {
        micBtn.className = 'voice-mic-btn ' + state;
        micBtn.disabled = ['transcribing', 'thinking'].includes(state);

        if (state === 'idle') {
          micLabel.textContent = 'Tap to talk';
          micBtn.setAttribute('aria-label', 'Start listening');
        } else if (state === 'listening') {
          micLabel.textContent = 'Stop';
          micBtn.setAttribute('aria-label', 'Stop listening');
        } else if (state === 'transcribing') {
          micLabel.textContent = 'Transcribing…';
          micBtn.setAttribute('aria-label', 'Transcribing audio');
        } else if (state === 'thinking') {
          micLabel.textContent = 'Thinking…';
          micBtn.setAttribute('aria-label', 'Agent thinking');
        } else if (state === 'speaking') {
          micLabel.textContent = 'Interrupt';
          micBtn.setAttribute('aria-label', 'Stop playback');
        } else if (state === 'error') {
          micLabel.textContent = 'Retry';
          micBtn.setAttribute('aria-label', 'Start listening (retry)');
        }
      }

      if (cancelBtn) {
        cancelBtn.hidden = !['listening', 'speaking'].includes(state);
      }

      if (meterRow) {
        meterRow.hidden = state !== 'listening';
      }
      if (meterHint) {
        meterHint.textContent = 'Listening…';
      }
    }

    if (statusBanner && statusText) {
      if (mode === 'ptt') {
        statusBanner.hidden = !['transcribing', 'thinking', 'speaking', 'error'].includes(state);
        statusBanner.dataset.state = state;
        if (state === 'transcribing') {
          statusText.textContent = 'Transcribing audio locally…';
        } else if (state === 'thinking') {
          statusText.textContent = lastTranscript ? `“${lastTranscript}” · Thinking…` : 'Agent is thinking…';
        } else if (state === 'speaking') {
          statusText.textContent = 'Agent is speaking…';
        } else if (state === 'error') {
          statusText.textContent = errorMessage || 'An error occurred. Try again.';
        }
      } else if (mode === 'idle' && state === 'error') {
        statusBanner.hidden = false;
        statusBanner.dataset.state = 'error';
        statusText.textContent = errorMessage || 'An error occurred. Try again.';
      } else {
        statusBanner.hidden = true;
      }
    }

    const lastEl = container?.querySelector('#voice-last-transcript');
    if (lastEl) {
      if (lastTranscript) {
        lastEl.hidden = false;
        lastEl.textContent = `“${lastTranscript}”`;
        lastEl.title = lastTranscript;
      } else {
        lastEl.hidden = true;
        lastEl.textContent = '';
      }
    }

    const pttRow = container?.querySelector('#voice-last-transcript-row');
    const pttLastEl = container?.querySelector('#voice-ptt-last-transcript');
    if (pttRow && pttLastEl) {
      if (mode === 'ptt' && lastTranscript) {
        pttRow.hidden = false;
        pttLastEl.textContent = `“${lastTranscript}”`;
      } else {
        pttRow.hidden = true;
      }
    }

    const diagnostics=container.querySelector('#voice-sound-diagnostics');if(diagnostics)diagnostics.textContent=liveDiagnostics.map(({kind,stage,reason,state,family,mode,muted,volume})=>[kind,stage,reason,state,family,mode,muted===undefined?'':('muted='+muted),volume===undefined?'':('volume='+volume)].filter(Boolean).join(' / ')).join('\n');
    renderTurns();
    renderSessions();
  }

  function mount(parentEl) {
    if (container === parentEl && parentEl.firstElementChild) {
      render();
      void loadSessions();
      return;
    }
    container = parentEl;
    container.innerHTML = `
      <div class="voice-view">
        <div class="voice-toolbar">
          <div class="voice-toolbar-actions">
            <button type="button" class="voice-new-btn ghost" id="voice-new-btn">
              <span class="voice-new-btn-full">+ New session</span><span class="voice-new-btn-short">+ New</span>
            </button>
            <label class="voice-dont-save-label" for="voice-dont-save" title="Don't save this session" aria-label="Don't save this session">
              <input type="checkbox" id="voice-dont-save">
              <span class="voice-dont-save-text">Don't save</span>
            </label>
          </div>
          <div class="voice-toolbar-history">
            <button type="button" class="voice-toggle-history-btn ghost" id="voice-toggle-history-btn" aria-expanded="false">
              Transcripts <span class="voice-history-badge" id="voice-history-badge">0</span>
            </button>
          </div>
        </div>

        <div class="voice-live-options">
          <label>Voice mode <select id="voice-transport"><option value="live">Live (LiveKit)</option><option value="classic">Classic</option></select></label>
          <label>Audio setup <select id="voice-audio-setup"><option value="headphones">Headphones · voice interruption</option><option value="speakers">Speakers · tap Interrupt</option></select></label>
          <label class="voice-diag-label" for="voice-diag-toggle" title="Show barge-in diagnostics"><input type="checkbox" id="voice-diag-toggle"> Diagnostics</label>
          <span class="sm muted">Headphones recommended. With voice interruption, speakers may cut off the reply. Select Speakers to use the Interrupt button.${/iPad|iPhone|iPod/.test(navigator.userAgent)||(navigator.platform==='MacIntel'&&navigator.maxTouchPoints>1)?' If you hear nothing, check the silent switch.':''}</span>
        </div>
        <details class="voice-sound-details"><summary>Sound diagnostics</summary><pre id="voice-sound-diagnostics" class="sm muted"></pre></details>
        <div class="voice-content">
          <div class="voice-chat-col">
            <div class="voice-chat" id="voice-chat" role="log" aria-live="polite">
              <div class="empty voice-empty" id="voice-empty">
                <div class="empty-title">Voice Assistant</div>
                <div class="empty-desc">Start a conversation or tap to talk to the assistant.</div>
              </div>
              <div class="voice-turns" id="voice-turns"></div>
            </div>

            <div class="voice-status-banner" id="voice-status-banner" hidden>
              <span class="voice-status-text" id="voice-status-text"></span>
            </div>

            <button type="button" class="ghost" id="voice-classic-fallback" hidden>Use classic mode</button>
            <button type="button" id="voice-enable-sound" class="voice-end-btn" hidden>Tap to enable sound</button>
            <div class="voice-mic-panel" id="voice-mic-panel">
              <div class="voice-state-row" id="voice-state-row" hidden>
                <div class="voice-state-line" id="voice-state-line" role="status" aria-live="polite">
                  <span class="voice-state-indicator" aria-hidden="true"></span>
                  <span class="voice-state-label" id="voice-state-label">Listening</span>
                  <span class="voice-last-transcript" id="voice-last-transcript" hidden></span>
                </div>
                <button type="button" class="voice-end-btn" id="voice-live-interrupt" hidden>Interrupt</button>
                <button type="button" class="voice-end-btn" id="voice-interrupt-btn" hidden>Interrupt</button>
                <button type="button" class="voice-end-btn ghost" id="voice-end-btn" aria-label="End conversation">
                  End conversation
                </button>
              </div>
              <div class="voice-barge-in-diag-line" id="voice-barge-in-diagnostics" hidden></div>

              <div class="voice-last-transcript-row" id="voice-last-transcript-row" hidden>
                <span class="voice-last-transcript sm" id="voice-ptt-last-transcript"></span>
              </div>

              <div class="voice-meter-row" id="voice-meter-row" hidden>
                <span class="voice-timer sm mono" id="voice-timer">0:00</span>
                <meter class="voice-level-meter" id="voice-level-meter" min="0" max="1" value="0" aria-label="Microphone level"></meter>
                <span class="voice-meter-hint sm" id="voice-meter-hint">Listening…</span>
              </div>

              <div class="voice-actions-row" id="voice-actions-row">
                <button type="button" class="voice-conversation-btn primary" id="voice-conversation-btn" aria-label="Start hands-free conversation">
                  <span class="voice-conversation-label">Start conversation</span>
                </button>
                <button type="button" class="voice-mic-btn" id="voice-mic-btn" aria-label="Start listening">
                  <svg class="voice-mic-icon" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                    <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3z"></path>
                    <path d="M19 10v2a7 7 0 0 1-14 0v-2"></path>
                    <line x1="12" y1="19" x2="12" y2="23"></line>
                    <line x1="8" y1="23" x2="16" y2="23"></line>
                  </svg>
                  <span class="voice-mic-label" id="voice-mic-label">Tap to talk</span>
                </button>
                <button type="button" class="voice-cancel-btn ghost" id="voice-cancel-btn" hidden>
                  Cancel
                </button>
              </div>

              <div class="voice-credit" id="voice-credit">
                <a href="https://huggingface.co/Supertone/supertonic-3" target="_blank" rel="noopener noreferrer" class="voice-credit-link">Voice by Supertonic</a>
              </div>
            </div>
          </div>

          <div class="voice-transcripts-panel" id="voice-transcripts-panel" aria-label="Past transcripts">
            <div class="voice-transcripts-header">
              <strong class="voice-transcripts-title">Saved transcripts</strong>
              <button type="button" class="voice-del-all-btn ghost" id="voice-del-all-btn">
                Delete all
              </button>
            </div>
            <div class="voice-sessions-list" id="voice-sessions-list" role="list">
              <div class="voice-sessions-empty sm muted" id="voice-sessions-empty">No saved transcripts.</div>
            </div>
          </div>
        </div>
      </div>
    `;

    container.querySelector('#voice-transport')?.addEventListener('change',e=>{const value=e.target.value;stopAll();preferences.transport=value;liveError=false;savePreferences();render();});
    container.querySelector('#voice-audio-setup')?.addEventListener('change',e=>{preferences.interruption=e.target.value;savePreferences();});
    container.querySelector('#voice-classic-fallback')?.addEventListener('click',()=>{stopAll();preferences.transport='classic';liveError=false;savePreferences();render();});
    container.querySelector('#voice-enable-sound')?.addEventListener('click',enableSound);
    container.querySelector('#voice-live-interrupt')?.addEventListener('click',()=>void live?.interrupt());
    container.querySelector('#voice-interrupt-btn')?.addEventListener('click', () => {
      if (mode === 'conversation' && convState === 'speaking') {
        stopSpokenReply();
        onConversationTurnFinished(epoch);
      }
    });
    container.querySelector('#voice-diag-toggle')?.addEventListener('change', (e) => {
      showDiagnostics = e.target.checked;
      render();
    });
    // Event listeners
    container.querySelector('#voice-conversation-btn')?.addEventListener('click', () => {
      void startConversation();
    });

    container.querySelector('#voice-end-btn')?.addEventListener('click', stopAll);

    container.querySelector('#voice-mic-btn')?.addEventListener('click', () => {
      if (mode === 'conversation') {
        stopAll();
      } else if (state === 'idle' || state === 'error' || state === 'speaking') {
        void startListening();
      } else if (state === 'listening') {
        stopListening();
      }
    });

    container.querySelector('#voice-cancel-btn')?.addEventListener('click', stopAll);
    container.querySelector('#voice-new-btn')?.addEventListener('click', newSession);
    container.querySelector('#voice-del-all-btn')?.addEventListener('click', () => void deleteAllSessions());

    container.querySelector('#voice-dont-save')?.addEventListener('change', (e) => {
      dontSave = e.target.checked;
    });

    container.querySelector('#voice-toggle-history-btn')?.addEventListener('click', () => {
      historyOpen = !historyOpen;
      render();
      const body = document.getElementById('body');
      if (body) body.scrollTop = 0;
    });

    render();
    void loadSessions();
  }

  // Stop recording / playback on visibility change or pagehide
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopAll();
    }
  });
  window.addEventListener('pagehide', stopAll);

  return {
    mount,
    render,
    stopAll,
    startConversation,
    newSession,
    openSession,
    deleteSession,
    deleteAllSessions,
    setSimulatedEnergy: (level) => {
      simulatedEnergy = level;
    },
    simulateVadFrame: (energy, timestamp) => {
      if (vad) {
        vad.processFrame(energy, timestamp ?? performance.now());
      }
    },
    get vadReady() {
      return !!vad;
    },
    get mode() {
      return mode;
    },
    get liveDiagnostics() {return liveDiagnostics.map(event=>({...event}));},
    get activePlayer() {
      return activePlayer;
    },
    get convState() {
      return convState;
    },
    get state() {
      return state;
    },
    get turns() {
      return turns;
    },
    get pendingTurn() {
      return pendingTurn;
    },
    get lastTranscript() {
      return lastTranscript;
    },
    get noiseNotice() {
      return noiseNotice;
    },
    get pendingAction() {
      return pendingAction;
    },
    approveVoiceAction,
    cancelVoiceAction,
    get sessions() {
      return sessions;
    },
    get currentSessionId() {
      return currentSessionId;
    },
    get dontSave() {
      return dontSave;
    },
    set dontSave(val) {
      dontSave = !!val;
      render();
    },
  };
}
