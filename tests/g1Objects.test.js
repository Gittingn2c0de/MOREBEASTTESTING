import test from 'node:test';
import assert from 'node:assert/strict';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createCuriosityGoalPlanner } from '../core/navigation/goalSelector.js';
import { createPhysicsWorld, FIXED_DT } from '../core/physics/world.js';
import {
  ARCHETYPES,
  ARCHETYPE_IDS,
  OBJECT_LIMITS,
  estimateSpecBounds,
  validateAndClampObjectSpec,
} from '../core/objects/spec.js';
import { buildColliderPartsFromSpec } from '../core/objects/colliders.js';
import { createObjectSpawner } from '../core/objects/spawner.js';

function computeColliderPartsBounds(colliderInfo) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;

  for (const p of colliderInfo.parts) {
    const rot = p.rot_deg || [0, 0, 0];
    const rx = (rot[0] * Math.PI) / 180;
    const ry = (rot[1] * Math.PI) / 180;
    const rz = (rot[2] * Math.PI) / 180;
    const cx = Math.cos(rx), sx = Math.sin(rx);
    const cy = Math.cos(ry), sy = Math.sin(ry);
    const cz = Math.cos(rz), sz = Math.sin(rz);
    const m00 = cy * cz, m01 = -cy * sz, m02 = sy;
    const m10 = cx * sz + cz * sx * sy, m11 = cx * cz - sx * sy * sz, m12 = -cy * sx;
    const m20 = sx * sz - cx * cz * sy, m21 = cz * sx + cx * sy * sz, m22 = cx * cy;

    const [hx, hy, hz] = p.halfExtents;
    const ahx = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz;
    const ahy = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz;
    const ahz = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz;

    const px = p.pos?.[0] || 0;
    const py = p.pos?.[1] || 0;
    const pz = p.pos?.[2] || 0;

    if (px - ahx < minX) minX = px - ahx;
    if (py - ahy < minY) minY = py - ahy;
    if (pz - ahz < minZ) minZ = pz - ahz;
    if (px + ahx > maxX) maxX = px + ahx;
    if (py + ahy > maxY) maxY = py + ahy;
    if (pz + ahz > maxZ) maxZ = pz + ahz;
  }

  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [maxX - minX, maxY - minY, maxZ - minZ],
  };
}

