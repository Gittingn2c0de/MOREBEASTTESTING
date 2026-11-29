// Pure JS Rapier (@dimforge/rapier3d-compat) physics engine wrapper for P1/G1/H1/I1/S1/B5.
// Zero Three.js or DOM imports. All physics quantities in SI metres / kg / seconds.

import RAPIER from '@dimforge/rapier3d-compat';
import { createNoise, createRng, hashSeed } from '../noise.js';

export const FIXED_DT = 1 / 60;
export const MAX_SUBSTEPS_PER_FRAME = 4;
export const MAX_DYNAMIC_BODIES = 40;
export const WATER_DENSITY = 1000;
export const GRAVITY_MPS2 = 9.81;

// 16-bit collision group bitmasks -> 32-bit Rapier InteractionGroups ((membership << 16) | filter)
export const GROUP_TERRAIN = 0x0001;
export const GROUP_STATIC = 0x0002;
export const GROUP_DYNAMIC = 0x0004;
export const GROUP_CREATURE = 0x0008;
export const GROUP_HAND = 0x0010;
export const GROUP_CARRIED = 0x0020;

export function makeInteractionGroups(membership, filter) {
  return (((membership & 0xffff) << 16) | (filter & 0xffff)) >>> 0;
}

const GROUPS_TERRAIN = makeInteractionGroups(GROUP_TERRAIN, GROUP_DYNAMIC | GROUP_HAND | GROUP_CARRIED);
const GROUPS_STATIC = makeInteractionGroups(GROUP_STATIC, GROUP_DYNAMIC | GROUP_CREATURE | GROUP_HAND | GROUP_CARRIED);
const GROUPS_DYNAMIC = makeInteractionGroups(GROUP_DYNAMIC, GROUP_TERRAIN | GROUP_STATIC | GROUP_DYNAMIC | GROUP_CREATURE | GROUP_HAND | GROUP_CARRIED);
const GROUPS_CREATURE = makeInteractionGroups(GROUP_CREATURE, GROUP_STATIC | GROUP_DYNAMIC | GROUP_HAND);
const GROUPS_KCC_QUERY = makeInteractionGroups(GROUP_CREATURE, GROUP_STATIC | GROUP_DYNAMIC);
const GROUPS_CARRIED = makeInteractionGroups(GROUP_CARRIED, GROUP_TERRAIN | GROUP_STATIC | GROUP_DYNAMIC);
const GROUPS_HAND = makeInteractionGroups(GROUP_HAND, GROUP_TERRAIN | GROUP_STATIC | GROUP_DYNAMIC | GROUP_CREATURE);

let _rapierInitPromise = null;
export async function ensureRapierInit() {
  if (!_rapierInitPromise) {
    _rapierInitPromise = RAPIER.init();
  }
  await _rapierInitPromise;
  return RAPIER;
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function eulerDegToQuat(rotDeg = [0, 0, 0]) {
  const rx = ((rotDeg[0] || 0) * Math.PI) / 180;
  const ry = ((rotDeg[1] || 0) * Math.PI) / 180;
  const rz = ((rotDeg[2] || 0) * Math.PI) / 180;
  return eulerRadToQuat(rx, ry, rz);
}

// Intrinsic XYZ Euler -> Quaternion (matches Three.js Euler default 'XYZ')
function eulerRadToQuat(x = 0, y = 0, z = 0) {
  const c1 = Math.cos(x * 0.5);
  const c2 = Math.cos(y * 0.5);
  const c3 = Math.cos(z * 0.5);
  const s1 = Math.sin(x * 0.5);
  const s2 = Math.sin(y * 0.5);
  const s3 = Math.sin(z * 0.5);
  return {
    x: s1 * c2 * c3 + c1 * s2 * s3,
    y: c1 * s2 * c3 - s1 * c2 * s3,
    z: c1 * c2 * s3 + s1 * s2 * c3,
    w: c1 * c2 * c3 - s1 * s2 * s3,
  };
}

function estimatePartVolumeAndBounds(part) {
  const shape = part.shape || 'box';
  const sz = part.size || [];
  const he = part.halfExtents
    ? (Array.isArray(part.halfExtents)
      ? part.halfExtents
      : [part.halfExtents.x, part.halfExtents.y, part.halfExtents.z])
    : null;
  if (shape === 'sphere') {
    const r = Math.max(0.03, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.35));
    return {
      volume: (4 / 3) * Math.PI * r * r * r,
      hx: r,
      hy: r,
      hz: r,
    };
  }
  if (shape === 'cylinder') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.3));
    const h = Math.max(0.04, part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.8);
    return {
      volume: Math.PI * r * r * h,
      hx: r,
      hy: h * 0.5,
      hz: r,
    };
  }
  if (shape === 'capsule') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.25));
    const h = Math.max(0.04, part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.7);
    const cylH = Math.max(0, h - 2 * r);
    return {
      volume: Math.PI * r * r * cylH + (4 / 3) * Math.PI * r * r * r,
      hx: r,
      hy: h * 0.5,
      hz: r,
    };
  }
  if (shape === 'cone') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.3));
    const h = Math.max(0.04, part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.6);
    return {
      volume: (1 / 3) * Math.PI * r * r * h,
      hx: r,
      hy: h * 0.5,
      hz: r,
    };
  }
  const wx = Math.max(0.04, he ? he[0] * 2 : (sz[0] ?? 0.6));
  const wy = Math.max(0.04, he ? he[1] * 2 : (sz[1] ?? 0.6));
  const wz = Math.max(0.04, he ? he[2] * 2 : (sz[2] ?? 0.6));
  return {
    volume: wx * wy * wz,
    hx: wx * 0.5,
    hy: wy * 0.5,
    hz: wz * 0.5,
  };
}

function buildColliderDescFromPart(part, densityPerVolume, friction, restitution, frictionCombineRule) {
  const shape = part.shape || 'box';
  const sz = part.size || [];
  const he = part.halfExtents
    ? (Array.isArray(part.halfExtents)
      ? part.halfExtents
      : [part.halfExtents.x, part.halfExtents.y, part.halfExtents.z])
    : null;
  let desc;
  if (shape === 'sphere') {
    const r = Math.max(0.03, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.35));
    desc = RAPIER.ColliderDesc.ball(r);
  } else if (shape === 'cylinder') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.3));
    const hh = Math.max(0.02, (part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.8) * 0.5);
    desc = RAPIER.ColliderDesc.cylinder(hh, r);
  } else if (shape === 'capsule') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.25));
    const fullH = Math.max(2 * r + 0.02, part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.7);
    const hh = Math.max(0.01, fullH * 0.5 - r);
    desc = RAPIER.ColliderDesc.capsule(hh, r);
  } else if (shape === 'cone') {
    const r = Math.max(0.02, part.radius ?? he?.[0] ?? (sz[0] ? sz[0] * 0.5 : 0.3));
    const hh = Math.max(0.02, (part.height ?? (he ? he[1] * 2 : undefined) ?? sz[1] ?? 0.6) * 0.5);
    desc = RAPIER.ColliderDesc.cone(hh, r);
  } else if (shape === 'hull' && part.points && part.points.length >= 4) {
    const arr = part.points instanceof Float32Array ? part.points : new Float32Array(part.points);
    desc = RAPIER.ColliderDesc.convexHull(arr) || RAPIER.ColliderDesc.cuboid(0.3, 0.3, 0.3);
  } else {
    const hx = Math.max(0.02, he ? he[0] : (sz[0] ?? 0.6) * 0.5);
    const hy = Math.max(0.02, he ? he[1] : (sz[1] ?? 0.6) * 0.5);
    const hz = Math.max(0.02, he ? he[2] : (sz[2] ?? 0.6) * 0.5);
    desc = RAPIER.ColliderDesc.cuboid(hx, hy, hz);
  }

  if (part.pos) {
    desc.setTranslation(part.pos[0] || 0, part.pos[1] || 0, part.pos[2] || 0);
  }
  if (part.rot_deg) {
    desc.setRotation(eulerDegToQuat(part.rot_deg));
  } else if (part.rot) {
    desc.setRotation(eulerRadToQuat(part.rot[0] || 0, part.rot[1] || 0, part.rot[2] || 0));
  }
  if (densityPerVolume > 0) desc.setDensity(densityPerVolume);
  desc.setFriction(friction);
  desc.setRestitution(restitution);
  if (frictionCombineRule !== undefined) {
    desc.setFrictionCombineRule(frictionCombineRule);
  }
  return desc;
}

/**
 * Generate rock hull vertices matching render/objects.js buildRockGeometry displacement
 * so convexHull physics matches rendered rocks cleanly.
 */
function buildRockHullPoints(seedTag, sx, sy, sz) {
  const noise = createNoise(seedTag);
  const phi = (1 + Math.sqrt(5)) / 2;
  const baseVerts = [
    [-1, phi, 0], [1, phi, 0], [-1, -phi, 0], [1, -phi, 0],
    [0, -1, phi], [0, 1, phi], [0, -1, -phi], [0, 1, -phi],
    [phi, 0, -1], [phi, 0, 1], [-phi, 0, -1], [-phi, 0, 1],
  ];
  const baseFaces = [
    [0, 11, 5], [0, 5, 1], [0, 1, 7], [0, 7, 10], [0, 10, 11],
    [1, 5, 9], [5, 11, 4], [11, 10, 2], [10, 7, 6], [7, 1, 8],
    [3, 9, 4], [3, 4, 2], [3, 2, 6], [3, 6, 8], [3, 8, 9],
    [4, 9, 5], [2, 4, 11], [6, 2, 10], [8, 6, 7], [9, 8, 1],
  ];
  // 1-level subdivision (42 vertices)
  const verts = baseVerts.map((v) => {
    const l = Math.hypot(v[0], v[1], v[2]);
    return [v[0] / l, v[1] / l, v[2] / l];
  });
  const midCache = new Map();
  const addMid = (a, b) => {
    const key = a < b ? `${a}_${b}` : `${b}_${a}`;
    if (midCache.has(key)) return midCache.get(key);
    const va = verts[a];
    const vb = verts[b];
    const mx = (va[0] + vb[0]) * 0.5;
    const my = (va[1] + vb[1]) * 0.5;
    const mz = (va[2] + vb[2]) * 0.5;
    const l = Math.hypot(mx, my, mz) || 1;
    const idx = verts.length;
    verts.push([mx / l, my / l, mz / l]);
    midCache.set(key, idx);
    return idx;
  };
  for (const [a, b, c] of baseFaces) {
    addMid(a, b);
    addMid(b, c);
    addMid(c, a);
  }

  const out = new Float32Array(verts.length * 3);
  let maxHoriz = 0;
  for (let i = 0; i < verts.length; i++) {
    const [nx, ny, nz] = verts[i];
    const broad = noise.fbm(nx * 1.85 + 3.1, nz * 1.85 - 2.7 + ny * 1.3, { octaves: 3 });
    const ridge = noise.ridged(nx * 2.9 - 5.4, nz * 2.9 + ny * 2.1, { octaves: 2, sharpness: 1.35 });
    const disp = 0.84 + broad * 0.24 + (ridge - 0.35) * 0.2;

    const lx = (nx * disp + ny * 0.12) * sx;
    const ly = (ny < 0 ? ny * 0.42 - 0.14 : Math.pow(ny, 0.85) * disp * 1.05) * sy;
    const lz = (nz * disp) * sz;

    out[i * 3] = lx;
    out[i * 3 + 1] = ly;
    out[i * 3 + 2] = lz;
    const rXZ = Math.hypot(lx, lz);
    if (rXZ > maxHoriz) maxHoriz = rXZ;
  }
  return { points: out, maxHorizRadius: maxHoriz };
}

