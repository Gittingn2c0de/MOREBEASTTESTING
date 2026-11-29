/**
 * S1a Structure Layout Builder, Physical Limits (Parity), & Placement Validator.
 * Uses the same ObjectSpec schema & validator as the overseer (G1), with creature
 * physical constraints: reach <= 6m, parity slider 0..1, foundation sink ~5cm,
 * slope < 25 deg, water exclusion, collider overlap check, and >= 20m BFS exit guarantee.
 *
 * Pure engine module — zero Three.js or DOM imports.
 */

import {
  MATERIAL_PRESETS,
  MATERIAL_PRESET_NAMES,
  computePartStrengthJ,
  estimatePartVolume,
  getMaterialStrengthJPerM3,
  validateAndClampObjectSpec,
} from '../objects/spec.js';

export const CREATURE_BUILD_REACH_M = 6.0;
export const FOUNDATION_SINK_M = 0.05;
export const MAX_BUILD_SLOPE_DEG = 25.0;
export const MIN_EXIT_SPAN_M = 20.0;
export const DEFAULT_PARITY = 0.7;

export const VALID_STRUCTURE_KINDS = Object.freeze([
  'wall',
  'canopy',
  'lean_to',
  'deflector',
  'pit',
  'berm',
  'compose',
]);

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function lerp(a, b, t) {
  return a + (b - a) * clamp(t, 0, 1);
}

/**
 * Resolve parity slider (0..1, default 0.7) into creature physical build limits.
 * 0 = tight limits; 0.7 = balanced creative parity; 1.0 = full overseer spec envelope within reach & validity.
 */
export function computeParityProfile(parity = DEFAULT_PARITY) {
  const p = clamp(Number.isFinite(Number(parity)) ? Number(parity) : DEFAULT_PARITY, 0, 1);
  if (p <= 0.7) {
    const u = p / 0.7;
    return {
      parity: Number(p.toFixed(3)),
      reachM: lerp(4.5, CREATURE_BUILD_REACH_M, u),
      maxMatter: Math.round(lerp(45, 180, u)),
      maxParts: Math.round(lerp(4, 8, u)),
      maxSpanM: Number(lerp(2.6, 4.2, u).toFixed(2)),
      maxWallLengthM: Number(lerp(2.6, 4.8, u).toFixed(2)),
      canCompose: p >= 0.35,
      allowedMaterials: p < 0.25
        ? ['wood_light', 'wood_dark', 'stone']
        : ['wood_light', 'wood_dark', 'stone', 'metal_brushed', 'metal_rust'],
      matterRegenPerS: Number(lerp(0.6, 1.4, u).toFixed(2)),
    };
  }
  const u = (p - 0.7) / 0.3;
  return {
    parity: Number(p.toFixed(3)),
    reachM: CREATURE_BUILD_REACH_M,
    maxMatter: Math.round(lerp(180, 500, u)),
    maxParts: Math.round(lerp(8, 12, u)),
    maxSpanM: Number(lerp(4.2, 6.0, u).toFixed(2)),
    maxWallLengthM: Number(lerp(4.8, 6.0, u).toFixed(2)),
    canCompose: true,
    allowedMaterials: u > 0.5 ? MATERIAL_PRESET_NAMES.slice() : ['wood_light', 'wood_dark', 'stone', 'metal_brushed', 'metal_rust', 'ceramic', 'bone'],
    matterRegenPerS: Number(lerp(1.4, 2.5, u).toFixed(2)),
  };
}

export function normalizeStructureMaterial(material = 'wood', parityProfile = null) {
  const raw = String(material || 'wood').trim().toLowerCase();
  let preset = 'wood_light';
  if (raw === 'wood' || raw === 'timber' || raw === 'wood_light') preset = 'wood_light';
  else if (raw === 'wood_dark' || raw === 'oak') preset = 'wood_dark';
  else if (raw === 'stone' || raw === 'rock' || raw === 'concrete') preset = 'stone';
  else if (raw === 'metal' || raw === 'steel' || raw === 'iron' || raw === 'metal_brushed') preset = 'metal_brushed';
  else if (raw === 'rust' || raw === 'metal_rust') preset = 'metal_rust';
  else if (MATERIAL_PRESETS[raw]) preset = raw;

  if (parityProfile && Array.isArray(parityProfile.allowedMaterials) && !parityProfile.allowedMaterials.includes(preset)) {
    // Graceful downgrade toward nearest allowed structural material
    if (preset.startsWith('metal') && parityProfile.allowedMaterials.includes('stone')) return 'stone';
    return parityProfile.allowedMaterials[0] || 'wood_light';
  }
  return preset;
}

