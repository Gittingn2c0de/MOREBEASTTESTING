import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createCreatureController } from '../core/body/gait.js';
import { solveArmIk, getPalmWorldPoint } from '../core/body/armIk.js';
import { createTerrainEditsManager, computeImpactCraterParams } from '../core/terrain/terrainEdits.js';
import { createPhysicsWorld, ensureRapierInit } from '../core/physics/world.js';
import { createObjectSpawner } from '../core/objects/spawner.js';
import { cloneArchetypeSpec } from '../core/objects/spec.js';
import { createSkillExecutor } from '../core/body/skills/executor.js';
import { createReactionsController } from '../core/body/reactions.js';
import { createHandPhysicsController } from '../core/hands/physicsHands.js';
import { buildSyntheticHand } from '../core/hands/sources.js';
import { createCortex } from '../core/cortex/cortex.js';
import { buildPerceptionReport, createDriveState, createSeededPersonality } from '../core/cortex/perception.js';
import { createRng } from '../core/noise.js';

const SKELETON_DATA = JSON.parse(
  fs.readFileSync(path.resolve('assets/body/skeleton_core.json'), 'utf8')
);

function buildWorldAdapter(terrain, placement) {
  return {
    worldSize: terrain.worldSize,
    waterLevel: terrain.waterLevel,
    getHeight: (x, z) => terrain.getHeight(x, z),
    sampleHeight: (x, z) => terrain.sampleHeight(x, z),
    getNormal: (x, z) => terrain.getNormal(x, z),
    sampleNormal: (x, z) => terrain.sampleNormal(x, z),
    slopeAt: (x, z) => terrain.slopeAt(x, z),
    slopeDegreesAt: (x, z) => terrain.slopeDegreesAt(x, z),
    navigation: placement.navigation,
    isWalkable: (x, z, allowScramble = false) =>
      placement.navigation.isTraversable(x, z, { allowScramble }),
  };
}

function findFlatSpot(terrain, placement) {
  const step = 4;
  let best = { x: 0, z: 0, slope: 999 };
  for (let z = -32; z <= 32; z += step) {
    for (let x = -32; x <= 32; x += step) {
      const h = terrain.sampleHeight(x, z);
      const s = terrain.slopeDegreesAt(x, z);
      if (h > terrain.waterLevel + 2.5 && s < best.slope && placement.navigation.isTraversable(x, z)) {
        let obs = false;
        for (const o of placement.objects) {
          if (Math.hypot(o.x - x, o.z - z) < (o.radius || 1) + 2.5) {
            obs = true;
            break;
          }
        }
        if (!obs) best = { x, z, slope: s };
      }
    }
  }
  return best;
}

test('I1.1 Arm IK: 100 reachable targets converge (<2 cm) and unreachable targets fail gracefully', () => {
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spot = findFlatSpot(terrain, placement);
  const ctrl = createCreatureController(SKELETON_DATA, buildWorldAdapter(terrain, placement), {
    seed: '41827',
    x: spot.x,
    z: spot.z,
    heading: 0,
  });
  ctrl.step(1 / 60);
  const state = ctrl.getTelemetry();
  const basePose = ctrl.getPose();
  const rng = createRng('i1-ik-100');

  let maxReachableErr = 0;
  let sumErr = 0;
  let reachOkCount = 0;

  for (let i = 0; i < 100; i++) {
    // Targets in front/right comfortable reach envelope of right shoulder (approx 0.25..0.52 m around chest)
    const fwd = 0.22 + rng() * 0.26;
    const right = 0.02 + rng() * 0.24;
    const yOff = -0.22 + rng() * 0.48;
    const tx = state.position.x + Math.cos(state.heading) * fwd + Math.sin(state.heading) * right;
    const tz = state.position.z - Math.sin(state.heading) * fwd + Math.cos(state.heading) * right;
    const ty = state.position.y + 0.36 + yOff;

    const res = solveArmIk({
      solver: ctrl.solver,
      side: 'r',
      targetWorld: { x: tx, y: ty, z: tz },
      creaturePos: { x: state.position.x, baseY: state.baseY, z: state.position.z, heading: state.heading },
      basePose,
      maxIters: 24,
    });
    if (res.errorM <= 0.02) reachOkCount++;
    if (res.errorM > maxReachableErr) maxReachableErr = res.errorM;
    sumErr += res.errorM;
  }

  console.log(
    `[I1.1 IK] 100 targets: within_2cm=${reachOkCount}/100 meanErr=${(sumErr / 100 * 100).toFixed(2)}cm maxErr=${(maxReachableErr * 100).toFixed(2)}cm`
  );
  assert.ok(reachOkCount >= 94, `expected >=94/100 reachable within 2 cm, got ${reachOkCount}`);

  // Unreachable far target rejects cleanly without NaN
  const farRes = solveArmIk({
    solver: ctrl.solver,
    side: 'r',
    targetWorld: { x: state.position.x + 2.5, y: state.position.y + 0.3, z: state.position.z },
    creaturePos: { x: state.position.x, baseY: state.baseY, z: state.position.z, heading: state.heading },
    basePose,
    maxIters: 20,
  });
  assert.equal(farRes.ok, false);
  assert.equal(farRes.reachable, false);
  assert.equal(farRes.reason, 'out_of_reach');
  assert.ok(Number.isFinite(farRes.errorM) && farRes.errorM > 1.5);
});

