import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  computeStrideLength,
  createCreatureController,
} from '../core/body/gait.js';
import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createRng } from '../core/noise.js';

const SKELETON_PATH = path.resolve('assets/body/skeleton_core.json');

function loadSkeleton() {
  return JSON.parse(fs.readFileSync(SKELETON_PATH, 'utf8'));
}

function makeFlatWorld() {
  return {
    waterLevel: 0,
    sampleHeight: () => 5.0,
    slopeDegreesAt: () => 0.0,
  };
}

function makeTerrainWorld(seed) {
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);
  return {
    terrain,
    placement,
    world: {
      waterLevel: terrain.waterLevel,
      worldSize: terrain.worldSize,
      sampleHeight: terrain.sampleHeight,
      slopeDegreesAt: terrain.slopeDegreesAt,
      navigation: placement.navigation,
      obstacles: placement.obstacles,
    },
  };
}

test('1. Phase integration: constant 1.2 m/s for 10 s advances 12.0 m (+-1%) & exact phase ratio', () => {
  const skeleton = loadSkeleton();
  const ctrl = createCreatureController(skeleton, makeFlatWorld(), {
    x: 0,
    z: 0,
    heading: 0,
    speed: 1.2,
  });

  ctrl.setCommand({ speed: 1.2, turnRate: 0, stop: false });
  const steps = 600; // 10 seconds at 60 Hz
  const dt = 1 / 60;
  for (let i = 0; i < steps; i++) {
    ctrl.step(dt);
  }

  const state = ctrl.getTelemetry();
  const expectedDist = 12.0;
  const expectedStride = computeStrideLength(1.2);
  const expectedCycles = expectedDist / expectedStride;

  assert.ok(
    Math.abs(state.position.x - expectedDist) <= expectedDist * 0.01,
    `Expected X near 12.0 m, got ${state.position.x.toFixed(4)} m`
  );
  assert.ok(Math.abs(state.position.z) < 1e-4, `Expected Z near 0, got ${state.position.z}`);
  assert.ok(
    Math.abs(state.totalPhase - expectedCycles) <= expectedCycles * 0.01,
    `Expected totalPhase near ${expectedCycles.toFixed(4)}, got ${state.totalPhase.toFixed(4)}`
  );
  assert.equal(state.jointViolations, 0);
});

test('2. Foot slip < 0.05 m/s mean across 0.4, 0.8, 1.2, 1.6 m/s and a curve', () => {
  const skeleton = loadSkeleton();
  const conditions = [
    { label: '0.4 m/s', speed: 0.4, turnRate: 0 },
    { label: '0.8 m/s', speed: 0.8, turnRate: 0 },
    { label: '1.2 m/s', speed: 1.2, turnRate: 0 },
    { label: '1.6 m/s', speed: 1.6, turnRate: 0 },
    { label: 'curve 1.1 m/s @ 0.45 rad/s', speed: 1.1, turnRate: 0.45 },
  ];

  const dt = 1 / 60;
  const report = [];
  for (const cond of conditions) {
    const ctrl = createCreatureController(skeleton, makeFlatWorld(), {
      x: 0,
      z: 0,
      heading: 0,
      speed: cond.speed,
    });
    ctrl.setCommand({ speed: cond.speed, turnRate: cond.turnRate, stop: false });
    // Warm up 0.2 s then measure for 4 s
    for (let i = 0; i < 12; i++) ctrl.step(dt);
    const startState = ctrl.getTelemetry();
    const slipBeforeSum = startState.meanFootSlip;

    // Reset slip counters via fresh run after ramp or measure post-ramp
    let maxSlip = 0;
    let sumSlip = 0;
    let count = 0;
    for (let i = 0; i < 240; i++) {
      ctrl.step(dt);
      const st = ctrl.getTelemetry();
      sumSlip += st.footSlip;
      count++;
      if (st.footSlip > maxSlip) maxSlip = st.footSlip;
      assert.equal(st.jointViolations, 0, `${cond.label} joint violation at step ${i}`);
    }
    const meanSlip = sumSlip / count;
    report.push(`${cond.label}: mean=${meanSlip.toFixed(4)} m/s, max=${maxSlip.toFixed(4)} m/s (warmup=${slipBeforeSum.toFixed(4)})`);
    assert.ok(
      meanSlip < 0.05,
      `${cond.label} mean foot slip ${meanSlip.toFixed(4)} m/s exceeded 0.05 m/s`
    );
  }
  console.log('Foot slip measurements:\n  ' + report.join('\n  '));
});

