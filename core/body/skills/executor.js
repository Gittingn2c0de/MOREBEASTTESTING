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
  toOptNum,
  resolveTargetSpec,
  resolveObjectTarget,
  sanitizeSkillArgs,
} from './skills.js';
import { validatePoseSkill, evaluatePoseKeyframes } from './poseValidator.js';
import { solveArmIk, getPalmWorldPoint } from '../armIk.js';
import { planBestStructurePlacement } from '../../structures/builder.js';

function pathLengthM(path) {
  if (!Array.isArray(path) || path.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < path.length - 1; i++) {
    total += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].z - path[i].z);
  }
  return total;
}

function yawQuat(rad) {
  const half = rad * 0.5;
  return { x: 0, y: Math.sin(half), z: 0, w: Math.cos(half) };
}

function surfaceTiltDeg(rot) {
  if (!rot) return 0;
  // Rotate (0, 1, 0) by unit quaternion (x, y, z, w): upY = 1 - 2*(x*x + z*z)
  const upY = clamp(1 - 2 * (rot.x * rot.x + rot.z * rot.z), -1, 1);
  return (Math.acos(upY) * 180) / Math.PI;
}

function quatForwardXZ(rot) {
  if (!rot) return { x: 0, z: 1 };
  // Local +Z rotated by quat: fx = 2*(x*z + w*y), fz = 1 - 2*(x*x + y*y)
  const fx = 2 * (rot.x * rot.z + rot.w * rot.y);
  const fz = 1 - 2 * (rot.x * rot.x + rot.y * rot.y);
  const len = Math.hypot(fx, fz) || 1;
  return { x: fx / len, z: fz / len };
}

