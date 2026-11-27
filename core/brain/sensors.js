/**
 * Real-world 11-channel sensor builder & rare safety reflex for the B5a/B5 LIF neural brain.
 * Pure JS engine module: zero Three.js or DOM imports.
 *
 * Heading convention (matches core/body/gait.js):
 *   forward = (cos(heading), -sin(heading))
 *   right   = (sin(heading),  cos(heading))
 *   left    = (-sin(heading), -cos(heading)) -> heading + angleRad (>0 is left)
 */

import { CELL_TOO_STEEP, CELL_WATER, MIN_HEIGHT_ABOVE_WATER } from '../navigation.js';

function clamp01(v) {
  if (!Number.isFinite(v)) return 0;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function wrapAngle(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

const LEFT_ANGLES_RAD = [0.36, 0.70, 1.08]; // ~21, 40, 62 deg left (+heading)
const RIGHT_ANGLES_RAD = [-0.36, -0.70, -1.08]; // ~-21, -40, -62 deg right (-heading)
const FRONT_ANGLES_RAD = [-0.16, 0, 0.16]; // ~-9, 0, +9 deg
const PROBE_DISTS_M = [0.55, 1.05, 1.65, 2.35, 3.2];

function evaluateRayMaxSignal({
  px,
  pz,
  heading,
  anglesRad,
  isFront = false,
  terrain,
  navigation,
  obstacles,
  extraObstacles,
  waterThreshold,
}) {
  let obsSignal = 0;
  let waterSignal = 0;

  const hasObs = obstacles && obstacles.length > 0;
  const hasExtra = extraObstacles && extraObstacles.length > 0;

  for (let aIdx = 0; aIdx < anglesRad.length; aIdx++) {
    const theta = heading + anglesRad[aIdx];
    const dirX = Math.cos(theta);
    const dirZ = -Math.sin(theta);

    for (let dIdx = 0; dIdx < PROBE_DISTS_M.length; dIdx++) {
      const dist = PROBE_DISTS_M[dIdx];
      const sx = px + dirX * dist;
      const sz = pz + dirZ * dist;

      // 1. Navigation grid cell probe (water / cliffs / out-of-bounds)
      if (navigation) {
        const cell = navigation.getCellType(sx, sz);
        if (cell === CELL_WATER) {
          const proxW = clamp01((2.0 - dist) / 1.45);
          if (proxW > waterSignal) waterSignal = proxW;
          const proxShore = clamp01((2.4 - dist) / 1.85) * 0.72;
          if (proxShore > obsSignal) obsSignal = proxShore;
          break;
        }
        if (cell === CELL_TOO_STEEP) {
          const maxSteepRange = isFront ? 1.35 : 2.05;
          if (dist <= maxSteepRange) {
            const scale = isFront ? 0.42 : 0.72;
            const proxS = clamp01((maxSteepRange + 0.15 - dist) / maxSteepRange) * scale;
            if (proxS > obsSignal) obsSignal = proxS;
          }
          break;
        }
      } else if (terrain) {
        const h = terrain.sampleHeight(sx, sz);
        if (!Number.isFinite(h) || h < waterThreshold) {
          const proxW = clamp01((2.0 - dist) / 1.45);
          if (proxW > waterSignal) waterSignal = proxW;
          const proxShore = clamp01((2.4 - dist) / 1.85) * 0.72;
          if (proxShore > obsSignal) obsSignal = proxShore;
          break;
        }
      }

      // 2. Placement & dynamic obstacle clearance checks
      let minGap = Infinity;
      if (hasObs) {
        for (let i = 0; i < obstacles.length; i++) {
          const o = obstacles[i];
          const clear = (o.radius ?? 0.5) + 0.35;
          const d = Math.hypot(sx - o.x, sz - o.z) - clear;
          if (d < minGap) minGap = d;
        }
      }
      if (hasExtra) {
        for (let i = 0; i < extraObstacles.length; i++) {
          const o = extraObstacles[i];
          let d;
          if (o.halfX > 0 && o.halfZ > 0) {
            const yaw = o.rotY ?? 0;
            const c = Math.cos(yaw);
            const s = Math.sin(yaw);
            const dx = sx - o.x;
            const dz = sz - o.z;
            const lx = Math.abs(dx * c + dz * s) - (o.halfX + 0.35);
            const lz = Math.abs(-dx * s + dz * c) - (o.halfZ + 0.35);
            const ox = Math.max(lx, 0);
            const oz = Math.max(lz, 0);
            d = Math.hypot(ox, oz) + Math.min(Math.max(lx, lz), 0);
          } else {
            const clear = (o.radius ?? 0.5) + 0.35;
            d = Math.hypot(sx - o.x, sz - o.z) - clear;
          }
          if (d < minGap) minGap = d;
        }
      }
      if (minGap <= 0.08) {
        const obsRange = isFront ? 2.1 : 2.8;
        const proxO = clamp01((obsRange - dist) / (obsRange - 0.3)) * (isFront ? 0.68 : 0.9);
        if (proxO > obsSignal) obsSignal = proxO;
        break;
      }
    }
  }

  return { obsSignal, waterSignal };
}

/**
 * Compute all 11 normalized [0..1] sensor channels consumed by the LIF brain runtime.
 */
export function computeCreatureSensors({
  telemetry,
  terrain,
  navigation = null,
  obstacles = [],
  extraObstacles = [],
  waypoint = null,
  finalGoal = null,
  pausing = false,
}) {
  const px = telemetry?.position?.x ?? 0;
  const pz = telemetry?.position?.z ?? 0;
  const heading = telemetry?.heading ?? 0;
  const speed = telemetry?.speed ?? 0;
  const turnRate = telemetry?.turnRate ?? 0;
  const slopeDeg = telemetry?.slopeDeg ?? 0;
  const waterThreshold = (terrain?.waterLevel ?? 0) + MIN_HEIGHT_ABOVE_WATER;

  const leftProbe = evaluateRayMaxSignal({
    px,
    pz,
    heading,
    anglesRad: LEFT_ANGLES_RAD,
    isFront: false,
    terrain,
    navigation,
    obstacles,
    extraObstacles,
    waterThreshold,
  });
  const rightProbe = evaluateRayMaxSignal({
    px,
    pz,
    heading,
    anglesRad: RIGHT_ANGLES_RAD,
    isFront: false,
    terrain,
    navigation,
    obstacles,
    extraObstacles,
    waterThreshold,
  });
  const frontProbe = evaluateRayMaxSignal({
    px,
    pz,
    heading,
    anglesRad: FRONT_ANGLES_RAD,
    isFront: true,
    terrain,
    navigation,
    obstacles,
    extraObstacles,
    waterThreshold,
  });

  // Slope ahead (1.2 m & 2.4 m forward)
  let slopeAheadDeg = slopeDeg;
  if (terrain && typeof terrain.slopeDegreesAt === 'function') {
    const fx = Math.cos(heading);
    const fz = -Math.sin(heading);
    const s1 = terrain.slopeDegreesAt(px + fx * 1.2, pz + fz * 1.2);
    const s2 = terrain.slopeDegreesAt(px + fx * 2.4, pz + fz * 2.4);
    slopeAheadDeg = Math.max(slopeDeg, s1 * 0.9, s2 * 0.85);
  }
  // Gentle & scramble slopes (<= 40 deg) stay quiet so hill climbs succeed; steeper cliffs engage braking
  const slopeAhead = clamp01((slopeAheadDeg - 40.5) / 14.0);

  // Fire waterNear warning when water is directly ahead
  const waterNear = clamp01(frontProbe.waterSignal);

  // Goal bearing & proximity
  let goalBearingL = 0;
  let goalBearingR = 0;
  let goalProximity = 0;
  let goalAngleRad = 0;
  let goalDistM = 0;

  if (pausing) {
    goalProximity = 0.88;
  } else if (waypoint) {
    const dx = waypoint.x - px;
    const dz = waypoint.z - pz;
    const wpDist = Math.hypot(dx, dz);
    const finalDist = finalGoal ? Math.hypot(finalGoal.x - px, finalGoal.z - pz) : wpDist;
    goalDistM = finalDist;

    if (wpDist > 0.05) {
      const targetHeading = Math.atan2(-dz, dx);
      const err = wrapAngle(targetHeading - heading);
      goalAngleRad = err;

      // Gentle final deceleration inside 1.7 m without stalling before the 1.25 m arrival radius
      const approachProx = finalDist < 1.7 ? clamp01((1.7 - finalDist) / 1.3) * 0.22 : 0;
      goalProximity = approachProx;

      // Bilateral baseline stays above LIF firing threshold for smooth proportional steering,
      // dropping forward bias only on sharp (>65 deg) reorientation turns while keeping turn drive strong
      const absErr = Math.abs(err);
      const alignBase = absErr > 1.15 ? 0.16 : 0.56 * Math.cos(absErr * 0.42);
      const steerBoost = clamp01(absErr / 1.45) * (absErr > 1.0 ? 0.62 : 0.44);
      const oppRetention = clamp01(1.0 - absErr / 2.2);

      if (err >= 0) {
        // Goal to the LEFT (+heading)
        goalBearingL = clamp01(alignBase + steerBoost);
        goalBearingR = clamp01(alignBase * oppRetention);
      } else {
        // Goal to the RIGHT (-heading)
        goalBearingR = clamp01(alignBase + steerBoost);
        goalBearingL = clamp01(alignBase * oppRetention);
      }

      // Break deadlocks only when a lateral obstacle sits strictly closer on the goal side than opposite side
      if (leftProbe.obsSignal > 0.32 && leftProbe.obsSignal > rightProbe.obsSignal + 0.15 && err > 0) {
        goalBearingL *= clamp01(1.0 - leftProbe.obsSignal * 0.72);
      }
      if (rightProbe.obsSignal > 0.32 && rightProbe.obsSignal > leftProbe.obsSignal + 0.15 && err < 0) {
        goalBearingR *= clamp01(1.0 - rightProbe.obsSignal * 0.72);
      }
    } else {
      goalProximity = 0.85;
    }
  }

  // Feedback channels from body/gait telemetry
  const fbSpeed = clamp01(speed / 1.6);
  const fbTurn = clamp01(Math.abs(turnRate) / 2.0);
  const fbStance = clamp01(
    Math.max(0, slopeDeg - 34) / 25 + (telemetry?.blocked ? 0.42 : 0)
  );

  return {
    sensors: {
      obstacleL: clamp01(leftProbe.obsSignal),
      obstacleR: clamp01(rightProbe.obsSignal),
      obstacleFront: clamp01(frontProbe.obsSignal),
      slopeAhead,
      waterNear,
      goalBearingL,
      goalBearingR,
      goalProximity,
      fbSpeed,
      fbTurn,
      fbStance,
    },
    meta: {
      goalAngleRad: Number(goalAngleRad.toFixed(3)),
      goalDistM: Number(goalDistM.toFixed(2)),
      slopeAheadDeg: Number(slopeAheadDeg.toFixed(1)),
    },
  };
}

/**
 * Rare last-resort safety reflex preventing step into water or impassable cliffs/obstacles
 * if the LIF network drives straight into a hard hazard. Logged explicitly as RULE.
 */
export function evaluateSafetyReflex({
  telemetry,
  terrain,
  navigation,
  allowScramble = true,
  preferredTurnDir = 0,
}) {
  if (!telemetry || !terrain) {
    return { triggered: false, reason: null, command: null };
  }
  const px = telemetry.position.x;
  const pz = telemetry.position.z;
  const heading = telemetry.heading;
  const fwdX = Math.cos(heading);
  const fwdZ = -Math.sin(heading);

  const probeD = telemetry.blocked ? 0.45 : Math.max(0.45, (telemetry.speed || 0.4) * 0.42);
  const aheadX = px + fwdX * probeD;
  const aheadZ = pz + fwdZ * probeD;

  const hAhead = terrain.sampleHeight(aheadX, aheadZ);
  const waterFloor = (terrain.waterLevel ?? 0) + MIN_HEIGHT_ABOVE_WATER;
  const aheadIsWater = !Number.isFinite(hAhead) || hAhead < waterFloor;

  const isCellSafe = (tx, tz) => {
    const h = terrain.sampleHeight(tx, tz);
    if (!Number.isFinite(h) || h < waterFloor) return false;
    if (!navigation) return true;
    return typeof navigation.isTraversable === 'function'
      ? navigation.isTraversable(tx, tz, { allowScramble })
      : navigation.isWalkable(tx, tz);
  };

  const navOk = isCellSafe(aheadX, aheadZ);
  const blockedEdge = Boolean(telemetry.blocked);

  if (!aheadIsWater && navOk && !blockedEdge) {
    return { triggered: false, reason: null, command: null };
  }

  // Score left vs right recovery exit directions at near (0.6 m) and medium (1.25 m) probe radii
  const scoreAngle = (offsetRad) => {
    const th = heading + offsetRad;
    const dx = Math.cos(th);
    const dz = -Math.sin(th);
    const nearOk = isCellSafe(px + dx * 0.55, pz + dz * 0.55);
    const midOk = isCellSafe(px + dx * 1.15, pz + dz * 1.15);
    return (nearOk ? 2 : 0) + (midOk && nearOk ? 1 : 0);
  };

  let turnDir = preferredTurnDir === 1 || preferredTurnDir === -1 ? preferredTurnDir : 0;
  if (turnDir === 0) {
    let leftScore = 0;
    let rightScore = 0;
    const probeOffsets = [0.85, 1.55, 2.25];
    for (let i = 0; i < probeOffsets.length; i++) {
      const w = 1 - i * 0.25;
      leftScore += scoreAngle(probeOffsets[i]) * w;
      rightScore += scoreAngle(-probeOffsets[i]) * w;
    }
    turnDir = rightScore > leftScore + 0.05 ? -1 : 1;
  }

  const anyExitOk =
    scoreAngle(0.85) > 0 ||
    scoreAngle(-0.85) > 0 ||
    scoreAngle(1.55) > 0 ||
    scoreAngle(-1.55) > 0;

  const reason = aheadIsWater
    ? 'shoreline water boundary'
    : telemetry.blockedReason || 'untraversable cliff/obstacle';

  return {
    triggered: true,
    reason,
    turnDir,
    command: {
      speed: 0,
      turnRate: clamp(turnDir * 1.75, -2.0, 2.0),
      stop: aheadIsWater && !anyExitOk,
    },
  };
}
