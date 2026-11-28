// Browser MediaPipe HandLandmarker webcam HandSource (local-only video, <=30Hz, 640x480).
// Pinned @mediapipe/tasks-vision@0.10.21 WASM + official hand_landmarker.task model.
// No video frames are ever uploaded or stored.

import { HAND_BONE_PAIRS } from '../../core/hands/mapping.js';

export const MEDIAPIPE_WASM_ROOT =
  'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.21/wasm';
export const MEDIAPIPE_HAND_MODEL_URL =
  'https://storage.googleapis.com/mediapipe-models/hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task';

export function createMediaPipeSource({
  previewCanvas = null,
  onStatus = null,
  selfieMirror = true,
  maxFps = 30,
} = {}) {
  const listeners = new Set();
  let running = false;
  let starting = false;
  let stream = null;
  let videoEl = null;
  let landmarker = null;
  let delegateUsed = 'none';
  let lastError = null;
  let lastDetectAtMs = 0;
  let lastVideoTime = -1;
  let avgDetectMs = 0;
  let mirror = Boolean(selfieMirror);
  let showPreview = true;
  let rafId = 0;

  function emitStatus(patch = {}) {
    if (typeof onStatus === 'function') {
      try {
        onStatus({
          running,
          starting,
          delegate: delegateUsed,
          avgDetectMs: Number(avgDetectMs.toFixed(2)),
          error: lastError,
          ...patch,
        });
      } catch {
        // ignore status callback failure
      }
    }
  }

  function drawPreviewFrame(results) {
    if (!previewCanvas || !showPreview || !videoEl || videoEl.readyState < 2) return;
    const ctx = previewCanvas.getContext('2d');
    if (!ctx) return;
    const w = previewCanvas.width;
    const h = previewCanvas.height;
    ctx.save();
    ctx.clearRect(0, 0, w, h);
    if (mirror) {
      ctx.translate(w, 0);
      ctx.scale(-1, 1);
    }
    ctx.drawImage(videoEl, 0, 0, w, h);
    ctx.restore();

    const lmsList = results?.landmarks || [];
    for (let hi = 0; hi < lmsList.length; hi++) {
      const lms = lmsList[hi];
      ctx.strokeStyle = hi === 0 ? '#74d7ff' : '#a8e6cf';
      ctx.lineWidth = 1.6;
      for (const [aIdx, bIdx] of HAND_BONE_PAIRS) {
        const a = lms[aIdx];
        const b = lms[bIdx];
        const ax = (mirror ? 1 - a.x : a.x) * w;
        const ay = a.y * h;
        const bx = (mirror ? 1 - b.x : b.x) * w;
        const by = b.y * h;
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(bx, by);
        ctx.stroke();
      }
      ctx.fillStyle = '#ffffff';
      for (const pt of lms) {
        const px = (mirror ? 1 - pt.x : pt.x) * w;
        const py = pt.y * h;
        ctx.beginPath();
        ctx.arc(px, py, 2.2, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }

  async function ensureLandmarker() {
    if (landmarker) return landmarker;
    const vision = await import('@mediapipe/tasks-vision');
    const { FilesetResolver, HandLandmarker } = vision;
    const fileset = await FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_ROOT);

    try {
      landmarker = await HandLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MEDIAPIPE_HAND_MODEL_URL,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      delegateUsed = 'GPU';
    } catch {
      landmarker = await HandLandmarker.createFromOptions(fileset, {
        baseOptions: {
          modelAssetPath: MEDIAPIPE_HAND_MODEL_URL,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      delegateUsed = 'CPU';
    }
    return landmarker;
  }

  function loopDetect() {
    if (!running) return;
    const now = performance.now();
    const minIntervalMs = 1000 / Math.max(10, Math.min(30, maxFps));
    if (
      landmarker &&
      videoEl &&
      videoEl.readyState >= 2 &&
      now - lastDetectAtMs >= minIntervalMs &&
      videoEl.currentTime !== lastVideoTime
    ) {
      lastDetectAtMs = now;
      lastVideoTime = videoEl.currentTime;
      const t0 = performance.now();
      let results = null;
      try {
        results = landmarker.detectForVideo(videoEl, now);
      } catch (err) {
        lastError = `Detection error: ${err?.message || 'unknown'}`;
        emitStatus();
      }
      const detMs = performance.now() - t0;
      avgDetectMs = avgDetectMs === 0 ? detMs : avgDetectMs * 0.85 + detMs * 0.15;

      if (results) {
        drawPreviewFrame(results);
        const hands = [];
        const lmsArr = results.landmarks || [];
        const worldArr = results.worldLandmarks || [];
        const handedArr = results.handedness || [];
        for (let i = 0; i < lmsArr.length; i++) {
          const cat = handedArr[i]?.[0];
          hands.push({
            handedness: cat?.categoryName || (i === 0 ? 'Right' : 'Left'),
            confidence: cat?.score ?? 0.9,
            landmarks21: lmsArr[i].map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 })),
            world21: Array.isArray(worldArr[i])
              ? worldArr[i].map((p) => ({ x: p.x, y: p.y, z: p.z ?? 0 }))
              : null,
          });
        }
        const frame = { tMs: Date.now(), hands, detectMs: detMs };
        for (const cb of listeners) cb(frame);
        emitStatus();
      }
    }
    rafId = window.requestAnimationFrame(loopDetect);
  }

  async function start() {
    if (running || starting) return true;
    starting = true;
    lastError = null;
    emitStatus();

    if (!navigator?.mediaDevices?.getUserMedia) {
      starting = false;
      lastError = 'Webcam API unavailable in this browser context. Use Mouse or Replay hands.';
      emitStatus();
      return false;
    }

    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: {
          width: { ideal: 640 },
          height: { ideal: 480 },
          frameRate: { ideal: 30, max: 30 },
          facingMode: 'user',
        },
        audio: false,
      });
    } catch (err) {
      starting = false;
      const name = err?.name || '';
      lastError = (name === 'NotAllowedError' || name === 'PermissionDeniedError')
        ? 'Camera permission denied. Mouse & Replay hand modes remain available.'
        : `Camera unavailable (${err?.message || 'device error'}). Use Mouse or Replay.`;
      emitStatus();
      return false;
    }

    try {
      await ensureLandmarker();
    } catch {
      stopStreamOnly();
      starting = false;
      lastError = 'MediaPipe WASM/model failed to load (offline or blocked). Mouse & Replay still work.';
      emitStatus();
      return false;
    }

    videoEl = document.createElement('video');
    videoEl.playsInline = true;
    videoEl.muted = true;
    videoEl.srcObject = stream;
    try {
      await videoEl.play();
    } catch {
      // ignore autoplay quirks
    }

    starting = false;
    running = true;
    lastDetectAtMs = 0;
    lastVideoTime = -1;
    emitStatus();
    rafId = window.requestAnimationFrame(loopDetect);
    return true;
  }

  function stopStreamOnly() {
    if (rafId) {
      window.cancelAnimationFrame(rafId);
      rafId = 0;
    }
    if (videoEl) {
      videoEl.pause();
      videoEl.srcObject = null;
      videoEl = null;
    }
    if (stream) {
      for (const track of stream.getTracks()) track.stop();
      stream = null;
    }
  }

  function stop() {
    running = false;
    starting = false;
    stopStreamOnly();
    if (previewCanvas) {
      const ctx = previewCanvas.getContext('2d');
      ctx?.clearRect(0, 0, previewCanvas.width, previewCanvas.height);
    }
    emitStatus();
  }

  return {
    kind: 'webcam',
    start,
    stop,
    onFrame(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    setSelfieMirror: (v) => { mirror = Boolean(v); },
    setShowPreview: (v) => { showPreview = Boolean(v); },
    getStats: () => ({
      running,
      starting,
      delegate: delegateUsed,
      avgDetectMs: Number(avgDetectMs.toFixed(2)),
      error: lastError,
    }),
    dispose() {
      stop();
      if (landmarker?.close) {
        try { landmarker.close(); } catch { /* ignore */ }
      }
      landmarker = null;
    },
  };
}
