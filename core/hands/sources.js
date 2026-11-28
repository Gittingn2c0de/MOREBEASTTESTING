// Pure JS HandSource implementations: MouseSource & ReplaySource + synthetic 7-action test clip.
// Emits standard frame format: { tMs, hands: [{ handedness, landmarks21, world21, confidence, pointerButtons? }] }.

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

/**
 * Generate clean anatomical 21-landmark hand pose in world metres & normalized screen coords.
 * palmX/palmY in [0..1] screen coords, pose: 'open' | 'pinch' | 'fist' | 'point' | 'idle'
 */
export function buildSyntheticHand({
  palmX = 0.5,
  palmY = 0.55,
  handedness = 'Right',
  pose = 'open',
  spread = 1.0,
  apparentSpan = 0.16,
  tiltZ = 0,
} = {}) {
  const mirrorSign = handedness === 'Left' ? -1 : 1;
  // Base 21 world landmarks centered near middle MCP (approx [-0.05..0.05] m)
  const w = new Array(21);

  // Wrist [0]
  w[0] = { x: 0, y: 0.052, z: 0 };

  // Thumb CMC[1], MCP[2], IP[3], TIP[4]
  if (pose === 'pinch') {
    w[1] = { x: -0.028 * mirrorSign, y: 0.025, z: -0.008 };
    w[2] = { x: -0.036 * mirrorSign, y: 0.005, z: -0.022 };
    w[3] = { x: -0.028 * mirrorSign, y: -0.022, z: -0.038 };
    w[4] = { x: -0.015 * mirrorSign, y: -0.044, z: -0.045 };
  } else if (pose === 'fist') {
    w[1] = { x: -0.026 * mirrorSign, y: 0.026, z: -0.006 };
    w[2] = { x: -0.032 * mirrorSign, y: 0.008, z: -0.016 };
    w[3] = { x: -0.015 * mirrorSign, y: -0.006, z: -0.026 };
    w[4] = { x: 0.006 * mirrorSign, y: -0.002, z: -0.024 };
  } else {
    w[1] = { x: -0.028 * mirrorSign, y: 0.025, z: -0.006 };
    w[2] = { x: -0.045 * mirrorSign, y: 0.004, z: -0.014 };
    w[3] = { x: -0.062 * mirrorSign, y: -0.018, z: -0.022 };
    w[4] = { x: (-0.075 - 0.01 * spread) * mirrorSign, y: -0.036, z: -0.028 };
  }

  // Helper to place a finger chain [MCP, PIP, DIP, TIP]
  const placeFinger = (baseIdx, mcpX, mcpY, len, state) => {
    const mcp = { x: mcpX * mirrorSign, y: mcpY, z: 0 };
    w[baseIdx] = mcp;
    if (state === 'extended') {
      const splay = (mcpX * 1.45) * spread * mirrorSign;
      w[baseIdx + 1] = { x: mcp.x + splay * 0.25, y: mcp.y - len * 0.42, z: -0.004 };
      w[baseIdx + 2] = { x: mcp.x + splay * 0.45, y: mcp.y - len * 0.74, z: -0.008 };
      w[baseIdx + 3] = { x: mcp.x + splay * 0.65, y: mcp.y - len, z: -0.012 };
    } else if (state === 'pinch_index') {
      w[baseIdx + 1] = { x: -0.016 * mirrorSign, y: mcp.y - len * 0.26, z: -0.022 };
      w[baseIdx + 2] = { x: -0.014 * mirrorSign, y: mcp.y - len * 0.32, z: -0.038 };
      w[baseIdx + 3] = { x: -0.013 * mirrorSign, y: -0.042, z: -0.044 };
    } else {
      // curled into palm
      w[baseIdx + 1] = { x: mcp.x * 0.85, y: mcp.y - len * 0.14, z: -0.022 };
      w[baseIdx + 2] = { x: mcp.x * 0.75, y: mcp.y + len * 0.05, z: -0.024 };
      w[baseIdx + 3] = { x: mcp.x * 0.70, y: mcp.y + len * 0.22, z: -0.012 };
    }
  };

  const indexState = pose === 'pinch' ? 'pinch_index' : (pose === 'fist' ? 'curled' : 'extended');
  const midState = (pose === 'fist' || pose === 'point') ? 'curled' : 'extended';
  const ringState = (pose === 'fist' || pose === 'point') ? 'curled' : 'extended';
  const pinkyState = (pose === 'fist' || pose === 'point') ? 'curled' : 'extended';

  placeFinger(5, -0.022, -0.038, 0.092, indexState);
  placeFinger(9, 0.0, -0.043, 0.102, midState);
  placeFinger(13, 0.021, -0.039, 0.094, ringState);
  placeFinger(17, 0.040, -0.029, 0.076, pinkyState);

  if (Math.abs(tiltZ) > 1e-4) {
    const c = Math.cos(tiltZ);
    const s = Math.sin(tiltZ);
    for (let i = 0; i < 21; i++) {
      const x = w[i].x; const y = w[i].y;
      w[i].x = x * c - y * s;
      w[i].y = x * s + y * c;
    }
  }

  // Project world21 -> normalized image coordinates landmarks21 matching apparentSpan (dist 0..9)
  const wSpan = Math.max(0.02, Math.hypot(w[9].x - w[0].x, w[9].y - w[0].y));
  const scaleToImg = apparentSpan / wSpan;
  const midX = (w[0].x + w[9].x) * 0.5;
  const midY = (w[0].y + w[9].y) * 0.5;
  const landmarks21 = w.map((pt) => ({
    x: clamp(palmX + (pt.x - midX) * scaleToImg, 0.02, 0.98),
    y: clamp(palmY + (pt.y - midY) * scaleToImg, 0.02, 0.98),
    z: pt.z * scaleToImg,
  }));

  return {
    handedness,
    landmarks21,
    world21: w,
    confidence: 0.98,
  };
}

