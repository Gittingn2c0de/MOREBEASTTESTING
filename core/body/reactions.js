/**
 * I1, H1c, & S1b Rule-Based + Learned-Strategy Reflexes & Hit Reactions.
 * Faster than the LLM cortex (runs every physics step with zero model call).
 * Handles:
 *  - H1c pinch-hold of creature capsule ('held')
 *  - Dynamic/hand impact reactions: 'stagger' (light hit) and 'knockdown' (heavy hit, ~3.4 s)
 *  - Ballistic & telegraphing threat reflexes ('dodge', 'flinch', 'retreat_to_shelter',
 *    'raise_canopy', 'raise_wall', 'raise_deflector', 'dig_trench', 'move_away_far')
 *  - S1b episode outcome tracking -> updates strategy bandit + discomfort signals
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
  structureManager = null,
  objectSpawner = null,
  learningController = null,
  defensePolicy = null, // 'none' | 'dodge_only' | 'fixed_build' | 'adaptive'
  onEvent = null,
} = {}) {
  if (!controller) {
    throw new Error('createReactionsController requires creature controller');
  }

  let policy = defensePolicy || (learningController ? 'adaptive' : 'dodge_only');
  let activeReaction = null; // null | { type, elapsed, duration, ... }
  let hitCooldown = 0;
  let heldTime = 0;
  let wasHeld = false;
  let simTimeS = 0;

  // S1b tracked threat episodes: threatKey -> episode tracker
  const activeEpisodes = new Map();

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
      const px = -vz / vHoriz;
      const pz = vx / vHoriz;
      candDirs.push({ dx: px, dz: pz }, { dx: -px, dz: -pz });
    } else {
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

  function startDodge(threat, state, clearMult = 1.0) {
    const dir = pickBestDodgeDirection(state.position, state.heading, threat);
    interruptSkillRule('dodge');
    const curImpactDist = Math.hypot(
      state.position.x - (threat.impactPos?.x ?? state.position.x),
      state.position.z - (threat.impactPos?.z ?? state.position.z)
    );
    const targetClear = dir.clearDist * clearMult;
    const neededMove = clamp(targetClear - curImpactDist + 0.35, 0.8, 2.8 * clearMult);
    const dur = clamp(neededMove / DODGE_MAX_SPEED_MPS + 0.16, 0.45, 1.6);

    activeReaction = {
      type: 'dodge',
      elapsed: 0,
      duration: dur,
      threatId: threat.id,
      impactPos: threat.impactPos ? { ...threat.impactPos } : { x: state.position.x, z: state.position.z },
      dirX: dir.dx,
      dirZ: dir.dz,
      clearDist: targetClear,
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
    if (learningController) {
      learningController.addDiscomfort(clamp(0.12 + (contact.energyJ || 0) / 100000, 0.12, 0.28), 'stagger');
      markEpisodeHit(contact, 'glancing');
    }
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
    if (learningController) {
      learningController.addDiscomfort(clamp(0.26 + (contact.energyJ || 0) / 150000, 0.26, 0.52), 'knockdown');
      markEpisodeHit(contact, 'direct_hit');
    }
    emit('creature_hit', {
      rule: 'RULE',
      severity: 'heavy',
      reaction: 'knockdown',
      objectId: contact.id,
      archetype: contact.archetype || contact.sourceKind,
      energyJ: Number((contact.energyJ ?? 0).toFixed(1)),
    });
  }

  function markEpisodeHit(contact, severityOutcome) {
    const ep = activeEpisodes.get(contact.id) || Array.from(activeEpisodes.values())[0];
    if (!ep) {
      if (learningController) {
        learningController.recordEpisode({
          archetype: contact.archetype || contact.sourceKind || 'hazard',
          mode: 'drop',
          tti: 1.0,
          strategy: policy === 'none' ? 'flinch' : 'dodge_perp',
          outcome: severityOutcome,
          energyJ: contact.energyJ || 0,
          discomfortDelta: severityOutcome === 'direct_hit' ? 0.32 : 0.15,
        });
      }
      return;
    }
    ep.hitOccurred = true;
    ep.hitOutcome = severityOutcome;
    ep.hitEnergyJ = Math.max(ep.hitEnergyJ || 0, contact.energyJ || 0);
  }

  function notifyStructureOutcome(structOutcome) {
    if (!structOutcome) return;
    const ep = activeEpisodes.get(structOutcome.impactorId) || Array.from(activeEpisodes.values())[0];
    if (structOutcome.outcome === 'fractured') {
      if (learningController) {
        learningController.addDiscomfort(0.18, 'structure_broke');
      }
      if (ep) {
        ep.structureBroke = true;
        ep.structureOutcome = 'structure_broke';
      }
    } else if (structOutcome.outcome === 'held') {
      if (ep && !ep.structureBroke) {
        ep.structureHeld = true;
        ep.structureOutcome = 'structure_held';
      }
    }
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
      if (distFromImpact < activeReaction.clearDist && u < 0.85) {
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
      controller.setCommand({ speed: 0, turnRate: 0, stop: true });
      const t = activeReaction.elapsed;
      let downW = 0;
      if (t < 0.55) downW = smoothstep(0, 0.55, t);
      else if (t < 1.85) downW = 1.0;
      else downW = 1 - smoothstep(1.85, activeReaction.duration, t);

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

  function gatherNearestThreat(state) {
    const dynPred = physicsWorld?.predictThreats
      ? physicsWorld.predictThreats(state.position, 16, { heading: state.heading })?.threats || []
      : [];
    const pendPred = objectSpawner?.getPendingThreats
      ? objectSpawner.getPendingThreats(state.position, 16, { heading: state.heading }) || []
      : [];
    const combined = [...pendPred, ...dynPred];
    if (combined.length === 0) return { threats: [], nearestThreat: null };
    combined.sort((a, b) => a.timeToImpact - b.timeToImpact);
    return { threats: combined, nearestThreat: combined[0] };
  }

  function executeDefensiveStrategy(strategy, threat, state) {
    if (!threat) return false;
    switch (strategy) {
      case 'flinch':
        if (activeReaction?.type !== 'flinch' && activeReaction?.type !== 'dodge') {
          startFlinch(threat);
          return true;
        }
        return false;
      case 'dodge_perp':
        if (activeReaction?.type !== 'dodge') {
          startDodge(threat, state, 1.0);
          return true;
        }
        return false;
      case 'move_away_far':
        if (activeReaction?.type !== 'dodge') {
          startDodge(threat, state, 1.55);
          return true;
        }
        return false;
      case 'retreat_to_shelter':
        if (skillExecutor && structureManager) {
          const curSkill = skillExecutor.getActiveSkill?.();
          if (curSkill?.name !== 'retreat_to') {
            const res = skillExecutor.startSkill('retreat_to', { target: 'shelter' });
            if (res.ok) return true;
          } else {
            return true;
          }
        }
        startDodge(threat, state, 1.0);
        return true;
      case 'raise_canopy':
      case 'raise_wall':
      case 'raise_deflector':
      case 'dig_trench': {
        if (!skillExecutor) {
          startDodge(threat, state, 1.0);
          return true;
        }
        const kind = strategy === 'raise_canopy'
          ? 'canopy'
          : (strategy === 'raise_wall' ? 'wall' : (strategy === 'raise_deflector' ? 'deflector' : 'pit'));
        const needMat = threat.energy > 35000 ? 'stone' : 'wood_light';
        const curSkill = skillExecutor.getActiveSkill?.();
        if (curSkill?.name === 'build_structure') return true;
        const res = skillExecutor.startSkill(
          'build_structure',
          { kind, material: needMat, urgentDurationS: 1.05 },
          { threat, urgentDurationS: 1.05 }
        );
        if (res.ok) {
          const ep = activeEpisodes.get(threat.id);
          if (ep) ep.matterCost = res.skill?.data?.layout?.matterCost || 10;
          return true;
        }
        startDodge(threat, state, 1.0);
        return true;
      }
      default:
        startDodge(threat, state, 1.0);
        return true;
    }
  }

  function stepTrackedEpisodes(allThreats, state) {
    if (!learningController || activeEpisodes.size === 0) return;
    const activeIds = new Set(allThreats.map((t) => t.id));
    for (const [id, ep] of Array.from(activeEpisodes.entries())) {
      const stillTracked = activeIds.has(id);
      const elapsedSinceStart = simTimeS - ep.startedAtS;
      const expectedFinish = ep.initialTti + 0.65;
      if ((!stillTracked && elapsedSinceStart >= 0.45) || ep.hitOccurred || ep.structureBroke || elapsedSinceStart >= expectedFinish + 1.4) {
        let outcome = 'no_contact';
        if (ep.hitOccurred) {
          outcome = ep.hitOutcome || 'direct_hit';
        } else if (ep.structureBroke) {
          outcome = 'structure_broke';
        } else if (ep.structureHeld) {
          outcome = 'structure_held';
        } else {
          // Near-miss discomfort if object landed very close
          if (ep.minDistM < 1.9 && ep.energyJ >= 50) {
            learningController.addDiscomfort(0.07, 'near_miss');
          }
          outcome = 'no_contact';
        }
        const disDelta = Math.max(0, learningController.getDiscomfort() - ep.startDiscomfort);
        learningController.recordEpisode({
          archetype: ep.archetype,
          mode: ep.mode,
          telegraph_s: ep.telegraph_s,
          tti: ep.initialTti,
          situationKey: ep.situationKey,
          strategy: ep.strategy,
          outcome,
          energyJ: ep.energyJ,
          mass_kg: ep.mass_kg,
          matterCost: ep.matterCost || 0,
          timeCostS: Number(elapsedSinceStart.toFixed(2)),
          discomfortDelta: disDelta,
        });
        activeEpisodes.delete(id);
      }
    }
  }

  function step(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    simTimeS += dt;
    if (hitCooldown > 0) hitCooldown = Math.max(0, hitCooldown - dt);

    const state = controller.getTelemetry();

    // 1. H1c pinch-hold on creature capsule
    const heldInfo = handController?.getHeldCreatureState?.();
    if (heldInfo?.active) {
      if (!wasHeld) {
        wasHeld = true;
        heldTime = 0;
        stats.heldCount++;
        stats.lastReaction = 'held';
        finishActiveReaction();
        interruptSkillRule('held');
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

    // 2. Consume creature collisions -> stagger / knockdown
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

    // 3. Step active reaction
    if (activeReaction) {
      stepReactionPose(dt, state);
      if (activeReaction?.type === 'knockdown') {
        stepTrackedEpisodes([], state);
        return;
      }
    }

    // 4. Threat detection & defensive reflex/bandit selection
    const { threats: allThreats, nearestThreat: nt } = gatherNearestThreat(state);
    for (const t of allThreats) {
      const ep = activeEpisodes.get(t.id);
      if (ep) {
        ep.minDistM = Math.min(ep.minDistM, t.impactDistM ?? 99);
      }
    }

    if (
      nt &&
      (nt.energy ?? 0) >= LIGHT_HIT_ENERGY_J &&
      nt.timeToImpact >= 0.14 &&
      nt.timeToImpact <= 4.8 &&
      nt.impactDistM <= 1.85
    ) {
      let ep = activeEpisodes.get(nt.id);
      if (!ep) {
        if (learningController) learningController.recordHazardSeen(nt.energy || 0);
        const shelterHit = structureManager?.findNearestShelter
          ? structureManager.findNearestShelter(state.position, { maxDist: 10, requireOverheadCover: true })
          : null;
        const underCoverNow = structureManager?.isPointUnderCover
          ? structureManager.isPointUnderCover(state.position, nt)
          : { covered: false, remainingRoofStrengthJ: 0 };

        let chosenStrategy = 'dodge_perp';
        let sitKey = 'heavy|gt3s|open|flat';

        if (policy === 'none') {
          chosenStrategy = 'flinch';
        } else if (policy === 'dodge_only') {
          chosenStrategy = nt.timeToImpact < FLINCH_TTI_THRESHOLD_S ? 'flinch' : 'dodge_perp';
        } else if (policy === 'fixed_build') {
          // Non-learning fixed priority policy (tries building wood wall/canopy when >= 1.3s TTI, else dodge)
          chosenStrategy = nt.timeToImpact >= 1.35 && (structureManager?.getMatterBudget?.() ?? 0) >= 10
            ? 'raise_wall'
            : (nt.timeToImpact < FLINCH_TTI_THRESHOLD_S ? 'flinch' : 'dodge_perp');
        } else if (learningController) {
          // Adaptive bandit policy
          if (underCoverNow.covered && underCoverNow.remainingRoofStrengthJ >= (nt.energy || 0)) {
            chosenStrategy = 'retreat_to_shelter';
          } else {
            const slopeDeg = state.slopeDeg ?? 0;
            const waterDist = terrain ? (state.groundY - (terrain.waterLevel ?? 0)) : 5;
            const tFlag = slopeDeg >= 15 ? 'slope' : (waterDist < 0.8 ? 'near_water' : 'flat');
            const sel = learningController.selectStrategy({
              threat: nt,
              timeToImpact: nt.timeToImpact,
              shelterAvailable: Boolean(shelterHit),
              availableMatter: structureManager?.getMatterBudget ? structureManager.getMatterBudget() : 0,
              hasShovel: Boolean(skillExecutor?.getCarriedObject?.()?.affordances?.includes('tool_dig')),
              terrainFlag: tFlag,
            });
            chosenStrategy = sel.strategy;
            sitKey = sel.situationKey;
          }
        }

        ep = {
          threatId: nt.id,
          archetype: nt.archetype || 'hazard',
          mode: nt.mode || (Math.hypot(nt.velocity?.x || 0, nt.velocity?.z || 0) > 2 ? 'throw' : 'drop'),
          telegraph_s: nt.telegraphRemainingS ?? (nt.telegraphing ? 1.5 : 0),
          initialTti: nt.timeToImpact,
          strategy: chosenStrategy,
          situationKey: sitKey,
          energyJ: nt.energy || 0,
          mass_kg: nt.mass_kg || 0,
          matterCost: 0,
          startDiscomfort: learningController?.getDiscomfort ? learningController.getDiscomfort() : 0,
          minDistM: nt.impactDistM ?? 99,
          hitOccurred: false,
          structureBroke: false,
          structureHeld: false,
          startedAtS: simTimeS,
        };
        activeEpisodes.set(nt.id, ep);

        if (policy !== 'none') {
          if (underCoverNow.covered && underCoverNow.remainingRoofStrengthJ >= (nt.energy || 0)) {
            // Safely under strong intact roof — hold cover instead of jumping out
            ep.strategy = 'retreat_to_shelter';
          } else {
            executeDefensiveStrategy(chosenStrategy, nt, state);
          }
        }
      } else if (policy !== 'none') {
        // Already tracking this threat: check if building or retreating needs emergency last-second dodge!
        const underCoverNow = structureManager?.isPointUnderCover
          ? structureManager.isPointUnderCover(state.position, nt)
          : { covered: false, remainingRoofStrengthJ: 0 };
        if (underCoverNow.covered && underCoverNow.remainingRoofStrengthJ >= (nt.energy || 0)) {
          // Stay safely under roof
        } else if (nt.timeToImpact < 0.88 && nt.impactDistM <= 1.25 && activeReaction?.type !== 'dodge') {
          const curSk = skillExecutor?.getActiveSkill?.();
          if (curSk?.name !== 'retreat_to') {
            if (nt.timeToImpact < FLINCH_TTI_THRESHOLD_S) {
              startFlinch(nt);
            } else {
              startDodge(nt, state, 1.0);
            }
          }
        }
      }
    }

    stepTrackedEpisodes(allThreats, state);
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
    simTimeS = 0;
    activeEpisodes.clear();
  }

  return {
    step,
    reset,
    notifyStructureOutcome,
    setDefensePolicy: (next) => { policy = next || 'adaptive'; },
    getDefensePolicy: () => policy,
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
