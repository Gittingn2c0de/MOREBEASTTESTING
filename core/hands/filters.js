// Pure JS One Euro adaptive filter & hand pose hold/fade + throw velocity buffer for H1.
// Zero Three.js or DOM imports.

function smoothingFactor(te, cutoff) {
  const r = 2 * Math.PI * cutoff * te;
  return r / (r + 1);
}

function exponentialSmoothing(a, x, prevX) {
  return a * x + (1 - a) * prevX;
}

export class OneEuroFilter {
  constructor({ minCutoff = 1.0, beta = 0.01, dCutoff = 1.0 } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.initialized = false;
    this.xPrev = 0;
    this.dxPrev = 0;
    this.tPrev = 0;
  }

  reset() {
    this.initialized = false;
    this.xPrev = 0;
    this.dxPrev = 0;
    this.tPrev = 0;
  }

  filter(x, tSec) {
    if (!this.initialized) {
      this.initialized = true;
      this.xPrev = x;
      this.dxPrev = 0;
      this.tPrev = tSec;
      return x;
    }
    const te = Math.max(1e-4, tSec - this.tPrev);
    const aD = smoothingFactor(te, this.dCutoff);
    const dx = (x - this.xPrev) / te;
    const dxHat = exponentialSmoothing(aD, dx, this.dxPrev);
    const cutoff = this.minCutoff + this.beta * Math.abs(dxHat);
    const a = smoothingFactor(te, cutoff);
    const xHat = exponentialSmoothing(a, x, this.xPrev);
    this.xPrev = xHat;
    this.dxPrev = dxHat;
    this.tPrev = tSec;
    return xHat;
  }
}