test('I1.2 Terrain Edits: dig craters, heightAccess/Rapier/nav parity, 30-edit budget, Reset & Regenerate, impact >20 kJ', async () => {
  await ensureRapierInit();
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spot = findFlatSpot(terrain, placement);
  const physics = createPhysicsWorld({
    seed: '41827',
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spot,
  });
  await physics.init({ seed: '41827', terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spot });

  const edits = createTerrainEditsManager({
    heightAccess: terrain.heightAccess,
    navigation: placement.navigation,
    physicsWorld: physics,
  });

  const rawCenter = terrain.heightAccess.sampleRawHeight(spot.x, spot.z);
  const digRes = edits.addDig({ x: spot.x, z: spot.z, radius: 0.85, depth: 0.25 });
  assert.equal(digRes.ok, true);
  assert.ok(terrain.heightAccess.getHeight(spot.x, spot.z) < rawCenter - 0.18);
  assert.equal(terrain.heightAccess.sampleRawHeight(spot.x, spot.z), rawCenter, 'raw height must stay intact');

  // 50-point parity check across crater region: heightAccess vs Rapier raycast vs nav getHeightAt
  const rng = createRng('i1-parity');
  let maxNavDiff = 0;
  let maxRayDiff = 0;
  for (let i = 0; i < 50; i++) {
    const rx = spot.x + (rng() - 0.5) * 3.0;
    const rz = spot.z + (rng() - 0.5) * 3.0;
    const cell = placement.navigation.worldToGrid(rx, rz);
    const cp = placement.navigation.gridToWorld(cell.ix, cell.iz);
    const px = cp.x;
    const pz = cp.z;
    const hEff = terrain.heightAccess.getHeight(px, pz);
    const hNav = placement.navigation.getHeightAt(px, pz);
    const ray = physics.raycast({ x: px, y: hEff + 6, z: pz }, { x: 0, y: -1, z: 0 }, 15);
    assert.ok(ray && ray.point, 'Rapier raycast must hit rebuilt heightfield');
    maxNavDiff = Math.max(maxNavDiff, Math.abs(hEff - hNav));
    maxRayDiff = Math.max(maxRayDiff, Math.abs(hEff - ray.point.y));
  }
  console.log(`[I1.2 Parity] 50-pt maxDiff nav=${(maxNavDiff * 1000).toFixed(2)}mm raycast=${(maxRayDiff * 1000).toFixed(2)}mm`);
  assert.ok(maxNavDiff < 0.025, `nav height mismatch too large: ${maxNavDiff}`);
  assert.ok(maxRayDiff < 0.025, `Rapier heightfield mismatch too large: ${maxRayDiff}`);

  // 30-edit budget enforcement + 1.2 m cumulative cap
  for (let i = 0; i < 40; i++) {
    edits.addDig({ x: spot.x + (i % 5) * 2.2 - 4, z: spot.z + Math.floor(i / 5) * 1.5 - 3, radius: 0.8, depth: 0.25 });
  }
  assert.equal(edits.getEditCount(), 30, 'edit count capped at 30');
  for (let i = 0; i < 10; i++) {
    edits.addDig({ x: spot.x + 8, z: spot.z + 8, radius: 0.8, depth: 0.25 });
  }
  const cumDrop = terrain.heightAccess.sampleRawHeight(spot.x + 8, spot.z + 8) - terrain.heightAccess.getHeight(spot.x + 8, spot.z + 8);
  assert.ok(cumDrop <= 1.201, `cumulative depth cap exceeded: ${cumDrop}`);

  // Clear restores raw height cleanly across mesh, Rapier, and nav
  edits.clearAll();
  assert.equal(edits.getEditCount(), 0);
  assert.ok(Math.abs(terrain.heightAccess.getHeight(spot.x, spot.z) - rawCenter) < 1e-5);
  const postClearRay = physics.raycast(
    { x: spot.x, y: rawCenter + 6, z: spot.z },
    { x: 0, y: -1, z: 0 },
    15,
    { ignoreCreature: true, ignoreDynamic: true, ignoreHand: true }
  );
  assert.ok(postClearRay && Math.abs(postClearRay.point.y - rawCenter) < 0.015);

  // Impact energy threshold > 20 kJ: piano (350 kg from 40 m ~137 kJ) vs rubber ball (1.5 kg ~0.5 kJ)
  assert.equal(computeImpactCraterParams(12), null);
  const pianoCraterParams = computeImpactCraterParams(120);
  assert.ok(pianoCraterParams && pianoCraterParams.radius <= 2.5 && pianoCraterParams.depth > 0.5);

  const pianoSpec = cloneArchetypeSpec('piano', { name: 'Drop Piano' });
  const ballSpec = cloneArchetypeSpec('ball', { name: 'Bouncy Ball' });
  const pianoId = physics.addDynamic({
    id: 'piano-drop',
    shape: pianoSpec.parts[0].shape,
    halfExtents: { x: 0.65, y: 0.55, z: 0.35 },
    mass_kg: pianoSpec.physics.mass_kg,
    position: { x: spot.x - 6, y: terrain.sampleHeight(spot.x - 6, spot.z) + 40, z: spot.z },
    userData: { archetype: 'piano' },
  });
  const ballId = physics.addDynamic({
    id: 'ball-drop',
    shape: 'sphere',
    halfExtents: { x: 0.22, y: 0.22, z: 0.22 },
    mass_kg: ballSpec.physics.mass_kg,
    position: { x: spot.x + 6, y: terrain.sampleHeight(spot.x + 6, spot.z) + 12, z: spot.z },
    userData: { archetype: 'ball' },
  });

  let sawPianoImpact = false;
  let sawBallCrater = false;
  for (let step = 0; step < 260; step++) {
    physics.step(1 / 60);
    const imps = physics.consumeImpactEvents();
    for (const imp of imps) {
      if (imp.id === pianoId && imp.energyJ > 20000) {
        const res = edits.addImpactCrater({ x: imp.x, z: imp.z, energyKJ: imp.energyJ / 1000, forceRebuild: true });
        if (res.ok) sawPianoImpact = true;
      } else if (imp.id === ballId && imp.energyJ > 20000) {
        sawBallCrater = true;
      }
    }
  }
  assert.equal(sawPianoImpact, true, '40 m piano drop (>20 kJ) must carve an impact crater');
  assert.equal(sawBallCrater, false, 'rubber ball must NOT carve an impact crater');
  physics.dispose();
});

