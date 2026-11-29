/**
 * S1b Adaptive Hazard Learning, Discomfort/Vigilance Signals, Episode Recorder,
 * Epsilon-Greedy Strategy Bandit Table, Low-Frequency Reflection & Lesson Store,
 * Proactive Shelter Planner, Experience JSON Export/Import, and Optional S1c Rehearsal.
 *
 * No hidden tuning or sentience claims: strategy weights update solely from
 * measured episode outcomes (`LEARN` log entries). Reflection (mock/Gemini) can
 * advise proactive plans/lessons without directly overwriting bandit statistics.
 *
 * Pure engine module — zero Three.js or DOM imports.
 */

import { createRng, hashSeed } from '../noise.js';
import { getMaterialStrengthJPerM3 } from '../objects/spec.js';
import { computeParityProfile } from './builder.js';

export const LEARNING_STRATEGIES = Object.freeze([
  'dodge_perp',
  'flinch',
  'retreat_to_shelter',
  'raise_canopy',
  'raise_wall',
  'raise_deflector',
  'dig_trench',
  'move_away_far',
]);

export const STRATEGY_META = Object.freeze({
  dodge_perp: { timeCostS: 0.8, matterCost: 0 },
  flinch: { timeCostS: 0.4, matterCost: 0 },
  retreat_to_shelter: { timeCostS: 1.5, matterCost: 0 },
  raise_canopy: { timeCostS: 1.4, matterCost: 14 },
  raise_wall: { timeCostS: 1.2, matterCost: 10 },
  raise_deflector: { timeCostS: 1.3, matterCost: 12 },
  dig_trench: { timeCostS: 1.6, matterCost: 0 },
  move_away_far: { timeCostS: 1.9, matterCost: 0 },
});

export const DISCOMFORT_TAU_S = 60.0;
export const VIGILANCE_WINDOW_S = 600.0; // 10 minutes
export const MAX_LESSONS = 30;
export const MAX_EPISODES = 200;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function classifyHazard(threat = {}) {
  const mass = threat.mass_kg ?? threat.massKg ?? 0;
  const energy = threat.energy ?? threat.energyJ ?? 0;
  if (mass >= 80 || energy >= 5000) return 'heavy';
  if (mass >= 15 || energy >= 600) return 'medium';
  return 'light';
}

export function classifyTtiBucket(tti) {
  const t = Number(tti);
  if (!Number.isFinite(t) || t < 1.0) return 'lt1s';
  if (t <= 3.0) return '1to3s';
  return 'gt3s';
}

export function buildSituationKey({
  hazardClass = 'heavy',
  ttiBucket = 'gt3s',
  shelterAvailable = false,
  terrainFlag = 'flat',
} = {}) {
  return `${hazardClass}|${ttiBucket}|${shelterAvailable ? 'shelter' : 'open'}|${terrainFlag}`;
}

export function computeOutcomeReward(outcome = 'no_contact', matterCost = 0, maxMatter = 180) {
  let winCredit = 0;
  let baseReward = 0;
  if (outcome === 'no_contact' || outcome === 'structure_held') {
    winCredit = 1.0;
    baseReward = 1.0;
  } else if (outcome === 'glancing') {
    winCredit = 0.5;
    baseReward = 0.5;
  } else {
    // direct_hit or structure_broke
    winCredit = 0.0;
    baseReward = 0.0;
  }
  const matterPenalty = clamp(matterCost / Math.max(40, maxMatter), 0, 0.25) * 0.25;
  return {
    winCredit,
    reward: Number(Math.max(0, baseReward - (winCredit > 0 ? matterPenalty : 0)).toFixed(4)),
  };
}

