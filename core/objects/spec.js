// Pure JS ObjectSpec validator, clamps, PBR material presets, and hand-authored archetypes.
// Zero Three.js or DOM imports. Used by server, physics colliders, spawner, and Three.js builder.

export const OBJECT_LIMITS = {
  maxAxisM: 6.0,
  minPartSizeM: 0.03,
  maxParts: 12,
  maxTriangles: 6000,
  minMassKg: 0.05,
  maxMassKg: 2000.0,
  minDensityKgM3: 40,
  maxDensityKgM3: 12000,
  maxDynamicBodies: 40,
  maxLights: 2,
  maxLathePoints: 16,
  minDistanceM: 1.0,
  maxDistanceM: 10.0,
  minHeightM: 0.0,
  maxHeightM: 60.0,
  maxFriction: 1.5,
  maxRestitution: 0.8,
  maxEmissiveIntensity: 3.0,
};

export const VALID_SHAPES = ['box', 'sphere', 'cylinder', 'capsule', 'cone', 'torus', 'lathe'];

export const VALID_AFFORDANCES = [
  'graspable',
  'pushable',
  'sittable',
  'tool_dig',
  'climbable',
  'container',
  'light_source',
  'fragile',
  'heavy',
];

export const VALID_SPAWN_MODES = ['drop', 'materialize', 'in_hand', 'throw'];
export const VALID_SPAWN_NEARS = ['creature', 'point', 'landmark'];
export const VALID_COLLIDERS = ['compound', 'hull', 'box'];
export const DEFAULT_TELEGRAPH_S = 1.5;
export const CREATURE_MAX_OWNED_OBJECTS = 20;

// Crude threshold fracture strength (J/m^3) for built parts (S1 brief)
export const MATERIAL_STRENGTH_J_PER_M3 = Object.freeze({
  wood: 3e4,
  wood_light: 3e4,
  wood_dark: 3e4,
  stone: 2e5,
  ceramic: 2e5,
  metal: 4e5,
  metal_brushed: 4e5,
  metal_rust: 4e5,
  bone: 1.2e5,
  plastic: 4e4,
  rubber: 2e4,
  glass: 1.5e4,
  cloth: 5e3,
  glow: 1.5e4,
});

export function getMaterialStrengthJPerM3(presetOrMat) {
  const key = typeof presetOrMat === 'string'
    ? presetOrMat.toLowerCase()
    : String(presetOrMat?.preset || 'wood_light').toLowerCase();
  if (MATERIAL_STRENGTH_J_PER_M3[key] !== undefined) {
    return MATERIAL_STRENGTH_J_PER_M3[key];
  }
  if (key.includes('metal') || key.includes('steel') || key.includes('iron')) return 4e5;
  if (key.includes('stone') || key.includes('rock') || key.includes('brick')) return 2e5;
  return 3e4;
}

// 12 calibrated PBR presets under the island's warm sun & coastal haze
export const MATERIAL_PRESETS = {
  wood_dark: { color: '#4f3524', roughness: 0.78, metalness: 0.04, wear: 0.14, defaultDensity: 680 },
  wood_light: { color: '#9c7349', roughness: 0.74, metalness: 0.03, wear: 0.12, defaultDensity: 540 },
  metal_brushed: { color: '#8d96a2', roughness: 0.34, metalness: 0.86, wear: 0.08, defaultDensity: 7800 },
  metal_rust: { color: '#6b412e', roughness: 0.82, metalness: 0.48, wear: 0.18, defaultDensity: 7600 },
  stone: { color: '#6b7075', roughness: 0.88, metalness: 0.05, wear: 0.16, defaultDensity: 2450 },
  cloth: { color: '#7a6f5d', roughness: 0.94, metalness: 0.0, wear: 0.1, defaultDensity: 350 },
  glass: { color: '#b8d7dc', roughness: 0.12, metalness: 0.08, opacity: 0.42, transparent: true, wear: 0.02, defaultDensity: 2500 },
  rubber: { color: '#2b2d30', roughness: 0.86, metalness: 0.02, wear: 0.06, defaultDensity: 1150 },
  plastic: { color: '#3b6d8c', roughness: 0.42, metalness: 0.04, wear: 0.04, defaultDensity: 980 },
  ceramic: { color: '#cbbba2', roughness: 0.28, metalness: 0.05, wear: 0.05, defaultDensity: 2200 },
  bone: { color: '#d4ccb8', roughness: 0.62, metalness: 0.02, wear: 0.1, defaultDensity: 1850 },
  glow: { color: '#f8d284', roughness: 0.35, metalness: 0.0, emissive: '#ffaa38', emissiveIntensity: 2.1, wear: 0.0, defaultDensity: 1100 },
};