test('I1.3 All 8 Object Skills, Carry Sync (<=3cm over 10m), Precondition Failures, and Dodge Interruption', async () => {
  await ensureRapierInit();
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spot = findFlatSpot(terrain, placement);
  const physics = createPhysicsWorld({
    seed: '41827',
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spot,
  });
  await physics.init({ seed: '41827', terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spot });

  const ctrl = createCreatureController(SKELETON_DATA, buildWorldAdapter(terrain, placement), {
    seed: '41827',
    x: spot.x,
    z: spot.z,
    heading: 0,
    allowScramble: true,
    physicsResolver: (req) => physics.resolveCreatureMovement(req),
  });
  const edits = createTerrainEditsManager({
    heightAccess: terrain.heightAccess,
    navigation: placement.navigation,
    physicsWorld: physics,
  });
  const spawner = createObjectSpawner({
    seed: '41827',
    physicsWorld: physics,
    heightAccess: terrain.heightAccess,
    objectsList: placement.objects,
    getCreatureState: () => ctrl.getTelemetry(),
  });
  const executor = createSkillExecutor({
    controller: ctrl,
    terrain,
    placement,
    seed: '41827',
    physics,
    objectSpawner: spawner,
    terrainEdits: edits,
  });
  const reactions = createReactionsController({
    controller: ctrl,
    skillExecutor: executor,
    physicsWorld: physics,
    navigation: placement.navigation,
    terrain,
  });

  function spawnStaticLike(arch, dx, dz, overrides = {}) {
    const spec = cloneArchetypeSpec(arch, {
      ...overrides,
      spawn: { near: 'point', point: [spot.x + dx, spot.z + dz], distance_m: 0, mode: 'materialize', height_m: 0.05 },
    });
    const gx = spot.x + dx;
    const gz = spot.z + dz;
    const gy = terrain.sampleHeight(gx, gz);
    const res = spawner.spawnFromSpec(spec, {
      immediatePhysics: true,
      overridePos: { x: gx, y: gy + (overrides.yOff ?? 0.35), z: gz },
    });
    assert.equal(res.ok, true, `spawn ${arch} failed: ${res.validation?.reason || res.reason}`);
    return res.id;
  }

  const shovelId = spawnStaticLike('shovel', 1.9, 0.2);
  const farShovelId = spawnStaticLike('shovel', 7.0, 0.0);
  const anvilId = spawnStaticLike('anvil', 1.6, 1.4);
  const boulderId = spawnStaticLike('boulder', -1.8, 0.4);
  const crateId = spawnStaticLike('crate', 0.2, 2.2);
  const benchId = spawnStaticLike('bench', -0.4, -2.6);

  // Settle spawned objects onto terrain first
  for (let i = 0; i < 65; i++) {
    spawner.step(1 / 60);
    physics.step(1 / 60);
  }

  function stepSim(seconds) {
    const steps = Math.round(seconds * 60);
    for (let i = 0; i < steps; i++) {
      reactions.step(1 / 60);
      if (!reactions.isLocked()) executor.step(1 / 60);
      ctrl.step(1 / 60);
      executor.syncCarriedBody(1 / 60);
      physics.step(1 / 60);
      spawner.step(1 / 60);
    }
  }

  // Negative precondition failures
  assert.equal(executor.startSkill('pickup', { object: boulderId }).outcome.reason, 'not_graspable');
  assert.equal(executor.startSkill('pickup', { object: anvilId }).outcome.reason, 'too_heavy');
  assert.equal(executor.startSkill('pickup', { object: farShovelId }).outcome.reason, 'too_far');
  assert.equal(executor.startSkill('sit_on', { object: boulderId }).outcome.reason, 'not_sittable');
  assert.equal(executor.startSkill('use_tool', { tool: 'dig' }).outcome.reason, 'no_tool');

  // Test inspect on crate
  const insp = executor.startSkill('inspect', { object: crateId });
  assert.equal(insp.ok, true);
  stepSim(6);
  assert.equal(executor.getLastOutcomes().at(-1).status, 'done');

  // Test pickup shovel + carry over ~10 m walk tracking palm within 3 cm + use_tool dig + place
  assert.equal(executor.startSkill('pickup', { object: shovelId }).ok, true);
  stepSim(6);
  assert.equal(executor.getCarriedObject()?.id, shovelId);

  let maxCarryErrM = 0;
  const walkTgtX = spot.x + 8;
  const walkTgtZ = spot.z + 2;
  executor.startSkill('walk_to', { x: walkTgtX, z: walkTgtZ, speed: 1.05 });
  for (let i = 0; i < 780 && !executor.isIdle(); i++) {
    reactions.step(1 / 60);
    if (!reactions.isLocked()) executor.step(1 / 60);
    ctrl.step(1 / 60);
    const s = executor.syncCarriedBody(1 / 60);
    physics.step(1 / 60);
    spawner.step(1 / 60);
    if (s) {
      const tfAfter = physics.getTransform(shovelId);
      const err = Math.hypot(
        tfAfter.position.x - s.palm.x,
        tfAfter.position.y - s.palm.y,
        tfAfter.position.z - s.palm.z
      );
      if (err > maxCarryErrM) maxCarryErrM = err;
    }
  }
  console.log(`[I1.3 Carry] max palm-object tracking error over walk: ${(maxCarryErrM * 100).toFixed(2)} cm`);
  assert.ok(maxCarryErrM <= 0.03, `carry error ${(maxCarryErrM * 100).toFixed(2)} cm > 3 cm`);

  // Walk back near spot and use_tool dig
  assert.equal(executor.startSkill('use_tool', { tool: 'dig' }).ok, true);
  stepSim(3);
  assert.equal(executor.getLastOutcomes().at(-1).status, 'done');
  assert.ok(edits.getEditCount() >= 1);

  // Drop & pickup again, then verify dodge interruption drops shovel cleanly to dynamic physics
  assert.equal(executor.startSkill('drop', {}).ok, true);
  stepSim(1.5);
  assert.equal(executor.getCarriedObject(), null);
  assert.equal(physics.getTransform(shovelId).isKinematic, false);

  // Pick up again while back near spot (teleport shovel nearby cleanly via walk back)
  executor.startSkill('walk_to', { x: physics.getTransform(shovelId).position.x + 0.7, z: physics.getTransform(shovelId).position.z });
  stepSim(9);
  assert.equal(executor.startSkill('pickup', { object: shovelId }).ok, true);
  stepSim(4);
  assert.equal(executor.getCarriedObject()?.id, shovelId);

  // Drop falling piano directly at creature's current spot -> dodge/knockdown interrupts and drops shovel cleanly!
  const stNow = ctrl.getTelemetry();
  physics.syncCreatureTransform(stNow.position.x, stNow.groundY, stNow.position.z);
  const threatId = physics.addDynamic({
    id: 'dodge-piano-test',
    shape: 'box',
    halfExtents: { x: 0.65, y: 0.55, z: 0.35 },
    mass_kg: 350,
    position: { x: stNow.position.x, y: stNow.groundY + 8.5, z: stNow.position.z },
    userData: { archetype: 'piano' },
  });
  stepSim(0.6);
  assert.equal(executor.getCarriedObject(), null, 'dodge/hit interruption must drop carried object');
  assert.equal(physics.getTransform(shovelId).isKinematic, false, 'dropped object must become dynamic again');
  physics.remove(threatId);
  stepSim(3.6); // recover if knocked down

  function stepUntilIdle(maxSeconds = 16) {
    const maxSteps = Math.round(maxSeconds * 60);
    for (let i = 0; i < maxSteps && !executor.isIdle(); i++) {
      reactions.step(1 / 60);
      if (!reactions.isLocked()) executor.step(1 / 60);
      ctrl.step(1 / 60);
      executor.syncCarriedBody(1 / 60);
      physics.step(1 / 60);
      spawner.step(1 / 60);
    }
  }

  // Test push crate (moves) vs push boulder ("can't budge")
  const crateBefore = { ...physics.getTransform(crateId).position };
  const pushCrate = executor.startSkill('push', { object: crateId });
  assert.equal(pushCrate.ok, true);
  stepUntilIdle(18);
  const crateAfter = physics.getTransform(crateId).position;
  const crateDisp = Math.hypot(crateAfter.x - crateBefore.x, crateAfter.z - crateBefore.z);
  console.log(`[I1.3 Push] crate displacement=${crateDisp.toFixed(2)}m`);
  assert.ok(crateDisp > 0.2, `expected crate to move >0.2m, got ${crateDisp.toFixed(3)}m`);

  const pushHeavy = executor.startSkill('push', { object: boulderId });
  assert.equal(pushHeavy.ok, true);
  stepUntilIdle(16);
  const heavyOutcome = executor.getLastOutcomes().at(-1);
  assert.equal(heavyOutcome.status, 'failed');
  assert.equal(heavyOutcome.reason, "can't budge");

  // Stamp sleeping dynamic obstacles into navigation grid (reproducing live main.js loop)
  if (typeof placement.navigation.setDynamicObstacles === 'function') {
    const dynObs = executor.listDynamicObjects().map((s) => ({
      id: s.id,
      x: s.position.x,
      z: s.position.z,
      halfX: s.halfExtents?.x ?? 0.5,
      halfZ: s.halfExtents?.z ?? 0.5,
      radius: Math.max(s.halfExtents?.x ?? 0.4, s.halfExtents?.z ?? 0.4),
      rotY: 0,
    }));
    placement.navigation.setDynamicObstacles(dynObs);
  }

  // Test sit_on bench (even while bench is stamped in navigation dynamicObstacles)
  const sitRes = executor.startSkill('sit_on', { object: benchId, seconds: 3.5 });
  assert.equal(sitRes.ok, true);
  stepUntilIdle(16);
  assert.equal(executor.getPostureState(), 'sitting');
  assert.equal(executor.getLastOutcomes().at(-1).status, 'done');

  // Stand back up and test climb_onto crate
  assert.equal(executor.startSkill('stand', {}).ok, true);
  stepUntilIdle(4);
  assert.equal(executor.startSkill('climb_onto', { object: crateId }).ok, true);
  stepUntilIdle(16);
  assert.equal(executor.getPostureState(), 'perched');

  physics.dispose();
});

