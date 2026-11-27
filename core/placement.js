// Engine-agnostic deterministic object placement & low-slope path planning.
// Uses a separate seeded RNG stream derived from `${seed}:objects` so terrain generation is untouched.
// No Three.js imports.

import { createNoise, createRng, hashSeed } from './noise.js';
import { createNavigation } from './navigation.js';

const MAX_TOTAL_OBJECTS = 38;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function minFootprintHeight(terrain, x, z, radius) {
  let minH = terrain.sampleHeight(x, z);
  const checkR = Math.max(0.4, radius);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const h = terrain.sampleHeight(x + Math.cos(a) * checkR, z + Math.sin(a) * checkR);
    if (h < minH) minH = h;
  }
  return minH;
}

function maxFootprintSlopeDeg(terrain, x, z, radius) {
  let maxS = terrain.slopeDegreesAt(x, z);
  const checkR = Math.max(0.5, radius);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const s = terrain.slopeDegreesAt(x + Math.cos(a) * checkR, z + Math.sin(a) * checkR);
    if (s > maxS) maxS = s;
  }
  return maxS;
}

function avgFootprintSlopeDeg(terrain, x, z, radius) {
  let sum = terrain.slopeDegreesAt(x, z);
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    sum += terrain.slopeDegreesAt(x + Math.cos(a) * radius, z + Math.sin(a) * radius);
  }
  return sum / 9;
}

function distToPolyline(px, pz, polyline) {
  if (!polyline || polyline.length === 0) return Infinity;
  if (polyline.length === 1) return Math.hypot(px - polyline[0].x, pz - polyline[0].z);
  let bestSq = Infinity;
  for (let i = 0; i < polyline.length - 1; i++) {
    const ax = polyline[i].x;
    const az = polyline[i].z;
    const bx = polyline[i + 1].x;
    const bz = polyline[i + 1].z;
    const abx = bx - ax;
    const abz = bz - az;
    const lenSq = abx * abx + abz * abz;
    const t = lenSq > 1e-6 ? clamp(((px - ax) * abx + (pz - az) * abz) / lenSq, 0, 1) : 0;
    const cx = ax + abx * t;
    const cz = az + abz * t;
    const dSq = (px - cx) * (px - cx) + (pz - cz) * (pz - cz);
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

function overlapsAny(x, z, radius, items, extraPadding = 0.8) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    const minDist = radius + item.radius + extraPadding;
    const dx = x - item.x;
    const dz = z - item.z;
    if (dx * dx + dz * dz < minDist * minDist) {
      return true;
    }
  }
  return false;
}