export class OneEuroLandmarkFilterBank {
  constructor({
    minCutoff = 1.0,
    beta = 0.01,
    dCutoff = 1.0,
    holdMs = 150,
    fadeMs = 300,
    velWindowMs = 100,
  } = {}) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.holdMs = holdMs;
    this.fadeMs = fadeMs;
    this.velWindowMs = velWindowMs;
    this.slots = new Map(); // slotKey ('Left' | 'Right') -> state
  }

  _makeLandmarkFilters() {
    const arr = [];
    for (let i = 0; i < 21; i++) {
      arr.push([
        new OneEuroFilter({ minCutoff: this.minCutoff, beta: this.beta, dCutoff: this.dCutoff }),
        new OneEuroFilter({ minCutoff: this.minCutoff, beta: this.beta, dCutoff: this.dCutoff }),
        new OneEuroFilter({ minCutoff: this.minCutoff, beta: this.beta, dCutoff: this.dCutoff }),
      ]);
    }
    return arr;
  }

  _ensureSlot(slotKey) {
    if (!this.slots.has(slotKey)) {
      this.slots.set(slotKey, {
        imgFilters: this._makeLandmarkFilters(),
        worldFilters: this._makeLandmarkFilters(),
        lastSeenMs: -Infinity,
        lastFrame: null,
        opacity: 0,
        dropped: true,
        velSamples: [], // { tMs, x, y, z }
      });
    }
    return this.slots.get(slotKey);
  }

  reset() {
    this.slots.clear();
  }

  /**
   * Filter incoming raw hands frame and produce held/faded output for missing slots.
   * @param {{ tMs: number, hands: Array<{ handedness: string, landmarks21: Array, world21?: Array, confidence?: number }> }} frame
   */
  update(frame) {
    const tMs = frame?.tMs ?? 0;
    const tSec = tMs * 0.001;
    const seenKeys = new Set();

    const incoming = Array.isArray(frame?.hands) ? frame.hands : [];
    for (let hi = 0; hi < incoming.length; hi++) {
      const hand = incoming[hi];
      if (!hand?.landmarks21 || hand.landmarks21.length < 21) continue;
      const slotKey = hand.handedness === 'Left' ? 'Left' : (hand.handedness === 'Right' ? 'Right' : `Hand-${hi}`);
      seenKeys.add(slotKey);
      const slot = this._ensureSlot(slotKey);

      const landmarks21 = new Array(21);
      for (let i = 0; i < 21; i++) {
        const src = hand.landmarks21[i];
        const f = slot.imgFilters[i];
        landmarks21[i] = {
          x: f[0].filter(src.x, tSec),
          y: f[1].filter(src.y, tSec),
          z: f[2].filter(src.z ?? 0, tSec),
        };
      }

      const srcWorld = Array.isArray(hand.world21) && hand.world21.length >= 21 ? hand.world21 : null;
      const world21 = srcWorld ? new Array(21) : null;
      if (srcWorld) {
        for (let i = 0; i < 21; i++) {
          const src = srcWorld[i];
          const f = slot.worldFilters[i];
          world21[i] = {
            x: f[0].filter(src.x, tSec),
            y: f[1].filter(src.y, tSec),
            z: f[2].filter(src.z ?? 0, tSec),
          };
        }
      }

      slot.lastSeenMs = tMs;
      slot.opacity = 1;
      slot.dropped = false;
      slot.lastFrame = {
        slotKey,
        handedness: slotKey,
        landmarks21,
        world21,
        confidence: hand.confidence ?? 1.0,
        pointerButtons: hand.pointerButtons || null,
        opacity: 1,
        held: false,
      };
    }

    const out = [];
    for (const [slotKey, slot] of this.slots.entries()) {
      if (!slot.lastFrame) continue;
      if (seenKeys.has(slotKey)) {
        out.push(slot.lastFrame);
        continue;
      }

      const missingMs = tMs - slot.lastSeenMs;
      if (missingMs <= this.holdMs) {
        slot.opacity = 1;
        slot.dropped = false;
        out.push({ ...slot.lastFrame, opacity: 1, held: true });
      } else if (missingMs < this.holdMs + this.fadeMs) {
        const fadeFrac = 1 - (missingMs - this.holdMs) / Math.max(1, this.fadeMs);
        slot.opacity = Math.max(0, Math.min(1, fadeFrac));
        slot.dropped = true;
        out.push({ ...slot.lastFrame, opacity: slot.opacity, held: true });
      } else {
        slot.opacity = 0;
        slot.dropped = true;
        slot.lastFrame = null;
        slot.velSamples.length = 0;
        for (const fArr of slot.imgFilters) {
          fArr[0].reset(); fArr[1].reset(); fArr[2].reset();
        }
        for (const fArr of slot.worldFilters) {
          fArr[0].reset(); fArr[1].reset(); fArr[2].reset();
        }
      }
    }

    return out;
  }

  recordWorldSample(slotKey, tMs, pos) {
    const slot = this._ensureSlot(slotKey);
    slot.velSamples.push({ tMs, x: pos.x, y: pos.y, z: pos.z });
    const cutoff = tMs - Math.max(this.velWindowMs * 2, 220);
    while (slot.velSamples.length > 2 && slot.velSamples[0].tMs < cutoff) {
      slot.velSamples.shift();
    }
  }

  getFilteredVelocity(slotKey, tMs, maxSpeed = 40) {
    const slot = this.slots.get(slotKey);
    if (!slot || slot.velSamples.length < 2) {
      return { x: 0, y: 0, z: 0, speed: 0 };
    }
    const minT = tMs - this.velWindowMs;
    let first = slot.velSamples[0];
    for (let i = 0; i < slot.velSamples.length - 1; i++) {
      if (slot.velSamples[i].tMs >= minT) {
        first = slot.velSamples[i];
        break;
      }
    }
    const last = slot.velSamples[slot.velSamples.length - 1];
    const dtSec = Math.max(1e-3, (last.tMs - first.tMs) * 0.001);
    let vx = (last.x - first.x) / dtSec;
    let vy = (last.y - first.y) / dtSec;
    let vz = (last.z - first.z) / dtSec;
    let spd = Math.hypot(vx, vy, vz);
    if (spd > maxSpeed && spd > 1e-6) {
      const s = maxSpeed / spd;
      vx *= s; vy *= s; vz *= s;
      spd = maxSpeed;
    }
    return { x: vx, y: vy, z: vz, speed: spd };
  }
}