export function computeMaterialCostPerM3(preset) {
  const c = getMaterialStrengthJPerM3(preset);
  if (c >= 3e5) return 26;
  if (c >= 1.5e5) return 14;
  return 6;
}

export function computeStructureMatterCost(parts = []) {
  let total = 0;
  for (const part of parts) {
    const vol = estimatePartVolume(part);
    const rate = computeMaterialCostPerM3(part?.material?.preset || 'wood_light');
    total += vol * rate;
  }
  return Math.max(2, Number(total.toFixed(1)));
}

function estimateLocalSlopeDeg(heightAccess, x, z) {
  if (!heightAccess) return 0;
  if (typeof heightAccess.getSlope === 'function') {
    const g = heightAccess.getSlope(x, z);
    if (g && Number.isFinite(g.slopeDeg)) return g.slopeDeg;
  }
  const eps = 0.45;
  const hL = heightAccess.getHeight(x - eps, z);
  const hR = heightAccess.getHeight(x + eps, z);
  const hD = heightAccess.getHeight(x, z - eps);
  const hU = heightAccess.getHeight(x, z + eps);
  const dzdx = (hR - hL) / (2 * eps);
  const dzdy = (hU - hD) / (2 * eps);
  const grad = Math.hypot(dzdx, dzdy);
  return (Math.atan(grad) * 180) / Math.PI;
}

function rotateXZ(lx, lz, yawRad) {
  const c = Math.cos(yawRad);
  const s = Math.sin(yawRad);
  return {
    x: c * lx + s * lz,
    z: -s * lx + c * lz,
  };
}

/**
 * Construct a procedural ObjectSpec + placement metadata for a defensive structure.
 */
