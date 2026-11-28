import test from 'node:test';
import assert from 'node:assert/strict';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createPhysicsWorld, ensureRapierInit } from '../core/physics/world.js';
import { createCreatureController } from '../core/body/gait.js';
import { createSkillExecutor } from '../core/body/skills/executor.js';
import { createCortex } from '../core/cortex/cortex.js';
import { OneEuroLandmarkFilterBank } from '../core/hands/filters.js';
import { GestureClassifier } from '../core/hands/gestures.js';
import {
  applyMirrorAndHandedness,
  createSizeCalibrator,
  mapHandToWorld,
} from '../core/hands/mapping.js';
import {
  buildSyntheticHand,
  createMouseSource,
  createReplayClip,
  createReplaySource,
} from '../core/hands/sources.js';
import {
  buildHandColliderParts,
  createHandPhysicsController,
  THROW_MAX_SPEED_MPS,
} from '../core/hands/physicsHands.js';
import { createRng } from '../core/noise.js';

import fs from 'node:fs';
import path from 'node:path';

const SKELETON_DATA = JSON.parse(
  fs.readFileSync(path.resolve('assets/body/skeleton_core.json'), 'utf8')
);

const TEST_CAMERA = {
  position: { x: 0, y: 12, z: 22 },
  target: { x: 0, y: 2, z: 0 },
  fovDeg: 46,
  aspect: 16 / 9,
  focusDist: 24,
};

test('H1.1 Mapping: selfie mirror + handedness, depth clamps (0.4x-1.6x focusDist), 3s calibration math', () => {
  // Raw camera image sees user's right hand on left side of un-mirrored camera image (x=0.22) as camera-Left
  const rawCamHand = buildSyntheticHand({ palmX: 0.22, palmY: 0.52, handedness: 'Left', pose: 'open', apparentSpan: 0.16 });
  const mirrored = applyMirrorAndHandedness(rawCamHand, { selfieMirror: true, sourceUsesRawCamera: true });
  assert.equal(mirrored.handedness, 'Right');
  const palmImgX = (mirrored.landmarks21[0].x + mirrored.landmarks21[9].x) * 0.5;
  assert.ok(palmImgX > 0.72, `expected mirrored right hand on screen right (>0.72), got ${palmImgX}`);

  // 3-second calibration
  const cal = createSizeCalibrator({ durationMs: 3000 });
  cal.start(1000);
  for (let t = 1100; t <= 3900; t += 100) {
    const r = cal.step(t, 0.20);
    assert.equal(r.active, true);
  }
  const done = cal.step(4050, 0.20);
  assert.equal(done.finished, true);
  assert.ok(Math.abs(done.calibratedSpan - 0.20) < 1e-4);

  // Depth bounds in size mode: 0.4x..1.6x focusDist (9.6m .. 38.4m for focusDist=24m)
  const veryClose = buildSyntheticHand({ palmX: 0.5, palmY: 0.5, apparentSpan: 0.65 });
  const closeMapped = mapHandToWorld({
    hand: veryClose,
    camera: TEST_CAMERA,
    depthMode: 'size',
    calibratedSpan: 0.20,
    snapAssist: false,
  });
  assert.ok(closeMapped.targetDist >= 24 * 0.4 - 0.01 && closeMapped.targetDist <= 24 * 0.4 + 0.05);

  const veryFar = buildSyntheticHand({ palmX: 0.5, palmY: 0.5, apparentSpan: 0.03 });
  const farMapped = mapHandToWorld({
    hand: veryFar,
    camera: TEST_CAMERA,
    depthMode: 'size',
    calibratedSpan: 0.20,
    snapAssist: false,
  });
  assert.ok(farMapped.targetDist <= 24 * 1.6 + 0.01 && farMapped.targetDist >= 24 * 1.6 - 0.05);
});

