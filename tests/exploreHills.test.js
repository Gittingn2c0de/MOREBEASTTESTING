import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import {
  CELL_SCRAMBLE,
  SCRAMBLE_MAX_SLOPE,
  WALK_MAX_SLOPE,
} from '../core/navigation.js';
import {
  SCRAMBLE_MAX_SPEED,
  createCreatureController,
} from '../core/body/gait.js';
import { createCuriosityGoalPlanner } from '../core/navigation/goalSelector.js';
import { createRng } from '../core/noise.js';

const SKELETON_PATH = path.resolve('assets/body/skeleton_core.json');
function loadSkeleton() {
  return JSON.parse(fs.readFileSync(SKELETON_PATH, 'utf8'));
}

function makeWorld(seed) {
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
      obstacles: placement.objects,
      allowScramble: true,
    },
  };
}

test('B2c.1 Navigation: scramble cells (30-40 deg) expand reachable region & summits separated by >=25 m', () => {
  const seeds = ['41827', '90210', '77331'];
  for (const seed of seeds) {
    const { terrain, placement } = makeWorld(seed);
    const nav = placement.navigation;
    const stats = nav.getStats();
    assert.ok(stats.scrambleCells > 500, `Expected scramble cells on seed ${seed}`);
    assert.ok(stats.expansionPct > 5, `Expected >5% walkable expansion, got ${stats.expansionPct}%`);

    // Verify all CELL_SCRAMBLE cells actually have slopes <= SCRAMBLE_MAX_SLOPE + 0.5
    let checked = 0;
    for (let idx = 0; idx < nav.totalCells; idx += 37) {
      if (nav.grid[idx] === CELL_SCRAMBLE) {
        const ix = idx % nav.cols;
        const iz = (idx - ix) / nav.cols;
        const pt = nav.gridToWorld(ix, iz);
        const s = terrain.slopeDegreesAt(pt.x, pt.z);
        assert.ok(s <= SCRAMBLE_MAX_SLOPE + 0.1, `CELL_SCRAMBLE slope=${s} exceeds ${SCRAMBLE_MAX_SLOPE}`);
        assert.equal(nav.isWalkable(pt.x, pt.z), false, 'Standard <=30 walkability must stay false on scramble cell');
        assert.equal(nav.isTraversable(pt.x, pt.z, { allowScramble: true }), true);
        checked++;
      }
    }
    assert.ok(checked > 20);

    const start = nav.findNearestWalkable(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z, 35);
    const summits = nav.findSummits(start, { allowScramble: true, minSeparation: 25, minHeight: 6.0 });
    assert.ok(summits.length >= 2, `Expected >=2 reachable summits for seed ${seed}`);
    for (let i = 0; i < summits.length; i++) {
      for (let j = i + 1; j < summits.length; j++) {
        const d = Math.hypot(summits[i].x - summits[j].x, summits[i].z - summits[j].z);
        assert.ok(d >= 25 - 1e-6, `Summits too close: ${d.toFixed(2)} m`);
      }
    }
  }
});

test('B2c.2 Scramble gait on 35 deg ramp: speed <= 0.6 m/s, grounding < 0.02 m, 0 MJCF violations', () => {
  const skeleton = loadSkeleton();
  // Synthetic 35 deg uphill ramp along +X
  const slopeRad = (35 * Math.PI) / 180;
  const tanSlope = Math.tan(slopeRad);
  const rampWorld = {
    waterLevel: -10,
    allowScramble: true,
    sampleHeight: (x) => 2.0 + Math.max(0, x) * tanSlope,
    slopeDegreesAt: (x) => (x >= -0.5 ? 35.0 : 0.0),
  };

  const ctrl = createCreatureController(skeleton, rampWorld, {
    x: 2.0,
    z: 0,
    heading: 0,
    speed: 0.4,
    allowScramble: true,
  });
  ctrl.setCommand({ speed: 1.4, turnRate: 0, stop: false });

  let maxAbsGroundErr = 0;
  let maxSpeedObserved = 0;
  for (let i = 0; i < 360; i++) {
    ctrl.step(1 / 60);
    const st = ctrl.getTelemetry();
    assert.equal(st.jointViolations, 0, `MJCF joint violation at scramble step ${i}`);
    if (st.speed > maxSpeedObserved) maxSpeedObserved = st.speed;
    if (Math.abs(st.groundingError) > maxAbsGroundErr) maxAbsGroundErr = Math.abs(st.groundingError);
    assert.ok(
      Math.abs(st.groundingError) <= 0.02,
      `Scramble 35 deg grounding error ${st.groundingError.toFixed(4)} > 0.02 m`
    );
  }
  const finalState = ctrl.getTelemetry();
  assert.equal(finalState.scrambling, true);
  assert.ok(
    maxSpeedObserved <= SCRAMBLE_MAX_SPEED + 1e-4,
    `Scramble speed ${maxSpeedObserved.toFixed(3)} exceeded cap ${SCRAMBLE_MAX_SPEED}`
  );
  console.log(
    `Scramble 35 deg test: maxSpeed=${maxSpeedObserved.toFixed(3)} m/s, maxGroundErr=${maxAbsGroundErr.toFixed(5)} m, forwardTilt=${ctrl.getPose().pelvis_tilt.toFixed(3)} rad`
  );
});