test('G1.1 Validator clamps oversize, over-mass, over-part-count, tri budget, strips unknown fields, reports every change', () => {
  const dirtySpec = {
    name: 'Giant Illegal Contraption',
    unknownTopField: 'should_drop',
    evalCode: 'alert(1)',
    parts: Array.from({ length: 16 }, (_, i) => ({
      shape: i === 0 ? 'torus' : i === 1 ? 'lathe' : 'sphere',
      size: [8.5, 4.0, 9.0],
      pos: [i === 0 ? 4.5 : 0, 0, 0],
      rot_deg: [0, 0, 0],
      secretPartHook: true,
      ...(i === 1 ? { lathe_profile: Array.from({ length: 20 }, (__, k) => [0.5 + (k % 2) * 0.2, -1 + k * 0.1]) } : {}),
      material: {
        preset: 'nonexistent_preset',
        color: '#aabbcc',
        roughness: 1.9,
        metalness: -0.4,
        emissiveIntensity: 9.0,
        shaderCode: 'bad',
      },
    })),
    physics: {
      mass_kg: 9500,
      friction: 4.5,
      restitution: 1.7,
      collider: 'invalid_mode',
      secretPhys: 123,
    },
    affordances: ['graspable', 'fly_to_moon', 'pushable'],
    spawn: {
      mode: 'teleport_hack',
      near: 'creature',
      distance_m: 99,
      height_m: 200,
      hackField: true,
    },
  };

  const res = validateAndClampObjectSpec(dirtySpec);
  assert.equal(res.valid, true);
  assert.ok(res.spec);

  // Unknown fields stripped
  assert.equal(res.spec.unknownTopField, undefined);
  assert.equal(res.spec.evalCode, undefined);
  assert.equal(res.spec.parts[0].secretPartHook, undefined);
  assert.equal(res.spec.parts[0].material.shaderCode, undefined);
  assert.equal(res.spec.physics.secretPhys, undefined);
  assert.equal(res.spec.spawn.hackField, undefined);
  assert.ok(!res.spec.affordances.includes('fly_to_moon'));

  // Budgets & clamps
  assert.ok(res.spec.parts.length <= OBJECT_LIMITS.maxParts, `Parts <= ${OBJECT_LIMITS.maxParts}`);
  assert.ok(res.stats.estimatedTriangles <= OBJECT_LIMITS.maxTriangles, `Tris <= ${OBJECT_LIMITS.maxTriangles}`);
  for (const dim of res.stats.bbox) {
    assert.ok(dim <= OBJECT_LIMITS.maxAxisM + 1e-4, `BBox axis ${dim} <= ${OBJECT_LIMITS.maxAxisM}`);
  }
  assert.equal(res.spec.physics.mass_kg, OBJECT_LIMITS.maxMassKg);
  assert.equal(res.spec.physics.friction, OBJECT_LIMITS.maxFriction);
  assert.equal(res.spec.physics.restitution, OBJECT_LIMITS.maxRestitution);
  assert.equal(res.spec.physics.collider, 'compound');
  assert.equal(res.spec.spawn.distance_m, OBJECT_LIMITS.maxDistanceM);
  assert.equal(res.spec.spawn.height_m, OBJECT_LIMITS.maxHeightM);

  // Every clamp/drop reported
  assert.ok(res.changes.some((c) => c.includes('unknownTopField')));
  assert.ok(res.changes.some((c) => c.includes('clamped parts count 16 -> 12')));
  assert.ok(res.changes.some((c) => c.includes('scaled whole object')));
  assert.ok(res.changes.some((c) => c.includes('physics.mass_kg')));
  assert.ok(res.changes.some((c) => c.includes('lathe_profile length')));
  assert.ok(res.changes.some((c) => c.includes('fly_to_moon')));

  // Invalid spec fails cleanly
  assert.equal(validateAndClampObjectSpec(null).valid, false);
  assert.equal(validateAndClampObjectSpec({ name: 'Empty', parts: [] }).valid, false);
});

test('G1.2 All 11 archetypes match stated sizes/masses/affordances and collider bounds match visual within 5 cm', () => {
  assert.equal(ARCHETYPE_IDS.length, 11);

  for (const id of ARCHETYPE_IDS) {
    const raw = ARCHETYPES[id];
    const v = validateAndClampObjectSpec(raw);
    assert.equal(v.valid, true, `Archetype ${id} failed validation: ${v.reason}`);
    const col = buildColliderPartsFromSpec(v.spec);
    const visBounds = estimateSpecBounds(v.spec.parts);
    const colBounds = computeColliderPartsBounds(col);

    for (let axis = 0; axis < 3; axis++) {
      const sizeDelta = Math.abs(visBounds.size[axis] - colBounds.size[axis]);
      const minDelta = Math.abs(visBounds.min[axis] - colBounds.min[axis]);
      const maxDelta = Math.abs(visBounds.max[axis] - colBounds.max[axis]);
      assert.ok(
        sizeDelta <= 0.05 && minDelta <= 0.05 && maxDelta <= 0.05,
        `Archetype ${id} axis ${axis} visual/collider mismatch > 5 cm: sizeDelta=${sizeDelta.toFixed(4)} minDelta=${minDelta.toFixed(4)} maxDelta=${maxDelta.toFixed(4)}`
      );
    }
  }

  // Spot check brief target numbers
  const piano = validateAndClampObjectSpec(ARCHETYPES.piano).stats;
  assert.ok(piano.massKg >= 200 && piano.massKg <= 300);
  assert.ok(piano.bbox[0] >= 1.3 && piano.bbox[0] <= 1.7);

  const shovel = validateAndClampObjectSpec(ARCHETYPES.shovel).spec;
  assert.equal(shovel.physics.mass_kg, 2);
  assert.ok(shovel.affordances.includes('graspable') && shovel.affordances.includes('tool_dig'));

  const crate = validateAndClampObjectSpec(ARCHETYPES.crate).spec;
  assert.equal(crate.physics.mass_kg, 12);
  assert.ok(crate.affordances.includes('pushable') && crate.affordances.includes('climbable'));

  const barrel = validateAndClampObjectSpec(ARCHETYPES.barrel).spec;
  assert.equal(barrel.physics.mass_kg, 20);
  assert.ok(barrel.affordances.includes('container'));

  const ball = validateAndClampObjectSpec(ARCHETYPES.ball).spec;
  assert.equal(ball.physics.mass_kg, 0.5);

  const bench = validateAndClampObjectSpec(ARCHETYPES.bench).spec;
  assert.equal(bench.physics.mass_kg, 25);
  assert.ok(bench.affordances.includes('sittable'));

  const lantern = validateAndClampObjectSpec(ARCHETYPES.lantern).spec;
  assert.ok(lantern.affordances.includes('light_source') && lantern.affordances.includes('graspable'));

  const anvil = validateAndClampObjectSpec(ARCHETYPES.anvil).spec;
  assert.equal(anvil.physics.mass_kg, 60);
  assert.ok(anvil.affordances.includes('heavy'));

  const boulder = validateAndClampObjectSpec(ARCHETYPES.boulder).spec;
  assert.ok(boulder.physics.mass_kg <= 2000 && boulder.affordances.includes('climbable'));
});