export function buildStructureLayoutSpec({
  kind = 'canopy',
  material = 'wood',
  size = null,
  near = null,
  creaturePos = { x: 0, y: 0, z: 0 },
  heading = 0,
  threat = null,
  heightAccess = null,
  parity = DEFAULT_PARITY,
  existingSpec = null,
} = {}) {
  const normKind = String(kind || 'canopy').toLowerCase();
  const profile = computeParityProfile(parity);
  const matPreset = normalizeStructureMaterial(material, profile);
  const sizeObj = (size && typeof size === 'object' && !Array.isArray(size)) ? size : {};
  const sizeScale = typeof size === 'number' && Number.isFinite(size) ? clamp(size, 0.7, 1.5) : 1.0;

  // Determine threat vector in XZ
  let threatX = null;
  let threatZ = null;
  if (threat?.impactPos && (threat.mode === 'throw' || (threat.velocity && Math.hypot(threat.velocity.x || 0, threat.velocity.z || 0) > 1.5))) {
    threatX = threat.originPos?.x ?? (threat.impactPos.x - (threat.velocity?.x || 0));
    threatZ = threat.originPos?.z ?? (threat.impactPos.z - (threat.velocity?.z || 0));
  } else if (threat && Number.isFinite(threat.bearingRad)) {
    threatX = creaturePos.x + Math.cos(threat.bearingRad) * 6;
    threatZ = creaturePos.z - Math.sin(threat.bearingRad) * 6;
  } else if (threat?.impactPos) {
    threatX = threat.impactPos.x;
    threatZ = threat.impactPos.z;
  }

  let dirX = Math.cos(heading);
  let dirZ = -Math.sin(heading);
  if (threatX !== null && threatZ !== null) {
    const dx = threatX - creaturePos.x;
    const dz = threatZ - creaturePos.z;
    const dl = Math.hypot(dx, dz);
    if (dl > 0.25) {
      dirX = dx / dl;
      dirZ = dz / dl;
    }
  }
  const yawRad = Math.atan2(dirX, dirZ);
  const yawDeg = Number(((yawRad * 180) / Math.PI).toFixed(2));

  // Anchor selection
  let anchorX = creaturePos.x;
  let anchorZ = creaturePos.z;
  const nearObj = (near && typeof near === 'object') ? near : null;
  if (nearObj && Number.isFinite(Number(nearObj.x)) && Number.isFinite(Number(nearObj.z))) {
    anchorX = Number(nearObj.x);
    anchorZ = Number(nearObj.z);
  } else if (normKind === 'wall' || normKind === 'deflector') {
    const wallDist = clamp(sizeObj.standoff_m ?? 2.0, 1.35, Math.min(3.5, profile.reachM - 0.5));
    anchorX = creaturePos.x + dirX * wallDist;
    anchorZ = creaturePos.z + dirZ * wallDist;
  } else if (normKind === 'lean_to') {
    anchorX = creaturePos.x + dirX * 0.45;
    anchorZ = creaturePos.z + dirZ * 0.45;
  } else if (normKind === 'canopy') {
    // Center canopy over creature's standing spot (or midpoint to predicted impact within reach)
    if (threat?.impactPos && Math.hypot(threat.impactPos.x - creaturePos.x, threat.impactPos.z - creaturePos.z) <= 1.2) {
      anchorX = (creaturePos.x * 0.65 + threat.impactPos.x * 0.35);
      anchorZ = (creaturePos.z * 0.65 + threat.impactPos.z * 0.35);
    } else {
      anchorX = creaturePos.x;
      anchorZ = creaturePos.z;
    }
  }

  // Clamp anchor within reach
  const adx = anchorX - creaturePos.x;
  const adz = anchorZ - creaturePos.z;
  const adist = Math.hypot(adx, adz);
  const maxReach = Math.max(1.5, profile.reachM - 0.2);
  if (adist > maxReach) {
    anchorX = creaturePos.x + (adx / adist) * maxReach;
    anchorZ = creaturePos.z + (adz / adist) * maxReach;
  }

  let rawSpec = null;
  let partRoles = [];
  let coverageRadius = 1.1;
  let footprintRadius = 1.0;

  if (normKind === 'compose') {
    if (!profile.canCompose) {
      return { ok: false, reason: 'parity_disallows_compose' };
    }
    if (!existingSpec || !Array.isArray(existingSpec.parts) || existingSpec.parts.length === 0) {
      return { ok: false, reason: 'missing_compose_spec' };
    }
    rawSpec = JSON.parse(JSON.stringify(existingSpec));
    rawSpec.owner = 'creature';
    rawSpec.parts = rawSpec.parts.slice(0, profile.maxParts);
    partRoles = rawSpec.parts.map(() => 'body');
    coverageRadius = 1.5;
    footprintRadius = 1.4;
  } else if (normKind === 'wall') {
    const lengthM = clamp((sizeObj.length_m ?? 2.6) * sizeScale, 1.0, Math.min(6.0, profile.maxWallLengthM));
    const heightM = clamp((sizeObj.height_m ?? 2.0) * sizeScale, 0.5, 3.0);
    const thickM = clamp((sizeObj.thickness_m ?? (matPreset.startsWith('wood') ? 0.26 : 0.34)), 0.1, 0.5);
    const centerY = heightM * 0.5 - FOUNDATION_SINK_M;
    rawSpec = {
      name: `Protective Wall (${matPreset})`,
      owner: 'creature',
      parts: [
        {
          shape: 'box',
          size: [lengthM, heightM, thickM],
          pos: [0, centerY, 0],
          rot_deg: [0, yawDeg, 0],
          material: { preset: matPreset },
        },
      ],
      physics: { friction: 0.78, restitution: 0.05, collider: 'compound' },
      affordances: ['heavy'],
      spawn: { mode: 'materialize', near: 'point', point: [anchorX, anchorZ], height_m: 0 },
    };
    partRoles = ['wall'];
    coverageRadius = lengthM * 0.55;
    footprintRadius = Math.max(lengthM * 0.5, thickM * 0.5) + 0.15;
  } else if (normKind === 'deflector') {
    const widthM = clamp((sizeObj.width_m ?? 2.5) * sizeScale, 1.4, Math.min(4.2, profile.maxSpanM));
    const heightM = clamp((sizeObj.height_m ?? 2.2) * sizeScale, 1.0, 3.2);
    const thickM = clamp(sizeObj.thickness_m ?? (matPreset === 'stone' ? 0.28 : 0.22), 0.12, 0.48);
    const sillH = 0.24;
    rawSpec = {
      name: `Sloped Deflector (${matPreset})`,
      owner: 'creature',
      parts: [
        {
          shape: 'box',
          size: [widthM, sillH, 0.55],
          pos: [0, sillH * 0.5 - FOUNDATION_SINK_M, 0],
          rot_deg: [0, yawDeg, 0],
          material: { preset: matPreset === 'wood_light' ? 'wood_dark' : matPreset },
        },
        {
          shape: 'box',
          size: [widthM, heightM, thickM],
          pos: [0, heightM * 0.42, 0],
          rot_deg: [36, yawDeg, 0],
          material: { preset: matPreset },
        },
      ],
      physics: { friction: 0.55, restitution: 0.12, collider: 'compound' },
      affordances: ['heavy'],
      spawn: { mode: 'materialize', near: 'point', point: [anchorX, anchorZ], height_m: 0 },
    };
    partRoles = ['sill', 'deflector'];
    coverageRadius = widthM * 0.58;
    footprintRadius = widthM * 0.52;
  } else if (normKind === 'lean_to') {
    const widthM = clamp((sizeObj.width_m ?? 2.4) * sizeScale, 1.5, Math.min(4.0, profile.maxSpanM));
    const depthM = clamp((sizeObj.depth_m ?? 2.2) * sizeScale, 1.5, Math.min(3.6, profile.maxSpanM));
    const roofT = clamp(sizeObj.thickness_m ?? (matPreset.startsWith('wood') ? 0.16 : 0.26), 0.1, 0.45);
    const postW = 0.18;
    const postH = 2.05;
    const offX = widthM * 0.42;
    const offZ = -depthM * 0.4;
    const p1 = rotateXZ(-offX, offZ, yawRad);
    const p2 = rotateXZ(offX, offZ, yawRad);
    rawSpec = {
      name: `Lean-To Shelter (${matPreset})`,
      owner: 'creature',
      parts: [
        {
          shape: 'box',
          size: [widthM, roofT, depthM],
          pos: [0, 1.82, 0],
          rot_deg: [-24, yawDeg, 0],
          material: { preset: matPreset },
        },
        {
          shape: 'box',
          size: [postW, postH + FOUNDATION_SINK_M, postW],
          pos: [p1.x, postH * 0.5 - FOUNDATION_SINK_M * 0.5, p1.z],
          rot_deg: [0, yawDeg, 0],
          material: { preset: matPreset },
        },
        {
          shape: 'box',
          size: [postW, postH + FOUNDATION_SINK_M, postW],
          pos: [p2.x, postH * 0.5 - FOUNDATION_SINK_M * 0.5, p2.z],
          rot_deg: [0, yawDeg, 0],
          material: { preset: matPreset },
        },
      ],
      physics: { friction: 0.72, restitution: 0.05, collider: 'compound' },
      affordances: ['heavy'],
      spawn: { mode: 'materialize', near: 'point', point: [anchorX, anchorZ], height_m: 0 },
    };
    partRoles = ['roof', 'post', 'post'];
    coverageRadius = Math.min(widthM, depthM) * 0.5;
    footprintRadius = Math.max(widthM, depthM) * 0.52;
  } else {
    // canopy (slab on 4 posts, clear inside for creature; span guarantees impactorRadius + 0.5m coverage margin)
    const minNeededSpan = threat?.impactRadius ? 2 * (threat.impactRadius + 0.5) + 0.35 : 2.35;
    const spanM = clamp(Math.max(sizeObj.span_m ?? minNeededSpan, 2.35) * sizeScale, 1.5, Math.min(4.0, profile.maxSpanM));
    const defaultThick = matPreset.startsWith('wood') ? 0.15 : 0.30;
    const roofT = clamp(sizeObj.thickness_m ?? defaultThick, 0.1, 0.5);
    const clearanceH = clamp(sizeObj.clearance_m ?? 2.05, 1.82, 2.6);
    const postW = 0.18;
    const postH = clearanceH;
    const offset = spanM * 0.43;
    const corners = [
      rotateXZ(-offset, -offset, yawRad),
      rotateXZ(offset, -offset, yawRad),
      rotateXZ(-offset, offset, yawRad),
      rotateXZ(offset, offset, yawRad),
    ];

    const parts = [
      {
        shape: 'box',
        size: [spanM, roofT, spanM],
        pos: [0, clearanceH + roofT * 0.5, 0],
        rot_deg: [0, yawDeg, 0],
        material: { preset: matPreset },
      },
    ];
    partRoles = ['roof'];
    for (const c of corners) {
      parts.push({
        shape: 'box',
        size: [postW, postH + FOUNDATION_SINK_M, postW],
        pos: [c.x, postH * 0.5 - FOUNDATION_SINK_M * 0.5, c.z],
        rot_deg: [0, yawDeg, 0],
        material: { preset: matPreset },
      });
      partRoles.push('post');
    }

    rawSpec = {
      name: `Shelter Canopy (${matPreset})`,
      owner: 'creature',
      parts,
      physics: { friction: 0.72, restitution: 0.05, collider: 'compound' },
      affordances: ['heavy'],
      spawn: { mode: 'materialize', near: 'point', point: [anchorX, anchorZ], height_m: 0 },
    };
    coverageRadius = spanM * 0.5;
    footprintRadius = spanM * 0.52;
  }

  const validation = validateAndClampObjectSpec(rawSpec);
  if (!validation.valid || !validation.spec) {
    return { ok: false, reason: validation.reason || 'invalid_spec', validation };
  }

  const spec = validation.spec;
  const partStrengths = spec.parts.map((part, idx) => ({
    partIdx: idx,
    role: partRoles[idx] || 'part',
    volumeM3: Number(estimatePartVolume(part).toFixed(4)),
    strengthJ: Number(computePartStrengthJ(part).toFixed(1)),
  }));
  const matterCost = computeStructureMatterCost(spec.parts);
  const groundY = heightAccess ? heightAccess.getHeight(anchorX, anchorZ) : 0;

  return {
    ok: true,
    kind: normKind,
    material: matPreset,
    spec,
    validation,
    anchor: { x: anchorX, y: groundY, z: anchorZ },
    yawRad,
    yawDeg,
    coverageRadius: Number(coverageRadius.toFixed(3)),
    footprintRadius: Number(footprintRadius.toFixed(3)),
    partRoles,
    partStrengths,
    matterCost,
    parityProfile: profile,
  };
}

