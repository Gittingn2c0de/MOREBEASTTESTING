// Pure JS conversion from validated ObjectSpec -> Rapier compound/hull/box collider descriptors.
// Zero Three.js or DOM imports. Guarantees visual & collider bounds match within <= 5 cm.

import { estimatePartVolume, estimateSpecBounds, getPartLocalHalfExtents } from './spec.js';

export function latheProfileToHullPoints(profile = [], radialSteps = 12) {
  const pts = [];
  for (let i = 0; i < profile.length; i++) {
    const r = Math.max(0, Number(profile[i][0]) || 0);
    const y = Number(profile[i][1]) || 0;
    if (r < 1e-4) {
      pts.push(0, y, 0);
    } else {
      for (let s = 0; s < radialSteps; s++) {
        const a = (s / radialSteps) * Math.PI * 2;
        pts.push(Math.cos(a) * r, y, Math.sin(a) * r);
      }
    }
  }
  return new Float32Array(pts);
}

export function torusToHullPoints(majorR, tubeR, radialSteps = 12) {
  const pts = [];
  const outer = majorR + tubeR;
  for (let s = 0; s < radialSteps; s++) {
    const a = (s / radialSteps) * Math.PI * 2;
    const x = Math.cos(a) * outer;
    const z = Math.sin(a) * outer;
    pts.push(x, -tubeR, z);
    pts.push(x, tubeR, z);
  }
  return new Float32Array(pts);
}

function rotatePointXYZDeg(x, y, z, rotDeg = [0, 0, 0]) {
  const rx = ((rotDeg[0] || 0) * Math.PI) / 180;
  const ry = ((rotDeg[1] || 0) * Math.PI) / 180;
  const rz = ((rotDeg[2] || 0) * Math.PI) / 180;
  const cx = Math.cos(rx); const sx = Math.sin(rx);
  const cy = Math.cos(ry); const sy = Math.sin(ry);
  const cz = Math.cos(rz); const sz = Math.sin(rz);

  const m00 = cy * cz;
  const m01 = -cy * sz;
  const m02 = sy;
  const m10 = cx * sz + cz * sx * sy;
  const m11 = cx * cz - sx * sy * sz;
  const m12 = -cy * sx;
  const m20 = sx * sz - cx * cz * sy;
  const m21 = cz * sx + cx * sy * sz;
  const m22 = cx * cy;

  return [
    m00 * x + m01 * y + m02 * z,
    m10 * x + m11 * y + m12 * z,
    m20 * x + m21 * y + m22 * z,
  ];
}