export function createPhysicsWorld(options = {}) {
  const terrainFriction = options.terrainFriction ?? 0.6;
  const maxDynamicBodies = options.maxDynamicBodies ?? MAX_DYNAMIC_BODIES;
  const contactBufferCap = options.contactBufferCap ?? 256;

  let seed = String(options.seed ?? '41827');
  let rng = createRng(hashSeed(`${seed}:physics`));
  let heightAccess = options.heightAccess ?? options.terrain?.heightAccess ?? null;
  let onBeforeRemove = typeof options.onBeforeRemove === 'function' ? options.onBeforeRemove : null;

  let world = null;
  let eventQueue = null;
  let terrainBody = null;
  let terrainCollider = null;
  let heightfieldColMajor = null;

  let creatureBody = null;
  let creatureCollider = null;
  let kcc = null;
  let creatureCapsuleSpec = { radius: 0.28, halfHeight: 0.57, totalHeight: 1.7 };

  let accumulator = 0;
  let stepCount = 0;
  let lastStepMs = 0;
  let lastContactsPerStep = 0;
  let nextBodySeq = 1;
  let nextStaticSeq = 1;

  const staticRecords = new Map(); // id -> record
  const dynamicRecords = new Map(); // id -> record
  const handSlots = new Map(); // slotKey -> { parts: Array<{ body, collider }> }
  const colliderHandleToRecord = new Map(); // colliderHandle -> { kind, id, partIdx }
  const dynamicOrder = []; // FIFO ids

  const contactRing = []; // circular array of contact event records
  const pendingImpactEvents = [];
  const pendingCreatureContacts = [];
  const pendingStructureImpacts = [];
  const preStepDynVel = new Map();
  let lastTerrainRebuildMs = 0;
  let lastSleepingKey = '';
  let cachedSleepingObstacles = [];
  let mismatchReport = {};

  function pushContactEvent(ev) {
    if (contactRing.length >= contactBufferCap) {
      contactRing.shift();
    }
    contactRing.push(ev);
  }

  function registerColliderHandle(collider, meta) {
    if (!collider) return;
    colliderHandleToRecord.set(collider.handle, meta);
  }

  function unregisterColliderHandlesForRecord(record) {
    if (!record?.colliders) return;
    for (const c of record.colliders) {
      colliderHandleToRecord.delete(c.handle);
    }
  }

  function rebuildTerrainCollider(nextHeightAccess = heightAccess) {
    if (!world || !nextHeightAccess) return 0;
    const t0 = performance.now();
    heightAccess = nextHeightAccess;

    if (terrainCollider) {
      colliderHandleToRecord.delete(terrainCollider.handle);
      world.removeCollider(terrainCollider, true);
      terrainCollider = null;
    }
    if (!terrainBody) {
      const rbDesc = RAPIER.RigidBodyDesc.fixed().setTranslation(0, 0, 0);
      terrainBody = world.createRigidBody(rbDesc);
    }

    const seg = heightAccess.segments;
    heightfieldColMajor = heightAccess.toRapierColumnMajor(heightfieldColMajor);
    const hfDesc = RAPIER.ColliderDesc.heightfield(
      seg,
      seg,
      heightfieldColMajor,
      { x: heightAccess.worldSize, y: 1.0, z: heightAccess.worldSize },
      RAPIER.HeightFieldFlags?.FIX_INTERNAL_EDGES ?? 1
    );
    hfDesc.setFriction(terrainFriction);
    hfDesc.setRestitution(0.05);
    hfDesc.setCollisionGroups(GROUPS_TERRAIN);
    hfDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

    terrainCollider = world.createCollider(hfDesc, terrainBody);
    registerColliderHandle(terrainCollider, { kind: 'terrain', id: 'terrain' });
    refreshQueryPipeline();
    lastTerrainRebuildMs = performance.now() - t0;
    return lastTerrainRebuildMs;
  }

  function wakeBodiesInBounds(bounds) {
    if (!world || !bounds) return 0;
    let woken = 0;
    for (const rec of dynamicRecords.values()) {
      if (!rec?.body?.isDynamic() || rec.isCarried) continue;
      const p = rec.body.translation();
      const pad = (rec.navRadius ?? 0.5) + 0.4;
      if (
        p.x >= bounds.minX - pad &&
        p.x <= bounds.maxX + pad &&
        p.z >= bounds.minZ - pad &&
        p.z <= bounds.maxZ + pad
      ) {
        rec.body.wakeUp();
        woken++;
      }
    }
    return woken;
  }

  function refreshQueryPipeline() {
    if (!world) return;
    world.propagateModifiedBodyPositionsToColliders();
    const prevDt = world.timestep;
    world.timestep = 0;
    world.step();
    world.timestep = prevDt;
  }

  function buildStaticObjectColliders(objects = [], curTerrain = null) {
    for (const rec of staticRecords.values()) {
      unregisterColliderHandlesForRecord(rec);
      if (world && rec.body) {
        world.removeRigidBody(rec.body);
      }
    }
    staticRecords.clear();

    const propRng = createRng(hashSeed(`${seed}:render-props`));
    const ha = heightAccess;
    const sampleY = (x, z) => (ha ? ha.getHeight(x, z) : curTerrain ? curTerrain.sampleHeight(x, z) : 0);

    const mismatches = {
      rock: { count: 0, maxMismatchM: 0, sumMismatchM: 0, worstId: null },
      tree: { count: 0, maxMismatchM: 0, sumMismatchM: 0, worstId: null },
      structure: { count: 0, maxMismatchM: 0, sumMismatchM: 0, worstId: null },
      landmark: { count: 0, maxMismatchM: 0, sumMismatchM: 0, worstId: null },
    };

    const recordMismatch = (type, id, colliderRadius, navRadius) => {
      const m = mismatches[type];
      if (!m) return;
      const diff = Math.abs(colliderRadius - navRadius);
      m.count++;
      m.sumMismatchM += diff;
      if (diff > m.maxMismatchM) {
        m.maxMismatchM = Number(diff.toFixed(4));
        m.worstId = id;
      }
    };

    // Match the exact RNG sequence per rock & tree as render/objects.js
    const rocks = objects.filter((o) => o.type === 'rock');
    const trees = objects.filter((o) => o.type === 'tree');
    const structure = objects.find((o) => o.type === 'structure');
    const landmark = objects.find((o) => o.type === 'landmark');

    // 1. Rocks
    for (let i = 0; i < rocks.length; i++) {
      const r = rocks[i];
      const rimMinH = Math.min(
        r.y,
        sampleY(r.x + r.radius * 0.6, r.z),
        sampleY(r.x - r.radius * 0.6, r.z),
        sampleY(r.x, r.z + r.radius * 0.6),
        sampleY(r.x, r.z - r.radius * 0.6)
      );
      const sinkY = rimMinH - 0.08 * r.radius;
      const heightSpan = Math.max(r.height, r.y - sinkY + r.height * 0.72);
      const sx = r.radius * (0.94 + propRng() * 0.16);
      const sz = r.radius * (0.9 + propRng() * 0.18);
      const sy = heightSpan;
      const rotX = (propRng() - 0.5) * 0.16;
      const rotZ = (propRng() - 0.5) * 0.16;
      propRng(); propRng(); propRng(); // shade, g, b consumes from render loop

      const rbDesc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(r.x, sinkY, r.z)
        .setRotation(eulerRadToQuat(rotX, r.rotation, rotZ));
      const body = world.createRigidBody(rbDesc);

      const { points, maxHorizRadius } = buildRockHullPoints(`${seed}:rock-geo`, sx, sy, sz);
      let desc = RAPIER.ColliderDesc.convexHull(points);
      let effR = maxHorizRadius;
      if (!desc) {
        effR = (sx + sz) * 0.5;
        desc = RAPIER.ColliderDesc.cylinder(sy * 0.45, effR);
        desc.setTranslation(0, sy * 0.45, 0);
      }
      desc.setFriction(0.72);
      desc.setRestitution(0.1);
      desc.setCollisionGroups(GROUPS_STATIC);
      desc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

      const col = world.createCollider(desc, body);
      const rec = { id: r.id, kind: 'static', type: 'rock', body, colliders: [col], object: r };
      staticRecords.set(r.id, rec);
      registerColliderHandle(col, { kind: 'static', id: r.id, type: 'rock' });
      recordMismatch('rock', r.id, effR, r.radius);
    }

    // 2. Trees (trunk cylinder collider matching navigation trunk radius)
    for (let i = 0; i < trees.length; i++) {
      const t = trees[i];
      const rimMinH = Math.min(
        t.y,
        sampleY(t.x + t.radius * 0.85, t.z),
        sampleY(t.x - t.radius * 0.85, t.z),
        sampleY(t.x, t.z + t.radius * 0.85),
        sampleY(t.x, t.z - t.radius * 0.85)
      );
      const groundedY = rimMinH - 0.12;
      const rotX = (propRng() - 0.5) * 0.06;
      const rotZ = (propRng() - 0.5) * 0.06;
      propRng(); propRng(); propRng(); // trunk/canopy tint RNG parity

      const trunkHalfH = Math.max(1.2, t.height * 0.44);
      const trunkR = t.radius * 0.92;

      const rbDesc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(t.x, groundedY, t.z)
        .setRotation(eulerRadToQuat(rotX, t.rotation, rotZ));
      const body = world.createRigidBody(rbDesc);

      const desc = RAPIER.ColliderDesc.cylinder(trunkHalfH, trunkR);
      desc.setTranslation(0, trunkHalfH, 0);
      desc.setFriction(0.65);
      desc.setRestitution(0.08);
      desc.setCollisionGroups(GROUPS_STATIC);
      desc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);

      const col = world.createCollider(desc, body);
      const rec = { id: t.id, kind: 'static', type: 'tree', body, colliders: [col], object: t };
      staticRecords.set(t.id, rec);
      registerColliderHandle(col, { kind: 'static', id: t.id, type: 'tree' });
      recordMismatch('tree', t.id, trunkR, t.radius);
    }

    // 3. Watchpost Structure (box compound with doorway at +Z kept OPEN!)
    if (structure) {
      const corners = [
        sampleY(structure.x + 2.6, structure.z + 2.2),
        sampleY(structure.x - 2.6, structure.z + 2.2),
        sampleY(structure.x + 2.6, structure.z - 2.2),
        sampleY(structure.x - 2.6, structure.z - 2.2),
      ];
      const minCornerH = Math.min(structure.y, ...corners);
      const sinkNeeded = Math.max(0.55, structure.y - minCornerH + 0.45);
      const plinthTop = 0.36;
      const plinthHeight = sinkNeeded + plinthTop;
      const wallBase = plinthTop;
      const wallH = 2.45;
      const wallThick = 0.28;
      const doorHalfW = 0.58;
      const frontPierW = 2.4 - doorHalfW;
      const frontZ = 1.9 - wallThick * 0.5;

      const rbDesc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(structure.x, structure.y, structure.z)
        .setRotation(eulerRadToQuat(0, structure.rotation, 0));
      const body = world.createRigidBody(rbDesc);

      const partBoxes = [
        // Foundation plinth (top surface at y = 0.36)
        { size: [5.15, plinthHeight, 4.15], pos: [0, plinthTop - plinthHeight * 0.5, 0] },
        // Threshold stone step in front of doorway (+Z)
        { size: [1.55, 0.24, 0.72], pos: [0, 0.14, 2.28] },
        // Back wall (-Z) solid masonry
        { size: [4.8, wallH, wallThick], pos: [0, wallBase + wallH * 0.5, -1.9 + wallThick * 0.5] },
        // Front wall (+Z) left and right piers — keeping [-0.58..+0.58] x [0.36..2.38] doorway OPEN!
        { size: [frontPierW, wallH, wallThick], pos: [-(doorHalfW + frontPierW * 0.5), wallBase + wallH * 0.5, frontZ] },
        { size: [frontPierW, wallH, wallThick], pos: [doorHalfW + frontPierW * 0.5, wallBase + wallH * 0.5, frontZ] },
        // Lintel above front doorway
        { size: [doorHalfW * 2 + 0.08, 0.44, wallThick], pos: [0, wallBase + 2.02 + 0.22, frontZ] },
        // Side walls (±X)
        { size: [wallThick, wallH, 3.8], pos: [-(2.4 - wallThick * 0.5), wallBase + wallH * 0.5, 0] },
        { size: [wallThick, wallH, 3.8], pos: [2.4 - wallThick * 0.5, wallBase + wallH * 0.5, 0] },
      ];
      // Pitched slate roof panels
      const roofPeakH = 1.05;
      const slopeAngle = Math.atan2(roofPeakH, 1.95);
      const slopeRun = Math.hypot(1.95, roofPeakH) + 0.46;
      const panelMidY = wallBase + wallH + roofPeakH * 0.5 + 0.03;
      const panelOffZ = 1.95 * 0.5 + 0.08;
      partBoxes.push(
        { size: [5.55, 0.12, slopeRun], pos: [0, panelMidY, panelOffZ], rot: [slopeAngle, 0, 0] },
        { size: [5.55, 0.12, slopeRun], pos: [0, panelMidY, -panelOffZ], rot: [-slopeAngle, 0, 0] }
      );

      const cols = [];
      for (let pi = 0; pi < partBoxes.length; pi++) {
        const pb = partBoxes[pi];
        const d = RAPIER.ColliderDesc.cuboid(pb.size[0] * 0.5, pb.size[1] * 0.5, pb.size[2] * 0.5);
        d.setTranslation(pb.pos[0], pb.pos[1], pb.pos[2]);
        if (pb.rot) {
          d.setRotation(eulerRadToQuat(pb.rot[0], pb.rot[1], pb.rot[2]));
        }
        d.setFriction(0.7);
        d.setRestitution(0.05);
        d.setCollisionGroups(GROUPS_STATIC);
        d.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
        const c = world.createCollider(d, body);
        cols.push(c);
        registerColliderHandle(c, { kind: 'static', id: structure.id, type: 'structure', partIdx: pi });
      }
      staticRecords.set(structure.id, {
        id: structure.id,
        kind: 'static',
        type: 'structure',
        body,
        colliders: cols,
        object: structure,
      });
      // Outer footprint corner radius of plinth: hypot(2.575, 2.075) = 3.307 vs nav radius 3.30
      const structBoundR = Math.hypot(5.15 * 0.5, 4.15 * 0.5);
      recordMismatch('structure', structure.id, structBoundR, structure.radius);
    }

    // 4. Landmark standing stone
    if (landmark) {
      const minRimH = Math.min(
        landmark.y,
        sampleY(landmark.x + 1.1, landmark.z),
        sampleY(landmark.x - 1.1, landmark.z),
        sampleY(landmark.x, landmark.z + 1.1),
        sampleY(landmark.x, landmark.z - 1.1)
      );
      const sinkOffset = Math.max(0.35, landmark.y - minRimH + 0.25);
      const totalH = landmark.height + sinkOffset;

      const rbDesc = RAPIER.RigidBodyDesc.fixed()
        .setTranslation(landmark.x, landmark.y, landmark.z)
        .setRotation(eulerRadToQuat(0, landmark.rotation, 0));
      const body = world.createRigidBody(rbDesc);

      const cols = [];
      // Main monolith column
      const stoneDesc = RAPIER.ColliderDesc.cylinder(totalH * 0.5, 0.72);
      stoneDesc.setTranslation(0, totalH * 0.5 - sinkOffset, 0);
      stoneDesc.setFriction(0.72);
      stoneDesc.setCollisionGroups(GROUPS_STATIC);
      stoneDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const cMain = world.createCollider(stoneDesc, body);
      cols.push(cMain);
      registerColliderHandle(cMain, { kind: 'static', id: landmark.id, type: 'landmark', partIdx: 0 });

      // Cairns collar ring matching nav footprint (~1.35 m)
      const cairnDesc = RAPIER.ColliderDesc.cylinder(0.35, landmark.radius * 0.92);
      cairnDesc.setTranslation(0, 0.1, 0);
      cairnDesc.setFriction(0.72);
      cairnDesc.setCollisionGroups(GROUPS_STATIC);
      cairnDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const cCairn = world.createCollider(cairnDesc, body);
      cols.push(cCairn);
      registerColliderHandle(cCairn, { kind: 'static', id: landmark.id, type: 'landmark', partIdx: 1 });

      staticRecords.set(landmark.id, {
        id: landmark.id,
        kind: 'static',
        type: 'landmark',
        body,
        colliders: cols,
        object: landmark,
      });
      recordMismatch('landmark', landmark.id, landmark.radius * 0.92, landmark.radius);
    }

    for (const k of Object.keys(mismatches)) {
      const m = mismatches[k];
      m.meanMismatchM = m.count > 0 ? Number((m.sumMismatchM / m.count).toFixed(4)) : 0;
      delete m.sumMismatchM;
    }
    mismatchReport = mismatches;
    return mismatchReport;
  }

  function createCreatureCapsule(spawn = { x: 0, z: 0 }) {
    if (!world) return;
    if (creatureCollider) {
      colliderHandleToRecord.delete(creatureCollider.handle);
      creatureCollider = null;
    }
    if (creatureBody) {
      world.removeRigidBody(creatureBody);
      creatureBody = null;
    }
    if (!kcc) {
      kcc = world.createCharacterController(0.02);
      kcc.enableAutostep(0.3, 0.2, true);
      kcc.setSlideEnabled(true);
      kcc.setMaxSlopeClimbAngle((42 * Math.PI) / 180);
      kcc.setApplyImpulsesToDynamicBodies(true);
      kcc.setCharacterMass(68);
    }

    const groundY = heightAccess ? heightAccess.getHeight(spawn.x, spawn.z) : 0;
    const centerY = groundY + creatureCapsuleSpec.halfHeight + creatureCapsuleSpec.radius;
    const rbDesc = RAPIER.RigidBodyDesc.kinematicPositionBased().setTranslation(spawn.x, centerY, spawn.z);
    creatureBody = world.createRigidBody(rbDesc);

    const colDesc = RAPIER.ColliderDesc.capsule(creatureCapsuleSpec.halfHeight, creatureCapsuleSpec.radius);
    colDesc.setCollisionGroups(GROUPS_CREATURE);
    colDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
    creatureCollider = world.createCollider(colDesc, creatureBody);
    registerColliderHandle(creatureCollider, { kind: 'creature', id: 'creature-0' });
  }

  async function init(overrideOpts = {}) {
    await ensureRapierInit();

    if (overrideOpts.seed !== undefined) {
      seed = String(overrideOpts.seed);
      rng = createRng(hashSeed(`${seed}:physics`));
    }
    const nextHa = overrideOpts.heightAccess ?? overrideOpts.terrain?.heightAccess ?? heightAccess;
    const curTerrain = overrideOpts.terrain ?? null;
    const nextObjects = overrideOpts.objects ?? overrideOpts.placement?.objects ?? options.objects ?? [];
    const spawn = overrideOpts.creatureSpawn ?? options.creatureSpawn ?? { x: 0, z: 0 };

    dispose();

    world = new RAPIER.World({ x: 0, y: -GRAVITY_MPS2, z: 0 });
    world.timestep = FIXED_DT;
    world.lengthUnit = 1.0;
    eventQueue = new RAPIER.EventQueue(true);

    if (nextHa) {
      rebuildTerrainCollider(nextHa);
    }
    if (nextObjects && nextObjects.length > 0) {
      buildStaticObjectColliders(nextObjects, curTerrain);
    }
    createCreatureCapsule(spawn);

    accumulator = 0;
    stepCount = 0;
    lastStepMs = 0;
    lastContactsPerStep = 0;
    contactRing.length = 0;
    lastSleepingKey = '';
    cachedSleepingObstacles = [];
    refreshQueryPipeline();
    return true;
  }

  function addStatic(spec = {}) {
    if (!world) throw new Error('Physics world not initialized');
    const id = spec.id || `static-${nextStaticSeq++}`;
    if (staticRecords.has(id)) {
      remove(id);
    }
    const pos = Array.isArray(spec.position)
      ? { x: spec.position[0], y: spec.position[1], z: spec.position[2] }
      : (spec.position || { x: spec.x ?? 0, y: spec.y ?? 0, z: spec.z ?? 0 });
    const rot = spec.rot_deg
      ? eulerDegToQuat(spec.rot_deg)
      : spec.rot
        ? eulerRadToQuat(spec.rot[0], spec.rot[1], spec.rot[2])
        : (spec.rotationQuat || { x: 0, y: 0, z: 0, w: 1 });

    const rbDesc = RAPIER.RigidBodyDesc.fixed()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation(rot);
    const body = world.createRigidBody(rbDesc);

    const parts = Array.isArray(spec.parts) && spec.parts.length > 0
      ? spec.parts
      : [{ ...spec, pos: undefined, rot: undefined, rot_deg: undefined }];
    const friction = clamp(spec.friction ?? 0.65, 0, 1.5);
    const restitution = clamp(spec.restitution ?? 0.1, 0, 0.8);
    const cols = [];

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const desc = buildColliderDescFromPart(part, 0, friction, restitution, spec.frictionCombineRule);
      desc.setCollisionGroups(spec.collisionGroups ?? GROUPS_STATIC);
      let activeEvents = RAPIER.ActiveEvents.COLLISION_EVENTS;
      if (spec.contactForceEvents) {
        activeEvents |= RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
      }
      desc.setActiveEvents(activeEvents);
      if (spec.contactForceThreshold !== undefined) {
        desc.setContactForceEventThreshold(spec.contactForceThreshold);
      }
      const c = world.createCollider(desc, body);
      cols.push(c);
      registerColliderHandle(c, { kind: 'static', id, partIdx: i, partMeta: part.meta || null });
    }

    const rec = {
      id,
      kind: 'static',
      type: spec.type || 'structure_part',
      body,
      colliders: cols,
      userData: spec.userData || null,
    };
    staticRecords.set(id, rec);
    return id;
  }

  function evictOldestIfNeeded() {
    while (dynamicOrder.length >= maxDynamicBodies) {
      let evictIdx = -1;
      for (let i = 0; i < dynamicOrder.length; i++) {
        const candId = dynamicOrder[i];
        const rec = dynamicRecords.get(candId);
        if (rec && !rec.protected) {
          evictIdx = i;
          break;
        }
      }
      if (evictIdx === -1) evictIdx = 0;
      const oldestId = dynamicOrder[evictIdx];
      const rec = dynamicRecords.get(oldestId);
      if (rec && onBeforeRemove) {
        try {
          onBeforeRemove(
            { id: rec.id, position: rec.body.translation(), userData: rec.userData },
            'cap_evict'
          );
        } catch {
          // Ignore callback error
        }
      }
      remove(oldestId);
    }
  }

  function addDynamic(spec = {}) {
    if (!world) throw new Error('Physics world not initialized');
    evictOldestIfNeeded();

    const id = spec.id || `dyn-${nextBodySeq++}`;
    if (dynamicRecords.has(id)) {
      remove(id);
    }

    const pos = Array.isArray(spec.position)
      ? { x: spec.position[0], y: spec.position[1], z: spec.position[2] }
      : (spec.position || { x: spec.x ?? 0, y: spec.y ?? 5, z: spec.z ?? 0 });
    const rot = spec.rot_deg
      ? eulerDegToQuat(spec.rot_deg)
      : spec.rot
        ? eulerRadToQuat(spec.rot[0], spec.rot[1], spec.rot[2])
        : (spec.rotationQuat || { x: 0, y: 0, z: 0, w: 1 });

    const parts = Array.isArray(spec.parts) && spec.parts.length > 0
      ? spec.parts
      : [{ ...spec, pos: undefined, rot: undefined, rot_deg: undefined }];
    let totalVol = 0;
    let maxHx = 0.1;
    let maxHy = 0.1;
    let maxHz = 0.1;
    for (const p of parts) {
      const est = estimatePartVolumeAndBounds(p);
      totalVol += est.volume;
      const ox = Math.abs(p.pos?.[0] || 0);
      const oy = Math.abs(p.pos?.[1] || 0);
      const oz = Math.abs(p.pos?.[2] || 0);
      if (ox + est.hx > maxHx) maxHx = ox + est.hx;
      if (oy + est.hy > maxHy) maxHy = oy + est.hy;
      if (oz + est.hz > maxHz) maxHz = oz + est.hz;
    }
    totalVol = Math.max(1e-4, Math.min(totalVol, 8 * maxHx * maxHy * maxHz));

    let density;
    let massKg;
    if (Number.isFinite(spec.mass_kg) && spec.mass_kg > 0) {
      massKg = clamp(spec.mass_kg, 0.05, 2000);
      density = massKg / totalVol;
    } else {
      density = clamp(spec.density ?? 650, 25, 12000);
      massKg = clamp(density * totalVol, 0.05, 2000);
      density = massKg / totalVol;
    }

    const friction = clamp(spec.friction ?? 0.6, 0, 1.5);
    const restitution = clamp(spec.restitution ?? 0.12, 0, 0.8);
    const ccd = spec.ccd ?? true;

    const rbDesc = RAPIER.RigidBodyDesc.dynamic()
      .setTranslation(pos.x, pos.y, pos.z)
      .setRotation(rot)
      .setCcdEnabled(Boolean(ccd))
      .setCanSleep(spec.canSleep !== false)
      .setLinearDamping(spec.linearDamping ?? 0.02)
      .setAngularDamping(spec.angularDamping ?? 0.05);

    if (spec.linvel) {
      rbDesc.setLinvel(spec.linvel.x ?? spec.linvel[0] ?? 0, spec.linvel.y ?? spec.linvel[1] ?? 0, spec.linvel.z ?? spec.linvel[2] ?? 0);
    }
    if (spec.angvel) {
      rbDesc.setAngvel(spec.angvel.x ?? spec.angvel[0] ?? 0, spec.angvel.y ?? spec.angvel[1] ?? 0, spec.angvel.z ?? spec.angvel[2] ?? 0);
    }

    const body = world.createRigidBody(rbDesc);
    const cols = [];
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      const desc = buildColliderDescFromPart(part, density, friction, restitution, spec.frictionCombineRule);
      desc.setCollisionGroups(spec.collisionGroups ?? GROUPS_DYNAMIC);
      let activeEvents = RAPIER.ActiveEvents.COLLISION_EVENTS;
      if (spec.contactForceEvents) {
        activeEvents |= RAPIER.ActiveEvents.CONTACT_FORCE_EVENTS;
      }
      desc.setActiveEvents(activeEvents);
      const col = world.createCollider(desc, body);
      cols.push(col);
      registerColliderHandle(col, { kind: 'dynamic', id, partIdx: i });
    }

    const partSpecs = parts.map((p) => {
      const est = estimatePartVolumeAndBounds(p);
      return {
        shape: p.shape || 'box',
        radius: p.radius ?? est.hx,
        height: p.height ?? est.hy * 2,
        halfExtents: { x: est.hx, y: est.hy, z: est.hz },
        pos: p.pos ? [p.pos[0] || 0, p.pos[1] || 0, p.pos[2] || 0] : [0, 0, 0],
        rot: p.rot
          ? eulerRadToQuat(p.rot[0] || 0, p.rot[1] || 0, p.rot[2] || 0)
          : p.rot_deg
            ? eulerDegToQuat(p.rot_deg)
            : { x: 0, y: 0, z: 0, w: 1 },
      };
    });

    const rec = {
      id,
      kind: 'dynamic',
      shape: spec.shape || (parts.length > 1 ? 'compound' : 'box'),
      body,
      colliders: cols,
      partSpecs,
      density,
      mass: Number.isFinite(body.mass()) && body.mass() > 0 ? body.mass() : massKg,
      volume: totalVol,
      halfExtents: { x: maxHx, y: maxHy, z: maxHz },
      navRadius: Math.max(maxHx, maxHz),
      isBoxLike: parts.length === 1 && (parts[0].shape || 'box') === 'box',
      protected: Boolean(spec.protected),
      isCarried: false,
      hadLateralInit: Boolean(spec.linvel && (Math.abs(spec.linvel.x ?? spec.linvel[0] ?? 0) > 1.5 || Math.abs(spec.linvel.z ?? spec.linvel[2] ?? 0) > 1.5)),
      userData: spec.userData || null,
      createdAtStep: stepCount,
    };
    dynamicRecords.set(id, rec);
    dynamicOrder.push(id);
    return id;
  }

  function remove(id) {
    if (!world) return false;
    const dRec = dynamicRecords.get(id);
    if (dRec) {
      unregisterColliderHandlesForRecord(dRec);
      world.removeRigidBody(dRec.body);
      dynamicRecords.delete(id);
      const idx = dynamicOrder.indexOf(id);
      if (idx !== -1) dynamicOrder.splice(idx, 1);
      syncSleepingObstaclesSnapshot();
      return true;
    }
    const sRec = staticRecords.get(id);
    if (sRec) {
      unregisterColliderHandlesForRecord(sRec);
      world.removeRigidBody(sRec.body);
      staticRecords.delete(id);
      return true;
    }
    return false;
  }

  function applyBuoyancyAndDrag(dt) {
    const waterLevel = heightAccess ? heightAccess.waterLevel : 0;
    for (const rec of dynamicRecords.values()) {
      if (rec.isCarried) continue;
      const b = rec.body;
      if (rec.hadFluidForces) {
        b.resetForces(false);
        b.resetTorques(false);
        rec.hadFluidForces = false;
      }
      if (!b.isDynamic() || b.isSleeping()) continue;

      const t = b.translation();
      const hy = Math.max(0.05, rec.halfExtents.y);
      const bottomY = t.y - hy;
      if (bottomY >= waterLevel) {
        const groundH = heightAccess ? heightAccess.getHeight(t.x, t.z) : 0;
        if (bottomY <= groundH + 0.08) {
          const v = b.linvel();
          const w = b.angvel();
          const speed = Math.hypot(v.x, v.y, v.z);
          const angSpeed = Math.hypot(w.x, w.y, w.z);
          // Gentle turf/soil rolling resistance on moving curved bodies on terrain; stop calling setters below threshold
          if (rec.shape === 'sphere' || rec.shape === 'cylinder' || rec.shape === 'capsule') {
            if ((speed > 0.04 || angSpeed > 0.16) && speed < 0.35 && angSpeed < 1.5) {
              const damp = Math.exp(-8.0 * dt);
              b.setLinvel({ x: v.x * damp, y: v.y, z: v.z * damp }, false);
              b.setAngvel({ x: w.x * damp, y: w.y * damp, z: w.z * damp }, false);
            }
          }
        }
        continue;
      }

      // Approximate submerged fraction linearly across bounding vertical span [y - hy, y + hy]
      const submergedFrac = clamp((waterLevel - bottomY) / (2 * hy), 0, 1);
      if (submergedFrac <= 1e-4) continue;

      // Fluid displacement buoyancy upward + added-mass scaling + viscous drag in water
      const mass = b.mass();
      const dispMass = WATER_DENSITY * rec.volume * submergedFrac;
      const rawBuoyY = dispMass * GRAVITY_MPS2;
      const excessBuoyY = rawBuoyY - mass * GRAVITY_MPS2;
      // Added fluid mass (m + 0.5 * dispMass) prevents light hollow bodies from catapulting out of water
      const buoyForceY = excessBuoyY > 0
        ? mass * GRAVITY_MPS2 + excessBuoyY * (mass / (mass + 0.5 * dispMass))
        : rawBuoyY;

      const v = b.linvel();
      const dragRefMass = Math.max(dispMass, Math.min(mass * 0.4, dispMass * 2.0));
      const dragCoeffXZ = 3.2 * submergedFrac * dragRefMass;
      const dragCoeffY = 4.6 * submergedFrac * dragRefMass;
      b.addForce(
        {
          x: -v.x * dragCoeffXZ,
          y: buoyForceY - v.y * dragCoeffY,
          z: -v.z * dragCoeffXZ,
        },
        false
      );
      rec.hadFluidForces = true;

      // Gentle rotational water damping so floating bodies stabilize & sleep instead of jittering
      const w = b.angvel();
      const angDamp = Math.exp(-3.4 * submergedFrac * dt);
      b.setAngvel({ x: w.x * angDamp, y: w.y * angDamp, z: w.z * angDamp }, false);

      // Help near-equilibrium low-density bodies reach Rapier sleep threshold smoothly
      if (rec.density < WATER_DENSITY && Math.hypot(v.x, v.y, v.z) < 0.045 && Math.hypot(w.x, w.y, w.z) < 0.08) {
        b.setLinvel({ x: v.x * 0.88, y: v.y * 0.85, z: v.z * 0.88 }, false);
      }
    }
  }

  function settleRestingBodies(dt) {
    const waterLevel = heightAccess ? heightAccess.waterLevel : 0;
    for (const rec of dynamicRecords.values()) {
      if (rec.isCarried) continue;
      const b = rec.body;
      if (!b.isDynamic() || b.isSleeping()) {
        rec.restTimer = 0;
        continue;
      }
      const t = b.translation();
      const hy = Math.max(0.05, rec.halfExtents.y);
      const bottomY = t.y - hy;
      const groundH = heightAccess ? heightAccess.getHeight(t.x, t.z) : 0;
      if (bottomY >= waterLevel && bottomY <= groundH + 0.08) {
        const v = b.linvel();
        const w = b.angvel();
        const speed = Math.hypot(v.x, v.y, v.z);
        const angSpeed = Math.hypot(w.x, w.y, w.z);
        if (speed < 0.08 && angSpeed < 0.28) {
          rec.restTimer = (rec.restTimer || 0) + dt;
          const damp = Math.exp(-10.0 * dt);
          b.setLinvel({ x: v.x * damp, y: v.y * damp, z: v.z * damp }, false);
          b.setAngvel({ x: w.x * damp, y: w.y * damp, z: w.z * damp }, false);
          if (rec.restTimer >= 0.8) {
            b.setLinvel({ x: 0, y: 0, z: 0 }, false);
            b.setAngvel({ x: 0, y: 0, z: 0 }, false);
            b.sleep();
            rec.restTimer = 0;
          }
        } else {
          rec.restTimer = Math.max(0, (rec.restTimer || 0) - dt * 2);
        }
      } else {
        rec.restTimer = 0;
      }
    }
  }

  function syncSleepingObstaclesSnapshot() {
    const list = [];
    const keys = [];
    const waterFloor = (heightAccess?.waterLevel ?? 0) + 0.15;

    for (const rec of dynamicRecords.values()) {
      if (rec.isCarried) continue;
      const b = rec.body;
      if (!b.isSleeping()) continue;
      const pos = b.translation();
      const terrainH = heightAccess ? heightAccess.getHeight(pos.x, pos.z) : 0;
      // Only add to ground navigation layer if sleeping on/near walkable land height (not deep underwater or perched 5m up a roof)
      if (pos.y < waterFloor || pos.y - rec.halfExtents.y > terrainH + 0.65) continue;

      const rot = b.rotation();
      const sinyCosp = 2 * (rot.w * rot.y + rot.z * rot.x);
      const cosyCosp = 1 - 2 * (rot.x * rot.x + rot.y * rot.y);
      const rotY = Math.atan2(sinyCosp, cosyCosp);

      const entry = {
        id: rec.id,
        x: Number(pos.x.toFixed(3)),
        z: Number(pos.z.toFixed(3)),
        y: Number(pos.y.toFixed(3)),
        radius: Number(rec.navRadius.toFixed(3)),
        halfX: rec.isBoxLike ? Number(rec.halfExtents.x.toFixed(3)) : 0,
        halfZ: rec.isBoxLike ? Number(rec.halfExtents.z.toFixed(3)) : 0,
        rotY: Number(rotY.toFixed(3)),
      };
      list.push(entry);
      keys.push(`${entry.id}:${entry.x}:${entry.z}`);
    }

    const nextKey = keys.join('|');
    const changed = nextKey !== lastSleepingKey;
    if (changed) {
      lastSleepingKey = nextKey;
      cachedSleepingObstacles = list;
    }
    return { changed, obstacles: cachedSleepingObstacles };
  }

  function step(dt) {
    if (!world || !Number.isFinite(dt) || dt <= 0) {
      return { substeps: 0, stepMs: 0, sleepingObstaclesChanged: false, contacts: 0 };
    }
    const t0 = performance.now();
    accumulator += Math.min(dt, MAX_SUBSTEPS_PER_FRAME * FIXED_DT);

    let substeps = 0;
    let totalContacts = 0;
    const onContactHooks = [];

    while (accumulator >= FIXED_DT - 1e-7 && substeps < MAX_SUBSTEPS_PER_FRAME) {
      accumulator = Math.max(0, accumulator - FIXED_DT);
      applyBuoyancyAndDrag(FIXED_DT);

      preStepDynVel.clear();
      for (const rec of dynamicRecords.values()) {
        if (!rec.body.isDynamic() || rec.isCarried || rec.body.isSleeping()) continue;
        const lv = rec.body.linvel();
        const speedSq = lv.x * lv.x + lv.y * lv.y + lv.z * lv.z;
        preStepDynVel.set(rec.id, { vx: lv.x, vy: lv.y, vz: lv.z, speedSq });
      }

      world.step(eventQueue);
      settleRestingBodies(FIXED_DT);
      stepCount++;
      substeps++;

      if (eventQueue) {
        eventQueue.drainCollisionEvents((h1, h2, started) => {
          const m1 = colliderHandleToRecord.get(h1) || { kind: 'unknown', id: String(h1) };
          const m2 = colliderHandleToRecord.get(h2) || { kind: 'unknown', id: String(h2) };
          const ev = {
            step: stepCount,
            a: m1,
            b: m2,
            started,
          };
          pushContactEvent(ev);
          totalContacts++;
          if (started) {
            onContactHooks.push(ev);
            const dynRec = m1.kind === 'dynamic' && m2.kind === 'terrain'
              ? dynamicRecords.get(m1.id)
              : (m2.kind === 'dynamic' && m1.kind === 'terrain' ? dynamicRecords.get(m2.id) : null);
            if (dynRec && dynRec.body.isDynamic()) {
              const b = dynRec.body;
              const v = b.linvel();
              const w = b.angvel();
              const pre = preStepDynVel.get(dynRec.id);
              const preSpeedSq = pre ? pre.speedSq : (v.x * v.x + v.y * v.y + v.z * v.z);
              const speedMps = Math.sqrt(preSpeedSq);
              const energyJ = 0.5 * dynRec.mass * preSpeedSq;
              if (speedMps >= 1.2 && !dynRec.isCarried) {
                const p = b.translation();
                if (pendingImpactEvents.length >= 64) pendingImpactEvents.shift();
                pendingImpactEvents.push({
                  id: dynRec.id,
                  archetype: dynRec.userData?.archetype ?? null,
                  x: p.x,
                  y: p.y - (dynRec.halfExtents?.y ?? 0.25),
                  z: p.z,
                  massKg: dynRec.mass,
                  speedMps,
                  energyJ,
                  step: stepCount,
                });
              }

              const rest = dynRec.colliders?.[0]?.restitution() ?? 0.1;
              const angSpd = Math.hypot(w.x, w.y, w.z);
              const latSpd = Math.hypot(v.x, v.z);
              // Absorb spurious heightfield triangle-edge torque/lateral rebound spikes on low-restitution earth impacts
              if (rest < 0.3 && !dynRec.hadLateralInit && (angSpd > 16.0 || v.y > 3.5 || latSpd > 5.0)) {
                b.setLinvel({ x: v.x * 0.22, y: Math.min(v.y, 1.5), z: v.z * 0.22 }, false);
                b.setAngvel({ x: w.x * 0.25, y: w.y * 0.25, z: w.z * 0.25 }, false);
              }
            }

            // Detect dynamic object or H1 physics hand collisions against creature capsule
            const otherMeta = m1.kind === 'creature' ? m2 : (m2.kind === 'creature' ? m1 : null);
            if (otherMeta && (otherMeta.kind === 'dynamic' || otherMeta.kind === 'hand')) {
              const cPos = creatureBody ? creatureBody.translation() : { x: 0, y: 0, z: 0 };
              if (otherMeta.kind === 'dynamic') {
                const hitRec = dynamicRecords.get(otherMeta.id);
                if (hitRec && !hitRec.isCarried) {
                  const pre = preStepDynVel.get(hitRec.id);
                  const vx = pre ? pre.vx : 0;
                  const vy = pre ? pre.vy : 0;
                  const vz = pre ? pre.vz : 0;
                  const speedSq = vx * vx + vy * vy + vz * vz;
                  const speedMps = Math.sqrt(speedSq);
                  if (speedMps >= 1.2) {
                    const bPos = hitRec.body.translation();
                    let dirX = cPos.x - bPos.x;
                    let dirZ = cPos.z - bPos.z;
                    const dl = Math.hypot(dirX, dirZ) || 1;
                    dirX /= dl;
                    dirZ /= dl;
                    if (pendingCreatureContacts.length >= 64) pendingCreatureContacts.shift();
                    pendingCreatureContacts.push({
                      sourceKind: 'dynamic',
                      id: hitRec.id,
                      archetype: hitRec.userData?.archetype ?? null,
                      massKg: hitRec.mass,
                      speedMps,
                      energyJ: 0.5 * hitRec.mass * speedSq,
                      dirX,
                      dirZ,
                      x: bPos.x,
                      y: bPos.y,
                      z: bPos.z,
                      step: stepCount,
                    });
                  }
                }
              } else {
                const slot = handSlots.get(otherMeta.id);
                const hp = slot?.parts?.[0]?.body?.translation() ?? cPos;
                let dirX = cPos.x - hp.x;
                let dirZ = cPos.z - hp.z;
                const dl = Math.hypot(dirX, dirZ) || 1;
                if (pendingCreatureContacts.length >= 64) pendingCreatureContacts.shift();
                pendingCreatureContacts.push({
                  sourceKind: 'hand',
                  id: otherMeta.id,
                  archetype: 'hand',
                  massKg: 4,
                  speedMps: 2.0,
                  energyJ: 35,
                  dirX: dirX / dl,
                  dirZ: dirZ / dl,
                  x: hp.x,
                  y: hp.y,
                  z: hp.z,
                  step: stepCount,
                });
            // Detect dynamic object collisions against destructible built_structure static parts
            const sMeta = m1.kind === 'static' && m2.kind === 'dynamic'
              ? m1
              : (m2.kind === 'static' && m1.kind === 'dynamic' ? m2 : null);
            const dMeta = sMeta === m1 ? m2 : m1;
            if (sMeta && dMeta) {
              const stRec = staticRecords.get(sMeta.id);
              const dynRecS = dynamicRecords.get(dMeta.id);
              if (
                stRec &&
                dynRecS &&
                !dynRecS.isCarried &&
                (stRec.type === 'built_structure' || sMeta.partMeta?.destructible)
              ) {
                const pre = preStepDynVel.get(dynRecS.id);
                const lv = dynRecS.body.linvel();
                const preVel = pre
                  ? { x: pre.vx, y: pre.vy, z: pre.vz }
                  : { x: lv.x, y: lv.y, z: lv.z };
                const preSpeedSq = preVel.x * preVel.x + preVel.y * preVel.y + preVel.z * preVel.z;
                const energyJ = 0.5 * dynRecS.mass * preSpeedSq;
                const dPos = dynRecS.body.translation();
                if (pendingStructureImpacts.length >= 64) pendingStructureImpacts.shift();
                pendingStructureImpacts.push({
                  step: stepCount,
                  staticId: stRec.id,
                  partIdx: sMeta.partIdx ?? 0,
                  partMeta: sMeta.partMeta || stRec.userData || null,
                  dynId: dynRecS.id,
                  archetype: dynRecS.userData?.archetype ?? null,
                  massKg: dynRecS.mass,
                  preVel,
                  speedMps: Math.sqrt(preSpeedSq),
                  energyJ,
                  position: { x: dPos.x, y: dPos.y, z: dPos.z },
                  hasContactForce: false,
                  totalForceMagnitude: 0,
                  maxForceMagnitude: 0,
                });
              }
            }
          }
        });
        eventQueue.drainContactForceEvents((cfEv) => {
          const h1 = cfEv.collider1();
          const h2 = cfEv.collider2();
          const m1 = colliderHandleToRecord.get(h1) || { kind: 'unknown', id: String(h1) };
          const m2 = colliderHandleToRecord.get(h2) || { kind: 'unknown', id: String(h2) };
          const totalForce = cfEv.totalForceMagnitude();
          const maxForce = cfEv.maxForceMagnitude();
          pushContactEvent({
            step: stepCount,
            type: 'force',
            a: m1,
            b: m2,
            totalForceMagnitude: totalForce,
            maxForceMagnitude: maxForce,
          });
          const sMeta = m1.kind === 'static' && m2.kind === 'dynamic'
            ? m1
            : (m2.kind === 'static' && m1.kind === 'dynamic' ? m2 : null);
          const dMeta = sMeta === m1 ? m2 : m1;
          if (sMeta && dMeta) {
            const stRec = staticRecords.get(sMeta.id);
            const dynRecS = dynamicRecords.get(dMeta.id);
            if (
              stRec &&
              dynRecS &&
              !dynRecS.isCarried &&
              (stRec.type === 'built_structure' || sMeta.partMeta?.destructible)
            ) {
              let existing = null;
              for (let k = pendingStructureImpacts.length - 1; k >= 0; k--) {
                const it = pendingStructureImpacts[k];
                if (it.step === stepCount && it.staticId === stRec.id && it.dynId === dynRecS.id) {
                  existing = it;
                  break;
                }
              }
              if (existing) {
                existing.hasContactForce = true;
                existing.totalForceMagnitude = Math.max(existing.totalForceMagnitude, totalForce);
                existing.maxForceMagnitude = Math.max(existing.maxForceMagnitude, maxForce);
              } else {
                const pre = preStepDynVel.get(dynRecS.id);
                const lv = dynRecS.body.linvel();
                const preVel = pre
                  ? { x: pre.vx, y: pre.vy, z: pre.vz }
                  : { x: lv.x, y: lv.y, z: lv.z };
                const preSpeedSq = preVel.x * preVel.x + preVel.y * preVel.y + preVel.z * preVel.z;
                const dPos = dynRecS.body.translation();
                if (pendingStructureImpacts.length >= 64) pendingStructureImpacts.shift();
                pendingStructureImpacts.push({
                  step: stepCount,
                  staticId: stRec.id,
                  partIdx: sMeta.partIdx ?? 0,
                  partMeta: sMeta.partMeta || stRec.userData || null,
                  dynId: dynRecS.id,
                  archetype: dynRecS.userData?.archetype ?? null,
                  massKg: dynRecS.mass,
                  preVel,
                  speedMps: Math.sqrt(preSpeedSq),
                  energyJ: 0.5 * dynRecS.mass * preSpeedSq,
                  position: { x: dPos.x, y: dPos.y, z: dPos.z },
                  hasContactForce: true,
                  totalForceMagnitude: totalForce,
                  maxForceMagnitude: maxForce,
                });
              }
            }
          }
        });
      }
    }

    const sleepSync = syncSleepingObstaclesSnapshot();
    lastContactsPerStep = totalContacts;
    lastStepMs = performance.now() - t0;

    return {
      substeps,
      stepMs: lastStepMs,
      contacts: totalContacts,
      sleepingObstaclesChanged: sleepSync.changed,
      sleepingObstacles: sleepSync.obstacles,
      startedContacts: onContactHooks,
    };
  }

  function resolveCreatureMovement({
    currentX,
    currentY,
    currentZ,
    desiredDx = 0,
    desiredDz = 0,
    massKg = 68,
    maxAutostep = 0.3,
  }) {
    if (!world || !kcc || !creatureBody || !creatureCollider) {
      return { dx: desiredDx, dz: desiredDz, blocked: false, steppedUp: false, hitDynamicIds: [], hitStaticIds: [] };
    }

    const r = creatureCapsuleSpec.radius;
    const centerOffY = creatureCapsuleSpec.halfHeight + r;
    const baseFootY = Number.isFinite(currentY)
      ? currentY
      : (heightAccess ? heightAccess.getHeight(currentX, currentZ) : 0);

    // Synchronize collider current world translation before sweep so ground slope doesn't false-collide
    creatureBody.setTranslation({ x: currentX, y: baseFootY + centerOffY, z: currentZ }, false);
    world.propagateModifiedBodyPositionsToColliders();

    kcc.setCharacterMass(massKg);
    kcc.enableAutostep(maxAutostep, 0.2, true);

    kcc.computeColliderMovement(
      creatureCollider,
      { x: desiredDx, y: 0, z: desiredDz },
      RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
      GROUPS_KCC_QUERY
    );

    const mv = kcc.computedMovement();
    const numCols = kcc.numComputedCollisions();
    const hitDynamicIds = [];
    const hitStaticIds = [];

    let hasBlockingHit = false;
    for (let i = 0; i < numCols; i++) {
      const col = kcc.computedCollision(i);
      const meta = col?.collider ? colliderHandleToRecord.get(col.collider.handle) : null;
      if (!meta) continue;
      if (meta.kind === 'dynamic') {
        if (!hitDynamicIds.includes(meta.id)) {
          hitDynamicIds.push(meta.id);
        }
        const rec = dynamicRecords.get(meta.id);
        if (!rec || !rec.body.isDynamic() || rec.mass >= massKg * 2.0) {
          hasBlockingHit = true;
        }
      } else if (meta.kind === 'static') {
        if (!hitStaticIds.includes(meta.id)) {
          hitStaticIds.push(meta.id);
        }
        hasBlockingHit = true;
      }
    }

    const desiredHoriz = Math.hypot(desiredDx, desiredDz);
    let actualHoriz = Math.hypot(mv.x, mv.z);
    let resolvedX = currentX + mv.x;
    let resolvedZ = currentZ + mv.z;
    let resolvedDy = mv.y;
    let steppedUp = mv.y > 0.002;
    let nextFootY = heightAccess ? heightAccess.getHeight(resolvedX, resolvedZ) : baseFootY;

    // When KCC horizontal sweep is obstructed by a blocking static or heavy collider, check if we can autostep up <= maxAutostep (0.3 m).
    // Note: terrain is excluded from KCC queries, so Rapier's internal floor-normal autostep heuristic alone won't trigger on thin/low obstacles.
    if (hasBlockingHit && desiredHoriz > 1e-4 && actualHoriz < desiredHoriz * 0.75 && maxAutostep > 0) {
      // 1. Check headroom upward by maxAutostep + 0.02 m
      creatureBody.setTranslation({ x: currentX, y: baseFootY + centerOffY, z: currentZ }, false);
      world.propagateModifiedBodyPositionsToColliders();
      kcc.computeColliderMovement(
        creatureCollider,
        { x: 0, y: maxAutostep + 0.02, z: 0 },
        RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
        GROUPS_KCC_QUERY
      );
      const upMv = kcc.computedMovement();
      if (upMv.y >= 0.05) {
        const liftedFootY = baseFootY + upMv.y;
        // 2. Sweep horizontally at elevated height
        creatureBody.setTranslation({ x: currentX, y: liftedFootY + centerOffY, z: currentZ }, false);
        world.propagateModifiedBodyPositionsToColliders();
        kcc.computeColliderMovement(
          creatureCollider,
          { x: desiredDx, y: 0, z: desiredDz },
          RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
          GROUPS_KCC_QUERY
        );
        const stepHorizMv = kcc.computedMovement();
        const stepHorizDist = Math.hypot(stepHorizMv.x, stepHorizMv.z);
        if (stepHorizDist > Math.max(actualHoriz + 1e-4, desiredHoriz * 0.6)) {
          // Check that elevated step doesn't walk into a heavy/static wall at elevated height
          const candX = currentX + stepHorizMv.x;
          const candZ = currentZ + stepHorizMv.z;
          // 3. Drop down to rest on obstacle top or terrain
          creatureBody.setTranslation({ x: candX, y: liftedFootY + centerOffY, z: candZ }, false);
          world.propagateModifiedBodyPositionsToColliders();
          kcc.computeColliderMovement(
            creatureCollider,
            { x: 0, y: -(upMv.y + 0.02), z: 0 },
            RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
            GROUPS_KCC_QUERY
          );
          const dropMv = kcc.computedMovement();
          const landedFootY = liftedFootY + dropMv.y;
          const stepGain = landedFootY - baseFootY;
          if (stepGain <= maxAutostep + 0.02) {
            resolvedX = candX;
            resolvedZ = candZ;
            actualHoriz = stepHorizDist;
            resolvedDy = stepGain;
            steppedUp = stepGain > 0.002;
            hasBlockingHit = false;
            nextFootY = heightAccess ? heightAccess.getHeight(resolvedX, resolvedZ) : baseFootY;
          }
        }
      }
    }

    // If elevated above terrain (e.g. riding atop a low curb/slab), probe downward so KCC stays supported on it or steps smoothly off
    if (!steppedUp && baseFootY + resolvedDy > nextFootY + 0.004) {
      const elevatedFootY = baseFootY + resolvedDy;
      const dropRoom = elevatedFootY - nextFootY;
      const probeDown = Math.min(dropRoom, 0.035);
      creatureBody.setTranslation({ x: resolvedX, y: elevatedFootY + centerOffY, z: resolvedZ }, false);
      world.propagateModifiedBodyPositionsToColliders();
      kcc.computeColliderMovement(
        creatureCollider,
        { x: 0, y: -probeDown, z: 0 },
        RAPIER.QueryFilterFlags.EXCLUDE_SENSORS,
        GROUPS_KCC_QUERY
      );
      const downMv = kcc.computedMovement();
      resolvedDy += downMv.y;
    }

    const finalFootY = Math.max(nextFootY, baseFootY + resolvedDy);
    creatureBody.setNextKinematicTranslation({
      x: resolvedX,
      y: finalFootY + centerOffY,
      z: resolvedZ,
    });

    // Block when movement is stopped by a static collider or heavy dynamic body; climbing an autostep is not blocked
    const blocked = desiredHoriz > 1e-4 && actualHoriz < desiredHoriz * 0.25 && !steppedUp && hasBlockingHit;

    return {
      dx: resolvedX - currentX,
      dz: resolvedZ - currentZ,
      dy: resolvedDy,
      steppedUp,
      blocked,
      hitDynamicIds,
      hitStaticIds,
    };
  }

  function syncCreatureTransform(x, footY, z) {
    if (!creatureBody) return;
    const centerOffY = creatureCapsuleSpec.halfHeight + creatureCapsuleSpec.radius;
    creatureBody.setTranslation({ x, y: footY + centerOffY, z }, false);
    creatureBody.setNextKinematicTranslation({ x, y: footY + centerOffY, z });
  }

  function getTransform(id) {
    const rec = dynamicRecords.get(id) || staticRecords.get(id);
    if (!rec) return null;
    const t = rec.body.translation();
    const q = rec.body.rotation();
    const v = rec.body.linvel();
    const w = rec.body.angvel();
    return {
      id: rec.id,
      kind: rec.kind,
      shape: rec.shape,
      position: { x: t.x, y: t.y, z: t.z },
      rotation: { x: q.x, y: q.y, z: q.z, w: q.w },
      linvel: { x: v.x, y: v.y, z: v.z },
      angvel: { x: w.x, y: w.y, z: w.z },
      sleeping: rec.body.isSleeping(),
      mass: rec.mass ?? 0,
      volume: rec.volume ?? 0,
      halfExtents: rec.halfExtents ? { ...rec.halfExtents } : { x: 0.5, y: 0.5, z: 0.5 },
      isCarried: Boolean(rec.isCarried),
      isKinematic: typeof rec.body.isKinematic === 'function' ? rec.body.isKinematic() : Boolean(rec.isCarried),
      userData: rec.userData || null,
    };
  }

  function applyImpulse(id, impulse, wakeUp = true) {
    const rec = dynamicRecords.get(id);
    if (!rec || !rec.body.isDynamic()) return false;
    rec.body.applyImpulse(
      { x: impulse.x ?? impulse[0] ?? 0, y: impulse.y ?? impulse[1] ?? 0, z: impulse.z ?? impulse[2] ?? 0 },
      wakeUp
    );
    return true;
  }

  function setVelocity(id, linvel, angvel = null, wakeUp = true) {
    const rec = dynamicRecords.get(id);
    if (!rec) return false;
    if (linvel) {
      rec.body.setLinvel(
        { x: linvel.x ?? linvel[0] ?? 0, y: linvel.y ?? linvel[1] ?? 0, z: linvel.z ?? linvel[2] ?? 0 },
        wakeUp
      );
    }
    if (angvel) {
      rec.body.setAngvel(
        { x: angvel.x ?? angvel[0] ?? 0, y: angvel.y ?? angvel[1] ?? 0, z: angvel.z ?? angvel[2] ?? 0 },
        wakeUp
      );
    }
    return true;
  }

  function setKinematic(id, isKinematic, opts = {}) {
    const rec = dynamicRecords.get(id);
    if (!rec) return false;
    rec.body.setBodyType(
      isKinematic ? RAPIER.RigidBodyType.KinematicPositionBased : RAPIER.RigidBodyType.Dynamic,
      true
    );
    rec.isCarried = Boolean(isKinematic && opts.carried !== false);
    const nextGroup = isKinematic && opts.disableCreatureCollision !== false ? GROUPS_CARRIED : GROUPS_DYNAMIC;
    for (const c of rec.colliders) {
      c.setCollisionGroups(nextGroup);
    }
    if (!isKinematic) {
      if (opts.linvel) {
        rec.body.setLinvel(opts.linvel, true);
      }
      if (opts.angvel) {
        rec.body.setAngvel(opts.angvel, true);
      }
    }
    syncSleepingObstaclesSnapshot();
    return true;
  }

  function setCreatureCollision(id, enabled) {
    const rec = dynamicRecords.get(id);
    if (!rec) return false;
    const nextGroup = enabled ? GROUPS_DYNAMIC : GROUPS_CARRIED;
    for (const c of rec.colliders) {
      c.setCollisionGroups(nextGroup);
    }
    return true;
  }

  function setNextKinematicTransform(id, pos, rot = null) {
    const rec = dynamicRecords.get(id) || staticRecords.get(id);
    if (!rec) return false;
    if (pos) {
      rec.body.setNextKinematicTranslation({
        x: pos.x ?? pos[0] ?? 0,
        y: pos.y ?? pos[1] ?? 0,
        z: pos.z ?? pos[2] ?? 0,
      });
    }
    if (rot) {
      rec.body.setNextKinematicRotation(rot);
    }
    return true;
  }

  function raycast(origin, dir, maxDist = 200, opts = {}) {
    if (!world) return null;
    const len = Math.hypot(dir.x, dir.y, dir.z) || 1;
    const nd = { x: dir.x / len, y: dir.y / len, z: dir.z / len };
    const ray = new RAPIER.Ray({ x: origin.x, y: origin.y, z: origin.z }, nd);
    const solid = opts.solid !== false;

    const filterPredicate = (col) => {
      const meta = colliderHandleToRecord.get(col.handle);
      if (!meta) return true;
      if (opts.ignoreCreature && meta.kind === 'creature') return false;
      if (opts.ignoreTerrain && meta.kind === 'terrain') return false;
      if (opts.ignoreStatic && meta.kind === 'static') return false;
      if (opts.ignoreDynamic && meta.kind === 'dynamic') return false;
      if (opts.ignoreHand && meta.kind === 'hand') return false;
      if (opts.ignoreId && meta.id === opts.ignoreId) return false;
      return true;
    };

    const hit = world.castRayAndGetNormal(ray, maxDist, solid, undefined, opts.filterGroups, undefined, undefined, filterPredicate);
    if (!hit) return null;

    const meta = colliderHandleToRecord.get(hit.collider.handle) || { kind: 'unknown', id: null };
    return {
      toi: hit.timeOfImpact,
      point: {
        x: origin.x + nd.x * hit.timeOfImpact,
        y: origin.y + nd.y * hit.timeOfImpact,
        z: origin.z + nd.z * hit.timeOfImpact,
      },
      normal: { x: hit.normal.x, y: hit.normal.y, z: hit.normal.z },
      kind: meta.kind,
      id: meta.id,
      partIdx: meta.partIdx ?? 0,
    };
  }

  function overlapSphere(center, radius, opts = {}) {
    if (!world) return [];
    const shape = new RAPIER.Ball(Math.max(0.05, radius));
    const found = new Map();

    world.intersectionsWithShape(
      { x: center.x, y: center.y, z: center.z },
      { x: 0, y: 0, z: 0, w: 1 },
      shape,
      (col) => {
        const meta = colliderHandleToRecord.get(col.handle);
        if (!meta) return true;
        if (opts.ignoreTerrain && meta.kind === 'terrain') return true;
        if (opts.ignoreCreature && meta.kind === 'creature') return true;
        if (opts.dynamicOnly && meta.kind !== 'dynamic') return true;
        if (!found.has(meta.id)) {
          const rec = dynamicRecords.get(meta.id) || staticRecords.get(meta.id);
          const pos = rec ? rec.body.translation() : col.translation();
          const dist = Math.hypot(pos.x - center.x, pos.y - center.y, pos.z - center.z);
          found.set(meta.id, {
            id: meta.id,
            kind: meta.kind,
            type: rec?.type || rec?.shape || meta.kind,
            distance: dist,
            position: { x: pos.x, y: pos.y, z: pos.z },
            mass: rec?.mass ?? 0,
          });
        }
        return true;
      }
    );

    shape.free?.();
    return Array.from(found.values()).sort((a, b) => a.distance - b.distance);
  }

  /**
   * Predict oncoming dynamic bodies within maxRangeM (default 12 m) using ballistic extrapolation.
   * Returns { threats, nearestThreat } for I1 reflexes and C1 perception report.
   */
  function predictThreats(targetPos, maxRangeM = 12, opts = {}) {
    if (!world || !targetPos) return { threats: [], nearestThreat: null };
    const tx = targetPos.x ?? 0;
    const ty = Number.isFinite(targetPos.y)
      ? targetPos.y
      : (heightAccess ? heightAccess.getHeight(tx, targetPos.z ?? 0) : 0);
    const tz = targetPos.z ?? 0;
    const targetMidY = ty + 0.85;
    const heading = opts.heading ?? 0;

    const threats = [];
    for (const rec of dynamicRecords.values()) {
      if (rec.isCarried || rec.body.isSleeping()) continue;
      const p = rec.body.translation();
      const dxC = p.x - tx;
      const dzC = p.z - tz;
      const horizDist = Math.hypot(dxC, dzC);
      const dist3D = Math.hypot(dxC, p.y - targetMidY, dzC);
      if (horizDist > maxRangeM && dist3D > maxRangeM) continue;

      const v = rec.body.linvel();
      const speed = Math.hypot(v.x, v.y, v.z);
      const groundAtObj = heightAccess ? heightAccess.getHeight(p.x, p.z) : 0;
      const heightAboveGround = p.y - rec.halfExtents.y - groundAtObj;
      // Ignore slow/settled resting bodies
      if (speed < 0.75 && heightAboveGround < 0.4) continue;

      // Extrapolate ballistic arc until ground hit or closest horizontal approach
      let impactT = null;
      let impactPos = null;
      let minCreatureDist = Infinity;
      let minCreatureT = 0;

      const dtStep = 0.05;
      const maxHorizon = 4.0;
      for (let t = dtStep; t <= maxHorizon; t += dtStep) {
        const px = p.x + v.x * t;
        const py = p.y + v.y * t - 0.5 * GRAVITY_MPS2 * t * t;
        const pz = p.z + v.z * t;

        const dHoriz = Math.hypot(px - tx, pz - tz);
        const dVert = Math.abs(py - targetMidY);
        const effD = dVert <= 1.2 + rec.halfExtents.y ? dHoriz : Math.hypot(dHoriz, dVert);
        if (effD < minCreatureDist) {
          minCreatureDist = effD;
          minCreatureT = t;
          impactPos = { x: px, y: py, z: pz };
        }

        const gH = heightAccess ? heightAccess.getHeight(px, pz) : 0;
        if (py - rec.halfExtents.y <= gH) {
          impactT = t;
          impactPos = { x: px, y: gH, z: pz };
          break;
        }
      }

      const tti = impactT ?? minCreatureT;
      if (!impactPos || tti <= 0) continue;

      const finalSpeedSq =
        v.x * v.x + (v.y - GRAVITY_MPS2 * tti) * (v.y - GRAVITY_MPS2 * tti) + v.z * v.z;
      const energyJ = 0.5 * rec.mass * finalSpeedSq;
      const impactDistToCreature = Math.hypot(impactPos.x - tx, impactPos.z - tz);
      const combinedRadius = rec.navRadius + 0.45;
      // Threat is relevant if falling near creature OR traveling toward creature
      const closing = (dxC * v.x + dzC * v.z) < -0.25 || impactDistToCreature <= combinedRadius + 2.5;
      if (!closing && energyJ < 25) continue;

      const bearingRad = Math.atan2(-(p.z - tz), p.x - tx);
      const bearingDeg = (bearingRad * 180) / Math.PI;
      let relRad = (bearingRad - heading) % (Math.PI * 2);
      if (relRad > Math.PI) relRad -= Math.PI * 2;
      if (relRad < -Math.PI) relRad += Math.PI * 2;

      threats.push({
        id: rec.id,
        timeToImpact: Number(tti.toFixed(2)),
        bearing: Number(bearingDeg.toFixed(1)),
        bearingRad: Number(bearingRad.toFixed(3)),
        relBearingDeg: Number(((relRad * 180) / Math.PI).toFixed(1)),
        energy: Number(energyJ.toFixed(1)),
        mass_kg: Number(rec.mass.toFixed(2)),
        speed: Number(speed.toFixed(2)),
        distanceM: Number(horizDist.toFixed(2)),
        impactDistM: Number(impactDistToCreature.toFixed(2)),
        impactPos: {
          x: Number(impactPos.x.toFixed(2)),
          y: Number(impactPos.y.toFixed(2)),
          z: Number(impactPos.z.toFixed(2)),
        },
        impactRadius: Number(rec.navRadius.toFixed(2)),
        velocity: { x: v.x, y: v.y, z: v.z },
      });
    }

    threats.sort((a, b) => a.timeToImpact - b.timeToImpact);
    return {
      threats,
      nearestThreat: threats[0] || null,
    };
  }

  function getDynamicObstacleFootprints() {
    const out = [];
    for (const rec of dynamicRecords.values()) {
      if (rec.isCarried) continue;
      const t = rec.body.translation();
      const th = heightAccess ? heightAccess.getHeight(t.x, t.z) : 0;
      if (t.y - rec.halfExtents.y > th + 1.4) continue; // ignore high falling bodies for ground sensors
      const r = rec.body.rotation();
      const sinyCosp = 2 * (r.w * r.y + r.z * r.x);
      const cosyCosp = 1 - 2 * (r.x * r.x + r.y * r.y);
      const rotY = Math.atan2(sinyCosp, cosyCosp);
      out.push({
        id: rec.id,
        x: t.x,
        z: t.z,
        y: t.y,
        radius: rec.navRadius,
        halfX: rec.isBoxLike ? rec.halfExtents.x : 0,
        halfZ: rec.isBoxLike ? rec.halfExtents.z : 0,
        rotY,
        sleeping: rec.body.isSleeping(),
      });
    }
    return out;
  }

  function rotateVecByQuat(v, q) {
    const ux = q.x; const uy = q.y; const uz = q.z; const s = q.w;
    const vx = v.x; const vy = v.y; const vz = v.z;
    const dotUV = ux * vx + uy * vy + uz * vz;
    const dotUU = ux * ux + uy * uy + uz * uz;
    const cx = uy * vz - uz * vy;
    const cy = uz * vx - ux * vz;
    const cz = ux * vy - uy * vx;
    return {
      x: 2 * dotUV * ux + (s * s - dotUU) * vx + 2 * s * cx,
      y: 2 * dotUV * uy + (s * s - dotUU) * vy + 2 * s * cy,
      z: 2 * dotUV * uz + (s * s - dotUU) * vz + 2 * s * cz,
    };
  }

  function debugSnapshot(targetPos = null) {
    const bodies = [];
    let awakeCount = 0;
    let sleepCount = 0;

    for (const rec of dynamicRecords.values()) {
      const b = rec.body;
      const pos = b.translation();
      const rot = b.rotation();
      const vel = b.linvel();
      const sleeping = b.isSleeping();
      if (sleeping) sleepCount++;
      else awakeCount++;

      const hx = rec.halfExtents.x;
      const hy = rec.halfExtents.y;
      const hz = rec.halfExtents.z;
      let aabbHx = 0;
      let aabbHy = 0;
      let aabbHz = 0;
      const m00 = 1 - 2 * (rot.y * rot.y + rot.z * rot.z);
      const m01 = 2 * (rot.x * rot.y - rot.z * rot.w);
      const m02 = 2 * (rot.x * rot.z + rot.y * rot.w);
      const m10 = 2 * (rot.x * rot.y + rot.z * rot.w);
      const m11 = 1 - 2 * (rot.x * rot.x + rot.z * rot.z);
      const m12 = 2 * (rot.y * rot.z - rot.x * rot.w);
      const m20 = 2 * (rot.x * rot.z - rot.y * rot.w);
      const m21 = 2 * (rot.y * rot.z + rot.x * rot.w);
      const m22 = 1 - 2 * (rot.x * rot.x + rot.y * rot.y);
      aabbHx = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz;
      aabbHy = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz;
      aabbHz = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz;

      bodies.push({
        id: rec.id,
        kind: 'dynamic',
        shape: rec.shape,
        parts: rec.partSpecs || [],
        sleeping,
        isCarried: rec.isCarried,
        mass: rec.mass,
        halfExtents: { ...rec.halfExtents },
        aabbHalfExtents: { x: aabbHx, y: aabbHy, z: aabbHz },
        position: { x: pos.x, y: pos.y, z: pos.z },
        rotation: { x: rot.x, y: rot.y, z: rot.z, w: rot.w },
        linvel: { x: vel.x, y: vel.y, z: vel.z },
      });
    }

    let creatureCapsule = null;
    if (creatureBody) {
      const cp = creatureBody.translation();
      creatureCapsule = {
        position: { x: cp.x, y: cp.y, z: cp.z },
        radius: creatureCapsuleSpec.radius,
        halfHeight: creatureCapsuleSpec.halfHeight,
        totalHeight: creatureCapsuleSpec.totalHeight,
      };
    }

    const contacts = [];
    if (world) {
      for (const rec of dynamicRecords.values()) {
        for (const c1 of rec.colliders) {
          const cPos = c1.translation();
          const cRot = c1.rotation();
          world.contactPairsWith(c1, (c2) => {
            world.contactPair(c1, c2, (manifold) => {
              const nPts = manifold.numContacts();
              for (let k = 0; k < Math.min(nPts, 2); k++) {
                const pt = manifold.localContactPoint1(k);
                const wPt = rotateVecByQuat(pt, cRot);
                contacts.push({
                  x: cPos.x + wPt.x,
                  y: cPos.y + wPt.y,
                  z: cPos.z + wPt.z,
                });
              }
            });
          });
        }
      }
    }

    const threatRes = targetPos ? predictThreats(targetPos, 12) : { threats: [], nearestThreat: null };

    return {
      ready: Boolean(world),
      stepCount,
      lastStepMs: Number(lastStepMs.toFixed(3)),
      bodyCount: dynamicRecords.size,
      awakeCount,
      sleepCount,
      staticCount: staticRecords.size,
      maxDynamicBodies,
      contactsPerStep: lastContactsPerStep,
      bodies,
      staticBodies: Array.from(staticRecords.values()).map((rec) => {
        const p = rec.body.translation();
        const r = rec.body.rotation();
        return {
          id: rec.id,
          type: rec.type,
          position: { x: p.x, y: p.y, z: p.z },
          rotation: { x: r.x, y: r.y, z: r.z, w: r.w },
          radius: rec.object?.radius ?? 0.8,
          height: rec.object?.height ?? 2.0,
        };
      }),
      activeContacts: contacts.slice(0, 80),
      contactHistory: contactRing.slice(-24),
      creatureCapsule,
      nearestThreat: threatRes.nearestThreat,
      threats: threatRes.threats,
      sleepingObstacles: cachedSleepingObstacles.slice(),
      mismatchReport,
    };
  }

  function removeHandSlot(slotKey) {
    const slot = handSlots.get(slotKey);
    if (!slot || !world) return false;
    for (const p of slot.parts) {
      if (p.collider) colliderHandleToRecord.delete(p.collider.handle);
      if (p.body) world.removeRigidBody(p.body);
    }
    handSlots.delete(slotKey);
    return true;
  }

  function ensureHandSlot(slotKey, partSpecs = []) {
    if (!world) return false;
    const cappedCount = Math.min(20, partSpecs.length);
    const existing = handSlots.get(slotKey);
    if (existing && existing.parts.length === cappedCount) {
      return true;
    }
    if (existing) {
      removeHandSlot(slotKey);
    }

    const parts = [];
    for (let i = 0; i < cappedCount; i++) {
      const ps = partSpecs[i];
      const pos = ps.position || { x: 0, y: 2, z: 0 };
      const rot = ps.rotation || { x: 0, y: 0, z: 0, w: 1 };
      const rbDesc = RAPIER.RigidBodyDesc.kinematicPositionBased()
        .setTranslation(pos.x, pos.y, pos.z)
        .setRotation(rot);
      const body = world.createRigidBody(rbDesc);
      let colDesc;
      if (ps.shape === 'box') {
        const he = ps.halfExtents || [0.1, 0.04, 0.1];
        colDesc = RAPIER.ColliderDesc.cuboid(Math.max(0.015, he[0]), Math.max(0.015, he[1]), Math.max(0.015, he[2]));
      } else {
        colDesc = RAPIER.ColliderDesc.capsule(Math.max(0.01, ps.halfHeight ?? 0.05), Math.max(0.012, ps.radius ?? 0.03));
      }
      colDesc.setCollisionGroups(GROUPS_HAND);
      colDesc.setSensor(true);
      colDesc.setActiveEvents(RAPIER.ActiveEvents.COLLISION_EVENTS);
      const collider = world.createCollider(colDesc, body);
      registerColliderHandle(collider, { kind: 'hand', id: `hand-${slotKey}`, partIdx: i, slotKey });
      parts.push({ body, collider });
    }
    handSlots.set(slotKey, { parts });
    return true;
  }

  function moveHandSlotParts(slotKey, partSpecs = []) {
    const slot = handSlots.get(slotKey);
    if (!slot || !world) return false;
    const n = Math.min(slot.parts.length, partSpecs.length);
    for (let i = 0; i < n; i++) {
      const p = slot.parts[i];
      const ps = partSpecs[i];
      if (ps.position) {
        p.body.setNextKinematicTranslation({
          x: ps.position.x,
          y: ps.position.y,
          z: ps.position.z,
        });
      }
      if (ps.rotation) {
        p.body.setNextKinematicRotation(ps.rotation);
      }
    }
    return true;
  }

  function getHandColliderTransforms(slotKey) {
    const slot = handSlots.get(slotKey);
    if (!slot) return [];
    return slot.parts.map((p) => {
      const t = p.body.translation();
      return { x: t.x, y: t.y, z: t.z };
    });
  }

  function getHandIntersections(slotKey) {
    const slot = handSlots.get(slotKey);
    if (!slot || !world) return { dynamicIds: [], creatureTouched: false };
    const dynamicIds = [];
    const seenDyn = new Set();
    let creatureTouched = false;
    for (const p of slot.parts) {
      if (!p.collider) continue;
      world.intersectionPairsWith(p.collider, (otherCol) => {
        const meta = colliderHandleToRecord.get(otherCol.handle);
        if (!meta) return;
        if (meta.kind === 'dynamic' && !seenDyn.has(meta.id)) {
          seenDyn.add(meta.id);
          dynamicIds.push(meta.id);
        } else if (meta.kind === 'creature') {
          creatureTouched = true;
        }
      });
    }
    return { dynamicIds, creatureTouched };
  }

  function reset(spawn = { x: 0, z: 0 }) {
    if (!world) return;
    for (const rec of dynamicRecords.values()) {
      unregisterColliderHandlesForRecord(rec);
      world.removeRigidBody(rec.body);
    }
    for (const slotKey of Array.from(handSlots.keys())) {
      removeHandSlot(slotKey);
    }
    dynamicRecords.clear();
    dynamicOrder.length = 0;
    contactRing.length = 0;
    pendingImpactEvents.length = 0;
    pendingCreatureContacts.length = 0;
    pendingStructureImpacts.length = 0;
    preStepDynVel.clear();
    lastSleepingKey = '';
    cachedSleepingObstacles = [];
    accumulator = 0;
    lastContactsPerStep = 0;
    if (spawn) {
      syncCreatureTransform(spawn.x ?? 0, heightAccess ? heightAccess.getHeight(spawn.x ?? 0, spawn.z ?? 0) : 0, spawn.z ?? 0);
    }
  }

  function dispose() {
    staticRecords.clear();
    dynamicRecords.clear();
    handSlots.clear();
    colliderHandleToRecord.clear();
    dynamicOrder.length = 0;
    contactRing.length = 0;
    pendingImpactEvents.length = 0;
    pendingCreatureContacts.length = 0;
    pendingStructureImpacts.length = 0;
    preStepDynVel.clear();
    terrainCollider = null;
    terrainBody = null;
    creatureCollider = null;
    creatureBody = null;
    if (kcc && world) {
      try {
        world.removeCharacterController(kcc);
      } catch {
        // ignore if already freed
      }
      kcc = null;
    }
    if (eventQueue) {
      eventQueue.free();
      eventQueue = null;
    }
    if (world) {
      world.free();
      world = null;
    }
  }

  return {
    init,
    step,
    reset,
    dispose,
    rebuildTerrainCollider,
    wakeBodiesInBounds,
    getLastTerrainRebuildMs: () => lastTerrainRebuildMs,
    consumeImpactEvents: () => pendingImpactEvents.splice(0, pendingImpactEvents.length),
    consumeCreatureContacts: () => pendingCreatureContacts.splice(0, pendingCreatureContacts.length),
    consumeStructureImpacts: () => pendingStructureImpacts.splice(0, pendingStructureImpacts.length),
    buildStaticObjectColliders,
    addStatic,
    addDynamic,
    remove,
    raycast,
    overlapSphere,
    getTransform,
    applyImpulse,
    setVelocity,
    setKinematic,
    setCreatureCollision,
    setNextKinematicTransform,
    resolveCreatureMovement,
    syncCreatureTransform,
    predictThreats,
    getDynamicObstacleFootprints,
    getSleepingObstacles: () => cachedSleepingObstacles.slice(),
    getContactEvents: () => contactRing.slice(),
    getColliderMismatchReport: () => ({ ...mismatchReport }),
    getDynamicCount: () => dynamicRecords.size,
    getStaticCount: () => staticRecords.size,
    getRngNext: () => rng(),
    getRawWorld: () => world,
    ensureHandSlot,
    moveHandSlotParts,
    removeHandSlot,
    getHandColliderTransforms,
    getHandIntersections,
    debugSnapshot,
  };
}