/**
 * Check if a candidate structure blocks a >= 20m island exit path from creaturePos
 * using a fast bounded BFS on the navigation grid with candidate blocking footprints overlaid.
 */
export function checkExitGuarantee(navigation, creaturePos, blockingRects = [], minExitDistM = MIN_EXIT_SPAN_M) {
  if (!navigation || !creaturePos) {
    return { ok: true, reachableSpanM: minExitDistM, visitedCount: 0 };
  }
  const cellSize = navigation.cellSize || 0.5;
  const cols = navigation.cols;
  const rows = navigation.rows;
  const grid = navigation.grid;
  if (!cols || !rows || !grid) {
    return { ok: true, reachableSpanM: minExitDistM, visitedCount: 0 };
  }

  // Build quick blocking predicate against candidate ground-blocking parts (walls, deflectors, posts — NOT overhead roofs)
  const isBlockedByCandidate = (wx, wz) => {
    for (const r of blockingRects) {
      const dx = wx - r.x;
      const dz = wz - r.z;
      const c = Math.cos(-(r.yawRad || 0));
      const s = Math.sin(-(r.yawRad || 0));
      const lx = c * dx + s * dz;
      const lz = -s * dx + c * dz;
      const pad = 0.3;
      if (Math.abs(lx) <= r.hx + pad && Math.abs(lz) <= r.hz + pad) {
        return true;
      }
    }
    return false;
  };

  let startCell = navigation.worldToGrid(creaturePos.x, creaturePos.z);
  if (!startCell) return { ok: false, reason: 'out_of_bounds', reachableSpanM: 0, visitedCount: 0 };

  const isCellOk = (idx, wx, wz) => {
    const t = grid[idx];
    if (t !== 1 && t !== 2) return false; // 1=WALKABLE, 2=SCRAMBLE
    if (navigation.dynamicMask && navigation.dynamicMask[idx]) return false;
    if (isBlockedByCandidate(wx, wz)) return false;
    return true;
  };

  // If starting cell happens to brush a wall edge, nudge to nearest free adjacent cell
  let sx = startCell.ix;
  let sz = startCell.iz;
  let sPos = navigation.gridToWorld(sx, sz);
  if (!isCellOk(startCell.idx, sPos.x, sPos.z)) {
    let found = false;
    for (let rad = 1; rad <= 3 && !found; rad++) {
      for (let dz = -rad; dz <= rad && !found; dz++) {
        for (let dx = -rad; dx <= rad && !found; dx++) {
          const nx = sx + dx;
          const nz = sz + dz;
          if (nx < 0 || nx >= cols || nz < 0 || nz >= rows) continue;
          const idx = nz * cols + nx;
          const wp = navigation.gridToWorld(nx, nz);
          if (isCellOk(idx, wp.x, wp.z)) {
            sx = nx;
            sz = nz;
            sPos = wp;
            found = true;
          }
        }
      }
    }
    if (!found) {
      return { ok: false, reason: 'creature_enclosed_at_start', reachableSpanM: 0, visitedCount: 0 };
    }
  }

  const visited = new Set();
  const queue = [sz * cols + sx];
  visited.add(queue[0]);
  let head = 0;
  let maxDist = 0;
  const maxVisitLimit = Math.min(cols * rows, 6500);

  while (head < queue.length && visited.size < maxVisitLimit) {
    const curIdx = queue[head++];
    const cx = curIdx % cols;
    const cz = (curIdx - cx) / cols;
    const wpCur = navigation.gridToWorld(cx, cz);
    const d = Math.hypot(wpCur.x - sPos.x, wpCur.z - sPos.z);
    if (d > maxDist) maxDist = d;
    if (d >= minExitDistM) {
      return {
        ok: true,
        reachableSpanM: Number(d.toFixed(2)),
        visitedCount: visited.size,
      };
    }

    for (let dz = -1; dz <= 1; dz++) {
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dz === 0) continue;
        const nx = cx + dx;
        const nz = cz + dz;
        if (nx < 0 || nx >= cols || nz < 0 || nz >= rows) continue;
        const nIdx = nz * cols + nx;
        if (visited.has(nIdx)) continue;
        const wp = navigation.gridToWorld(nx, nz);
        if (!isCellOk(nIdx, wp.x, wp.z)) continue;
        visited.add(nIdx);
        queue.push(nIdx);
      }
    }
  }

  return {
    ok: maxDist >= minExitDistM,
    reason: maxDist >= minExitDistM ? null : 'blocked_exit_lt_20m',
    reachableSpanM: Number(maxDist.toFixed(2)),
    visitedCount: visited.size,
  };
}

