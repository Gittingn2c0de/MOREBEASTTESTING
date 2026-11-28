/**
 * V1 Overseer Speech Input Controller.
 * Primary path: Web Speech API (SpeechRecognition / webkitSpeechRecognition) with live interim text.
 * Fallback path: MediaRecorder -> POST /api/transcribe (Gemini audio transcription) when Web Speech is unavailable.
 * Supports dependency injection for deterministic unit tests (interim/final/error/end events).
 */

export const SPEECH_STATES = Object.freeze({
  IDLE: 'idle',
  LISTENING: 'listening',
  PROCESSING: 'processing',
  ERROR: 'error',
});

export const SUPPORTED_SPEECH_LANGUAGES = Object.freeze([
  { code: 'en-US', label: 'English (US)' },
  { code: 'en-GB', label: 'English (UK)' },
  { code: 'es-ES', label: 'Español' },
  { code: 'fr-FR', label: 'Français' },
  { code: 'de-DE', label: 'Deutsch' },
  { code: 'ja-JP', label: '日本語' },
]);

function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  if (typeof btoa === 'function') {
    return btoa(binary);
  }
  return Buffer.from(bytes).toString('base64');
}

export function createSpeechController({
  SpeechRecognitionCtor = null,
  MediaRecorderCtor = null,
  navigatorObj = null,
  fetchImpl = null,
  transcribeEndpoint = '/api/transcribe',
  language = 'en-US',
  continuous = false,
  onStateChange = null,
  onInterim = null,
  onFinal = null,
  onError = null,
  onNotice = null,
} = {}) {
  const g = typeof globalThis !== 'undefined' ? globalThis : {};
  const RecCtor =
    SpeechRecognitionCtor ||
    g.SpeechRecognition ||
    g.webkitSpeechRecognition ||
    null;
  const RecMediaCtor =
    MediaRecorderCtor ||
    g.MediaRecorder ||
    null;
  const nav = navigatorObj || g.navigator || null;
  const fetchFn = fetchImpl || (typeof g.fetch === 'function' ? g.fetch.bind(g) : null);

  let state = SPEECH_STATES.IDLE;
  let activeLanguage = language || 'en-US';
  let continuousMode = Boolean(continuous);
  let lastError = null;
  let noticeShown = false;
  let disposed = false;

  // Web Speech instance state
  let recognition = null;
  let wantsListening = false;
  let holdActive = false;

  // MediaRecorder fallback state
  let mediaStream = null;
  let mediaRecorder = null;
  let audioChunks = [];

  function getPathKind() {
    if (typeof RecCtor === 'function') return 'web-speech';
    if (typeof RecMediaCtor === 'function' && nav?.mediaDevices?.getUserMedia) {
      return 'media-recorder-gemini';
    }
    return 'unavailable';
  }

  function setState(nextState, detail = null) {
    state = nextState;
    if (typeof onStateChange === 'function') {
      onStateChange(state, { detail, path: getPathKind(), error: lastError });
    }
  }

  function emitCloudNoticeOnce() {
    if (noticeShown) return;
    noticeShown = true;
    if (typeof onNotice === 'function') {
      onNotice('Browser speech recognition may send audio to a cloud service.');
    }
  }

  function mapSpeechError(code) {
    switch (code) {
      case 'not-allowed':
      case 'service-not-allowed':
        return 'Microphone permission denied — allow mic access or use typed input.';
      case 'audio-capture':
        return 'No microphone detected — typed input stays available.';
      case 'network':
        return 'Speech recognition network error — typed input remains active.';
      case 'no-speech':
        return 'No speech detected.';
      case 'aborted':
        return 'Speech capture stopped.';
      default:
        return `Speech error (${code || 'unknown'}) — typed input stays available.`;
    }
  }

  function cleanupMediaStream() {
    if (mediaStream && typeof mediaStream.getTracks === 'function') {
      for (const track of mediaStream.getTracks()) {
        try {
          track.stop();
        } catch {
          // ignore
        }
      }
    }
    mediaStream = null;
    mediaRecorder = null;
    audioChunks = [];
  }

  function startWebSpeech() {
    if (disposed || typeof RecCtor !== 'function') return false;
    emitCloudNoticeOnce();
    lastError = null;

    // Clean any previous recognition instance
    if (recognition) {
      try {
        recognition.abort();
      } catch {
        // ignore
      }
      recognition = null;
    }

    const rec = new RecCtor();
    recognition = rec;
    rec.lang = activeLanguage;
    rec.continuous = continuousMode;
    rec.interimResults = true;
    rec.maxAlternatives = 1;

    rec.onstart = () => {
      if (recognition !== rec || disposed) return;
      setState(SPEECH_STATES.LISTENING);
    };

    rec.onresult = (event) => {
      if (recognition !== rec || disposed) return;
      let interimBuf = '';
      const startIdx = Number.isFinite(event?.resultIndex) ? event.resultIndex : 0;
      const results = event?.results || [];

      for (let i = startIdx; i < results.length; i++) {
        const res = results[i];
        const alt = res?.[0];
        if (!alt) continue;
        const transcript = String(alt.transcript || '').trim();
        const confidence =
          typeof alt.confidence === 'number' && Number.isFinite(alt.confidence)
            ? alt.confidence
            : null;
        if (!transcript) continue;

        if (res.isFinal) {
          if (typeof onInterim === 'function') {
            onInterim('');
          }
          if (typeof onFinal === 'function') {
            onFinal({
              transcript,
              confidence,
              language: activeLanguage,
              path: 'web-speech',
            });
          }
        } else {
          interimBuf += (interimBuf ? ' ' : '') + transcript;
        }
      }

      if (interimBuf && typeof onInterim === 'function') {
        onInterim(interimBuf);
      }
    };

    rec.onerror = (event) => {
      if (recognition !== rec || disposed) return;
      const code = event?.error || 'unknown';
      const friendly = mapSpeechError(code);
      lastError = friendly;
      if (code === 'no-speech' || code === 'aborted') {
        wantsListening = false;
        setState(SPEECH_STATES.IDLE, code);
        return;
      }
      wantsListening = false;
      setState(SPEECH_STATES.ERROR, friendly);
      if (typeof onError === 'function') {
        onError(friendly, code);
      }
    };

    rec.onend = () => {
      if (recognition !== rec || disposed) return;
      if (typeof onInterim === 'function') {
        onInterim('');
      }
      if (continuousMode && wantsListening && !lastError) {
        try {
          rec.start();
          return;
        } catch {
          // fall through to idle
        }
      }
      wantsListening = false;
      if (state !== SPEECH_STATES.ERROR) {
        setState(SPEECH_STATES.IDLE);
      }
    };

    try {
      wantsListening = true;
      setState(SPEECH_STATES.LISTENING);
      rec.start();
      return true;
    } catch (err) {
      wantsListening = false;
      const msg = err?.message || 'Could not start speech recognition';
      lastError = msg;
      setState(SPEECH_STATES.ERROR, msg);
      if (typeof onError === 'function') onError(msg, 'start-failed');
      return false;
    }
  }

  async function startMediaRecorderFallback() {
    if (disposed) return false;
    if (typeof RecMediaCtor !== 'function' || !nav?.mediaDevices?.getUserMedia) {
      const msg = 'Speech recognition unavailable in this browser; typed input remains active.';
      lastError = msg;
      setState(SPEECH_STATES.ERROR, msg);
      if (typeof onError === 'function') onError(msg, 'unsupported');
      return false;
    }
    emitCloudNoticeOnce();
    lastError = null;
    try {
      wantsListening = true;
      mediaStream = await nav.mediaDevices.getUserMedia({ audio: true });
      if (!wantsListening || disposed) {
        cleanupMediaStream();
        setState(SPEECH_STATES.IDLE);
        return false;
      }
      const mimeOpts = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg', 'audio/mp4'];
      const chosenMime =
        typeof RecMediaCtor.isTypeSupported === 'function'
          ? mimeOpts.find((m) => RecMediaCtor.isTypeSupported(m)) || ''
          : '';
      mediaRecorder = chosenMime ? new RecMediaCtor(mediaStream, { mimeType: chosenMime }) : new RecMediaCtor(mediaStream);
      audioChunks = [];

      mediaRecorder.ondataavailable = (ev) => {
        if (ev?.data && ev.data.size > 0) {
          audioChunks.push(ev.data);
        }
      };

      mediaRecorder.onstop = async () => {
        const chunks = audioChunks.slice();
        const mimeType = (mediaRecorder?.mimeType || chosenMime || 'audio/webm').split(';')[0];
        cleanupMediaStream();

        if (!chunks.length || disposed) {
          setState(SPEECH_STATES.IDLE);
          return;
        }
        setState(SPEECH_STATES.PROCESSING);
        try {
          const blob = new Blob(chunks, { type: mimeType });
          const buf = await blob.arrayBuffer();
          if (buf.byteLength < 64) {
            setState(SPEECH_STATES.IDLE);
            return;
          }
          const audioBase64 = arrayBufferToBase64(buf);
          if (!fetchFn) {
            throw new Error('fetch unavailable for transcription');
          }
          const resp = await fetchFn(transcribeEndpoint, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              audioBase64,
              mimeType,
              language: activeLanguage,
            }),
          });
          const data = await resp.json().catch(() => ({}));
          if (!resp.ok) {
            throw new Error(data?.error || `HTTP ${resp.status}`);
          }
          const transcript = String(data?.transcript || '').trim();
          if (transcript && typeof onFinal === 'function') {
            onFinal({
              transcript,
              confidence: null,
              language: activeLanguage,
              path: 'gemini-transcribe',
            });
          }
          setState(SPEECH_STATES.IDLE);
        } catch (err) {
          const msg = err?.message || 'Audio transcription failed';
          lastError = msg;
          setState(SPEECH_STATES.ERROR, msg);
          if (typeof onError === 'function') onError(msg, 'transcribe-failed');
        }
      };

      mediaRecorder.start();
      setState(SPEECH_STATES.LISTENING);
      return true;
    } catch (err) {
      wantsListening = false;
      cleanupMediaStream();
      const denied = err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError';
      const msg = denied
        ? 'Microphone permission denied — allow mic access or use typed input.'
        : (err?.message || 'Microphone capture unavailable.');
      lastError = msg;
      setState(SPEECH_STATES.ERROR, msg);
      if (typeof onError === 'function') onError(msg, denied ? 'not-allowed' : 'audio-capture');
      return false;
    }
  }

  async function start() {
    if (disposed) return false;
    const pathKind = getPathKind();
    if (pathKind === 'web-speech') {
      return startWebSpeech();
    }
    if (pathKind === 'media-recorder-gemini') {
      return startMediaRecorderFallback();
    }
    const msg = 'Speech recognition unavailable in this browser; typed input remains active.';
    lastError = msg;
    setState(SPEECH_STATES.ERROR, msg);
    if (typeof onError === 'function') onError(msg, 'unsupported');
    return false;
  }

  function stop() {
    wantsListening = false;
    holdActive = false;
    if (recognition) {
      try {
        recognition.stop();
      } catch {
        // ignore
      }
    }
    if (mediaRecorder && mediaRecorder.state === 'recording') {
      try {
        mediaRecorder.stop();
      } catch {
        cleanupMediaStream();
        setState(SPEECH_STATES.IDLE);
      }
    }
    if (!recognition && !mediaRecorder && state === SPEECH_STATES.LISTENING) {
      setState(SPEECH_STATES.IDLE);
    }
  }

  function startPushToTalk() {
    if (holdActive) return false;
    holdActive = true;
    return start();
  }

  function stopPushToTalk() {
    if (!holdActive) return false;
    holdActive = false;
    stop();
    return true;
  }

  function toggleContinuousListening() {
    if (wantsListening || state === SPEECH_STATES.LISTENING) {
      stop();
      return false;
    }
    return start();
  }

  function setContinuous(flag) {
    continuousMode = Boolean(flag);
    if (recognition) {
      recognition.continuous = continuousMode;
    }
    return continuousMode;
  }

  function setLanguage(lang) {
    activeLanguage = String(lang || 'en-US').trim() || 'en-US';
    if (recognition) {
      recognition.lang = activeLanguage;
    }
    return activeLanguage;
  }

  function dispose() {
    disposed = true;
    wantsListening = false;
    holdActive = false;
    if (recognition) {
      try {
        recognition.abort();
      } catch {
        // ignore
      }
      recognition = null;
    }
    cleanupMediaStream();
  }

  return {
    start,
    stop,
    startPushToTalk,
    stopPushToTalk,
    toggleContinuousListening,
    setContinuous,
    setLanguage,
    getLanguage: () => activeLanguage,
    isContinuous: () => continuousMode,
    getState: () => state,
    getPathKind,
    getLastError: () => lastError,
    dispose,
  };
}