/**
 * Ship a deterministic 7-action replay clip: reach, open, pinch, lift, throw, push, point.
 * Runs at 30 Hz for ~5.6 seconds (168 frames).
 */
export function createReplayClip({ rateHz = 30 } = {}) {
  const segments = [
    { name: 'reach', durationS: 0.8, from: [0.32, 0.62], to: [0.50, 0.56], pose: 'open', span: [0.14, 0.17] },
    { name: 'open', durationS: 0.7, from: [0.50, 0.56], to: [0.50, 0.56], pose: 'open', span: [0.17, 0.17] },
    { name: 'pinch', durationS: 0.7, from: [0.50, 0.56], to: [0.50, 0.56], pose: 'pinch', span: [0.17, 0.17] },
    { name: 'lift', durationS: 0.9, from: [0.50, 0.56], to: [0.46, 0.36], pose: 'pinch', span: [0.17, 0.18] },
    { name: 'throw', durationS: 0.7, from: [0.46, 0.36], to: [0.68, 0.30], pose: ['pinch', 'open', 0.55], span: [0.18, 0.15] },
    { name: 'push', durationS: 0.9, from: [0.68, 0.48], to: [0.44, 0.48], pose: 'open', span: [0.15, 0.19] },
    { name: 'point', durationS: 0.9, from: [0.44, 0.48], to: [0.52, 0.44], pose: 'point', span: [0.17, 0.17] },
  ];

  const frames = [];
  let tMs = 0;
  const dtMs = 1000 / rateHz;

  for (const seg of segments) {
    const steps = Math.max(1, Math.round(seg.durationS * rateHz));
    for (let i = 0; i < steps; i++) {
      const u = steps <= 1 ? 1 : i / (steps - 1);
      const x = lerp(seg.from[0], seg.to[0], u);
      const y = lerp(seg.from[1], seg.to[1], u);
      const span = lerp(seg.span[0], seg.span[1], u);
      const pose = Array.isArray(seg.pose)
        ? (u < seg.pose[2] ? seg.pose[0] : seg.pose[1])
        : seg.pose;
      frames.push({
        tMs: Math.round(tMs),
        action: seg.name,
        hands: [buildSyntheticHand({ palmX: x, palmY: y, handedness: 'Right', pose, apparentSpan: span })],
      });
      tMs += dtMs;
    }
  }
  return {
    name: 'synthetic-7-action-clip',
    rateHz,
    durationMs: Math.round(tMs),
    frames,
  };
}

