// Pure JS hand gesture classifier with threshold hysteresis for H1.
// Normalized by palm scale (wrist 0 to middle-finger MCP 9). Zero Three.js or DOM imports.

export const HAND_GESTURES = ['idle', 'open', 'pinch', 'fist', 'point'];

function dist3(a, b) {
  return Math.hypot((a.x || 0) - (b.x || 0), (a.y || 0) - (b.y || 0), (a.z || 0) - (b.z || 0));
}

function palmCenter(landmarks21) {
  const idx = [0, 5, 9, 13, 17];
  let x = 0; let y = 0; let z = 0;
  for (const k of idx) {
    x += landmarks21[k].x || 0;
    y += landmarks21[k].y || 0;
    z += landmarks21[k].z || 0;
  }
  const n = idx.length;
  return { x: x / n, y: y / n, z: z / n };
}

export class GestureClassifier {
  constructor() {
    this.stateBySlot = new Map(); // slotKey -> { gesture, pinchActive, fistActive, pointActive, openActive }
  }

  reset() {
    this.stateBySlot.clear();
  }

  _getSlot(slotKey) {
    if (!this.stateBySlot.has(slotKey)) {
      this.stateBySlot.set(slotKey, {
        gesture: 'idle',
        pinchActive: false,
        fistActive: false,
        pointActive: false,
        openActive: false,
      });
    }
    return this.stateBySlot.get(slotKey);
  }

  /**
   * Classify gesture from 21 landmarks (world21 preferred when available, else normalized landmarks21).
   * Enforces exact pinch hysteresis (<0.25 on, >0.40 off) and button overrides for MouseSource.
   */
  classify(slotKey, hand) {
    const slot = this._getSlot(slotKey);
    const pts = (Array.isArray(hand?.world21) && hand.world21.length >= 21)
      ? hand.world21
      : hand?.landmarks21;
    if (!pts || pts.length < 21) {
      slot.gesture = 'idle';
      return { gesture: 'idle', metrics: null };
    }

    // MouseSource explicit button states
    const buttons = hand?.pointerButtons;
    if (buttons) {
      if (buttons.right) {
        slot.fistActive = true;
        slot.pinchActive = false;
        slot.openActive = false;
        slot.pointActive = false;
        slot.gesture = 'fist';
        return { gesture: 'fist', metrics: { source: 'mouse' } };
      }
      if (buttons.left) {
        slot.pinchActive = true;
        slot.fistActive = false;
        slot.openActive = false;
        slot.pointActive = false;
        slot.gesture = 'pinch';
        return { gesture: 'pinch', metrics: { source: 'mouse' } };
      }
    }

    const palmScale = Math.max(1e-4, dist3(pts[0], pts[9]));
    const center = palmCenter(pts);

    const pinchNorm = dist3(pts[4], pts[8]) / palmScale;
    const indexWristNorm = dist3(pts[8], pts[0]) / palmScale;
    const middleWristNorm = dist3(pts[12], pts[0]) / palmScale;
    const ringWristNorm = dist3(pts[16], pts[0]) / palmScale;
    const pinkyWristNorm = dist3(pts[20], pts[0]) / palmScale;

    const curlPalmAvg = (
      dist3(pts[8], center) +
      dist3(pts[12], center) +
      dist3(pts[16], center) +
      dist3(pts[20], center)
    ) / (4 * palmScale);

    const othersWristAvg = (middleWristNorm + ringWristNorm + pinkyWristNorm) / 3;
    const fourWristAvg = (indexWristNorm + middleWristNorm + ringWristNorm + pinkyWristNorm) / 4;

    // 1. Pinch hysteresis: ON < 0.25, OFF > 0.40
    if (slot.pinchActive) {
      if (pinchNorm > 0.40) slot.pinchActive = false;
    } else if (pinchNorm < 0.25) {
      slot.pinchActive = true;
    }

    // 2. Fist hysteresis: ON curlPalmAvg < 0.78 (curled into palm), OFF > 0.96
    if (slot.fistActive) {
      if (curlPalmAvg > 0.96) slot.fistActive = false;
    } else if (curlPalmAvg < 0.78 && indexWristNorm < 1.25) {
      slot.fistActive = true;
    }

    // 3. Point hysteresis: index extended (>1.42 on / <1.20 off) while other fingers curled (<1.12 on / >1.28 off)
    if (slot.pointActive) {
      if (indexWristNorm < 1.20 || othersWristAvg > 1.28) slot.pointActive = false;
    } else if (indexWristNorm > 1.42 && othersWristAvg < 1.12) {
      slot.pointActive = true;
    }

    // 4. Open hand hysteresis: ON fourWristAvg > 1.48, OFF < 1.28
    if (slot.openActive) {
      if (fourWristAvg < 1.28) slot.openActive = false;
    } else if (fourWristAvg > 1.48) {
      slot.openActive = true;
    }

    let gesture = 'idle';
    if (slot.fistActive) gesture = 'fist';
    else if (slot.pinchActive) gesture = 'pinch';
    else if (slot.pointActive) gesture = 'point';
    else if (slot.openActive) gesture = 'open';
    else if (fourWristAvg >= 1.25) gesture = 'open';

    slot.gesture = gesture;
    return {
      gesture,
      metrics: {
        pinchNorm: Number(pinchNorm.toFixed(3)),
        curlPalmAvg: Number(curlPalmAvg.toFixed(3)),
        fourWristAvg: Number(fourWristAvg.toFixed(3)),
        indexWristNorm: Number(indexWristNorm.toFixed(3)),
        othersWristAvg: Number(othersWristAvg.toFixed(3)),
      },
    };
  }
}
