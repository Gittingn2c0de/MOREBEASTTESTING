/**
 * Pure closed-loop roaming coordinator connecting B2c CuriosityGoalPlanner,
 * B5a 11-channel sensors, LIF brain runtime outputs, rule-based fallback,
 * rare safety reflex logging (RULE), and stuck/distance/safety metrics.
 * Zero Three.js and zero DOM dependencies.
 */

import { computeCreatureSensors, evaluateSafetyReflex } from './sensors.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function wrapAngle(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function createNeuralWalker({
  terrain,
  placement,
  goalPlanner,
  controller,
  physics = null,
  onReflex = null,
}) {
  let summitPauseRemaining = 0;
  let stuckTimer = 0;
  let maxStuckSec = 0;
  let blockSpinTimer = 0;
  let simTimeSec = 0;
  let distanceM = 0;
  let goalsReached = 0;
  let reflexCount = 0;
  let reflexCooldownSec = 0;
  let activeReflexTurnDir = 0;
  let activeReflexLatchTimer = 0;
  let unwalkableEntered = 0;
  let nanCount = 0;
  let extraObstacles = [];

  let prevPos = {
    x: controller.getTelemetry().position.x,
    z: controller.getTelemetry().position.z,
  };
  let lastSensors = computeCreatureSensors({
    telemetry: controller.getTelemetry(),
    terrain,
    navigation: placement.navigation,
    obstacles: placement.objects,
    extraObstacles,
  }).sensors;
  let lastSensorMeta = { goalAngleRad: 0, goalDistM: 0, slopeAheadDeg: 0 };

  function reset() {
    summitPauseRemaining = 0;
    stuckTimer = 0;
    maxStuckSec = 0;
    blockSpinTimer = 0;
    simTimeSec = 0;
    distanceM = 0;
    goalsReached = 0;
    reflexCount = 0;
    reflexCooldownSec = 0;
    activeReflexTurnDir = 0;
    activeReflexLatchTimer = 0;
    unwalkableEntered = 0;
    nanCount = 0;
    const t = controller.getTelemetry();
    prevPos = { x: t.position.x, z: t.position.z };
  }

  function setExtraObstacles(list) {
    extraObstacles = Array.isArray(list) ? list : [];
  }

  function advanceGoalState(dt) {
    const state = controller.getTelemetry();
    goalPlanner.visitTracker.recordVisit(state.position.x, state.position.z);

    if (summitPauseRemaining > 0) {
      summitPauseRemaining = Math.max(0, summitPauseRemaining - dt);
      if (summitPauseRemaining <= 0) {
        goalPlanner.pickNextGoal(state.position);
      }
    }

    let path = goalPlanner.getActivePath();
    let wpIdx = goalPlanner.getActiveWaypointIndex();
    if (!path || path.length === 0) {
      goalPlanner.pickNextGoal(state.position);
      path = goalPlanner.getActivePath();
      wpIdx = goalPlanner.getActiveWaypointIndex();
    }

    if (summitPauseRemaining <= 0 && path.length > 0) {
      const wp = path[wpIdx] ?? path[path.length - 1];
      const dist = Math.hypot(wp.x - state.position.x, wp.z - state.position.z);
      if (dist < 1.25) {
        if (wpIdx < path.length - 1) {
          goalPlanner.setActiveWaypointIndex(wpIdx + 1);
        } else {
          const activeGoal = goalPlanner.getActiveGoal();
          goalPlanner.markGoalArrived(activeGoal);
          goalsReached++;
          if (activeGoal?.pauseOnArriveSec > 0) {
            summitPauseRemaining = activeGoal.pauseOnArriveSec;
          } else {
            goalPlanner.pickNextGoal(state.position);
          }
        }
        stuckTimer = 0;
      }
    }

    const activeGoal = goalPlanner.getActiveGoal();
    const curPath = goalPlanner.getActivePath();
    const curIdx = goalPlanner.getActiveWaypointIndex();
    const curWaypoint = curPath[curIdx] ?? curPath[curPath.length - 1] ?? activeGoal;
    return { state, activeGoal, curWaypoint };
  }

  /**
   * Build live 11-channel sensors and apply command from either 'neural', 'rule-based', or 'off'.
   */
  function applyStep(dt, { mode = 'neural', neuralOutput = null, overrideCommand = null, lesionedForward = false } = {}) {
    simTimeSec += dt;
    if (reflexCooldownSec > 0) {
      reflexCooldownSec = Math.max(0, reflexCooldownSec - dt);
    }
    if (activeReflexLatchTimer > 0) {
      activeReflexLatchTimer = Math.max(0, activeReflexLatchTimer - dt);
      if (activeReflexLatchTimer <= 0) activeReflexTurnDir = 0;
    }

    const { state, activeGoal, curWaypoint } = advanceGoalState(dt);

    // Track distance, NaNs, unwalkable violations, and stuck duration
    const stepMoved = Math.hypot(state.position.x - prevPos.x, state.position.z - prevPos.z);
    if (Number.isFinite(stepMoved)) {
      distanceM += stepMoved;
    } else {
      nanCount++;
    }
    prevPos = { x: state.position.x, z: state.position.z };

    if (!Number.isFinite(state.position.x) || !Number.isFinite(state.position.y) || !Number.isFinite(state.position.z)) {
      nanCount++;
    }
    if (placement?.navigation && !placement.navigation.isTraversable(state.position.x, state.position.z, { allowScramble: true })) {
      unwalkableEntered++;
    }

    const mergedExtra = extraObstacles.slice();
    if (physics && typeof physics.getDynamicObstacleFootprints === 'function') {
      const fps = physics.getDynamicObstacleFootprints();
      for (let i = 0; i < fps.length; i++) mergedExtra.push(fps[i]);
    }

    const sensorPack = computeCreatureSensors({
      telemetry: state,
      terrain,
      navigation: placement.navigation,
      obstacles: placement.objects,
      extraObstacles: mergedExtra,
      waypoint: curWaypoint,
      finalGoal: activeGoal,
      pausing: summitPauseRemaining > 0,
    });
    lastSensors = sensorPack.sensors;
    lastSensorMeta = sensorPack.meta;

    if (overrideCommand) {
      controller.setCommand(overrideCommand);
      return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: overrideCommand };
    }

    if (mode === 'off') {
      const offCmd = { speed: 0, turnRate: 0, stop: true, scramble: false };
      controller.setCommand(offCmd);
      return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: offCmd };
    }

    if (summitPauseRemaining > 0) {
      stuckTimer = 0;
      const pauseCmd = { speed: 0, turnRate: 0, stop: false, scramble: false };
      controller.setCommand(pauseCmd);
      return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: pauseCmd };
    }

    if (mode === 'rule-based') {
      if (!curWaypoint) {
        const stopCmd = { speed: 0, turnRate: 0, stop: true };
        controller.setCommand(stopCmd);
        return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: stopCmd };
      }
      const gdx = curWaypoint.x - state.position.x;
      const gdz = curWaypoint.z - state.position.z;
      const targetHeading = Math.atan2(-gdz, gdx);
      const err = wrapAngle(targetHeading - state.heading);

      if (state.blocked) {
        stuckTimer += dt;
        if (stuckTimer > maxStuckSec) maxStuckSec = stuckTimer;
        if (stuckTimer > 1.2) {
          stuckTimer = 0;
          goalPlanner.pickNextGoal(state.position);
        }
        const blkCmd = { speed: 0, turnRate: err >= 0 ? 1.65 : -1.65, stop: false };
        controller.setCommand(blkCmd);
        return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: blkCmd };
      }

      if (state.speed < 0.05) {
        stuckTimer += dt;
        if (stuckTimer > maxStuckSec) maxStuckSec = stuckTimer;
        if (stuckTimer > 3.0) {
          stuckTimer = 0;
          goalPlanner.pickNextGoal(state.position);
        }
      } else {
        stuckTimer = 0;
      }

      const turnRate = clamp(err * 2.6, -1.85, 1.85);
      const desiredSpeed = Math.abs(err) > 0.36 ? 0 : clamp(1.25 * Math.pow(Math.cos(err), 2), 0.4, 1.25);
      const cmd = { speed: desiredSpeed, turnRate, stop: false };
      controller.setCommand(cmd);
      return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: cmd };
    }

    // Neural steering mode
    const reflex = evaluateSafetyReflex({
      telemetry: state,
      terrain,
      navigation: placement.navigation,
      allowScramble: true,
      preferredTurnDir: activeReflexTurnDir,
    });

    if (reflex.triggered) {
      activeReflexTurnDir = reflex.turnDir || activeReflexTurnDir || 1;
      activeReflexLatchTimer = 0.85;
      if (reflexCooldownSec <= 0) {
        reflexCount++;
        reflexCooldownSec = 1.6;
        if (typeof onReflex === 'function') {
          onReflex(reflex.reason, getStats());
        }
      }
      blockSpinTimer += dt;
      if (blockSpinTimer > 1.8) {
        blockSpinTimer = 0;
        goalPlanner.pickNextGoal(state.position);
      }
      controller.setCommand({ ...reflex.command, scramble: state.slopeDeg > 30 });
      return {
        sensors: lastSensors,
        meta: lastSensorMeta,
        reflex: true,
        reflexReason: reflex.reason,
        command: reflex.command,
      };
    }

    blockSpinTimer = 0;
    const out = neuralOutput || { speed: 0, turnRate: 0, stop: false };
    if (!lesionedForward && (state.speed < 0.05 || state.blocked)) {
      stuckTimer += dt;
      if (stuckTimer > maxStuckSec) maxStuckSec = stuckTimer;
      if (stuckTimer > 4.5) {
        stuckTimer = 0;
        goalPlanner.pickNextGoal(state.position);
      }
    } else {
      stuckTimer = 0;
    }

    const turningAway = Boolean(out.stop) && Math.abs(lastSensorMeta.goalAngleRad ?? 0) > 0.45;
    const cmd = {
      speed: out.stop ? 0 : clamp(out.speed ?? 0, 0, 1.6),
      turnRate: clamp(out.turnRate ?? 0, -2.0, 2.0),
      stop: Boolean(out.stop) && !turningAway,
      scramble: state.slopeDeg > 30 || Boolean(activeGoal?.requiresScramble && lastSensorMeta.slopeAheadDeg > 28),
    };
    controller.setCommand(cmd);
    return { sensors: lastSensors, meta: lastSensorMeta, reflex: false, command: cmd };
  }

  function getStats() {
    const simMinutes = simTimeSec / 60.0;
    const reflexesPerMin = simMinutes > 0.02 ? reflexCount / simMinutes : 0;
    return {
      simTimeSec: Number(simTimeSec.toFixed(2)),
      simMinutes: Number(simMinutes.toFixed(2)),
      distanceM: Number(distanceM.toFixed(2)),
      goalsReached,
      reflexCount,
      reflexesPerMin: Number(reflexesPerMin.toFixed(2)),
      maxStuckSec: Number(maxStuckSec.toFixed(2)),
      unwalkableEntered,
      nanCount,
      summitPauseRemaining: Number(summitPauseRemaining.toFixed(2)),
    };
  }

  return {
    applyStep,
    reset,
    setExtraObstacles,
    getStats,
    getLastSensors: () => ({ ...lastSensors }),
    getLastMeta: () => ({ ...lastSensorMeta }),
  };
}