export function createReplaySource({ clip = null, loop = true } = {}) {
  const data = clip || createReplayClip();
  const listeners = new Set();
  let running = false;
  let elapsedMs = 0;
  let frameIdx = 0;

  function emitCurrent() {
    if (!data.frames.length) return null;
    const f = data.frames[frameIdx];
    const emitted = { tMs: Math.round(elapsedMs), action: f.action, hands: f.hands };
    for (const cb of listeners) cb(emitted);
    return emitted;
  }

  return {
    kind: 'replay',
    getClipMeta: () => ({ name: data.name, frameCount: data.frames.length, durationMs: data.durationMs, rateHz: data.rateHz }),
    start() {
      running = true;
      elapsedMs = 0;
      frameIdx = 0;
      emitCurrent();
    },
    stop() {
      running = false;
    },
    onFrame(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    step(dtSec) {
      if (!running || !data.frames.length) return null;
      elapsedMs += Math.max(0, dtSec) * 1000;
      const total = Math.max(1, data.durationMs);
      const localMs = loop ? (elapsedMs % total) : Math.min(elapsedMs, total - 1);
      const idx = clamp(Math.floor((localMs / total) * data.frames.length), 0, data.frames.length - 1);
      frameIdx = idx;
      return emitCurrent();
    },
    setFrameIndex(i) {
      frameIdx = clamp(i, 0, Math.max(0, data.frames.length - 1));
      elapsedMs = data.frames[frameIdx]?.tMs ?? 0;
      return emitCurrent();
    },
    isRunning: () => running,
  };
}

export function createMouseSource() {
  const listeners = new Set();
  let running = false;
  let x = 0.5;
  let y = 0.54;
  let leftButton = false;
  let rightButton = false;
  let shiftKey = false;
  let depthOffsetM = 0;

  function emit(tMs = Date.now()) {
    if (!running) return null;
    const pose = rightButton ? 'fist' : (leftButton ? 'pinch' : 'open');
    const hand = buildSyntheticHand({
      palmX: clamp(x, 0.03, 0.97),
      palmY: clamp(y, 0.03, 0.97),
      handedness: 'Right',
      pose,
      spread: shiftKey ? 1.55 : 1.0,
      apparentSpan: 0.16,
    });
    hand.pointerButtons = { left: leftButton, right: rightButton, shift: shiftKey };
    const frame = { tMs, hands: [hand], planeOffsetM: depthOffsetM };
    for (const cb of listeners) cb(frame);
    return frame;
  }

  return {
    kind: 'mouse',
    start() {
      running = true;
      emit(0);
    },
    stop() {
      running = false;
    },
    onFrame(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    setPointer(next = {}, tMs = Date.now()) {
      if (Number.isFinite(next.x)) x = clamp(next.x, 0.02, 0.98);
      if (Number.isFinite(next.y)) y = clamp(next.y, 0.02, 0.98);
      if (next.leftButton !== undefined) leftButton = Boolean(next.leftButton);
      if (next.rightButton !== undefined) rightButton = Boolean(next.rightButton);
      if (next.shiftKey !== undefined) shiftKey = Boolean(next.shiftKey);
      if (Number.isFinite(next.wheelDeltaY)) {
        depthOffsetM = clamp(depthOffsetM + Math.sign(next.wheelDeltaY) * 0.7, -12, 18);
      }
      if (Number.isFinite(next.depthOffsetM)) {
        depthOffsetM = clamp(next.depthOffsetM, -12, 18);
      }
      return running ? emit(tMs) : null;
    },
    step(dtSec, tMs = Date.now()) {
      if (!running) return null;
      return emit(tMs);
    },
    getState: () => ({ running, x, y, leftButton, rightButton, shiftKey, depthOffsetM }),
  };
}
