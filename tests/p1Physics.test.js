import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createRng, hashSeed } from '../core/noise.js';
import { createCreatureController } from '../core/body/gait.js';
import { createCuriosityGoalPlanner } from '../core/navigation/goalSelector.js';
import { computeCreatureSensors } from '../core/brain/sensors.js';
import { buildPerceptionReport, createDriveState, createSeededPersonality } from '../core/cortex/perception.js';
import { createPhysicsWorld, FIXED_DT, WATER_DENSITY } from '../core/physics/world.js';

const SKELETON_PATH = path.resolve('assets/body/skeleton_core.json');
function loadSkeleton() {
  return JSON.parse(fs.readFileSync(SKELETON_PATH, 'utf8'));
}

function makeWorldAdapter(terrain, placement) {
  return {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    navigation: placement.navigation,
    obstacles: placement.objects,
    allowScramble: true,
  };
}

test('P1.1 Heightfield raycast matches heightAccess.getHeight within 5 mm (200 pts x 3 seeds) & mismatch report', async () => {
  const seeds = ['41827', 'alpha-77', '90210'];
  let maxErr = 0;
  let sumErr = 0;
  let samples = 0;

  for (const seed of seeds) {
    const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
    const placement = generatePlacement(terrain);
    const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects });
    await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects });

    const rng = createRng(hashSeed(`${seed}:p1-hf-check`));
    for (let i = 0; i < 200; i++) {
      const x = (rng() - 0.5) * 240;
      const z = (rng() - 0.5) * 240;
      const hExpected = terrain.heightAccess.getHeight(x, z);
      const hit = pw.raycast({ x, y: 100, z }, { x: 0, y: -1, z: 0 }, 200, {
        ignoreStatic: true,
        ignoreDynamic: true,
        ignoreCreature: true,
      });
      assert.ok(hit, `Expected heightfield hit at (${x.toFixed(2)}, ${z.toFixed(2)}) for seed ${seed}`);
      const err = Math.abs(hit.point.y - hExpected);
      if (err > maxErr) maxErr = err;
      sumErr += err;
      samples++;
    }

    // Verify watchpost +Z doorway allows a ray straight through the open door threshold
    const structure = placement.objects.find((o) => o.type === 'structure');
    assert.ok(structure, 'Expected watchpost structure');
    const cosY = Math.cos(structure.rotation);
    const sinY = Math.sin(structure.rotation);
    // Local +Z doorway direction in world XZ (rotation around Y)
    const dirX = sinY;
    const dirZ = cosY;
    const origin = {
      x: structure.x + dirX * 3.5,
      y: structure.y + 1.2,
      z: structure.z + dirZ * 3.5,
    };
    const doorRay = pw.raycast(origin, { x: -dirX, y: 0, z: -dirZ }, 8.0, {
      ignoreTerrain: true,
      ignoreDynamic: true,
      ignoreCreature: true,
    });
    assert.ok(doorRay, 'Expected ray entering watchpost doorway to hit opposite inner back wall');
    assert.ok(
      doorRay.toi > 4.2,
      `Doorway should be open (hit back wall at toi=${doorRay.toi.toFixed(2)}m, not front pier at ~1.7m)`
    );

    if (seed === '41827') {
      const rep = pw.getColliderMismatchReport();
      console.log('# P1 static collider vs nav-circle mismatch report (seed 41827):', JSON.stringify(rep));
      assert.ok(rep.rock.count >= 6);
      assert.ok(rep.tree.count >= 8);
      assert.ok(rep.structure.count === 1);
      assert.ok(rep.landmark.count === 1);
    }

    pw.dispose();
  }

  const meanErr = sumErr / samples;
  console.log(`# P1 heightfield vs raycast (${samples} points / 3 seeds): maxErr=${(maxErr * 1000).toFixed(4)} mm, meanErr=${(meanErr * 1000).toFixed(4)} mm`);
  assert.ok(maxErr <= 0.005, `Expected max heightfield error <= 5 mm, got ${(maxErr * 1000).toFixed(3)} mm`);
});

