// Pure JS hand physics interaction, kinematic hand colliders, grab/throw/push, and C1 perception events.
// Zero Three.js or DOM imports.

import { OneEuroLandmarkFilterBank } from './filters.js';
import { GestureClassifier } from './gestures.js';
import {
  applyMirrorAndHandedness,
  createSizeCalibrator,
  mapHandToWorld,
} from './mapping.js';

export const THROW_MAX_SPEED_MPS = 40;
export const GRAB_MAX_MASS_KG = 2000;
export const BASE_HAND_SPEED_CAP_MPS = 15; // scaled by (handScale / 6), min 15 m/s at scale<=6

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function massClassOf(massKg) {
  if (!Number.isFinite(massKg) || massKg <= 0) return 'unknown';
  if (massKg < 10) return 'light';
  if (massKg < 80) return 'medium';
  return 'heavy';
}

function distanceBucketOf(distM) {
  if (distM < 2.0) return 'very_close(<2m)';
  if (distM < 6.0) return 'near(2-6m)';
  return 'far(>6m)';
}

/**
 * Build compact <= 16 kinematic collider parts for a 21-landmark hand (well below 20-collider cap).
 * 1 palm cuboid + 5 proximal capsules + 5 distal finger capsules + 5 fingertip capsules (or simplified 11/16).
 */
export function buildHandColliderParts(mappedHand, handScale = 6) {
  const j = mappedHand.jointsWorld;
  const s = clamp(handScale, 1, 12);
  const scaleRatio = s / 6;
  const palmCenter = {
    x: (j[0].x + j[9].x) * 0.5,
    y: (j[0].y + j[9].y) * 0.5,
    z: (j[0].z + j[9].z) * 0.5,
  };
  const palmWidth = Math.max(0.06, Math.hypot(j[5].x - j[17].x, j[5].y - j[17].y, j[5].z - j[17].z) * 0.85);
  const palmLen = Math.max(0.06, Math.hypot(j[0].x - j[9].x, j[0].y - j[9].y, j[0].z - j[9].z) * 0.85);
  const palmThick = Math.max(0.03, 0.14 * scaleRatio);

  const parts = [
    {
      shape: 'box',
      halfExtents: [palmWidth * 0.5, palmThick * 0.5, palmLen * 0.5],
      position: palmCenter,
      rotation: { x: 0, y: 0, z: 0, w: 1 },
    },
  ];

  // 10 finger capsules (proximal + distal per finger = 11 parts total <= 20)
  const fingerSegments = [
    [1, 2], [2, 4],
    [5, 6], [6, 8],
    [9, 10], [10, 12],
    [13, 14], [14, 16],
    [17, 18], [18, 20],
  ];
  const radiusBase = Math.max(0.015, 0.055 * scaleRatio);

  for (let i = 0; i < fingerSegments.length; i++) {
    const [aIdx, bIdx] = fingerSegments[i];
    const a = j[aIdx];
    const b = j[bIdx];
    const mx = (a.x + b.x) * 0.5;
    const my = (a.y + b.y) * 0.5;
    const mz = (a.z + b.z) * 0.5;
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const dz = b.z - a.z;
    const segLen = Math.max(0.02, Math.hypot(dx, dy, dz));

    // Align capsule local Y axis to (dx, dy, dz)
    const nx = dx / segLen;
    const ny = dy / segLen;
    const nz = dz / segLen;
    // Quaternion rotating (0,1,0) -> (nx,ny,nz)
    let qx = nz;
    let qy = 0;
    let qz = -nx;
    let qw = 1 + ny;
    const ql = Math.hypot(qx, qy, qz, qw);
    if (ql < 1e-5) {
      qx = 1; qy = 0; qz = 0; qw = 0;
    } else {
      qx /= ql; qy /= ql; qz /= ql; qw /= ql;
    }

    parts.push({
      shape: 'capsule',
      radius: radiusBase,
      halfHeight: Math.max(0.01, segLen * 0.5),
      position: { x: mx, y: my, z: mz },
      rotation: { x: qx, y: qy, z: qz, w: qw },
    });
  }

  return parts;
}