export function createSkillExecutor({
  controller,
  terrain,
  placement,
  summits = [],
  seed = '41827',
  visitTracker = null,
  physics = null,
  objectSpawner = null,
  terrainEdits = null,
  structureManager = null,
  learningController = null,
  getDynamicObjects = null,
  onDigVisual = null,
  onEvent = null,
}) {
  const rng = createRng(`${seed}:c1_skills`);
  const nav = placement?.navigation;

  let activeSkill = null;
  let planQueue = [];
  let postureState = 'standing'; // 'standing' | 'crouched' | 'sitting' | 'perched'
  let lastOutcomes = []; // max 5
  let lastInterruption = null;

  // I1 carry state (single carried object attached to right palm)
  let carriedObject = null; // null | { id, name, archetype, affordances, massKg, halfExtents, armPose }
  let lastPalmWorld = null;
  let estPalmVel = { x: 0, y: 0, z: 0 };
  let seatedTargetRef = null; // { id, seatTopY } when sitting on object or perched after climb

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

  function listDynamicObjects() {
    if (typeof getDynamicObjects === 'function') {
      return getDynamicObjects() || [];
    }
    const out = [];
    const seen = new Set();
    if (physics && objectSpawner) {
      for (const id of objectSpawner.getActiveIds()) {
        const tf = physics.getTransform(id);
        const rec = objectSpawner.getRecord(id);
        if (!tf) continue;
        seen.add(id);
        out.push({
          id,
          name: rec?.spec?.name || tf.userData?.name || id,
          archetype: rec?.spec?.archetype || tf.userData?.archetype || null,
          affordances: rec?.spec?.affordances || tf.userData?.affordances || [],
          massKg: tf.mass ?? rec?.spec?.physics?.mass_kg ?? 1,
          position: { ...tf.position },
          rotation: { ...tf.rotation },
          linvel: { ...tf.linvel },
          halfExtents: { ...tf.halfExtents },
          isCarried: Boolean(tf.isCarried || carriedObject?.id === id),
          sleeping: Boolean(tf.sleeping),
        });
      }
    }
    if (physics && typeof physics.debugSnapshot === 'function') {
      const snap = physics.debugSnapshot(null);
      for (const b of snap?.bodies || []) {
        if (seen.has(b.id)) continue;
        const tf = physics.getTransform(b.id);
        if (!tf) continue;
        seen.add(b.id);
        out.push({
          id: b.id,
          name: tf.userData?.name || b.id,
          archetype: tf.userData?.archetype || null,
          affordances: tf.userData?.affordances || [],
          massKg: tf.mass ?? b.mass ?? 1,
          position: { ...tf.position },
          rotation: { ...tf.rotation },
          linvel: { ...tf.linvel },
          halfExtents: { ...tf.halfExtents },
          isCarried: Boolean(tf.isCarried || carriedObject?.id === b.id),
          sleeping: Boolean(tf.sleeping),
        });
      }
    }
    return out;
  }

  function getDynamicObjectById(id) {
    if (!id) return null;
    if (physics) {
      const tf = physics.getTransform(id);
      if (tf) {
        const spRec = objectSpawner?.getRecord?.(id);
        return {
          id,
          name: spRec?.spec?.name || tf.userData?.name || id,
          archetype: spRec?.spec?.archetype || tf.userData?.archetype || null,
          affordances: spRec?.spec?.affordances || tf.userData?.affordances || [],
          massKg: tf.mass ?? 1,
          position: { ...tf.position },
          rotation: { ...tf.rotation },
          linvel: { ...tf.linvel },
          halfExtents: { ...tf.halfExtents },
          isCarried: Boolean(tf.isCarried || carriedObject?.id === id),
          sleeping: Boolean(tf.sleeping),
        };
      }
    }
    return listDynamicObjects().find((o) => o.id === id) || null;
  }

  function getCreaturePalmWorld() {
    const state = controller.getTelemetry();
    const pt = getPalmWorldPoint(controller.solver, 'r', {
      x: state.position.x,
      baseY: state.baseY,
      z: state.position.z,
      heading: state.heading,
    });
    return pt;
  }

  function syncCarriedBody(dt = 1 / 60) {
    if (!carriedObject || !physics) return null;
    const tf = physics.getTransform(carriedObject.id);
    if (!tf) {
      carriedObject = null;
      return null;
    }
    const state = controller.getTelemetry();
    const palm = getCreaturePalmWorld();
    if (lastPalmWorld && dt > 1e-4) {
      estPalmVel = {
        x: clamp((palm.x - lastPalmWorld.x) / dt, -6, 6),
        y: clamp((palm.y - lastPalmWorld.y) / dt, -6, 6),
        z: clamp((palm.z - lastPalmWorld.z) / dt, -6, 6),
      };
    }
    lastPalmWorld = { x: palm.x, y: palm.y, z: palm.z };
    const off = carriedObject.attachOffset || { x: 0, y: 0, z: 0 };
    const nextPos = {
      x: palm.x + off.x,
      y: palm.y + off.y,
      z: palm.z + off.z,
    };
    const nextRot = yawQuat(state.heading);
    physics.setNextKinematicTransform(carriedObject.id, nextPos, nextRot);
    return { palm, objectPos: nextPos };
  }

  function releaseCarriedObject(velOverride = null, reason = 'dropped') {
    if (!carriedObject) return null;
    const prev = carriedObject;
    carriedObject = null;
    lastPalmWorld = null;
    if (physics) {
      const linvel = velOverride || {
        x: estPalmVel.x * 0.65,
        y: clamp(estPalmVel.y * 0.5, -2.5, 2.5),
        z: estPalmVel.z * 0.65,
      };
      physics.setKinematic(prev.id, false, {
        carried: false,
        disableCreatureCollision: false,
        linvel,
        angvel: { x: 0, y: 0, z: 0 },
      });
    }
    emit('object_dropped', {
      id: prev.id,
      name: prev.name,
      archetype: prev.archetype,
      reason,
    });
    return prev;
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
    controller.setCommand({ speed: 0, turnRate: 0, stop: false, scramble: false, ignoreDynamicNav: false });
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

      case 'inspect': {
        const dyn = resolveObjectTarget(args.object, state, listDynamicObjects());
        if (!dyn.ok) return { ok: false, reason: dyn.reason };
        const obj = dyn.object;
        const approachRadius = Math.max(1.25, Math.max(obj.halfExtents?.x ?? 0.3, obj.halfExtents?.z ?? 0.3) + 0.9);
        const approachPt = findApproachPointAround(obj.position.x, obj.position.z, approachRadius, state.position, true, true);
        if (!approachPt) return { ok: false, reason: 'unreachable' };
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: obj.id,
            name: obj.name,
            label: obj.name,
            approachGoal: approachPt.point,
            approachPath: approachPt.path,
            approachDistM: approachRadius,
          },
        };
      }

      case 'pickup': {
        const dyn = resolveObjectTarget(args.object, state, listDynamicObjects(), { requiredAffordance: 'graspable' });
        if (!dyn.ok) return { ok: false, reason: dyn.reason };
        const obj = dyn.object;
        if (carriedObject && carriedObject.id === obj.id) {
          return { ok: false, reason: 'already_carrying' };
        }
        if (carriedObject) {
          return { ok: false, reason: 'hands_full' };
        }
        const isHeavyLiftable =
          (obj.massKg ?? 0) > 25 &&
          ((Array.isArray(obj.affordances) && obj.affordances.includes('graspable')) ||
            obj.archetype === 'anvil' ||
            /\banvil\b/i.test(obj.name || ''));
        if (isHeavyLiftable) {
          return { ok: false, reason: 'too_heavy', detail: `${obj.name} (${obj.massKg.toFixed(1)} kg > 25 kg)` };
        }
        if (!Array.isArray(obj.affordances) || !obj.affordances.includes('graspable')) {
          return { ok: false, reason: 'not_graspable', detail: `${obj.name} is not graspable` };
        }
        if ((obj.massKg ?? 0) > 25) {
          return { ok: false, reason: 'too_heavy', detail: `${obj.name} (${obj.massKg.toFixed(1)} kg > 25 kg)` };
        }
        const rawDist = Math.hypot(obj.position.x - state.position.x, obj.position.z - state.position.z);
        const reachDist = clamp(Math.max(0.46, Math.max(obj.halfExtents?.x ?? 0.2, obj.halfExtents?.z ?? 0.2) + 0.26), 0.46, 0.72);
        const approachPt = findApproachPointAround(obj.position.x, obj.position.z, reachDist, state.position, false, true);
        if (!approachPt) {
          return { ok: false, reason: 'unreachable' };
        }
        const travelM = pathLengthM(approachPt.path);
        // Pickup precondition from I1 brief: reachable within 3 m of travel
        if (travelM > 3.25 && rawDist > 3.85) {
          return { ok: false, reason: 'too_far', detail: `travel ${travelM.toFixed(1)}m > 3m limit` };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: obj.id,
            name: obj.name,
            label: obj.name,
            affordances: Array.isArray(obj.affordances) ? [...obj.affordances] : [],
            approachGoal: approachPt.point,
            approachPath: approachPt.path,
            reachDist,
            travelM,
          },
        };
      }

      case 'drop': {
        const effCarry = carriedObject || options.projectedCarrying || null;
        if (!effCarry) {
          return { ok: false, reason: 'not_carrying' };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: { objectId: effCarry.id, label: effCarry.name },
        };
      }

      case 'place': {
        const effCarry = carriedObject || options.projectedCarrying || null;
        if (!effCarry) {
          return { ok: false, reason: 'not_carrying' };
        }
        const tgt = resolveTargetSpec(args, state, buildTargetContext(overseerPos));
        const px = tgt.ok ? tgt.x : state.position.x + Math.cos(state.heading) * 0.65;
        const pz = tgt.ok ? tgt.z : state.position.z - Math.sin(state.heading) * 0.65;
        const groundH = terrain.sampleHeight(px, pz);
        if (groundH < (terrain.waterLevel ?? 0) + 0.15) {
          return { ok: false, reason: 'target_in_water' };
        }
        const dist = Math.hypot(px - state.position.x, pz - state.position.z);
        let approachPt = null;
        if (dist > 0.95) {
          approachPt = findApproachPointAround(px, pz, 0.62, state.position, true, true);
          if (!approachPt) return { ok: false, reason: 'unreachable' };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: effCarry.id,
            name: effCarry.name,
            label: `${effCarry.name} @ (${px.toFixed(1)}, ${pz.toFixed(1)})`,
            targetX: px,
            targetZ: pz,
            targetGroundH: groundH,
            approachGoal: approachPt?.point || null,
            approachPath: approachPt?.path || null,
          },
        };
      }

      case 'push': {
        const dyn = resolveObjectTarget(args.object, state, listDynamicObjects(), { requiredAffordance: 'pushable' });
        if (!dyn.ok) return { ok: false, reason: dyn.reason };
        const obj = dyn.object;
        let pushAngle = Math.atan2(-(obj.position.z - state.position.z), obj.position.x - state.position.x);
        if (args.dir !== undefined && args.dir !== null) {
          const dStr = String(args.dir).toLowerCase();
          if (dStr === 'north') pushAngle = Math.PI * 0.5;
          else if (dStr === 'south') pushAngle = -Math.PI * 0.5;
          else if (dStr === 'east') pushAngle = 0;
          else if (dStr === 'west') pushAngle = Math.PI;
          else if (Number.isFinite(Number(args.dir))) {
            pushAngle = wrapAngle((Number(args.dir) * Math.PI) / 180);
          }
        }
        const dxDir = Math.cos(pushAngle);
        const dzDir = -Math.sin(pushAngle);
        const standDist = Math.max(0.6, Math.max(obj.halfExtents?.x ?? 0.3, obj.halfExtents?.z ?? 0.3) + 0.48);
        const standX = obj.position.x - dxDir * standDist;
        const standZ = obj.position.z - dzDir * standDist;
        const approachPt = findApproachPointAt(standX, standZ, state.position, true, true) ||
          findApproachPointAround(obj.position.x, obj.position.z, standDist, state.position, true, true);
        if (!approachPt) return { ok: false, reason: 'unreachable' };
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: obj.id,
            name: obj.name,
            label: obj.name,
            massKg: obj.massKg,
            affordances: obj.affordances,
            pushDir: { x: dxDir, z: dzDir },
            pushHeading: pushAngle,
            approachGoal: approachPt.point,
            approachPath: approachPt.path,
            startObjPos: { ...obj.position },
          },
        };
      }

      case 'sit_on': {
        const dyn = resolveObjectTarget(args.object, state, listDynamicObjects(), { requiredAffordance: 'sittable' });
        if (!dyn.ok) return { ok: false, reason: dyn.reason };
        const obj = dyn.object;
        if (!Array.isArray(obj.affordances) || !obj.affordances.includes('sittable')) {
          return { ok: false, reason: 'not_sittable', detail: `${obj.name} is not sittable` };
        }
        const tiltDeg = surfaceTiltDeg(obj.rotation);
        if (tiltDeg > 20) {
          return { ok: false, reason: 'seat_tilted', detail: `tilt ${tiltDeg.toFixed(1)} deg > 20 deg` };
        }
        const gH = terrain.sampleHeight(obj.position.x, obj.position.z);
        // For bench, seat top is slightly below full backrest top height
        const seatTopY = obj.archetype === 'bench'
          ? obj.position.y + 0.045
          : obj.archetype === 'chair'
            ? obj.position.y + 0.03
            : obj.position.y + (obj.halfExtents?.y ?? 0.22);
        const seatH = seatTopY - gH;
        if (seatH > 0.85 || seatH < 0.14) {
          return { ok: false, reason: 'seat_too_high', detail: `seat height ${seatH.toFixed(2)}m outside [0.14, 0.85]m` };
        }
        const fwd = quatForwardXZ(obj.rotation);
        const seatStandX = obj.position.x + fwd.x * 0.62;
        const seatStandZ = obj.position.z + fwd.z * 0.62;
        const approachPt = findApproachPointAt(seatStandX, seatStandZ, state.position, true, true) ||
          findApproachPointAround(obj.position.x, obj.position.z, 0.65, state.position, true, true);
        if (!approachPt) return { ok: false, reason: 'unreachable' };
        const sitHeading = Math.atan2(-fwd.z, fwd.x);
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: obj.id,
            name: obj.name,
            label: obj.name,
            seatPos: { x: obj.position.x, y: seatTopY, z: obj.position.z },
            seatHeightAboveGround: seatH,
            seatHeading: sitHeading,
            tiltDeg,
            approachGoal: approachPt.point,
            approachPath: approachPt.path,
          },
        };
      }

      case 'climb_onto': {
        const dyn = resolveObjectTarget(args.object, state, listDynamicObjects(), { requiredAffordance: 'climbable' });
        if (!dyn.ok) return { ok: false, reason: dyn.reason };
        const obj = dyn.object;
        if (!Array.isArray(obj.affordances) || !obj.affordances.includes('climbable')) {
          return { ok: false, reason: 'not_climbable', detail: `${obj.name} is not climbable` };
        }
        const gH = terrain.sampleHeight(obj.position.x, obj.position.z);
        const topY = obj.position.y + (obj.halfExtents?.y ?? 0.35);
        const climbH = topY - gH;
        if (climbH > 0.9) {
          return { ok: false, reason: 'too_high', detail: `height ${climbH.toFixed(2)}m > 0.9m limit` };
        }
        if (climbH < 0.08) {
          return { ok: false, reason: 'not_climbable' };
        }
        const standDist = Math.max(0.58, Math.max(obj.halfExtents?.x ?? 0.3, obj.halfExtents?.z ?? 0.3) + 0.45);
        const approachPt = findApproachPointAround(obj.position.x, obj.position.z, standDist, state.position, true, true);
        if (!approachPt) return { ok: false, reason: 'unreachable' };
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            objectId: obj.id,
            name: obj.name,
            label: obj.name,
            topY,
            climbHeightM: climbH,
            mode: climbH <= 0.4 ? 'step_up' : 'mantle',
            targetX: obj.position.x,
            targetZ: obj.position.z,
            approachGoal: approachPt.point,
            approachPath: approachPt.path,
          },
        };
      }

      case 'use_tool': {
        const tool = args.tool || 'dig';
        if (tool !== 'dig') {
          return { ok: false, reason: `unsupported_tool:${tool}` };
        }
        const effCarry = carriedObject || options.projectedCarrying || null;
        if (!effCarry || !Array.isArray(effCarry.affordances) || !effCarry.affordances.includes('tool_dig')) {
          return { ok: false, reason: 'no_tool', detail: 'Must be carrying a tool_dig object' };
        }
        if (!terrainEdits) {
          return { ok: false, reason: 'terrain_edits_unavailable' };
        }
        const hasCoords = toOptNum(args.x) !== null && toOptNum(args.z) !== null;
        const tgtSpec = hasCoords || args.target ? resolveTargetSpec(args, state, buildTargetContext(overseerPos)) : null;
        const digX = tgtSpec?.ok ? tgtSpec.x : state.position.x + Math.cos(state.heading) * 1.1;
        const digZ = tgtSpec?.ok ? tgtSpec.z : state.position.z - Math.sin(state.heading) * 1.1;
        const digGroundH = terrain.sampleHeight(digX, digZ);
        if (digGroundH < (terrain.waterLevel ?? 0) - 0.35) {
          return { ok: false, reason: 'target_in_water' };
        }
        const dist = Math.hypot(digX - state.position.x, digZ - state.position.z);
        let approachPt = null;
        if (dist > 1.4 && !options.projectedCarrying) {
          approachPt = findApproachPointAround(digX, digZ, 0.9, state.position, true);
          if (!approachPt) return { ok: false, reason: 'unreachable' };
        }
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            tool,
            toolId: effCarry.id,
            targetX: digX,
            targetZ: digZ,
            label: `dig @ (${digX.toFixed(1)}, ${digZ.toFixed(1)})`,
            approachGoal: approachPt?.point || null,
            approachPath: approachPt?.path || null,
          },
        };
      }

      case 'build_structure': {
        const kind = args.kind || 'canopy';
        if (kind === 'pit' || kind === 'berm') {
          if (!terrainEdits) return { ok: false, reason: 'terrain_edits_unavailable' };
          const tgtX = args.near?.x ?? (state.position.x + Math.cos(state.heading) * 1.4);
          const tgtZ = args.near?.z ?? (state.position.z - Math.sin(state.heading) * 1.4);
          const gH = terrain.sampleHeight(tgtX, tgtZ);
          if (gH < (terrain.waterLevel ?? 0) + 0.1) {
            return { ok: false, reason: 'in_water' };
          }
          return {
            ok: true,
            skill: skillName,
            args,
            clamped,
            data: {
              kind,
              targetX: tgtX,
              targetZ: tgtZ,
              buildDur: options.urgentDurationS ?? 1.25,
              label: `${kind} (${args.material || 'soil'})`,
            },
          };
        }

        if (!structureManager) return { ok: false, reason: 'structure_manager_unavailable' };
        let threat = options.threat || null;
        if (!threat && physics?.predictThreats) {
          threat = physics.predictThreats(state.position, 16, { heading: state.heading })?.nearestThreat || null;
        }
        if (!threat && objectSpawner?.getPendingThreats) {
          threat = objectSpawner.getPendingThreats(state.position, 16, { heading: state.heading })?.[0] || null;
        }

        const planned = planBestStructurePlacement({
          kind,
          material: args.material || 'wood',
          size: args.size || null,
          near: args.near || null,
          creaturePos: state.position,
          heading: state.heading,
          threat,
          heightAccess: terrain.heightAccess,
          navigation: nav,
          physicsWorld: physics,
          placementObjects: placement?.objects || [],
          existingStructures: structureManager.getStructures(),
          availableMatter: structureManager.getMatterBudget(),
          creatureOwnedCount: structureManager.getCreatureOwnedCount(),
          parity: structureManager.getParity(),
          existingSpec: kind === 'compose' ? (args.spec || null) : null,
        });
        if (!planned.ok) {
          return { ok: false, reason: planned.reason || 'placement_rejected', detail: planned };
        }
        const totalVol = planned.layout.partStrengths.reduce((acc, p) => acc + p.volumeM3, 0);
        const buildDur = clamp(options.urgentDurationS ?? (1.1 + Math.min(1.5, totalVol * 0.45)), 1.0, 2.8);
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            kind,
            material: planned.layout.material,
            layout: planned.layout,
            validationCheck: planned.validationCheck,
            persistent: Boolean(args.persistent),
            buildDur,
            label: `${kind} (${planned.layout.material})`,
          },
        };
      }

      case 'fortify': {
        if (!structureManager) return { ok: false, reason: 'structure_manager_unavailable' };
        const st = structureManager.resolveStructureRef(args.structure || null, state.position);
        if (!st || st.destroyed) return { ok: false, reason: 'structure_not_found' };
        if (structureManager.getMatterBudget() < 8) return { ok: false, reason: 'insufficient_matter' };
        const dist = Math.hypot(st.anchor.x - state.position.x, st.anchor.z - state.position.z);
        const approachPt = dist > 2.6 ? findApproachPointAround(st.anchor.x, st.anchor.z, 1.8, state.position, true) : null;
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            structureId: st.id,
            targetX: st.anchor.x,
            targetZ: st.anchor.z,
            approachGoal: approachPt?.point || null,
            approachPath: approachPt?.path || null,
            label: `fortify ${st.id}`,
          },
        };
      }

      case 'dismantle': {
        if (!structureManager) return { ok: false, reason: 'structure_manager_unavailable' };
        const st = structureManager.resolveStructureRef(args.structure || null, state.position);
        if (!st || st.destroyed) return { ok: false, reason: 'structure_not_found' };
        if (st.owner !== 'creature') return { ok: false, reason: 'not_owned_by_creature' };
        const dist = Math.hypot(st.anchor.x - state.position.x, st.anchor.z - state.position.z);
        const approachPt = dist > 3.2 ? findApproachPointAround(st.anchor.x, st.anchor.z, 2.2, state.position, true) : null;
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            structureId: st.id,
            targetX: st.anchor.x,
            targetZ: st.anchor.z,
            approachGoal: approachPt?.point || null,
            approachPath: approachPt?.path || null,
            label: `dismantle ${st.id}`,
          },
        };
      }

      case 'retreat_to': {
        const tgt = String(args.target || 'shelter').toLowerCase();
        let dest = null;
        let label = 'home';
        let shelterId = null;

        if (tgt !== 'home' && structureManager) {
          const found = tgt === 'shelter' || tgt === 'structure'
            ? structureManager.findNearestShelter(state.position, { maxDist: 45, requireOverheadCover: false })
            : { structure: structureManager.resolveStructureRef(args.target, state.position) };
          if (found?.structure && !found.structure.destroyed) {
            dest = { x: found.structure.anchor.x, z: found.structure.anchor.z };
            label = found.structure.id;
            shelterId = found.structure.id;
          }
        }
        if (!dest && learningController?.getHomeSpot) {
          const hm = learningController.getHomeSpot();
          if (hm) {
            dest = { x: hm.x, z: hm.z };
            label = 'home';
          }
        }
        if (!dest && structureManager) {
          const fallbackShelter = structureManager.findNearestShelter(state.position, { maxDist: 60 });
          if (fallbackShelter?.structure) {
            dest = { x: fallbackShelter.structure.anchor.x, z: fallbackShelter.structure.anchor.z };
            label = fallbackShelter.structure.id;
            shelterId = fallbackShelter.structure.id;
          }
        }
        if (!dest) return { ok: false, reason: 'no_shelter_or_home' };

        const app = findApproachPointAt(dest.x, dest.z, state.position, true, false);
        if (!app) return { ok: false, reason: 'unreachable' };
        return {
          ok: true,
          skill: skillName,
          args,
          clamped,
          data: {
            shelterId,
            targetX: app.point.x,
            targetZ: app.point.z,
            path: app.path,
            speed: 1.42,
            label,
          },
        };
      }

      default:
        return { ok: false, reason: `unhandled_skill:${skillName}` };
    }
  }

  function findApproachPointAt(tx, tz, fromPos, allowScramble = true, ignoreDynamic = false) {
    if (!nav) {
      return {
        point: { x: tx, z: tz },
        path: [{ x: fromPos.x, z: fromPos.z }, { x: tx, z: tz }],
      };
    }
    const navOpts = { allowScramble, ignoreDynamic };
    const startPt = nav.isTraversable(fromPos.x, fromPos.z, navOpts)
      ? { x: fromPos.x, z: fromPos.z }
      : nav.findNearestWalkable(fromPos.x, fromPos.z, 8, navOpts);
    if (!startPt) return null;
    const pt = nav.isTraversable(tx, tz, navOpts)
      ? { x: tx, z: tz }
      : nav.findNearestWalkable(tx, tz, 2.0, navOpts);
    if (!pt) return null;
    const path = nav.findPath(startPt, pt, navOpts);
    if (!path || path.length === 0) return null;
    return { point: pt, path };
  }

  function findApproachPointAround(cx, cz, radius, fromPos, allowScramble = true, ignoreDynamic = false) {
    const navOpts = { allowScramble, ignoreDynamic };
    const startPt = nav
      ? (nav.isTraversable(fromPos.x, fromPos.z, navOpts)
        ? { x: fromPos.x, z: fromPos.z }
        : nav.findNearestWalkable(fromPos.x, fromPos.z, 8, navOpts))
      : { x: fromPos.x, z: fromPos.z };
    if (!startPt) return null;

    const baseAng = Math.atan2(fromPos.z - cz, fromPos.x - cx);
    let best = null;
    for (let k = 0; k < 12; k++) {
      const ang = baseAng + (k % 2 === 0 ? 1 : -1) * Math.ceil(k / 2) * (Math.PI / 6);
      const px = cx + Math.cos(ang) * radius;
      const pz = cz + Math.sin(ang) * radius;
      if (Math.abs(px) >= terrain.worldSize * 0.48 || Math.abs(pz) >= terrain.worldSize * 0.48) continue;
      if (nav) {
        if (!nav.isTraversable(px, pz, navOpts)) continue;
        const p = nav.findPath(startPt, { x: px, z: pz }, navOpts);
        if (!p || p.length === 0) continue;
        const len = pathLengthM(p);
        if (!best || len < best.len) {
          best = { point: { x: px, z: pz }, path: p, len };
        }
      } else {
        return {
          point: { x: px, z: pz },
          path: [startPt, { x: px, z: pz }],
        };
      }
    }
    if (best) return { point: best.point, path: best.path };
    return findApproachPointAt(cx, cz, fromPos, allowScramble, ignoreDynamic);
  }

  function finishActiveSkill(status, reason, measured = {}) {
    if (!activeSkill) return null;
    // CRITICAL I1 safety guarantee: if interrupted while carrying, drop cleanly back to dynamic physics
    if (status === 'interrupted' && carriedObject) {
      releaseCarriedObject(null, reason || 'interrupted');
    }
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
    if (!activeSkill) {
      if (carriedObject && String(reason).startsWith('RULE:')) {
        releaseCarriedObject(null, reason);
      }
      return null;
    }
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
    // If transitioning from crouch/sitting/perched into locomotion/jump/stand/stretch/pose, clear overlay cleanly via gait transition
    if (
      postureState !== 'standing' &&
      ['walk_to', 'wander', 'ascend', 'jump', 'turn_to', 'stand', 'pickup', 'drop', 'place', 'push', 'inspect', 'use_tool', 'build_structure', 'fortify', 'dismantle', 'retreat_to'].includes(prep.skill)
    ) {
      if (prep.skill !== 'stand') {
        if (seatedTargetRef?.id && physics?.setCreatureCollision) {
          physics.setCreatureCollision(seatedTargetRef.id, true);
        }
        postureState = 'standing';
        seatedTargetRef = null;
        controller.setPostureOverlay(null);
      }
    }

    activeSkill = {
      name: prep.skill,
      args: prep.args,
      data: prep.data,
      elapsed: 0,
      phase: 'approach',
      phaseTime: 0,
      startPos: { x: state.position.x, y: state.position.y, z: state.position.z },
      startHeading: state.heading,
      wpIndex: (prep.data?.approachPath || prep.data?.path)?.length > 1 ? 1 : 0,
      blockedTimer: 0,
      stuckTimer: 0,
      replans: 0,
      jumpPhase: 'anticipate', // 'anticipate' | 'flight' | 'absorb'
      jumpPhaseTime: 0,
      launchPos: null,
      didAct: false,
      ikArmJoints: null,
      ikErrM: 0,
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
        const t = smoothstep(0, dur, sk.elapsed);
        const w = 1 - t;
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        if (postureState === 'sitting') {
          if (!sk.standAnchor) {
            const standFrontX = sk.startPos.x + Math.cos(sk.startHeading) * 0.42;
            const standFrontZ = sk.startPos.z - Math.sin(sk.startHeading) * 0.42;
            sk.standAnchor = {
              x: standFrontX,
              z: standFrontZ,
              groundY: terrain.sampleHeight(standFrontX, standFrontZ),
            };
          }
          const nx = lerpNum(sk.startPos.x, sk.standAnchor.x, t);
          const nz = lerpNum(sk.startPos.z, sk.standAnchor.z, t);
          const curGh = terrain.sampleHeight(nx, nz);
          controller.setAirbornePose({
            active: true,
            x: nx,
            z: nz,
            heading: sk.startHeading,
            groundRefY: curGh,
            pelvisAirOffsetY: 0,
          });
          controller.setAirbornePose({ active: false });
          controller.setPostureOverlay({
            disableStancePin: true,
            pelvisTyOffset: lerpNum(-0.42, 0, t),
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
          if (seatedTargetRef?.id && physics?.setCreatureCollision) {
            physics.setCreatureCollision(seatedTargetRef.id, true);
          }
          postureState = 'standing';
          seatedTargetRef = null;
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

      case 'inspect': {
        const objNow = getDynamicObjectById(sk.data.objectId);
        if (!objNow) {
          finishActiveSkill('failed', 'object_missing');
          break;
        }
        if (sk.phase === 'approach') {
          const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.0, true, 0.65, true);
          if (done === 'blocked') {
            finishActiveSkill('failed', state.blockedReason || 'blocked');
            break;
          }
          if (done === true || Math.hypot(objNow.position.x - state.position.x, objNow.position.z - state.position.z) <= sk.data.approachDistM + 0.35) {
            sk.phase = 'gaze';
            sk.phaseTime = 0;
          }
        } else {
          sk.phaseTime += dt;
          const targetH = Math.atan2(-(objNow.position.z - state.position.z), objNow.position.x - state.position.x);
          const rel = wrapAngle(targetH - state.heading);
          const dur = 2.4;
          const t = sk.phaseTime;
          // Gaze toward object + subtle circling step arc (~180 deg)
          const walkArc = t < 1.5 ? 0.52 : 0;
          const turnRate = clamp(rel * 3.0 + (t < 1.5 ? 0.65 : 0), -1.6, 1.6);
          controller.setCommand({ speed: walkArc, turnRate, stop: walkArc === 0 && state.speed > 0.05 });
          controller.setPostureOverlay({
            upperJoints: {
              T1_head_neck_AR: { value: clamp(rel * 0.65, -0.26, 0.26), weight: 1 },
              T1_head_neck_FE: { value: 0.16, weight: 1 },
              T12_L1_FE: { value: -0.08, weight: 1 },
            },
          });
          if (t >= dur) {
            finishActiveSkill('done', null, {
              objectId: objNow.id,
              name: objNow.name,
              affordances: objNow.affordances,
              massKg: Number((objNow.massKg ?? 0).toFixed(2)),
              distanceM: Number(Math.hypot(objNow.position.x - state.position.x, objNow.position.z - state.position.z).toFixed(2)),
            });
          }
        }
        break;
      }

      case 'pickup': {
        const objNow = getDynamicObjectById(sk.data.objectId);
        if (!objNow) {
          finishActiveSkill('failed', 'object_missing');
          break;
        }
        if (sk.phase === 'approach') {
          const rawDist = Math.hypot(objNow.position.x - state.position.x, objNow.position.z - state.position.z);
          if (rawDist <= sk.data.reachDist + 0.08) {
            sk.phase = 'reach';
            sk.phaseTime = 0;
            controller.setCommand({ speed: 0, turnRate: 0, stop: true });
          } else {
            const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.05, false, 0.45, true);
            if (done === 'blocked') {
              finishActiveSkill('failed', state.blockedReason || 'blocked');
              break;
            }
            if (done === true) {
              sk.phase = 'reach';
              sk.phaseTime = 0;
            }
          }
        } else if (sk.phase === 'reach') {
          sk.phaseTime += dt;
          const targetH = Math.atan2(-(objNow.position.z - state.position.z), objNow.position.x - state.position.x);
          const errH = wrapAngle(targetH - state.heading);
          controller.setCommand({
            speed: 0,
            turnRate: Math.abs(errH) > 0.08 ? clamp(errH * 4.0, -1.8, 1.8) : 0,
            stop: state.speed > 0.05,
          });
          const curPose = controller.getPose();
          const ikRes = solveArmIk({
            solver: controller.solver,
            side: 'r',
            targetWorld: { x: objNow.position.x, y: objNow.position.y + 0.06, z: objNow.position.z },
            creaturePos: {
              x: state.position.x,
              baseY: state.baseY,
              z: state.position.z,
              heading: state.heading,
            },
            basePose: curPose,
            seedArmJoints: sk.ikArmJoints,
            maxIters: 16,
          });
          sk.ikArmJoints = ikRes.jointValues;
          sk.ikErrM = ikRes.errorM;
          const reachDur = 0.55;
          const w = smoothstep(0, reachDur, sk.phaseTime);
          const upperJoints = {
            T12_L1_FE: { value: -0.18, weight: w },
            T1_head_neck_FE: { value: 0.18, weight: w },
          };
          for (const [jn, jv] of Object.entries(ikRes.jointValues)) {
            upperJoints[jn] = { value: jv, weight: w };
          }
          controller.setPostureOverlay({ upperJoints });
          if (sk.phaseTime >= reachDur && Math.abs(errH) <= 0.45) {
            if (physics) {
              physics.setKinematic(objNow.id, true, { carried: true, disableCreatureCollision: true });
            }
            carriedObject = {
              id: objNow.id,
              name: objNow.name,
              archetype: objNow.archetype,
              affordances: objNow.affordances,
              massKg: objNow.massKg,
              halfExtents: objNow.halfExtents,
              attachOffset: { x: 0, y: 0, z: 0 },
            };
            lastPalmWorld = null;
            emit('object_picked_up', {
              id: objNow.id,
              name: objNow.name,
              archetype: objNow.archetype,
              massKg: objNow.massKg,
            });
            sk.phase = 'lift';
            sk.phaseTime = 0;
          } else if (sk.phaseTime >= 1.6) {
            finishActiveSkill('failed', 'blocked');
          }
        } else {
          // Lift smoothly to carry pose
          sk.phaseTime += dt;
          const liftDur = 0.45;
          const u = smoothstep(0, liftDur, sk.phaseTime);
          controller.setCommand({ speed: 0, turnRate: 0, stop: false });
          controller.setPostureOverlay({
            upperJoints: {
              shoulder_elv_r: { value: 0.44, weight: u },
              elv_angle_r: { value: 0.96, weight: u },
              shoulder_rot_r: { value: 0.18, weight: u },
              elbow_flexion_r: { value: 1.05, weight: u },
              T12_L1_FE: { value: 0, weight: u },
            },
          });
          syncCarriedBody(dt);
          if (sk.phaseTime >= liftDur) {
            const palm = getCreaturePalmWorld();
            const tfAfter = physics?.getTransform(objNow.id);
            const carryErr = tfAfter
              ? Math.hypot(tfAfter.position.x - palm.x, tfAfter.position.y - palm.y, tfAfter.position.z - palm.z)
              : 0;
            finishActiveSkill('done', null, {
              objectId: objNow.id,
              name: objNow.name,
              ikErrorM: Number(sk.ikErrM.toFixed(4)),
              carryErrorM: Number(carryErr.toFixed(4)),
            });
          }
        }
        break;
      }

      case 'drop': {
        const dur = 0.35;
        controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
        const u = smoothstep(0, dur, sk.elapsed);
        controller.setPostureOverlay({
          upperJoints: {
            shoulder_elv_r: { value: 0.32, weight: 1 - u },
            elbow_flexion_r: { value: 0.35, weight: 1 - u },
          },
        });
        if (!sk.didAct && sk.elapsed >= 0.18) {
          sk.didAct = true;
          const rel = releaseCarriedObject(null, 'drop_skill');
          sk.droppedName = rel?.name || sk.data.label;
          sk.droppedId = rel?.id || sk.data.objectId;
        }
        if (sk.elapsed >= dur) {
          finishActiveSkill('done', null, {
            objectId: sk.droppedId || sk.data.objectId,
            name: sk.droppedName || sk.data.label,
          });
        }
        break;
      }

      case 'place': {
        if (sk.phase === 'approach' && sk.data.approachPath) {
          const distT = Math.hypot(sk.data.targetX - state.position.x, sk.data.targetZ - state.position.z);
          if (distT <= 0.9) {
            sk.phase = 'place_reach';
            sk.phaseTime = 0;
          } else {
            const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.0, true, 0.55, true);
            if (done === 'blocked') {
              finishActiveSkill('failed', state.blockedReason || 'blocked');
              break;
            }
            if (done === true) {
              sk.phase = 'place_reach';
              sk.phaseTime = 0;
            }
          }
        } else {
          if (sk.phase === 'approach') {
            sk.phase = 'place_reach';
            sk.phaseTime = 0;
          }
          sk.phaseTime += dt;
          const targetH = Math.atan2(-(sk.data.targetZ - state.position.z), sk.data.targetX - state.position.x);
          const errH = wrapAngle(targetH - state.heading);
          controller.setCommand({
            speed: 0,
            turnRate: Math.abs(errH) > 0.08 ? clamp(errH * 3.5, -1.7, 1.7) : 0,
            stop: state.speed > 0.05,
          });
          const curPose = controller.getPose();
          const placeY = sk.data.targetGroundH + (carriedObject?.halfExtents?.y ?? 0.2);
          const ikRes = solveArmIk({
            solver: controller.solver,
            side: 'r',
            targetWorld: { x: sk.data.targetX, y: placeY, z: sk.data.targetZ },
            creaturePos: { x: state.position.x, baseY: state.baseY, z: state.position.z, heading: state.heading },
            basePose: curPose,
            seedArmJoints: sk.ikArmJoints,
            maxIters: 16,
          });
          sk.ikArmJoints = ikRes.jointValues;
          const w = smoothstep(0, 0.45, sk.phaseTime);
          const upperJoints = { T12_L1_FE: { value: -0.15, weight: w } };
          for (const [jn, jv] of Object.entries(ikRes.jointValues)) {
            upperJoints[jn] = { value: jv, weight: w };
          }
          controller.setPostureOverlay({ upperJoints });
          syncCarriedBody(dt);
          if (!sk.didAct && sk.phaseTime >= 0.48) {
            sk.didAct = true;
            if (carriedObject && physics) {
              const halfY = carriedObject.halfExtents?.y ?? 0.18;
              physics.setNextKinematicTransform(
                carriedObject.id,
                { x: sk.data.targetX, y: sk.data.targetGroundH + halfY + 0.03, z: sk.data.targetZ },
                yawQuat(state.heading)
              );
            }
            releaseCarriedObject({ x: 0, y: -0.05, z: 0 }, 'place_skill');
          }
          if (sk.phaseTime >= 0.72) {
            finishActiveSkill('done', null, {
              objectId: sk.data.objectId,
              x: Number(sk.data.targetX.toFixed(2)),
              z: Number(sk.data.targetZ.toFixed(2)),
            });
          }
        }
        break;
      }

      case 'push': {
        const objNow = getDynamicObjectById(sk.data.objectId);
        if (!objNow) {
          finishActiveSkill('failed', 'object_missing');
          break;
        }
        if (sk.phase === 'approach') {
          const distToObj0 = Math.hypot(objNow.position.x - state.position.x, objNow.position.z - state.position.z);
          const contactRange0 = Math.max(0.9, (objNow.halfExtents?.x ?? 0.3) + (objNow.halfExtents?.z ?? 0.3) + 0.65);
          const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.05, true, 0.45, true);
          if (done === 'blocked') {
            finishActiveSkill('failed', state.blockedReason || 'blocked');
            break;
          }
          const dStand = Math.hypot(sk.data.approachGoal.x - state.position.x, sk.data.approachGoal.z - state.position.z);
          if (done === true || dStand < 0.42 || distToObj0 <= contactRange0) {
            sk.phase = 'push';
            sk.phaseTime = 0;
            sk.pushContactTime = 0;
            sk.didBreakawayImpulse = false;
          }
        } else {
          sk.phaseTime += dt;
          const toObjH = Math.atan2(-(objNow.position.z - state.position.z), objNow.position.x - state.position.x);
          const errH = wrapAngle(toObjH - state.heading);
          const distToObj = Math.hypot(objNow.position.x - state.position.x, objNow.position.z - state.position.z);
          const contactRange = Math.max(0.95, (objNow.halfExtents?.x ?? 0.3) + (objNow.halfExtents?.z ?? 0.3) + 0.72);
          const inRange = distToObj <= contactRange && Math.abs(errH) < 0.6;
          if (inRange) {
            sk.pushContactTime = (sk.pushContactTime || 0) + dt;
          }
          const u = smoothstep(0, 0.25, sk.pushContactTime || 0);
          controller.setCommand({
            speed: Math.abs(errH) < 0.6 ? (distToObj > contactRange * 0.65 ? 1.0 : 0.75) : 0,
            turnRate: clamp(errH * 3.8, -1.8, 1.8),
            stop: false,
          });
          controller.setPostureOverlay({
            upperJoints: {
              pelvis_tilt: { value: -0.14, weight: u },
              T12_L1_FE: { value: -0.16, weight: u },
              shoulder_elv_r: { value: 1.32, weight: u },
              shoulder_elv_l: { value: 1.32, weight: u },
              elv_angle_r: { value: 1.35, weight: u },
              elv_angle_l: { value: 1.35, weight: u },
              elbow_flexion_r: { value: 0.38, weight: u },
              elbow_flexion_l: { value: 0.38, weight: u },
            },
          });

          const ct = sk.pushContactTime || 0;
          if (physics && inRange && ct >= 0.12 && ct <= 1.25) {
            // Physical push force via hands/KCC contact (~190 N sustained + crisp breakaway shove against static friction)
            const impMag = (sk.didBreakawayImpulse ? 190 : 520) * dt;
            sk.didBreakawayImpulse = true;
            physics.applyImpulse(objNow.id, {
              x: sk.data.pushDir.x * impMag,
              y: impMag * 0.08,
              z: sk.data.pushDir.z * impMag,
            }, true);
          }

          if (ct >= 1.35 || sk.phaseTime >= 4.0) {
            const after = getDynamicObjectById(objNow.id) || objNow;
            const disp = Math.hypot(after.position.x - sk.data.startObjPos.x, after.position.z - sk.data.startObjPos.z);
            const isHeavy = (objNow.massKg ?? 0) >= 120 || (Array.isArray(objNow.affordances) && objNow.affordances.includes('heavy'));
            if (disp < 0.08 && (isHeavy || (objNow.massKg ?? 0) >= 60)) {
              finishActiveSkill('failed', "can't budge", {
                objectId: objNow.id,
                name: objNow.name,
                massKg: Number((objNow.massKg ?? 0).toFixed(1)),
                displacementM: Number(disp.toFixed(3)),
              });
            } else {
              finishActiveSkill('done', null, {
                objectId: objNow.id,
                name: objNow.name,
                massKg: Number((objNow.massKg ?? 0).toFixed(1)),
                displacementM: Number(disp.toFixed(3)),
              });
            }
          }
        }
        break;
      }

      case 'sit_on': {
        const objNow = getDynamicObjectById(sk.data.objectId);
        if (!objNow) {
          finishActiveSkill('failed', 'object_missing');
          break;
        }
        if (sk.phase === 'approach') {
          const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.0, true, 0.55, true);
          if (done === 'blocked') {
            finishActiveSkill('failed', state.blockedReason || 'blocked');
            break;
          }
          const dStand = Math.hypot(sk.data.approachGoal.x - state.position.x, sk.data.approachGoal.z - state.position.z);
          if (done === true || dStand < 0.5) {
            sk.phase = 'turn';
            sk.phaseTime = 0;
          }
        } else if (sk.phase === 'turn') {
          sk.phaseTime += dt;
          const errH = wrapAngle(sk.data.seatHeading - state.heading);
          controller.setCommand({
            speed: 0,
            turnRate: clamp(errH * 3.5, -1.8, 1.8),
            stop: state.speed > 0.05,
          });
          if (Math.abs(errH) < 0.14 || sk.phaseTime >= 1.4) {
            sk.phase = 'sit';
            sk.phaseTime = 0;
            sk.sitStartX = state.position.x;
            sk.sitStartZ = state.position.z;
            if (physics?.setCreatureCollision) {
              physics.setCreatureCollision(objNow.id, false);
            }
          }
        } else {
          sk.phaseTime += dt;
          const dur = sk.args.seconds ?? 4.0;
          const w = smoothstep(0, 0.6, sk.phaseTime);
          const seatAnchorX = objNow.position.x + Math.cos(sk.data.seatHeading) * 0.14;
          const seatAnchorZ = objNow.position.z - Math.sin(sk.data.seatHeading) * 0.14;
          const gH = terrain.sampleHeight(seatAnchorX, seatAnchorZ);
          const seatWorldY = objNow.archetype === 'bench'
            ? objNow.position.y + 0.045
            : objNow.archetype === 'chair'
              ? objNow.position.y + 0.03
              : objNow.position.y + (objNow.halfExtents?.y ?? 0.22);

          // Lower pelvis directly onto seat top (groundRefY controls resting elevation, pelvisTyOffset = 0 in standing vs lowered in sit)
          const sitGroundRef = lerpNum(gH, seatWorldY - 0.52, w);
          controller.setAirbornePose({
            active: true,
            x: lerpNum(sk.sitStartX, seatAnchorX, w),
            z: lerpNum(sk.sitStartZ, seatAnchorZ, w),
            heading: sk.data.seatHeading,
            groundRefY: sitGroundRef,
            pelvisAirOffsetY: 0,
          });
          // Re-enable KCC grounding smoothly while seated at elevated hip-to-seat level
          controller.setAirbornePose({ active: false });
          controller.setCommand({ speed: 0, turnRate: 0, stop: false });
          controller.setPostureOverlay({
            disableStancePin: true,
            overrideFootGrounding: true,
            groundRefY: sitGroundRef,
            pelvisTyOffset: lerpNum(0, -0.42, w),
            legJoints: {
              hip_flexion_r: { value: 1.54, weight: w }, // ~88 deg
              hip_flexion_l: { value: 1.54, weight: w },
              knee_angle_r: { value: 1.56, weight: w }, // ~89 deg
              knee_angle_l: { value: 1.56, weight: w },
              ankle_angle_r: { value: -0.05, weight: w },
              ankle_angle_l: { value: -0.05, weight: w },
            },
            upperJoints: {
              pelvis_tilt: { value: 0.06, weight: w },
              L5_S1_FE: { value: -0.05, weight: w },
              shoulder_elv_r: { value: 0.24, weight: w },
              shoulder_elv_l: { value: 0.24, weight: w },
              elbow_flexion_r: { value: 0.58, weight: w },
              elbow_flexion_l: { value: 0.58, weight: w },
            },
          });

          if (sk.phaseTime >= dur) {
            postureState = 'sitting';
            seatedTargetRef = { id: objNow.id, groundRefY: sitGroundRef };
            const postState = controller.getTelemetry();
            activeSkill = null;
            const out = {
              skill: 'sit_on',
              args: sk.args,
              status: 'done',
              reason: null,
              durationSec: Number(sk.elapsed.toFixed(2)),
              measured: {
                posture: 'sitting',
                objectId: objNow.id,
                seatHeightM: Number((seatWorldY - gH).toFixed(3)),
                pelvisY: Number(postState.position.y.toFixed(3)),
                groundY: Number(gH.toFixed(3)),
              },
            };
            recordOutcome(out);
            emit('skill_end', out);
          }
        }
        break;
      }

      case 'climb_onto': {
        const objNow = getDynamicObjectById(sk.data.objectId);
        if (!objNow) {
          finishActiveSkill('failed', 'object_missing');
          break;
        }
        if (sk.phase === 'approach') {
          const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.0, true, 0.6, true);
          if (done === 'blocked') {
            finishActiveSkill('failed', state.blockedReason || 'blocked');
            break;
          }
          const dStand = Math.hypot(sk.data.approachGoal.x - state.position.x, sk.data.approachGoal.z - state.position.z);
          if (done === true || dStand < 0.72) {
            sk.phase = 'climb';
            sk.phaseTime = 0;
            sk.climbStartX = state.position.x;
            sk.climbStartZ = state.position.z;
            sk.climbStartGroundH = terrain.sampleHeight(state.position.x, state.position.z);
            if (physics?.setCreatureCollision) {
              physics.setCreatureCollision(objNow.id, false);
            }
          }
        } else {
          sk.phaseTime += dt;
          const isMantle = sk.data.mode === 'mantle';
          const dur = isMantle ? 1.15 : 0.75;
          const u = smoothstep(0, dur, sk.phaseTime);
          const climbH = Math.atan2(-(objNow.position.z - sk.climbStartZ), objNow.position.x - sk.climbStartX);
          const topY = objNow.position.y + (objNow.halfExtents?.y ?? 0.35);
          const arcLift = Math.sin(Math.PI * u) * (isMantle ? 0.18 : 0.12);
          const curRefY = lerpNum(sk.climbStartGroundH, topY, smoothstep(0.18, 0.85, u));

          controller.setAirbornePose({
            active: true,
            x: lerpNum(sk.climbStartX, objNow.position.x, smoothstep(0.2, 0.9, u)),
            z: lerpNum(sk.climbStartZ, objNow.position.z, smoothstep(0.2, 0.9, u)),
            heading: climbH,
            groundRefY: curRefY,
            pelvisAirOffsetY: arcLift,
          });
          controller.setPostureOverlay({
            disableStancePin: true,
            legJoints: {
              hip_flexion_r: { value: isMantle ? 0.95 * Math.sin(Math.PI * u) : 0.85 * Math.sin(Math.PI * u), weight: 1 },
              hip_flexion_l: { value: 0.45 * Math.sin(Math.PI * u), weight: 1 },
              knee_angle_r: { value: 1.25 * Math.sin(Math.PI * u), weight: 1 },
              knee_angle_l: { value: 0.65 * Math.sin(Math.PI * u), weight: 1 },
            },
            upperJoints: isMantle
              ? {
                  shoulder_elv_r: { value: 1.45 * (1 - smoothstep(0.55, 1.0, u)), weight: 1 },
                  shoulder_elv_l: { value: 1.45 * (1 - smoothstep(0.55, 1.0, u)), weight: 1 },
                  elbow_flexion_r: { value: 0.85 * Math.sin(Math.PI * u), weight: 1 },
                  elbow_flexion_l: { value: 0.85 * Math.sin(Math.PI * u), weight: 1 },
                  pelvis_tilt: { value: -0.22 * Math.sin(Math.PI * u), weight: 1 },
                }
              : {},
          });

          if (sk.phaseTime >= dur) {
            controller.setAirbornePose({
              active: true,
              x: objNow.position.x,
              z: objNow.position.z,
              heading: climbH,
              groundRefY: topY,
              pelvisAirOffsetY: 0,
            });
            controller.setAirbornePose({ active: false });
            postureState = 'perched';
            seatedTargetRef = { id: objNow.id, groundRefY: topY };
            controller.setPostureOverlay({
              disableStancePin: true,
              overrideFootGrounding: true,
              groundRefY: topY,
            });
            activeSkill = null;
            const out = {
              skill: 'climb_onto',
              args: sk.args,
              status: 'done',
              reason: null,
              durationSec: Number(sk.elapsed.toFixed(2)),
              measured: {
                objectId: objNow.id,
                mode: sk.data.mode,
                topY: Number(topY.toFixed(3)),
                climbHeightM: Number(sk.data.climbHeightM.toFixed(3)),
              },
            };
            recordOutcome(out);
            emit('skill_end', out);
          }
        }
        break;
      }

      case 'use_tool': {
        if (!carriedObject) {
          finishActiveSkill('failed', 'no_tool');
          break;
        }
        if (sk.phase === 'approach' && sk.data.approachPath) {
          const distT = Math.hypot(sk.data.targetX - state.position.x, sk.data.targetZ - state.position.z);
          if (distT <= 1.25) {
            sk.phase = 'swing';
            sk.phaseTime = 0;
          } else {
            const done = stepApproachPath(dt, sk.data.approachPath, sk.data.approachGoal, 1.0, true, 0.7, true);
            if (done === 'blocked') {
              finishActiveSkill('failed', state.blockedReason || 'blocked');
              break;
            }
            if (done === true) {
              sk.phase = 'swing';
              sk.phaseTime = 0;
            }
          }
        } else {
          if (sk.phase === 'approach') {
            sk.phase = 'swing';
            sk.phaseTime = 0;
          }
          sk.phaseTime += dt;
          const digH = terrain.sampleHeight(sk.data.targetX, sk.data.targetZ);
          const targetHeading = Math.atan2(-(sk.data.targetZ - state.position.z), sk.data.targetX - state.position.x);
          const errH = wrapAngle(targetHeading - state.heading);
          controller.setCommand({
            speed: 0,
            turnRate: Math.abs(errH) > 0.08 ? clamp(errH * 3.8, -1.8, 1.8) : 0,
            stop: state.speed > 0.05,
          });

          const swingDur = 1.05;
          const u = clamp(sk.phaseTime / swingDur, 0, 1);
          // Raise shovel (0..0.35), strike ground (0.35..0.62), follow-through/lift (0.62..1.0)
          const strikeY = digH + 0.08;
          const raiseY = digH + 0.72;
          const tgtY = u < 0.35
            ? lerpNum(digH + 0.45, raiseY, smoothstep(0, 0.35, u))
            : u < 0.62
              ? lerpNum(raiseY, strikeY, smoothstep(0.35, 0.62, u))
              : lerpNum(strikeY, digH + 0.42, smoothstep(0.62, 1.0, u));

          const curPose = controller.getPose();
          const ikRes = solveArmIk({
            solver: controller.solver,
            side: 'r',
            targetWorld: { x: sk.data.targetX, y: tgtY, z: sk.data.targetZ },
            creaturePos: { x: state.position.x, baseY: state.baseY, z: state.position.z, heading: state.heading },
            basePose: curPose,
            seedArmJoints: sk.ikArmJoints,
            maxIters: 14,
          });
          sk.ikArmJoints = ikRes.jointValues;
          const trunkLean = u > 0.3 && u < 0.75 ? -0.22 * Math.sin(Math.PI * ((u - 0.3) / 0.45)) : 0;
          const upperJoints = {
            T12_L1_FE: { value: trunkLean, weight: 1 },
            T1_head_neck_FE: { value: 0.2, weight: 1 },
          };
          for (const [jn, jv] of Object.entries(ikRes.jointValues)) {
            upperJoints[jn] = { value: jv, weight: 1 };
          }
          controller.setPostureOverlay({ upperJoints });
          syncCarriedBody(dt);

          if (!sk.didAct && sk.phaseTime >= 0.62) {
            sk.didAct = true;
            const editRes = terrainEdits.addDig({ x: sk.data.targetX, z: sk.data.targetZ });
            sk.digResult = editRes;
            if (editRes.ok) {
              if (typeof onDigVisual === 'function') {
                onDigVisual({
                  x: editRes.edit.x,
                  z: editRes.edit.z,
                  radius: editRes.edit.radius,
                  centerHeight: editRes.centerHeight,
                  bounds: editRes.bounds,
                  kind: 'dig',
                });
              }
              emit('terrain_dug', {
                x: editRes.edit.x,
                z: editRes.edit.z,
                depthM: Math.abs(editRes.edit.delta),
                centerHeight: editRes.centerHeight,
                editCount: editRes.editCount,
                toolId: carriedObject.id,
              });
            }
          }

          if (sk.phaseTime >= swingDur) {
            if (!sk.digResult?.ok) {
              finishActiveSkill('failed', sk.digResult?.reason || 'dig_failed');
            } else {
              finishActiveSkill('done', null, {
                tool: 'dig',
                x: sk.digResult.edit.x,
                z: sk.digResult.edit.z,
                centerHeight: Number(sk.digResult.centerHeight.toFixed(3)),
                rawHeight: Number(sk.digResult.rawHeight.toFixed(3)),
                editCount: sk.digResult.editCount,
                rebuildMs: Number((sk.digResult.rebuildMs ?? 0).toFixed(2)),
              });
            }
          }
        }
        break;
      }

      case 'build_structure': {
        const d = sk.data;
        const dur = d.buildDur || 1.35;
        const tgtX = d.layout ? d.layout.anchor.x : d.targetX;
        const tgtZ = d.layout ? d.layout.anchor.z : d.targetZ;
        const targetH = Math.atan2(-(tgtZ - state.position.z), tgtX - state.position.x);
        const errH = wrapAngle(targetH - state.heading);
        controller.setCommand({
          speed: 0,
          turnRate: Math.abs(errH) > 0.1 ? clamp(errH * 3.5, -1.8, 1.8) : 0,
          stop: state.speed > 0.05,
        });
        const u = clamp(sk.elapsed / dur, 0, 1);
        const w = u < 0.18 ? smoothstep(0, 0.18, u) : (u > 0.85 ? 1 - smoothstep(0.85, 1.0, u) : 1);
        const sweep = Math.sin(sk.elapsed * 5.2) * 0.24;
        controller.setPostureOverlay({
          upperJoints: {
            T12_L1_FE: { value: -0.14, weight: w },
            T1_head_neck_FE: { value: 0.12, weight: w },
            shoulder_elv_r: { value: 1.38 + sweep * 0.25, weight: w },
            shoulder_elv_l: { value: 1.38 - sweep * 0.25, weight: w },
            elv_angle_r: { value: 1.05 + sweep, weight: w },
            elv_angle_l: { value: 1.05 - sweep, weight: w },
            elbow_flexion_r: { value: 0.42, weight: w },
            elbow_flexion_l: { value: 0.42, weight: w },
          },
        });
        if (!sk.didEmitHalo) {
          sk.didEmitHalo = true;
          emit('structure_materializing', {
            kind: d.kind,
            material: d.material || 'soil',
            anchor: d.layout?.anchor || { x: tgtX, y: terrain.sampleHeight(tgtX, tgtZ), z: tgtZ },
            radius: d.layout?.coverageRadius || 1.2,
            durationS: dur,
          });
        }
        // Only commit physically to Rapier + StructureManager when full build gesture completes!
        // Interruption prior to completion leaves ZERO half-built orphan colliders.
        if (!sk.didAct && sk.elapsed >= dur) {
          sk.didAct = true;
          if (d.kind === 'pit' || d.kind === 'berm') {
            const editRes = d.kind === 'berm'
              ? terrainEdits.addBerm({ x: d.targetX, z: d.targetZ })
              : terrainEdits.addDig({ x: d.targetX, z: d.targetZ });
            if (!editRes?.ok) {
              finishActiveSkill('failed', editRes?.reason || 'terrain_edit_failed');
            } else {
              if (typeof onDigVisual === 'function') {
                onDigVisual({
                  x: editRes.edit.x,
                  z: editRes.edit.z,
                  radius: editRes.edit.radius,
                  centerHeight: editRes.centerHeight,
                  bounds: editRes.bounds,
                  kind: d.kind,
                });
              }
              finishActiveSkill('done', null, {
                kind: d.kind,
                x: editRes.edit.x,
                z: editRes.edit.z,
                centerHeight: Number(editRes.centerHeight.toFixed(3)),
              });
            }
          } else {
            const placeRes = structureManager.placeStructure(d.layout, {
              owner: 'creature',
              persistent: Boolean(d.persistent),
            });
            if (!placeRes?.ok) {
              finishActiveSkill('failed', placeRes?.reason || 'place_failed');
            } else {
              const st = placeRes.structure;
              finishActiveSkill('done', null, {
                structureId: st.id,
                kind: st.kind,
                material: st.material,
                matterCost: st.matterCost,
                matterRemaining: structureManager.getMatterBudget(),
                totalStrengthJ: st.totalStrengthJ,
                reachableSpanM: d.validationCheck?.reachableSpanM ?? null,
              });
            }
          }
        }
        break;
      }

      case 'fortify': {
        const d = sk.data;
        if (sk.phase === 'approach' && d.approachPath) {
          const distT = Math.hypot(d.targetX - state.position.x, d.targetZ - state.position.z);
          if (distT <= 2.6) {
            sk.phase = 'work';
            sk.phaseTime = 0;
          } else {
            const done = stepApproachPath(dt, d.approachPath, d.approachGoal, 1.1, true, 0.65);
            if (done === 'blocked') {
              finishActiveSkill('failed', state.blockedReason || 'blocked');
              break;
            }
            if (done === true) {
              sk.phase = 'work';
              sk.phaseTime = 0;
            }
          }
        } else {
          if (sk.phase === 'approach') {
            sk.phase = 'work';
            sk.phaseTime = 0;
          }
          sk.phaseTime += dt;
          controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
          const u = clamp(sk.phaseTime / 1.05, 0, 1);
          const w = Math.sin(Math.PI * u);
          controller.setPostureOverlay({
            upperJoints: {
              shoulder_elv_r: { value: 1.25, weight: w },
              shoulder_elv_l: { value: 1.25, weight: w },
              elbow_flexion_r: { value: 0.55, weight: w },
              elbow_flexion_l: { value: 0.55, weight: w },
            },
          });
          if (!sk.didAct && sk.phaseTime >= 1.05) {
            sk.didAct = true;
            const res = structureManager.fortifyStructure(d.structureId);
            if (!res.ok) {
              finishActiveSkill('failed', res.reason || 'fortify_failed');
            } else {
              finishActiveSkill('done', null, {
                structureId: d.structureId,
                repairedParts: res.repairedParts,
                remainingStrengthJ: res.structure.remainingStrengthJ,
              });
            }
          }
        }
        break;
      }

      case 'dismantle': {
        const d = sk.data;
        if (sk.phase === 'approach' && d.approachPath) {
          const distT = Math.hypot(d.targetX - state.position.x, d.targetZ - state.position.z);
          if (distT <= 3.2) {
            sk.phase = 'work';
            sk.phaseTime = 0;
          } else {
            const done = stepApproachPath(dt, d.approachPath, d.approachGoal, 1.1, true, 0.7);
            if (done === 'blocked') {
              finishActiveSkill('failed', state.blockedReason || 'blocked');
              break;
            }
            if (done === true) {
              sk.phase = 'work';
              sk.phaseTime = 0;
            }
          }
        } else {
          if (sk.phase === 'approach') {
            sk.phase = 'work';
            sk.phaseTime = 0;
          }
          sk.phaseTime += dt;
          controller.setCommand({ speed: 0, turnRate: 0, stop: state.speed > 0.05 });
          const w = Math.sin(Math.PI * clamp(sk.phaseTime / 0.85, 0, 1));
          controller.setPostureOverlay({
            upperJoints: {
              shoulder_elv_r: { value: 1.1, weight: w },
              shoulder_elv_l: { value: 1.1, weight: w },
            },
          });
          if (!sk.didAct && sk.phaseTime >= 0.85) {
            sk.didAct = true;
            const res = structureManager.dismantleStructure(d.structureId, 'creature');
            if (!res.ok) {
              finishActiveSkill('failed', res.reason || 'dismantle_failed');
            } else {
              finishActiveSkill('done', null, {
                structureId: d.structureId,
                refund: res.refund,
              });
            }
          }
        }
        break;
      }

      case 'retreat_to': {
        const d = sk.data;
        const done = stepApproachPath(dt, d.path, { x: d.targetX, z: d.targetZ }, d.speed || 1.42, true, 0.65);
        const rem = Math.hypot(d.targetX - state.position.x, d.targetZ - state.position.z);
        if (done === 'blocked') {
          finishActiveSkill('failed', state.blockedReason || 'blocked');
        } else if (done === true || rem <= 0.65 || sk.elapsed >= 12.0) {
          finishActiveSkill('done', null, {
            target: d.label,
            shelterId: d.shelterId,
            remainingDistM: Number(rem.toFixed(2)),
          });
        }
        break;
      }

      default:
        finishActiveSkill('failed', 'unknown_active_skill');
        break;
    }
  }

  function lerpNum(a, b, t) {
    return a + (b - a) * t;
  }

  function stepApproachPath(dt, path, finalGoal, speed = 1.0, allowScramble = true, arriveTol = 0.65, ignoreDynamicNav = false) {
    const sk = activeSkill;
    const state = controller.getTelemetry();
    if (!path || path.length === 0) return true;
    const goal = path[sk.wpIndex] ?? finalGoal;
    const dist = Math.hypot(goal.x - state.position.x, goal.z - state.position.z);
    if (dist < arriveTol) {
      if (sk.wpIndex < path.length - 1) {
        sk.wpIndex++;
      } else {
        return true;
      }
    }
    const curGoal = path[sk.wpIndex] ?? finalGoal;
    const targetH = Math.atan2(-(curGoal.z - state.position.z), curGoal.x - state.position.x);
    const err = wrapAngle(targetH - state.heading);
    if (state.blocked) {
      sk.blockedTimer += dt;
      if (sk.blockedTimer > 1.8) return 'blocked';
      controller.setCommand({
        speed: 0,
        turnRate: err >= 0 ? 1.5 : -1.5,
        stop: false,
        scramble: allowScramble,
        ignoreDynamicNav,
      });
      return false;
    }
    if (state.speed > 0.1) {
      sk.blockedTimer = 0;
    } else {
      sk.blockedTimer = Math.max(0, sk.blockedTimer - dt * 0.4);
    }
    const turnRate = clamp(err * 2.8, -1.85, 1.85);
    const rem = Math.hypot(finalGoal.x - state.position.x, finalGoal.z - state.position.z);
    const desiredSpeed = Math.abs(err) > 0.45 ? 0 : clamp(speed * Math.cos(err) * Math.min(1, rem / 1.5 + 0.4), 0.4, speed);
    controller.setCommand({ speed: desiredSpeed, turnRate, stop: false, scramble: allowScramble, ignoreDynamicNav });
    return false;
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
      // Hold natural right-arm carry pose if carrying an item while idle/walking
      if (carriedObject) {
        controller.setPostureOverlay({
          upperJoints: {
            shoulder_elv_r: 0.42,
            elv_angle_r: 0.95,
            shoulder_rot_r: 0.16,
            elbow_flexion_r: 1.02,
          },
        });
      }
      controller.setCommand({ speed: 0, turnRate: 0, stop: false });
    } else if ((postureState === 'sitting' || postureState === 'perched') && seatedTargetRef) {
      // Keep sitting / perched overlay locked to current surface height
      const curState = controller.getTelemetry();
      if (postureState === 'sitting') {
        controller.setPostureOverlay({
          disableStancePin: true,
          overrideFootGrounding: true,
          groundRefY: seatedTargetRef.groundRefY,
          pelvisTyOffset: -0.42,
          legJoints: {
            hip_flexion_r: 1.54,
            hip_flexion_l: 1.54,
            knee_angle_r: 1.56,
            knee_angle_l: 1.56,
            ankle_angle_r: -0.05,
            ankle_angle_l: -0.05,
          },
        });
      } else {
        const objNow = getDynamicObjectById(seatedTargetRef.id);
        const topY = objNow ? objNow.position.y + (objNow.halfExtents?.y ?? 0.35) : seatedTargetRef.groundRefY;
        controller.setPostureOverlay({
          disableStancePin: true,
          overrideFootGrounding: true,
          groundRefY: topY,
        });
      }
      controller.setCommand({ speed: 0, turnRate: 0, stop: curState.speed > 0.05 });
    }
  }

  function reset() {
    if (seatedTargetRef?.id && physics?.setCreatureCollision) {
      physics.setCreatureCollision(seatedTargetRef.id, true);
    }
    if (carriedObject) {
      releaseCarriedObject({ x: 0, y: 0, z: 0 }, 'reset');
    }
    clearMotionOverrides();
    activeSkill = null;
    planQueue = [];
    postureState = 'standing';
    seatedTargetRef = null;
    attentionOverlay = null;
    lastInterruption = null;
  }

  /**
   * S1b Obstruction resolution when path or doorway is blocked:
   * 1) push if light movable body nearby, 2) climb if climbable <= 0.9m,
   * 3) dismantle if creature-owned blocking structure, 4) dig bypass if carrying shovel,
   * 5) go around or note obstruction in memory.
   */
  function resolveObstruction(blockerInfo = null) {
    const state = controller.getTelemetry();
    const dynList = listDynamicObjects();
    const nearbyDyn = dynList
      .filter((o) => !o.isCarried && Math.hypot(o.position.x - state.position.x, o.position.z - state.position.z) <= 2.4)
      .sort((a, b) => Math.hypot(a.position.x - state.position.x, a.position.z - state.position.z) - Math.hypot(b.position.x - state.position.x, b.position.z - state.position.z));

    for (const obj of nearbyDyn) {
      if ((obj.massKg ?? 999) <= 60) {
        const perp = (Math.atan2(-(obj.position.z - state.position.z), obj.position.x - state.position.x) * 180) / Math.PI + 65;
        const pushRes = startSkill('push', { object: obj.id, dir: perp });
        if (pushRes.ok) {
          return { action: 'push', objectId: obj.id, name: obj.name };
        }
      }
      if (Array.isArray(obj.affordances) && obj.affordances.includes('climbable') && ((obj.halfExtents?.y ?? 0.5) * 2 <= 0.9)) {
        const climbRes = startSkill('climb_onto', { object: obj.id });
        if (climbRes.ok) {
          return { action: 'climb_onto', objectId: obj.id, name: obj.name };
        }
      }
    }

    if (structureManager) {
      const nearestStruct = structureManager.resolveStructureRef(null, state.position);
      if (
        nearestStruct &&
        nearestStruct.owner === 'creature' &&
        Math.hypot(nearestStruct.anchor.x - state.position.x, nearestStruct.anchor.z - state.position.z) <= 3.0
      ) {
        const disRes = startSkill('dismantle', { structure: nearestStruct.id });
        if (disRes.ok) {
          return { action: 'dismantle', structureId: nearestStruct.id };
        }
      }
    }

    if (carriedObject && Array.isArray(carriedObject.affordances) && carriedObject.affordances.includes('tool_dig')) {
      const sideHeading = state.heading + Math.PI * 0.35;
      const digRes = startSkill('use_tool', {
        tool: 'dig',
        x: state.position.x + Math.cos(sideHeading) * 1.15,
        z: state.position.z - Math.sin(sideHeading) * 1.15,
      });
      if (digRes.ok) {
        return { action: 'dig_bypass' };
      }
    }

    const note = blockerInfo?.note || (nearbyDyn[0] ? `Heavy obstacle (${nearbyDyn[0].name}, ${Math.round(nearbyDyn[0].massKg)}kg) blocking path` : 'Path obstructed');
    if (learningController?.updateObstruction) {
      learningController.updateObstruction(3.5, true, note);
    }
    emit('obstruction_noted', { note, blocker: nearbyDyn[0]?.id || null });
    return { action: 'noted', note };
  }

  return {
    SKILL_CATALOG,
    prepareSkill,
    startSkill,
    setPlan,
    interruptActive,
    triggerAttentionCue,
    resolveObstruction,
    syncCarriedBody,
    releaseCarriedObject,
    getCarriedObject: () => (carriedObject ? { ...carriedObject } : null),
    listDynamicObjects,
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
            phase: activeSkill.name === 'jump' ? activeSkill.jumpPhase : activeSkill.phase,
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
