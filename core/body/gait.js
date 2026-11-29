/**
 * Procedural gait, grounding, and kinematic locomotion controller for MS-Human-700.
 * Pure engine module: zero Three.js or DOM imports.
 *
 * Coordinate convention (matches rig.js & Three.js Y-up):
 *   +X local = forward, +Y local = up, +Z local = right
 *   heading = 0 faces +X; positive turnRate increases heading (left turn toward -Z).
 *   forward = (cos(heading), 0, -sin(heading))
 *   right   = (sin(heading), 0,  cos(heading))
 */

import { createSkeletonSolver } from './fk.js';

export const ZERO_POSE_PELVIS_HEIGHT = 0.937;
export const MAX_WALK_SPEED = 1.6;
export const SCRAMBLE_MAX_SPEED = 0.6;
export const MAX_TURN_RATE = 2.0;
export const SPEED_ACCEL = 1.2;
export const SPEED_DECEL = 2.0;
export const PELVIS_TY_MAX_RATE = 0.6;
export const MIN_WATER_CLEARANCE = 0.4;
export const WALK_MAX_SLOPE = 30.0;
export const SCRAMBLE_MAX_SLOPE = 40.0;
export const MAX_WALK_SLOPE_DEG = WALK_MAX_SLOPE;

export const MOOD_POSTURE_PROFILES = Object.freeze({
  calm:     { speedScale: 1.00, armScale: 1.00, tilt:  0.000, spineFe:  0.000, kneeBoost: 0.00, neckPitch:  0.00, scanRate: 1.00, fidgetAmp: 1.0 },
  curious:  { speedScale: 1.02, armScale: 1.05, tilt: -0.015, spineFe:  0.025, kneeBoost: 0.00, neckPitch: -0.05, scanRate: 1.35, fidgetAmp: 1.3 },
  wary:     { speedScale: 0.85, armScale: 0.72, tilt:  0.025, spineFe:  0.055, kneeBoost: 0.05, neckPitch: -0.02, scanRate: 1.75, fidgetAmp: 1.2 },
  excited:  { speedScale: 1.14, armScale: 1.40, tilt: -0.025, spineFe:  0.045, kneeBoost: 0.02, neckPitch: -0.03, scanRate: 1.40, fidgetAmp: 1.5 },
  bored:    { speedScale: 0.74, armScale: 0.58, tilt: -0.035, spineFe: -0.095, kneeBoost: 0.03, neckPitch:  0.09, scanRate: 0.60, fidgetAmp: 0.7 },
  annoyed:  { speedScale: 0.94, armScale: 0.65, tilt:  0.030, spineFe:  0.030, kneeBoost: 0.00, neckPitch:  0.02, scanRate: 1.20, fidgetAmp: 1.1 },
  afraid:   { speedScale: 0.86, armScale: 0.48, tilt: -0.055, spineFe: -0.115, kneeBoost: 0.14, neckPitch:  0.06, scanRate: 1.85, fidgetAmp: 1.4 },
  playful:  { speedScale: 1.08, armScale: 1.26, tilt: -0.010, spineFe:  0.020, kneeBoost: 0.03, neckPitch: -0.04, scanRate: 1.30, fidgetAmp: 1.5 },
});

// Sole local offsets measured from skeleton_core.json zero pose (-0.937 m sole line)
const CALCN_HEEL_LOCAL = [0.0, -0.012133, 0.0];
const CALCN_MID_SOLE_LOCAL = [0.075, -0.012133, 0.0];
const TOES_SOLE_LOCAL = [0.0, -0.010133, 0.0];
const TOES_TIP_LOCAL = [0.055, -0.010133, 0.0];

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

function moveToward(current, target, maxDelta) {
  const diff = target - current;
  if (Math.abs(diff) <= maxDelta) return target;
  return current + Math.sign(diff) * maxDelta;
}