test('G1.3 Drop from 40 m lands near creature +-1 m, sleeps, updates nav obstacle; 40-body cap dissolves oldest', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const mc = terrain.features.meadowCenter;
  const nav = placement.navigation;

  // Find flat obstacle-free meadow site around both creature & +3.5m drop target
  let creaturePos = { x: mc.x, z: mc.z };
  for (let r = 0; r <= 24; r += 2) {
    let found = false;
    for (let a = 0; a < 12; a++) {
      const x = mc.x + Math.cos((a / 12) * Math.PI * 2) * r;
      const z = mc.z + Math.sin((a / 12) * Math.PI * 2) * r;
      const tx = x + 3.5;
      if (!nav.isWalkable(x, z) || !nav.isWalkable(tx, z)) continue;
      const maxLocalSlope = Math.max(
        terrain.slopeDegreesAt(x, z),
        terrain.slopeDegreesAt(tx, z),
        terrain.slopeDegreesAt(tx - 1.8, z),
        terrain.slopeDegreesAt(tx + 1.8, z),
        terrain.slopeDegreesAt(tx, z - 1.8),
        terrain.slopeDegreesAt(tx, z + 1.8)
      );
      if (maxLocalSlope < 4.0) {
        const gapC = Math.min(...placement.objects.map((o) => Math.hypot(x - o.x, z - o.z) - (o.radius || 0)));
        const gapT = Math.min(...placement.objects.map((o) => Math.hypot(tx - o.x, z - o.z) - (o.radius || 0)));
        if (gapC >= 3.5 && gapT >= 3.5) {
          creaturePos = { x, z };
          found = true;
          break;
        }
      }
    }
    if (found) break;
  }

  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: creaturePos });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess, objects: placement.objects, creatureSpawn: creaturePos });

  const events = [];
  const visualUpdates = [];
  const spawner = createObjectSpawner({
    seed,
    physicsWorld: pw,
    heightAccess: terrain.heightAccess,
    objectsList: placement.objects,
    getCreatureState: () => ({ position: { x: creaturePos.x, y: terrain.heightAccess.getHeight(creaturePos.x, creaturePos.z), z: creaturePos.z }, heading: 0 }),
    onEvent: (e) => events.push(e),
    onVisualUpdate: (id, st) => visualUpdates.push({ id, ...st }),
  });

  // Drop crate from 40 m at offset distance 3.5 m bearing 0 -> (+3.5, 0)
  const dropSpec = {
    ...ARCHETYPES.crate,
    spawn: { mode: 'drop', near: 'creature', distance_m: 3.5, bearing_deg: 0, height_m: 40 },
  };
  const dropRes = spawner.spawnFromSpec(dropSpec);
  assert.equal(dropRes.ok, true);
  assert.equal(dropRes.pending, true);
  const targetX = dropRes.worldPos.x;
  const targetZ = dropRes.worldPos.z;

  // Step 0.7 s for 0.6s drop shimmer -> activates physics
  for (let i = 0; i < 45; i++) {
    spawner.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  const activeId = spawner.getActiveIds()[0];
  assert.ok(activeId, 'Dropped object should activate physics after 0.6 s shimmer');

  // Step up to 14 s for 40 m free-fall + impact + sleep
  let sleeping = false;
  for (let i = 0; i < 14 * 60; i++) {
    spawner.step(FIXED_DT);
    pw.step(FIXED_DT);
    const tr = pw.getTransform(activeId);
    if (tr && tr.sleeping) {
      sleeping = true;
      break;
    }
  }
  assert.equal(sleeping, true, '40 m dropped object should settle and sleep');

  const finalTr = pw.getTransform(activeId);
  const lateralErr = Math.hypot(finalTr.position.x - targetX, finalTr.position.z - targetZ);
  console.log(`# G1 40m drop: landing offset=${lateralErr.toFixed(3)} m, impactEvents=${events.filter((e) => e.type === 'object_impact').length}`);
  assert.ok(lateralErr <= 1.0, `Expected landing within +-1 m of target offset, got ${lateralErr.toFixed(3)} m`);
  assert.ok(events.some((e) => e.type === 'object_impact'), 'Should log high-energy landing impact event');

  // Sleeping object registers as dynamic nav obstacle and triggers replan if on path
  const planner = createCuriosityGoalPlanner({ seed, terrain, navigation: nav, spawn: creaturePos });
  planner.pickNextGoal(creaturePos);
  const obsList = pw.getSleepingObstacles();
  assert.ok(obsList.some((o) => o.id === activeId), 'Settled crate must appear in sleeping obstacles');

  // 40-body cap eviction with dissolve-out effect
  spawner.reset();
  pw.reset(creaturePos);
  events.length = 0;
  visualUpdates.length = 0;

  const first40Ids = [];
  for (let i = 0; i < 40; i++) {
    const r = spawner.spawnFromSpec(
      {
        ...ARCHETYPES.ball,
        spawn: { mode: 'materialize', near: 'point', point: [creaturePos.x + (i % 6) * 1.1, creaturePos.z + Math.floor(i / 6) * 1.1], distance_m: 1.0, height_m: 0.2 },
      },
      { immediatePhysics: true }
    );
    first40Ids.push(r.id);
  }
  assert.equal(spawner.getActiveIds().length, 40);
  assert.equal(pw.getDynamicCount(), 40);

  // Spawn 41st with materialize (1.2s) -> oldest immediately begins dissolve-out (0.8s)
  const capRes = spawner.spawnFromSpec({
    ...ARCHETYPES.crate,
    spawn: { mode: 'materialize', near: 'creature', distance_m: 2.0, bearing_deg: 90, height_m: 0.2 },
  });
  assert.equal(capRes.ok, true);
  assert.ok(
    events.some((e) => e.type === 'object_dissolve_start' && e.id === first40Ids[0] && e.reason === 'cap_evict'),
    'Oldest body must start dissolve-out when 41st object spawns'
  );
  assert.ok(
    visualUpdates.some((u) => u.id === first40Ids[0] && u.dissolve !== undefined),
    'Visual dissolve progress callback must fire for oldest evicted body'
  );

  // Advance 1.3s so dissolve-out (0.8s) completes and 41st materializes cleanly (<= 40 total)
  for (let i = 0; i < 80; i++) {
    spawner.step(FIXED_DT);
    pw.step(FIXED_DT);
  }
  assert.equal(pw.getDynamicCount(), 40, 'Dynamic body cap must remain 40');
  assert.equal(pw.getTransform(first40Ids[0]), null, 'Oldest body should be removed after dissolve-out');

  pw.dispose();
});