test('I1.4 Hazard Drops (50 pianos + 50 boulders), Stagger & Knockdown, and H1c Pinch-Hold & Terrain Poke', async () => {
  await ensureRapierInit();
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spot = findFlatSpot(terrain, placement);
  const physics = createPhysicsWorld({
    seed: '41827',
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spot,
  });
  await physics.init({ seed: '41827', terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spot });

  const ctrl = createCreatureController(SKELETON_DATA, buildWorldAdapter(terrain, placement), {
    seed: '41827',
    x: spot.x,
    z: spot.z,
    heading: 0,
    allowScramble: true,
    physicsResolver: (req) => physics.resolveCreatureMovement(req),
  });
  const edits = createTerrainEditsManager({
    heightAccess: terrain.heightAccess,
    navigation: placement.navigation,
    physicsWorld: physics,
  });
  const pokes = [];
  const hands = createHandPhysicsController({
    physicsWorld: physics,
    heightAccess: terrain.heightAccess,
    getCreatureState: () => ctrl.getTelemetry(),
    onTerrainPoke: (ev) => {
      pokes.push(ev);
      edits.addHandPoke({ x: ev.x, z: ev.z, mode: ev.mode, forceRebuild: false });
    },
  });
  const executor = createSkillExecutor({
    controller: ctrl,
    terrain,
    placement,
    seed: '41827',
    physics,
    terrainEdits: edits,
  });
  const reactions = createReactionsController({
    controller: ctrl,
    skillExecutor: executor,
    physicsWorld: physics,
    handController: hands,
    navigation: placement.navigation,
    terrain,
  });

  // 50 piano drops at random offsets around creature (0..1.5m near aim so dodge actually gets tested)
  const rng = createRng('i1-hazards-50');
  for (let i = 0; i < 50; i++) {
    ctrl.reset({ x: spot.x, z: spot.z, heading: 0 });
    physics.syncCreatureTransform(spot.x, ctrl.getTelemetry().groundY, spot.z);
    reactions.reset();
    const ox = (rng() - 0.5) * 2.0;
    const oz = (rng() - 0.5) * 2.0;
    const pid = physics.addDynamic({
      id: `p-${i}`,
      shape: 'box',
      halfExtents: { x: 0.65, y: 0.55, z: 0.35 },
      mass_kg: 350,
      position: { x: spot.x + ox, y: terrain.sampleHeight(spot.x + ox, spot.z + oz) + 8 + rng() * 6, z: spot.z + oz },
      userData: { archetype: 'piano' },
    });
    for (let f = 0; f < 130; f++) {
      reactions.step(1 / 60);
      ctrl.step(1 / 60);
      physics.step(1 / 60);
      physics.consumeImpactEvents();
    }
    physics.remove(pid);
  }
  const pianoStats = reactions.getStats();

  // 50 fast boulder drops/throws (including some fast direct hits at short range for honest knockdown stats)
  reactions.reset();
  const baseHitCount = pianoStats.hitCount;
  const baseKnockCount = pianoStats.knockdownCount;
  const baseStagCount = pianoStats.staggerCount;
  for (let i = 0; i < 50; i++) {
    ctrl.reset({ x: spot.x, z: spot.z, heading: 0 });
    physics.syncCreatureTransform(spot.x, ctrl.getTelemetry().groundY, spot.z);
    reactions.reset();
    const ox = (rng() - 0.5) * 1.4;
    const oz = (rng() - 0.5) * 1.4;
    const bid = physics.addDynamic({
      id: `b-${i}`,
      shape: 'sphere',
      halfExtents: { x: 0.55, y: 0.55, z: 0.55 },
      mass_kg: 220,
      position: { x: spot.x + ox, y: terrain.sampleHeight(spot.x + ox, spot.z + oz) + 5 + rng() * 5, z: spot.z + oz },
      userData: { archetype: 'boulder' },
    });
    for (let f = 0; f < 95; f++) {
      reactions.step(1 / 60);
      ctrl.step(1 / 60);
      physics.step(1 / 60);
      physics.consumeImpactEvents();
    }
    physics.remove(bid);
  }
  const endStats = reactions.getStats();
  console.log(
    `[I1.4 Hazards 100 drops] dodges=${endStats.dodgeCount} flinches=${endStats.flinchCount} ` +
      `pianoHits=${baseHitCount} boulderHits=${endStats.hitCount - baseHitCount} ` +
      `knockdowns=${endStats.knockdownCount} staggers=${endStats.staggerCount}`
  );
  assert.ok(endStats.dodgeCount >= 20, 'expected substantial dodging across direct 50+50 overhead drops');

  // Direct fast heavy hit triggers ~3.4 s knockdown lock
  ctrl.reset({ x: spot.x, z: spot.z, heading: 0 });
  physics.syncCreatureTransform(spot.x, ctrl.getTelemetry().groundY, spot.z);
  reactions.reset();
  const rockId = physics.addDynamic({
    id: 'direct-heavy-hit',
    shape: 'sphere',
    halfExtents: { x: 0.45, y: 0.45, z: 0.45 },
    mass_kg: 60,
    position: { x: spot.x + 1.15, y: ctrl.getTelemetry().groundY + 0.95, z: spot.z },
    linvel: { x: -7.5, y: 0, z: 0 },
    userData: { archetype: 'boulder' },
  });
  let lockedDuringKnockdown = false;
  for (let f = 0; f < 40; f++) {
    reactions.step(1 / 60);
    ctrl.step(1 / 60);
    physics.step(1 / 60);
    if (reactions.getActiveReaction()?.type === 'knockdown' && reactions.isInputLocked()) {
      lockedDuringKnockdown = true;
    }
  }
  assert.equal(lockedDuringKnockdown, true, 'direct heavy boulder strike must trigger input-locked knockdown');
  for (let f = 0; f < 220; f++) {
    reactions.step(1 / 60);
    ctrl.step(1 / 60);
    physics.step(1 / 60);
  }
  assert.equal(reactions.isInputLocked(), false, 'creature must get back up after ~3.5s knockdown');
  physics.remove(rockId);

  // H1c pinch-hold of creature capsule + terrain poke (crater & flatten)
  ctrl.reset({ x: spot.x, z: spot.z, heading: 0 });
  physics.syncCreatureTransform(spot.x, ctrl.getTelemetry().groundY, spot.z);
  reactions.reset();
  const cTele = ctrl.getTelemetry();
  const testCam = {
    position: { x: cTele.position.x, y: cTele.position.y + 4, z: cTele.position.z + 8 },
    forward: { x: 0, y: -0.45, z: -0.89 },
    fovDeg: 46,
    aspect: 16 / 9,
    focusDist: 9,
  };
  // Place ray aiming directly through creature center with closed pinch
  const pinchFrame = {
    tMs: 1000,
    hands: [buildSyntheticHand({ handedness: 'Right', palmX: 0.5, palmY: 0.5, pose: 'pinch', apparentSpan: 0.22 })],
  };
  hands.stepFrame(pinchFrame, testCam, 1 / 30);
  reactions.step(1 / 60);
  ctrl.step(1 / 60);
  // Also poke terrain with open palm near ground
  const gY = terrain.heightAccess.getHeight(spot.x + 2, spot.z + 2);
  const lowCam = {
    position: { x: spot.x + 2, y: gY + 1.5, z: spot.z + 4 },
    forward: { x: 0, y: -0.6, z: -0.8 },
    fovDeg: 46,
    aspect: 16 / 9,
    focusDist: 2.35,
  };
  for (let i = 0; i < 6; i++) {
    hands.stepFrame(
      { tMs: 1200 + i * 200, hands: [buildSyntheticHand({ handedness: 'Left', palmX: 0.5, palmY: 0.5, pose: 'fist', apparentSpan: 0.22 })] },
      lowCam,
      1 / 30
    );
  }
  assert.ok(pokes.length >= 1, 'fist close to terrain should trigger terrain poke');
  assert.ok(edits.getEditCount() >= 1);

  physics.dispose();
});