export const MATERIAL_PRESET_NAMES = Object.keys(MATERIAL_PRESETS);

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function sanitizeColor(c, fallback) {
  if (typeof c === 'string') {
    const s = c.trim();
    if (/^#[0-9a-fA-F]{6}$/.test(s) || /^#[0-9a-fA-F]{3}$/.test(s)) return s;
  }
  if (typeof c === 'number' && Number.isFinite(c)) {
    return '#' + (Math.max(0, Math.min(0xffffff, Math.round(c))) >>> 0).toString(16).padStart(6, '0');
  }
  return fallback;
}

export function estimatePartTriangles(part, radialSeg = 14) {
  const shape = part.shape || 'box';
  if (shape === 'box') return 12; // beveled extrusion caps smoothly around 44 or 12 base
  if (shape === 'sphere') return radialSeg * Math.max(8, Math.round(radialSeg * 0.7)) * 2;
  if (shape === 'cylinder') return radialSeg * 4;
  if (shape === 'capsule') return radialSeg * 10;
  if (shape === 'cone') return radialSeg * 2;
  if (shape === 'torus') return radialSeg * 10;
  if (shape === 'lathe') {
    const pts = Math.max(2, (part.lathe_profile?.length || 4) - 1);
    return pts * radialSeg * 2 + radialSeg * 2;
  }
  return 24;
}

export function getPartLocalHalfExtents(part) {
  const shape = part.shape || 'box';
  const sz = part.size || [0.4, 0.4, 0.4];
  if (shape === 'sphere') {
    const r = Math.max(0.015, (sz[0] ?? 0.4) * 0.5);
    return [r, r, r];
  }
  if (shape === 'cylinder' || shape === 'capsule' || shape === 'cone') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.03, sz[1] ?? sz[0] ?? 0.6);
    return [r, h * 0.5, r];
  }
  if (shape === 'torus') {
    const majorR = Math.max(0.04, (sz[0] ?? 0.5) * 0.5);
    const tubeR = Math.max(0.01, (sz[1] ?? 0.08) * 0.5);
    return [majorR + tubeR, tubeR, majorR + tubeR];
  }
  if (shape === 'lathe' && Array.isArray(part.lathe_profile) && part.lathe_profile.length >= 2) {
    let maxR = 0.02;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const pt of part.lathe_profile) {
      const r = Math.abs(Number(pt[0]) || 0);
      const y = Number(pt[1]) || 0;
      if (r > maxR) maxR = r;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
    const hy = Math.max(0.02, (maxY - minY) * 0.5);
    return [maxR, hy, maxR];
  }
  return [
    Math.max(0.015, (sz[0] ?? 0.5) * 0.5),
    Math.max(0.015, (sz[1] ?? 0.5) * 0.5),
    Math.max(0.015, (sz[2] ?? 0.5) * 0.5),
  ];
}

function getLatheVerticalMidOffset(part) {
  if (part.shape !== 'lathe' || !Array.isArray(part.lathe_profile) || part.lathe_profile.length < 2) return 0;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const pt of part.lathe_profile) {
    const y = Number(pt[1]) || 0;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return (minY + maxY) * 0.5;
}

export function estimateSpecBounds(parts) {
  if (!parts || parts.length === 0) {
    return { min: [0, 0, 0], max: [0, 0, 0], size: [0, 0, 0], center: [0, 0, 0], halfExtents: [0.1, 0.1, 0.1] };
  }
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;

  for (const p of parts) {
    const [hx, hy, hz] = getPartLocalHalfExtents(p);
    const rx = ((p.rot_deg?.[0] || 0) * Math.PI) / 180;
    const ry = ((p.rot_deg?.[1] || 0) * Math.PI) / 180;
    const rz = ((p.rot_deg?.[2] || 0) * Math.PI) / 180;

    // Conservative rotated OBB -> AABB half extents
    const cx = Math.cos(rx); const sx = Math.sin(rx);
    const cy = Math.cos(ry); const sy = Math.sin(ry);
    const cz = Math.cos(rz); const sz = Math.sin(rz);

    // Three.js intrinsic XYZ rotation matrix entries
    const m00 = cy * cz;
    const m01 = -cy * sz;
    const m02 = sy;
    const m10 = cx * sz + cz * sx * sy;
    const m11 = cx * cz - sx * sy * sz;
    const m12 = -cy * sx;
    const m20 = sx * sz - cx * cz * sy;
    const m21 = cz * sx + cx * sy * sz;
    const m22 = cx * cy;

    const ahx = Math.abs(m00) * hx + Math.abs(m01) * hy + Math.abs(m02) * hz;
    const ahy = Math.abs(m10) * hx + Math.abs(m11) * hy + Math.abs(m12) * hz;
    const ahz = Math.abs(m20) * hx + Math.abs(m21) * hy + Math.abs(m22) * hz;

    const px = p.pos?.[0] || 0;
    const py = (p.pos?.[1] || 0) + getLatheVerticalMidOffset(p);
    const pz = p.pos?.[2] || 0;

    if (px - ahx < minX) minX = px - ahx;
    if (py - ahy < minY) minY = py - ahy;
    if (pz - ahz < minZ) minZ = pz - ahz;
    if (px + ahx > maxX) maxX = px + ahx;
    if (py + ahy > maxY) maxY = py + ahy;
    if (pz + ahz > maxZ) maxZ = pz + ahz;
  }

  const sizeX = Math.max(0.03, maxX - minX);
  const sizeY = Math.max(0.03, maxY - minY);
  const sizeZ = Math.max(0.03, maxZ - minZ);
  return {
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
    size: [sizeX, sizeY, sizeZ],
    center: [(minX + maxX) * 0.5, (minY + maxY) * 0.5, (minZ + maxZ) * 0.5],
    halfExtents: [sizeX * 0.5, sizeY * 0.5, sizeZ * 0.5],
  };
}

export function estimatePartVolume(part) {
  const shape = part.shape || 'box';
  const sz = part.size || [0.4, 0.4, 0.4];
  if (shape === 'sphere') {
    const r = Math.max(0.015, (sz[0] ?? 0.4) * 0.5);
    return (4 / 3) * Math.PI * r * r * r;
  }
  if (shape === 'cylinder') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.03, sz[1] ?? 0.6);
    return Math.PI * r * r * h;
  }
  if (shape === 'capsule') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(2 * r, sz[1] ?? 0.6);
    const cylH = Math.max(0, h - 2 * r);
    return Math.PI * r * r * cylH + (4 / 3) * Math.PI * r * r * r;
  }
  if (shape === 'cone') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.03, sz[1] ?? 0.6);
    return (1 / 3) * Math.PI * r * r * h;
  }
  if (shape === 'torus') {
    const R = Math.max(0.03, (sz[0] ?? 0.4) * 0.5);
    const r = Math.max(0.01, (sz[1] ?? 0.08) * 0.5);
    return 2 * Math.PI * Math.PI * R * r * r;
  }
  if (shape === 'lathe' && Array.isArray(part.lathe_profile) && part.lathe_profile.length >= 2) {
    let vol = 0;
    for (let i = 0; i < part.lathe_profile.length - 1; i++) {
      const r0 = Math.max(0, Number(part.lathe_profile[i][0]) || 0);
      const y0 = Number(part.lathe_profile[i][1]) || 0;
      const r1 = Math.max(0, Number(part.lathe_profile[i + 1][0]) || 0);
      const y1 = Number(part.lathe_profile[i + 1][1]) || 0;
      const dh = Math.abs(y1 - y0);
      vol += (Math.PI * dh * (r0 * r0 + r0 * r1 + r1 * r1)) / 3;
    }
    return Math.max(1e-4, vol);
  }
  const wx = Math.max(0.03, sz[0] ?? 0.5);
  const wy = Math.max(0.03, sz[1] ?? 0.5);
  const wz = Math.max(0.03, sz[2] ?? 0.5);
  return wx * wy * wz;
}