/**
 * Extract ground-blocking rectangles for placement & nav checking (excludes overhead roofs).
 */
export function extractBlockingFootprints(layout) {
  if (!layout?.spec?.parts) return [];
  const rects = [];
  const ax = layout.anchor.x;
  const az = layout.anchor.z;
  const roles = layout.partRoles || [];
  for (let i = 0; i < layout.spec.parts.length; i++) {
    const p = layout.spec.parts[i];
    const role = roles[i] || 'part';
    const bottomY = (p.pos?.[1] || 0) - (p.size?.[1] || 0.4) * 0.5;
    // Skip elevated roof slabs above 1.25m unless they tilt to ground (deflector/lean_to low edge)
    if (role === 'roof' && bottomY > 1.25) continue;
    const yawRad = ((p.rot_deg?.[1] || 0) * Math.PI) / 180;
    rects.push({
      partIdx: i,
      role,
      x: ax + (p.pos?.[0] || 0),
      z: az + (p.pos?.[2] || 0),
      hx: (p.size?.[0] || 0.4) * 0.5,
      hz: (p.size?.[2] || 0.4) * 0.5,
      yawRad,
    });
  }
  return rects;
}

/**
 * Validate placement against reach, water, slope < 25 deg, collider overlap, matter budget, and >= 20m exit guarantee.
 */
