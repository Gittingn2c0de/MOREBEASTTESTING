import test from 'node:test';
import assert from 'node:assert/strict';

import { createRng, hashSeed } from '../core/noise.js';
import { generateTerrain } from '../core/terrain.js';
import {
  AGENT_RADIUS,
  CELL_WALKABLE,
  MAX_WALKABLE_SLOPE_DEG,
  MIN_HEIGHT_ABOVE_WATER,
  createNavigation,
} from '../core/navigation.js';
import { generatePlacement } from '../core/placement.js';

const TEST_SEEDS = ['41827', 'alpha-77', '90210', 'nordic-ridge', 'fjord-5'];

test('determinism: same seed produces identical terrain, objects, and walkability grid; different seeds differ', () => {
  const t1 = generateTerrain({ seed: '41827' });
  const t2 = generateTerrain({ seed: '41827' });
  const tOther = generateTerrain({ seed: 'alpha-77' });

  assert.equal(t1.maxHeight, 25);
  assert.equal(t2.maxHeight, 25);
  assert.equal(tOther.maxHeight, 25);

  const p1 = generatePlacement(t1);
  const p2 = generatePlacement(t2);
  const pOther = generatePlacement(tOther);

  assert.deepEqual(p1.objects, p2.objects);
  assert.deepEqual(p1.path, p2.path);
  assert.equal(Buffer.compare(Buffer.from(p1.navigation.grid), Buffer.from(p2.navigation.grid)), 0);

  assert.notDeepEqual(p1.objects, pOther.objects);
  assert.notEqual(
    Buffer.compare(Buffer.from(p1.navigation.grid), Buffer.from(pOther.navigation.grid)),
    0
  );
});

test('terrain height normalization and slope-unit sanity check', () => {
  for (const seed of TEST_SEEDS) {
    const terrain = generateTerrain({ seed });

    // Confirm max height is normalized/clamped to 25 world units
    let actualMax = -Infinity;
    for (let i = 0; i < terrain.heights.length; i++) {
      if (terrain.heights[i] > actualMax) actualMax = terrain.heights[i];
    }
    assert.ok(
      Math.abs(actualMax - 25) < 1e-4,
      `Expected max height ~25 for seed ${seed}, got ${actualMax}`
    );

    // Slope-unit check: slopeDegreesAt must be in [0, 90] degrees and match acos(normal.y)
    for (let z = -100; z <= 100; z += 25) {
      for (let x = -100; x <= 100; x += 25) {
        const deg = terrain.slopeDegreesAt(x, z);
        const n = terrain.sampleNormal(x, z);
        const expectedDeg = (Math.acos(Math.min(1, Math.max(-1, n.y))) * 180) / Math.PI;
        assert.ok(deg >= 0 && deg <= 90, `slopeDegreesAt out of [0, 90]: ${deg}`);
        assert.ok(Math.abs(deg - expectedDeg) < 1e-6);
      }
    }
  }
});

test('placement adheres to object counts, scale, grounding, gentle structure site, and path validity', () => {
  for (const seed of TEST_SEEDS) {
    const terrain = generateTerrain({ seed });
    const placement = generatePlacement(terrain);
    const { objects, path, navigation } = placement;

    assert.ok(objects.length <= 40, `Object cap exceeded (${objects.length}) for seed ${seed}`);

    const structures = objects.filter((o) => o.type === 'structure');
    const landmarks = objects.filter((o) => o.type === 'landmark');
    const trees = objects.filter((o) => o.type === 'tree');
    const rocks = objects.filter((o) => o.type === 'rock');

    assert.equal(structures.length, 1, `Expected 1 structure for seed ${seed}`);
    assert.equal(landmarks.length, 1, `Expected 1 landmark for seed ${seed}`);
    assert.ok(
      trees.length >= 8 && trees.length <= 15,
      `Expected 8-15 trees for seed ${seed}, got ${trees.length}`
    );
    assert.ok(rocks.length >= 6, `Expected rock clusters for seed ${seed}, got ${rocks.length}`);

    // No obstacle in water; structure on gentle slope
    for (const obj of objects) {
      assert.ok(
        obj.y > terrain.waterLevel + 0.4,
        `Obstacle ${obj.id} at (${obj.x}, ${obj.z}) too close/in water: y=${obj.y}`
      );
      if (obj.type === 'tree') {
        assert.ok(obj.height >= 5 && obj.height <= 10, `Tree height out of 5-10m: ${obj.height}`);
      }
      if (obj.type === 'rock') {
        assert.ok(obj.height >= 0.5 && obj.height <= 4.0, `Rock height out of 0.5-4m: ${obj.height}`);
      }
    }

    const structSlope = terrain.slopeDegreesAt(structures[0].x, structures[0].z);
    assert.ok(structSlope <= 12.5, `Structure slope too steep (${structSlope} deg) for seed ${seed}`);

    assert.ok(path.length >= 2, `Expected non-empty path for seed ${seed}`);
    for (const pt of path) {
      assert.ok(navigation.isWalkable(pt.x, pt.z), `Placed path point unwalkable for seed ${seed}`);
    }
  }
});