export function computePartStrengthJ(part) {
  const volumeM3 = estimatePartVolume(part || {});
  const cMat = getMaterialStrengthJPerM3(part?.material?.preset || part?.material);
  return cMat * volumeM3;
}

// -----------------------------------------------------------------------------
// 11 Hand-Authored Multi-Part Archetypes (centered around local origin)
// -----------------------------------------------------------------------------

export const ARCHETYPES = {
  piano: {
    name: 'Upright Piano',
    archetype: 'piano',
    parts: [
      { shape: 'box', size: [1.48, 0.68, 0.44], pos: [0, 0.21, -0.18], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#2b1b14', roughness: 0.34 } },
      { shape: 'box', size: [1.50, 0.54, 0.38], pos: [0, -0.30, -0.15], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#332018', roughness: 0.42 } },
      { shape: 'box', size: [1.50, 0.14, 0.48], pos: [0, -0.02, 0.22], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#2b1b14', roughness: 0.36 } },
      { shape: 'box', size: [1.38, 0.05, 0.26], pos: [0, 0.06, 0.28], rot_deg: [0, 0, 0], material: { preset: 'bone', color: '#ede7d7', roughness: 0.28 } },
      { shape: 'box', size: [1.26, 0.035, 0.10], pos: [0, 0.095, 0.21], rot_deg: [0, 0, 0], material: { preset: 'rubber', color: '#1b1c1f', roughness: 0.35 } },
      { shape: 'box', size: [1.54, 0.06, 0.48], pos: [0, 0.56, -0.16], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#241610', roughness: 0.3 } },
      { shape: 'box', size: [0.10, 0.48, 0.14], pos: [-0.66, -0.31, 0.34], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#2e1d15' } },
      { shape: 'box', size: [0.10, 0.48, 0.14], pos: [0.66, -0.31, 0.34], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#2e1d15' } },
      { shape: 'box', size: [0.22, 0.04, 0.08], pos: [0, -0.52, 0.08], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#c4a24d', metalness: 0.9, roughness: 0.28 } },
    ],
    physics: { mass_kg: 250, friction: 0.72, restitution: 0.05, collider: 'compound' },
    affordances: ['heavy', 'pushable', 'climbable'],
    spawn: { mode: 'drop', near: 'creature', distance_m: 4.5, bearing_deg: 0, height_m: 25 },
  },

  shovel: {
    name: 'Garden Shovel',
    archetype: 'shovel',
    parts: [
      { shape: 'cylinder', size: [0.042, 0.88, 0.042], pos: [0, 0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_light', color: '#9c7144' } },
      { shape: 'cylinder', size: [0.036, 0.14, 0.036], pos: [0, 0.58, 0], rot_deg: [0, 0, 90], material: { preset: 'wood_dark', color: '#4f3522' } },
      { shape: 'box', size: [0.12, 0.12, 0.036], pos: [0, 0.50, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust' } },
      { shape: 'cylinder', size: [0.052, 0.14, 0.052], pos: [0, -0.40, 0.01], rot_deg: [6, 0, 0], material: { preset: 'metal_brushed', color: '#78828d' } },
      { shape: 'box', size: [0.22, 0.28, 0.03], pos: [0, -0.56, 0.035], rot_deg: [12, 0, 0], material: { preset: 'metal_brushed', color: '#8a95a1', roughness: 0.42 } },
    ],
    physics: { mass_kg: 2.0, friction: 0.65, restitution: 0.08, collider: 'compound' },
    affordances: ['graspable', 'tool_dig'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 2.5, bearing_deg: 20, height_m: 0.5 },
  },

  crate: {
    name: 'Timber Crate',
    archetype: 'crate',
    parts: [
      { shape: 'box', size: [0.54, 0.54, 0.54], pos: [0, 0, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_light', color: '#966c41' } },
      { shape: 'box', size: [0.60, 0.08, 0.60], pos: [0, 0.26, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#6b4929' } },
      { shape: 'box', size: [0.60, 0.08, 0.60], pos: [0, -0.26, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#6b4929' } },
      { shape: 'box', size: [0.08, 0.46, 0.60], pos: [-0.26, 0, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#6b4929' } },
      { shape: 'box', size: [0.08, 0.46, 0.60], pos: [0.26, 0, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#6b4929' } },
      { shape: 'box', size: [0.06, 0.44, 0.03], pos: [0, 0, 0.27], rot_deg: [0, 0, 45], material: { preset: 'wood_dark', color: '#7a542f' } },
      { shape: 'box', size: [0.06, 0.44, 0.03], pos: [0, 0, -0.27], rot_deg: [0, 0, -45], material: { preset: 'wood_dark', color: '#7a542f' } },
    ],
    physics: { mass_kg: 12, friction: 0.72, restitution: 0.06, collider: 'box' },
    affordances: ['pushable', 'climbable', 'container'],
    spawn: { mode: 'drop', near: 'creature', distance_m: 3.0, bearing_deg: 0, height_m: 2.5 },
  },

  barrel: {
    name: 'Oak Barrel',
    archetype: 'barrel',
    parts: [
      {
        shape: 'lathe',
        size: [0.62, 0.90, 0.62],
        pos: [0, 0, 0],
        rot_deg: [0, 0, 0],
        lathe_profile: [[0.0, -0.45], [0.24, -0.45], [0.28, -0.22], [0.31, 0.0], [0.28, 0.22], [0.24, 0.45], [0.0, 0.45]],
        material: { preset: 'wood_dark', color: '#6b4728' },
      },
      { shape: 'torus', size: [0.56, 0.036, 0.56], pos: [0, 0.26, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#45484d' } },
      { shape: 'torus', size: [0.56, 0.036, 0.56], pos: [0, -0.26, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#45484d' } },
      { shape: 'cylinder', size: [0.46, 0.04, 0.46], pos: [0, 0.44, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_light', color: '#8a623c' } },
    ],
    physics: { mass_kg: 20, friction: 0.62, restitution: 0.08, collider: 'compound' },
    affordances: ['container', 'pushable', 'climbable'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 3.2, bearing_deg: 35, height_m: 0.3 },
  },

  ball: {
    name: 'Field Ball',
    archetype: 'ball',
    parts: [
      { shape: 'sphere', size: [0.32, 0.32, 0.32], pos: [0, 0, 0], rot_deg: [0, 0, 0], material: { preset: 'rubber', color: '#c85a32', roughness: 0.58 } },
      { shape: 'torus', size: [0.31, 0.025, 0.31], pos: [0, 0, 0], rot_deg: [0, 0, 0], material: { preset: 'bone', color: '#e6dfd1', roughness: 0.52 } },
      { shape: 'torus', size: [0.31, 0.025, 0.31], pos: [0, 0, 0], rot_deg: [90, 0, 0], material: { preset: 'bone', color: '#e6dfd1', roughness: 0.52 } },
    ],
    physics: { mass_kg: 0.5, friction: 0.55, restitution: 0.68, collider: 'compound' },
    affordances: ['graspable', 'pushable'],
    spawn: { mode: 'drop', near: 'creature', distance_m: 2.6, bearing_deg: -15, height_m: 2.0 },
  },

  bench: {
    name: 'Park Bench',
    archetype: 'bench',
    parts: [
      { shape: 'box', size: [1.50, 0.05, 0.44], pos: [0, 0.02, 0.04], rot_deg: [0, 0, 0], material: { preset: 'wood_light', color: '#8d643d' } },
      { shape: 'box', size: [1.50, 0.34, 0.05], pos: [0, 0.25, -0.19], rot_deg: [-10, 0, 0], material: { preset: 'wood_light', color: '#845d38' } },
      { shape: 'box', size: [0.06, 0.44, 0.46], pos: [-0.62, -0.20, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#393e44' } },
      { shape: 'box', size: [0.06, 0.44, 0.46], pos: [0.62, -0.20, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#393e44' } },
      { shape: 'box', size: [0.05, 0.06, 0.42], pos: [-0.62, 0.16, 0.02], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#393e44' } },
      { shape: 'box', size: [0.05, 0.06, 0.42], pos: [0.62, 0.16, 0.02], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#393e44' } },
    ],
    physics: { mass_kg: 25, friction: 0.78, restitution: 0.04, collider: 'compound' },
    affordances: ['sittable', 'climbable', 'pushable'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 3.0, bearing_deg: 25, height_m: 0.2 },
  },

  chair: {
    name: 'Wooden Chair',
    archetype: 'chair',
    parts: [
      { shape: 'box', size: [0.48, 0.05, 0.46], pos: [0, 0.0, 0.0], rot_deg: [0, 0, 0], material: { preset: 'wood_light', color: '#976c44' } },
      { shape: 'cylinder', size: [0.045, 0.44, 0.045], pos: [-0.19, -0.23, 0.18], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'cylinder', size: [0.045, 0.44, 0.045], pos: [0.19, -0.23, 0.18], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'cylinder', size: [0.045, 0.44, 0.045], pos: [-0.19, -0.23, -0.18], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'cylinder', size: [0.045, 0.44, 0.045], pos: [0.19, -0.23, -0.18], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'box', size: [0.05, 0.46, 0.05], pos: [-0.19, 0.24, -0.20], rot_deg: [-6, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'box', size: [0.05, 0.46, 0.05], pos: [0.19, 0.24, -0.20], rot_deg: [-6, 0, 0], material: { preset: 'wood_dark', color: '#614127' } },
      { shape: 'box', size: [0.46, 0.18, 0.04], pos: [0, 0.36, -0.22], rot_deg: [-6, 0, 0], material: { preset: 'wood_light', color: '#976c44' } },
    ],
    physics: { mass_kg: 9.0, friction: 0.72, restitution: 0.05, collider: 'compound' },
    affordances: ['sittable', 'graspable', 'pushable'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 2.8, bearing_deg: -30, height_m: 0.2 },
  },

  lantern: {
    name: 'Brass Lantern',
    archetype: 'lantern',
    parts: [
      { shape: 'cylinder', size: [0.22, 0.06, 0.22], pos: [0, -0.18, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#b58d3d' } },
      { shape: 'cylinder', size: [0.16, 0.22, 0.16], pos: [0, -0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'glass' } },
      { shape: 'sphere', size: [0.09, 0.09, 0.09], pos: [0, -0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'glow', color: '#ffe29a', emissive: '#ff9d2e', emissiveIntensity: 2.4 } },
      { shape: 'cone', size: [0.24, 0.10, 0.24], pos: [0, 0.12, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#9c7830' } },
      { shape: 'torus', size: [0.14, 0.022, 0.14], pos: [0, 0.19, 0], rot_deg: [90, 0, 0], material: { preset: 'metal_rust', color: '#4c3e26' } },
      { shape: 'cylinder', size: [0.02, 0.24, 0.02], pos: [-0.09, -0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#8f7031' } },
      { shape: 'cylinder', size: [0.02, 0.24, 0.02], pos: [0.09, -0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#8f7031' } },
    ],
    physics: { mass_kg: 1.6, friction: 0.6, restitution: 0.1, collider: 'compound' },
    affordances: ['light_source', 'graspable', 'fragile'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 2.2, bearing_deg: 15, height_m: 0.4 },
  },

  anvil: {
    name: 'Iron Anvil',
    archetype: 'anvil',
    parts: [
      { shape: 'box', size: [0.50, 0.11, 0.28], pos: [0, -0.15, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#3b3e42' } },
      { shape: 'box', size: [0.30, 0.14, 0.19], pos: [-0.03, -0.03, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#43464b' } },
      { shape: 'box', size: [0.46, 0.13, 0.24], pos: [-0.04, 0.10, 0], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#61666e', roughness: 0.44 } },
      { shape: 'cone', size: [0.16, 0.28, 0.16], pos: [0.27, 0.10, 0], rot_deg: [0, 0, -90], material: { preset: 'metal_brushed', color: '#686e77', roughness: 0.40 } },
    ],
    physics: { mass_kg: 60, friction: 0.72, restitution: 0.05, collider: 'compound' },
    affordances: ['heavy', 'climbable'],
    spawn: { mode: 'drop', near: 'creature', distance_m: 3.5, bearing_deg: 0, height_m: 14 },
  },

  log: {
    name: 'Fallen Log',
    archetype: 'log',
    parts: [
      { shape: 'cylinder', size: [0.42, 2.0, 0.42], pos: [0, 0, 0], rot_deg: [0, 0, 90], material: { preset: 'wood_dark', color: '#533b28', roughness: 0.88 } },
      { shape: 'cylinder', size: [0.34, 2.02, 0.34], pos: [0, 0, 0], rot_deg: [0, 0, 90], material: { preset: 'wood_light', color: '#b58d61', roughness: 0.72 } },
      { shape: 'cylinder', size: [0.13, 0.34, 0.13], pos: [0.36, 0.18, 0.14], rot_deg: [28, 0, -35], material: { preset: 'wood_dark', color: '#533b28' } },
    ],
    physics: { mass_kg: 40, friction: 0.76, restitution: 0.04, collider: 'compound' },
    affordances: ['sittable', 'climbable', 'pushable'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 3.2, bearing_deg: -20, height_m: 0.2 },
  },

  boulder: {
    name: 'Granite Boulder',
    archetype: 'boulder',
    parts: [
      { shape: 'sphere', size: [1.08, 0.94, 1.02], pos: [0, 0, 0], rot_deg: [8, 22, -5], material: { preset: 'stone', color: '#6e7278', roughness: 0.9 } },
      { shape: 'box', size: [0.76, 0.56, 0.72], pos: [0.12, -0.06, 0.08], rot_deg: [18, 40, 12], material: { preset: 'stone', color: '#63686f', roughness: 0.92 } },
      { shape: 'sphere', size: [0.68, 0.54, 0.64], pos: [-0.20, 0.10, -0.12], rot_deg: [-12, 15, 25], material: { preset: 'stone', color: '#7b7e82', roughness: 0.86 } },
    ],
    physics: { mass_kg: 1800, friction: 0.84, restitution: 0.04, collider: 'hull' },
    affordances: ['heavy', 'climbable'],
    spawn: { mode: 'drop', near: 'creature', distance_m: 4.0, bearing_deg: 0, height_m: 20 },
  },
};

export const ARCHETYPE_IDS = Object.keys(ARCHETYPES);

export function cloneArchetypeSpec(archetypeId, overrides = {}) {
  const base = ARCHETYPES[archetypeId];
  if (!base) return null;
  const copy = JSON.parse(JSON.stringify(base));
  if (overrides.name) copy.name = overrides.name;
  if (overrides.spawn) copy.spawn = { ...copy.spawn, ...overrides.spawn };
  if (overrides.physics) copy.physics = { ...copy.physics, ...overrides.physics };
  if (overrides.affordances) copy.affordances = [...overrides.affordances];
  return copy;
}

export function validateAndClampObjectSpec(rawSpec) {
  const changes = [];
  if (!isPlainObject(rawSpec)) {
    return {
      valid: false,
      reason: 'ObjectSpec must be a non-null plain object',
      spec: null,
      changes: ['rejected: non-object input'],
      stats: null,
    };
  }

  // Drop unknown top-level keys
  const allowedTop = new Set(['name', 'archetype', 'parts', 'physics', 'affordances', 'spawn', 'lifetime_s', 'owner']);
  for (const key of Object.keys(rawSpec)) {
    if (!allowedTop.has(key)) {
      changes.push(`dropped unknown field "${key}"`);
    }
  }
  const owner = rawSpec.owner === 'creature' ? 'creature' : (rawSpec.owner === 'overseer' ? 'overseer' : undefined);

  let archetype = typeof rawSpec.archetype === 'string' && ARCHETYPES[rawSpec.archetype.toLowerCase()]
    ? rawSpec.archetype.toLowerCase()
    : undefined;
  if (rawSpec.archetype !== undefined && !archetype) {
    changes.push(`dropped unknown archetype "${rawSpec.archetype}"`);
  }

  let rawParts = Array.isArray(rawSpec.parts) ? rawSpec.parts : null;
  if ((!rawParts || rawParts.length === 0) && archetype) {
    rawParts = ARCHETYPES[archetype].parts;
    changes.push(`filled parts from archetype "${archetype}"`);
  }
  if (!rawParts || rawParts.length === 0) {
    return {
      valid: false,
      reason: 'ObjectSpec has no parts and no valid archetype',
      spec: null,
      changes,
      stats: null,
    };
  }

  if (rawParts.length > OBJECT_LIMITS.maxParts) {
    changes.push(`clamped parts count ${rawParts.length} -> ${OBJECT_LIMITS.maxParts}`);
    rawParts = rawParts.slice(0, OBJECT_LIMITS.maxParts);
  }

  const allowedPartKeys = new Set(['shape', 'size', 'pos', 'rot_deg', 'lathe_profile', 'material']);
  const allowedMatKeys = new Set(['preset', 'color', 'roughness', 'metalness', 'emissive', 'emissiveIntensity']);

  const parts = [];
  for (let i = 0; i < rawParts.length; i++) {
    const rp = rawParts[i];
    if (!isPlainObject(rp)) {
      changes.push(`dropped invalid part[${i}]`);
      continue;
    }
    for (const k of Object.keys(rp)) {
      if (!allowedPartKeys.has(k)) {
        changes.push(`dropped unknown field parts[${i}].${k}`);
      }
    }

    let shape = typeof rp.shape === 'string' ? rp.shape.toLowerCase() : 'box';
    if (!VALID_SHAPES.includes(shape)) {
      changes.push(`replaced invalid parts[${i}].shape "${rp.shape}" -> "box"`);
      shape = 'box';
    }

    const rawSize = Array.isArray(rp.size) ? rp.size : [0.4, 0.4, 0.4];
    const sz0 = Number(rawSize[0] ?? 0.4);
    const sz1 = Number(rawSize[1] ?? rawSize[0] ?? 0.4);
    const sz2 = Number(rawSize[2] ?? rawSize[0] ?? 0.4);
    const size = [
      clamp(Number.isFinite(sz0) ? sz0 : 0.4, OBJECT_LIMITS.minPartSizeM, OBJECT_LIMITS.maxAxisM),
      clamp(Number.isFinite(sz1) ? sz1 : 0.4, OBJECT_LIMITS.minPartSizeM, OBJECT_LIMITS.maxAxisM),
      clamp(Number.isFinite(sz2) ? sz2 : 0.4, OBJECT_LIMITS.minPartSizeM, OBJECT_LIMITS.maxAxisM),
    ];
    if (size[0] !== sz0 || size[1] !== sz1 || size[2] !== sz2) {
      changes.push(`clamped parts[${i}].size [${sz0}, ${sz1}, ${sz2}] -> [${size.map((v) => Number(v.toFixed(3))).join(', ')}]`);
    }

    const rawPos = Array.isArray(rp.pos) ? rp.pos : [0, 0, 0];
    const pos = [
      clamp(Number(rawPos[0]) || 0, -OBJECT_LIMITS.maxAxisM, OBJECT_LIMITS.maxAxisM),
      clamp(Number(rawPos[1]) || 0, -OBJECT_LIMITS.maxAxisM, OBJECT_LIMITS.maxAxisM),
      clamp(Number(rawPos[2]) || 0, -OBJECT_LIMITS.maxAxisM, OBJECT_LIMITS.maxAxisM),
    ];
    if (pos[0] !== (Number(rawPos[0]) || 0) || pos[1] !== (Number(rawPos[1]) || 0) || pos[2] !== (Number(rawPos[2]) || 0)) {
      changes.push(`clamped parts[${i}].pos within +/-${OBJECT_LIMITS.maxAxisM} m`);
    }

    const rawRot = Array.isArray(rp.rot_deg) ? rp.rot_deg : [0, 0, 0];
    const rot_deg = [
      clamp(Number(rawRot[0]) || 0, -360, 360),
      clamp(Number(rawRot[1]) || 0, -360, 360),
      clamp(Number(rawRot[2]) || 0, -360, 360),
    ];

    let lathe_profile;
    if (shape === 'lathe') {
      let rawPts = Array.isArray(rp.lathe_profile) && rp.lathe_profile.length >= 2
        ? rp.lathe_profile
        : [[0.0, -size[1] * 0.5], [size[0] * 0.5, -size[1] * 0.45], [size[0] * 0.5, size[1] * 0.45], [0.0, size[1] * 0.5]];
      if (rawPts.length > OBJECT_LIMITS.maxLathePoints) {
        changes.push(`clamped parts[${i}].lathe_profile length ${rawPts.length} -> ${OBJECT_LIMITS.maxLathePoints}`);
        rawPts = rawPts.slice(0, OBJECT_LIMITS.maxLathePoints);
      }
      lathe_profile = rawPts.map((pt) => [
        clamp(Math.abs(Number(pt?.[0]) || 0), 0, OBJECT_LIMITS.maxAxisM * 0.5),
        clamp(Number(pt?.[1]) || 0, -OBJECT_LIMITS.maxAxisM * 0.5, OBJECT_LIMITS.maxAxisM * 0.5),
      ]);
    }

    const rm = isPlainObject(rp.material) ? rp.material : {};
    for (const k of Object.keys(rm)) {
      if (!allowedMatKeys.has(k)) {
        changes.push(`dropped unknown field parts[${i}].material.${k}`);
      }
    }
    const presetName = typeof rm.preset === 'string' && MATERIAL_PRESETS[rm.preset] ? rm.preset : 'wood_light';
    if (rm.preset !== undefined && !MATERIAL_PRESETS[rm.preset]) {
      changes.push(`replaced unknown material.preset "${rm.preset}" -> "wood_light"`);
    }
    const presetDef = MATERIAL_PRESETS[presetName];
    const rawRough = rm.roughness !== undefined ? Number(rm.roughness) : presetDef.roughness;
    const rawMetal = rm.metalness !== undefined ? Number(rm.metalness) : presetDef.metalness;
    const rawEmInt = rm.emissiveIntensity !== undefined ? Number(rm.emissiveIntensity) : (presetDef.emissiveIntensity ?? 0);

    const roughness = clamp(Number.isFinite(rawRough) ? rawRough : presetDef.roughness, 0, 1);
    const metalness = clamp(Number.isFinite(rawMetal) ? rawMetal : presetDef.metalness, 0, 1);
    const emissiveIntensity = clamp(Number.isFinite(rawEmInt) ? rawEmInt : 0, 0, OBJECT_LIMITS.maxEmissiveIntensity);

    if (roughness !== rawRough && rm.roughness !== undefined) changes.push(`clamped parts[${i}].material.roughness -> ${roughness}`);
    if (metalness !== rawMetal && rm.metalness !== undefined) changes.push(`clamped parts[${i}].material.metalness -> ${metalness}`);
    if (emissiveIntensity !== rawEmInt && rm.emissiveIntensity !== undefined) changes.push(`clamped parts[${i}].material.emissiveIntensity -> ${emissiveIntensity}`);

    const mat = {
      preset: presetName,
      color: sanitizeColor(rm.color, presetDef.color),
      roughness,
      metalness,
    };
    if (rm.emissive || presetDef.emissive) {
      mat.emissive = sanitizeColor(rm.emissive, presetDef.emissive || '#000000');
      mat.emissiveIntensity = emissiveIntensity;
    } else if (emissiveIntensity > 0) {
      mat.emissive = mat.color;
      mat.emissiveIntensity = emissiveIntensity;
    }

    const cleanPart = { shape, size, pos, rot_deg, material: mat };
    if (lathe_profile) cleanPart.lathe_profile = lathe_profile;
    parts.push(cleanPart);
  }

  if (parts.length === 0) {
    return { valid: false, reason: 'No valid parts remaining after validation', spec: null, changes, stats: null };
  }

  // Uniformly shrink parts & positions if bounding box exceeds 6m per axis
  let bounds = estimateSpecBounds(parts);
  const maxSpan = Math.max(bounds.size[0], bounds.size[1], bounds.size[2]);
  if (maxSpan > OBJECT_LIMITS.maxAxisM) {
    const scale = OBJECT_LIMITS.maxAxisM / maxSpan;
    changes.push(`scaled whole object by ${scale.toFixed(3)} to satisfy ${OBJECT_LIMITS.maxAxisM}m axis limit (was ${maxSpan.toFixed(2)}m)`);
    for (const p of parts) {
      p.size = p.size.map((v) => Math.max(OBJECT_LIMITS.minPartSizeM, v * scale));
      p.pos = p.pos.map((v) => v * scale);
      if (p.lathe_profile) {
        p.lathe_profile = p.lathe_profile.map(([r, y]) => [r * scale, y * scale]);
      }
    }
    bounds = estimateSpecBounds(parts);
  }

  // Check triangle budget & pick radial segments accordingly
  let radialSegments = 16;
  let estTris = parts.reduce((acc, p) => acc + estimatePartTriangles(p, radialSegments), 0);
  while (estTris > OBJECT_LIMITS.maxTriangles && radialSegments > 6) {
    radialSegments -= 2;
    estTris = parts.reduce((acc, p) => acc + estimatePartTriangles(p, radialSegments), 0);
  }
  if (estTris > OBJECT_LIMITS.maxTriangles) {
    // Drop tail decorative parts until within budget
    while (parts.length > 1 && estTris > OBJECT_LIMITS.maxTriangles) {
      parts.pop();
      estTris = parts.reduce((acc, p) => acc + estimatePartTriangles(p, radialSegments), 0);
    }
    changes.push(`trimmed parts/segments to respect ${OBJECT_LIMITS.maxTriangles} triangle budget (${estTris} tris)`);
    bounds = estimateSpecBounds(parts);
  } else if (radialSegments < 16) {
    changes.push(`reduced curve segments to ${radialSegments} to fit ${OBJECT_LIMITS.maxTriangles} triangle budget`);
  }

  // Estimate total volume & default density
  let totalVol = 0;
  let weightedDensSum = 0;
  for (const p of parts) {
    const v = estimatePartVolume(p);
    const d = MATERIAL_PRESETS[p.material.preset]?.defaultDensity ?? 800;
    totalVol += v;
    weightedDensSum += v * d;
  }
  totalVol = Math.max(1e-4, totalVol);
  const defaultDensity = weightedDensSum / totalVol;

  const baseArch = archetype ? ARCHETYPES[archetype] : null;
  const rp = isPlainObject(rawSpec.physics) ? rawSpec.physics : {};
  const allowedPhysKeys = new Set(['density', 'mass_kg', 'friction', 'restitution', 'collider']);
  for (const k of Object.keys(rp)) {
    if (!allowedPhysKeys.has(k)) changes.push(`dropped unknown field physics.${k}`);
  }

  let mass_kg;
  let density;
  if (Number.isFinite(Number(rp.mass_kg))) {
    const rawM = Number(rp.mass_kg);
    mass_kg = clamp(rawM, OBJECT_LIMITS.minMassKg, OBJECT_LIMITS.maxMassKg);
    if (mass_kg !== rawM) changes.push(`clamped physics.mass_kg ${rawM} -> ${mass_kg}`);
    density = clamp(mass_kg / totalVol, OBJECT_LIMITS.minDensityKgM3, OBJECT_LIMITS.maxDensityKgM3);
  } else if (Number.isFinite(Number(rp.density))) {
    const rawD = Number(rp.density);
    density = clamp(rawD, OBJECT_LIMITS.minDensityKgM3, OBJECT_LIMITS.maxDensityKgM3);
    if (density !== rawD) changes.push(`clamped physics.density ${rawD} -> ${density}`);
    const estM = density * totalVol;
    mass_kg = clamp(estM, OBJECT_LIMITS.minMassKg, OBJECT_LIMITS.maxMassKg);
    if (mass_kg !== estM) changes.push(`clamped derived mass_kg ${estM.toFixed(2)} -> ${mass_kg}`);
  } else if (baseArch?.physics?.mass_kg) {
    mass_kg = clamp(baseArch.physics.mass_kg, OBJECT_LIMITS.minMassKg, OBJECT_LIMITS.maxMassKg);
    density = mass_kg / totalVol;
  } else {
    const estM = defaultDensity * totalVol;
    mass_kg = clamp(estM, OBJECT_LIMITS.minMassKg, OBJECT_LIMITS.maxMassKg);
    if (mass_kg !== estM) changes.push(`clamped default mass_kg ${estM.toFixed(2)} -> ${mass_kg}`);
    density = mass_kg / totalVol;
  }

  const rawFric = rp.friction !== undefined ? Number(rp.friction) : (baseArch?.physics?.friction ?? 0.68);
  const friction = clamp(Number.isFinite(rawFric) ? rawFric : 0.68, 0, OBJECT_LIMITS.maxFriction);
  if (rp.friction !== undefined && friction !== rawFric) changes.push(`clamped physics.friction ${rawFric} -> ${friction}`);

  const rawRest = rp.restitution !== undefined ? Number(rp.restitution) : (baseArch?.physics?.restitution ?? 0.06);
  const restitution = clamp(Number.isFinite(rawRest) ? rawRest : 0.06, 0, OBJECT_LIMITS.maxRestitution);
  if (rp.restitution !== undefined && restitution !== rawRest) changes.push(`clamped physics.restitution ${rawRest} -> ${restitution}`);

  let collider = typeof rp.collider === 'string' && VALID_COLLIDERS.includes(rp.collider)
    ? rp.collider
    : (baseArch?.physics?.collider ?? 'compound');
  if (rp.collider !== undefined && !VALID_COLLIDERS.includes(rp.collider)) {
    changes.push(`replaced invalid physics.collider "${rp.collider}" -> "compound"`);
  }

  const rawAff = Array.isArray(rawSpec.affordances)
    ? rawSpec.affordances
    : (baseArch?.affordances ?? []);
  const affordances = [];
  for (const a of rawAff) {
    if (typeof a === 'string' && VALID_AFFORDANCES.includes(a)) {
      if (!affordances.includes(a)) affordances.push(a);
    } else {
      changes.push(`dropped unknown affordance "${String(a)}"`);
    }
  }
  if (mass_kg >= 50 && !affordances.includes('heavy')) affordances.push('heavy');

  const rs = isPlainObject(rawSpec.spawn) ? rawSpec.spawn : {};
  const allowedSpawnKeys = new Set(['mode', 'near', 'distance_m', 'bearing_deg', 'height_m', 'point', 'landmark', 'aim', 'speed_mps', 'spread_deg', 'telegraph_s']);
  for (const k of Object.keys(rs)) {
    if (!allowedSpawnKeys.has(k)) changes.push(`dropped unknown field spawn.${k}`);
  }
  const spawnMode = VALID_SPAWN_MODES.includes(rs.mode) ? rs.mode : (baseArch?.spawn?.mode ?? 'materialize');
  if (rs.mode !== undefined && !VALID_SPAWN_MODES.includes(rs.mode)) changes.push(`replaced invalid spawn.mode "${rs.mode}" -> "${spawnMode}"`);

  const spawnNear = VALID_SPAWN_NEARS.includes(rs.near) ? rs.near : (baseArch?.spawn?.near ?? 'creature');
  const rawDist = rs.distance_m !== undefined ? Number(rs.distance_m) : (baseArch?.spawn?.distance_m ?? 3.0);
  const distance_m = clamp(Number.isFinite(rawDist) ? rawDist : 3.0, OBJECT_LIMITS.minDistanceM, OBJECT_LIMITS.maxDistanceM);
  if (rs.distance_m !== undefined && distance_m !== rawDist) changes.push(`clamped spawn.distance_m ${rawDist} -> ${distance_m}`);

  const rawBear = rs.bearing_deg !== undefined ? Number(rs.bearing_deg) : (baseArch?.spawn?.bearing_deg ?? 0);
  const bearing_deg = ((Number.isFinite(rawBear) ? rawBear : 0) % 360 + 540) % 360 - 180;

  const rawHeight = rs.height_m !== undefined ? Number(rs.height_m) : (baseArch?.spawn?.height_m ?? (spawnMode === 'drop' ? 20 : 0.25));
  const height_m = clamp(Number.isFinite(rawHeight) ? rawHeight : 0.25, OBJECT_LIMITS.minHeightM, OBJECT_LIMITS.maxHeightM);
  if (rs.height_m !== undefined && height_m !== rawHeight) changes.push(`clamped spawn.height_m ${rawHeight} -> ${height_m}`);

  const spawn = {
    mode: spawnMode,
    near: spawnNear,
    distance_m,
    bearing_deg,
    height_m,
  };
  if (Array.isArray(rs.point) && rs.point.length >= 2) {
    spawn.point = [clamp(Number(rs.point[0]) || 0, -125, 125), clamp(Number(rs.point[1]) || 0, -125, 125)];
  }
  if (typeof rs.landmark === 'string' && rs.landmark.trim()) {
    spawn.landmark = rs.landmark.trim().slice(0, 64);
  }
  if (spawnMode === 'throw') {
    spawn.aim = rs.aim === 'offset' ? 'offset' : 'creature';
    const rawSpd = Number(rs.speed_mps);
    spawn.speed_mps = clamp(Number.isFinite(rawSpd) && rawSpd > 0 ? rawSpd : 14, 5, 30);
    const rawSpread = Number(rs.spread_deg);
    spawn.spread_deg = clamp(Number.isFinite(rawSpread) ? rawSpread : 2, 0, 15);
  }
  if (rs.telegraph_s !== undefined && rs.telegraph_s !== null) {
    const rawTele = Number(rs.telegraph_s);
    spawn.telegraph_s = clamp(Number.isFinite(rawTele) ? rawTele : DEFAULT_TELEGRAPH_S, 0, 5);
  } else if (spawnMode === 'drop' || spawnMode === 'throw') {
    spawn.telegraph_s = DEFAULT_TELEGRAPH_S;
  }

  let lifetime_s;
  if (rawSpec.lifetime_s !== undefined && rawSpec.lifetime_s !== null) {
    const lt = Number(rawSpec.lifetime_s);
    if (Number.isFinite(lt) && lt > 0) {
      lifetime_s = clamp(lt, 1, 3600);
      if (lifetime_s !== lt) changes.push(`clamped lifetime_s ${lt} -> ${lifetime_s}`);
    }
  }

  const name = typeof rawSpec.name === 'string' && rawSpec.name.trim()
    ? rawSpec.name.trim().slice(0, 48)
    : (baseArch?.name || 'Generated Object');

  const spec = {
    name,
    ...(owner ? { owner } : {}),
    ...(archetype ? { archetype } : {}),
    parts,
    physics: {
      mass_kg: Number(mass_kg.toFixed(3)),
      density: Number(density.toFixed(1)),
      friction: Number(friction.toFixed(3)),
      restitution: Number(restitution.toFixed(3)),
      collider,
    },
    affordances,
    spawn,
    ...(lifetime_s !== undefined ? { lifetime_s } : {}),
  };

  return {
    valid: true,
    spec,
    changes,
    radialSegments,
    stats: {
      bbox: bounds.size.map((v) => Number(v.toFixed(3))),
      halfExtents: bounds.halfExtents.map((v) => Number(v.toFixed(4))),
      centerOffset: bounds.center.map((v) => Number(v.toFixed(4))),
      partCount: parts.length,
      estimatedTriangles: estTris,
      estimatedVolumeM3: Number(totalVol.toFixed(5)),
      massKg: spec.physics.mass_kg,
    },
  };
}