test('P1.2 Sphere and box dropped from 30 m at 20 random walkable points settle (< 2 cm err, 0 tunnelling, sleep)', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const rng = createRng(hashSeed(`${seed}:p1-drop20`));

  // Sample 20 gentle walkable points away from static objects in a single fast scan
  const nav = placement.navigation;
  const centerSeed = nav.findNearestWalkable(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z, 40);
  const region = nav.reachableRegion(centerSeed, { allowScramble: false });
  const pool = [];
  for (let idx = 0; idx < nav.totalCells; idx++) {
    if (!region.cells[idx]) continue;
    const ix = idx % nav.cols;
    const iz = (idx - ix) / nav.cols;
    const pt = nav.gridToWorld(ix, iz);
    if (Math.hypot(pt.x - centerSeed.x, pt.z - centerSeed.z) > 105) continue;
    if (!nav.isPointStrictlyWalkable(pt.x, pt.z, false)) continue;
    const checkSlopes = [
      terrain.slopeDegreesAt(pt.x - 0.65, pt.z),
      terrain.slopeDegreesAt(pt.x + 0.65, pt.z),
      terrain.slopeDegreesAt(pt.x - 1.8, pt.z),
      terrain.slopeDegreesAt(pt.x + 1.8, pt.z),
      terrain.slopeDegreesAt(pt.x, pt.z - 1.8),
      terrain.slopeDegreesAt(pt.x, pt.z + 1.8),
    ];
    if (Math.max(...checkSlopes) > 3.8) continue;
    let clear = true;
    for (const o of placement.objects) {
      if (Math.hypot(pt.x - o.x, pt.z - o.z) < o.radius + 3.0) {
        clear = false;
        break;
      }
    }
    if (clear) pool.push(pt);
  }
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = pool[i];
    pool[i] = pool[j];
    pool[j] = tmp;
  }
  const points = [];
  for (const pt of pool) {
    if (points.some((p) => Math.hypot(p.x - pt.x, p.z - pt.z) < 3.4)) continue;
    points.push(pt);
    if (points.length >= 20) break;
  }
  assert.equal(points.length, 20, 'Expected 20 spaced gentle test points');

  const pw = createPhysicsWorld({
    seed,
    terrain,
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    maxDynamicBodies: 40,
  });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects });

  const sphereIds = [];
  const boxIds = [];
  for (let i = 0; i < 20; i++) {
    const pt = points[i];
    const hL = terrain.heightAccess.getHeight(pt.x - 0.65, pt.z);
    const hR = terrain.heightAccess.getHeight(pt.x + 0.65, pt.z);
    // Offset sphere & box laterally by 1.3m so they drop side by side at each of the 20 sites
    sphereIds.push(
      pw.addDynamic({
        shape: 'sphere',
        radius: 0.35,
        density: 900,
        x: pt.x - 0.65,
        y: hL + 30.0,
        z: pt.z,
        friction: 0.85,
        restitution: 0.04,
        linearDamping: 0.45,
        angularDamping: 14.0,
      })
    );
    boxIds.push(
      pw.addDynamic({
        shape: 'box',
        size: [0.6, 0.6, 0.6],
        density: 900,
        x: pt.x + 0.65,
        y: hR + 30.0,
        z: pt.z,
        friction: 0.85,
        restitution: 0.04,
        linearDamping: 0.2,
        angularDamping: 1.5,
      })
    );
  }

  let maxSleepTimeSec = 0;
  let allSleeping = false;
  const maxSteps = 20 * 60; // 20 s budget
  for (let s = 1; s <= maxSteps; s++) {
    pw.step(FIXED_DT);
    let asleepCount = 0;
    for (const id of [...sphereIds, ...boxIds]) {
      const tr = pw.getTransform(id);
      const gh = terrain.heightAccess.getHeight(tr.position.x, tr.position.z);
      assert.ok(
        tr.position.y >= gh - 0.05,
        `Body ${id} tunnelled below terrain: y=${tr.position.y.toFixed(3)} vs ground=${gh.toFixed(3)}`
      );
      if (tr.sleeping) asleepCount++;
    }
    if (asleepCount === 40) {
      maxSleepTimeSec = s * FIXED_DT;
      allSleeping = true;
      break;
    }
  }

  assert.ok(allSleeping, 'Expected all 40 bodies dropped from 30 m to go to sleep within 20 s');

  let maxRestErr = 0;
  for (let i = 0; i < 20; i++) {
    const sTr = pw.getTransform(sphereIds[i]);
    const sGround = terrain.heightAccess.getHeight(sTr.position.x, sTr.position.z);
    const sBottom = sTr.position.y - 0.35;
    const sErr = Math.abs(sBottom - sGround);
    if (sErr > maxRestErr) maxRestErr = sErr;
    assert.ok(sErr < 0.02, `Sphere #${i} resting error ${(sErr * 100).toFixed(2)} cm >= 2 cm`);

    const bTr = pw.getTransform(boxIds[i]);
    const bGround = terrain.heightAccess.getHeight(bTr.position.x, bTr.position.z);
    const bBottom = bTr.position.y - 0.3;
    const bErr = Math.abs(bBottom - bGround);
    if (bErr > maxRestErr) maxRestErr = bErr;
    assert.ok(bErr < 0.02, `Box #${i} resting error ${(bErr * 100).toFixed(2)} cm >= 2 cm`);
  }

  console.log(`# P1 30m drop (20 spheres + 20 boxes): maxRestErr=${(maxRestErr * 1000).toFixed(3)} mm, allSleepingAt=${maxSleepTimeSec.toFixed(2)} s`);
  pw.dispose();
});

