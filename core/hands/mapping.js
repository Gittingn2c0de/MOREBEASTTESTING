// Pure JS hand-to-world coordinate mapping, selfie mirroring, depth modes, calibration, and snap-assist.
// Zero Three.js or DOM imports.

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function norm3(v) {
  const l = Math.hypot(v.x, v.y, v.z) || 1;
  return { x: v.x / l, y: v.y / l, z: v.z / l };
}

function cross3(a, b) {
  return {
    x: a.y * b.z - a.z * b.y,
    y: a.z * b.x - a.x * b.z,
    z: a.x * b.y - a.y * b.x,
  };
}

export const DEPTH_MODES = ['surface', 'size', 'plane'];

// Exact 21-landmark bone connections (palm + 5 fingers)
export const HAND_BONE_PAIRS = [
  // Palm loop
  [0, 1], [0, 5], [0, 17], [5, 9], [9, 13], [13, 17],
  // Thumb
  [1, 2], [2, 3], [3, 4],
  // Index
  [5, 6], [6, 7], [7, 8],
  // Middle
  [9, 10], [10, 11], [11, 12],
  // Ring
  [13, 14], [14, 15], [15, 16],
  // Pinky
  [17, 18], [18, 19], [19, 20],
];

/**
 * Apply explicit selfie mirroring to normalized MediaPipe landmarks & handedness label.
 * Moving your physical right hand to the right of your body moves the mirrored virtual Right hand to screen right.
 */
export function applyMirrorAndHandedness(rawHand, { selfieMirror = true, sourceUsesRawCamera = true } = {}) {
  const rawXList = rawHand.landmarks21;
  const mirrored = Boolean(selfieMirror && sourceUsesRawCamera);
  const landmarks21 = rawXList.map((lm) => ({
    x: mirrored ? 1 - lm.x : lm.x,
    y: lm.y,
    z: lm.z ?? 0,
  }));
  const world21 = Array.isArray(rawHand.world21)
    ? rawHand.world21.map((lm) => ({
        x: mirrored ? -lm.x : lm.x,
        y: lm.y,
        z: lm.z ?? 0,
      }))
    : null;

  let handedness = rawHand.handedness || 'Right';
  if (mirrored) {
    // Un-mirrored selfie camera sees user's physical Right hand as camera-Left; flipping X makes it physical Right
    if (handedness === 'Left') handedness = 'Right';
    else if (handedness === 'Right') handedness = 'Left';
  }

  return {
    handedness,
    landmarks21,
    world21,
    confidence: rawHand.confidence ?? 1.0,
    pointerButtons: rawHand.pointerButtons || null,
  };
}

/**
 * Build camera ray from normalized image coordinates [0..1] in screen space (x right, y down).
 */
export function screenPointToWorldRay(imgX, imgY, camera) {
  const pos = camera.position || { x: 0, y: 12, z: 24 };
  const target = camera.target || { x: 0, y: 2, z: 0 };
  const fwd = camera.forward
    ? norm3(camera.forward)
    : norm3({ x: target.x - pos.x, y: target.y - pos.y, z: target.z - pos.z });
  const worldUp = { x: 0, y: 1, z: 0 };
  const right = camera.right
    ? norm3(camera.right)
    : norm3(cross3(fwd, worldUp));
  const up = camera.up
    ? norm3(camera.up)
    : norm3(cross3(right, fwd));

  const fovRad = ((camera.fovDeg ?? 46) * Math.PI) / 180;
  const tanHalf = Math.tan(fovRad * 0.5);
  const aspect = camera.aspect || 16 / 9;

  const ndcX = clamp(imgX, 0, 1) * 2 - 1;
  const ndcY = 1 - clamp(imgY, 0, 1) * 2;

  const rx = ndcX * tanHalf * aspect;
  const ry = ndcY * tanHalf;

  const dir = norm3({
    x: fwd.x + right.x * rx + up.x * ry,
    y: fwd.y + right.y * rx + up.y * ry,
    z: fwd.z + right.z * rx + up.z * ry,
  });
  return { origin: { ...pos }, dir, fwd, right, up };
}

