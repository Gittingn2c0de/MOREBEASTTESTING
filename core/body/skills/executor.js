/**
 * Kinematic Skill Executor driving createCreatureController via gait commands,
 * smooth posture overlays, and ballistic flight trajectories.
 * Pure engine module — zero Three.js or DOM imports.
 */

import { createRng } from '../../noise.js';
import {
  SKILL_CATALOG,
  clamp,
  wrapAngle,
  smoothstep,
  bearingDegBetween,
  getNamedLandmarks,
  resolveTargetSpec,
  sanitizeSkillArgs,
} from './skills.js';
import { validatePoseSkill, evaluatePoseKeyframes } from './poseValidator.js';

export function createSkillExecutor({
  controller,
  terrain,
  placement,
  summits = [],
  seed = '41827',
  visitTracker = null,
  onEvent = null,
}) {
  const rng = createRng(`${seed}:c1_skills`);
  const nav = placement?.navigation;

  let activeSkill = null;
  let planQueue = [];
  let postureState = 'standing'; // 'standing' | 'crouched' | 'sitting'
  let lastOutcomes = []; // max 5
  let lastInterruption = null;

  // Quick instant acknowledgement glance overlay (sub-400ms felt aliveness)
  let attentionOverlay = null; // { targetHeading, remainingSec, durationSec }

  function emit(type, payload) {
    if (typeof onEvent === 'function') {
      onEvent({ type, ...payload });
    }
  }

  function getLandmarks() {
    return getNamedLandmarks(terrain, placement, summits);
  }

  function recordOutcome(entry) {
    lastOutcomes.push(entry);
    if (lastOutcomes.length > 5) {
      lastOutcomes = lastOutcomes.slice(lastOutcomes.length - 5);
    }
  }

  function clearMotionOverrides() {
    controller.setAirbornePose({ active: false });
    controller.setPostureOverlay(null);
    controller.setCommand({ speed: 0, turnRate: 0, stop: false, scramble: false });
  }

  function buildTargetContext(overseerPos = null) {
    return {
      terrain,
      placement,
      landmarks: getLandmarks(),
      overseerPos,
    };
  }

  /**
   * Resolve obstacle/landmark perimeter approach point if destination is a landmark object.
   */
  function resolveWalkDestination(args, allowScramble, overseerPos = null) {
    const state = controller.getTelemetry();
    const res = resolveTargetSpec(args, state, buildTargetContext(overseerPos));
    if (!res.ok) return { ok: false, reason: res.reason };

    let gx = res.x;
    let gz = res.z;
    const h = terrain.sampleHeight(gx, gz);
    const slope = terrain.slopeDegreesAt(gx, gz);
    const waterLevel = terrain.waterLevel ?? 0;

    if (res.landmark?.isObstacle && nav) {
      const perimeterPt = nav.findNearestWalkable(gx, gz, (res.landmark.radius ?? 1.5) + 4.0, {
        allowScramble,
      });
      if (!perimeterPt) {
        return { ok: false, reason: 'landmark_unreachable' };
      }
      gx = perimeterPt.x;
      gz = perimeterPt.z;
    } else {
      if (Math.abs(gx) >= terrain.worldSize * 0.49 || Math.abs(gz) >= terrain.worldSize * 0.49) {
        return { ok: false, reason: 'target_out_of_bounds' };
      }
      if (h < waterLevel + 0.4) {
        return { ok: false, reason: 'target_in_water' };
      }
      const slopeCap = allowScramble ? 40 : 30;
      if (slope > slopeCap) {
        return { ok: false, reason: allowScramble ? 'target_too_steep' : 'requires_scramble' };
      }
    }

    if (nav) {
      const startOk = nav.isTraversable(state.position.x, state.position.z, { allowScramble })
        ? { x: state.position.x, z: state.position.z }
        : nav.findNearestWalkable(state.position.x, state.position.z, 8, { allowScramble });
      if (!startOk) return { ok: false, reason: 'start_unwalkable' };

      const goalOk = nav.isTraversable(gx, gz, { allowScramble })
        ? { x: gx, z: gz }
        : res.landmark
          ? nav.findNearestWalkable(gx, gz, 5, { allowScramble })
          : null;
      if (!goalOk) {
        return { ok: false, reason: 'target_unwalkable' };
      }

      const path = nav.findPath(startOk, goalOk, { allowScramble });
      if (!path || path.length === 0) {
        return { ok: false, reason: 'no_path_found' };
      }
      return {
        ok: true,
        goal: goalOk,
        path,
        label: res.label,
        landmark: res.landmark,
      };
    }

    return {
      ok: true,
      goal: { x: gx, z: gz },
      path: [{ x: state.position.x, z: state.position.z }, { x: gx, z: gz }],
      label: res.label,
      landmark: res.landmark,
    };
  }

  /**
   * Validate a skill call and check all preconditions BEFORE starting it.
   */
  function prepareSkill(skillName, rawArgs = {}, options = {}) {
    if (!SKILL_CATALOG[skillName]) {
      return { ok: false, reason: `unknown_skill:${skillName}` };
    }

    const { args, clamped } = sanitizeSkillArgs(skillName, rawArgs);
    const state = controller.getTelemetry();
    const overseerPos = options.overseerPos ?? null;

    switch (skillName) {
      case 'walk_to': {
        let dest = resolveWalkDestination(args, false, overseerPos);
        if (!dest.ok && (dest.reason === 'requires_scramble' || dest.reason === 'no_path_found')) {
          // Only promote to scramble if the user didn't give an obviously wet/cliff spot
          if (dest.reason === 'requires_scramble' || dest.reason === 'no_path_found') {
            dest = resolveWalkDestination(args, true, overseerPos);
          }
        }
        if (!dest.ok) return dest;
        return { ok: true, skill: skillName, args, clamped, data: dest };
      }

      case 'wander': {
        const allowScramble = Boolean(args.allowScramble ?? true);
        const startPt = nav?.isTraversable(state.position.x, state.position.z, { allowScramble })
          ? { x: state.position.x, z: state.position.z }
          : nav?.findNearestWalkable(state.position.x, state.position.z, 10, { allowScramble }) ??
            state.position;
        let goal = null;
        let path = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          const cand = nav
            ? nav.randomReachablePoint(rng, {
                from: startPt,
                minDist: 8,
                maxDist: args.max_dist_m ?? 26,
                allowScramble,
              })
            : {
                x: startPt.x + (rng() - 0.5) * 20,
                z: startPt.z + (rng() - 0.5) * 20,
              };
          if (!cand) continue;
          const p = nav ? nav.findPath(startPt, cand, { allowScramble }) : [startPt, cand];
          if (p && p.length >= 2) {
            goal = cand;
            path = p;
            break;
          }
        }
        if (!goal || !path) {
          return { ok: false, reason: 'no_wander_target' };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: { goal, path, label: 'roam', allowScramble },
        };
      }

      case 'stop':
      case 'wait':
      case 'crouch':
      case 'stand':
      case 'sit_on_ground':
      case 'stretch':
      case 'wave': {
        return { ok: true, skill: skillName, args, clamped, data: {} };
      }

      case 'turn_to':
      case 'look_at':
      case 'point_at': {
        const res = resolveTargetSpec(args, state, buildTargetContext(overseerPos));
        if (!res.ok) return res;
        const targetHeading =
          res.bearingRad !== undefined
            ? res.bearingRad
            : Math.atan2(-(res.z - state.position.z), res.x - state.position.x);
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: { targetX: res.x, targetZ: res.z, targetHeading, label: res.label },
        };
      }

      case 'ascend': {
        const targetSpec = args.landmark ? { landmark: args.landmark } : { landmark: 'summit' };
        let res = resolveTargetSpec(targetSpec, state, buildTargetContext(overseerPos));
        if (!res.ok && summits.length > 0) {
          const bestSummit = summits[0];
          res = {
            ok: true,
            x: bestSummit.x,
            z: bestSummit.z,
            label: bestSummit.id,
            landmark: bestSummit,
          };
        }
        if (!res.ok) return { ok: false, reason: 'no_reachable_summit' };
        const dest = resolveWalkDestination({ x: res.x, z: res.z, speed: args.speed ?? 0.9 }, true, overseerPos);
        if (!dest.ok) return { ok: false, reason: dest.reason || 'summit_unreachable' };
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: { ...dest, label: res.label || 'summit' },
        };
      }

      case 'jump': {
        const dirRad =
          args.dir_deg !== undefined
            ? wrapAngle((Number(args.dir_deg) * Math.PI) / 180)
            : state.heading;
        const dist = clamp(Number(args.distance_m ?? 0.9), 0.4, 1.5);
        const startX = state.position.x;
        const startZ = state.position.z;
        const startGroundH = terrain.sampleHeight(startX, startZ);
        const landX = startX + Math.cos(dirRad) * dist;
        const landZ = startZ - Math.sin(dirRad) * dist;
        const landGroundH = terrain.sampleHeight(landX, landZ);
        const dh = landGroundH - startGroundH;

        if (!Number.isFinite(landGroundH)) {
          return { ok: false, reason: 'landing_out_of_bounds' };
        }
        if (Math.abs(landX) >= terrain.worldSize * 0.49 || Math.abs(landZ) >= terrain.worldSize * 0.49) {
          return { ok: false, reason: 'landing_out_of_bounds' };
        }
        const walkable = nav
          ? nav.isTraversable(landX, landZ, { allowScramble: true })
          : controller.isWalkable(landX, landZ, true);
        if (!walkable) {
          const midH = terrain.sampleHeight(landX, landZ);
          if (midH < (terrain.waterLevel ?? 0) + 0.4) {
            return { ok: false, reason: 'landing_in_water' };
          }
          return { ok: false, reason: 'landing_unwalkable' };
        }
        // Check midpoint for obstacles (allow jumping over low dips/rough spots if ends are clear & not hitting obstacle)
        const midX = (startX + landX) * 0.5;
        const midZ = (startZ + landZ) * 0.5;
        for (const o of placement?.objects || []) {
          const r = (o.radius ?? 0) + 0.45;
          if (Math.hypot(midX - o.x, midZ - o.z) < r || Math.hypot(landX - o.x, landZ - o.z) < r) {
            return { ok: false, reason: 'landing_blocked_by_obstacle' };
          }
        }
        if (Math.abs(dh) > 0.6) {
          return {
            ok: false,
            reason: dh > 0.6 ? 'landing_too_high' : 'landing_too_low',
            detail: `dh=${dh.toFixed(2)}m exceeds 0.6m limit`,
          };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            dirRad,
            dist,
            startX,
            startZ,
            startGroundH,
            landX,
            landZ,
            landGroundH,
            dh,
          },
        };
      }

      case 'pose': {
        const val = validatePoseSkill(args, controller.solver);
        if (!val.ok) {
          return { ok: false, reason: val.reason, detail: val.detail };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped: clamped.concat(val.clampCount > 0 ? [`pose_joints(${val.clampCount})`] : []),
          data: val,
        };
      }

      default:
        return { ok: false, reason: `unhandled_skill:${skillName}` };
    }
  }

  function finishActiveSkill(status, reason, measured = {}) {
    if (!activeSkill) return null;
    clearMotionOverrides();
    const outcome = {
      skill: activeSkill.name,
      args: activeSkill.args,
      status,
      reason: reason || null,
      durationSec: Number(activeSkill.elapsed.toFixed(2)),
      measured,
    };
    activeSkill = null;
    recordOutcome(outcome);
    emit('skill_end', outcome);
    return outcome;
  }

  function interruptActive(reason = 'plan') {
    if (!activeSkill) return null;
    lastInterruption = reason;
    const state = controller.getTelemetry();
    const dist = Math.hypot(
      state.position.x - activeSkill.startPos.x,
      state.position.z - activeSkill.startPos.z
    );
    return finishActiveSkill('interrupted', reason, {
      distanceTravelled: Number(dist.toFixed(2)),
    });
  }

  function startPrepared(prep) {
    if (activeSkill) {
      interruptActive('plan');
    }

    const state = controller.getTelemetry();
    // If transitioning from crouch or sitting into locomotion/jump/stand/stretch/pose, clear overlay smoothly via gait transition
    if (
      postureState !== 'standing' &&
      ['walk_to', 'wander', 'ascend', 'jump', 'turn_to', 'stand'].includes(prep.skill)
    ) {
      postureState = 'standing';
      controller.setPostureOverlay(null);
    }

    activeSkill = {
      name: prep.skill,
      args: prep.args,
      data: prep.data,
      elapsed: 0,
      startPos: { x: state.position.x, y: state.position.y, z: state.position.z },
      startHeading: state.heading,
      wpIndex: prep.data?.path && prep.data.path.length > 1 ? 1 : 0,
      blockedTimer: 0,
      stuckTimer: 0,
      replans: 0,
      jumpPhase: 'anticipate', // 'anticipate' | 'flight' | 'absorb'
      jumpPhaseTime: 0,
      launchPos: null,
    };

    emit('skill_start', {
      skill: prep.skill,
      args: prep.args,
      clamped: prep.clamped,
      label: prep.data?.label ?? null,
    });
    return activeSkill;
  }

  function startSkill(skillName, args = {}, options = {}) {
    const prep = prepareSkill(skillName, args, options);
    if (!prep.ok) {
      const failOutcome = {
        skill: skillName,
        args,
        status: 'failed',
        reason: prep.reason,
        detail: prep.detail || null,
        durationSec: 0,
        measured: {},
      };
      recordOutcome(failOutcome);
      emit('skill_failed', failOutcome);
      return { ok: false, outcome: failOutcome };
    }
    startPrepared(prep);
    return { ok: true, skill: activeSkill };
  }

  /**
   * Queue a validated multi-skill plan (`[{ skill, args }]`).
   */
  function setPlan(planItems = [], options = {}) {
    if (!Array.isArray(planItems)) return { queued: 0, rejected: [] };
    if (options.interrupt !== false && activeSkill) {
      interruptActive(options.interruptReason || 'plan');
    }
    planQueue = planItems.map((p) => ({
      skill: p.skill,
      args: p.args || {},
      options,
    }));
    const rejected = [];
    // Advance immediately onto first valid skill
    while (!activeSkill && planQueue.length > 0) {
      const next = planQueue.shift();
      const res = startSkill(next.skill, next.args, next.options);
      if (!res.ok) {
        rejected.push(res.outcome);
      }
    }
    return { queued: (activeSkill ? 1 : 0) + planQueue.length, rejected };
  }

  /**
   * Sub-400ms felt-aliveness reaction to overseer speech, new object, or hand event:
   * triggers head/spine glance + brief locomotion pause while keeping queue intact or before model reply.
   */
  function triggerAttentionCue(targetPosOrBearing, durationSec = 0.7) {
    const state = controller.getTelemetry();
    let targetHeading = state.heading;
    if (typeof targetPosOrBearing === 'number' && Number.isFinite(targetPosOrBearing)) {
      targetHeading = wrapAngle((targetPosOrBearing * Math.PI) / 180);
    } else if (targetPosOrBearing && Number.isFinite(targetPosOrBearing.x) && Number.isFinite(targetPosOrBearing.z)) {
      targetHeading = Math.atan2(-(targetPosOrBearing.z - state.position.z), targetPosOrBearing.x - state.position.x);
    }
    attentionOverlay = {
      targetHeading,
      remainingSec: clamp(durationSec, 0.25, 2.5),
      durationSec: clamp(durationSec, 0.25, 2.5),
    };
  }

  function applyAttentionStep(dt) {
    if (!attentionOverlay) return false;
    attentionOverlay.remainingSec -= dt;
    if (attentionOverlay.remainingSec <= 0) {
      attentionOverlay = null;
      if (!activeSkill) controller.setPostureOverlay(null);
      return false;
    }
    const state = controller.getTelemetry();
    const rel = wrapAngle(attentionOverlay.targetHeading - state.heading);
    const neckYaw = clamp(rel * 0.65, -0.28, 0.28);
    const spineYaw = clamp(rel - neckYaw, -0.24, 0.24);
    const env = Math.sin(
      Math.PI * clamp(1 - attentionOverlay.remainingSec / attentionOverlay.durationSec, 0, 1)
    );
    if (!activeSkill || ['wander', 'walk_to', 'wait', 'stop'].includes(activeSkill.name)) {
      controller.setPostureOverlay({
        upperJoints: {
          T1_head_neck_AR: neckYaw * env,
          T12_L1_AR: spineYaw * env,
          T1_head_neck_FE: -0.08 * env,
        },
      });
    }
    return true;
  }

  function stepPathFollowing(dt, speed, allowScramble, targetEndState = 'done') {
    const sk = activeSkill;
    const state = controller.getTelemetry();
    const path = sk.data.path;
    if (visitTracker) {
      visitTracker.recordVisit(state.position.x, state.position.z);
    }

    const goal = path[sk.wpIndex] ?? path[path.length - 1];
    const dist = Math.hypot(goal.x - state.position.x, goal.z - state.position.z);

    if (dist < 1.05) {
      if (sk.wpIndex < path.length - 1) {
        sk.wpIndex++;
      } else {
        const finalDist = Math.hypot(
          sk.data.goal.x - state.position.x,
          sk.data.goal.z - state.position.z
        );
        const travelled = Math.hypot(
          state.position.x - sk.startPos.x,
          state.position.z - sk.startPos.z
        );
        finishActiveSkill(targetEndState, null, {
          finalErrorM: Number(finalDist.toFixed(3)),
          distanceTravelledM: Number(travelled.toFixed(2)),
          elevationM: Number(state.groundY.toFixed(2)),
        });
        return;
      }
    }

    const curGoal = path[sk.wpIndex] ?? path[path.length - 1];
    const targetHeading = Math.atan2(-(curGoal.z - state.position.z), curGoal.x - state.position.x);
    const err = wrapAngle(targetHeading - state.heading);

    if (state.blocked) {
      sk.blockedTimer += dt;
      if (sk.blockedTimer > 1.2 && sk.replans < 2 && nav) {
        sk.replans++;
        sk.blockedTimer = 0;
        const startOk = nav.findNearestWalkable(state.position.x, state.position.z, 4, {
          allowScramble,
        });
        const newPath = startOk
          ? nav.findPath(startOk, sk.data.goal, { allowScramble })
          : null;
        if (newPath && newPath.length >= 2) {
          sk.data.path = newPath;
          sk.wpIndex = 1;
        } else {
          finishActiveSkill('interrupted', state.blockedReason || 'blocked', {
            distanceTravelledM: Number(
              Math.hypot(state.position.x - sk.startPos.x, state.position.z - sk.startPos.z).toFixed(2)
            ),
          });
          return;
        }
      } else if (sk.blockedTimer > 2.2) {
        finishActiveSkill('interrupted', state.blockedReason || 'blocked', {
          distanceTravelledM: Number(
            Math.hypot(state.position.x - sk.startPos.x, state.position.z - sk.startPos.z).toFixed(2)
          ),
        });
        return;
      }
      controller.setCommand({
        speed: 0,
        turnRate: err >= 0 ? 1.5 : -1.5,
        stop: false,
        scramble: allowScramble,
      });
      return;
    } else {
      sk.blockedTimer = 0;
    }

    if (state.speed < 0.05) {
      sk.stuckTimer += dt;
      if (sk.stuckTimer > 4.5) {
        finishActiveSkill('failed', 'stalled', {
          distanceTravelledM: Number(
            Math.hypot(state.position.x - sk.startPos.x, state.position.z - sk.startPos.z).toFixed(2)
          ),
        });
        return;
      }
    } else {
      sk.stuckTimer = 0;
    }

    const turnRate = clamp(err * 2.5, -1.85, 1.85);
    const remainingTotal = Math.hypot(
      sk.data.goal.x - state.position.x,
      sk.data.goal.z - state.position.z
    );
    const slowdown = remainingTotal < 2.2 ? clamp(remainingTotal / 2.2, 0.45, 1.0) : 1.0;
    const desiredSpeed =
      Math.abs(err) > 0.42
        ? 0
        : clamp(speed * Math.pow(Math.cos(err), 2) * slowdown, 0.4, allowScramble && state.scrambling ? 0.6 : 1.6);

    controller.setCommand({
      speed: desiredSpeed,
      turnRate,
      stop: false,
      scramble: allowScramble,
    });
  }

  function stepActiveSkill(dt) {
    const sk = activeSkill;
    if (!sk) return;
    sk.elapsed += dt;
    const state = controller.getTelemetry();

    switch (sk.name) {
      case 'walk_to':
      case 'wander': {
        stepPathFollowing(dt, sk.args.speed ?? 1.0, sk.data.allowScramble ?? true);
        break;
      }

      case 'ascend': {
        stepPathFollowing(dt, sk.args.speed ?? 0.9, true);
        break;
      }

      case 'stop': {
        controller.setCommand({ speed: 0, turnRate: 0, stop: true, scramble: false });
        if (state.speed <= 0.02 || sk.elapsed >= 1.8) {
          const slideDist = Math.hypot(
            state.position.x - sk.startPos.x,
            state.position.z - sk.startPos.z
          );
          finishActiveSkill('done', null, {
            finalSpeed: Number(state.speed.toFixed(3)),
            stoppingDistanceM: Number(slideDist.toFixed(2)),
          });
        }
        break;
      }

      case 'wait': {
        const dur = sk.args.seconds ?? 3;
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, { waitedSec: Number(sk.elapsed.toFixed(2)) });
        }
        break;
      }

      case 'turn_to': {
        const err = wrapAngle(sk.data.targetHeading - state.heading);
        if (Math.abs(err) < 0.06 || sk.elapsed >= 3.2) {
          controller.setCommand({ speed: 0, turnRate: 0, stop: false });
          finishActiveSkill('done', null, {
            headingErrorDeg: Number(((Math.abs(err) * 180) / Math.PI).toFixed(1)),
          });
          return;
        }
        controller.setCommand({
          speed: 0,
          turnRate: clamp(err * 3.0, -1.85, 1.85),
          stop: false,
        });
        break;
      }

      case 'look_at': {
        const dur = sk.args.seconds ?? 2.2;
        const tIn = smoothstep(0, 0.35, sk.elapsed);
        const tOut = 1 - smoothstep(dur - 0.35, dur, sk.elapsed);
        const w = Math.min(tIn, tOut);
        const rel = wrapAngle(sk.data.targetHeading - state.heading);
        const neckYaw = clamp(rel * 0.65, -0.28, 0.28);
        const spineYaw = clamp(rel - neckYaw, -0.26, 0.26);
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        controller.setPostureOverlay({
          upperJoints: {
            T1_head_neck_AR: { value: neckYaw, weight: w },
            T12_L1_AR: { value: spineYaw, weight: w },
            T1_head_neck_FE: { value: -0.06, weight: w },
          },
        });
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, {
            targetBearingDeg: Number(((sk.data.targetHeading * 180) / Math.PI).toFixed(1)),
          });
        }
        break;
      }

      case 'crouch': {
        const holdDur = sk.args.seconds ?? 2.2;
        const w = smoothstep(0, 0.45, sk.elapsed);
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        controller.setPostureOverlay({
          legJoints: {
            hip_flexion_r: { value: 0.78, weight: w },
            hip_flexion_l: { value: 0.78, weight: w },
            knee_angle_r: { value: 1.25, weight: w },
            knee_angle_l: { value: 1.25, weight: w },
            ankle_angle_r: { value: -0.45, weight: w },
            ankle_angle_l: { value: -0.45, weight: w },
          },
          upperJoints: {
            pelvis_tilt: { value: -0.22, weight: w },
            L5_S1_FE: { value: -0.18, weight: w },
            T12_L1_FE: { value: -0.14, weight: w },
            shoulder_elv_r: { value: 0.25, weight: w },
            shoulder_elv_l: { value: 0.25, weight: w },
            elbow_flexion_r: { value: 0.55, weight: w },
            elbow_flexion_l: { value: 0.55, weight: w },
          },
        });
        if (sk.elapsed >= holdDur) {
          postureState = 'crouched';
          // Hand off holding crouch cleanly, or return standing cleanly? Keep crouch overlay active until stand/walk!
          activeSkill = null;
          const out = {
            skill: 'crouch',
            args: sk.args,
            status: 'done',
            reason: null,
            durationSec: Number(sk.elapsed.toFixed(2)),
            measured: { posture: 'crouched', kneeAngle: 1.25 },
          };
          recordOutcome(out);
          emit('skill_end', out);
        }
        break;
      }

      case 'stand': {
        const dur = 0.55;
        const w = 1 - smoothstep(0, dur, sk.elapsed);
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        if (postureState === 'sitting') {
          controller.setPostureOverlay({
            legJoints: {
              hip_flexion_r: { value: 1.42, weight: w },
              hip_flexion_l: { value: 1.42, weight: w },
              knee_angle_r: { value: 0.45, weight: w },
              knee_angle_l: { value: 0.45, weight: w },
            },
            upperJoints: {
              pelvis_tilt: { value: -0.18, weight: w },
              L5_S1_FE: { value: -0.16, weight: w },
            },
          });
        } else if (postureState === 'crouched') {
          controller.setPostureOverlay({
            legJoints: {
              hip_flexion_r: { value: 0.78, weight: w },
              hip_flexion_l: { value: 0.78, weight: w },
              knee_angle_r: { value: 1.25, weight: w },
              knee_angle_l: { value: 1.25, weight: w },
              ankle_angle_r: { value: -0.45, weight: w },
              ankle_angle_l: { value: -0.45, weight: w },
            },
          });
        }
        if (sk.elapsed >= dur) {
          postureState = 'standing';
          finishActiveSkill('done', null, { posture: 'standing' });
        }
        break;
      }

      case 'sit_on_ground': {
        const dur = sk.args.seconds ?? 3.5;
        const w = smoothstep(0, 0.75, sk.elapsed);
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        controller.setPostureOverlay({
          legJoints: {
            hip_flexion_r: { value: 1.42, weight: w },
            hip_flexion_l: { value: 1.42, weight: w },
            hip_adduction_r: { value: -0.12, weight: w },
            hip_adduction_l: { value: -0.12, weight: w },
            knee_angle_r: { value: 0.35, weight: w },
            knee_angle_l: { value: 0.35, weight: w },
            ankle_angle_r: { value: -0.25, weight: w },
            ankle_angle_l: { value: -0.25, weight: w },
          },
          upperJoints: {
            pelvis_tilt: { value: 0.14, weight: w },
            L5_S1_FE: { value: -0.16, weight: w },
            T12_L1_FE: { value: -0.12, weight: w },
            shoulder_elv_r: { value: 0.28, weight: w },
            shoulder_elv_l: { value: 0.28, weight: w },
            elv_angle_r: { value: -0.35, weight: w },
            elv_angle_l: { value: -0.35, weight: w },
            elbow_flexion_r: { value: 0.45, weight: w },
            elbow_flexion_l: { value: 0.45, weight: w },
          },
        });
        if (sk.elapsed >= dur) {
          postureState = 'sitting';
          activeSkill = null;
          const out = {
            skill: 'sit_on_ground',
            args: sk.args,
            status: 'done',
            reason: null,
            durationSec: Number(sk.elapsed.toFixed(2)),
            measured: { posture: 'sitting', hipFlexion: 1.42 },
          };
          recordOutcome(out);
          emit('skill_end', out);
        }
        break;
      }

      case 'stretch': {
        const dur = 2.6;
        const w = Math.min(smoothstep(0, 0.7, sk.elapsed), 1 - smoothstep(dur - 0.7, dur, sk.elapsed));
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        controller.setPostureOverlay({
          upperJoints: {
            shoulder_elv_r: { value: 2.65, weight: w },
            shoulder_elv_l: { value: 2.65, weight: w },
            elv_angle_r: { value: 1.15, weight: w },
            elv_angle_l: { value: 1.15, weight: w },
            elbow_flexion_r: { value: 0.22, weight: w },
            elbow_flexion_l: { value: 0.22, weight: w },
            L5_S1_FE: { value: 0.16, weight: w },
            T12_L1_FE: { value: 0.18, weight: w },
            T1_head_neck_FE: { value: -0.18, weight: w },
          },
        });
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, { stretchSec: dur });
        }
        break;
      }

      case 'wave': {
        const dur = 2.3;
        const isLeft = sk.args.side === 'left';
        const sfx = isLeft ? 'l' : 'r';
        const w = Math.min(smoothstep(0, 0.4, sk.elapsed), 1 - smoothstep(dur - 0.45, dur, sk.elapsed));
        const osc = Math.sin(sk.elapsed * Math.PI * 3.2);
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        controller.setPostureOverlay({
          upperJoints: {
            [`shoulder_elv_${sfx}`]: { value: 2.15 + 0.18 * osc, weight: w },
            [`elv_angle_${sfx}`]: { value: 0.25, weight: w },
            [`elbow_flexion_${sfx}`]: { value: 1.05 + 0.42 * osc, weight: w },
            [`pro_sup_${sfx}`]: { value: 0.45 * osc, weight: w },
            [`deviation_${sfx}`]: { value: 0.18 * osc, weight: w },
            T1_head_neck_AR: { value: isLeft ? 0.12 : -0.12, weight: w },
          },
        });
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, { side: sk.args.side });
        }
        break;
      }

      case 'point_at': {
        const dur = 2.2;
        const isLeft = sk.args.side === 'left';
        const sfx = isLeft ? 'l' : 'r';
        const rel = wrapAngle(sk.data.targetHeading - state.heading);
        // Gently turn if target is behind
        if (Math.abs(rel) > 1.1 && sk.elapsed < 0.9) {
          controller.setCommand({
            speed: 0,
            turnRate: clamp(rel * 2.2, -1.7, 1.7),
            stop: false,
          });
        } else {
          controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        }
        const w = Math.min(smoothstep(0, 0.4, sk.elapsed), 1 - smoothstep(dur - 0.4, dur, sk.elapsed));
        const neckYaw = clamp(rel * 0.55, -0.28, 0.28);
        const armPlane = clamp(1.45 - Math.abs(rel) * 0.4, -0.4, 1.9);
        controller.setPostureOverlay({
          upperJoints: {
            [`shoulder_elv_${sfx}`]: { value: 1.48, weight: w },
            [`elv_angle_${sfx}`]: { value: armPlane, weight: w },
            [`elbow_flexion_${sfx}`]: { value: 0.12, weight: w },
            T1_head_neck_AR: { value: neckYaw, weight: w },
            T12_L1_AR: { value: clamp(rel * 0.35, -0.24, 0.24), weight: w },
          },
        });
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, {
            side: sk.args.side,
            target: sk.data.label,
          });
        }
        break;
      }

      case 'jump': {
        sk.jumpPhaseTime += dt;
        const d = sk.data;

        if (sk.jumpPhase === 'anticipate') {
          const antDur = 0.26;
          const u = clamp(sk.jumpPhaseTime / antDur, 0, 1);
          const err = wrapAngle(d.dirRad - state.heading);
          controller.setCommand({
            speed: 0,
            turnRate: clamp(err * 5.0, -2.0, 2.0),
            stop: false,
          });
          const w = smoothstep(0, 1, u);
          controller.setPostureOverlay({
            disableStancePin: true,
            legJoints: {
              hip_flexion_r: { value: 0.56, weight: w },
              hip_flexion_l: { value: 0.56, weight: w },
              knee_angle_r: { value: 0.94, weight: w },
              knee_angle_l: { value: 0.94, weight: w },
              ankle_angle_r: { value: -0.35, weight: w },
              ankle_angle_l: { value: -0.35, weight: w },
            },
            upperJoints: {
              pelvis_tilt: { value: -0.18, weight: w },
              elv_angle_r: { value: -0.65, weight: w },
              elv_angle_l: { value: -0.65, weight: w },
              shoulder_elv_r: { value: 0.45, weight: w },
              shoulder_elv_l: { value: 0.45, weight: w },
            },
          });
          if (sk.jumpPhaseTime >= antDur) {
            sk.jumpPhase = 'flight';
            sk.jumpPhaseTime = 0;
            sk.launchPos = {
              x: state.position.x,
              z: state.position.z,
              groundH: state.groundY,
              pelvisTy: state.pelvisTy,
            };
            // Recompute target landing relative to actual current start if heading drifted trivially
            d.landGroundH = terrain.sampleHeight(d.landX, d.landZ);
            d.dh = d.landGroundH - sk.launchPos.groundH;
          }
        } else if (sk.jumpPhase === 'flight') {
          const flightDur = 0.42;
          const u = clamp(sk.jumpPhaseTime / flightDur, 0, 1);
          const curX = sk.launchPos.x + (d.landX - sk.launchPos.x) * u;
          const curZ = sk.launchPos.z + (d.landZ - sk.launchPos.z) * u;
          const apex = 0.30 + Math.max(0, d.dh) * 0.35;
          const pelvisAirOffsetY =
            sk.launchPos.pelvisTy + (d.dh - sk.launchPos.pelvisTy) * u + 4 * apex * u * (1 - u);

          const tuck = Math.sin(Math.PI * clamp(u * 0.92, 0, 1));
          const ext = smoothstep(0.68, 1.0, u);
          controller.setAirbornePose({
            active: true,
            x: curX,
            z: curZ,
            heading: d.dirRad,
            groundRefY: sk.launchPos.groundH,
            pelvisAirOffsetY,
          });
          controller.setPostureOverlay({
            disableStancePin: true,
            legJoints: {
              hip_flexion_r: { value: 0.78 * tuck + 0.25 * ext, weight: 1 },
              hip_flexion_l: { value: 0.78 * tuck + 0.25 * ext, weight: 1 },
              knee_angle_r: { value: 1.15 * tuck + 0.45 * ext, weight: 1 },
              knee_angle_l: { value: 1.15 * tuck + 0.45 * ext, weight: 1 },
              ankle_angle_r: { value: -0.25 * tuck + 0.15 * ext, weight: 1 },
              ankle_angle_l: { value: -0.25 * tuck + 0.15 * ext, weight: 1 },
            },
            upperJoints: {
              pelvis_tilt: { value: -0.10 * tuck, weight: 1 },
              shoulder_elv_r: { value: 0.85 * tuck, weight: 1 },
              shoulder_elv_l: { value: 0.85 * tuck, weight: 1 },
              elv_angle_r: { value: 0.85, weight: 1 },
              elv_angle_l: { value: 0.85, weight: 1 },
              elbow_flexion_r: { value: 0.75 * tuck, weight: 1 },
              elbow_flexion_l: { value: 0.75 * tuck, weight: 1 },
            },
          });
          if (sk.jumpPhaseTime >= flightDur) {
            sk.jumpPhase = 'absorb';
            sk.jumpPhaseTime = 0;
            controller.setAirbornePose({
              active: true,
              x: d.landX,
              z: d.landZ,
              heading: d.dirRad,
              groundRefY: d.landGroundH,
              pelvisAirOffsetY: -0.04,
            });
            controller.setAirbornePose({ active: false });
          }
        } else {
          // absorb
          const absorbDur = 0.26;
          const u = clamp(sk.jumpPhaseTime / absorbDur, 0, 1);
          const w = 1 - smoothstep(0, 1, u);
          controller.setPostureOverlay({
            disableStancePin: true,
            legJoints: {
              hip_flexion_r: { value: 0.36, weight: w },
              hip_flexion_l: { value: 0.36, weight: w },
              knee_angle_r: { value: 0.62, weight: w },
              knee_angle_l: { value: 0.62, weight: w },
              ankle_angle_r: { value: -0.18, weight: w },
              ankle_angle_l: { value: -0.18, weight: w },
            },
          });
          if (sk.jumpPhaseTime >= absorbDur) {
            const finalState = controller.getTelemetry();
            const landingErr = Math.hypot(
              finalState.position.x - d.landX,
              finalState.position.z - d.landZ
            );
            const heightErr = Math.abs(finalState.groundY - d.landGroundH);
            finishActiveSkill('done', null, {
              distanceM: Number(d.dist.toFixed(2)),
              heightDeltaM: Number(d.dh.toFixed(3)),
              landingErrorM: Number(landingErr.toFixed(4)),
              groundingErrorM: Number(Math.abs(finalState.groundingError).toFixed(4)),
              heightErrM: Number(heightErr.toFixed(4)),
            });
          }
        }
        break;
      }

      case 'pose': {
        const val = sk.data;
        const holdDur = val.duration;
        const blendOutDur = 0.35;
        const totalDur = holdDur + blendOutDur;

        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });

        if (sk.elapsed <= holdDur) {
          const blendIn = smoothstep(0, Math.min(0.28, holdDur * 0.3), sk.elapsed);
          const evaluated = evaluatePoseKeyframes(val.keyframes, sk.elapsed);
          const legJoints = {};
          const upperJoints = {};
          for (const [jName, targetVal] of Object.entries(evaluated)) {
            if (
              jName.startsWith('hip_') ||
              jName.startsWith('knee_') ||
              jName.startsWith('ankle_') ||
              jName.startsWith('subtalar_') ||
              jName.startsWith('mtp_')
            ) {
              legJoints[jName] = { value: targetVal, weight: blendIn };
            } else {
              upperJoints[jName] = { value: targetVal, weight: blendIn };
            }
          }
          controller.setPostureOverlay({ legJoints, upperJoints });
        } else if (sk.elapsed < totalDur) {
          const blendOut = 1 - smoothstep(holdDur, totalDur, sk.elapsed);
          const evaluated = evaluatePoseKeyframes(val.keyframes, holdDur);
          const legJoints = {};
          const upperJoints = {};
          for (const [jName, targetVal] of Object.entries(evaluated)) {
            if (
              jName.startsWith('hip_') ||
              jName.startsWith('knee_') ||
              jName.startsWith('ankle_') ||
              jName.startsWith('subtalar_') ||
              jName.startsWith('mtp_')
            ) {
              legJoints[jName] = { value: targetVal, weight: blendOut };
            } else {
              upperJoints[jName] = { value: targetVal, weight: blendOut };
            }
          }
          controller.setPostureOverlay({ legJoints, upperJoints });
        } else {
          finishActiveSkill('done', null, {
            keyframes: val.keyframes.length,
            clampedJoints: val.clampCount,
            durationSec: Number(holdDur.toFixed(2)),
          });
        }
        break;
      }

      default:
        finishActiveSkill('failed', 'unknown_active_skill');
        break;
    }
  }

  function step(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;

    applyAttentionStep(dt);

    if (!activeSkill && planQueue.length > 0) {
      while (!activeSkill && planQueue.length > 0) {
        const next = planQueue.shift();
        startSkill(next.skill, next.args, next.options);
      }
    }

    if (activeSkill) {
      stepActiveSkill(dt);
    } else if (postureState === 'standing') {
      // Gentle upright stop/idle command
      controller.setCommand({ speed: 0, turnRate: 0, stop: false });
    }
  }

  function reset() {
    clearMotionOverrides();
    activeSkill = null;
    planQueue = [];
    postureState = 'standing';
    attentionOverlay = null;
    lastInterruption = null;
  }

  return {
    SKILL_CATALOG,
    prepareSkill,
    startSkill,
    setPlan,
    interruptActive,
    triggerAttentionCue,
    step,
    reset,
    getLandmarks,
    getActiveSkill: () =>
      activeSkill
        ? {
            name: activeSkill.name,
            args: activeSkill.args,
            elapsed: Number(activeSkill.elapsed.toFixed(2)),
            label: activeSkill.data?.label ?? null,
            phase: activeSkill.name === 'jump' ? activeSkill.jumpPhase : null,
          }
        : null,
    getQueueLength: () => planQueue.length,
    getPostureState: () => postureState,
    getLastOutcomes: () => lastOutcomes.slice(),
    getLastInterruption: () => lastInterruption,
    isIdle: () => !activeSkill && planQueue.length === 0,
    isAttentionActive: () => Boolean(attentionOverlay),
  };
}
