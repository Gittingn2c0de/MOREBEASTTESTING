/**
 * Pure Forward Kinematics (FK) solver for MS-Human-700 (`skeleton_core.json`).
 * Zero Three.js or DOM dependencies — safe for Node tests, workers, and browser.
 *
 * Frame & units: OpenSim Y-up, +X forward, +Z right, metres.
 * Kinematics semantics (MuJoCo):
 *   1. Clamp / read 43 independent DOFs.
 *   2. Apply all 42 polynomial equalities BEFORE FK:
 *        joint1 = sum_i polycoef[i] * joint2^i
 *   3. Per body i:
 *        local = T(body.pos, body.quat)
 *        for each joint j in body.joints:
 *          hinge: local = local * T(j.pos) * R(j.axis, val) * T(-j.pos)
 *          slide: local = local * T(j.axis * val)
 *        world[i] = body.parent >= 0 ? world[body.parent] * local : local
 */

export const DOF_GROUPS = Object.freeze([
  { id: 'pelvis', label: 'Pelvis' },
  { id: 'spine', label: 'Spine & Neck' },
  { id: 'leg_r', label: 'Right Leg' },
  { id: 'leg_l', label: 'Left Leg' },
  { id: 'arm_r', label: 'Right Arm' },
  { id: 'arm_l', label: 'Left Arm' },
]);

// Joint ranges tighter than raw MJCF bounds where coupled polynomial equalities saturate.
const SAFE_RANGE_OVERRIDES = Object.freeze({
  knee_angle_r: [0.0, 2.0], // beta_rotation1 exits [-1.79241, 0.010506] past ~2.09 rad
  knee_angle_l: [0.0, 2.0],
});

function classifyDofGroup(jointName, bodyName) {
  if (bodyName === 'pelvis') return 'pelvis';
  if (
    bodyName === 'lumbar5' ||
    bodyName === 'thoracic12' ||
    bodyName === 'head_neck' ||
    jointName.startsWith('L5_') ||
    jointName.startsWith('T12_') ||
    jointName.startsWith('T1_')
  ) {
    return 'spine';
  }
  const isRight = jointName.endsWith('_r') || bodyName.endsWith('_r');
  const isLeg =
    jointName.startsWith('hip_') ||
    jointName.startsWith('knee_') ||
    jointName.startsWith('ankle_') ||
    jointName.startsWith('subtalar_') ||
    jointName.startsWith('mtp_');
  if (isLeg) return isRight ? 'leg_r' : 'leg_l';
  return isRight ? 'arm_r' : 'arm_l';
}

function mulMat4(a, aOff, b, bOff, out, outOff) {
  const a00 = a[aOff],     a01 = a[aOff + 4], a02 = a[aOff + 8],  a03 = a[aOff + 12];
  const a10 = a[aOff + 1], a11 = a[aOff + 5], a12 = a[aOff + 9],  a13 = a[aOff + 13];
  const a20 = a[aOff + 2], a21 = a[aOff + 6], a22 = a[aOff + 10], a23 = a[aOff + 14];
  const a30 = a[aOff + 3], a31 = a[aOff + 7], a32 = a[aOff + 11], a33 = a[aOff + 15];

  for (let c = 0; c < 4; c++) {
    const b0 = b[bOff + c * 4];
    const b1 = b[bOff + c * 4 + 1];
    const b2 = b[bOff + c * 4 + 2];
    const b3 = b[bOff + c * 4 + 3];
    const dst = outOff + c * 4;
    out[dst]     = a00 * b0 + a01 * b1 + a02 * b2 + a03 * b3;
    out[dst + 1] = a10 * b0 + a11 * b1 + a12 * b2 + a13 * b3;
    out[dst + 2] = a20 * b0 + a21 * b1 + a22 * b2 + a23 * b3;
    out[dst + 3] = a30 * b0 + a31 * b1 + a32 * b2 + a33 * b3;
  }
}

