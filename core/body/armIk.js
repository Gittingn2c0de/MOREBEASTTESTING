/**
 * Damped Least-Squares (DLS) numeric Jacobian IK for MS-Human-700 arm chains (arm_r / arm_l).
 * Reuses the finite-difference Jacobian strategy from B2 stance foot pinning.
 * Pure engine module — zero Three.js or DOM imports.
 */

export const PALM_LOCAL_OFFSET = Object.freeze([0, -0.04, 0]);

const ARM_REACH_MARGIN_MIN_M = 0.12;
const ARM_MAX_REACH_SCALE = 0.995;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function getArmChainJointNames(side = 'r', includeWrist = true) {
  const s = side === 'l' ? 'l' : 'r';
  const base = [
    `elv_angle_${s}`,
    `shoulder_elv_${s}`,
    `shoulder_rot_${s}`,
    `elbow_flexion_${s}`,
  ];
  if (includeWrist) {
    base.push(`pro_sup_${s}`, `deviation_${s}`, `flexion_${s}`);
  }
  return base;
}

/**
 * Compute world-space palm site position given creature world root & FK solver pose.
 */
export function getPalmWorldPoint(solver, side = 'r', creaturePos = { x: 0, baseY: 0, z: 0, heading: 0 }) {
  const s = side === 'l' ? 'l' : 'r';
  const bodyName = `hand_${s}`;
  const localPt = solver.transformBodyPoint(bodyName, PALM_LOCAL_OFFSET);
  const h = creaturePos.heading ?? 0;
  const c = Math.cos(h);
  const sn = Math.sin(h);
  return {
    x: (creaturePos.x ?? 0) + localPt[0] * c + localPt[2] * sn,
    y: (creaturePos.baseY ?? 0) + localPt[1],
    z: (creaturePos.z ?? 0) - localPt[0] * sn + localPt[2] * c,
    local: { x: localPt[0], y: localPt[1], z: localPt[2] },
  };
}

/**
 * Convert world target into FK solver pelvis-root local frame.
 */
export function worldTargetToLocal(targetWorld, creaturePos = { x: 0, baseY: 0, z: 0, heading: 0 }) {
  const dx = (targetWorld.x ?? 0) - (creaturePos.x ?? 0);
  const dy = (targetWorld.y ?? 0) - (creaturePos.baseY ?? 0);
  const dz = (targetWorld.z ?? 0) - (creaturePos.z ?? 0);
  const h = creaturePos.heading ?? 0;
  const c = Math.cos(h);
  const s = Math.sin(h);
  return {
    x: dx * c - dz * s,
    y: dy,
    z: dx * s + dz * c,
  };
}

/**
 * Measure exact anatomical arm segment length from shoulder (humerus) to palm site
 * for the active pelvis/spine posture.
 */
export function measureArmReachMetrics(solver, side = 'r', basePose = null) {
  const s = side === 'l' ? 'l' : 'r';
  const testPose = basePose ? { ...basePose } : solver.createZeroPose();
  // Fully extended straight-arm configuration within safe bounds
  testPose[`elbow_flexion_${s}`] = 0;
  testPose[`deviation_${s}`] = 0;
  testPose[`flexion_${s}`] = 0;
  testPose[`shoulder_elv_${s}`] = 1.5;
  testPose[`elv_angle_${s}`] = 1.2;
  testPose[`shoulder_rot_${s}`] = 0;
  solver.solvePose(testPose, { clamp: 'safe' });

  const shPos = solver.getBodyPosition(`humerus_${s}`);
  const elbowPos = solver.getBodyPosition(`ulna_${s}`);
  const wristPos = solver.getBodyPosition(`proximal_row_${s}`);
  const palmPos = solver.transformBodyPoint(`hand_${s}`, PALM_LOCAL_OFFSET);

  const upperLen = Math.hypot(elbowPos[0] - shPos[0], elbowPos[1] - shPos[1], elbowPos[2] - shPos[2]);
  const foreLen = Math.hypot(wristPos[0] - elbowPos[0], wristPos[1] - elbowPos[1], wristPos[2] - elbowPos[2]);
  const handLen = Math.hypot(palmPos[0] - wristPos[0], palmPos[1] - wristPos[1], palmPos[2] - wristPos[2]);
  const straightLen = Math.hypot(palmPos[0] - shPos[0], palmPos[1] - shPos[1], palmPos[2] - shPos[2]);

  return {
    shoulderLocal: [shPos[0], shPos[1], shPos[2]],
    upperLen,
    foreLen,
    handLen,
    maxReachM: straightLen * ARM_MAX_REACH_SCALE,
    minReachM: ARM_REACH_MARGIN_MIN_M,
  };
}

/**
 * Solve 3x3 symmetric linear system (A x = b) using partial-pivot Gaussian elimination.
 */