export function createSizeCalibrator({ durationMs = 3000 } = {}) {
  let active = false;
  let startedMs = 0;
  let samples = [];
  let calibratedSpan = 0.16; // comfortable default wrist->middle_mcp normalized image span

  return {
    start(tMs = Date.now()) {
      active = true;
      startedMs = tMs;
      samples = [];
    },
    cancel() {
      active = false;
      samples = [];
    },
    step(tMs, rawSpan) {
      if (!active) return { active: false, progress: 1, calibratedSpan };
      if (Number.isFinite(rawSpan) && rawSpan > 0.02 && rawSpan < 0.75) {
        samples.push(rawSpan);
      }
      const elapsed = Math.max(0, tMs - startedMs);
      const progress = clamp(elapsed / durationMs, 0, 1);
      if (elapsed >= durationMs) {
        active = false;
        if (samples.length > 0) {
          const sorted = samples.slice().sort((a, b) => a - b);
          calibratedSpan = clamp(sorted[Math.floor(sorted.length * 0.5)], 0.04, 0.55);
        }
        return { active: false, progress: 1, finished: true, calibratedSpan };
      }
      return { active: true, progress, finished: false, calibratedSpan };
    },
    getState() {
      return { active, calibratedSpan, sampleCount: samples.length };
    },
    setCalibratedSpan(v) {
      calibratedSpan = clamp(Number(v) || 0.16, 0.04, 0.55);
      return calibratedSpan;
    },
  };
}

/**
 * Map smoothed 2D/world landmarks for one hand into world coordinates, 21 world joints,
 * palm anchor, pinch center, and surface shadow ring hit.
 */