export function validateStructurePlacement({
  layout,
  creaturePos,
  heightAccess,
  navigation = null,
  physicsWorld = null,
  placementObjects = [],
  existingStructures = [],
  availableMatter = Infinity,
  creatureOwnedCount = 0,
  maxCreatureObjects = 20,
} = {}) {
  if (!layout || !layout.ok || !layout.spec) {
    return { ok: false, reason: layout?.reason || 'invalid_layout' };
  }
  const ax = layout.anchor.x;
  const az = layout.anchor.z;
  const profile = layout.parityProfile || computeParityProfile(DEFAULT_PARITY);

  // 1. Creature 20-object cap & matter budget check
  if (creatureOwnedCount >= maxCreatureObjects) {
    return { ok: false, reason: 'creature_object_cap_reached' };
  }
  if (layout.matterCost > availableMatter) {
    return { ok: false, reason: 'insufficient_matter', required: layout.matterCost, available: availableMatter };
  }

  // 2. Reach <= 6m (scaled by parity)
  if (creaturePos) {
    const reachDist = Math.hypot(ax - creaturePos.x, az - creaturePos.z);
    if (reachDist > profile.reachM + 0.15) {
      return { ok: false, reason: 'out_of_reach', distanceM: Number(reachDist.toFixed(2)), maxReachM: profile.reachM };
    }
  }

  // 3. World bounds, water exclusion & slope < 25 deg across anchor + footprint sample ring
  const waterLevel = heightAccess?.waterLevel ?? 0;
  const halfW = (heightAccess?.halfWorld ?? 128) - 2.5;
  const samplePts = [{ x: ax, z: az }];
  const rSample = Math.max(0.4, Math.min(layout.footprintRadius * 0.85, 1.8));
  for (let k = 0; k < 4; k++) {
    const a = (k * Math.PI) * 0.5 + (layout.yawRad || 0);
    samplePts.push({ x: ax + Math.cos(a) * rSample, z: az + Math.sin(a) * rSample });
  }

  let maxSlope = 0;
  for (const pt of samplePts) {
    if (Math.abs(pt.x) > halfW || Math.abs(pt.z) > halfW) {
      return { ok: false, reason: 'out_of_bounds' };
    }
    if (heightAccess) {
      const h = heightAccess.getHeight(pt.x, pt.z);
      if (h < waterLevel + 0.25) {
        return { ok: false, reason: 'in_water', height: Number(h.toFixed(2)), waterLevel };
      }
      const sl = estimateLocalSlopeDeg(heightAccess, pt.x, pt.z);
      if (sl > maxSlope) maxSlope = sl;
      if (sl >= MAX_BUILD_SLOPE_DEG) {
        return { ok: false, reason: 'steep_slope', slopeDeg: Number(sl.toFixed(1)), maxSlopeDeg: MAX_BUILD_SLOPE_DEG };
      }
    }
  }

  // 4. Collider & obstacle overlap checks for blocking ground footprints
  const blockingRects = extractBlockingFootprints(layout);

  // Creature capsule check (~0.35m radius)
  if (creaturePos) {
    for (const r of blockingRects) {
      const d = Math.hypot(creaturePos.x - r.x, creaturePos.z - r.z);
      const minSep = Math.min(r.hx, r.hz) + 0.34;
      const maxSpan = Math.hypot(r.hx, r.hz) + 0.34;
      if (d <= maxSpan) {
        const dx = creaturePos.x - r.x;
        const dz = creaturePos.z - r.z;
        const c = Math.cos(-(r.yawRad || 0));
        const s = Math.sin(-(r.yawRad || 0));
        const lx = c * dx + s * dz;
        const lz = -s * dx + c * dz;
        if (Math.abs(lx) < r.hx + 0.32 && Math.abs(lz) < r.hz + 0.32) {
          return { ok: false, reason: 'overlaps_creature', minSep };
        }
      }
    }
  }

  // World static objects (trees, rocks, watchpost, etc.)
  for (const obj of placementObjects) {
    if (!obj) continue;
    const orad = obj.radius ?? 0.65;
    for (const r of blockingRects) {
      const d = Math.hypot((obj.x ?? 0) - r.x, (obj.z ?? 0) - r.z);
      if (d < Math.hypot(r.hx, r.hz) + orad * 0.72) {
        return { ok: false, reason: 'overlaps_world_object', objectId: obj.id || obj.type };
      }
    }
  }

  // Existing built structures
  for (const st of existingStructures) {
    if (!st || st.destroyed) continue;
    for (const part of st.parts || []) {
      if (part.fractured || part.role === 'roof') continue;
      for (const r of blockingRects) {
        const d = Math.hypot(part.worldPos.x - r.x, part.worldPos.z - r.z);
        if (d < Math.max(r.hx, r.hz) + (part.footprintR || 0.35)) {
          return { ok: false, reason: 'overlaps_existing_structure', structureId: st.id };
        }
      }
    }
  }

  // Settled dynamic bodies on ground via physics overlap or transforms
  if (physicsWorld && typeof physicsWorld.overlapSphere === 'function') {
    for (const r of blockingRects) {
      const gy = heightAccess ? heightAccess.getHeight(r.x, r.z) : 0;
      const hits = physicsWorld.overlapSphere(
        { x: r.x, y: gy + 0.55, z: r.z },
        Math.max(0.35, Math.min(r.hx, r.hz) + 0.25),
        { ignoreTerrain: true, ignoreCreature: true, dynamicOnly: true }
      );
      if (hits.length > 0) {
        for (const h of hits) {
          // Ignore tiny low pebbles/debris < 5 kg
          if ((h.mass ?? 0) >= 5) {
            return { ok: false, reason: 'overlaps_dynamic_body', bodyId: h.id };
          }
        }
      }
    }
  }

  // 5. Flood-fill exit guarantee >= 20m
  if (navigation && creaturePos) {
    const exitRes = checkExitGuarantee(navigation, creaturePos, blockingRects, MIN_EXIT_SPAN_M);
    if (!exitRes.ok) {
      return {
        ok: false,
        reason: exitRes.reason || 'blocked_exit',
        reachableSpanM: exitRes.reachableSpanM,
      };
    }
    return {
      ok: true,
      maxSlopeDeg: Number(maxSlope.toFixed(1)),
      reachableSpanM: exitRes.reachableSpanM,
      blockingRects,
    };
  }

  return {
    ok: true,
    maxSlopeDeg: Number(maxSlope.toFixed(1)),
    reachableSpanM: MIN_EXIT_SPAN_M,
    blockingRects,
  };
}