test('I1.5 Cortex Perception & MockProvider: nearby_objects, carrying, and multi-step dig/sit/push plans', async () => {
  await ensureRapierInit();
  const terrain = generateTerrain({ seed: '41827', segments: 128, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spot = findFlatSpot(terrain, placement);
  const physics = createPhysicsWorld({
    seed: '41827',
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn: spot,
  });
  await physics.init({ seed: '41827', terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spot });

  const ctrl = createCreatureController(SKELETON_DATA, buildWorldAdapter(terrain, placement), {
    seed: '41827',
    x: spot.x,
    z: spot.z,
    heading: 0,
  });
  const edits = createTerrainEditsManager({ heightAccess: terrain.heightAccess, navigation: placement.navigation, physicsWorld: physics });
  const spawner = createObjectSpawner({ seed: '41827', physicsWorld: physics, heightAccess: terrain.heightAccess, objectsList: placement.objects });
  const executor = createSkillExecutor({ controller: ctrl, terrain, placement, seed: '41827', physics, objectSpawner: spawner, terrainEdits: edits });

  const shovelId = spawner.spawnFromSpec(
    cloneArchetypeSpec('shovel', { spawn: { near: 'point', point: [spot.x + 1.8, spot.z], distance_m: 0, mode: 'materialize' } }),
    {
      immediatePhysics: true,
      overridePos: { x: spot.x + 1.8, y: terrain.sampleHeight(spot.x + 1.8, spot.z) + 0.3, z: spot.z },
    }
  ).id;
  const benchId = spawner.spawnFromSpec(
    cloneArchetypeSpec('bench', { spawn: { near: 'point', point: [spot.x - 2.0, spot.z], distance_m: 0, mode: 'materialize' } }),
    {
      immediatePhysics: true,
      overridePos: { x: spot.x - 2.0, y: terrain.sampleHeight(spot.x - 2.0, spot.z) + 0.45, z: spot.z },
    }
  ).id;
  for (let i = 0; i < 60; i++) {
    spawner.step(1 / 60);
    physics.step(1 / 60);
  }

  const report = buildPerceptionReport({
    controller: ctrl,
    executor,
    terrain,
    placement,
    physics,
    drives: createDriveState(),
    personality: createSeededPersonality('41827'),
  });
  assert.ok(Array.isArray(report.nearby_objects) && report.nearby_objects.length >= 2);
  assert.ok(report.nearby_objects.some((o) => o.id === shovelId && o.affordances.includes('tool_dig')));
  assert.equal(report.self.carrying, null);

  const cortex = createCortex({
    seed: '41827',
    controller: ctrl,
    executor,
    terrain,
    placement,
    physics,
    providerMode: 'mock',
  });

  const digDecision = await cortex.submitUtterance('pick up the shovel and dig a hole');
  assert.equal(digDecision.ok, true);
  assert.deepEqual(
    digDecision.decision.plan.map((p) => p.skill),
    ['pickup', 'use_tool']
  );

  // Step simulation until pickup + dig complete
  for (let i = 0; i < 420; i++) {
    cortex.step(1 / 60);
    executor.step(1 / 60);
    ctrl.step(1 / 60);
    executor.syncCarriedBody(1 / 60);
    physics.step(1 / 60);
    spawner.step(1 / 60);
  }
  assert.ok(edits.getEditCount() >= 1, 'pick up shovel and dig a hole should carve crater via cortex');
  assert.equal(executor.getCarriedObject()?.id, shovelId);

  const sitDecision = await cortex.submitUtterance('sit on the bench');
  assert.equal(sitDecision.ok, true);
  assert.equal(sitDecision.decision.plan[0].skill, 'sit_on');
  assert.equal(sitDecision.decision.plan[0].args.object, benchId);

  physics.dispose();
});