test('3. Grounding error stays within +-0.02 m across 50 random walkable points over 3 seeds (incl. slopes up to 30 deg)', () => {
  const skeleton = loadSkeleton();
  const seeds = ['41827', '90210', '77331'];
  let testedPoints = 0;
  let worstAbsErr = 0;
  let sumAbsErr = 0;
  let steepSamples = 0;

  for (const seed of seeds) {
    const { terrain, placement, world } = makeTerrainWorld(seed);
    const ctrl = createCreatureController(skeleton, world, { seed });
    const rng = createRng(`${seed}:gait_test_pts`);
    const start = placement.navigation.findNearestWalkable(
      terrain.features.meadowCenter.x,
      terrain.features.meadowCenter.z,
      40
    );
    assert.ok(start, `Seed ${seed} must have walkable center`);

    // Pick ~17 points per seed (~51 total), deliberately including steeper slopes (15..30 deg)
    const countForSeed = seed === '41827' ? 18 : 16;
    let attempts = 0;
    let picked = 0;
    while (picked < countForSeed && attempts < 200) {
      attempts++;
      const pt = placement.navigation.randomReachablePoint(rng, {
        from: start,
        minDist: 4,
        maxDist: 95,
      });
      if (!pt) continue;
      const slope = terrain.slopeDegreesAt(pt.x, pt.z);
      // Ensure we capture steep points too instead of rejecting them
      if (picked < 5 && slope < 14 && attempts < 140) continue;
      if (slope >= 14) steepSamples++;

      const heading = (rng() - 0.5) * Math.PI * 2;
      ctrl.reset({ x: pt.x, z: pt.z, heading, speed: 0.9 });
      ctrl.setCommand({ speed: 0.9, turnRate: 0 });

      // Walk briefly (0.6 s) over real terrain including slope transitions
      for (let k = 0; k < 36; k++) {
        ctrl.step(1 / 60);
        const st = ctrl.getTelemetry();
        assert.equal(st.jointViolations, 0, `Seed ${seed} joint violation at slope ${slope.toFixed(1)} deg`);
        const absErr = Math.abs(st.groundingError);
        if (absErr > worstAbsErr) worstAbsErr = absErr;
        sumAbsErr += absErr;
        assert.ok(
          absErr <= 0.02,
          `Seed ${seed} groundingError=${st.groundingError.toFixed(4)} m (> 0.02 m) at (${st.position.x.toFixed(1)}, ${st.position.z.toFixed(1)}), slope=${slope.toFixed(1)} deg`
        );
      }
      picked++;
      testedPoints++;
    }
    assert.equal(picked, countForSeed);
  }

  assert.ok(testedPoints >= 50, `Expected >= 50 points, got ${testedPoints}`);
  assert.ok(steepSamples >= 6, `Expected multiple steep slope samples (>=14 deg), got ${steepSamples}`);
  console.log(
    `Grounding over ${testedPoints} points (${steepSamples} >=14 deg slopes): maxAbsErr=${worstAbsErr.toFixed(5)} m, meanAbsErr=${(sumAbsErr / (testedPoints * 36)).toFixed(5)} m`
  );
});

test('4. Zero joint limit / MJCF equality violations across walking, slopes, turns, and idle', () => {
  const skeleton = loadSkeleton();
  const { terrain, placement, world } = makeTerrainWorld('41827');
  const start = placement.navigation.findNearestWalkable(
    terrain.features.meadowCenter.x,
    terrain.features.meadowCenter.z,
    30
  );
  const ctrl = createCreatureController(skeleton, world, { x: start.x, z: start.z, heading: 0 });

  // Sequence: walk fast -> sharp curve -> turn in place -> stop -> idle
  const phases = [
    { cmd: { speed: 1.5, turnRate: 0.2, stop: false }, steps: 120 },
    { cmd: { speed: 1.0, turnRate: -1.6, stop: false }, steps: 120 },
    { cmd: { speed: 0.0, turnRate: 1.5, stop: false }, steps: 90 },
    { cmd: { speed: 0.0, turnRate: 0.0, stop: true }, steps: 90 },
    { cmd: { speed: 0.0, turnRate: 0.0, stop: false }, steps: 180 },
  ];

  for (const seg of phases) {
    ctrl.setCommand(seg.cmd);
    for (let i = 0; i < seg.steps; i++) {
      ctrl.step(1 / 60);
      const st = ctrl.getTelemetry();
      assert.equal(st.jointViolations, 0, `Violations: ${JSON.stringify(st.violations)}`);
    }
  }
});