/**
 * Plan and validate the best local candidate spot/angle for a defensive structure.
 * Adjusts position slightly if initial candidate fails slope/overlap/exit checks.
 */
export function planBestStructurePlacement({
  kind = 'canopy',
  material = 'wood',
  size = null,
  near = null,
  creaturePos,
  heading = 0,
  threat = null,
  heightAccess,
  navigation = null,
  physicsWorld = null,
  placementObjects = [],
  existingStructures = [],
  availableMatter = Infinity,
  creatureOwnedCount = 0,
  maxCreatureObjects = 20,
  parity = DEFAULT_PARITY,
  existingSpec = null,
} = {}) {
  const candidates = [];
  const baseNear = near && typeof near === 'object' ? { ...near } : null;

  if (baseNear && Number.isFinite(Number(baseNear.x)) && Number.isFinite(Number(baseNear.z))) {
    candidates.push(baseNear);
    const offsets = [
      [0.8, 0], [-0.8, 0], [0, 0.8], [0, -0.8],
      [1.4, 0.6], [-1.4, -0.6], [0.6, -1.4], [-0.6, 1.4],
    ];
    for (const [ox, oz] of offsets) {
      candidates.push({ x: Number(baseNear.x) + ox, z: Number(baseNear.z) + oz });
    }
  } else {
    candidates.push(null);
    const ringR = kind === 'canopy' ? 0.9 : 1.8;
    for (let k = 0; k < 8; k++) {
      const a = heading + (k * Math.PI) / 4;
      candidates.push({
        x: creaturePos.x + Math.cos(a) * ringR,
        z: creaturePos.z - Math.sin(a) * ringR,
      });
    }
  }

  let firstFailure = null;
  for (let i = 0; i < candidates.length; i++) {
    const candNear = candidates[i];
    const layout = buildStructureLayoutSpec({
      kind,
      material,
      size,
      near: candNear,
      creaturePos,
      heading,
      threat,
      heightAccess,
      parity,
      existingSpec,
    });
    if (!layout.ok) {
      if (!firstFailure) firstFailure = { ok: false, reason: layout.reason, layout };
      continue;
    }
    const check = validateStructurePlacement({
      layout,
      creaturePos,
      heightAccess,
      navigation,
      physicsWorld,
      placementObjects,
      existingStructures,
      availableMatter,
      creatureOwnedCount,
      maxCreatureObjects,
    });
    if (check.ok) {
      return {
        ok: true,
        adjusted: i > 0,
        layout,
        validationCheck: check,
      };
    }
    if (!firstFailure) {
      firstFailure = { ok: false, reason: check.reason, layout, validationCheck: check };
    }
  }

  return firstFailure || { ok: false, reason: 'no_valid_placement' };
}