export function mapHandToWorld({
  hand,
  camera,
  depthMode = 'surface',
  handScale = 6,
  planeOffsetM = 0,
  calibratedSpan = 0.16,
  snapAssist = true,
  hoverOverrideM = null,
  raycastFn = null,
  heightAtFn = null,
  nearbyDynamicBodies = [],
}) {
  const lm = hand.landmarks21;
  // Use middle-finger knuckle / palm center (landmark 9 + wrist 0 midpoint) as stable screen anchor
  const palmImgX = (lm[0].x + lm[9].x) * 0.5;
  const palmImgY = (lm[0].y + lm[9].y) * 0.5;
  const ray = screenPointToWorldRay(palmImgX, palmImgY, camera);
  const focusDist = clamp(camera.focusDist ?? 18, 3, 95);

  const scaleNorm = clamp(handScale, 1, 12);
  const spanImg = Math.max(0.03, Math.hypot(lm[9].x - lm[0].x, lm[9].y - lm[0].y));
  const hoverM = Number.isFinite(hoverOverrideM)
    ? clamp(hoverOverrideM, 0.05, 1.35)
    : clamp(0.14 + 0.075 * scaleNorm, 0.2, 1.35);

  // Always check surface ray beneath hand so shadow ring & surface mode share the same ground truth
  const rayHit = raycastFn ? raycastFn(ray.origin, ray.dir, 180) : null;
  let surfacePoint = rayHit?.point || null;
  let surfaceNormal = rayHit?.normal || { x: 0, y: 1, z: 0 };
  let surfaceKind = rayHit?.kind || null;

  if (!surfacePoint && heightAtFn) {
    // Analytic terrain intersection fallback along ray
    const distEst = clamp(focusDist, 4, 85);
    const px = ray.origin.x + ray.dir.x * distEst;
    const pz = ray.origin.z + ray.dir.z * distEst;
    surfacePoint = { x: px, y: heightAtFn(px, pz), z: pz };
    surfaceKind = 'terrain';
  }

  let targetDist = focusDist;
  if (depthMode === 'surface' && surfacePoint) {
    const hitDist = Math.hypot(
      surfacePoint.x - ray.origin.x,
      surfacePoint.y - ray.origin.y,
      surfacePoint.z - ray.origin.z
    );
    targetDist = clamp(hitDist - hoverM, 2.0, 140);
  } else if (depthMode === 'size') {
    const relRatio = clamp(calibratedSpan / spanImg, 0.4, 1.6);
    targetDist = clamp(focusDist * relRatio, focusDist * 0.4, focusDist * 1.6);
  } else {
    targetDist = clamp(focusDist + planeOffsetM, 2.5, 110);
  }

  let palmWorld = {
    x: ray.origin.x + ray.dir.x * targetDist,
    y: ray.origin.y + ray.dir.y * targetDist,
    z: ray.origin.z + ray.dir.z * targetDist,
  };

  // Clamp above terrain floor to avoid burrowing deep underground in size/plane modes
  if (heightAtFn) {
    const floorH = heightAtFn(palmWorld.x, palmWorld.z);
    if (palmWorld.y < floorH + 0.14) {
      palmWorld.y = floorH + 0.14;
    }
  }

  // Optional snap-assist gently pulls palm toward nearest graspable dynamic object within small scaled radius
  let snappedTargetId = null;
  if (snapAssist && Array.isArray(nearbyDynamicBodies) && nearbyDynamicBodies.length > 0) {
    const snapRadius = clamp(0.24 * scaleNorm, 0.35, 2.2);
    let bestD = snapRadius;
    let bestBody = null;
    for (const b of nearbyDynamicBodies) {
      if (!b?.position || b.isCarried) continue;
      const d = Math.hypot(
        b.position.x - palmWorld.x,
        b.position.y - palmWorld.y,
        b.position.z - palmWorld.z
      );
      if (d < bestD) {
        bestD = d;
        bestBody = b;
      }
    }
    if (bestBody) {
      const pull = clamp(1 - bestD / snapRadius, 0.12, 0.65);
      palmWorld = {
        x: palmWorld.x + (bestBody.position.x - palmWorld.x) * pull,
        y: palmWorld.y + (bestBody.position.y - palmWorld.y) * pull,
        z: palmWorld.z + (bestBody.position.z - palmWorld.z) * pull,
      };
      snappedTargetId = bestBody.id;
    }
  }

  // Map 21 skeleton joints relative to palm midpoint (in scene metres scaled by handScale)
  const jointsWorld = new Array(21);
  if (Array.isArray(hand.world21) && hand.world21.length >= 21) {
    const w0 = hand.world21[0];
    const w9 = hand.world21[9];
    const midX = (w0.x + w9.x) * 0.5;
    const midY = (w0.y + w9.y) * 0.5;
    const midZ = (w0.z + w9.z) * 0.5;

    for (let i = 0; i < 21; i++) {
      const p = hand.world21[i];
      // MediaPipe world21: +x right, +y down, +z deeper into camera; map into camera basis
      const lx = (p.x - midX) * scaleNorm;
      const ly = -(p.y - midY) * scaleNorm;
      const lz = -(p.z - midZ) * scaleNorm; // nearer camera -> -fwd
      jointsWorld[i] = {
        x: palmWorld.x + ray.right.x * lx + ray.up.x * ly - ray.fwd.x * lz,
        y: palmWorld.y + ray.right.y * lx + ray.up.y * ly - ray.fwd.y * lz,
        z: palmWorld.z + ray.right.z * lx + ray.up.z * ly - ray.fwd.z * lz,
      };
    }
  } else {
    // Reconstruct proportional world pose from normalized image landmarks
    const refSpan = spanImg;
    const targetSpanM = 0.095 * scaleNorm;
    const k = targetSpanM / refSpan;
    for (let i = 0; i < 21; i++) {
      const p = lm[i];
      const lx = (p.x - palmImgX) * k;
      const ly = -(p.y - palmImgY) * k;
      const lz = -(p.z - (lm[0].z + lm[9].z) * 0.5) * k;
      jointsWorld[i] = {
        x: palmWorld.x + ray.right.x * lx + ray.up.x * ly - ray.fwd.x * lz,
        y: palmWorld.y + ray.right.y * lx + ray.up.y * ly - ray.fwd.y * lz,
        z: palmWorld.z + ray.right.z * lx + ray.up.z * ly - ray.fwd.z * lz,
      };
    }
  }

  // Pinch point: midpoint between thumb tip (4) and index tip (8)
  const pinchWorld = {
    x: (jointsWorld[4].x + jointsWorld[8].x) * 0.5,
    y: (jointsWorld[4].y + jointsWorld[8].y) * 0.5,
    z: (jointsWorld[4].z + jointsWorld[8].z) * 0.5,
  };

  // Surface shadow ring directly below palmWorld
  let shadowRing = null;
  if (raycastFn) {
    const downHit = raycastFn({ x: palmWorld.x, y: palmWorld.y + 0.35, z: palmWorld.z }, { x: 0, y: -1, z: 0 }, 90);
    if (downHit?.point) {
      shadowRing = {
        x: downHit.point.x,
        y: downHit.point.y + 0.03,
        z: downHit.point.z,
        normal: downHit.normal || { x: 0, y: 1, z: 0 },
        distAbove: Math.max(0, palmWorld.y - downHit.point.y),
        kind: downHit.kind || 'terrain',
      };
    }
  }
  if (!shadowRing && heightAtFn) {
    const gh = heightAtFn(palmWorld.x, palmWorld.z);
    shadowRing = {
      x: palmWorld.x,
      y: gh + 0.03,
      z: palmWorld.z,
      normal: { x: 0, y: 1, z: 0 },
      distAbove: Math.max(0, palmWorld.y - gh),
      kind: 'terrain',
    };
  }

  return {
    handedness: hand.handedness,
    palmWorld,
    pinchWorld,
    jointsWorld,
    shadowRing,
    rayDir: ray.dir,
    surfaceKind,
    surfaceNormal,
    snappedTargetId,
    targetDist: Number(targetDist.toFixed(3)),
    spanImg: Number(spanImg.toFixed(4)),
    opacity: hand.opacity ?? 1,
    held: Boolean(hand.held),
  };
}
