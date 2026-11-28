/**
 * I1 & H1c Rule-Based Reflexes & Hit Reactions (faster than the cortex).
 * Handles:
 *  - H1c pinch-hold of creature capsule ('held')
 *  - Ballistic threat reflexes: 'dodge' (<= 2.2 m/s perpendicular/walkable sidestep) and 'flinch' (< 0.6 s)
 *  - Dynamic/hand impact reactions: 'stagger' (light hit) and 'knockdown' (heavy hit, ~3.4 s input-locked)
 *
 * Pure engine module — zero Three.js or DOM imports.
 */

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

export const DODGE_MAX_SPEED_MPS = 2.2;
export const DODGE_CLEARANCE_M = 1.65;
export const FLINCH_TTI_THRESHOLD_S = 0.6;
export const LIGHT_HIT_ENERGY_J = 8;
export const HEAVY_HIT_ENERGY_J = 85;

export function createReactionsController({
  controller,
  skillExecutor = null,
  physicsWorld = null,
  handController = null,
  navigation = null,
  terrain = null,
  onEvent = null,
} = {}) {
  if (!controller) {
    throw new Error('createReactionsController requires creature controller');
  }

  let activeReaction = null; // null | { type, elapsed, duration, ... }
  let hitCooldown = 0;
  let heldTime = 0;
  let wasHeld = false;
  let heldAnchorHeightOffset = 0.92;

  const stats = {
    dodgeCount: 0,
    flinchCount: 0,
    staggerCount: 0,
    knockdownCount: 0,
    heldCount: 0,
    hitCount: 0,
    lastReaction: null,
  };

  function emit(type, payload = {}) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload });
      } catch {
        // ignore listener failure
      }
    }
  }

  function interruptSkillRule(ruleReason) {
    if (skillExecutor && typeof skillExecutor.interruptActive === 'function') {
      skillExecutor.interruptActive(`RULE:${ruleReason}`);
    }
  }

  function pickBestDodgeDirection(pos, heading, threat) {
    const vx = threat.velocity?.x ?? 0;
    const vz = threat.velocity?.z ?? 0;
    const vHoriz = Math.hypot(vx, vz);
    const ix = threat.impactPos?.x ?? pos.x;
    const iz = threat.impactPos?.z ?? pos.z;

    let candDirs = [];
    if (vHoriz >= 0.35) {
      // Perpendicular to object velocity
      const px = -vz / vHoriz;
      const pz = vx / vHoriz;
      candDirs.push({ dx: px, dz: pz }, { dx: -px, dz: -pz });
    } else {
      // Nearly vertical drop: move away from impact center or lateral to heading
      const rx = pos.x - ix;
      const rz = pos.z - iz;
      const rLen = Math.hypot(rx, rz);
      const sx = -Math.sin(heading);
      const sz = -Math.cos(heading);
      if (rLen >= 0.12) {
        candDirs.push({ dx: rx / rLen, dz: rz / rLen });
      }
      candDirs.push(
        { dx: sx, dz: sz },
        { dx: -sx, dz: -sz },
        { dx: Math.cos(heading), dz: -Math.sin(heading) },
        { dx: -Math.cos(heading), dz: Math.sin(heading) }
      );
    }

    const neededClear = Math.max(DODGE_CLEARANCE_M, 1.4 + (threat.impactRadius ?? 0));
    let best = null;
    for (const c of candDirs) {
      const test1 = { x: pos.x + c.dx * 1.1, z: pos.z + c.dz * 1.1 };
      const test2 = { x: pos.x + c.dx * neededClear, z: pos.z + c.dz * neededClear };
      const walk1 = navigation ? navigation.isTraversable(test1.x, test1.z, { allowScramble: true }) : controller.isWalkable(test1.x, test1.z, true);
      const walk2 = navigation ? navigation.isTraversable(test2.x, test2.z, { allowScramble: true }) : controller.isWalkable(test2.x, test2.z, true);
      const endDist = Math.hypot(test2.x - ix, test2.z - iz);
      const score = (walk1 ? 10 : 0) + (walk2 ? 12 : 0) + endDist * 1.5;
      if (!best || score > best.score) {
        best = { dx: c.dx, dz: c.dz, clearDist: neededClear, score };
      }
    }
    return best || { dx: -Math.sin(heading), dz: -Math.cos(heading), clearDist: neededClear, score: 0 };
  }

  function startDodge(threat, state) {
    const dir = pickBestDodgeDirection(state.position, state.heading, threat);
    interruptSkillRule('dodge');
    const curImpactDist = Math.hypot(
      state.position.x - (threat.impactPos?.x ?? state.position.x),
      state.position.z - (threat.impactPos?.z ?? state.position.z)
    );
    const neededMove = clamp(dir.clearDist - curImpactDist + 0.35, 0.8, 2.3);
    const dur = clamp(neededMove / DODGE_MAX_SPEED_MPS + 0.16, 0.45, 1.25);

    activeReaction = {
      type: 'dodge',
      elapsed: 0,
      duration: dur,
      threatId: threat.id,
      impactPos: threat.impactPos ? { ...threat.impactPos } : { x: state.position.x, z: state.position.z },
      dirX: dir.dx,
      dirZ: dir.dz,
      clearDist: dir.clearDist,
    };
    stats.dodgeCount++;
    stats.lastReaction = 'dodge';
    emit('creature_dodge', {
      rule: 'RULE',
      threatId: threat.id,
      timeToImpact: threat.timeToImpact,
      energyJ: threat.energy,
      dir: { x: Number(dir.dx.toFixed(2)), z: Number(dir.dz.toFixed(2)) },
    });
  }

  function startFlinch(threat) {
    interruptSkillRule('flinch');
    controller.setLateralMove({ active: false });
    activeReaction = {
      type: 'flinch',
      elapsed: 0,
      duration: 0.72,
      threatId: threat?.id || null,
    };
    stats.flinchCount++;
    stats.lastReaction = 'flinch';
    emit('creature_flinch', {
      rule: 'RULE',
      threatId: threat?.id || null,
      timeToImpact: threat?.timeToImpact ?? null,
    });
  }

  function startStagger(contact) {
    interruptSkillRule('stagger');
    controller.setLateralMove({ active: false });
    activeReaction = {
      type: 'stagger',
      elapsed: 0,
      duration: 0.85,
      dirX: contact.dirX ?? 1,
      dirZ: contact.dirZ ?? 0,
      id: contact.id,
      archetype: contact.archetype || contact.sourceKind,
      energyJ: contact.energyJ,
    };
    stats.staggerCount++;
    stats.hitCount++;
    stats.lastReaction = 'stagger';
    emit('creature_hit', {
      rule: 'RULE',
      severity: 'light',
      reaction: 'stagger',
      objectId: contact.id,
      archetype: contact.archetype || contact.sourceKind,
      energyJ: Number((contact.energyJ ?? 0).toFixed(1)),
    });
  }

  function startKnockdown(contact) {
    interruptSkillRule('knockdown');
    controller.setLateralMove({ active: false });
    controller.setAirbornePose({ active: false });
    activeReaction = {
      type: 'knockdown',
      elapsed: 0,
      duration: 3.45,
      dirX: contact.dirX ?? 1,
      dirZ: contact.dirZ ?? 0,
      id: contact.id,
      archetype: contact.archetype || contact.sourceKind,
      energyJ: contact.energyJ,
    };
    stats.knockdownCount++;
    stats.hitCount++;
    stats.lastReaction = 'knockdown';
    emit('creature_hit', {
      rule: 'RULE',
      severity: 'heavy',
      reaction: 'knockdown',
      objectId: contact.id,
      archetype: contact.archetype || contact.sourceKind,
      energyJ: Number((contact.energyJ ?? 0).toFixed(1)),
    });
  }

  function finishActiveReaction() {
    if (!activeReaction) return;
    controller.setLateralMove({ active: false });
    controller.setPostureOverlay(null);
    activeReaction = null;
  }

  function stepReactionPose(dt, state) {
    if (!activeReaction) return;
    activeReaction.elapsed += dt;
    const u = clamp(activeReaction.elapsed / Math.max(0.05, activeReaction.duration), 0, 1);

    if (activeReaction.type === 'dodge') {
      controller.setCommand({ speed: 0, turnRate: 0, stop: false });
      const distFromImpact = Math.hypot(
        state.position.x - activeReaction.impactPos.x,
        state.position.z - activeReaction.impactPos.z
      );
      if (distFromImpact < activeReaction.clearDist && u < 0.82) {
        const ramp = smoothstep(0, 0.14, u);
        controller.setLateralMove({
          active: true,
          vx: activeReaction.dirX * DODGE_MAX_SPEED_MPS * ramp,
          vz: activeReaction.dirZ * DODGE_MAX_SPEED_MPS * ramp,
          allowScramble: true,
        });
      } else {
        controller.setLateralMove({ active: false });
      }
      const w = Math.sin(Math.PI * u);
      controller.setPostureOverlay({
        legJoints: {
          hip_flexion_r: { value: 0.25, weight: w },
          hip_flexion_l: { value: 0.25, weight: w },
          knee_angle_r: { value: 0.42, weight: w },
          knee_angle_l: { value: 0.42, weight: w },
        },
        upperJoints: {
          pelvis_tilt: { value: -0.14, weight: w },
          T12_L1_FE: { value: -0.16, weight: w },
          shoulder_elv_r: { value: 0.72, weight: w },
          shoulder_elv_l: { value: 0.72, weight: w },
          elbow_flexion_r: { value: 1.05, weight: w },
          elbow_flexion_l: { value: 1.05, weight: w },
        },
      });
    } else if (activeReaction.type === 'flinch') {
      controller.setCommand({ speed: 0, turnRate: 0, stop: true });
      controller.setLateralMove({ active: false });
      const w = u < 0.25 ? smoothstep(0, 0.25, u) : 1 - smoothstep(0.55, 1.0, u);
      controller.setPostureOverlay({
        legJoints: {
          hip_flexion_r: { value: 0.34, weight: w },
          hip_flexion_l: { value: 0.34, weight: w },
          knee_angle_r: { value: 0.56, weight: w },
          knee_angle_l: { value: 0.56, weight: w },
        },
        upperJoints: {
          pelvis_tilt: { value: -0.18, weight: w },
          T12_L1_FE: { value: -0.24, weight: w },
          T1_head_neck_FE: { value: 0.36, weight: w },
          shoulder_elv_r: { value: 1.65, weight: w },
          shoulder_elv_l: { value: 1.65, weight: w },
          elv_angle_r: { value: 1.15, weight: w },
          elv_angle_l: { value: 1.15, weight: w },
          elbow_flexion_r: { value: 1.48, weight: w },
          elbow_flexion_l: { value: 1.48, weight: w },
        },
      });
    } else if (activeReaction.type === 'stagger') {
      controller.setCommand({ speed: 0, turnRate: 0, stop: true });
      const pushPhase = u < 0.38 ? (1 - u / 0.38) * 1.45 : 0;
      if (pushPhase > 0.05) {
        controller.setLateralMove({
          active: true,
          vx: activeReaction.dirX * pushPhase,
          vz: activeReaction.dirZ * pushPhase,
          allowScramble: true,
        });
      } else {
        controller.setLateralMove({ active: false });
      }
      const w = Math.sin(Math.PI * u);
      controller.setPostureOverlay({
        disableStancePin: true,
        legJoints: {
          hip_flexion_r: { value: -0.18, weight: w },
          hip_flexion_l: { value: 0.36, weight: w },
          knee_angle_r: { value: 0.32, weight: w },
          knee_angle_l: { value: 0.48, weight: w },
        },
        upperJoints: {
          pelvis_tilt: { value: 0.16, weight: w },
          T12_L1_FE: { value: 0.22, weight: w },
          T1_head_neck_FE: { value: 0.24, weight: w },
          shoulder_elv_r: { value: 0.95, weight: w },
          shoulder_elv_l: { value: 0.95, weight: w },
          elbow_flexion_r: { value: 0.72, weight: w },
          elbow_flexion_l: { value: 0.72, weight: w },
        },
      });
    } else if (activeReaction.type === 'knockdown') {
      // ~3.45s knockdown: drop (0..0.55s) -> prone/supine hold (0.55..1.85s) -> push-up/stand (1.85..3.45s)
      controller.setCommand({ speed: 0, turnRate: 0, stop: true });
      const t = activeReaction.elapsed;
      let downW = 0;
      if (t < 0.55) {
        downW = smoothstep(0, 0.55, t);
      } else if (t < 1.85) {
        downW = 1.0;
      } else {
        downW = 1 - smoothstep(1.85, activeReaction.duration, t);
      }

      if (t < 0.35) {
        const knockSpeed = (1 - t / 0.35) * 1.35;
        controller.setLateralMove({
          active: true,
          vx: activeReaction.dirX * knockSpeed,
          vz: activeReaction.dirZ * knockSpeed,
          allowScramble: true,
        });
      } else {
        controller.setLateralMove({ active: false });
      }

      // Drop pelvis near terrain safely while pitching pelvis/trunk and bending knees
      controller.setPostureOverlay({
        disableStancePin: true,
        overrideFootGrounding: true,
        pelvisTyOffset: -0.64 * downW,
        legJoints: {
          hip_flexion_r: { value: 0.95, weight: downW },
          hip_flexion_l: { value: 0.82, weight: downW },
          knee_angle_r: { value: 1.55, weight: downW },
          knee_angle_l: { value: 1.42, weight: downW },
          ankle_angle_r: { value: -0.35, weight: downW },
          ankle_angle_l: { value: -0.35, weight: downW },
        },
        upperJoints: {
          pelvis_tilt: { value: -0.82, weight: downW },
          T12_L1_FE: { value: -0.38, weight: downW },
          T1_head_neck_FE: { value: 0.28, weight: downW },
          shoulder_elv_r: { value: 1.15, weight: downW },
          shoulder_elv_l: { value: 1.15, weight: downW },
          elv_angle_r: { value: 1.05, weight: downW },
          elv_angle_l: { value: 1.05, weight: downW },
          elbow_flexion_r: { value: 1.25, weight: downW },
          elbow_flexion_l: { value: 1.25, weight: downW },
        },
      });
    }

    if (u >= 1) {
      finishActiveReaction();
    }
  }

  function step(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    if (hitCooldown > 0) hitCooldown = Math.max(0, hitCooldown - dt);

    const state = controller.getTelemetry();

    // 1. H1c pinch-hold on creature capsule takes priority
    const heldInfo = handController?.getHeldCreatureState?.();
    if (heldInfo?.active) {
      if (!wasHeld) {
        wasHeld = true;
        heldTime = 0;
        stats.heldCount++;
        stats.lastReaction = 'held';
        finishActiveReaction();
        interruptSkillRule('held');
        heldAnchorHeightOffset = clamp((heldInfo.pinchWorld.y - state.groundY), 0.35, 1.35);
      }
      heldTime += dt;
      const gx = heldInfo.pinchWorld.x;
      const gz = heldInfo.pinchWorld.z;
      const groundH = terrain ? terrain.sampleHeight(gx, gz) : state.groundY;
      const minFeetY = Math.max((terrain?.waterLevel ?? 0) + 0.15, groundH + 0.08);
      const liftY = clamp(heldInfo.pinchWorld.y - 1.05 - groundH, minFeetY - groundH, 6.0);
      controller.setAirbornePose({
        active: true,
        x: gx,
        z: gz,
        groundRefY: groundH,
        pelvisAirOffsetY: liftY,
      });
      const kick = Math.sin(heldTime * 9.5) * 0.25;
      controller.setPostureOverlay({
        disableStancePin: true,
        legJoints: {
          hip_flexion_r: 0.28 + kick,
          hip_flexion_l: 0.28 - kick,
          knee_angle_r: 0.65 - kick * 0.6,
          knee_angle_l: 0.65 + kick * 0.6,
        },
        upperJoints: {
          shoulder_elv_r: 0.85,
          shoulder_elv_l: 0.85,
          elbow_flexion_r: 0.9,
          elbow_flexion_l: 0.9,
        },
      });
      return;
    } else if (wasHeld) {
      wasHeld = false;
      controller.setAirbornePose({ active: false });
      controller.setPostureOverlay(null);
      emit('creature_released', { rule: 'RULE', heldSec: Number(heldTime.toFixed(2)) });
    }

    // 2. Consume creature collisions -> trigger stagger / knockdown
    if (physicsWorld && typeof physicsWorld.consumeCreatureContacts === 'function') {
      const contacts = physicsWorld.consumeCreatureContacts();
      if (contacts.length > 0 && hitCooldown <= 0 && activeReaction?.type !== 'knockdown') {
        let strongest = null;
        for (const c of contacts) {
          if (!strongest || c.energyJ > strongest.energyJ) {
            strongest = c;
          }
        }
        if (strongest && strongest.energyJ >= LIGHT_HIT_ENERGY_J) {
          hitCooldown = 0.65;
          if (strongest.energyJ >= HEAVY_HIT_ENERGY_J) {
            startKnockdown(strongest);
          } else {
            startStagger(strongest);
          }
        }
      }
    }

    // 3. Step active reaction (knockdown locks out lower-priority reflexes until get-up finishes)
    if (activeReaction) {
      stepReactionPose(dt, state);
      if (activeReaction?.type === 'knockdown') return;
    }

    // 4. Ballistic threat reflex check (dodge vs flinch)
    if (physicsWorld && typeof physicsWorld.predictThreats === 'function') {
      const pred = physicsWorld.predictThreats(state.position, 14, { heading: state.heading });
      const nt = pred?.nearestThreat;
      if (
        nt &&
        (nt.energy ?? 0) >= LIGHT_HIT_ENERGY_J &&
        nt.timeToImpact >= 0.18 &&
        nt.timeToImpact <= 3.0 &&
        nt.impactDistM <= 1.2
      ) {
        if (nt.timeToImpact < FLINCH_TTI_THRESHOLD_S) {
          if (activeReaction?.type !== 'flinch' && activeReaction?.type !== 'dodge') {
            startFlinch(nt);
          }
        } else if (nt.timeToImpact >= 0.3) {
          if (activeReaction?.type !== 'dodge') {
            startDodge(nt, state);
          }
        }
      }
    }
  }

  function reset() {
    finishActiveReaction();
    if (wasHeld) {
      wasHeld = false;
      controller.setAirbornePose({ active: false });
      controller.setPostureOverlay(null);
    }
    hitCooldown = 0;
    heldTime = 0;
  }

  return {
    step,
    reset,
    isLocked: () => Boolean(wasHeld || activeReaction),
    isInputLocked: () => Boolean(wasHeld || activeReaction?.type === 'knockdown'),
    getActiveReaction: () =>
      wasHeld
        ? { type: 'held', elapsed: Number(heldTime.toFixed(2)) }
        : activeReaction
          ? {
              type: activeReaction.type,
              elapsed: Number(activeReaction.elapsed.toFixed(2)),
              duration: Number(activeReaction.duration.toFixed(2)),
            }
          : null,
    getStats: () => ({ ...stats }),
  };
}
