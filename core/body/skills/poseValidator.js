/**
 * Validates and evaluates free-form `pose { keyframes }` skills against
 * MS-Human-700 joint limits, angular velocity limits, hold duration,
 * minimum-jerk continuity, and standing foot-support balance.
 * Pure JS module — zero Three.js or DOM imports.
 */

export const MAX_POSE_KEYFRAMES = 8;
export const MAX_POSE_DURATION_S = 3.0;
export const MAX_POSE_SPEED_RAD_S = 4.0;
export const MINOR_CLAMP_TOLERANCE = 0.30; // <= 0.30 rad clamped with count; > 0.30 rad rejected as out_of_range
export const SUPPORT_BOX_EXPAND_M = 0.14;

const LEG_OR_ROOT_POSE_JOINTS = new Set([
  'pelvis_tilt',
  'pelvis_list',
  'pelvis_rotation',
  'pelvis_ty',
  'hip_flexion_r',
  'hip_adduction_r',
  'hip_rotation_r',
  'knee_angle_r',
  'ankle_angle_r',
  'subtalar_angle_r',
  'mtp_angle_r',
  'hip_flexion_l',
  'hip_adduction_l',
  'hip_rotation_l',
  'knee_angle_l',
  'ankle_angle_l',
  'subtalar_angle_l',
  'mtp_angle_l',
]);

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

/** Minimum-jerk normalized blending curve: s(0)=0, s(1)=1, s'(0)=s'(1)=s''(0)=s''(1)=0 */
export function minJerk(u) {
  const t = clamp(u, 0, 1);
  const t3 = t * t * t;
  return t3 * (10 + t * (-15 + 6 * t));
}

function isLegOrBalanceJoint(name) {
  return LEG_OR_ROOT_POSE_JOINTS.has(name);
}

/**
 * Evaluate interpolated joint dictionary at time t across validated keyframes.
 */
export function evaluatePoseKeyframes(keyframes, t) {
  if (!keyframes || keyframes.length === 0) return {};
  if (t <= keyframes[0].t || keyframes.length === 1) {
    return { ...keyframes[0].joints };
  }
  const last = keyframes[keyframes.length - 1];
  if (t >= last.t) {
    return { ...last.joints };
  }

  let k0 = keyframes[0];
  let k1 = last;
  for (let i = 0; i < keyframes.length - 1; i++) {
    if (t >= keyframes[i].t && t <= keyframes[i + 1].t) {
      k0 = keyframes[i];
      k1 = keyframes[i + 1];
      break;
    }
  }

  const dt = k1.t - k0.t;
  const s = dt > 1e-6 ? minJerk((t - k0.t) / dt) : 1;
  const out = {};
  const keys = new Set([...Object.keys(k0.joints), ...Object.keys(k1.joints)]);
  for (const name of keys) {
    const v0 = k0.joints[name] ?? 0;
    const v1 = k1.joints[name] ?? v0;
    out[name] = v0 + (v1 - v0) * s;
  }
  return out;
}

/**
 * Validate a pose skill specification against solver limits and support-box balance.
 * Never mutates controller's live pose when testing balance.
 */