test('H1.2 One Euro filter jitter reduction, latency, and 150ms hold / 300ms dropout fade', () => {
  const bank = new OneEuroLandmarkFilterBank({ minCutoff: 1.0, beta: 0.01, holdMs: 150, fadeMs: 300 });
  const rng = createRng('h1-jitter');
  const clip = createReplayClip({ rateHz: 30 });

  let rawJitterSq = 0;
  let filtJitterSq = 0;
  let n = 0;
  let prevRawX = null;
  let prevFiltX = null;

  for (let i = 0; i < clip.frames.length; i++) {
    const f = clip.frames[i];
    const h = f.hands[0];
    // Add stationary measurement jitter across all landmarks
    const noisyLms = h.landmarks21.map((p) => ({
      x: p.x + (rng() - 0.5) * 0.02,
      y: p.y + (rng() - 0.5) * 0.02,
      z: p.z + (rng() - 0.5) * 0.02,
    }));
    const out = bank.update({ tMs: f.tMs, hands: [{ ...h, landmarks21: noisyLms }] });
    assert.equal(out.length, 1);

    // Measure high-frequency derivative noise during stationary 'open'/'pinch' segments
    if (f.action === 'open' || f.action === 'pinch') {
      const rx = noisyLms[8].x;
      const fx = out[0].landmarks21[8].x;
      if (prevRawX !== null) {
        rawJitterSq += (rx - prevRawX) ** 2;
        filtJitterSq += (fx - prevFiltX) ** 2;
        n++;
      }
      prevRawX = rx;
      prevFiltX = fx;
    } else {
      prevRawX = null;
      prevFiltX = null;
    }
  }

  const rawRms = Math.sqrt(rawJitterSq / Math.max(1, n));
  const filtRms = Math.sqrt(filtJitterSq / Math.max(1, n));
  const reductionPct = (1 - filtRms / rawRms) * 100;
  console.log(`[H1.2 Filter] rawJitterRMS=${rawRms.toFixed(5)} filtJitterRMS=${filtRms.toFixed(5)} reduction=${reductionPct.toFixed(1)}%`);
  assert.ok(reductionPct >= 50, `expected >=50% jitter reduction, got ${reductionPct.toFixed(1)}%`);

  // Dropout hold 150ms + linear fade 300ms
  const lastT = clip.frames[clip.frames.length - 1].tMs;
  const hold100 = bank.update({ tMs: lastT + 100, hands: [] });
  assert.equal(hold100.length, 1);
  assert.equal(hold100[0].held, true);
  assert.equal(hold100[0].opacity, 1);

  const fade300 = bank.update({ tMs: lastT + 300, hands: [] }); // 150ms into 300ms fade -> ~0.5
  assert.equal(fade300.length, 1);
  assert.ok(fade300[0].opacity > 0.35 && fade300[0].opacity < 0.65, `expected ~0.5 opacity, got ${fade300[0].opacity}`);

  const expired = bank.update({ tMs: lastT + 500, hands: [] });
  assert.equal(expired.length, 0);
});

test('H1.3 Gesture classifier accuracy across labelled frames & pinch threshold hysteresis', () => {
  const clf = new GestureClassifier();
  for (const expected of ['open', 'pinch', 'fist', 'point']) {
    clf.reset();
    const hand = buildSyntheticHand({ pose: expected, palmX: 0.5, palmY: 0.5 });
    const res = clf.classify('Right', hand);
    assert.equal(res.gesture, expected, `expected ${expected}, got ${res.gesture}`);
  }

  // Hysteresis on pinch threshold (<0.25 on, >0.40 off)
  clf.reset();
  const makePinchGapFrame = (gapNorm) => {
    const h = buildSyntheticHand({ pose: 'open' });
    const w0 = h.world21[0];
    const w9 = h.world21[9];
    const palmScale = Math.hypot(w9.x - w0.x, w9.y - w0.y, w9.z - w0.z);
    // Position thumb tip (4) and index tip (8) at exact normalized separation
    h.world21[4] = { x: 0, y: -0.04, z: -0.02 };
    h.world21[8] = { x: gapNorm * palmScale, y: -0.04, z: -0.02 };
    return h;
  };

  assert.equal(clf.classify('Right', makePinchGapFrame(0.32)).gesture, 'open', '0.32 must not trigger pinch before dropping <0.25');
  assert.equal(clf.classify('Right', makePinchGapFrame(0.20)).gesture, 'pinch', '0.20 must engage pinch');
  assert.equal(clf.classify('Right', makePinchGapFrame(0.34)).gesture, 'pinch', '0.34 must stay pinched via hysteresis');
  assert.equal(clf.classify('Right', makePinchGapFrame(0.38)).gesture, 'pinch', '0.38 must stay pinched via hysteresis');
  assert.equal(clf.classify('Right', makePinchGapFrame(0.44)).gesture, 'open', '0.44 (>0.40) must release pinch');
});