export function setMat4FromPosQuatWXYZ(out, offset, pos, quatWxyz) {
  const w = quatWxyz[0];
  const x = quatWxyz[1];
  const y = quatWxyz[2];
  const z = quatWxyz[3];
  const x2 = x + x;
  const y2 = y + y;
  const z2 = z + z;
  const xx = x * x2;
  const xy = x * y2;
  const xz = x * z2;
  const yy = y * y2;
  const yz = y * z2;
  const zz = z * z2;
  const wx = w * x2;
  const wy = w * y2;
  const wz = w * z2;

  out[offset]      = 1 - (yy + zz);
  out[offset + 1]  = xy + wz;
  out[offset + 2]  = xz - wy;
  out[offset + 3]  = 0;

  out[offset + 4]  = xy - wz;
  out[offset + 5]  = 1 - (xx + zz);
  out[offset + 6]  = yz + wx;
  out[offset + 7]  = 0;

  out[offset + 8]  = xz + wy;
  out[offset + 9]  = yz - wx;
  out[offset + 10] = 1 - (xx + yy);
  out[offset + 11] = 0;

  out[offset + 12] = pos[0];
  out[offset + 13] = pos[1];
  out[offset + 14] = pos[2];
  out[offset + 15] = 1;
}

function setMat4HingePivot(out, axis, angle, pivot) {
  let ax = axis[0];
  let ay = axis[1];
  let az = axis[2];
  const len = Math.hypot(ax, ay, az) || 1;
  ax /= len;
  ay /= len;
  az /= len;

  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const t = 1 - c;

  const r00 = t * ax * ax + c;
  const r01 = t * ax * ay - s * az;
  const r02 = t * ax * az + s * ay;
  const r10 = t * ax * ay + s * az;
  const r11 = t * ay * ay + c;
  const r12 = t * ay * az - s * ax;
  const r20 = t * ax * az - s * ay;
  const r21 = t * ay * az + s * ax;
  const r22 = t * az * az + c;

  const px = pivot[0];
  const py = pivot[1];
  const pz = pivot[2];

  out[0] = r00; out[1] = r10; out[2] = r20; out[3] = 0;
  out[4] = r01; out[5] = r11; out[6] = r21; out[7] = 0;
  out[8] = r02; out[9] = r12; out[10] = r22; out[11] = 0;
  out[12] = px - (r00 * px + r01 * py + r02 * pz);
  out[13] = py - (r10 * px + r11 * py + r12 * pz);
  out[14] = pz - (r20 * px + r21 * py + r22 * pz);
  out[15] = 1;
}

function setMat4Translation(out, tx, ty, tz) {
  out[0] = 1; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = 0; out[5] = 1; out[6] = 0; out[7] = 0;
  out[8] = 0; out[9] = 0; out[10] = 1; out[11] = 0;
  out[12] = tx; out[13] = ty; out[14] = tz; out[15] = 1;
}

export function extractQuatXYZWFromMat4(mat, offset = 0, out = [0, 0, 0, 1]) {
  const m11 = mat[offset],     m12 = mat[offset + 4], m13 = mat[offset + 8];
  const m21 = mat[offset + 1], m22 = mat[offset + 5], m23 = mat[offset + 9];
  const m31 = mat[offset + 2], m32 = mat[offset + 6], m33 = mat[offset + 10];
  const trace = m11 + m22 + m33;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    out[3] = 0.25 / s;
    out[0] = (m32 - m23) * s;
    out[1] = (m13 - m31) * s;
    out[2] = (m21 - m12) * s;
  } else if (m11 > m22 && m11 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m22 - m33);
    out[3] = (m32 - m23) / s;
    out[0] = 0.25 * s;
    out[1] = (m12 + m21) / s;
    out[2] = (m13 + m31) / s;
  } else if (m22 > m33) {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m11 - m33);
    out[3] = (m13 - m31) / s;
    out[0] = (m12 + m21) / s;
    out[1] = 0.25 * s;
    out[2] = (m23 + m32) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m33 - m11 - m22);
    out[3] = (m21 - m12) / s;
    out[0] = (m13 + m31) / s;
    out[1] = (m23 + m32) / s;
    out[2] = 0.25 * s;
  }
  return out;
}