test('G1.4 Buoyancy: wooden crate floats while iron anvil sinks to seabed', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess });

  const spawner = createObjectSpawner({
    seed,
    physicsWorld: pw,
    heightAccess: terrain.heightAccess,
  });

  const crateRes = spawner.spawnFromSpec(ARCHETYPES.crate, {
    immediatePhysics: true,
    overridePos: { x: -110, y: 1.4, z: -110 },
  });
  const anvilRes = spawner.spawnFromSpec(ARCHETYPES.anvil, {
    immediatePhysics: true,
    overridePos: { x: -106, y: 1.4, z: -110 },
  });

  for (let s = 0; s < 14 * 60; s++) {
    spawner.step(FIXED_DT);
    pw.step(FIXED_DT);
  }

  const crateTr = pw.getTransform(crateRes.id);
  const anvilTr = pw.getTransform(anvilRes.id);
  const anvilSeabed = terrain.heightAccess.getHeight(anvilTr.position.x, anvilTr.position.z);

  console.log(`# G1 water test: crateY=${crateTr.position.y.toFixed(3)}m, anvilY=${anvilTr.position.y.toFixed(3)}m (seabed=${anvilSeabed.toFixed(3)}m)`);
  assert.ok(crateTr.position.y > -0.3 && crateTr.position.y < 0.6, `Wooden crate should float at waterline, got y=${crateTr.position.y.toFixed(3)}m`);
  assert.ok(anvilTr.position.y < anvilSeabed + 0.5, `Iron anvil should sink to seabed (${anvilSeabed.toFixed(2)}m), got y=${anvilTr.position.y.toFixed(2)}m`);

  pw.dispose();
});