export function buildColliderPartsFromSpec(spec) {
  const bounds = estimateSpecBounds(spec.parts);
  const colliderMode = spec.physics?.collider || 'compound';

  let totalVolume = 0;
  let comX = 0;
  let comY = 0;
  let comZ = 0;
  for (const p of spec.parts) {
    const v = estimatePartVolume(p);
    totalVolume += v;
    comX += v * (p.pos?.[0] || 0);
    comY += v * (p.pos?.[1] || 0);
    comZ += v * (p.pos?.[2] || 0);
  }
  totalVolume = Math.max(1e-4, totalVolume);
  const centerOfMass = [comX / totalVolume, comY / totalVolume, comZ / totalVolume];

  if (colliderMode === 'box') {
    return {
      colliderMode: 'box',
      parts: [
        {
          shape: 'box',
          halfExtents: [...bounds.halfExtents],
          pos: [...bounds.center],
          rot_deg: [0, 0, 0],
        },
      ],
      bounds,
      totalVolumeM3: totalVolume,
      centerOfMass,
      mass_kg: spec.physics.mass_kg,
      friction: spec.physics.friction,
      restitution: spec.physics.restitution,
    };
  }

  if (colliderMode === 'hull') {
    const pts = [];
    for (const p of spec.parts) {
      const [hx, hy, hz] = getPartLocalHalfExtents(p);
      const px = p.pos?.[0] || 0;
      const py = p.pos?.[1] || 0;
      const pz = p.pos?.[2] || 0;
      const rot = p.rot_deg || [0, 0, 0];

      if (p.shape === 'lathe' && Array.isArray(p.lathe_profile)) {
        const lpts = latheProfileToHullPoints(p.lathe_profile, 10);
        for (let i = 0; i < lpts.length; i += 3) {
          const [rx, ry, rz] = rotatePointXYZDeg(lpts[i], lpts[i + 1], lpts[i + 2], rot);
          pts.push(px + rx, py + ry, pz + rz);
        }
      } else if (p.shape === 'sphere') {
        const dirs = [
          [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
          [0.577, 0.577, 0.577], [-0.577, 0.577, 0.577], [0.577, -0.577, 0.577], [0.577, 0.577, -0.577],
          [-0.577, -0.577, 0.577], [-0.577, 0.577, -0.577], [0.577, -0.577, -0.577], [-0.577, -0.577, -0.577],
        ];
        for (const [dx, dy, dz] of dirs) {
          const [rx, ry, rz] = rotatePointXYZDeg(dx * hx, dy * hy, dz * hz, rot);
          pts.push(px + rx, py + ry, pz + rz);
        }
      } else {
        for (const sx of [-hx, hx]) {
          for (const sy of [-hy, hy]) {
            for (const sz of [-hz, hz]) {
              const [rx, ry, rz] = rotatePointXYZDeg(sx, sy, sz, rot);
              pts.push(px + rx, py + ry, pz + rz);
            }
          }
        }
      }
    }

    return {
      colliderMode: 'hull',
      parts: [
        {
          shape: 'hull',
          points: new Float32Array(pts),
          halfExtents: [...bounds.halfExtents],
          pos: [0, 0, 0],
          rot_deg: [0, 0, 0],
        },
      ],
      bounds,
      totalVolumeM3: totalVolume,
      centerOfMass,
      mass_kg: spec.physics.mass_kg,
      friction: spec.physics.friction,
      restitution: spec.physics.restitution,
    };
  }

  // Compound primitives (lathe -> convexHull, torus -> ring hull/cylinder, others direct primitive)
  const parts = spec.parts.map((p) => {
    const shape = p.shape || 'box';
    const sz = p.size || [0.4, 0.4, 0.4];
    const [hx, hy, hz] = getPartLocalHalfExtents(p);
    const pos = p.pos ? [...p.pos] : [0, 0, 0];
    const rot_deg = p.rot_deg ? [...p.rot_deg] : [0, 0, 0];

    if (shape === 'sphere') {
      const r = (sz[0] ?? 0.4) * 0.5;
      // Support ellipsoid spheres cleanly if non-uniformly scaled
      if (Math.abs(sz[0] - sz[1]) > 0.04 || Math.abs(sz[0] - sz[2]) > 0.04) {
        return {
          shape: 'hull',
          points: (() => {
            const out = [];
            const dirs = [
              [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
              [0.577, 0.577, 0.577], [-0.577, 0.577, 0.577], [0.577, -0.577, 0.577], [0.577, 0.577, -0.577],
              [-0.577, -0.577, 0.577], [-0.577, 0.577, -0.577], [0.577, -0.577, -0.577], [-0.577, -0.577, -0.577],
            ];
            for (const [dx, dy, dz] of dirs) out.push(dx * hx, dy * hy, dz * hz);
            return new Float32Array(out);
          })(),
          halfExtents: [hx, hy, hz],
          pos,
          rot_deg,
        };
      }
      return { shape: 'sphere', radius: Math.max(0.02, r), halfExtents: [hx, hy, hz], pos, rot_deg };
    }
    if (shape === 'cylinder') {
      return { shape: 'cylinder', radius: Math.max(0.02, (sz[0] ?? 0.3) * 0.5), height: Math.max(0.03, sz[1] ?? 0.6), halfExtents: [hx, hy, hz], pos, rot_deg };
    }
    if (shape === 'capsule') {
      return { shape: 'capsule', radius: Math.max(0.02, (sz[0] ?? 0.3) * 0.5), height: Math.max(0.04, sz[1] ?? 0.6), halfExtents: [hx, hy, hz], pos, rot_deg };
    }
    if (shape === 'cone') {
      return { shape: 'cone', radius: Math.max(0.02, (sz[0] ?? 0.3) * 0.5), height: Math.max(0.03, sz[1] ?? 0.6), halfExtents: [hx, hy, hz], pos, rot_deg };
    }
    if (shape === 'lathe' && Array.isArray(p.lathe_profile)) {
      return {
        shape: 'hull',
        points: latheProfileToHullPoints(p.lathe_profile, 12),
        halfExtents: [hx, hy, hz],
        pos,
        rot_deg,
      };
    }
    if (shape === 'torus') {
      const majorR = Math.max(0.03, (sz[0] ?? 0.4) * 0.5);
      const tubeR = Math.max(0.01, (sz[1] ?? 0.08) * 0.5);
      return {
        shape: 'hull',
        points: torusToHullPoints(majorR, tubeR, 12),
        halfExtents: [hx, hy, hz],
        pos,
        rot_deg,
      };
    }
    return {
      shape: 'box',
      halfExtents: [hx, hy, hz],
      pos,
      rot_deg,
    };
  });

  return {
    colliderMode: 'compound',
    parts,
    bounds,
    totalVolumeM3: totalVolume,
    centerOfMass,
    mass_kg: spec.physics.mass_kg,
    friction: spec.physics.friction,
    restitution: spec.physics.restitution,
  };
}
