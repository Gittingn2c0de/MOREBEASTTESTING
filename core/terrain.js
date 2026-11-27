// Engine-agnostic procedural island heightfield generator.
// Exposes Float32Array heightfield, coastline mask, and bilinear samplers.
// No Three.js imports.

import { createNoise, createRng } from './noise.js';
import { createHeightAccess } from './terrain/heightAccess.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function distanceToSegment(px, pz, ax, az, bx, bz) {
  const abx = bx - ax;
  const abz = bz - az;
  const apx = px - ax;
  const apz = pz - az;
  const lenSq = abx * abx + abz * abz;
  const t = lenSq > 1e-6 ? clamp((apx * abx + apz * abz) / lenSq, 0, 1) : 0;
  const cx = ax + abx * t;
  const cz = az + abz * t;
  return {
    dist: Math.hypot(px - cx, pz - cz),
    t,
  };
}

export function generateTerrain(options = {}) {
  const seed = options.seed ?? '41827';
  const segments = Math.max(256, options.segments ?? 288);
  const gridSize = segments + 1;
  const worldSize = options.worldSize ?? 260;
  const waterLevel = 0;

  const noise = createNoise(seed);
  const rng = createRng(seed);

  // Seeded angular layout so every seed yields a distinct irregular island silhouette.
  const baseAngle = rng() * Math.PI * 2;
  const phase2 = rng() * Math.PI * 2;
  const phase3 = rng() * Math.PI * 2;
  const phase5 = rng() * Math.PI * 2;
  const phase7 = rng() * Math.PI * 2;

  // Steep rocky ridge on one flank of the island
  const ridgeAngle = baseAngle + (rng() * 0.5 - 0.25);
  const ridgeArcSpan = 0.68 + rng() * 0.24;
  const ridgeRadius = 46 + rng() * 14;
  const ridgeAx = Math.cos(ridgeAngle - ridgeArcSpan) * ridgeRadius;
  const ridgeAz = Math.sin(ridgeAngle - ridgeArcSpan) * ridgeRadius;
  const ridgeBx = Math.cos(ridgeAngle + ridgeArcSpan) * ridgeRadius;
  const ridgeBz = Math.sin(ridgeAngle + ridgeArcSpan) * ridgeRadius;
  const ridgeMidX = Math.cos(ridgeAngle) * (ridgeRadius + 7);
  const ridgeMidZ = Math.sin(ridgeAngle) * (ridgeRadius + 7);

  // Gently walkable central meadow offset slightly from origin
  const meadowAngle = ridgeAngle + Math.PI + (rng() - 0.5) * 0.7;
  const meadowCenter = {
    x: Math.cos(meadowAngle) * (6 + rng() * 10),
    z: Math.sin(meadowAngle) * (6 + rng() * 10),
    radius: 26 + rng() * 6,
  };

  // 3 distinct rolling hills placed away from the main ridge and meadow center
  const hillOffsets = [
    ridgeAngle + Math.PI * 0.62 + (rng() - 0.5) * 0.22,
    ridgeAngle - Math.PI * 0.68 + (rng() - 0.5) * 0.22,
    ridgeAngle + Math.PI * 1.08 + (rng() - 0.5) * 0.22,
  ];
  const hills = hillOffsets.map((angle, idx) => {
    const dist = (idx === 2 ? 44 : 36) + rng() * 16;
    return {
      x: Math.cos(angle) * dist,
      z: Math.sin(angle) * dist,
      radius: 20 + rng() * 9,
      height: (idx === 0 ? 11.2 : idx === 1 ? 9.4 : 7.8) + rng() * 2.8,
    };
  });

  // At least one unmistakable depression (sunken basin / hollow)
  const depressionAngle = ridgeAngle + Math.PI * 0.85 + (rng() - 0.5) * 0.25;
  const depressionDist = 28 + rng() * 12;
  const depression = {
    x: Math.cos(depressionAngle) * depressionDist,
    z: Math.sin(depressionAngle) * depressionDist,
    radius: 17 + rng() * 5,
    depth: 5.4 + rng() * 1.4,
  };

  const count = gridSize * gridSize;
  const heights = new Float32Array(count);
  const coastlineMask = new Float32Array(count);

  const halfWorld = worldSize * 0.5;
  const step = worldSize / segments;

  function computeCoastRadius(theta) {
    // Periodic circular noise sampling eliminates any +/-PI angular seam.
    const cx = Math.cos(theta);
    const cz = Math.sin(theta);

    const lowFreq = noise.fbm(cx * 1.35 + 11.2, cz * 1.35 - 7.4, {
      octaves: 3,
      lacunarity: 2.1,
      gain: 0.55,
    });
    const detailFreq = noise.fbm(cx * 3.1 - 19.5, cz * 3.1 + 23.1, {
      octaves: 3,
      lacunarity: 2.0,
      gain: 0.5,
    });

    // Multi-harmonic angular modulation creates bays, coves, and headlands (no circles/ovals).
    const harmonic =
      Math.cos(2 * theta + phase2) * 8.5 +
      Math.cos(3 * theta + phase3) * 11.0 +
      Math.cos(5 * theta + phase5) * 5.5 +
      Math.cos(7 * theta + phase7) * 3.0;

    // Slight headland protrusion on the ridge side
    const ridgeBias = Math.pow(Math.max(0, Math.cos(theta - ridgeAngle)), 2) * 9.0;

    return clamp(89 + lowFreq * 22 + detailFreq * 9 + harmonic + ridgeBias, 54, 114);
  }

  let rawMaxHeight = -Infinity;
  let rawMinHeight = Infinity;

  for (let iz = 0; iz < gridSize; iz++) {
    const z = -halfWorld + iz * step;
    for (let ix = 0; ix < gridSize; ix++) {
      const x = -halfWorld + ix * step;
      const idx = iz * gridSize + ix;

      // Dual-scale domain warp for organic irregular coastline and relief flow
      const warped = noise.domainWarp(x, z, {
        warpStrength: 21,
        warpScale: 0.014,
        octaves: 3,
        doubleWarp: true,
      });

      const coastPerturbX =
        warped.x + noise.fbm(x * 0.032 + 41.2, z * 0.032 - 17.6, { octaves: 3 }) * 8.5;
      const coastPerturbZ =
        warped.y + noise.fbm(x * 0.032 - 23.1, z * 0.032 + 53.4, { octaves: 3 }) * 8.5;

      const r = Math.hypot(coastPerturbX, coastPerturbZ);
      const theta = Math.atan2(coastPerturbZ, coastPerturbX);
      const targetRadius = computeCoastRadius(theta);
      const radialNorm = r / targetRadius;

      // Coastline mask: 1 well inland, 0.5 at shore, 0 in deep submerged seabed
      const mask = 1.0 - smoothstep(0.68, 1.24, radialNorm);
      coastlineMask[idx] = mask;

      // Gradual beach & submerged shelf profile
      // At radialNorm = 1.0, baseHeight crosses 0 (waterLevel) smoothly.
      const inlandFactor = 1.0 - smoothstep(0.45, 1.0, radialNorm);
      const beachSlope = (1.0 - radialNorm) * 9.5;
      const offshoreDrop = smoothstep(1.0, 1.48, radialNorm) * -6.5;

      let h =
        radialNorm <= 1.0
          ? Math.min(4.8, beachSlope) * (0.65 + 0.35 * inlandFactor)
          : Math.max(-2.2, beachSlope * 0.65) + offshoreDrop;

      // Subtle seabed ripples below water
      if (radialNorm > 0.96) {
        const seabedNoise = noise.fbm(warped.x * 0.03, warped.y * 0.03, { octaves: 3 });
        h += seabedNoise * 0.45 * smoothstep(0.96, 1.15, radialNorm);
      }

      // Interior land shaping (attenuated cleanly toward the shore so beaches stay gradual)
      const interiorWeight = smoothstep(0.97, 0.58, radialNorm);
      const broadLandWeight = smoothstep(1.02, 0.72, radialNorm);

      // Gentle walkable central plateau with natural undulation
      const meadowDist = Math.hypot(x - meadowCenter.x, z - meadowCenter.z);
      const meadowInfluence = 1.0 - smoothstep(0, meadowCenter.radius * 1.45, meadowDist);
      const broadUndulation = noise.fbm(warped.x * 0.017, warped.y * 0.017, { octaves: 4 });
      const microUndulation = noise.fbm(x * 0.055 + 9.1, z * 0.055 - 4.7, { octaves: 3 });

      h += broadLandWeight * (2.6 + broadUndulation * 2.4 + microUndulation * 0.55);

      // Blend central clearing toward a gently walkable elevation (~4.0 - 5.5 units)
      const meadowTarget = 4.2 + broadUndulation * 1.1 + microUndulation * 0.25;
      h = lerp(h, meadowTarget, meadowInfluence * 0.68 * interiorWeight);

      // Add 3 rolling hills
      for (let hi = 0; hi < hills.length; hi++) {
        const hill = hills[hi];
        const dx = warped.x - hill.x;
        const dz = warped.y - hill.z;
        const d = Math.hypot(dx, dz) / hill.radius;
        if (d < 1.35) {
          const bell = Math.pow(1.0 - smoothstep(0, 1.35, d), 1.65);
          const hillTexture =
            0.78 + 0.32 * noise.fbm(warped.x * 0.032 + hi * 17, warped.y * 0.032 - hi * 11, { octaves: 4 });
          h += bell * hill.height * hillTexture * interiorWeight;
        }
      }

      // Carve the interior depression (sunken hollow/basin)
      {
        const dx = (warped.x * 0.35 + x * 0.65) - depression.x;
        const dz = (warped.y * 0.35 + z * 0.65) - depression.z;
        const d = Math.hypot(dx, dz) / depression.radius;
        if (d < 1.25) {
          const bowl = 1.0 - smoothstep(0, 1.25, d);
          const carved = Math.pow(bowl, 1.35) * (depression.depth + 1.1);
          h -= carved * interiorWeight;
          // Keep depression floor gently hollowed (~0.35m+) without punching jagged holes below deep sea
          if (interiorWeight > 0.45 && h < 0.35) {
            h = 0.35 + (h - 0.35) * 0.18;
          }
        }
      }

      // Steep, rocky ridge on one side using curved two-segment spine + ridged noise
      {
        const seg1 = distanceToSegment(warped.x, warped.y, ridgeAx, ridgeAz, ridgeMidX, ridgeMidZ);
        const seg2 = distanceToSegment(warped.x, warped.y, ridgeMidX, ridgeMidZ, ridgeBx, ridgeBz);
        const minDist = Math.min(seg1.dist, seg2.dist);
        const spineT = seg1.dist < seg2.dist ? seg1.t * 0.5 : 0.5 + seg2.t * 0.5;
        const ridgeWidth = 26;

        if (minDist < ridgeWidth * 1.45) {
          const crossProfile = 1.0 - smoothstep(0, ridgeWidth * 1.45, minDist);
          const alongTapering = Math.sin(clamp(spineT, 0, 1) * Math.PI);
          const ridgeMask = Math.pow(crossProfile, 1.35) * (0.45 + 0.75 * alongTapering);

          const crags = noise.ridged(warped.x * 0.02 + 5.2, warped.y * 0.02 - 8.9, {
            octaves: 4,
            lacunarity: 1.95,
            gain: 0.46,
            sharpness: 1.45,
          });
          const strata = noise.fbm(x * 0.055, z * 0.055, { octaves: 3 }) * 0.75;

          const ridgeGain = ridgeMask * (11.5 + crags * 16.5) + crossProfile * strata * 1.0;
          h += ridgeGain * smoothstep(1.01, 0.62, radialNorm);
        }
      }

      // Subtle rocky micro-relief on steep/high regions
      if (h > 9.0) {
        const highDetail = noise.ridged(x * 0.04, z * 0.04, { octaves: 2, sharpness: 1.3 });
        h += (highDetail - 0.35) * smoothstep(9.0, 19, h) * 0.9;
      }

      // Guarantee far outer perimeter is cleanly submerged below water level
      const edgeNorm = Math.max(Math.abs(x), Math.abs(z)) / halfWorld;
      if (edgeNorm > 0.84) {
        const edgeFade = smoothstep(0.84, 0.98, edgeNorm);
        h = Math.min(h, lerp(h, -6.5, edgeFade));
      }

      heights[idx] = h;
      if (h > rawMaxHeight) rawMaxHeight = h;
      if (h < rawMinHeight) rawMinHeight = h;
    }
  }

  // Soft-scale peak heights above water so max height reliably lands near ~25 world units
  const targetMaxHeight = 25.0;
  if (rawMaxHeight > 1e-3) {
    const scale = targetMaxHeight / rawMaxHeight;
    if (scale < 0.9 || scale > 1.12) {
      for (let i = 0; i < count; i++) {
        if (heights[i] > 0) {
          heights[i] *= scale;
        }
      }
      rawMaxHeight = targetMaxHeight;
    }
  }

  const heightAccess = createHeightAccess({
    seed: String(seed),
    segments,
    gridSize,
    worldSize,
    waterLevel,
    heights,
  });

  return {
    seed: String(seed),
    segments,
    gridSize,
    worldSize,
    waterLevel,
    heights,
    coastlineMask,
    maxHeight: rawMaxHeight,
    minHeight: rawMinHeight,
    features: {
      meadowCenter,
      hills,
      depression,
      ridgeAngle,
    },
    heightAccess,
    getHeight: heightAccess.getHeight,
    sampleHeight: heightAccess.sampleHeight,
    getNormal: heightAccess.getNormal,
    sampleNormal: heightAccess.sampleNormal,
    slopeAt: heightAccess.slopeAt,
    slopeDegreesAt: heightAccess.slopeDegreesAt,
  };
}