test('G1.5 Mock spawnFromText: 11 phrases return valid specs, composed lantern on a pole has light_source, unknown phrase refuses cleanly', async () => {
  const seed = '41827';
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const pw = createPhysicsWorld({ seed, terrain, heightAccess: terrain.heightAccess });
  await pw.init({ seed, terrain, heightAccess: terrain.heightAccess });

  const spawner = createObjectSpawner({
    seed,
    physicsWorld: pw,
    heightAccess: terrain.heightAccess,
    getCreatureState: () => ({ position: { x: 0, y: 2, z: 0 }, heading: 0 }),
  });

  const phrases = [
    'drop a piano from the sky',
    'materialize a shovel',
    'wooden crate',
    'oak barrel',
    'bouncy ball',
    'park bench',
    'wooden chair',
    'brass lantern',
    'heavy iron anvil',
    'granite boulder',
    'a lantern on a pole',
  ];

  for (const phrase of phrases) {
    const res = await spawner.spawnFromText(phrase, { useGemini: false });
    assert.equal(res.ok, true, `Phrase "${phrase}" should succeed`);
    assert.ok(res.spec && res.spec.parts.length >= 1);
  }

  // Composed lantern on a pole verification
  const poleLast = spawner.getLastSpecRecord();
  assert.equal(poleLast.spec.name, 'Lantern on a Pole');
  assert.ok(poleLast.spec.parts.length >= 5, 'Composed lantern on a pole should have multi-part geometry');
  assert.ok(poleLast.spec.affordances.includes('light_source'), 'Composed lantern on a pole must include light_source');

  // Unknown request refuses cleanly without placeholder cube
  const beforeCount = spawner.getPendingIds().length + spawner.getActiveIds().length;
  const badRes = await spawner.spawnFromText('blargleflux xyzzy quantum sadness', { useGemini: false });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.refused, true);
  const afterCount = spawner.getPendingIds().length + spawner.getActiveIds().length;
  assert.equal(afterCount, beforeCount, 'Refused phrase must spawn nothing');

  pw.dispose();
});