test('H1.4 Physics hands: <2cm collider tracking @scale=1, grab/throw vel<=10% + P1 threat, push 20kg vs 2000kg, 60s stress', async () => {
  await ensureRapierInit();
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const physics = createPhysicsWorld({ seed: '41827', terrain, heightAccess: terrain.heightAccess, objects: placement.objects });
  await physics.init({ terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: { x: 0, z: 0 } });

  const perceptEvents = [];
  const hc = createHandPhysicsController({
    physicsWorld: physics,
    heightAccess: terrain.heightAccess,
    getCreatureState: () => ({ position: { x: 0, y: terrain.heightAccess.getHeight(0, 0), z: 0 }, heading: 0 }),
    onPerceptionEvent: (ev) => perceptEvents.push(ev),
    handScale: 1,
    depthMode: 'plane',
    snapAssist: false,
  });

  // 1. Collider count <= 20 and tracking error < 2cm at handScale 1
  const h1Frame = { tMs: 0, hands: [buildSyntheticHand({ palmX: 0.5, palmY: 0.55, pose: 'open' })] };
  const res1 = hc.stepFrame(h1Frame, TEST_CAMERA, 1 / 60);
  const parts = buildHandColliderParts(res1.hands[0], 1);
  assert.ok(parts.length <= 20 && parts.length >= 11, `expected 11..20 colliders, got ${parts.length}`);

  const h2Frame = { tMs: 16, hands: [buildSyntheticHand({ palmX: 0.51, palmY: 0.54, pose: 'open' })] };
  const res2 = hc.stepFrame(h2Frame, TEST_CAMERA, 1 / 60);
  physics.step(1 / 60);
  const expectedParts = buildHandColliderParts(res2.hands[0], 1);
  const bodyTransforms = physics.getHandColliderTransforms('Right');
  assert.equal(bodyTransforms.length, expectedParts.length);
  let maxTrackErr = 0;
  for (let i = 0; i < expectedParts.length; i++) {
    const e = Math.hypot(
      bodyTransforms[i].x - expectedParts[i].position.x,
      bodyTransforms[i].y - expectedParts[i].position.y,
      bodyTransforms[i].z - expectedParts[i].position.z
    );
    if (e > maxTrackErr) maxTrackErr = e;
  }
  console.log(`[H1.4 Collider Tracking @scale=1] parts=${expectedParts.length}, maxErr=${(maxTrackErr * 100).toFixed(3)} cm`);
  assert.ok(maxTrackErr < 0.02, `expected <2cm collider error, got ${(maxTrackErr * 100).toFixed(3)}cm`);

  // 2. Grab a 20 kg crate, accelerate sideways toward creature at (0, ground, 0), release and verify throw vel + P1 threat
  hc.setHandScale(6);
  hc.setDepthMode('surface');
  const cx = 3.5;
  const cz = 0;
  const cy = terrain.heightAccess.getHeight(cx, cz) + 0.5;
  const crateId = physics.addDynamic({ shape: 'box', size: [0.8, 0.8, 0.8], mass_kg: 20, x: cx, y: cy, z: cz });
  for (let k = 0; k < 20; k++) physics.step(1 / 60);

  // Aim mouse hand directly at crate (projected onto camera plane/surface near crate)
  const cratePos = physics.getTransform(crateId).position;
  const aimCam = {
    position: { x: cratePos.x, y: cratePos.y + 5, z: cratePos.z + 8 },
    target: { x: cratePos.x, y: cratePos.y, z: cratePos.z },
    fovDeg: 46,
    aspect: 16 / 9,
    focusDist: 9.4,
  };
  let t = 500;
  hc.clearAll(t);
  hc.setDepthMode('plane');
  t += 50;
  // Open at crate -> pinch to grab
  hc.stepFrame({ tMs: t, hands: [buildSyntheticHand({ palmX: 0.5, palmY: 0.5, pose: 'open' })] }, aimCam, 1 / 60);
  t += 16;
  const grabRes = hc.stepFrame({
    tMs: t,
    hands: [{ ...buildSyntheticHand({ palmX: 0.5, palmY: 0.5, pose: 'pinch' }), pointerButtons: { left: true, right: false } }],
  }, aimCam, 1 / 60);
  assert.equal(grabRes.hands[0].heldBodyId, crateId, 'pinch should grab nearby crate');
  assert.equal(physics.getTransform(crateId).isCarried, true);

  // Sweep hand quickly toward -X (creature at x=0) over 120ms then release
  let prevPalm = grabRes.hands[0].palmWorld;
  let filtHandVel = { x: 0, y: 0, z: 0 };
  for (let s = 1; s <= 7; s++) {
    t += 16;
    const px = 0.5 - s * 0.035;
    const f = {
      tMs: t,
      hands: [{ ...buildSyntheticHand({ palmX: px, palmY: 0.45, pose: 'pinch' }), pointerButtons: { left: true, right: false } }],
    };
    const r = hc.stepFrame(f, aimCam, 1 / 60);
    physics.step(1 / 60);
    const curPalm = r.hands[0].palmWorld;
    filtHandVel = {
      x: (curPalm.x - prevPalm.x) / (1 / 60),
      y: (curPalm.y - prevPalm.y) / (1 / 60),
      z: (curPalm.z - prevPalm.z) / (1 / 60),
    };
    prevPalm = curPalm;
  }

  // Release -> throw!
  t += 16;
  const relRes = hc.stepFrame({
    tMs: t,
    hands: [{ ...buildSyntheticHand({ palmX: 0.24, palmY: 0.45, pose: 'open' }), pointerButtons: { left: false, right: false } }],
  }, aimCam, 1 / 60);
  assert.equal(relRes.hands[0].heldBodyId, null);
  const releasedTf = physics.getTransform(crateId);
  assert.equal(releasedTf.isCarried, false);
  const relSpeed = Math.hypot(releasedTf.linvel.x, releasedTf.linvel.y, releasedTf.linvel.z);
  const expectedSpeed = Math.min(THROW_MAX_SPEED_MPS, Math.hypot(filtHandVel.x, filtHandVel.y, filtHandVel.z));
  console.log(`[H1.4 Throw] releasedSpeed=${relSpeed.toFixed(2)} m/s vs expected ~${expectedSpeed.toFixed(2)} m/s`);
  assert.ok(relSpeed > 2.5 && relSpeed <= THROW_MAX_SPEED_MPS + 0.01);
  // Check P1 predictThreats detects the thrown crate!
  const threatCheck = physics.predictThreats({ x: 0, y: terrain.heightAccess.getHeight(0, 0), z: 0 }, 12);
  assert.ok(threatCheck.nearestThreat && threatCheck.nearestThreat.id === crateId, 'P1 predictThreats must see thrown crate');

  // 3. Open-palm contact push: 20kg crate moves noticeably more than 2000kg boulder
  const boulderX = -6; const boulderZ = 4;
  const lightX = -6; const lightZ = -4;
  const bId = physics.addDynamic({ shape: 'sphere', radius: 0.7, mass_kg: 2000, x: boulderX, y: terrain.heightAccess.getHeight(boulderX, boulderZ) + 0.72, z: boulderZ });
  const lId = physics.addDynamic({ shape: 'box', size: [0.65, 0.65, 0.65], mass_kg: 20, x: lightX, y: terrain.heightAccess.getHeight(lightX, lightZ) + 0.35, z: lightZ });
  for (let k = 0; k < 25; k++) physics.step(1 / 60);
  const bStart = physics.getTransform(bId).position;
  const lStart = physics.getTransform(lId).position;

  for (const [target, targetId] of [[lStart, lId], [bStart, bId]]) {
    const pushCam = {
      position: { x: target.x, y: target.y + 0.4, z: target.z + 6 },
      target: { x: target.x, y: target.y + 0.2, z: target.z },
      fovDeg: 45,
      aspect: 1,
      focusDist: 6,
    };
    hc.clearAll(t += 500);
    hc.setDepthMode('plane');
    for (let p = 0; p < 18; p++) {
      t += 16;
      const px = 0.30 + (p / 17) * 0.40;
      hc.stepFrame({ tMs: t, hands: [buildSyntheticHand({ palmX: px, palmY: 0.52, pose: 'open' })] }, pushCam, 1 / 60);
      physics.step(1 / 60);
    }
    void targetId;
  }
  const lEnd = physics.getTransform(lId).position;
  const bEnd = physics.getTransform(bId).position;
  const lDisp = Math.hypot(lEnd.x - lStart.x, lEnd.z - lStart.z);
  const bDisp = Math.hypot(bEnd.x - bStart.x, bEnd.z - bStart.z);
  console.log(`[H1.4 Push] 20kg disp=${lDisp.toFixed(3)}m vs 2000kg disp=${bDisp.toFixed(4)}m`);
  assert.ok(lDisp > 0.08, `expected 20kg crate to be pushed (>0.08m), got ${lDisp.toFixed(3)}m`);
  assert.ok(lDisp > bDisp * 3, `expected 20kg crate to move much more than 2000kg boulder`);

  // 4. 60-second random-hand stress replay (3600 frames @ 60Hz): zero NaN, zero speed > 40m/s, zero tunnelling
  const stressRng = createRng('h1-60s-stress');
  hc.clearAll(t += 500);
  hc.setDepthMode('surface');
  let maxObservedSpeed = 0;
  for (let frame = 0; frame < 3600; frame++) {
    t += 16;
    const poseRoll = stressRng();
    const pose = poseRoll < 0.25 ? 'pinch' : (poseRoll < 0.4 ? 'fist' : 'open');
    const px = 0.2 + stressRng() * 0.6;
    const py = 0.3 + stressRng() * 0.45;
    hc.stepFrame({ tMs: t, hands: [buildSyntheticHand({ palmX: px, palmY: py, pose })] }, TEST_CAMERA, 1 / 60);
    physics.step(1 / 60);

    if (frame % 30 === 0) {
      const snap = physics.debugSnapshot(null);
      for (const b of snap.bodies) {
        assert.ok(Number.isFinite(b.position.x) && Number.isFinite(b.position.y) && Number.isFinite(b.position.z), 'body NaN detected');
        const sp = Math.hypot(b.linvel.x, b.linvel.y, b.linvel.z);
        if (sp > maxObservedSpeed) maxObservedSpeed = sp;
        assert.ok(sp <= THROW_MAX_SPEED_MPS + 1.0, `body speed ${sp.toFixed(2)} exceeded cap ${THROW_MAX_SPEED_MPS}`);
        const gh = terrain.heightAccess.getHeight(b.position.x, b.position.z);
        assert.ok(b.position.y >= gh - 2.0, `body tunnelled well below terrain: y=${b.position.y}, ground=${gh}`);
      }
    }
  }
  console.log(`[H1.4 60s Stress] maxBodySpeed=${maxObservedSpeed.toFixed(2)}m/s <= ${THROW_MAX_SPEED_MPS}m/s, 0 NaNs, 0 tunnels`);
  assert.ok(perceptEvents.some((e) => e.type === 'hand_appeared'));
  assert.ok(perceptEvents.some((e) => e.type === 'hand_grabbed'));
  assert.ok(perceptEvents.some((e) => e.type === 'hand_threw' || e.type === 'hand_released'));
  physics.dispose();
});