test('P1.3 Slope friction angle threshold: stays below atan(mu) and slides above atan(mu)', async () => {
  const seed = '41827';
  const mu = 0.6;
  const expectedDeg = (Math.atan(mu) * 180) / Math.PI; // 30.96 deg

  // Sweep slope angles around expected threshold on deterministic inclined ramp plates
  const pw = createPhysicsWorld({ seed, terrainFriction: mu });
  await pw.init({ seed });

  const angles = [24, 28, 30, 32, 34, 38];
  const displacements = {};

  for (let i = 0; i < angles.length; i++) {
    const deg = angles[i];
    const xOffset = i * 8;
    const rampId = `ramp-${deg}`;
    pw.addStatic({
      id: rampId,
      shape: 'box',
      size: [5, 0.2, 6],
      position: [xOffset, 2.0, 0],
      rot_deg: [deg, 0, 0],
      friction: mu,
      frictionCombineRule: 0, // Average (mu+mu)/2 = 0.6
      restitution: 0.0,
    });
    const rad = (deg * Math.PI) / 180;
    const boxHalfY = 0.25;
    // Place box cleanly flush along ramp normal (+Y rotated by +deg around X)
    const boxId = `slider-${deg}`;
    pw.addDynamic({
      id: boxId,
      shape: 'box',
      size: [0.5, 0.5, 0.5],
      density: 600,
      position: [xOffset, 2.0 + (0.1 + boxHalfY + 0.005) * Math.cos(rad), (0.1 + boxHalfY + 0.005) * Math.sin(rad)],
      rot_deg: [deg, 0, 0],
      friction: mu,
      frictionCombineRule: 0,
      restitution: 0.0,
    });
  }

  const startPos = {};
  for (const deg of angles) {
    startPos[deg] = pw.getTransform(`slider-${deg}`).position;
  }

  for (let s = 0; s < 150; s++) {
    pw.step(FIXED_DT);
  }

  for (const deg of angles) {
    const p = pw.getTransform(`slider-${deg}`).position;
    const d = Math.hypot(p.x - startPos[deg].x, p.y - startPos[deg].y, p.z - startPos[deg].z);
    displacements[deg] = Number(d.toFixed(4));
  }

  console.log(`# P1 friction threshold sweep (mu=${mu}, expected=${expectedDeg.toFixed(2)} deg): displacements(m)=`, JSON.stringify(displacements));

  assert.ok(displacements[24] < 0.05, `Expected 24 deg < ${expectedDeg.toFixed(1)} deg to stay (got ${displacements[24]} m)`);
  assert.ok(displacements[28] < 0.08, `Expected 28 deg < ${expectedDeg.toFixed(1)} deg to stay (got ${displacements[28]} m)`);
  assert.ok(displacements[34] > 0.35, `Expected 34 deg > ${expectedDeg.toFixed(1)} deg to slide (got ${displacements[34]} m)`);
  assert.ok(displacements[38] > 0.85, `Expected 38 deg > ${expectedDeg.toFixed(1)} deg to slide (got ${displacements[38]} m)`);

  pw.dispose();
});