test('B2c.3 10-minute exploration comparison across 5 seeds: before (flat B2 loop) vs after (scramble + curiosity)', () => {
  const skeleton = loadSkeleton();
  const seeds = ['41827', '90210', '77331', 'alpha-77', 'nordic-ridge'];
  const summaryRows = [];

  for (const seed of seeds) {
    const { terrain, placement, world } = makeWorld(seed);
    const nav = placement.navigation;
    const spawn = nav.findNearestWalkable(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z, 35);

    // BEFORE: B2 meadow 4-waypoint loop (no scramble, uniform 12..34 m straight-line loop)
    const rngBefore = createRng(`${seed}:b2_creature_loop`);
    const wpBefore = [];
    let prev = spawn;
    for (let i = 0; i < 4; i++) {
      let c = null;
      for (let a = 0; a < 24; a++) {
        const cand = nav.randomReachablePoint(rngBefore, { from: prev, minDist: 12, maxDist: 34 });
        if (cand && nav.hasLineOfWalk(prev, cand)) {
          c = cand;
          break;
        }
      }
      c = c || nav.randomReachablePoint(rngBefore, { from: spawn, minDist: 8, maxDist: 40 });
      wpBefore.push(c);
      prev = c;
    }

    const ctrlBefore = createCreatureController(skeleton, { ...world, allowScramble: false }, {
      seed,
      x: spawn.x,
      z: spawn.z,
      heading: 0,
      allowScramble: false,
    });
    const visitBefore = new Set();
    let maxHBefore = terrain.sampleHeight(spawn.x, spawn.z);
    let idxB = 0;
    const simSteps = 10 * 60 * 10; // 600 s @ 10 Hz control (dt=0.1s sub-stepped to 1/60s inside controller)
    for (let s = 0; s < simSteps; s++) {
      const st = ctrlBefore.getTelemetry();
      visitBefore.add(`${Math.floor(st.position.x / 2)},${Math.floor(st.position.z / 2)}`);
      if (st.groundY > maxHBefore) maxHBefore = st.groundY;
      const g = wpBefore[idxB];
      const dist = Math.hypot(g.x - st.position.x, g.z - st.position.z);
      if (dist < 1.25) idxB = (idxB + 1) % wpBefore.length;
      const ng = wpBefore[idxB];
      const th = Math.atan2(-(ng.z - st.position.z), ng.x - st.position.x);
      let err = (th - st.heading) % (Math.PI * 2);
      if (err > Math.PI) err -= Math.PI * 2;
      if (err < -Math.PI) err += Math.PI * 2;
      ctrlBefore.setCommand({
        speed: Math.abs(err) > 1.05 ? 0 : 1.2,
        turnRate: Math.max(-1.75, Math.min(1.75, err * 2.2)),
        stop: false,
      });
      ctrlBefore.step(0.1);
    }

    // AFTER: B2c scramble + curiosity + summit discovery
    const planner = createCuriosityGoalPlanner({
      seed,
      terrain,
      navigation: nav,
      spawn,
      exploreBias: 0.68,
    });
    planner.pickNextGoal(spawn);
    const ctrlAfter = createCreatureController(skeleton, world, {
      seed,
      x: spawn.x,
      z: spawn.z,
      heading: 0,
      allowScramble: true,
    });

    let maxHAfter = terrain.sampleHeight(spawn.x, spawn.z);
    let pauseLeft = 0;
    let stuck = 0;
    let scrambleSteps = 0;
    let totalViolations = 0;
    for (let s = 0; s < simSteps; s++) {
      const st = ctrlAfter.getTelemetry();
      planner.visitTracker.recordVisit(st.position.x, st.position.z);
      if (st.groundY > maxHAfter) maxHAfter = st.groundY;
      if (st.scrambling) scrambleSteps++;
      totalViolations += st.jointViolations;

      if (pauseLeft > 0) {
        pauseLeft = Math.max(0, pauseLeft - 0.1);
        ctrlAfter.setCommand({ speed: 0, turnRate: 0, stop: false });
        if (pauseLeft <= 0) planner.pickNextGoal(st.position);
      } else {
        const path = planner.getActivePath();
        const wpIdx = planner.getActiveWaypointIndex();
        const g = path[wpIdx] ?? path[path.length - 1];
        if (Math.hypot(g.x - st.position.x, g.z - st.position.z) < 1.2) {
          if (wpIdx < path.length - 1) {
            planner.setActiveWaypointIndex(wpIdx + 1);
          } else {
            const ag = planner.getActiveGoal();
            planner.markGoalArrived(ag);
            if (ag?.pauseOnArriveSec > 0) {
              pauseLeft = ag.pauseOnArriveSec;
              ctrlAfter.setCommand({ speed: 0, turnRate: 0, stop: false });
              ctrlAfter.step(0.1);
              continue;
            }
            planner.pickNextGoal(st.position);
          }
          stuck = 0;
        }
        const np = planner.getActivePath();
        const ni = planner.getActiveWaypointIndex();
        const ng = np[ni] ?? np[np.length - 1];
        const th = Math.atan2(-(ng.z - st.position.z), ng.x - st.position.x);
        let err = (th - st.heading) % (Math.PI * 2);
        if (err > Math.PI) err -= Math.PI * 2;
        if (err < -Math.PI) err += Math.PI * 2;
        if (st.blocked || st.speed < 0.05) {
          stuck += 0.1;
          if (stuck > 1.5) {
            stuck = 0;
            planner.pickNextGoal(st.position);
          }
        } else {
          stuck = 0;
        }
        ctrlAfter.setCommand({
          speed: st.blocked || Math.abs(err) > 0.36 ? 0 : 1.25 * Math.pow(Math.cos(err), 2),
          turnRate: st.blocked ? (err >= 0 ? 1.65 : -1.65) : Math.max(-1.85, Math.min(1.85, err * 2.6)),
          stop: false,
        });
      }
      ctrlAfter.step(0.1);
    }

    assert.equal(totalViolations, 0, `Zero violations expected over 10-min run on ${seed}`);
    const afterStats = planner.getStats();
    const reachCells2m = planner.reachScrambleCount / 16;
    const beforePct = (visitBefore.size / Math.max(1, reachCells2m)) * 100;
    const afterPct = (afterStats.uniqueVisitedCells / Math.max(1, reachCells2m)) * 100;

    assert.ok(
      afterStats.visitedSummits.length >= 1,
      `Expected >=1 summit visited in 10 min on seed ${seed}, got ${afterStats.visitedSummits.length}`
    );
    assert.ok(
      maxHAfter > maxHBefore + 1.5,
      `Expected max height improvement on ${seed}: before=${maxHBefore.toFixed(2)}, after=${maxHAfter.toFixed(2)}`
    );
    assert.ok(
      afterStats.uniqueVisitedCells > visitBefore.size * 2.5,
      `Expected broader coverage on ${seed}: before=${visitBefore.size}, after=${afterStats.uniqueVisitedCells}`
    );

    summaryRows.push(
      `seed=${seed}: before(maxH=${maxHBefore.toFixed(2)}m, vis=${beforePct.toFixed(1)}%) -> after(maxH=${maxHAfter.toFixed(2)}m, vis=${afterPct.toFixed(1)}%, summits=${afterStats.visitedSummits.length}/${afterStats.summitCount}, scrambleSteps=${scrambleSteps})`
    );
  }

  console.log('10-minute exploration comparison (5 seeds):\n  ' + summaryRows.join('\n  '));
});