function solve3x3(A, b) {
  const m = [
    [A[0], A[1], A[2], b[0]],
    [A[3], A[4], A[5], b[1]],
    [A[6], A[7], A[8], b[2]],
  ];

  for (let col = 0; col < 3; col++) {
    let pivotRow = col;
    let maxVal = Math.abs(m[col][col]);
    for (let r = col + 1; r < 3; r++) {
      const v = Math.abs(m[r][col]);
      if (v > maxVal) {
        maxVal = v;
        pivotRow = r;
      }
    }
    if (pivotRow !== col) {
      const tmp = m[col];
      m[col] = m[pivotRow];
      m[pivotRow] = tmp;
    }
    const diag = m[col][col];
    if (Math.abs(diag) < 1e-12) return [0, 0, 0];
    for (let r = col + 1; r < 3; r++) {
      const f = m[r][col] / diag;
      for (let c = col; c < 4; c++) {
        m[r][c] -= f * m[col][c];
      }
    }
  }

  const x = [0, 0, 0];
  for (let r = 2; r >= 0; r--) {
    let sum = m[r][3];
    for (let c = r + 1; c < 3; c++) {
      sum -= m[r][c] * x[c];
    }
    x[r] = Math.abs(m[r][r]) > 1e-12 ? sum / m[r][r] : 0;
  }
  return x;
}

/**
 * Damped Least-Squares IK on the arm chain (`arm_r` or `arm_l`) targeting the palm site.
 *
 * @param {object} params
 * @param {object} params.solver - createSkeletonSolver instance
 * @param {'r'|'l'} [params.side='r']
 * @param {{x:number,y:number,z:number}} [params.targetLocal] - target in pelvis-root local frame
 * @param {{x:number,y:number,z:number}} [params.targetWorld] - world target (requires creaturePos)
 * @param {{x:number,baseY:number,z:number,heading:number}} [params.creaturePos]
 * @param {Record<string, number>} [params.basePose] - fixed pelvis/legs/spine/other-arm state
 * @param {Record<string, number>} [params.seedArmJoints] - warm-start arm DOF values
 * @param {number} [params.maxIters=28]
 * @param {number} [params.toleranceM=0.005]
 * @param {number} [params.damping=0.035]
 */