test('P1.4 Buoyancy and viscous water drag: wood (<1000) floats vs rock (>1000) sinks to seabed', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess });

  // Deep offshore corner (-110, -110) has seabed near -6.5 m
  const seaH = terrain.heightAccess.getHeight(-110, -110);
  assert.ok(seaH < -2.5, `Expected deep water at (-110, -110), got ${seaH}`);

  const woodDensity = 500; // Expect ~50% submerged -> center near y = 0.0 m
  const woodId = pw.addDynamic({
    shape: 'box',
    size: [0.8, 0.8, 0.8],
    density: woodDensity,
    x: -110,
    y: 1.5,
    z: -110,
  });

  const rockDensity = 2400; // > 1000 -> sinks cleanly to seabed
  const rockId = pw.addDynamic({
    shape: 'box',
    size: [0.8, 0.8, 0.8],
    density: rockDensity,
    x: -106,
    y: 1.5,
    z: -110,
  });

  for (let s = 0; s < 14 * 60; s++) {
    pw.step(FIXED_DT);
  }

  const woodTr = pw.getTransform(woodId);
  const rockTr = pw.getTransform(rockId);
  const expectedWoodCenterY = 0 + 0.4 * (1 - 2 * (woodDensity / WATER_DENSITY)); // ~0.0 m

  console.log(
    `# P1 buoyancy: woodCenterY=${woodTr.position.y.toFixed(3)}m (expected ~${expectedWoodCenterY.toFixed(3)}m, sleeping=${woodTr.sleeping}), rockBottomY=${(rockTr.position.y - 0.4).toFixed(3)}m vs seabed=${terrain.heightAccess.getHeight(-106, -110).toFixed(3)}m`
  );

  assert.ok(
    Math.abs(woodTr.position.y - expectedWoodCenterY) < 0.08,
    `Wood should float near expected waterline ${expectedWoodCenterY}m, got ${woodTr.position.y.toFixed(3)}m`
  );
  const rockBottom = rockTr.position.y - 0.4;
  const rockSeabed = terrain.heightAccess.getHeight(rockTr.position.x, rockTr.position.z);
  assert.ok(
    Math.abs(rockBottom - rockSeabed) < 0.04,
    `Rock should sink to seabed (${rockSeabed.toFixed(2)}m), got bottom=${rockBottom.toFixed(2)}m`
  );

  pw.dispose();
});