export function createHandPhysicsController({
  physicsWorld = null,
  heightAccess = null,
  getCreatureState = null,
  onPerceptionEvent = null,
  onHandLifecycle = null,
  onTerrainPoke = null,
  handScale = 6,
  depthMode = 'surface',
  snapAssist = true,
  selfieMirror = true,
} = {}) {
  const filterBank = new OneEuroLandmarkFilterBank({
    minCutoff: 1.0,
    beta: 0.01,
    dCutoff: 1.0,
    holdMs: 150,
    fadeMs: 300,
    velWindowMs: 100,
  });
  const gestureClassifier = new GestureClassifier();
  const calibrator = createSizeCalibrator({ durationMs: 3000 });

  let cfgScale = clamp(handScale, 1, 12);
  let cfgDepthMode = depthMode;
  let cfgSnapAssist = Boolean(snapAssist);
  let cfgMirror = Boolean(selfieMirror);
  let cfgSourceUsesRawCamera = false;

  const activeSlots = new Map(); // slotKey -> { gesture, palmWorld, pinchWorld, heldBodyId, grabOffset, nearBucket, lastSeen }
  const latestRenderedHands = new Map(); // slotKey -> full mapped + classified state

  function getSpeedCapMps() {
    return BASE_HAND_SPEED_CAP_MPS * Math.max(1, cfgScale / 6);
  }

  function emitPercept(type, detail) {
    if (typeof onPerceptionEvent === 'function') {
      try {
        onPerceptionEvent({ type, ...detail });
      } catch {
        // ignore callback error
      }
    }
  }

  function emitLifecycle(ev) {
    if (typeof onHandLifecycle === 'function') {
      try {
        onHandLifecycle(ev);
      } catch {
        // ignore
      }
    }
  }

  function releaseHeldBody(slotKey, slot, tMs, reason = 'release') {
    if (!slot?.heldBodyId || !physicsWorld) return null;
    const bodyId = slot.heldBodyId;
    const recTransform = physicsWorld.getTransform(bodyId);
    const vel = filterBank.getFilteredVelocity(slotKey, tMs, THROW_MAX_SPEED_MPS);
    const angvel = {
      x: clamp(-vel.z * 0.18, -5, 5),
      y: clamp((vel.x - vel.z) * 0.08, -4, 4),
      z: clamp(vel.x * 0.18, -5, 5),
    };
    physicsWorld.setKinematic(bodyId, false, {
      carried: false,
      linvel: { x: vel.x, y: vel.y, z: vel.z },
      angvel,
    });
    slot.heldBodyId = null;
    slot.grabOffset = null;

    const massKg = recTransform?.mass ?? 0;
    const speed = Number(vel.speed.toFixed(2));
    const eventType = speed >= 2.2 ? 'hand_threw' : 'hand_released';
    emitPercept(eventType, {
      hand: slotKey,
      objectId: bodyId,
      name: recTransform?.userData?.name || bodyId,
      massClass: massClassOf(massKg),
      speed_mps: speed,
      reason,
    });
    emitLifecycle({ type: eventType, hand: slotKey, objectId: bodyId, speed, reason });
    return { bodyId, speed, massKg };
  }

  function tryGrabNearestBody(slotKey, slot, mapped, gesture) {
    if (!physicsWorld || slot.heldBodyId) return null;
    const center = gesture === 'pinch' ? mapped.pinchWorld : mapped.palmWorld;
    const graspRadius = clamp(0.45 * (cfgScale / 6) + 0.30, 0.35, 1.9);
    const candidates = physicsWorld.overlapSphere(center, graspRadius, {
      dynamicOnly: true,
      ignoreTerrain: true,
      ignoreCreature: true,
    });
    for (const cand of candidates) {
      const tf = physicsWorld.getTransform(cand.id);
      if (!tf || tf.isCarried || tf.mass > GRAB_MAX_MASS_KG) continue;
      const grabbedOffset = {
        x: tf.position.x - center.x,
        y: tf.position.y - center.y,
        z: tf.position.z - center.z,
      };
      // Clamp offset inside grasp sphere so grabbed objects stay centered at hand
      const offLen = Math.hypot(grabbedOffset.x, grabbedOffset.y, grabbedOffset.z);
      if (offLen > graspRadius * 0.75 && offLen > 1e-4) {
        const shrink = (graspRadius * 0.5) / offLen;
        grabbedOffset.x *= shrink;
        grabbedOffset.y *= shrink;
        grabbedOffset.z *= shrink;
      }
      physicsWorld.setKinematic(cand.id, true, { carried: true });
      slot.heldBodyId = cand.id;
      slot.grabOffset = grabbedOffset;
      emitPercept('hand_grabbed', {
        hand: slotKey,
        objectId: cand.id,
        name: tf.userData?.name || cand.id,
        massClass: massClassOf(tf.mass),
        gesture,
      });
      emitLifecycle({ type: 'hand_grabbed', hand: slotKey, objectId: cand.id, gesture });
      return cand.id;
    }
    return null;
  }

  function clearMissingSlots(presentSlotKeys, tMs) {
    for (const [slotKey, slot] of activeSlots.entries()) {
      if (presentSlotKeys.has(slotKey)) continue;
      if (slot.heldBodyId) {
        releaseHeldBody(slotKey, slot, tMs, 'hand_lost');
      }
      if (slot.heldCreature) {
        slot.heldCreature = false;
        emitPercept('hand_released_creature', { hand: slotKey, reason: 'hand_lost' });
        emitLifecycle({ type: 'hand_released_creature', hand: slotKey, reason: 'hand_lost' });
      }
      if (physicsWorld) {
        physicsWorld.removeHandSlot(slotKey);
      }
      activeSlots.delete(slotKey);
      latestRenderedHands.delete(slotKey);
      emitPercept('hand_lost', { hand: slotKey });
      emitLifecycle({ type: 'hand_lost', hand: slotKey });
    }
  }

  function stepFrame(rawFrame, camera, dtSec = 1 / 60) {
    const tMs = rawFrame?.tMs ?? Date.now();
    const dt = clamp(Number.isFinite(dtSec) && dtSec > 0 ? dtSec : 1 / 60, 1 / 240, 0.1);
    const speedCap = getSpeedCapMps();

    const mirroredHands = (rawFrame?.hands || []).map((h) =>
      applyMirrorAndHandedness(h, {
        selfieMirror: cfgMirror,
        sourceUsesRawCamera: cfgSourceUsesRawCamera,
      })
    );

    const smoothedList = filterBank.update({ tMs, hands: mirroredHands });
    const presentKeys = new Set();

    // Update calibration if running (using primary Right/first visible hand)
    if (calibrator.getState().active && smoothedList.length > 0) {
      const lm = smoothedList[0].landmarks21;
      const span = Math.hypot(lm[9].x - lm[0].x, lm[9].y - lm[0].y);
      calibrator.step(tMs, span);
    }

    const nearbyDynamics = cfgSnapAssist && physicsWorld
      ? (physicsWorld.debugSnapshot?.(null)?.bodies || [])
      : [];

    const creatureState = getCreatureState ? getCreatureState() : null;
    const cPos = creatureState?.position || null;

    for (const hand of smoothedList) {
      const slotKey = hand.slotKey;
      presentKeys.add(slotKey);

      const { gesture, metrics } = gestureClassifier.classify(slotKey, hand);
      let slot = activeSlots.get(slotKey);
      const isFistPressing = gesture === 'fist' && !slot?.heldBodyId && !slot?.heldCreature;
      const mapped = mapHandToWorld({
        hand,
        camera,
        depthMode: cfgDepthMode,
        handScale: cfgScale,
        planeOffsetM: rawFrame?.planeOffsetM ?? 0,
        calibratedSpan: calibrator.getState().calibratedSpan,
        snapAssist: cfgSnapAssist,
        hoverOverrideM: isFistPressing ? 0.14 : null,
        raycastFn: physicsWorld
          ? (o, d, maxD) => physicsWorld.raycast(o, d, maxD, { ignoreHand: true })
          : null,
        heightAtFn: heightAccess ? (x, z) => heightAccess.getHeight(x, z) : null,
        nearbyDynamicBodies: nearbyDynamics,
      });

      const isNew = !slot;
      if (!slot) {
        slot = {
          slotKey,
          gesture: 'idle',
          palmWorld: { ...mapped.palmWorld },
          pinchWorld: { ...mapped.pinchWorld },
          heldBodyId: null,
          heldCreature: false,
          grabOffset: null,
          nearBucket: null,
          touchedCreatureAt: -Infinity,
          lastTerrainPokeAt: -Infinity,
        };
        activeSlots.set(slotKey, slot);
        emitPercept('hand_appeared', { hand: slotKey });
        emitLifecycle({ type: 'hand_appeared', hand: slotKey });
      }

      // Apply speed cap to palm target delta so tracking spikes never catapult physics bodies
      if (!isNew) {
        const dx = mapped.palmWorld.x - slot.palmWorld.x;
        const dy = mapped.palmWorld.y - slot.palmWorld.y;
        const dz = mapped.palmWorld.z - slot.palmWorld.z;
        const dist = Math.hypot(dx, dy, dz);
        const maxStep = speedCap * dt;
        if (dist > maxStep && dist > 1e-6) {
          const r = maxStep / dist;
          const cx = slot.palmWorld.x + dx * r;
          const cy = slot.palmWorld.y + dy * r;
          const cz = slot.palmWorld.z + dz * r;
          const shiftX = cx - mapped.palmWorld.x;
          const shiftY = cy - mapped.palmWorld.y;
          const shiftZ = cz - mapped.palmWorld.z;
          mapped.palmWorld.x = cx;
          mapped.palmWorld.y = cy;
          mapped.palmWorld.z = cz;
          mapped.pinchWorld.x += shiftX;
          mapped.pinchWorld.y += shiftY;
          mapped.pinchWorld.z += shiftZ;
          for (let ji = 0; ji < mapped.jointsWorld.length; ji++) {
            mapped.jointsWorld[ji].x += shiftX;
            mapped.jointsWorld[ji].y += shiftY;
            mapped.jointsWorld[ji].z += shiftZ;
          }
          if (mapped.shadowRing) {
            const gh = heightAccess ? heightAccess.getHeight(cx, cz) : mapped.shadowRing.y - 0.03;
            mapped.shadowRing.x = cx;
            mapped.shadowRing.z = cz;
            mapped.shadowRing.y = gh + 0.03;
            mapped.shadowRing.distAbove = Math.max(0, cy - gh);
            mapped.shadowRing.kind = 'terrain';
          }
        }
      }

      slot.palmWorld = { ...mapped.palmWorld };
      slot.pinchWorld = { ...mapped.pinchWorld };
      filterBank.recordWorldSample(slotKey, tMs, mapped.palmWorld);

      // Update kinematic hand colliders (<= 11 parts <= 20 limit)
      if (physicsWorld) {
        const colliderParts = buildHandColliderParts(mapped, cfgScale);
        physicsWorld.ensureHandSlot(slotKey, colliderParts);
        physicsWorld.moveHandSlotParts(slotKey, colliderParts);
      }

      // Grab / Hold / Release state machine (dynamic bodies & H1c creature pinch-hold)
      const wantsGrab = gesture === 'pinch' || gesture === 'fist';
      if (wantsGrab && !slot.heldBodyId && !slot.heldCreature && !hand.held) {
        const grabbedId = tryGrabNearestBody(slotKey, slot, mapped, gesture);
        if (!grabbedId && gesture === 'pinch' && cPos) {
          const capDist = Math.hypot(
            mapped.pinchWorld.x - cPos.x,
            mapped.pinchWorld.y - (cPos.y + 0.85),
            mapped.pinchWorld.z - cPos.z
          );
          if (capDist <= Math.max(0.75, 0.75 * (cfgScale / 6))) {
            slot.heldCreature = true;
            emitPercept('hand_grabbed_creature', { hand: slotKey, distance_m: Number(capDist.toFixed(2)) });
            emitLifecycle({ type: 'hand_grabbed_creature', hand: slotKey });
          }
        }
      } else if (!wantsGrab) {
        if (slot.heldBodyId) {
          releaseHeldBody(slotKey, slot, tMs, 'gesture_release');
        }
        if (slot.heldCreature) {
          slot.heldCreature = false;
          emitPercept('hand_released_creature', { hand: slotKey, reason: 'gesture_release' });
          emitLifecycle({ type: 'hand_released_creature', hand: slotKey, reason: 'gesture_release' });
        }
      }

      if (slot.heldBodyId && physicsWorld) {
        const holdAnchor = gesture === 'pinch' ? mapped.pinchWorld : mapped.palmWorld;
        const off = slot.grabOffset || { x: 0, y: 0, z: 0 };
        const desiredPos = {
          x: holdAnchor.x + off.x,
          y: holdAnchor.y + off.y,
          z: holdAnchor.z + off.z,
        };
        if (heightAccess) {
          const tf = physicsWorld.getTransform(slot.heldBodyId);
          const halfY = tf?.halfExtents?.y ?? 0.25;
          const minY = heightAccess.getHeight(desiredPos.x, desiredPos.z) + halfY + 0.02;
          if (desiredPos.y < minY) desiredPos.y = minY;
        }
        physicsWorld.setNextKinematicTransform(slot.heldBodyId, desiredPos);
      }

      // H1c open-palm flatten / fist crater terrain poke
      if (!slot.heldBodyId && !slot.heldCreature && heightAccess && typeof onTerrainPoke === 'function') {
        if (gesture === 'open' || gesture === 'fist') {
          const gH = heightAccess.getHeight(mapped.palmWorld.x, mapped.palmWorld.z);
          if (mapped.palmWorld.y - gH <= 0.24 && tMs - slot.lastTerrainPokeAt >= 160) {
            slot.lastTerrainPokeAt = tMs;
            onTerrainPoke({
              hand: slotKey,
              mode: gesture === 'fist' ? 'crater' : 'flatten',
              x: mapped.palmWorld.x,
              z: mapped.palmWorld.z,
            });
          }
        }
      }

      // Bounded soft-contact push on open/point/idle hands + creature touch perception
      if (physicsWorld && !slot.heldBodyId) {
        const hits = physicsWorld.getHandIntersections?.(slotKey);
        if (hits?.dynamicIds?.length) {
          const handVel = filterBank.getFilteredVelocity(slotKey, tMs, getSpeedCapMps());
          const pushSpeed = handVel.speed;
          if (pushSpeed > 0.25) {
            const handVirtualMass = 36; // kg
            const maxStepImpulse = 42; // N·s cap per physics frame -> prevents catapulting
            for (const dynId of hits.dynamicIds) {
              const tf = physicsWorld.getTransform(dynId);
              if (!tf || tf.isCarried || tf.mass <= 0) continue;
              const relVx = handVel.x - tf.linvel.x;
              const relVy = clamp(handVel.y - tf.linvel.y, -2.5, 4.0);
              const relVz = handVel.z - tf.linvel.z;
              const relSpd = Math.hypot(relVx, relVy, relVz);
              if (relSpd < 0.15) continue;

              const reducedMass = (handVirtualMass * tf.mass) / (handVirtualMass + tf.mass);
              // Scale impulse smoothly by dt-weighted stiffness and clamp strictly
              const impMag = Math.min(maxStepImpulse, reducedMass * relSpd * 0.45);
              const s = impMag / relSpd;
              physicsWorld.applyImpulse(dynId, {
                x: relVx * s,
                y: Math.max(0, relVy * s * 0.35),
                z: relVz * s,
              });

              const postTf = physicsWorld.getTransform(dynId);
              if (postTf) {
                const postSpd = Math.hypot(postTf.linvel.x, postTf.linvel.y, postTf.linvel.z);
                if (postSpd > THROW_MAX_SPEED_MPS) {
                  const cs = THROW_MAX_SPEED_MPS / postSpd;
                  physicsWorld.setVelocity(dynId, {
                    x: postTf.linvel.x * cs,
                    y: postTf.linvel.y * cs,
                    z: postTf.linvel.z * cs,
                  });
                }
              }
            }
          }
        }
        if (hits?.creatureTouched && tMs - slot.touchedCreatureAt > 900) {
          slot.touchedCreatureAt = tMs;
          emitPercept('hand_touched_creature', { hand: slotKey, gesture });
        }
      }

      // Creature proximity bucket event
      if (cPos) {
        const distC = Math.hypot(
          mapped.palmWorld.x - cPos.x,
          mapped.palmWorld.y - (cPos.y + 0.85),
          mapped.palmWorld.z - cPos.z
        );
        const bucket = distanceBucketOf(distC);
        if (bucket !== slot.nearBucket) {
          slot.nearBucket = bucket;
          if (distC < 6.0) {
            emitPercept('hand_near_creature', {
              hand: slotKey,
              distance_m: Number(distC.toFixed(2)),
              bucket,
              gesture,
            });
          }
        }
      }

      slot.gesture = gesture;
      latestRenderedHands.set(slotKey, {
        ...mapped,
        gesture,
        metrics,
        heldBodyId: slot.heldBodyId,
        heldCreature: Boolean(slot.heldCreature),
        opacity: hand.opacity,
      });
    }

    clearMissingSlots(presentKeys, tMs);

    return {
      hands: Array.from(latestRenderedHands.values()),
      calibration: calibrator.getState(),
      speedCapMps: speedCap,
      throwCapMps: THROW_MAX_SPEED_MPS,
    };
  }

  function clearAll(tMs = Date.now()) {
    clearMissingSlots(new Set(), tMs);
    filterBank.reset();
    gestureClassifier.reset();
  }

  function getActivePinchTarget() {
    for (const h of latestRenderedHands.values()) {
      if (h.gesture === 'pinch' && !h.heldBodyId) {
        return { ...h.pinchWorld };
      }
    }
    return null;
  }

  function getPerceptionSummary() {
    const hands = [];
    for (const h of latestRenderedHands.values()) {
      hands.push({
        hand: h.handedness,
        gesture: h.gesture,
        holding: h.heldBodyId || null,
        pos: [
          Number(h.palmWorld.x.toFixed(2)),
          Number(h.palmWorld.y.toFixed(2)),
          Number(h.palmWorld.z.toFixed(2)),
        ],
      });
    }
    return {
      active_count: hands.length,
      hands,
      depth_mode: cfgDepthMode,
    };
  }

  function getHeldCreatureState() {
    for (const h of latestRenderedHands.values()) {
      if (h.heldCreature) {
        return {
          active: true,
          hand: h.slotKey || h.handedness,
          pinchWorld: { ...h.pinchWorld },
          palmWorld: { ...h.palmWorld },
        };
      }
    }
    return { active: false };
  }

  return {
    stepFrame,
    clearAll,
    getActivePinchTarget,
    getHeldCreatureState,
    getPerceptionSummary,
    getHands: () => Array.from(latestRenderedHands.values()),
    getSpeedCapMps,
    getThrowCapMps: () => THROW_MAX_SPEED_MPS,
    setHandScale: (v) => { cfgScale = clamp(Number(v) || 6, 1, 12); return cfgScale; },
    getHandScale: () => cfgScale,
    setDepthMode: (m) => { if (['surface', 'size', 'plane'].includes(m)) cfgDepthMode = m; return cfgDepthMode; },
    getDepthMode: () => cfgDepthMode,
    setSnapAssist: (v) => { cfgSnapAssist = Boolean(v); return cfgSnapAssist; },
    getSnapAssist: () => cfgSnapAssist,
    setSelfieMirror: (v) => { cfgMirror = Boolean(v); return cfgMirror; },
    getSelfieMirror: () => cfgMirror,
    setSourceUsesRawCamera: (v) => { cfgSourceUsesRawCamera = Boolean(v); },
    startCalibration: (tMs = Date.now()) => calibrator.start(tMs),
    getCalibrationState: () => calibrator.getState(),
    setCalibratedSpan: (v) => calibrator.setCalibratedSpan(v),
  };
}