export function solveArmIk({
  solver,
  side = 'r',
  targetLocal = null,
  targetWorld = null,
  creaturePos = null,
  basePose = null,
  seedArmJoints = null,
  maxIters = 28,
  toleranceM = 0.005,
  damping = 0.035,
}) {
  if (!solver) {
    throw new Error('solveArmIk requires a skeleton solver');
  }
  const s = side === 'l' ? 'l' : 'r';
  const handBody = `hand_${s}`;
  const jointNames = getArmChainJointNames(s, true);

  const workPose = basePose ? { ...basePose } : solver.createZeroPose();

  // Initialize neutral forward-ready arm seed if none given so elbow doesn't lock at zero singularity
  const defaultSeed = {
    [`elv_angle_${s}`]: 1.15,
    [`shoulder_elv_${s}`]: 0.95,
    [`shoulder_rot_${s}`]: 0.15,
    [`elbow_flexion_${s}`]: 0.65,
    [`pro_sup_${s}`]: 0.0,
    [`deviation_${s}`]: 0.05,
    [`flexion_${s}`]: 0.0,
  };
  for (const jn of jointNames) {
    const jMeta = solver.jointByName.get(jn);
    const seedVal = seedArmJoints && Number.isFinite(seedArmJoints[jn])
      ? seedArmJoints[jn]
      : defaultSeed[jn];
    workPose[jn] = jMeta ? clamp(seedVal, jMeta.safeRange[0], jMeta.safeRange[1]) : seedVal;
  }

  const tgtLocal = targetLocal
    ? { x: targetLocal.x, y: targetLocal.y, z: targetLocal.z }
    : worldTargetToLocal(targetWorld || { x: 0.4, y: 1.0, z: 0 }, creaturePos || {});

  // Measure actual arm reachability from current shoulder frame
  const metrics = measureArmReachMetrics(solver, s, basePose);
  const sh = metrics.shoulderLocal;
  const distFromShoulder = Math.hypot(tgtLocal.x - sh[0], tgtLocal.y - sh[1], tgtLocal.z - sh[2]);

  // Anatomical posterior/contralateral reach sector check:
  // shoulder_elv in [0, 3.1] + elv_angle in [-1.6, 2.2] limits far-behind-back & deep-across-chest targets
  const sideSign = s === 'r' ? 1 : -1;
  const sideCross = (tgtLocal.z - sh[2]) * sideSign;
  const behindTorso = tgtLocal.x - sh[0];
  const anatomicallyReachable =
    distFromShoulder <= metrics.maxReachM &&
    distFromShoulder >= metrics.minReachM &&
    !(behindTorso < -0.28 && sideCross < -0.05) &&
    sideCross > -0.34;

  // Test two deterministic seeds if primary fails to converge cleanly (helps near shoulder elevation wrap)
  const seedsToTry = [defaultSeed];
  if (tgtLocal.y > sh[1] + 0.15) {
    seedsToTry.push({
      [`elv_angle_${s}`]: 1.4,
      [`shoulder_elv_${s}`]: 1.9,
      [`shoulder_rot_${s}`]: 0.35,
      [`elbow_flexion_${s}`]: 0.45,
      [`pro_sup_${s}`]: 0.0,
      [`deviation_${s}`]: 0.05,
      [`flexion_${s}`]: 0.0,
    });
  } else {
    seedsToTry.push({
      [`elv_angle_${s}`]: -0.25,
      [`shoulder_elv_${s}`]: 1.05,
      [`shoulder_rot_${s}`]: -0.2,
      [`elbow_flexion_${s}`]: 0.85,
      [`pro_sup_${s}`]: 0.0,
      [`deviation_${s}`]: 0.05,
      [`flexion_${s}`]: 0.0,
    });
  }
  if (seedArmJoints) {
    seedsToTry.unshift(seedArmJoints);
  }

  let bestResult = null;
  const eps = 2e-3;
  const dofCount = jointNames.length;
  const J = new Float64Array(3 * dofCount);
  const A = new Float64Array(9);

  for (const seedCfg of seedsToTry) {
    for (const jn of jointNames) {
      const jMeta = solver.jointByName.get(jn);
      const val = Number.isFinite(seedCfg[jn]) ? seedCfg[jn] : defaultSeed[jn];
      workPose[jn] = jMeta ? clamp(val, jMeta.safeRange[0], jMeta.safeRange[1]) : val;
    }

    let iters = 0;
    let errM = Infinity;
    let palmPt = [0, 0, 0];

    for (let it = 0; it < maxIters; it++) {
      iters = it + 1;
      solver.solvePose(workPose, { clamp: 'safe' });
      palmPt = solver.transformBodyPoint(handBody, PALM_LOCAL_OFFSET);

      const ex = tgtLocal.x - palmPt[0];
      const ey = tgtLocal.y - palmPt[1];
      const ez = tgtLocal.z - palmPt[2];
      errM = Math.hypot(ex, ey, ez);
      if (errM <= toleranceM) break;

      // Finite-difference 3 x N Jacobian
      for (let c = 0; c < dofCount; c++) {
        const jn = jointNames[c];
        const jMeta = solver.jointByName.get(jn);
        const [rMin, rMax] = jMeta.safeRange;
        const orig = workPose[jn];
        const step = orig + eps <= rMax ? eps : -eps;
        workPose[jn] = orig + step;
        solver.solvePose(workPose, { clamp: 'safe' });
        const p2 = solver.transformBodyPoint(handBody, PALM_LOCAL_OFFSET);
        workPose[jn] = orig;

        const invStep = 1 / step;
        J[c] = (p2[0] - palmPt[0]) * invStep;
        J[dofCount + c] = (p2[1] - palmPt[1]) * invStep;
        J[2 * dofCount + c] = (p2[2] - palmPt[2]) * invStep;
      }

      // Compute A = J * J^T + lambda^2 * I (adaptive damping near small errors)
      const lam = damping + Math.min(0.06, errM * 0.08);
      const lam2 = lam * lam;
      A.fill(0);
      for (let r = 0; r < 3; r++) {
        for (let k = 0; k < 3; k++) {
          let sum = r === k ? lam2 : 0;
          for (let c = 0; c < dofCount; c++) {
            sum += J[r * dofCount + c] * J[k * dofCount + c];
          }
          A[r * 3 + k] = sum;
        }
      }

      const w = solve3x3(A, [ex, ey, ez]);

      // Apply step dq = J^T * w, clamping per-iteration delta cleanly
      for (let c = 0; c < dofCount; c++) {
        const jn = jointNames[c];
        const jMeta = solver.jointByName.get(jn);
        const dqRaw = J[c] * w[0] + J[dofCount + c] * w[1] + J[2 * dofCount + c] * w[2];
        // Slight weight reduction on wrist joints so shoulder/elbow do primary reaching
        const weight = c >= 4 ? 0.55 : 1.0;
        const dq = clamp(dqRaw * weight, -0.35, 0.35);
        workPose[jn] = clamp(workPose[jn] + dq, jMeta.safeRange[0], jMeta.safeRange[1]);
      }
    }

    const fkRes = solver.solvePose(workPose, { clamp: 'safe' });
    palmPt = solver.transformBodyPoint(handBody, PALM_LOCAL_OFFSET);
    errM = Math.hypot(tgtLocal.x - palmPt[0], tgtLocal.y - palmPt[1], tgtLocal.z - palmPt[2]);

    const jointValues = {};
    for (const jn of jointNames) {
      jointValues[jn] = workPose[jn];
    }

    const candidate = {
      ok: errM <= 0.02,
      reachable: anatomicallyReachable,
      reason: !anatomicallyReachable
        ? (distFromShoulder > metrics.maxReachM ? 'out_of_reach' : 'outside_arm_sector')
        : (errM <= 0.02 ? null : 'ik_tolerance_exceeded'),
      errorM: errM,
      iterations: iters,
      jointValues,
      palmLocal: { x: palmPt[0], y: palmPt[1], z: palmPt[2] },
      shoulderToTargetDistM: distFromShoulder,
      maxReachM: metrics.maxReachM,
      violations: fkRes.violations.length,
    };

    if (!bestResult || candidate.errorM < bestResult.errorM) {
      bestResult = candidate;
    }
    if (bestResult.errorM <= toleranceM) break;
  }

  return bestResult;
}