export function createSkeletonSolver(skeletonData) {
  if (!skeletonData || !Array.isArray(skeletonData.bodies)) {
    throw new Error('Invalid skeleton_core.json: missing bodies array');
  }

  const bodies = skeletonData.bodies;
  const equalities = skeletonData.equalities || [];
  const bodyCount = bodies.length;
  const bodyByName = new Map();
  const bodyIndexByName = new Map();

  for (let i = 0; i < bodyCount; i++) {
    bodyByName.set(bodies[i].name, bodies[i]);
    bodyIndexByName.set(bodies[i].name, i);
  }

  const coupledByName = new Map();
  for (const eq of equalities) {
    coupledByName.set(eq.joint1, eq);
  }

  const allJoints = [];
  const jointByName = new Map();
  const jointIndexByName = new Map();
  const independentJoints = [];
  const independentIndexByName = new Map();

  // Precompute static rest local matrices (with zero joints) for fast solve resets
  const bodyBaseLocal = new Float64Array(bodyCount * 16);

  for (let bi = 0; bi < bodyCount; bi++) {
    const b = bodies[bi];
    setMat4FromPosQuatWXYZ(bodyBaseLocal, bi * 16, b.pos, b.quat);

    for (let ji = 0; ji < b.joints.length; ji++) {
      const j = b.joints[ji];
      const idx = allJoints.length;
      const isCoupled = coupledByName.has(j.name);
      const rawRange = [j.range[0], j.range[1]];
      const safeRange = SAFE_RANGE_OVERRIDES[j.name]
        ? [SAFE_RANGE_OVERRIDES[j.name][0], SAFE_RANGE_OVERRIDES[j.name][1]]
        : [j.range[0], j.range[1]];

      const entry = {
        index: idx,
        name: j.name,
        type: j.type,
        axis: j.axis,
        pos: j.pos,
        rawRange,
        safeRange,
        cls: j.cls ?? null,
        bodyIndex: bi,
        bodyName: b.name,
        isCoupled,
        equality: coupledByName.get(j.name) || null,
        group: isCoupled ? 'coupled' : classifyDofGroup(j.name, b.name),
      };

      allJoints.push(entry);
      jointByName.set(j.name, entry);
      jointIndexByName.set(j.name, idx);

      if (!isCoupled) {
        independentIndexByName.set(j.name, independentJoints.length);
        independentJoints.push(entry);
      }
    }
  }

  const jointCount = allJoints.length;
  const compiledEqualities = equalities.map((eq) => ({
    joint1: eq.joint1,
    joint2: eq.joint2,
    idx1: jointIndexByName.get(eq.joint1),
    idx2: jointIndexByName.get(eq.joint2),
    polycoef: eq.polycoef,
  }));

  // Per-body joint index ranges for flat zero-allocation iteration
  const bodyJointMeta = bodies.map((b) =>
    b.joints.map((j) => jointByName.get(j.name))
  );

  // Reusable workspace buffers
  const qAll = new Float64Array(jointCount);
  const localMatrices = new Float64Array(bodyCount * 16);
  const worldMatrices = new Float64Array(bodyCount * 16);
  const _jointMat = new Float64Array(16);
  const _tmpMat = new Float64Array(16);

  function clampVal(val, min, max) {
    return val < min ? min : val > max ? max : val;
  }

  /**
   * Solve pose for the skeleton.
   * @param {Record<string, number>} independentValues
   * @param {{ clamp?: 'safe' | 'raw' | 'none', violationTolerance?: number }} [options]
   */
  function solvePose(independentValues = {}, options = {}) {
    const clampMode = options.clamp ?? 'safe';
    const violationTolerance = options.violationTolerance ?? 1e-3;

    qAll.fill(0);

    // 1. Read and optionally clamp the 43 independent DOFs
    for (let i = 0; i < independentJoints.length; i++) {
      const j = independentJoints[i];
      let val = independentValues[j.name] ?? 0;
      if (!Number.isFinite(val)) val = 0;
      if (clampMode === 'safe') {
        val = clampVal(val, j.safeRange[0], j.safeRange[1]);
      } else if (clampMode === 'raw') {
        val = clampVal(val, j.rawRange[0], j.rawRange[1]);
      }
      qAll[j.index] = val;
    }

    // 2. Apply polynomial equalities BEFORE FK
    const violations = [];
    for (let i = 0; i < compiledEqualities.length; i++) {
      const eq = compiledEqualities[i];
      const x = qAll[eq.idx2];
      let v = 0;
      let xp = 1;
      const coef = eq.polycoef;
      for (let k = 0; k < coef.length; k++) {
        v += coef[k] * xp;
        xp *= x;
      }
      qAll[eq.idx1] = v;

      const jTarget = allJoints[eq.idx1];
      const [rMin, rMax] = jTarget.rawRange;
      if (v < rMin - violationTolerance || v > rMax + violationTolerance) {
        violations.push({
          joint1: eq.joint1,
          joint2: eq.joint2,
          value: v,
          min: rMin,
          max: rMax,
          excess: v < rMin ? rMin - v : v - rMax,
        });
      }
    }

    // 3. Local & world kinematics in topological body order (parents always precede children)
    localMatrices.set(bodyBaseLocal);
    for (let bi = 0; bi < bodyCount; bi++) {
      const matOff = bi * 16;
      const jList = bodyJointMeta[bi];
      for (let k = 0; k < jList.length; k++) {
        const j = jList[k];
        const val = qAll[j.index];
        if (val === 0) continue;
        if (j.type === 'hinge') {
          setMat4HingePivot(_jointMat, j.axis, val, j.pos);
          mulMat4(localMatrices, matOff, _jointMat, 0, _tmpMat, 0);
          localMatrices.set(_tmpMat, matOff);
        } else if (j.type === 'slide') {
          setMat4Translation(_jointMat, j.axis[0] * val, j.axis[1] * val, j.axis[2] * val);
          mulMat4(localMatrices, matOff, _jointMat, 0, _tmpMat, 0);
          localMatrices.set(_tmpMat, matOff);
        }
      }

      const parentIdx = bodies[bi].parent;
      if (parentIdx >= 0) {
        mulMat4(worldMatrices, parentIdx * 16, localMatrices, matOff, worldMatrices, matOff);
      } else {
        for (let m = 0; m < 16; m++) {
          worldMatrices[matOff + m] = localMatrices[matOff + m];
        }
      }
    }

    return {
      qAll,
      localMatrices,
      worldMatrices,
      violations,
    };
  }

  function getBodyIndex(name) {
    const idx = bodyIndexByName.get(name);
    if (idx === undefined) throw new Error(`Unknown body: ${name}`);
    return idx;
  }

  function getBodyPosition(name, out = [0, 0, 0]) {
    const off = getBodyIndex(name) * 16;
    out[0] = worldMatrices[off + 12];
    out[1] = worldMatrices[off + 13];
    out[2] = worldMatrices[off + 14];
    return out;
  }

  function getBodyQuaternionXYZW(name, out = [0, 0, 0, 1]) {
    const off = getBodyIndex(name) * 16;
    return extractQuatXYZWFromMat4(worldMatrices, off, out);
  }

  function transformBodyPoint(bodyNameOrIdx, localPos, out = [0, 0, 0]) {
    const bi = typeof bodyNameOrIdx === 'number' ? bodyNameOrIdx : getBodyIndex(bodyNameOrIdx);
    const off = bi * 16;
    const lx = localPos[0];
    const ly = localPos[1];
    const lz = localPos[2];
    out[0] = worldMatrices[off] * lx + worldMatrices[off + 4] * ly + worldMatrices[off + 8] * lz + worldMatrices[off + 12];
    out[1] = worldMatrices[off + 1] * lx + worldMatrices[off + 5] * ly + worldMatrices[off + 9] * lz + worldMatrices[off + 13];
    out[2] = worldMatrices[off + 2] * lx + worldMatrices[off + 6] * ly + worldMatrices[off + 10] * lz + worldMatrices[off + 14];
    return out;
  }

  function getCapsuleExtents() {
    let minY = Infinity;
    let maxY = -Infinity;
    const capMat = new Float64Array(16);
    const worldGm = new Float64Array(16);
    for (let bi = 0; bi < bodyCount; bi++) {
      const bOff = bi * 16;
      const by = worldMatrices[bOff + 13];
      if (by < minY) minY = by;
      if (by > maxY) maxY = by;
      const geoms = bodies[bi].geoms || [];
      for (let gi = 0; gi < geoms.length; gi++) {
        const g = geoms[gi];
        if (g.type !== 'capsule') continue;
        setMat4FromPosQuatWXYZ(capMat, 0, g.pos, g.quat);
        mulMat4(worldMatrices, bOff, capMat, 0, worldGm, 0);
        // MuJoCo capsule aligns along local +Z (column 2: indices 8,9,10)
        const dz = Math.abs(worldGm[9]) * g.size[1];
        const cy = worldGm[13];
        const r = g.size[0];
        if (cy - dz - r < minY) minY = cy - dz - r;
        if (cy + dz + r > maxY) maxY = cy + dz + r;
      }
    }
    return { minY, maxY };
  }

  function createZeroPose() {
    const pose = {};
    for (const j of independentJoints) {
      pose[j.name] = 0;
    }
    return pose;
  }

  // Solve initial zero pose so readers have populated buffers immediately
  solvePose({});

  return {
    bodies,
    bodyCount,
    jointCount,
    independentCount: independentJoints.length,
    equalityCount: compiledEqualities.length,
    allJoints,
    independentJoints,
    equalities: compiledEqualities,
    bodyByName,
    bodyIndexByName,
    jointByName,
    solvePose,
    createZeroPose,
    getBodyIndex,
    getBodyPosition,
    getBodyQuaternionXYZW,
    transformBodyPoint,
    getCapsuleExtents,
    localMatrices,
    worldMatrices,
    qAll,
  };
}