test('200 random start/goal pairs over 5 seeds satisfy walkability, slope limit, clearance, and segment checks', () => {
  let pairsTested = 0;
  let pathsFound = 0;

  for (const seed of TEST_SEEDS) {
    const terrain = generateTerrain({ seed });
    const placement = generatePlacement(terrain);
    const { objects, navigation } = placement;
    const rng = createRng(hashSeed(`${seed}:nav-test`));

    const startSeed = navigation.findNearestWalkable(
      terrain.features.meadowCenter.x,
      terrain.features.meadowCenter.z,
      40
    );
    assert.ok(startSeed, `Expected walkable seed near meadow for ${seed}`);

    for (let i = 0; i < 40; i++) {
      const start = navigation.randomReachablePoint(rng, { from: startSeed, minDist: 2, maxDist: 95 });
      const goal = navigation.randomReachablePoint(rng, { from: startSeed, minDist: 2, maxDist: 95 });
      assert.ok(start && goal, `Expected valid reachable start/goal pair for ${seed}`);

      const path = navigation.findPath(start, goal);
      pairsTested++;
      assert.ok(path && path.length >= 2, `Expected path between reachable points on seed ${seed}`);
      pathsFound++;

      // Check every point
      for (const pt of path) {
        assert.ok(navigation.isWalkable(pt.x, pt.z), `Path point not walkable at (${pt.x}, ${pt.z})`);
        const h = terrain.sampleHeight(pt.x, pt.z);
        assert.ok(
          h >= terrain.waterLevel + MIN_HEIGHT_ABOVE_WATER,
          `Path point below min height: ${h}`
        );
        const slopeDeg = terrain.slopeDegreesAt(pt.x, pt.z);
        assert.ok(
          slopeDeg <= MAX_WALKABLE_SLOPE_DEG + 1e-6,
          `Path point slope ${slopeDeg} exceeds ${MAX_WALKABLE_SLOPE_DEG} deg`
        );
        for (const obs of objects) {
          const d = Math.hypot(pt.x - obs.x, pt.z - obs.z);
          assert.ok(
            d >= obs.radius + AGENT_RADIUS - 1e-6,
            `Path point inside obstacle ${obs.id} clearance: d=${d}, req=${obs.radius + AGENT_RADIUS}`
          );
        }
      }

      // Check every path segment densely against grid cells and continuous walkability
      for (let s = 0; s < path.length - 1; s++) {
        const a = path[s];
        const b = path[s + 1];
        const segLen = Math.hypot(b.x - a.x, b.z - a.z);
        const steps = Math.max(2, Math.ceil(segLen / 0.15));
        for (let k = 0; k <= steps; k++) {
          const t = k / steps;
          const px = a.x + (b.x - a.x) * t;
          const pz = a.z + (b.z - a.z) * t;
          const cell = navigation.worldToGrid(px, pz);
          assert.ok(cell, `Segment point out of bounds`);
          assert.equal(
            navigation.grid[cell.idx],
            CELL_WALKABLE,
            `Segment crossed non-walkable cell type=${navigation.grid[cell.idx]} at (${px.toFixed(2)}, ${pz.toFixed(2)})`
          );
          assert.ok(
            terrain.slopeDegreesAt(px, pz) <= MAX_WALKABLE_SLOPE_DEG + 1e-4,
            `Segment exceeded max slope at (${px.toFixed(2)}, ${pz.toFixed(2)})`
          );
          for (const obs of objects) {
            const d = Math.hypot(px - obs.x, pz - obs.z);
            assert.ok(
              d >= obs.radius + AGENT_RADIUS - 1e-4,
              `Segment grazed obstacle ${obs.id} at (${px.toFixed(2)}, ${pz.toFixed(2)})`
            );
          }
        }
      }
    }
  }

  assert.equal(pairsTested, 200);
  assert.equal(pathsFound, 200);
});

test('unreachable goals (water, inside obstacle, steep cliff) return null', () => {
  const terrain = generateTerrain({ seed: '41827' });
  const placement = generatePlacement(terrain);
  const { objects, navigation } = placement;

  const validStart = navigation.findNearestWalkable(
    terrain.features.meadowCenter.x,
    terrain.features.meadowCenter.z,
    30
  );
  assert.ok(validStart);

  // 1. Water goal (deep offshore corner)
  assert.equal(navigation.isWalkable(-120, -120), false);
  assert.equal(navigation.findPath(validStart, { x: -120, z: -120 }), null);

  // 2. Inside a rock / structure obstacle
  const rock = objects.find((o) => o.type === 'rock') ?? objects[0];
  assert.equal(navigation.isWalkable(rock.x, rock.z), false);
  assert.equal(navigation.findPath(validStart, { x: rock.x, z: rock.z }), null);

  // 3. Steep cliff (> 30 deg)
  let cliffPt = null;
  for (let z = -110; z <= 110 && !cliffPt; z += 1) {
    for (let x = -110; x <= 110; x += 1) {
      if (
        terrain.sampleHeight(x, z) > 1.0 &&
        terrain.slopeDegreesAt(x, z) > MAX_WALKABLE_SLOPE_DEG + 4
      ) {
        cliffPt = { x, z };
        break;
      }
    }
  }
  assert.ok(cliffPt, 'Expected steep cliff point on island');
  assert.equal(navigation.isWalkable(cliffPt.x, cliffPt.z), false);
  assert.equal(navigation.findPath(validStart, cliffPt), null);
});