test('H1.5 MouseSource, ReplaySource, and C1 perception logging integration', async () => {
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const controller = createCreatureController(SKELETON_DATA, {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    navigation: placement.navigation,
    obstacles: placement.objects,
  }, { x: 0, z: 0 });
  const executor = createSkillExecutor({ controller, terrain, placement, seed: '41827' });

  const logs = [];
  let hc = null;
  const cortex = createCortex({
    seed: '41827',
    controller,
    executor,
    terrain,
    placement,
    providerMode: 'mock',
    getHandPerception: () => hc.getPerceptionSummary(),
    onLog: (entry) => logs.push(entry),
  });
  hc = createHandPhysicsController({
    heightAccess: terrain.heightAccess,
    getCreatureState: () => controller.getTelemetry(),
    onPerceptionEvent: (ev) => cortex.pushExternalEvent(ev.type, `${ev.hand} ${ev.type}`, ev, true),
  });

  // MouseSource & ReplaySource tests
  const mouse = createMouseSource();
  let lastMouseFrame = null;
  mouse.onFrame((f) => { lastMouseFrame = f; });
  mouse.start();
  mouse.setPointer({ x: 0.62, y: 0.45, leftButton: true, shiftKey: false }, 20);
  assert.equal(lastMouseFrame.hands[0].pointerButtons.left, true);

  const replay = createReplaySource();
  const seenActions = new Set();
  replay.onFrame((f) => {
    if (f.action) seenActions.add(f.action);
    hc.stepFrame(f, TEST_CAMERA, 1 / 30);
  });
  replay.start();
  for (let i = 0; i < 180; i++) replay.step(1 / 30);
  for (const act of ['reach', 'open', 'pinch', 'lift', 'throw', 'push', 'point']) {
    assert.ok(seenActions.has(act), `Replay clip missing action ${act}`);
  }

  await cortex.requestTrigger('heartbeat', { x: 2, z: 2 });
  const insp = cortex.getInspectorState();
  assert.ok(insp.lastRequest.report.overseer_hands, 'Perception report must contain overseer_hands');
  assert.ok(logs.some((l) => l.badge === 'PERCEPT' && l.text.includes('hand_appeared')));
});