export function generatePlacement(terrain) {
  const seed = terrain.seed;
  const rng = createRng(hashSeed(`${seed}:objects`));
  const noise = createNoise(`${seed}:objects-noise`);

  const objects = [];
  const meadow = terrain.features?.meadowCenter ?? { x: 0, z: 0, radius: 26 };

  // 1. Place ONE small structure (~5x4 m footprint, ~2.5 m walls) on the gentlest suitable site
  let bestStruct = null;
  let bestStructScore = Infinity;
  const structRadius = 3.3;

  for (let gz = -56; gz <= 56; gz += 3) {
    for (let gx = -56; gx <= 56; gx += 3) {
      const x = meadow.x + gx * 0.85;
      const z = meadow.z + gz * 0.85;
      const h = terrain.sampleHeight(x, z);
      if (h < 2.2 || h > 11.5) continue;
      if (minFootprintHeight(terrain, x, z, structRadius + 0.5) < 1.6) continue;

      const avgSlope = avgFootprintSlopeDeg(terrain, x, z, structRadius);
      const maxSlope = maxFootprintSlopeDeg(terrain, x, z, structRadius);
      if (maxSlope > 12.5) continue;

      const distCenter = Math.hypot(x - meadow.x, z - meadow.z);
      const score = avgSlope * 3.2 + maxSlope * 1.4 + distCenter * 0.08 + rng() * 0.25;
      if (score < bestStructScore) {
        bestStructScore = score;
        bestStruct = { x, z, y: h };
      }
    }
  }

  // Fallback if terrain is unusually steep
  if (!bestStruct) {
    const h = Math.max(1.5, terrain.sampleHeight(meadow.x, meadow.z));
    bestStruct = { x: meadow.x, z: meadow.z, y: h };
  }

  // 2. Place ONE environmental landmark (weathered standing stone/cairn) on a reachable scenic overlook or headland
  const bareNav = createNavigation(terrain, []);
  const structSeedWalkable = bareNav.findNearestWalkable(bestStruct.x, bestStruct.z, 10) ?? {
    x: bestStruct.x,
    z: bestStruct.z,
  };
  const reachableFromStruct = bareNav.reachableRegion(structSeedWalkable);

  let bestLandmark = null;
  let bestLandmarkScore = -Infinity;
  const landmarkRadius = 1.45;

  for (let attempt = 0; attempt < 260; attempt++) {
    const angle = rng() * Math.PI * 2;
    const dist = 34 + rng() * 42;
    const x = bestStruct.x + Math.cos(angle) * dist;
    const z = bestStruct.z + Math.sin(angle) * dist;

    const cell = bareNav.worldToGrid(x, z);
    if (!cell || !reachableFromStruct.cells[cell.idx]) continue;

    const h = terrain.sampleHeight(x, z);
    if (h < 2.2 || h > 16.0) continue;
    if (minFootprintHeight(terrain, x, z, landmarkRadius + 0.5) < 1.4) continue;

    const slope = maxFootprintSlopeDeg(terrain, x, z, landmarkRadius);
    if (slope > 19) continue;

    // Favor open coastal/hilltop vantage points at moderate distance from the shelter
    const distFromCenter = Math.hypot(x, z);
    const prominence = h * 1.15 + distFromCenter * 0.22 - slope * 0.65;
    if (prominence > bestLandmarkScore) {
      bestLandmarkScore = prominence;
      bestLandmark = { x, z, y: h };
    }
  }

  if (!bestLandmark) {
    const fallbackPt =
      bareNav.randomReachablePoint(rng, {
        from: structSeedWalkable,
        minDist: 28,
        maxDist: 75,
      }) ?? { x: bestStruct.x + 28, z: bestStruct.z + 12 };
    bestLandmark = {
      x: fallbackPt.x,
      z: fallbackPt.z,
      y: terrain.sampleHeight(fallbackPt.x, fallbackPt.z),
    };
  }

  const facingAngle = Math.atan2(bestLandmark.x - bestStruct.x, bestLandmark.z - bestStruct.z);
  const structureObj = {
    id: 'structure-0',
    type: 'structure',
    subtype: 'watchpost',
    x: Number(bestStruct.x.toFixed(3)),
    z: Number(bestStruct.z.toFixed(3)),
    y: Number(bestStruct.y.toFixed(3)),
    radius: structRadius,
    height: 3.85,
    rotation: Number(facingAngle.toFixed(4)),
    scale: 1,
  };
  objects.push(structureObj);

  const landmarkRotation = Math.atan2(bestStruct.x - bestLandmark.x, bestStruct.z - bestLandmark.z);
  const landmarkObj = {
    id: 'landmark-0',
    type: 'landmark',
    subtype: 'standing-stone',
    x: Number(bestLandmark.x.toFixed(3)),
    z: Number(bestLandmark.z.toFixed(3)),
    y: Number(bestLandmark.y.toFixed(3)),
    radius: landmarkRadius,
    height: 4.8,
    rotation: Number(landmarkRotation.toFixed(4)),
    scale: 1,
  };
  objects.push(landmarkObj);

  // Plan preliminary low-slope path corridor between structure doorway and landmark approach
  const preNav = createNavigation(terrain, [structureObj, landmarkObj]);
  const doorOffsetDist = structureObj.radius + preNav.agentRadius + 0.9;
  const rawStart = {
    x: structureObj.x + Math.sin(facingAngle) * doorOffsetDist,
    z: structureObj.z + Math.cos(facingAngle) * doorOffsetDist,
  };
  const landmarkApproachDist = landmarkObj.radius + preNav.agentRadius + 0.85;
  const rawGoal = {
    x: landmarkObj.x + Math.sin(landmarkRotation) * landmarkApproachDist,
    z: landmarkObj.z + Math.cos(landmarkRotation) * landmarkApproachDist,
  };

  const corridorStart = preNav.findNearestWalkable(rawStart.x, rawStart.z, 10);
  const corridorGoal = preNav.findNearestWalkable(rawGoal.x, rawGoal.z, 10);
  const corridorPath =
    corridorStart && corridorGoal
      ? preNav.findPath(corridorStart, corridorGoal, { slopeWeight: 6.5 })
      : null;

  // 3. Place rock clusters on steeper slopes & rocky shoreline stretches (14-18 rocks across 4-5 clusters)
  const rockClusterAnchors = [];

  // 3a. 3 steep-slope / ridge-flank clusters
  for (let attempt = 0; attempt < 420 && rockClusterAnchors.length < 3; attempt++) {
    const angle = rng() * Math.PI * 2;
    const dist = 24 + rng() * 68;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const h = terrain.sampleHeight(x, z);
    const slope = terrain.slopeDegreesAt(x, z);

    if (h < 1.8 || h > 22.0) continue;
    if (slope < 13 || slope > 38) continue;
    if (minFootprintHeight(terrain, x, z, 2.2) < 0.9) continue;
    if (overlapsAny(x, z, 2.5, objects, 5.5)) continue;
    if (distToPolyline(x, z, corridorPath) < 4.5) continue;
    if (rockClusterAnchors.some((a) => Math.hypot(a.x - x, a.z - z) < 22)) continue;

    rockClusterAnchors.push({ x, z, kind: 'slope' });
  }

  // 3b. 2 rocky shoreline clusters (strictly above water, never submerged)
  for (let attempt = 0; attempt < 480 && rockClusterAnchors.length < 5; attempt++) {
    const angle = rng() * Math.PI * 2;
    const dist = 52 + rng() * 58;
    const x = Math.cos(angle) * dist;
    const z = Math.sin(angle) * dist;
    const h = terrain.sampleHeight(x, z);
    const slope = terrain.slopeDegreesAt(x, z);

    if (h < 0.85 || h > 2.6) continue;
    if (slope > 24) continue;
    if (minFootprintHeight(terrain, x, z, 2.2) < 0.35) continue;
    if (overlapsAny(x, z, 2.5, objects, 5.0)) continue;
    if (distToPolyline(x, z, corridorPath) < 4.5) continue;
    if (rockClusterAnchors.some((a) => Math.hypot(a.x - x, a.z - z) < 24)) continue;

    rockClusterAnchors.push({ x, z, kind: 'shore' });
  }

  let rockCount = 0;
  const maxRocks = 17;
  for (let ci = 0; ci < rockClusterAnchors.length && rockCount < maxRocks; ci++) {
    const anchor = rockClusterAnchors[ci];
    const clusterTarget = ci < 3 ? 4 : 3;

    for (let ri = 0; ri < clusterTarget && rockCount < maxRocks; ri++) {
      for (let tries = 0; tries < 18; tries++) {
        const spread = ri === 0 ? 0.6 : 1.8 + rng() * 4.2;
        const a = rng() * Math.PI * 2;
        const rx = anchor.x + (ri === 0 ? 0 : Math.cos(a) * spread);
        const rz = anchor.z + (ri === 0 ? 0 : Math.sin(a) * spread);
        const radius = ri === 0 ? 1.35 + rng() * 0.75 : 0.6 + rng() * 0.9;
        const height = radius * (1.1 + rng() * 0.65);

        const h = terrain.sampleHeight(rx, rz);
        if (h < 0.65 || h > 23.0) continue;
        if (minFootprintHeight(terrain, rx, rz, radius) < 0.28) continue;
        if (distToPolyline(rx, rz, corridorPath) < radius + 1.8) continue;
        if (Math.hypot(rx - structureObj.x, rz - structureObj.z) < 8.5) continue;
        if (Math.hypot(rx - landmarkObj.x, rz - landmarkObj.z) < 6.0) continue;
        if (overlapsAny(rx, rz, radius, objects, 0.35)) continue;

        objects.push({
          id: `rock-${rockCount++}`,
          type: 'rock',
          subtype: anchor.kind === 'shore' ? 'coastal-boulder' : 'basalt-outcrop',
          x: Number(rx.toFixed(3)),
          z: Number(rz.toFixed(3)),
          y: Number(h.toFixed(3)),
          radius: Number(radius.toFixed(3)),
          height: Number(clamp(height, 0.5, 4.0).toFixed(3)),
          rotation: Number((rng() * Math.PI * 2).toFixed(4)),
          scale: Number((radius / 1.0).toFixed(3)),
        });
        break;
      }
    }
  }

  // 4. Place 8-15 trees in sparse inland groves away from the beach
  const targetTreeCount = 11 + Math.floor(rng() * 3); // 11-13 trees (within 8-15)
  const groveCenters = [];

  for (let attempt = 0; attempt < 360 && groveCenters.length < 3; attempt++) {
    const angle = rng() * Math.PI * 2;
    const dist = 14 + rng() * 54;
    const gx = Math.cos(angle) * dist;
    const gz = Math.sin(angle) * dist;
    const h = terrain.sampleHeight(gx, gz);
    const slope = terrain.slopeDegreesAt(gx, gz);

    if (h < 2.9 || h > 13.5) continue;
    if (slope > 19) continue;
    if (Math.hypot(gx - structureObj.x, gz - structureObj.z) < 11) continue;
    if (Math.hypot(gx - landmarkObj.x, gz - landmarkObj.z) < 8) continue;
    if (distToPolyline(gx, gz, corridorPath) < 5.0) continue;
    if (groveCenters.some((g) => Math.hypot(g.x - gx, g.z - gz) < 22)) continue;

    groveCenters.push({ x: gx, z: gz });
  }

  let treeCount = 0;
  let treeAttempts = 0;
  while (treeCount < targetTreeCount && objects.length < MAX_TOTAL_OBJECTS && treeAttempts < 500) {
    treeAttempts++;
    const useGrove = groveCenters.length > 0 && treeAttempts < 320;
    let tx;
    let tz;

    if (useGrove) {
      const g = groveCenters[treeCount % groveCenters.length];
      const a = rng() * Math.PI * 2;
      const r = 2.0 + rng() * 14.0;
      tx = g.x + Math.cos(a) * r;
      tz = g.z + Math.sin(a) * r;
    } else {
      const a = rng() * Math.PI * 2;
      const r = 10 + rng() * 68;
      tx = Math.cos(a) * r;
      tz = Math.sin(a) * r;
    }

    const scale = 0.85 + rng() * 0.45;
    const trunkRadius = 0.56 + rng() * 0.24;
    const height = 5.4 + scale * 3.1; // 5-10 m convention
    const h = terrain.sampleHeight(tx, tz);
    const slope = terrain.slopeDegreesAt(tx, tz);

    if (h < 2.75 || h > 15.0) continue;
    if (slope > 22) continue;
    if (minFootprintHeight(terrain, tx, tz, trunkRadius + 0.6) < 2.1) continue;
    if (Math.hypot(tx - structureObj.x, tz - structureObj.z) < 8.5) continue;
    if (Math.hypot(tx - landmarkObj.x, tz - landmarkObj.z) < 6.0) continue;
    if (distToPolyline(tx, tz, corridorPath) < trunkRadius + 2.2) continue;
    if (overlapsAny(tx, tz, trunkRadius, objects, 1.8)) continue;

    // Slight organic clumping bias via noise
    const groveDensity = noise.fbm(tx * 0.04, tz * 0.04, { octaves: 2 });
    if (useGrove && groveDensity < -0.45 && treeAttempts < 220) continue;

    objects.push({
      id: `tree-${treeCount++}`,
      type: 'tree',
      subtype: 'coastal-pine',
      x: Number(tx.toFixed(3)),
      z: Number(tz.toFixed(3)),
      y: Number(h.toFixed(3)),
      radius: Number(trunkRadius.toFixed(3)),
      height: Number(clamp(height, 5.0, 9.8).toFixed(3)),
      rotation: Number((rng() * Math.PI * 2).toFixed(4)),
      scale: Number(scale.toFixed(3)),
    });
  }

  // 5. Build final navigation grid with all obstacles and compute final low-slope path
  const nav = createNavigation(terrain, objects);
  const startPt = nav.findNearestWalkable(rawStart.x, rawStart.z, 12);
  const goalPt = nav.findNearestWalkable(rawGoal.x, rawGoal.z, 12);

  let finalPath = startPt && goalPt ? nav.findPath(startPt, goalPt, { slopeWeight: 7.5 }) : null;

  // Fallback: if obstacles incidentally pinched the corridor, route to nearest reachable shoreline/path point
  if (!finalPath && startPt && goalPt) {
    finalPath = nav.findPath(startPt, goalPt, { slopeWeight: 2.0 });
  }

  return {
    seed: String(seed),
    objects,
    path: finalPath ?? [],
    pathEndpoints: {
      start: startPt,
      goal: goalPt,
    },
    navigation: nav,
  };
}