test('P1.5 Creature KCC capsule: blocked by heavy crate, pushes light crate, autosteps 0.2m curb, cannot enter rock', async () => {
  const seed = '41827';
  const skeleton = loadSkeleton();
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const worldAdapter = makeWorldAdapter(terrain, placement);

  // Find clear gentle meadow patch with >= 6 m obstacle clearance along +X
  const mc = terrain.features.meadowCenter;
  let spawn = placement.pathEndpoints?.start ?? { x: mc.x, z: mc.z };
  for (let r = 0; r <= 24; r += 2) {
    let found = false;
    for (let a = 0; a < 12; a++) {
      const x = mc.x + Math.cos((a / 12) * Math.PI * 2) * r;
      const z = mc.z + Math.sin((a / 12) * Math.PI * 2) * r;
      if (!placement.navigation.isWalkable(x, z) || !placement.navigation.isWalkable(x + 3.5, z)) continue;
      const minGap = Math.min(...placement.objects.map((o) => Math.hypot(x - o.x, z - o.z) - (o.radius ?? 0)));
      if (minGap >= 5.5 && terrain.slopeDegreesAt(x, z) < 10) {
        spawn = { x, z };
        found = true;
        break;
      }
    }
    if (found) break;
  }
  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spawn });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spawn });

  const ctrl = createCreatureController(skeleton, worldAdapter, {
    seed,
    x: spawn.x,
    z: spawn.z,
    heading: 0, // facing +X
    physicsResolver: (req) => pw.resolveCreatureMovement(req),
  });

  // Helper to clear dynamic bodies between sub-checks
  const groundAt = (x, z) => terrain.heightAccess.getHeight(x, z);

  // 5a. Heavy crate (1500 kg) 1.5 m ahead along +X
  const heavyId = pw.addDynamic({
    shape: 'box',
    size: [1.0, 1.0, 1.2],
    mass_kg: 1500,
    x: spawn.x + 1.5,
    y: groundAt(spawn.x + 1.5, spawn.z) + 0.51,
    z: spawn.z,
  });
  ctrl.setCommand({ speed: 1.2, turnRate: 0, stop: false });
  for (let i = 0; i < 150; i++) {
    ctrl.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  const tAfterHeavy = ctrl.getTelemetry();
  const heavyTr = pw.getTransform(heavyId);
  assert.equal(tAfterHeavy.blocked, true, 'Creature should be blocked by 1500 kg heavy crate');
  assert.ok(tAfterHeavy.position.x < heavyTr.position.x - 0.55, 'Creature must stay outside heavy crate');

  // 5b. Light crate (10 kg) pushed cleanly
  pw.reset(spawn);
  ctrl.reset({ x: spawn.x, z: spawn.z, heading: 0, speed: 0 });
  const lightStartX = spawn.x + 1.4;
  const lightId = pw.addDynamic({
    shape: 'box',
    size: [0.7, 0.7, 0.7],
    mass_kg: 10,
    friction: 0.3,
    x: lightStartX,
    y: groundAt(lightStartX, spawn.z) + 0.36,
    z: spawn.z,
  });
  // Settle crate 15 frames first
  for (let i = 0; i < 15; i++) pw.step(FIXED_DT);
  ctrl.setCommand({ speed: 1.2, turnRate: 0, stop: false });
  for (let i = 0; i < 150; i++) {
    ctrl.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  const lightEnd = pw.getTransform(lightId).position;
  const pushDist = lightEnd.x - lightStartX;
  console.log(`# P1 KCC push light 10kg crate dist=${pushDist.toFixed(3)} m`);
  assert.ok(pushDist > 0.35, `Creature should push light 10kg crate forward (moved ${pushDist.toFixed(3)} m)`);

  // 5c. Autostep over 0.20 m low static threshold/box
  pw.reset(spawn);
  ctrl.reset({ x: spawn.x, z: spawn.z, heading: 0, speed: 0 });
  const curbId = pw.addStatic({
    id: 'low-curb-02m',
    shape: 'box',
    size: [0.8, 0.2, 2.0],
    position: [spawn.x + 1.2, groundAt(spawn.x + 1.2, spawn.z) + 0.1, spawn.z],
  });
  ctrl.setCommand({ speed: 1.1, turnRate: 0, stop: false });
  for (let i = 0; i < 180; i++) {
    ctrl.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  const tAfterCurb = ctrl.getTelemetry();
  assert.equal(tAfterCurb.blocked, false, 'Creature should not be blocked by 0.20 m curb (autostep <= 0.3 m)');
  assert.ok(tAfterCurb.position.x > spawn.x + 1.8, `Expected creature to step over 0.2m box to x > ${(spawn.x + 1.8).toFixed(2)}, got ${tAfterCurb.position.x.toFixed(2)}`);
  pw.remove(curbId);

  // 5d. Static rock collider refusal (even if navigation grid bypassed)
  const rock = placement.objects.find((o) => o.type === 'rock');
  assert.ok(rock);
  const startRockX = rock.x - rock.radius - 1.1;
  const startRockZ = rock.z;
  // Build raw world adapter without static navigation obstacle check to ensure Rapier KCC itself blocks rock entry
  const noNavWorld = {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    allowScramble: true,
  };
  const kccOnlyCtrl = createCreatureController(skeleton, noNavWorld, {
    seed,
    x: startRockX,
    z: startRockZ,
    heading: 0,
    physicsResolver: (req) => pw.resolveCreatureMovement(req),
  });
  kccOnlyCtrl.setCommand({ speed: 1.2, turnRate: 0, stop: false });
  for (let i = 0; i < 150; i++) {
    kccOnlyCtrl.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  const distToRock = Math.hypot(kccOnlyCtrl.getTelemetry().position.x - rock.x, kccOnlyCtrl.getTelemetry().position.z - rock.z);
  assert.ok(distToRock >= rock.radius * 0.85, `KCC should prevent entering rock collider (dist=${distToRock.toFixed(2)}m, r=${rock.radius})`);

  pw.dispose();
});

test('P1.6 Determinism, Reset/Regenerate cleanup, dynamic nav layer replanning, threat & 40-body perf benchmark', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);

  // 6a. Same seed + same script gives final positions equal within 1e-6 on same machine
  async function runScript() {
    const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects });
    await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects });
    const h0 = terrain.heightAccess.getHeight(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z);
    const idA = pw.addDynamic({
      shape: 'box',
      size: [0.7, 0.7, 0.7],
      density: 750,
      x: terrain.features.meadowCenter.x,
      y: h0 + 8,
      z: terrain.features.meadowCenter.z,
      linvel: { x: 1.2, y: 0.4, z: -0.7 },
    });
    const idB = pw.addDynamic({
      shape: 'sphere',
      radius: 0.4,
      density: 1600,
      x: terrain.features.meadowCenter.x + 0.15,
      y: h0 + 10.5,
      z: terrain.features.meadowCenter.z,
    });
    for (let s = 0; s < 180; s++) pw.step(FIXED_DT);
    const resA = pw.getTransform(idA).position;
    const resB = pw.getTransform(idB).position;
    pw.dispose();
    return { resA, resB };
  }

  const run1 = await runScript();
  const run2 = await runScript();
  const detDelta = Math.max(
    Math.hypot(run1.resA.x - run2.resA.x, run1.resA.y - run2.resA.y, run1.resA.z - run2.resA.z),
    Math.hypot(run1.resB.x - run2.resB.x, run1.resB.y - run2.resB.y, run1.resB.z - run2.resB.z)
  );
  assert.ok(detDelta <= 1e-6, `Expected determinism within 1e-6, got delta=${detDelta}`);

  // 6b. Dynamic nav layer blocks & replans -> deletion restores + Threat & Sensor integration
  const spawn = placement.pathEndpoints?.start ?? { x: terrain.features.meadowCenter.x, z: terrain.features.meadowCenter.z };
  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spawn });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: spawn });

  const planner = createCuriosityGoalPlanner({
    seed,
    terrain,
    navigation: placement.navigation,
    spawn,
  });
  planner.pickNextGoal(spawn);
  const pathBefore = planner.getActivePath();
  assert.ok(pathBefore && pathBefore.length >= 2);
  // Find a point ~6 m along path
  let blockPt = pathBefore[Math.min(pathBefore.length - 1, 1)];
  for (let i = 1; i < pathBefore.length; i++) {
    if (Math.hypot(pathBefore[i].x - spawn.x, pathBefore[i].z - spawn.z) >= 4.0) {
      blockPt = pathBefore[i];
      break;
    }
  }
  const crateId = pw.addDynamic({
    shape: 'box',
    size: [2.2, 1.2, 2.2],
    mass_kg: 900,
    x: blockPt.x,
    y: terrain.heightAccess.getHeight(blockPt.x, blockPt.z) + 0.61,
    z: blockPt.z,
  });
  for (let s = 0; s < 120; s++) pw.step(FIXED_DT);
  const sleepingObs = pw.getSleepingObstacles();
  assert.ok(sleepingObs.some((o) => o.id === crateId), 'Dropped crate should register in sleeping obstacles snapshot');
  placement.navigation.setDynamicObstacles(sleepingObs);
  assert.equal(
    placement.navigation.doesPathIntersectDynamicObstacles(pathBefore, 0),
    true,
    'Active path must detect intersection with sleeping crate'
  );
  const replanned = planner.replanActivePath(spawn);
  assert.ok(replanned && replanned.path && replanned.path.length >= 2);
  assert.equal(
    placement.navigation.doesPathIntersectDynamicObstacles(replanned.path, 0),
    false,
    'Replanned path must avoid the sleeping crate'
  );

  // Sensors channel checks dynamic obstacle footprint
  const skeleton = loadSkeleton();
  const ctrl = createCreatureController(skeleton, makeWorldAdapter(terrain, placement), { seed, x: spawn.x, z: spawn.z });
  const angToCrate = Math.atan2(-(blockPt.z - spawn.z), blockPt.x - spawn.x);
  const nearTelemetry = { ...ctrl.getTelemetry(), position: { x: blockPt.x - Math.cos(angToCrate) * 2.1, y: 0, z: blockPt.z + Math.sin(angToCrate) * 2.1 }, heading: angToCrate };
  const sCheck = computeCreatureSensors({
    telemetry: nearTelemetry,
    terrain,
    navigation: placement.navigation,
    obstacles: placement.objects,
    extraObstacles: pw.getDynamicObstacleFootprints(),
  });
  assert.ok(sCheck.sensors.obstacleFront > 0.15, `Sensors should reflect dynamic obstacle ahead, got ${sCheck.sensors.obstacleFront}`);

  // Remove crate restores grid
  pw.remove(crateId);
  placement.navigation.setDynamicObstacles(pw.getSleepingObstacles());
  assert.equal(placement.navigation.doesPathIntersectDynamicObstacles(pathBefore, 0), false);

  // Hazard prediction (ballistic extrapolation <= 12 m)
  const spawnH = terrain.heightAccess.getHeight(spawn.x, spawn.z);
  const anvilId = pw.addDynamic({
    shape: 'box',
    size: [0.5, 0.5, 0.5],
    mass_kg: 120,
    x: spawn.x + 5.0,
    y: spawnH + 4.5,
    z: spawn.z,
    linvel: { x: -4.8, y: 1.2, z: 0 },
  });
  const pred = pw.predictThreats({ x: spawn.x, y: spawnH, z: spawn.z }, 12);
  assert.ok(pred.nearestThreat && pred.nearestThreat.id === anvilId, 'Should predict oncoming ballistic projectile');
  assert.ok(pred.nearestThreat.timeToImpact > 0 && pred.nearestThreat.energy > 500);

  const perception = buildPerceptionReport({
    controller: ctrl,
    terrain,
    placement,
    physics: pw,
    drives: createDriveState(),
    personality: createSeededPersonality(seed),
  });
  assert.ok(perception.threat && perception.threat.id === anvilId, 'Perception report must expose nearest threat');

  // Reset cleanup
  pw.reset(spawn);
  assert.equal(pw.getDynamicCount(), 0, 'Reset must clear all dynamic bodies');

  // 40-body max cap FIFO eviction + Step cost at 0, 10, 40 bodies
  function measureStepMs(iterations) {
    const times = [];
    for (let i = 0; i < iterations; i++) {
      const r = pw.step(FIXED_DT);
      times.push(r.stepMs);
    }
    const mean = times.reduce((a, b) => a + b, 0) / times.length;
    const max = Math.max(...times);
    return { mean: Number(mean.toFixed(3)), max: Number(max.toFixed(3)) };
  }

  const cost0 = measureStepMs(30);
  const first10 = [];
  for (let i = 0; i < 10; i++) {
    const px = spawn.x + (i % 5) * 1.4 - 2.8;
    const pz = spawn.z + Math.floor(i / 5) * 1.4 - 1.0;
    first10.push(pw.addDynamic({ shape: 'box', size: [0.6, 0.6, 0.6], density: 650, x: px, y: terrain.heightAccess.getHeight(px, pz) + 4, z: pz }));
  }
  const cost10 = measureStepMs(30);
  for (let i = 10; i < 40; i++) {
    const px = spawn.x + (i % 8) * 1.3 - 4.5;
    const pz = spawn.z + Math.floor(i / 8) * 1.3 - 3.0;
    pw.addDynamic({ shape: 'sphere', radius: 0.32, density: 950, x: px, y: terrain.heightAccess.getHeight(px, pz) + 4.5, z: pz });
  }
  assert.equal(pw.getDynamicCount(), 40);
  const cost40 = measureStepMs(30);
  // Adding 41st must evict first10[0]
  pw.addDynamic({ shape: 'cylinder', radius: 0.3, height: 0.7, density: 800, x: spawn.x, y: spawnH + 5, z: spawn.z });
  assert.equal(pw.getDynamicCount(), 40, 'Dynamic body cap (40) must evict oldest body first');
  assert.equal(pw.getTransform(first10[0]), null, 'Oldest body should have been evicted');

  // Regenerate (re-init on new seed)
  const tNew = generateTerrain({ seed: 'alpha-77', segments: 288, worldSize: 260 });
  const pNew = generatePlacement(tNew);
  await pw.init({ seed: 'alpha-77', terrain: tNew, heightAccess: tNew.heightAccess, objects: pNew.objects });
  assert.equal(pw.getDynamicCount(), 0, 'Regenerate init must leave 0 dynamic bodies');
  const rayNew = pw.raycast({ x: 10, y: 100, z: -15 }, { x: 0, y: -1, z: 0 }, 200, { ignoreStatic: true, ignoreCreature: true });
  assert.ok(Math.abs(rayNew.point.y - tNew.heightAccess.getHeight(10, -15)) < 0.005);

  console.log(`# P1 step cost: 0 bodies mean=${cost0.mean}ms (max=${cost0.max}ms), 10 bodies mean=${cost10.mean}ms (max=${cost10.max}ms), 40 bodies mean=${cost40.mean}ms (max=${cost40.max}ms)`);
  pw.dispose();
});