export function validatePoseSkill(spec, solver) {
  if (!spec || !Array.isArray(spec.keyframes) || spec.keyframes.length === 0) {
    return { ok: false, reason: 'invalid_keyframes', detail: 'keyframes array is empty or missing' };
  }
  if (spec.keyframes.length > MAX_POSE_KEYFRAMES) {
    return {
      ok: false,
      reason: 'too_many_keyframes',
      detail: `max ${MAX_POSE_KEYFRAMES} keyframes allowed`,
    };
  }
  if (!solver || !solver.jointByName) {
    return { ok: false, reason: 'missing_solver', detail: 'FK solver unavailable' };
  }

  const jointBounds = new Map();
  for (const j of solver.independentJoints) {
    jointBounds.set(j.name, j.safeRange);
  }

  const cleaned = [];
  const unknownJoints = [];
  let clampCount = 0;
  let keysAnyLegJoint = false;
  let prevT = -1e-9;

  for (let i = 0; i < spec.keyframes.length; i++) {
    const rawKf = spec.keyframes[i];
    if (!rawKf || typeof rawKf !== 'object') {
      return { ok: false, reason: 'invalid_keyframes', detail: `keyframe ${i} is invalid` };
    }
    const t = Number(rawKf.t);
    if (!Number.isFinite(t) || t < 0 || t > MAX_POSE_DURATION_S) {
      return {
        ok: false,
        reason: 'duration_out_of_range',
        detail: `keyframe ${i} time ${rawKf.t} outside 0..${MAX_POSE_DURATION_S}s`,
      };
    }
    if (i > 0 && t < prevT + 1e-4) {
      return {
        ok: false,
        reason: 'non_monotonic_time',
        detail: `keyframe ${i} t=${t} must exceed previous t=${prevT}`,
      };
    }
    prevT = t;

    const rawJoints = rawKf.joints;
    if (!rawJoints || typeof rawJoints !== 'object') {
      return { ok: false, reason: 'invalid_keyframes', detail: `keyframe ${i} missing joints` };
    }

    const joints = {};
    for (const [jName, rawVal] of Object.entries(rawJoints)) {
      if (jName === 'pelvis_tx' || jName === 'pelvis_tz') {
        unknownJoints.push(jName);
        continue;
      }
      const range = jointBounds.get(jName);
      if (!range) {
        unknownJoints.push(jName);
        continue;
      }
      const v = Number(rawVal);
      if (!Number.isFinite(v)) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: `${jName} is not a finite number`,
        };
      }
      const [rMin, rMax] = range;
      if (v < rMin - MINOR_CLAMP_TOLERANCE || v > rMax + MINOR_CLAMP_TOLERANCE) {
        return {
          ok: false,
          reason: 'out_of_range',
          detail: `${jName}=${v.toFixed(3)} exceeds safe range [${rMin.toFixed(2)}, ${rMax.toFixed(2)}]`,
        };
      }
      const clamped = clamp(v, rMin, rMax);
      if (Math.abs(clamped - v) > 1e-6) {
        clampCount++;
      }
      joints[jName] = clamped;
      if (isLegOrBalanceJoint(jName)) {
        keysAnyLegJoint = true;
      }
    }

    cleaned.push({ t, joints });
  }

  // Ensure all keyed joints exist consistently from keyframe 0 (defaulting missing intermediate joints cleanly)
  const allKeyedNames = new Set();
  for (const kf of cleaned) {
    for (const name of Object.keys(kf.joints)) {
      allKeyedNames.add(name);
    }
  }
  if (allKeyedNames.size === 0) {
    return {
      ok: false,
      reason: 'no_valid_joints',
      detail: 'pose contains no recognized independent joints',
    };
  }
  for (const name of allKeyedNames) {
    let cur = cleaned[0].joints[name] ?? 0;
    for (let i = 0; i < cleaned.length; i++) {
      if (cleaned[i].joints[name] === undefined) {
        cleaned[i].joints[name] = cur;
      } else {
        cur = cleaned[i].joints[name];
      }
    }
  }

  // Check angular speed limit from rest (at t0 if t0 > 0) and between consecutive keyframes
  if (cleaned[0].t > 1e-4) {
    for (const name of allKeyedNames) {
      const speedFromZero = Math.abs(cleaned[0].joints[name]) / cleaned[0].t;
      if (speedFromZero > MAX_POSE_SPEED_RAD_S + 1e-6) {
        return {
          ok: false,
          reason: 'too_fast',
          detail: `${name} initial rate ${speedFromZero.toFixed(2)} rad/s > ${MAX_POSE_SPEED_RAD_S}`,
        };
      }
    }
  }
  for (let i = 0; i < cleaned.length - 1; i++) {
    const a = cleaned[i];
    const b = cleaned[i + 1];
    const dt = b.t - a.t;
    for (const name of allKeyedNames) {
      const dv = Math.abs((b.joints[name] ?? 0) - (a.joints[name] ?? 0));
      const avgSpeed = dv / Math.max(dt, 1e-6);
      if (avgSpeed > MAX_POSE_SPEED_RAD_S + 1e-6) {
        return {
          ok: false,
          reason: 'too_fast',
          detail: `${name} rate ${avgSpeed.toFixed(2)} rad/s exceeds ${MAX_POSE_SPEED_RAD_S} rad/s`,
        };
      }
    }
  }

  // Standing balance check: if any leg/pelvis balance joint is keyed, confirm pelvis ground projection
  // remains inside the expanded foot support box over the whole motion (using solver copy without touching live pose).
  if (keysAnyLegJoint) {
    const duration = Math.max(0.1, cleaned[cleaned.length - 1].t);
    const samples = 11;
    const savedQ = new Float64Array(solver.qAll);
    const savedWorld = new Float64Array(solver.worldMatrices);
    const savedLocal = new Float64Array(solver.localMatrices);

    try {
      const testPose = solver.createZeroPose();
      // Slight calm knee baseline
      testPose.hip_flexion_r = 0.03;
      testPose.hip_flexion_l = 0.03;
      testPose.knee_angle_r = 0.05;
      testPose.knee_angle_l = 0.05;

      for (let s = 0; s < samples; s++) {
        const t = (s / (samples - 1)) * duration;
        const evalJoints = evaluatePoseKeyframes(cleaned, t);
        const framePose = { ...testPose, ...evalJoints };
        const fkRes = solver.solvePose(framePose, { clamp: 'safe' });
        if (fkRes.violations.length > 0) {
          return {
            ok: false,
            reason: 'coupled_limit_violation',
            detail: `${fkRes.violations[0].joint1} out of coupled bounds`,
          };
        }

        const rHeel = solver.transformBodyPoint('calcn_r', [0, -0.012, 0], [0, 0, 0]);
        const rToes = solver.transformBodyPoint('toes_r', [0.055, -0.01, 0], [0, 0, 0]);
        const lHeel = solver.transformBodyPoint('calcn_l', [0, -0.012, 0], [0, 0, 0]);
        const lToes = solver.transformBodyPoint('toes_l', [0.055, -0.01, 0], [0, 0, 0]);
        const pelvis = solver.getBodyPosition('pelvis', [0, 0, 0]);

        const minFootY = Math.min(rHeel[1], rToes[1], lHeel[1], lToes[1]);
        const groundedPts = [rHeel, rToes, lHeel, lToes].filter((p) => p[1] <= minFootY + 0.12);
        if (groundedPts.length === 0) {
          return { ok: false, reason: 'unbalanced', detail: 'no foot near ground support plane' };
        }

        let minX = Infinity;
        let maxX = -Infinity;
        let minZ = Infinity;
        let maxZ = -Infinity;
        for (const p of groundedPts) {
          if (p[0] < minX) minX = p[0];
          if (p[0] > maxX) maxX = p[0];
          if (p[2] < minZ) minZ = p[2];
          if (p[2] > maxZ) maxZ = p[2];
        }

        minX -= SUPPORT_BOX_EXPAND_M;
        maxX += SUPPORT_BOX_EXPAND_M;
        minZ -= SUPPORT_BOX_EXPAND_M;
        maxZ += SUPPORT_BOX_EXPAND_M;

        if (pelvis[0] < minX || pelvis[0] > maxX || pelvis[2] < minZ || pelvis[2] > maxZ) {
          return {
            ok: false,
            reason: 'unbalanced',
            detail: `pelvis projection (${pelvis[0].toFixed(2)}, ${pelvis[2].toFixed(2)}) outside foot support box [${minX.toFixed(2)}..${maxX.toFixed(2)}, ${minZ.toFixed(2)}..${maxZ.toFixed(2)}]`,
          };
        }

        // Also disallow huge floor tilt that tips the upper torso outside reasonable upright range
        const head = solver.getBodyPosition('head_neck', [0, 0, 0]);
        const comX = pelvis[0] * 0.65 + head[0] * 0.35;
        const comZ = pelvis[2] * 0.65 + head[2] * 0.35;
        if (comX < minX - 0.08 || comX > maxX + 0.08 || comZ < minZ - 0.08 || comZ > maxZ + 0.08) {
          return {
            ok: false,
            reason: 'unbalanced',
            detail: `upper-body CoM projection (${comX.toFixed(2)}, ${comZ.toFixed(2)}) falls outside expanded foot support`,
          };
        }
      }
    } finally {
      solver.qAll.set(savedQ);
      solver.worldMatrices.set(savedWorld);
      solver.localMatrices.set(savedLocal);
    }
  }

  return {
    ok: true,
    reason: null,
    keyframes: cleaned,
    duration: Math.max(0.25, cleaned[cleaned.length - 1].t),
    clampCount,
    unknownJoints,
    keysLegJoints: keysAnyLegJoint,
  };
}