export function createLearningController({
  seed = '41827',
  structureManager = null,
  heightAccess = null,
  onLog = null,
  onEvent = null,
  fetchRemoteReflection = null,
  enableRehearsal = false,
} = {}) {
  const rng = createRng(hashSeed(`${seed}:learning`));

  let simTimeS = 0;
  let discomfort = 0;
  let vigilance = 0;
  let maxSeenEnergyJ = 0;
  let homeSpot = null; // { x, z, y, dwellS }

  let episodes = [];
  const hazardTimestamps = []; // simTimeS of recent hazards within 10-min window
  const hazardEnergies = [];

  // Map: situationKey -> Map(strategy -> { wins, tries, totalReward, avgCostS, avgMatter })
  const banditTable = new Map();
  let lessons = [];
  let obstructionNotes = [];
  let proactiveProposals = [];
  let episodesSinceReflection = 0;
  let reflectionInFlight = false;
  let lastBadReflectionAtS = -Infinity;

  let blockedStreakS = 0;
  let blockedAccumS = 0;
  let obstructionDiscomfortCooldown = 0;

  let rehearsalEnabled = Boolean(enableRehearsal);
  let rehearsalStats = { runs: 0, rejected: 0, agreed: 0, totalChecks: 0, lastCostMs: 0 };

  function emit(type, payload = {}) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload });
      } catch {
        // ignore listener failure
      }
    }
  }

  function log(badge, text, detail = null) {
    if (typeof onLog === 'function') {
      try {
        onLog({ badge, text, detail });
      } catch {
        // ignore logger failure
      }
    }
  }

  function getOrCreateSituation(situationKey) {
    let row = banditTable.get(situationKey);
    if (!row) {
      row = new Map();
      for (const s of LEARNING_STRATEGIES) {
        const m = STRATEGY_META[s] || { timeCostS: 1, matterCost: 0 };
        row.set(s, {
          wins: 0,
          tries: 0,
          totalReward: 0,
          avgCostS: m.timeCostS,
          avgMatter: m.matterCost,
        });
      }
      banditTable.set(situationKey, row);
    }
    return row;
  }

  function getTotalEpisodes() {
    return episodes.length;
  }

  function getCurrentEpsilon() {
    // Decays smoothly from 0.30 -> 0.05 over first 30 episodes
    const n = episodes.length;
    return clamp(0.30 - (n / 30) * 0.25, 0.05, 0.30);
  }

  function getFeasibleStrategies(context = {}) {
    const tti = context.timeToImpact ?? 3.0;
    const matter = context.availableMatter ?? (structureManager?.getMatterBudget ? structureManager.getMatterBudget() : 100);
    const hasShelter = Boolean(context.shelterAvailable);
    const hasShovel = Boolean(context.hasShovel);
    const feasible = [];

    for (const s of LEARNING_STRATEGIES) {
      if (s === 'retreat_to_shelter' && !hasShelter) continue;
      if (s === 'dig_trench' && (!hasShovel || tti < 1.8)) continue;
      if (s === 'raise_canopy') {
        if (tti < 1.25 || matter < 12) continue;
      }
      if (s === 'raise_wall') {
        if (tti < 1.15 || matter < 8) continue;
      }
      if (s === 'raise_deflector') {
        if (tti < 1.25 || matter < 10) continue;
      }
      if (s === 'move_away_far' && tti < 1.4) continue;
      feasible.push(s);
    }
    return feasible.length > 0 ? feasible : ['dodge_perp', 'flinch'];
  }

  /**
   * Select response strategy using seeded epsilon-greedy bandit over measured wins/tries.
   */
  function selectStrategy(context = {}) {
    const hazardClass = context.hazardClass || classifyHazard(context.threat || {});
    const ttiBucket = context.ttiBucket || classifyTtiBucket(context.timeToImpact ?? 3.0);
    const shelterAvailable = Boolean(context.shelterAvailable);
    const terrainFlag = context.terrainFlag || 'flat';
    const situationKey = context.situationKey || buildSituationKey({
      hazardClass,
      ttiBucket,
      shelterAvailable,
      terrainFlag,
    });

    const row = getOrCreateSituation(situationKey);
    const feasible = getFeasibleStrategies(context);
    const epsilon = context.epsilonOverride ?? getCurrentEpsilon();
    const roll = rng();

    let chosen = feasible[0];
    let mode = 'greedy';

    if (roll < epsilon && feasible.length > 1) {
      chosen = feasible[Math.floor(rng() * feasible.length)];
      mode = 'explore';
    } else {
      let bestScore = -Infinity;
      for (const s of feasible) {
        const entry = row.get(s);
        // Laplace-smoothed success estimate + tiny deterministic heuristic tie-breaker at 0 tries
        let est = entry.tries > 0
          ? (entry.totalReward / entry.tries)
          : 0.52;
        if (entry.tries === 0) {
          if (s === 'retreat_to_shelter' && shelterAvailable) est += 0.14;
          else if (s === 'dodge_perp' && ttiBucket === '1to3s') est += 0.08;
          else if (s === 'flinch' && ttiBucket === 'lt1s') est += 0.10;
          else if (s === 'raise_canopy' && ttiBucket === 'gt3s') est += 0.06;
        }
        if (est > bestScore) {
          bestScore = est;
          chosen = s;
        }
      }
    }

    return {
      strategy: chosen,
      situationKey,
      mode,
      epsilon: Number(epsilon.toFixed(3)),
      feasible,
    };
  }

  /**
   * Update strategy table strictly from measured episode outcomes.
   */
  function updateBandit(situationKey, strategy, { outcome = 'no_contact', timeCostS = null, matterCost = 0 } = {}) {
    const row = getOrCreateSituation(situationKey);
    const entry = row.get(strategy) || {
      wins: 0,
      tries: 0,
      totalReward: 0,
      avgCostS: 1.0,
      avgMatter: 0,
    };

    const maxM = structureManager?.getMaxMatter ? structureManager.getMaxMatter() : 180;
    const { winCredit, reward } = computeOutcomeReward(outcome, matterCost, maxM);

    const prevTries = entry.tries;
    entry.tries += 1;
    entry.wins = Number((entry.wins + winCredit).toFixed(3));
    entry.totalReward = Number((entry.totalReward + reward).toFixed(4));
    if (Number.isFinite(timeCostS)) {
      entry.avgCostS = Number((((entry.avgCostS * prevTries) + timeCostS) / entry.tries).toFixed(2));
    }
    entry.avgMatter = Number((((entry.avgMatter * prevTries) + matterCost) / entry.tries).toFixed(2));
    row.set(strategy, entry);

    const winRate = entry.tries > 0 ? entry.wins / entry.tries : 0;
    log(
      'LEARN',
      `${situationKey} :: ${strategy} -> ${outcome} (${entry.wins}/${entry.tries}, ${(winRate * 100).toFixed(0)}% win)`,
      { situationKey, strategy, outcome, wins: entry.wins, tries: entry.tries, winRate: Number(winRate.toFixed(3)) }
    );
    emit('bandit_updated', {
      situationKey,
      strategy,
      outcome,
      wins: entry.wins,
      tries: entry.tries,
      winRate: Number(winRate.toFixed(3)),
    });
    return { ...entry, winRate };
  }

  function recordHazardSeen(energyJ = 0) {
    hazardTimestamps.push(simTimeS);
    hazardEnergies.push(energyJ);
    if (energyJ > maxSeenEnergyJ) {
      maxSeenEnergyJ = Number(energyJ.toFixed(1));
    }
    recomputeVigilance();
  }

  function recomputeVigilance() {
    const cutoff = simTimeS - VIGILANCE_WINDOW_S;
    while (hazardTimestamps.length > 0 && hazardTimestamps[0] < cutoff) {
      hazardTimestamps.shift();
      hazardEnergies.shift();
    }
    const count = hazardTimestamps.length;
    const rateComponent = clamp(count / 5, 0, 0.72);
    const energyComponent = clamp(Math.log10(Math.max(10, maxSeenEnergyJ)) / 18, 0, 0.28);
    vigilance = count > 0 ? clamp(rateComponent + energyComponent, 0, 1) : Math.max(0, vigilance * 0.98);
  }

  function addDiscomfort(delta, reason = 'hazard') {
    if (!Number.isFinite(delta) || delta <= 0) return discomfort;
    const prev = discomfort;
    discomfort = clamp(discomfort + delta, 0, 1);
    emit('discomfort_changed', {
      reason,
      delta: Number((discomfort - prev).toFixed(3)),
      discomfort: Number(discomfort.toFixed(3)),
    });
    return discomfort;
  }

  function recordEpisode(ep = {}) {
    const epEnergy = Number(ep.energyJ || 0);
    if (epEnergy > maxSeenEnergyJ) maxSeenEnergyJ = Number(epEnergy.toFixed(1));

    const hazardClass = ep.hazardClass || classifyHazard({ energy: epEnergy, mass_kg: ep.mass_kg });
    const ttiBucket = ep.ttiBucket || classifyTtiBucket(ep.tti ?? 3.0);
    const situationKey = ep.situationKey || buildSituationKey({
      hazardClass,
      ttiBucket,
      shelterAvailable: Boolean(ep.shelterAvailable),
      terrainFlag: ep.terrainFlag || 'flat',
    });
    const strategy = LEARNING_STRATEGIES.includes(ep.strategy) ? ep.strategy : 'dodge_perp';
    const outcome = ep.outcome || 'no_contact';

    const record = {
      id: `ep-${episodes.length + 1}`,
      tsS: Number(simTimeS.toFixed(2)),
      hazardClass,
      archetype: ep.archetype || 'unknown',
      mode: ep.mode || 'drop',
      telegraph_s: Number((ep.telegraph_s ?? 1.5).toFixed(2)),
      tti: Number((ep.tti ?? 3.0).toFixed(2)),
      ttiBucket,
      situationKey,
      strategy,
      outcome,
      energyJ: Number(epEnergy.toFixed(1)),
      matterCost: Number((ep.matterCost ?? 0).toFixed(1)),
      timeCostS: Number((ep.timeCostS ?? 1.0).toFixed(2)),
      discomfortDelta: Number((ep.discomfortDelta ?? 0).toFixed(3)),
    };

    episodes.push(record);
    if (episodes.length > MAX_EPISODES) {
      episodes = episodes.slice(episodes.length - MAX_EPISODES);
    }

    const updated = updateBandit(situationKey, strategy, {
      outcome,
      timeCostS: record.timeCostS,
      matterCost: record.matterCost,
    });

    episodesSinceReflection++;
    const isBadOutcome = outcome === 'direct_hit' || outcome === 'structure_broke';
    if (episodesSinceReflection >= 3 || (isBadOutcome && simTimeS - lastBadReflectionAtS > 12)) {
      if (isBadOutcome) lastBadReflectionAtS = simTimeS;
      void triggerReflection(isBadOutcome ? 'bad_outcome' : 'cadence');
    }

    emit('episode_recorded', { episode: record, banditEntry: updated });
    return record;
  }

  function addLesson(lesson) {
    if (!lesson || typeof lesson.insight !== 'string' || !lesson.insight.trim()) return false;
    const situation = String(lesson.situation || 'general').trim().slice(0, 64);
    const insight = lesson.insight.trim().slice(0, 220);
    const confidence = clamp(Number(lesson.confidence) || 0.7, 0.1, 1.0);
    // Deduplicate by situation + normalized prefix
    const norm = insight.toLowerCase().slice(0, 48);
    const existingIdx = lessons.findIndex(
      (l) => l.situation === situation && l.insight.toLowerCase().slice(0, 48) === norm
    );
    if (existingIdx >= 0) {
      lessons[existingIdx] = { situation, insight, confidence: Math.max(lessons[existingIdx].confidence, confidence) };
      return false;
    }
    lessons.push({ situation, insight, confidence });
    if (lessons.length > MAX_LESSONS) {
      lessons = lessons.slice(lessons.length - MAX_LESSONS);
    }
    log('MODEL', `Lesson [${situation}]: ${insight} (conf=${confidence.toFixed(2)})`, { situation, insight, confidence });
    return true;
  }

  function buildMockReflection() {
    const newLessons = [];
    const proposals = [];

    // Summarize best & worst observed situations deterministically
    const recent = episodes.slice(-8);
    const hits = recent.filter((e) => e.outcome === 'direct_hit' || e.outcome === 'structure_broke');
    const held = recent.filter((e) => e.outcome === 'structure_held');

    if (hits.length > 0 && maxSeenEnergyJ > 30000) {
      newLessons.push({
        situation: 'heavy_overhead_drop',
        insight: `Impacts around ${Math.round(maxSeenEnergyJ / 1000)} kJ break thin wood; build a stone canopy (30cm+) near home.`,
        confidence: 0.9,
      });
      proposals.push({ action: 'build_proactive_shelter', kind: 'canopy', material: 'stone' });
    }
    if (held.length > 0) {
      newLessons.push({
        situation: 'stone_canopy_cover',
        insight: `Stone overhead cover held cleanly; retreating under shelter avoids dodge collision risk.`,
        confidence: 0.85,
      });
    }
    const fastHits = recent.filter((e) => e.ttiBucket === 'lt1s' && e.outcome === 'direct_hit');
    if (fastHits.length > 0) {
      newLessons.push({
        situation: 'lt1s_warning',
        insight: `Short-warning impacts (<1s) leave no time to build; prefer flinch or pre-positioned shelter.`,
        confidence: 0.82,
      });
    }
    if (obstructionNotes.length > 0) {
      newLessons.push({
        situation: 'path_obstruction',
        insight: `Blocked paths raise discomfort; dismantle own obstacles or go around/push light blockers early.`,
        confidence: 0.78,
      });
    }
    if (newLessons.length === 0 && recent.length > 0) {
      const last = recent[recent.length - 1];
      newLessons.push({
        situation: last.situationKey,
        insight: `Recent ${last.strategy} resolved ${last.archetype} (${last.outcome}).`,
        confidence: 0.65,
      });
    }
    return { lessons: newLessons, proposals };
  }

  async function triggerReflection(reason = 'cadence') {
    if (reflectionInFlight || episodes.length === 0) return null;
    episodesSinceReflection = 0;
    reflectionInFlight = true;

    try {
      let result = null;
      if (typeof fetchRemoteReflection === 'function') {
        try {
          result = await fetchRemoteReflection({
            reason,
            episodes: episodes.slice(-16),
            strategyTable: getStrategyTableSnapshot(),
            lessons: lessons.slice(),
            discomfort: Number(discomfort.toFixed(3)),
            vigilance: Number(vigilance.toFixed(3)),
            maxSeenEnergyJ,
          });
        } catch {
          result = null;
        }
      }
      if (!result || !Array.isArray(result.lessons)) {
        result = buildMockReflection();
      }
      for (const l of result.lessons || []) {
        addLesson(l);
      }
      if (Array.isArray(result.proposals) && result.proposals.length > 0) {
        proactiveProposals = result.proposals.slice(0, 3);
      }
      emit('reflection_complete', {
        reason,
        lessonCount: lessons.length,
        proposals: proactiveProposals.slice(),
      });
      return result;
    } finally {
      reflectionInFlight = false;
    }
  }

  /**
   * Proactive shelter planner (run during calm moments when vigilance is elevated).
   */
  function planProactiveAction({ creaturePos, availableMatter, parity = 0.7, isBusy = false } = {}) {
    if (isBusy || !creaturePos || !structureManager) return null;
    if (vigilance < 0.25 && proactiveProposals.length === 0) return null;

    const anchor = homeSpot || creaturePos;
    const distToHome = Math.hypot(anchor.x - creaturePos.x, anchor.z - creaturePos.z);
    if (distToHome > 18) return null;

    // 1. Check if an existing shelter near home needs repair/fortification
    const nearest = structureManager.findNearestShelter(anchor, { maxDist: 8, minStrengthJ: 0 });
    if (nearest?.structure) {
      const st = nearest.structure;
      const dmg = st.parts.some((p) => p.fractured || p.remainingStrengthJ < p.maxStrengthJ * 0.6);
      if (dmg && availableMatter >= 8) {
        return {
          action: 'fortify',
          args: { structure: st.id },
          reason: 'repair_home_shelter',
        };
      }
      // If intact shelter cannot withstand maxSeenEnergyJ * 1.15 and creature can afford a stone upgrade
      const roof = st.parts.find((p) => p.role === 'roof' && !p.fractured);
      if (roof && maxSeenEnergyJ > roof.remainingStrengthJ * 0.95 && availableMatter >= 32) {
        return {
          action: 'build_structure',
          args: {
            kind: 'canopy',
            material: chooseProactiveMaterial(maxSeenEnergyJ, parity),
            size: { thickness_m: chooseProactiveThickness(maxSeenEnergyJ, parity) },
            near: { x: anchor.x, z: anchor.z },
            persistent: true,
          },
          reason: 'upgrade_for_seen_energy',
        };
      }
      return null;
    }

    // 2. Build persistent shelter near home sized to maxSeenEnergyJ
    const material = chooseProactiveMaterial(maxSeenEnergyJ, parity);
    const thickness = chooseProactiveThickness(maxSeenEnergyJ, parity);
    if (availableMatter >= 14) {
      return {
        action: 'build_structure',
        args: {
          kind: 'canopy',
          material,
          size: { thickness_m: thickness },
          near: { x: anchor.x, z: anchor.z },
          persistent: true,
        },
        reason: 'proactive_home_shelter',
      };
    }
    return null;
  }

  function chooseProactiveMaterial(energyJ, parity = 0.7) {
    const profile = computeParityProfile(parity);
    if (energyJ > 350000 && profile.allowedMaterials.includes('metal_brushed')) return 'metal_brushed';
    if (energyJ >= 25000 || vigilance >= 0.45) return 'stone';
    return 'wood_light';
  }

  function chooseProactiveThickness(energyJ, parity = 0.7) {
    const mat = chooseProactiveMaterial(energyJ, parity);
    const cMat = getMaterialStrengthJPerM3(mat);
    const targetJ = Math.max(25000, energyJ * 1.4);
    const spanSq = 2.4 * 2.4;
    const neededT = targetJ / (cMat * spanSq);
    return clamp(Number(neededT.toFixed(2)), 0.15, 0.38);
  }

  /**
   * Track prolonged blocking/obstruction (>3s increases discomfort and triggers memory note).
   */
  function updateObstruction(dt, isBlocked, obstacleDesc = null) {
    if (obstructionDiscomfortCooldown > 0) {
      obstructionDiscomfortCooldown = Math.max(0, obstructionDiscomfortCooldown - dt);
    }
    if (isBlocked) {
      blockedStreakS += dt;
      blockedAccumS += dt;
      if (blockedStreakS >= 3.0 && obstructionDiscomfortCooldown <= 0) {
        obstructionDiscomfortCooldown = 8.0;
        addDiscomfort(0.12, 'obstruction');
        const note = obstacleDesc || 'Path blocked for >3s';
        obstructionNotes.push({ tsS: Number(simTimeS.toFixed(1)), note });
        if (obstructionNotes.length > 8) obstructionNotes.shift();
        log('RULE', `Obstruction distress (>3s): ${note}`, { blockedStreakS: Number(blockedStreakS.toFixed(1)) });
        return { triggered: true, note };
      }
    } else {
      blockedStreakS = 0;
    }
    return { triggered: false };
  }

  function step(dt, creatureState = null, { isCalm = true } = {}) {
    if (!Number.isFinite(dt) || dt <= 0) return;
    simTimeS += dt;

    // Discomfort decays exponentially (~60s tau)
    if (discomfort > 0) {
      discomfort = Math.max(0, discomfort * Math.exp(-dt / DISCOMFORT_TAU_S));
      if (discomfort < 0.001) discomfort = 0;
    }
    recomputeVigilance();

    // Update home spot from calm idle dwell location
    if (creatureState?.position && isCalm) {
      const px = creatureState.position.x;
      const pz = creatureState.position.z;
      const py = heightAccess ? heightAccess.getHeight(px, pz) : (creatureState.position.y ?? 0);
      if (!homeSpot) {
        homeSpot = { x: Number(px.toFixed(2)), y: Number(py.toFixed(2)), z: Number(pz.toFixed(2)), dwellS: dt };
      } else {
        const d = Math.hypot(px - homeSpot.x, pz - homeSpot.z);
        if (d < 5.0) {
          homeSpot.dwellS += dt;
          const alpha = Math.min(0.15, dt / Math.max(10, homeSpot.dwellS));
          homeSpot.x = Number((homeSpot.x * (1 - alpha) + px * alpha).toFixed(2));
          homeSpot.z = Number((homeSpot.z * (1 - alpha) + pz * alpha).toFixed(2));
          homeSpot.y = Number((heightAccess ? heightAccess.getHeight(homeSpot.x, homeSpot.z) : py).toFixed(2));
        } else if (homeSpot.dwellS < 8) {
          homeSpot.x = Number((homeSpot.x * 0.8 + px * 0.2).toFixed(2));
          homeSpot.z = Number((homeSpot.z * 0.8 + pz * 0.2).toFixed(2));
        }
      }
    }
  }

  /**
   * Optional S1c: quick mini-Rapier imagination rehearsal over local terrain patch.
   */
  async function rehearseStructureInTempWorld({ RAPIER, layout, threat }) {
    if (!rehearsalEnabled || !RAPIER || !layout?.spec?.parts) {
      return { executed: false, pass: true };
    }
    const t0 = performance.now();
    const w = new RAPIER.World({ x: 0, y: -9.81, z: 0 });
    try {
      const groundH = layout.anchor?.y ?? 0;
      const floor = w.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(0, groundH - 0.1, 0));
      w.createCollider(RAPIER.ColliderDesc.cuboid(4, 0.1, 4), floor);

      const partsMeta = [];
      for (let i = 0; i < layout.spec.parts.length; i++) {
        const p = layout.spec.parts[i];
        const body = w.createRigidBody(
          RAPIER.RigidBodyDesc.fixed().setTranslation(p.pos?.[0] || 0, groundH + (p.pos?.[1] || 0), p.pos?.[2] || 0)
        );
        const col = w.createCollider(
          RAPIER.ColliderDesc.cuboid((p.size?.[0] || 0.4) * 0.5, (p.size?.[1] || 0.4) * 0.5, (p.size?.[2] || 0.4) * 0.5),
          body
        );
        partsMeta.push({ handle: col.handle, strengthJ: layout.partStrengths?.[i]?.strengthJ ?? 3e4 });
      }

      const m = threat?.mass_kg || 200;
      const impE = threat?.energy || 80000;
      const speed = Math.sqrt((2 * impE) / m);
      const haz = w.createRigidBody(
        RAPIER.RigidBodyDesc.dynamic()
          .setTranslation(0, groundH + 3.8, 0)
          .setLinvel(0, -Math.min(35, speed), 0)
      );
      const vol = Math.max(0.08, m / 1200);
      w.createCollider(RAPIER.ColliderDesc.cuboid(0.4, 0.35, 0.4).setDensity(m / vol), haz);

      let held = true;
      for (let s = 0; s < 30; s++) {
        w.step();
        const hp = haz.translation();
        if (hp.y < groundH + 1.55 && layout.kind === 'canopy') {
          held = false;
          break;
        }
        for (const pm of partsMeta) {
          if (impE > pm.strengthJ && hp.y < groundH + 2.4) {
            held = false;
            break;
          }
        }
        if (!held) break;
      }

      const ms = Number((performance.now() - t0).toFixed(2));
      rehearsalStats.runs++;
      rehearsalStats.lastCostMs = ms;
      if (!held) rehearsalStats.rejected++;
      return { executed: true, pass: held, costMs: ms, impactEnergyJ: impE };
    } finally {
      w.free();
    }
  }

  function getStrategyTableSnapshot() {
    const out = {};
    for (const [sitKey, row] of banditTable.entries()) {
      out[sitKey] = {};
      for (const [strat, entry] of row.entries()) {
        if (entry.tries > 0) {
          out[sitKey][strat] = {
            wins: entry.wins,
            tries: entry.tries,
            winRate: Number((entry.wins / entry.tries).toFixed(3)),
            avgCostS: entry.avgCostS,
            avgMatter: entry.avgMatter,
          };
        }
      }
    }
    return out;
  }

  function exportExperienceJson() {
    const rawTable = {};
    for (const [sitKey, row] of banditTable.entries()) {
      rawTable[sitKey] = {};
      for (const [strat, entry] of row.entries()) {
        rawTable[sitKey][strat] = { ...entry };
      }
    }
    return {
      version: 1,
      seed: String(seed),
      exportedAt: new Date().toISOString(),
      simTimeS: Number(simTimeS.toFixed(2)),
      discomfort: Number(discomfort.toFixed(3)),
      vigilance: Number(vigilance.toFixed(3)),
      maxSeenEnergyJ,
      homeSpot: homeSpot ? { ...homeSpot } : null,
      banditTable: rawTable,
      episodes: episodes.slice(),
      lessons: lessons.slice(),
      obstructionNotes: obstructionNotes.slice(),
      structures: structureManager?.exportStructuresState ? structureManager.exportStructuresState() : [],
    };
  }

  function importExperienceJson(data) {
    if (!data || typeof data !== 'object') {
      return { ok: false, reason: 'invalid_experience_json' };
    }
    banditTable.clear();
    if (data.banditTable && typeof data.banditTable === 'object') {
      for (const [sitKey, rowObj] of Object.entries(data.banditTable)) {
        const row = getOrCreateSituation(sitKey);
        for (const [strat, entry] of Object.entries(rowObj || {})) {
          if (row.has(strat) && entry && Number.isFinite(entry.tries)) {
            row.set(strat, {
              wins: Number(entry.wins) || 0,
              tries: Number(entry.tries) || 0,
              totalReward: Number(entry.totalReward) || 0,
              avgCostS: Number(entry.avgCostS) || 1.0,
              avgMatter: Number(entry.avgMatter) || 0,
            });
          }
        }
      }
    }
    episodes = Array.isArray(data.episodes) ? data.episodes.slice(-MAX_EPISODES) : [];
    lessons = Array.isArray(data.lessons) ? data.lessons.slice(0, MAX_LESSONS) : [];
    obstructionNotes = Array.isArray(data.obstructionNotes) ? data.obstructionNotes.slice(-8) : [];
    maxSeenEnergyJ = Number(data.maxSeenEnergyJ) || 0;
    discomfort = clamp(Number(data.discomfort) || 0, 0, 1);
    vigilance = clamp(Number(data.vigilance) || 0, 0, 1);
    homeSpot = data.homeSpot && Number.isFinite(data.homeSpot.x) ? { ...data.homeSpot } : null;

    let restoredStructures = 0;
    if (structureManager && Array.isArray(data.structures)) {
      structureManager.reset();
      restoredStructures = structureManager.restoreStructures(data.structures);
    }
    emit('experience_imported', { episodes: episodes.length, lessons: lessons.length, restoredStructures });
    return { ok: true, episodes: episodes.length, lessons: lessons.length, restoredStructures };
  }

  function resetMemory() {
    discomfort = 0;
    vigilance = 0;
    maxSeenEnergyJ = 0;
    homeSpot = null;
    episodes = [];
    hazardTimestamps.length = 0;
    hazardEnergies.length = 0;
    banditTable.clear();
    lessons = [];
    obstructionNotes = [];
    proactiveProposals = [];
    episodesSinceReflection = 0;
    blockedStreakS = 0;
    blockedAccumS = 0;
    emit('memory_reset');
  }

  return {
    step,
    selectStrategy,
    updateBandit,
    recordHazardSeen,
    recordEpisode,
    addDiscomfort,
    addLesson,
    triggerReflection,
    planProactiveAction,
    updateObstruction,
    rehearseStructureInTempWorld,
    exportExperienceJson,
    importExperienceJson,
    resetMemory,
    setRehearsalEnabled: (v) => { rehearsalEnabled = Boolean(v); },
    isRehearsalEnabled: () => rehearsalEnabled,
    getRehearsalStats: () => ({ ...rehearsalStats }),
    getDiscomfort: () => Number(discomfort.toFixed(3)),
    getVigilance: () => Number(vigilance.toFixed(3)),
    getMaxSeenEnergyJ: () => maxSeenEnergyJ,
    getHomeSpot: () => (homeSpot ? { ...homeSpot } : null),
    setHomeSpot: (pt) => { if (pt && Number.isFinite(pt.x)) homeSpot = { ...pt }; },
    getEpisodes: () => episodes.slice(),
    getTotalEpisodes,
    getCurrentEpsilon: () => Number(getCurrentEpsilon().toFixed(3)),
    getLessons: () => lessons.slice(),
    getObstructionNotes: () => obstructionNotes.slice(),
    getBlockedTimeS: () => Number(blockedAccumS.toFixed(2)),
    getStrategyTableSnapshot,
    getBanditEntry: (sitKey, strat) => {
      const r = banditTable.get(sitKey);
      return r?.get(strat) ? { ...r.get(strat) } : { wins: 0, tries: 0, totalReward: 0, avgCostS: 1, avgMatter: 0 };
    },
  };
}