test('5. Blocked behavior: refuses shoreline / water, sets blocked=true & speed=0, freezes phase', () => {
  const skeleton = loadSkeleton();
  const { placement, world } = makeTerrainWorld('41827');
  // Find a walkable point near water and aim straight toward water
  let shorePt = null;
  let waterHeading = 0;
  for (let z = -90; z <= 90 && !shorePt; z += 2) {
    for (let x = -90; x <= 90 && !shorePt; x += 2) {
      if (!placement.navigation.isWalkable(x, z)) continue;
      for (let a = 0; a < 8; a++) {
        const ang = (a * Math.PI) / 4;
        const nx = x + Math.cos(ang) * 2.5;
        const nz = z - Math.sin(ang) * 2.5;
        if (world.sampleHeight(nx, nz) < world.waterLevel) {
          shorePt = { x, z };
          waterHeading = ang;
          break;
        }
      }
    }
  }
  assert.ok(shorePt, 'Should locate shoreline walkable start facing water');

  const ctrl = createCreatureController(skeleton, world, {
    x: shorePt.x,
    z: shorePt.z,
    heading: waterHeading,
    speed: 1.1,
  });
  ctrl.setCommand({ speed: 1.2, turnRate: 0, stop: false });

  let blockedAt = -1;
  let phaseAtBlock = 0;
  for (let i = 0; i < 300; i++) {
    ctrl.step(1 / 60);
    const st = ctrl.getTelemetry();
    assert.ok(
      world.sampleHeight(st.position.x, st.position.z) >= world.waterLevel + 0.35,
      'Creature must never enter water'
    );
    if (st.blocked && blockedAt < 0) {
      blockedAt = i;
      phaseAtBlock = st.totalPhase;
      assert.equal(st.speed, 0);
    } else if (blockedAt >= 0) {
      assert.equal(st.blocked, true);
      assert.equal(st.speed, 0);
      assert.equal(st.totalPhase, phaseAtBlock, 'Blocked state must freeze gait phase');
    }
  }
  assert.ok(blockedAt >= 0, 'Creature walking into shoreline must trigger blocked=true');
});

test('6. Idle & Stop & Turn-in-place behaviors', () => {
  const skeleton = loadSkeleton();
  const ctrl = createCreatureController(skeleton, makeFlatWorld(), { x: 0, z: 0, heading: 0 });

  // Idle at speed 0: phase does NOT advance
  ctrl.setCommand({ speed: 0, turnRate: 0, stop: false });
  const idleStartPhase = ctrl.getTelemetry().totalPhase;
  for (let i = 0; i < 240; i++) {
    ctrl.step(1 / 60);
    const st = ctrl.getTelemetry();
    assert.equal(st.totalPhase, idleStartPhase, 'Idle must not advance gait phase');
    assert.equal(st.jointViolations, 0);
  }

  // Stop command from 1.3 m/s decelerates cleanly over ~0.6-0.8 m
  ctrl.reset({ x: 0, z: 0, heading: 0, speed: 1.3 });
  ctrl.setCommand({ speed: 1.3, turnRate: 0, stop: false });
  ctrl.step(1 / 60);
  const startStopX = ctrl.getTelemetry().position.x;
  ctrl.setCommand({ stop: true });
  for (let i = 0; i < 120; i++) ctrl.step(1 / 60);
  const afterStop = ctrl.getTelemetry();
  const stopDist = afterStop.position.x - startStopX;
  assert.equal(afterStop.speed, 0);
  assert.ok(stopDist >= 0.55 && stopDist <= 0.9, `Expected stop dist ~0.6-0.8 m, got ${stopDist.toFixed(3)} m`);

  // Turn in place: speed=0, non-zero turnRate updates heading smoothly with zero horizontal translation
  ctrl.reset({ x: 2, z: 3, heading: 0, speed: 0 });
  ctrl.setCommand({ speed: 0, turnRate: 1.2, stop: false });
  for (let i = 0; i < 90; i++) ctrl.step(1 / 60);
  const turned = ctrl.getTelemetry();
  assert.ok(Math.abs(turned.position.x - 2) < 1e-6 && Math.abs(turned.position.z - 3) < 1e-6);
  assert.ok(Math.abs(turned.heading) > 1.2, `Expected heading change, got ${turned.heading}`);
  assert.equal(turned.state, 'turning');
  assert.equal(turned.jointViolations, 0);
});