function wrapAngle(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

/**
 * Stride length (metres per full 2-step gait cycle) vs walking speed.
 * 1.35 m at 1.3 m/s; scales shorter at low speed with a slow-creep cadence floor.
 */
export function computeStrideLength(speed) {
  const s = clamp(Math.abs(speed), 0, MAX_WALK_SPEED);
  if (s <= 0.01) return 0.55;
  // 0.55 m near 0 m/s, 1.35 m at 1.3 m/s; cadence climbs faster above 1.3 m/s (1.40 m at 1.6 m/s)
  if (s <= 1.3) {
    return clamp(0.55 + 0.8 * (s / 1.3), 0.45, 1.45);
  }
  return clamp(1.35 + 0.16 * (s - 1.3), 1.35, 1.42);
}

export function createCreatureController(skeletonData, world, options = {}) {
  if (!world || typeof world.sampleHeight !== 'function' || typeof world.slopeDegreesAt !== 'function') {
    throw new Error('createCreatureController requires world.sampleHeight and world.slopeDegreesAt');
  }

  const solver = createSkeletonSolver(skeletonData);
  const pose = solver.createZeroPose();

  const waterLevel = world.waterLevel ?? 0;
  const allowScramble = Boolean(options.allowScramble ?? world.allowScramble ?? false);
  const maxSlopeDeg = world.maxSlopeDegrees ?? WALK_MAX_SLOPE;
  const maxScrambleSlopeDeg = world.maxScrambleSlopeDegrees ?? SCRAMBLE_MAX_SLOPE;
  const effectiveMaxSlopeDeg = allowScramble ? maxScrambleSlopeDeg : maxSlopeDeg;
  const worldSize = world.worldSize ?? world.navigation?.worldSize ?? null;
  const halfWorld = worldSize ? worldSize * 0.5 - 0.5 : Infinity;
  const maxStepDt = options.maxStepDt ?? 1 / 60;

  // Joint safe bounds cache
  const jointBounds = new Map();
  for (const j of solver.independentJoints) {
    jointBounds.set(j.name, j.safeRange);
  }
  function clampJoint(name, value) {
    const r = jointBounds.get(name);
    return r ? clamp(value, r[0], r[1]) : value;
  }

  function classifyUnwalkable(x, z, scrambleOk = allowScramble, ignoreDynamic = cmdIgnoreDynamicNav) {
    if (Math.abs(x) >= halfWorld || Math.abs(z) >= halfWorld) return 'out_of_bounds';
    const h = world.sampleHeight(x, z);
    if (!Number.isFinite(h) || h < waterLevel + MIN_WATER_CLEARANCE) return 'water';
    const slope = world.slopeDegreesAt(x, z);
    const slopeCap = scrambleOk ? maxScrambleSlopeDeg : maxSlopeDeg;
    if (!Number.isFinite(slope) || slope > slopeCap) return 'steep';
    if (world.obstacles && world.obstacles.length > 0) {
      for (let i = 0; i < world.obstacles.length; i++) {
        const o = world.obstacles[i];
        const r = (o.radius ?? 0) + 0.45;
        const dx = x - o.x;
        const dz = z - o.z;
        if (dx * dx + dz * dz < r * r) return 'obstacle';
      }
    }
    if (world.navigation) {
      const ok = typeof world.navigation.isTraversable === 'function'
        ? world.navigation.isTraversable(x, z, { allowScramble: scrambleOk, ignoreDynamic })
        : world.navigation.isWalkable(x, z);
      if (!ok) return 'navigation';
    }
    return null;
  }

  function isWalkable(x, z, scrambleOk = allowScramble, ignoreDynamic = cmdIgnoreDynamicNav) {
    if (Math.abs(x) >= halfWorld || Math.abs(z) >= halfWorld) return false;
    if (world.navigation) {
      if (typeof world.navigation.isTraversable === 'function') {
        return world.navigation.isTraversable(x, z, { allowScramble: scrambleOk, ignoreDynamic });
      }
      return world.navigation.isWalkable(x, z);
    }
    return classifyUnwalkable(x, z, scrambleOk, ignoreDynamic) === null;
  }

  // Transform helpers between FK pelvis-root frame and world coordinates
  function localToWorldXZ(lx, lz, px, pz, heading) {
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    return {
      x: px + lx * c + lz * s,
      z: pz - lx * s + lz * c,
    };
  }

  function worldToLocalXZ(wx, wz, px, pz, heading) {
    const dx = wx - px;
    const dz = wz - pz;
    const c = Math.cos(heading);
    const s = Math.sin(heading);
    return {
      x: dx * c - dz * s,
      z: dx * s + dz * c,
    };
  }

  function getSoleBodyAndPoint(side, kind = 'mid') {
    if (kind === 'heel') return [`calcn_${side}`, CALCN_HEEL_LOCAL];
    if (kind === 'toes') return [`toes_${side}`, TOES_SOLE_LOCAL];
    if (kind === 'tip') return [`toes_${side}`, TOES_TIP_LOCAL];
    return [`calcn_${side}`, CALCN_MID_SOLE_LOCAL];
  }

  function getFootWorldPoint(side, kind, px, baseY, pz, heading) {
    const [body, pt] = getSoleBodyAndPoint(side, kind);
    const fkPt = solver.transformBodyPoint(body, pt);
    const wXZ = localToWorldXZ(fkPt[0], fkPt[2], px, pz, heading);
    return {
      x: wXZ.x,
      y: baseY + fkPt[1],
      z: wXZ.z,
      fkX: fkPt[0],
      fkY: fkPt[1],
      fkZ: fkPt[2],
    };
  }

  // Motion & gait internal state
  let posX = options.x ?? 0;
  let posZ = options.z ?? 0;
  let baseY = world.sampleHeight(posX, posZ) + ZERO_POSE_PELVIS_HEIGHT;
  let heading = options.heading ?? 0;
  let speed = clamp(options.speed ?? 0, 0, MAX_WALK_SPEED);
  let turnRate = 0;

  let cmdSpeed = speed;
  let cmdTurnRate = 0;
  let cmdStop = false;
  let cmdScramble = false;
  let cmdIgnoreDynamicNav = false;
  let stopLatch = false;
  let stopDecelRate = SPEED_DECEL;

  // Gait cycles
  let totalPhase = 0; // unwrapped locomotion cycles
  let phase = 0; // [0, 1)
  let activeStanceSide = 'r'; // 'r' for [0, 0.5), 'l' for [0.5, 1.0)
  let idleTime = 0;
  let walkBlend = speed > 0.05 ? 1 : 0; // 0 = idle, 1 = walking/turning
  let turnPhase = 0;
  let scrambleBlend = 0;
  let currentSlopeDeg = world.slopeDegreesAt(posX, posZ);
  let isScrambling = false;

  // Blocked status
  let blocked = false;
  let blockedReason = null;
  let blockedHeading = heading;
  let blockedRetryTimer = 0;
  let physicsResolver = typeof options.physicsResolver === 'function' ? options.physicsResolver : null;
  let stepUpOffset = 0;

  // Grounding & slope posture state
  let pelvisTy = 0;
  let slopeFwdRad = 0;
  let slopeLatRad = 0;
  let groundingError = 0;
  let maxAbsGroundingError = 0;

  // World-pinned stance anchor & foot slip tracking
  let stanceAnchor = { x: posX, z: posZ, heading };
  let prevStanceFootWorld = null;
  let lastStanceSideForSlip = null;
  let footSlip = 0;
  let maxFootSlip = 0;
  let slipSum = 0;
  let slipSamples = 0;

  // Violation diagnostics
  let jointViolations = 0;
  let lastViolationList = [];

  // C1 Mood, micro-fidgets, skill posture overlay & ballistic jump flight state
  let currentMood = 'calm';
  let postureOverlay = null;
  let airborneState = { active: false, pelvisAirOffsetY: 0 };
  let lateralCmd = { active: false, vx: 0, vz: 0, allowScramble: true };

  function sampleLocalSlopes(px, pz, h) {
    const fwdX = Math.cos(h);
    const fwdZ = -Math.sin(h);
    const rightX = Math.sin(h);
    const rightZ = Math.cos(h);

    const probeF = 0.4;
    const hAhead = world.sampleHeight(px + fwdX * probeF, pz + fwdZ * probeF);
    const hBehind = world.sampleHeight(px - fwdX * probeF, pz - fwdZ * probeF);
    const fwdSlope = Math.atan2(hAhead - hBehind, probeF * 2);

    const probeL = 0.3;
    const hRight = world.sampleHeight(px + rightX * probeL, pz + rightZ * probeL);
    const hLeft = world.sampleHeight(px - rightX * probeL, pz - rightZ * probeL);
    const latSlope = Math.atan2(hRight - hLeft, probeL * 2);

    return { fwdSlope, latSlope };
  }

  /**
   * 2D damped Newton / finite-difference FK Jacobian solver on (hip_flexion, hip_adduction)
   * so the stance foot's sole point stays pinned to world (anchorX, anchorZ).
   */
  function pinStanceFootToAnchor(side, targetWorldX, targetWorldZ, px, pz, h) {
    const localTarget = worldToLocalXZ(targetWorldX, targetWorldZ, px, pz, h);
    const hipFlexName = `hip_flexion_${side}`;
    const hipAddName = `hip_adduction_${side}`;
    const [body, soleLocal] = getSoleBodyAndPoint(side, 'mid');
    const eps = 1.5e-3;
    const damp = 1e-4;

    for (let iter = 0; iter < 4; iter++) {
      solver.solvePose(pose);
      const cur = solver.transformBodyPoint(body, soleLocal);
      const ex = localTarget.x - cur[0];
      const ez = localTarget.z - cur[2];
      if (ex * ex + ez * ez < 1e-7) break;

      const baseFlex = pose[hipFlexName];
      const baseAdd = pose[hipAddName];

      pose[hipFlexName] = clampJoint(hipFlexName, baseFlex + eps);
      solver.solvePose(pose);
      const pFlex = solver.transformBodyPoint(body, soleLocal);
      const dfx = (pFlex[0] - cur[0]) / (pose[hipFlexName] - baseFlex || eps);
      const dfz = (pFlex[2] - cur[2]) / (pose[hipFlexName] - baseFlex || eps);
      pose[hipFlexName] = baseFlex;

      pose[hipAddName] = clampJoint(hipAddName, baseAdd + eps);
      solver.solvePose(pose);
      const pAdd = solver.transformBodyPoint(body, soleLocal);
      const dax = (pAdd[0] - cur[0]) / (pose[hipAddName] - baseAdd || eps);
      const daz = (pAdd[2] - cur[2]) / (pose[hipAddName] - baseAdd || eps);
      pose[hipAddName] = baseAdd;

      const a = dfx;
      const b = dax;
      const c = dfz;
      const d = daz;
      const det = a * d - b * c;
      const denom = det >= 0 ? det + damp : det - damp;
      const dFlex = (d * ex - b * ez) / denom;
      const dAdd = (-c * ex + a * ez) / denom;

      // Limit single-step change to avoid overshoot near range boundary
      pose[hipFlexName] = clampJoint(hipFlexName, baseFlex + clamp(dFlex, -0.25, 0.25));
      pose[hipAddName] = clampJoint(hipAddName, baseAdd + clamp(dAdd, -0.25, 0.25));
    }
  }

  /**
   * Compute required pelvis_ty so the lowest sole marker of the stance leg touches ground.
   */
  function computeTargetPelvisTy(stanceSide, px, curBaseY, pz, h) {
    const savedTy = pose.pelvis_ty;
    pose.pelvis_ty = 0;
    solver.solvePose(pose);

    // Sample all sole markers of the stance foot and find minimum height above local ground
    const markers = ['heel', 'mid', 'toes', 'tip'];
    let minClearanceZeroTy = Infinity;
    for (let i = 0; i < markers.length; i++) {
      const pt = getFootWorldPoint(stanceSide, markers[i], px, curBaseY, pz, h);
      const groundH = world.sampleHeight(pt.x, pt.z);
      const clearance = pt.y - groundH;
      if (clearance < minClearanceZeroTy) {
        minClearanceZeroTy = clearance;
      }
    }

    pose.pelvis_ty = savedTy;
    return clampJoint('pelvis_ty', -minClearanceZeroTy);
  }

  function measureStanceGroundingError(stanceSide, px, curBaseY, pz, h) {
    const markers = ['heel', 'mid', 'toes', 'tip'];
    let minClearance = Infinity;
    for (let i = 0; i < markers.length; i++) {
      const pt = getFootWorldPoint(stanceSide, markers[i], px, curBaseY, pz, h);
      const groundH = world.sampleHeight(pt.x, pt.z);
      const clearance = pt.y - groundH;
      if (clearance < minClearance) {
        minClearance = clearance;
      }
    }
    return minClearance;
  }

  /**
   * Synthesize full biomechanical joint pose from current gait/turn/idle state,
   * solve stance pinning via FK Jacobian, and compute vertical pelvis grounding.
   */
  function evaluateAndGroundPose(dt, snapGrounding = false, isTurningInPlace = false) {
    const { fwdSlope, latSlope } = sampleLocalSlopes(posX, posZ, heading);
    if (dt > 0 && !snapGrounding) {
      const alpha = 1 - Math.exp(-dt * 8.0);
      slopeFwdRad = lerp(slopeFwdRad, fwdSlope, alpha);
      slopeLatRad = lerp(slopeLatRad, latSlope, alpha);
    } else {
      slopeFwdRad = fwdSlope;
      slopeLatRad = latSlope;
    }

    const activePhase = isTurningInPlace ? (turnPhase % 1 + 1) % 1 : phase;
    const isMovingGait = walkBlend > 0.02 || isTurningInPlace;
    const rawStrideLen = isTurningInPlace ? 0.3 : computeStrideLength(Math.max(speed, 0.25));
    const strideLen = rawStrideLen * (1 - 0.52 * scrambleBlend);
    const speedNorm = isTurningInPlace ? 0.22 : clamp(speed / 1.3, 0, 1.25);

    // Determine stance vs swing side
    const stanceSide = activePhase < 0.5 ? 'r' : 'l';
    const swingSide = stanceSide === 'r' ? 'l' : 'r';
    const stanceFrac = stanceSide === 'r' ? activePhase * 2.0 : (activePhase - 0.5) * 2.0; // [0, 1)
    const swingFrac = stanceFrac;

    // Reset neutral base pose before shaping
    for (const j of solver.independentJoints) {
      pose[j.name] = 0;
    }

    // Idle weight-shift & look-around + mood micro-fidget harmonics (non-repeating >30 s)
    const moodProfile = MOOD_POSTURE_PROFILES[currentMood] ?? MOOD_POSTURE_PROFILES.calm;
    const idleFactor = clamp(1 - walkBlend, 0, 1);
    const fAmp = moodProfile.fidgetAmp ?? 1.0;
    const sRate = moodProfile.scanRate ?? 1.0;
    const breathWave = Math.sin(idleTime * ((Math.PI * 2) / 6.8)) + 0.25 * Math.sin(idleTime * 1.41421);
    const shiftWave = Math.sin(idleTime * ((Math.PI * 2) / 7.4) + 0.6) + 0.22 * Math.sin(idleTime * 1.73205);
    const lookYawTotal = (0.42 * Math.sin(idleTime * sRate * ((Math.PI * 2) / 8.5)) +
      0.14 * Math.sin(idleTime * sRate * ((Math.PI * 2) / 5.2)) +
      0.08 * Math.sin(idleTime * 2.23606)) * fAmp;
    const lookPitchTotal = (0.07 * Math.sin(idleTime * sRate * ((Math.PI * 2) / 6.3) + 1.1) +
      0.035 * Math.sin(idleTime * 1.61803)) * fAmp;

    // Pelvic tilt, list, rotation + slope & scramble posture (pitch torso into uphill slope)
    const uphillPitch = clamp(slopeFwdRad, -0.35, 0.72);
    const scrambleForwardLean = scrambleBlend * (uphillPitch >= 0 ? 0.14 + uphillPitch * 0.25 : 0.08);
    const slopeTiltBias = clamp(-slopeFwdRad * 0.32 - scrambleForwardLean, -0.34, 0.18);
    const slopeListBias = clamp(-slopeLatRad * 0.14, -0.07, 0.07);
    const stanceSign = stanceSide === 'r' ? 1 : -1;

    const gaitPelvisList =
      walkBlend * (0.042 * stanceSign * Math.sin(Math.PI * stanceFrac));
    const idlePelvisList = idleFactor * (0.024 * shiftWave); // ~1.4 deg weight shift (within +-1.5 deg)
    const gaitPelvisRot =
      walkBlend * (-0.075 * speedNorm * Math.cos(Math.PI * stanceFrac) * stanceSign);

    pose.pelvis_tilt = clampJoint(
      'pelvis_tilt',
      -0.045 * walkBlend * speedNorm + slopeTiltBias + moodProfile.tilt + idleFactor * (0.012 * breathWave)
    );
    pose.pelvis_list = clampJoint('pelvis_list', gaitPelvisList + idlePelvisList + slopeListBias);
    pose.pelvis_rotation = clampJoint('pelvis_rotation', gaitPelvisRot);

    // Spine counter-rotation & upright balance + idle look-around distributed safely across T12 & T1 (range +-0.3)
    const spineYawIdle = idleFactor * clamp(lookYawTotal * 0.45, -0.26, 0.26);
    const neckYawIdle = idleFactor * clamp(lookYawTotal * 0.55, -0.26, 0.26);
    const counterYawGait = -gaitPelvisRot * 0.65;

    pose.L5_S1_FE = clampJoint('L5_S1_FE', -slopeTiltBias * (0.35 - 0.12 * scrambleBlend) + moodProfile.spineFe * 0.55 + idleFactor * 0.015 * breathWave);
    pose.T12_L1_FE = clampJoint('T12_L1_FE', -slopeTiltBias * (0.25 - 0.1 * scrambleBlend) + moodProfile.spineFe * 0.45 + idleFactor * 0.02 * breathWave);
    pose.T1_head_neck_FE = clampJoint('T1_head_neck_FE', idleFactor * lookPitchTotal + moodProfile.neckPitch - slopeTiltBias * 0.22);

    pose.L5_S1_AR = clampJoint('L5_S1_AR', counterYawGait * 0.5);
    pose.T12_L1_AR = clampJoint('T12_L1_AR', counterYawGait * 0.5 + spineYawIdle);
    pose.T1_head_neck_AR = clampJoint('T1_head_neck_AR', neckYawIdle - counterYawGait * 0.3);

    pose.L5_S1_LB = clampJoint('L5_S1_LB', -pose.pelvis_list * 0.35);
    pose.T12_L1_LB = clampJoint('T12_L1_LB', -pose.pelvis_list * 0.35);

    // Slope ankle & subtalar bias (parallel to terrain slope within safe limits)
    const slopeAnkle = clamp(slopeFwdRad * 0.9, -0.58, 0.48);
    const slopeSubtalar = clamp(-slopeLatRad * 0.45, -0.22, 0.22);

    // Swing & Stance leg kinematics
    // Asymmetric hip range [-0.52, +2.0]: favor forward touchdown (~58% step ahead, ~42% behind)
    const stepAmpRad = clamp((strideLen * 0.25) / 0.88, 0.14, 0.44);
    if (!isMovingGait) {
      // Calm / mood-modulated standing pose
      pose.hip_flexion_r = clampJoint('hip_flexion_r', 0.03 + 0.08 * scrambleBlend + moodProfile.kneeBoost * 0.7);
      pose.hip_flexion_l = clampJoint('hip_flexion_l', 0.03 + 0.08 * scrambleBlend + moodProfile.kneeBoost * 0.7);
      pose.hip_adduction_r = clampJoint('hip_adduction_r', -0.025 + idleFactor * 0.018 * shiftWave);
      pose.hip_adduction_l = clampJoint('hip_adduction_l', -0.025 - idleFactor * 0.018 * shiftWave);
      pose.knee_angle_r = clampJoint('knee_angle_r', 0.05 + 0.16 * scrambleBlend + moodProfile.kneeBoost);
      pose.knee_angle_l = clampJoint('knee_angle_l', 0.05 + 0.16 * scrambleBlend + moodProfile.kneeBoost);
      pose.ankle_angle_r = clampJoint('ankle_angle_r', clamp(0.02 + slopeAnkle, -0.68, 0.52));
      pose.ankle_angle_l = clampJoint('ankle_angle_l', clamp(0.02 + slopeAnkle, -0.68, 0.52));
      pose.subtalar_angle_r = clampJoint('subtalar_angle_r', slopeSubtalar);
      pose.subtalar_angle_l = clampJoint('subtalar_angle_l', -slopeSubtalar);
    } else {
      // Stance leg knee flexion baseline (~0.22 rad soft athletic stance, deeper during scramble)
      const baseStanceKnee = isTurningInPlace
        ? 0.14 + 0.06 * Math.sin(Math.PI * stanceFrac)
        : 0.24 + 0.24 * scrambleBlend + 0.12 * speedNorm * Math.sin(Math.PI * Math.pow(stanceFrac, 0.72));

      // Stance ankle slope conformity + gentle roll-over
      const stanceAnkle = clamp(
        slopeAnkle + (isTurningInPlace ? 0.02 : 0.035 * (stanceFrac - 0.35)),
        -0.68,
        0.52
      );
      const stanceMtp = stanceFrac > 0.78
        ? clampJoint(`mtp_angle_${stanceSide}`, -0.18 * smoothstep(0.78, 1.0, stanceFrac) * walkBlend)
        : 0;

      // Initial guess for stance hip before Jacobian pin (compensate pelvic forward lean during scramble)
      const tiltComp = -slopeTiltBias * 0.72 * scrambleBlend;
      const stanceHipGuess = isTurningInPlace
        ? 0.06
        : lerp(stepAmpRad * 1.12, -stepAmpRad * 0.62, stanceFrac) + 0.14 * scrambleBlend + tiltComp;
      pose[`hip_flexion_${stanceSide}`] = clampJoint(`hip_flexion_${stanceSide}`, stanceHipGuess);
      pose[`hip_adduction_${stanceSide}`] = clampJoint(`hip_adduction_${stanceSide}`, -0.02 - 0.03 * scrambleBlend);
      pose[`knee_angle_${stanceSide}`] = clampJoint(`knee_angle_${stanceSide}`, baseStanceKnee);
      pose[`ankle_angle_${stanceSide}`] = stanceAnkle;
      pose[`subtalar_angle_${stanceSide}`] = clampJoint(
        `subtalar_angle_${stanceSide}`,
        stanceSide === 'r' ? slopeSubtalar : -slopeSubtalar
      );
      pose[`mtp_angle_${stanceSide}`] = stanceMtp;

      // Absorb yaw drift between touchdown anchor heading and current heading during turns
      const headingDelta = wrapAngle(stanceAnchor.heading - heading);
      pose[`hip_rotation_${stanceSide}`] = clampJoint(
        `hip_rotation_${stanceSide}`,
        clamp(stanceSide === 'r' ? -headingDelta : headingDelta, -0.45, 0.45)
      );

      // Swing leg: sweeps smoothly from trailing push-off to leading touchdown position
      const swingProgress = smoothstep(0, 1, swingFrac);
      const liftArc = Math.sin(Math.PI * swingFrac);
      const swingHip = isTurningInPlace
        ? 0.05 + 0.08 * liftArc
        : lerp(-stepAmpRad * 0.62, stepAmpRad * 1.14, swingProgress) +
          (0.18 * scrambleBlend + tiltComp) * (0.4 + 0.6 * swingProgress);
      const swingKnee = isTurningInPlace
        ? 0.14 + 0.52 * liftArc
        : 0.16 + 0.12 * scrambleBlend + (0.68 + 0.3 * speedNorm + 0.38 * scrambleBlend) * liftArc;
      const swingAnkle = clamp(
        slopeAnkle + 0.16 * liftArc,
        -0.68,
        0.52
      );
      const swingMtp = clampJoint(`mtp_angle_${swingSide}`, -0.16 * (1 - swingFrac));

      pose[`hip_flexion_${swingSide}`] = clampJoint(`hip_flexion_${swingSide}`, swingHip);
      pose[`hip_adduction_${swingSide}`] = clampJoint(`hip_adduction_${swingSide}`, -0.02 + 0.03 * liftArc);
      pose[`knee_angle_${swingSide}`] = clampJoint(`knee_angle_${swingSide}`, swingKnee);
      pose[`ankle_angle_${swingSide}`] = swingAnkle;
      pose[`subtalar_angle_${swingSide}`] = clampJoint(
        `subtalar_angle_${swingSide}`,
        swingSide === 'r' ? slopeSubtalar : -slopeSubtalar
      );
      pose[`mtp_angle_${swingSide}`] = swingMtp;
      pose[`hip_rotation_${swingSide}`] = clampJoint(
        `hip_rotation_${swingSide}`,
        isTurningInPlace ? (swingSide === 'r' ? 0.08 : -0.08) * Math.sin(Math.PI * swingFrac) : 0
      );

      // Blend smoothly toward calm standing when walkBlend is partial (e.g., settling to idle)
      if (!isTurningInPlace && walkBlend < 0.999) {
        const b = walkBlend;
        pose[`hip_flexion_${swingSide}`] = lerp(0.03, pose[`hip_flexion_${swingSide}`], b);
        pose[`knee_angle_${swingSide}`] = lerp(0.05 + 0.16 * scrambleBlend, pose[`knee_angle_${swingSide}`], b);
        pose[`ankle_angle_${swingSide}`] = lerp(clamp(0.02 + slopeAnkle, -0.68, 0.52), pose[`ankle_angle_${swingSide}`], b);
        pose[`mtp_angle_${swingSide}`] = lerp(0, pose[`mtp_angle_${swingSide}`], b);
        pose[`knee_angle_${stanceSide}`] = lerp(0.05 + 0.16 * scrambleBlend, pose[`knee_angle_${stanceSide}`], b);
      }

      // Pin active stance sole to world-space touchdown anchor via FK Jacobian
      if ((walkBlend > 0.12 || isTurningInPlace) && !postureOverlay?.disableStancePin && !airborneState.active) {
        pinStanceFootToAnchor(stanceSide, stanceAnchor.x, stanceAnchor.z, posX, posZ, heading);
      }
    }

    // Apply lower-body / leg joint targets from skill overlay before grounding (e.g. crouch, sit, jump tuck, pose)
    if (postureOverlay?.legJoints) {
      for (const [jName, spec] of Object.entries(postureOverlay.legJoints)) {
        const val = typeof spec === 'number' ? spec : spec.value;
        const w = clamp(typeof spec === 'number' ? 1 : (spec.weight ?? 1), 0, 1);
        if (jName in pose && Number.isFinite(val)) {
          pose[jName] = clampJoint(jName, lerp(pose[jName], val, w));
        }
      }
    }

    // Contralateral natural arm swing (mood-modulated) + subtle idle hand fidgets
    const armPhase = activePhase * Math.PI * 2;
    const armAmp =
      (isTurningInPlace ? 0.08 : 0.26 * speedNorm) *
      Math.max(walkBlend, isTurningInPlace ? 0.6 : 0) *
      (moodProfile.armScale ?? 1.0);
    const idleArmFidgetR = idleFactor * 0.028 * Math.sin(idleTime * 1.13 + 0.4) * fAmp;
    const idleArmFidgetL = idleFactor * 0.028 * Math.sin(idleTime * 1.47 + 1.9) * fAmp;
    const rArmSwing = -Math.sin(armPhase) * armAmp + scrambleBlend * 0.24 + idleArmFidgetR;
    const lArmSwing = Math.sin(armPhase) * armAmp + scrambleBlend * 0.24 + idleArmFidgetL;

    pose.shoulder_elv_r = clampJoint('shoulder_elv_r', 0.07 + Math.abs(rArmSwing) + scrambleBlend * 0.18);
    pose.elv_angle_r = clampJoint('elv_angle_r', 1.45 * Math.tanh(rArmSwing * 7));
    pose.elbow_flexion_r = clampJoint('elbow_flexion_r', 0.22 + Math.max(0, rArmSwing) * 0.65 + scrambleBlend * 0.34 + idleFactor * 0.04 * Math.sin(idleTime * 0.89));
    pose.pro_sup_r = clampJoint('pro_sup_r', idleFactor * 0.09 * Math.sin(idleTime * 1.31) * fAmp);

    pose.shoulder_elv_l = clampJoint('shoulder_elv_l', 0.07 + Math.abs(lArmSwing) + scrambleBlend * 0.18);
    pose.elv_angle_l = clampJoint('elv_angle_l', 1.45 * Math.tanh(lArmSwing * 7));
    pose.elbow_flexion_l = clampJoint('elbow_flexion_l', 0.22 + Math.max(0, lArmSwing) * 0.65 + scrambleBlend * 0.34 + idleFactor * 0.04 * Math.sin(idleTime * 1.07 + 1.2));
    pose.pro_sup_l = clampJoint('pro_sup_l', idleFactor * 0.09 * Math.cos(idleTime * 1.19) * fAmp);

    // Apply upper-body (spine/neck/arm) targets from skill overlay cleanly without shifting leg stance
    if (postureOverlay?.upperJoints) {
      for (const [jName, spec] of Object.entries(postureOverlay.upperJoints)) {
        const val = typeof spec === 'number' ? spec : spec.value;
        const w = clamp(typeof spec === 'number' ? 1 : (spec.weight ?? 1), 0, 1);
        if (jName in pose && Number.isFinite(val)) {
          pose[jName] = clampJoint(jName, lerp(pose[jName], val, w));
        }
      }
    }

    // Solve FK grounding adjustment for pelvis_ty
    const activeGroundSide = isMovingGait ? stanceSide : 'r';
    if (Number.isFinite(postureOverlay?.groundRefY)) {
      baseY = postureOverlay.groundRefY + ZERO_POSE_PELVIS_HEIGHT;
    }
    if (airborneState.active || postureOverlay?.overrideFootGrounding) {
      const targetAirTy = airborneState.active
        ? airborneState.pelvisAirOffsetY
        : (postureOverlay?.pelvisTyOffset ?? 0);
      pelvisTy = clampJoint('pelvis_ty', targetAirTy);
    } else {
      const stanceTargetTy = computeTargetPelvisTy(activeGroundSide, posX, baseY, posZ, heading);
      const targetTy = clampJoint('pelvis_ty', stanceTargetTy + (postureOverlay?.pelvisTyOffset ?? 0));

      if (snapGrounding || dt <= 0) {
        pelvisTy = targetTy;
      } else {
        const tyRate = PELVIS_TY_MAX_RATE + 0.85 * scrambleBlend + (postureOverlay ? 1.2 : 0);
        pelvisTy = moveToward(pelvisTy, targetTy, tyRate * dt);
        // Absorb remaining offset between smooth pelvisTy and exact terrain under active stance sole using stance knee
        if (isMovingGait && !postureOverlay?.disableStancePin) {
          const kName = `knee_angle_${activeGroundSide}`;
          for (let kIter = 0; kIter < 6; kIter++) {
            pose.pelvis_ty = clampJoint('pelvis_ty', pelvisTy);
            solver.solvePose(pose);
            const errNow = measureStanceGroundingError(activeGroundSide, posX, baseY, posZ, heading);
            if (Math.abs(errNow) < 0.0015) break;
            const baseK = pose[kName];
            const effK = Math.max(0.18, baseK);
            const dSoleDyDk = 0.21 * Math.sin(effK);
            const dKnee = clamp(-errNow / Math.max(0.035, dSoleDyDk), -0.55, 0.55);
            const nextK = clampJoint(kName, baseK + dKnee);
            if (Math.abs(nextK - baseK) < 1e-5) break;
            pose[kName] = nextK;
            if (walkBlend > 0.12 || isTurningInPlace) {
              pinStanceFootToAnchor(activeGroundSide, stanceAnchor.x, stanceAnchor.z, posX, posZ, heading);
            }
          }
          // If knee hit extension/flexion limit, resolve residual via pelvis_ty so sole never hovers/penetrates
          pose.pelvis_ty = clampJoint('pelvis_ty', pelvisTy);
          solver.solvePose(pose);
          const residualErr = measureStanceGroundingError(activeGroundSide, posX, baseY, posZ, heading);
          if (Math.abs(residualErr) > 0.004) {
            pelvisTy = clampJoint('pelvis_ty', pelvisTy - residualErr);
          }
        }
      }
    }
    pose.pelvis_ty = clampJoint('pelvis_ty', pelvisTy);

    // Final FK evaluation with grounded pelvis_ty
    const fkRes = solver.solvePose(pose, { clamp: 'safe' });
    lastViolationList = fkRes.violations;
    jointViolations = fkRes.violations.length;

    // Measure grounding residual at lowest stance sole point (skip maxAbs inflation only while airborne)
    if (airborneState.active || postureOverlay?.overrideFootGrounding) {
      groundingError = 0;
    } else {
      groundingError = measureStanceGroundingError(activeGroundSide, posX, baseY, posZ, heading);
      if (!isMovingGait) {
        const errL = measureStanceGroundingError('l', posX, baseY, posZ, heading);
        if (Math.abs(errL) < Math.abs(groundingError) || errL < groundingError) {
          groundingError = errL;
        }
      }
      if (Math.abs(groundingError) > maxAbsGroundingError) {
        maxAbsGroundingError = Math.abs(groundingError);
      }
    }

    // Measure stance foot horizontal slip
    const soleNow = getFootWorldPoint(stanceSide, 'mid', posX, baseY, posZ, heading);
    if (
      isMovingGait &&
      dt > 1e-5 &&
      prevStanceFootWorld &&
      lastStanceSideForSlip === stanceSide
    ) {
      const slipDist = Math.hypot(soleNow.x - prevStanceFootWorld.x, soleNow.z - prevStanceFootWorld.z);
      footSlip = slipDist / dt;
      if (footSlip > maxFootSlip) maxFootSlip = footSlip;
      slipSum += footSlip;
      slipSamples++;
    } else {
      footSlip = 0;
    }
    prevStanceFootWorld = { x: soleNow.x, z: soleNow.z };
    lastStanceSideForSlip = stanceSide;
  }

  function resetStanceAnchorToCurrentFoot(side) {
    solver.solvePose(pose);
    const ft = getFootWorldPoint(side, 'mid', posX, baseY, posZ, heading);
    stanceAnchor = { x: ft.x, z: ft.z, heading };
    prevStanceFootWorld = { x: ft.x, z: ft.z };
    lastStanceSideForSlip = side;
  }

  function initializePose(snap = true) {
    baseY = world.sampleHeight(posX, posZ) + ZERO_POSE_PELVIS_HEIGHT;
    const { fwdSlope, latSlope } = sampleLocalSlopes(posX, posZ, heading);
    slopeFwdRad = fwdSlope;
    slopeLatRad = latSlope;
    activeStanceSide = phase < 0.5 ? 'r' : 'l';
    for (const j of solver.independentJoints) pose[j.name] = 0;
    if (speed > 0.05) {
      const initAmp = clamp((computeStrideLength(speed) * 0.25) / 0.88, 0.14, 0.44) * 1.05;
      pose[`hip_flexion_${activeStanceSide}`] = clampJoint(`hip_flexion_${activeStanceSide}`, initAmp);
      pose[`knee_angle_${activeStanceSide}`] = clampJoint(`knee_angle_${activeStanceSide}`, 0.16);
    }
    solver.solvePose(pose);
    resetStanceAnchorToCurrentFoot(activeStanceSide);
    evaluateAndGroundPose(0, snap, false);
  }

  initializePose(true);

  function setCommand(cmd = {}) {
    if (cmd.speed !== undefined) {
      cmdSpeed = clamp(Number(cmd.speed) || 0, 0, MAX_WALK_SPEED);
    }
    if (cmd.turnRate !== undefined) {
      cmdTurnRate = clamp(Number(cmd.turnRate) || 0, -MAX_TURN_RATE, MAX_TURN_RATE);
    }
    if (cmd.scramble !== undefined) {
      cmdScramble = Boolean(cmd.scramble);
    }
    if (cmd.ignoreDynamicNav !== undefined) {
      cmdIgnoreDynamicNav = Boolean(cmd.ignoreDynamicNav);
    }
    if (cmd.stop !== undefined) {
      const nextStop = Boolean(cmd.stop);
      if (nextStop && !cmdStop) {
        stopLatch = true;
        // Choose decel so stopping distance from current speed is ~0.65-0.75 m
        stopDecelRate = speed > 0.25 ? clamp((speed * speed) / (2 * 0.7), 1.0, SPEED_DECEL) : SPEED_DECEL;
      } else if (!nextStop) {
        stopLatch = false;
      }
      cmdStop = nextStop;
    }
  }

  function substep(dt) {
    currentSlopeDeg = world.slopeDegreesAt(posX, posZ);
    isScrambling = allowScramble && (currentSlopeDeg > WALK_MAX_SLOPE || cmdScramble);
    scrambleBlend = moveToward(scrambleBlend, isScrambling ? 1 : 0, 4.5 * dt);

    const moodScale = (MOOD_POSTURE_PROFILES[currentMood] ?? MOOD_POSTURE_PROFILES.calm).speedScale;
    const speedCap = (isScrambling ? SCRAMBLE_MAX_SPEED : MAX_WALK_SPEED) * moodScale;
    const rawDesiredSpeed = cmdStop || stopLatch || airborneState.active ? 0 : cmdSpeed;
    const desiredSpeed = Math.min(rawDesiredSpeed, speedCap);
    const desiredTurn = cmdStop ? 0 : cmdTurnRate;

    // Smooth turnRate
    turnRate = moveToward(turnRate, desiredTurn, 8.0 * dt);

    // Check blocked release if command turns, stops, or retry timer elapses
    if (blocked) {
      blockedRetryTimer += dt;
      const fwdX = Math.cos(heading);
      const fwdZ = -Math.sin(heading);
      const probeDist = Math.max(0.18, desiredSpeed * dt * 2);
      const turnedEnough = Math.abs(wrapAngle(heading - blockedHeading)) > 0.22;
      const isPhysicsBlock =
        blockedReason === 'dynamic_obstacle' ||
        blockedReason === 'static_collider' ||
        blockedReason === 'physics_blocked';
      if (cmdStop || stopLatch || (desiredSpeed <= 0.01 && Math.abs(desiredTurn) <= 0.01)) {
        blocked = false;
        blockedReason = null;
        blockedRetryTimer = 0;
      } else if (turnedEnough || blockedRetryTimer >= 0.3) {
        if (!isWalkable(posX + fwdX * probeDist, posZ + fwdZ * probeDist)) {
          blockedRetryTimer = 0;
        } else if (physicsResolver && isPhysicsBlock) {
          const retryProbe = physicsResolver({
            currentX: posX,
            currentY: world.sampleHeight(posX, posZ) + stepUpOffset,
            currentZ: posZ,
            desiredDx: fwdX * 0.08,
            desiredDz: fwdZ * 0.08,
          });
          if (retryProbe && retryProbe.blocked) {
            blockedRetryTimer = 0;
            blockedHeading = heading;
          } else {
            blocked = false;
            blockedReason = null;
            blockedRetryTimer = 0;
          }
        } else {
          blocked = false;
          blockedReason = null;
          blockedRetryTimer = 0;
        }
      }
    }

    // Ease speed with accel 1.2 / decel 2.0 (or smooth stop decel)
    if (blocked) {
      speed = 0;
    } else if (desiredSpeed > speed) {
      speed = moveToward(speed, desiredSpeed, SPEED_ACCEL * dt);
    } else if (desiredSpeed < speed) {
      const decel = stopLatch ? stopDecelRate : SPEED_DECEL;
      speed = moveToward(speed, desiredSpeed, decel * dt);
    }

    // Update heading
    heading = wrapAngle(heading + turnRate * dt);

    const isTurningInPlace = !blocked && speed <= 0.02 && desiredSpeed <= 0.02 && Math.abs(turnRate) > 0.05 && !cmdStop;

    // Advance XZ kinematics with walkability + optional Rapier KCC collision resolution
    let movedDist = 0;
    if (lateralCmd.active) {
      blocked = false;
      blockedReason = null;
      const spdLat = Math.hypot(lateralCmd.vx, lateralCmd.vz);
      const clampedLatSpd = Math.min(2.2, spdLat);
      const scaleLat = spdLat > 1e-5 ? clampedLatSpd / spdLat : 0;
      let desiredDx = lateralCmd.vx * scaleLat * dt;
      let desiredDz = lateralCmd.vz * scaleLat * dt;
      let resolvedDy = 0;
      let physicsBlocked = false;

      if (physicsResolver && clampedLatSpd > 1e-4) {
        const pRes = physicsResolver({
          currentX: posX,
          currentY: world.sampleHeight(posX, posZ) + stepUpOffset,
          currentZ: posZ,
          desiredDx,
          desiredDz,
        });
        if (pRes) {
          desiredDx = pRes.dx;
          desiredDz = pRes.dz;
          resolvedDy = pRes.dy || 0;
          physicsBlocked = Boolean(pRes.blocked);
        }
      }

      const nextX = posX + desiredDx;
      const nextZ = posZ + desiredDz;
      const canStep = !physicsBlocked && (isWalkable(nextX, nextZ) || (lateralCmd.allowScramble && world.sampleHeight(nextX, nextZ) >= world.waterLevel + 0.15));
      if (canStep) {
        posX = nextX;
        posZ = nextZ;
        const nextTerrainH = world.sampleHeight(posX, posZ);
        if (physicsResolver && Math.abs(resolvedDy) > 1e-4) {
          stepUpOffset = clamp((baseY - ZERO_POSE_PELVIS_HEIGHT) + resolvedDy - nextTerrainH, 0, 0.35);
        } else {
          stepUpOffset = moveToward(stepUpOffset, 0, 1.8 * dt);
        }
        baseY = nextTerrainH + stepUpOffset + ZERO_POSE_PELVIS_HEIGHT;
        movedDist = Math.hypot(desiredDx, desiredDz);
        speed = movedDist / Math.max(1e-5, dt);
        currentSlopeDeg = world.slopeDegreesAt(posX, posZ);
      } else {
        speed = 0;
        movedDist = 0;
      }
    } else if (speed > 1e-4 && !blocked) {
      const fwdX = Math.cos(heading);
      const fwdZ = -Math.sin(heading);
      const stepDist = speed * dt;
      let desiredDx = fwdX * stepDist;
      let desiredDz = fwdZ * stepDist;
      let resolvedDy = 0;
      let physicsBlocked = false;
      let physicsReason = null;

      if (physicsResolver) {
        const currentFootY = world.sampleHeight(posX, posZ) + stepUpOffset;
        const pRes = physicsResolver({
          currentX: posX,
          currentY: currentFootY,
          currentZ: posZ,
          desiredDx,
          desiredDz,
        });
        if (pRes) {
          desiredDx = pRes.dx;
          desiredDz = pRes.dz;
          resolvedDy = pRes.dy || 0;
          physicsBlocked = Boolean(pRes.blocked);
          if (physicsBlocked) {
            physicsReason = pRes.hitDynamicIds?.length
              ? 'dynamic_obstacle'
              : pRes.hitStaticIds?.length
                ? 'static_collider'
                : 'physics_blocked';
          }
        }
      }

      const nextX = posX + desiredDx;
      const nextZ = posZ + desiredDz;
      const actualDist = Math.hypot(desiredDx, desiredDz);

      if (physicsBlocked) {
        blocked = true;
        blockedReason = physicsReason || 'physics_blocked';
        blockedHeading = heading;
        blockedRetryTimer = 0;
        speed = 0;
        movedDist = 0;
      } else if (isWalkable(nextX, nextZ)) {
        posX = nextX;
        posZ = nextZ;
        const nextTerrainH = world.sampleHeight(posX, posZ);
        if (physicsResolver && (Math.abs(resolvedDy) > 1e-4 || stepUpOffset > 0)) {
          const curFootY = baseY - ZERO_POSE_PELVIS_HEIGHT;
          stepUpOffset = clamp(curFootY + resolvedDy - nextTerrainH, 0, 0.35);
        } else {
          stepUpOffset = moveToward(stepUpOffset, 0, 1.8 * dt);
        }
        baseY = nextTerrainH + stepUpOffset + ZERO_POSE_PELVIS_HEIGHT;
        movedDist = actualDist;
        currentSlopeDeg = world.slopeDegreesAt(posX, posZ);
        isScrambling = allowScramble && (currentSlopeDeg > WALK_MAX_SLOPE || cmdScramble);
      } else {
        blocked = true;
        blockedReason = classifyUnwalkable(nextX, nextZ) || 'blocked';
        blockedHeading = heading;
        blockedRetryTimer = 0;
        speed = 0;
        movedDist = 0;
      }
    } else if (!blocked && stepUpOffset > 0) {
      stepUpOffset = moveToward(stepUpOffset, 0, 1.8 * dt);
      baseY = world.sampleHeight(posX, posZ) + stepUpOffset + ZERO_POSE_PELVIS_HEIGHT;
    }

    // Update gait phase & transitions
    if (blocked) {
      // Blocked freezes locomotion phase immediately
      footSlip = 0;
    } else if (speed > 1e-4 && movedDist > 0) {
      walkBlend = moveToward(walkBlend, 1, 5.0 * dt);
      const stride = computeStrideLength(speed) * (1 - 0.52 * scrambleBlend);
      const dPhase = movedDist / stride;
      totalPhase += dPhase;
      const nextPhase = totalPhase % 1;
      const nextStanceSide = nextPhase < 0.5 ? 'r' : 'l';
      phase = nextPhase;

      if (nextStanceSide !== activeStanceSide) {
        activeStanceSide = nextStanceSide;
        // Anchor newly planted stance foot where its swing landed
        solver.solvePose(pose);
        const ft = getFootWorldPoint(activeStanceSide, 'mid', posX, baseY, posZ, heading);
        stanceAnchor = { x: ft.x, z: ft.z, heading };
        prevStanceFootWorld = { x: ft.x, z: ft.z };
        lastStanceSideForSlip = activeStanceSide;
      }
      turnPhase = phase;
    } else if (isTurningInPlace) {
      // Turn in place: small alternating steps (~0.3 m equivalent cadence) without advancing walk phase
      walkBlend = moveToward(walkBlend, 0.35, 4.0 * dt);
      const dTurnPhase = (Math.abs(turnRate) * 0.9) * dt;
      turnPhase = (turnPhase + dTurnPhase) % 1;
      const nextStanceSide = turnPhase < 0.5 ? 'r' : 'l';
      if (nextStanceSide !== activeStanceSide) {
        activeStanceSide = nextStanceSide;
        solver.solvePose(pose);
        const ft = getFootWorldPoint(activeStanceSide, 'mid', posX, baseY, posZ, heading);
        stanceAnchor = { x: ft.x, z: ft.z, heading };
        prevStanceFootWorld = { x: ft.x, z: ft.z };
        lastStanceSideForSlip = activeStanceSide;
      }
    } else {
      // Settling / Idle: gait phase does NOT advance
      walkBlend = moveToward(walkBlend, 0, 3.5 * dt);
      idleTime += dt;
      if (stopLatch && speed <= 1e-4) {
        stopLatch = false;
      }
    }

    evaluateAndGroundPose(dt, false, isTurningInPlace);
  }

  function step(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    let remaining = Math.min(dt, 0.5);
    while (remaining > 1e-6) {
      const h = Math.min(remaining, maxStepDt);
      substep(h);
      remaining -= h;
    }
  }

  function reset(next = {}) {
    posX = next.x ?? options.x ?? 0;
    posZ = next.z ?? options.z ?? 0;
    heading = next.heading ?? options.heading ?? 0;
    currentSlopeDeg = world.slopeDegreesAt(posX, posZ);
    cmdScramble = Boolean(next.scramble);
    isScrambling = allowScramble && (currentSlopeDeg > WALK_MAX_SLOPE || cmdScramble);
    scrambleBlend = isScrambling ? 1 : 0;
    const initSpeedCap = isScrambling ? SCRAMBLE_MAX_SPEED : MAX_WALK_SPEED;
    speed = clamp(next.speed ?? 0, 0, initSpeedCap);
    turnRate = 0;
    cmdSpeed = speed;
    cmdTurnRate = 0;
    cmdStop = false;
    cmdScramble = false;
    cmdIgnoreDynamicNav = false;
    stopLatch = false;
    blocked = false;
    blockedReason = null;
    blockedHeading = heading;
    blockedRetryTimer = 0;
    stepUpOffset = 0;
    totalPhase = 0;
    phase = 0;
    turnPhase = 0;
    idleTime = 0;
    walkBlend = speed > 0.05 ? 1 : 0;
    lateralCmd = { active: false, vx: 0, vz: 0, allowScramble: true };
    pelvisTy = 0;
    groundingError = 0;
    maxAbsGroundingError = 0;
    footSlip = 0;
    maxFootSlip = 0;
    slipSum = 0;
    slipSamples = 0;
    initializePose(true);
  }

  function getMotionStateName() {
    if (blocked) return 'blocked';
    if (stopLatch || (cmdStop && speed > 0.01)) return 'stopping';
    if (speed > 0.02 && isScrambling) return 'scrambling';
    if (speed > 0.02) return 'walking';
    if (Math.abs(turnRate) > 0.05 && !cmdStop) return 'turning';
    return 'idle';
  }

  function getTelemetry() {
    const stateName = getMotionStateName();
    return {
      position: {
        x: posX,
        y: baseY + pelvisTy,
        z: posZ,
      },
      groundY: baseY - ZERO_POSE_PELVIS_HEIGHT,
      baseY,
      heading,
      speed,
      targetSpeed: cmdStop ? 0 : Math.min(cmdSpeed, isScrambling ? SCRAMBLE_MAX_SPEED : MAX_WALK_SPEED),
      turnRate,
      phase,
      totalPhase,
      strideLength: computeStrideLength(speed) * (1 - 0.52 * scrambleBlend),
      stanceFoot: walkBlend < 0.05 && stateName === 'idle'
        ? 'double'
        : activeStanceSide === 'r'
          ? 'right'
          : 'left',
      footSlip,
      meanFootSlip: slipSamples > 0 ? slipSum / slipSamples : 0,
      maxFootSlip,
      groundingError,
      maxAbsGroundingError,
      pelvisTy,
      blocked,
      blockedReason,
      scrambling: isScrambling,
      scrambleBlend,
      slopeDeg: currentSlopeDeg,
      allowScramble,
      maxSlopeDeg: effectiveMaxSlopeDeg,
      state: stateName,
      mood: currentMood,
      airborne: airborneState.active,
      jointViolations,
      violations: lastViolationList,
    };
  }

  function setMood(mood) {
    if (mood && MOOD_POSTURE_PROFILES[mood]) {
      currentMood = mood;
    } else {
      currentMood = 'calm';
    }
  }

  function setPostureOverlay(overlay) {
    const hadGroundOverride = Number.isFinite(postureOverlay?.groundRefY);
    postureOverlay = overlay || null;
    if (hadGroundOverride && !Number.isFinite(postureOverlay?.groundRefY)) {
      baseY = world.sampleHeight(posX, posZ) + ZERO_POSE_PELVIS_HEIGHT;
    }
  }

  function setLateralMove(next) {
    if (!next || !next.active) {
      lateralCmd = { active: false, vx: 0, vz: 0, allowScramble: true };
      return;
    }
    lateralCmd = {
      active: true,
      vx: Number(next.vx) || 0,
      vz: Number(next.vz) || 0,
      allowScramble: next.allowScramble !== false,
    };
  }

  function setAirbornePose(next) {
    if (!next || !next.active) {
      const wasActive = airborneState.active;
      airborneState = { active: false, pelvisAirOffsetY: 0 };
      if (wasActive) {
        baseY = world.sampleHeight(posX, posZ) + ZERO_POSE_PELVIS_HEIGHT;
        evaluateAndGroundPose(0, true, false);
        resetStanceAnchorToCurrentFoot(activeStanceSide);
      }
      return;
    }
    airborneState = {
      active: true,
      pelvisAirOffsetY: next.pelvisAirOffsetY ?? 0,
    };
    if (Number.isFinite(next.x)) posX = next.x;
    if (Number.isFinite(next.z)) posZ = next.z;
    if (Number.isFinite(next.heading)) heading = wrapAngle(next.heading);
    baseY = (Number.isFinite(next.groundRefY) ? next.groundRefY : world.sampleHeight(posX, posZ)) + ZERO_POSE_PELVIS_HEIGHT;
    speed = 0;
    turnRate = 0;
    blocked = false;
    blockedReason = null;
  }

  return {
    solver,
    setCommand,
    setMood,
    getMood: () => currentMood,
    setPostureOverlay,
    setLateralMove,
    setAirbornePose,
    setPhysicsResolver: (fn) => {
      physicsResolver = typeof fn === 'function' ? fn : null;
    },
    step,
    reset,
    isWalkable,
    getPose: () => ({ ...pose }),
    getState: getTelemetry,
    getTelemetry,
  };
}
