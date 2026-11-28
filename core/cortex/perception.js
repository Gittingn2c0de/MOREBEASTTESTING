/**
 * Builds the C1 JSON Perception Report entirely in deterministic engine code.
 * Pure JS — zero Three.js, zero DOM, zero LLM guesswork.
 */

import { createRng } from '../noise.js';
import {
  clamp,
  bearingDegBetween,
  findNearestShorePoint,
  getNamedLandmarks,
} from '../body/skills/skills.js';

function wrapDeg(deg) {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return d;
}

export function createSeededPersonality(seed = '41827') {
  const rng = createRng(`${seed}:c1_personality`);
  return Object.freeze({
    obedience: Number((0.42 + rng() * 0.42).toFixed(2)),
    curiosity: Number((0.52 + rng() * 0.40).toFixed(2)),
    fearfulness: Number((0.18 + rng() * 0.48).toFixed(2)),
  });
}

export function createDriveState() {
  return {
    curiosity: 0.72,
    caution: 0.20,
    restedness: 0.88,
  };
}

/**
 * Update simple grounded drives per frame (0..1).
 */
export function updateDrives(drives, dt, state, executor, terrainInfo) {
  const active = executor?.getActiveSkill?.();
  const isMoving = (state?.speed ?? 0) > 0.15;
  const slope = state?.slopeDeg ?? 0;
  const waterDist = terrainInfo?.waterDist ?? 25;

  if (isMoving) {
    drives.restedness = clamp(drives.restedness - dt * 0.0085, 0.08, 1);
    drives.curiosity = clamp(drives.curiosity - dt * 0.004, 0.15, 1);
  } else {
    const restGain = active?.name === 'sit_on_ground' ? 0.032 : 0.016;
    drives.restedness = clamp(drives.restedness + dt * restGain, 0.08, 1);
    drives.curiosity = clamp(drives.curiosity + dt * 0.011, 0.15, 1);
  }

  const nearWaterCaution = waterDist < 6.0 ? (6.0 - waterDist) / 6.0 : 0;
  const steepCaution = slope > 24 ? (slope - 24) / 16 : 0;
  const targetCaution = clamp(0.14 + nearWaterCaution * 0.48 + steepCaution * 0.42, 0.08, 0.95);
  drives.caution = drives.caution + (targetCaution - drives.caution) * Math.min(1, dt * 0.5);
}

/**
 * Sample terrain context around the creature.
 */
export function sampleTerrainContext(terrain, placement, state, summits = []) {
  const px = state.position.x;
  const pz = state.position.z;
  const heading = state.heading;
  const fwdX = Math.cos(heading);
  const fwdZ = -Math.sin(heading);

  const aheadX = px + fwdX * 1.6;
  const aheadZ = pz + fwdZ * 1.6;
  const slopeAhead = Number(terrain.slopeDegreesAt(aheadX, aheadZ).toFixed(1));
  const elevation = Number(terrain.sampleHeight(px, pz).toFixed(2));

  // Steepest nearby face within 5 m ring
  let steepestNearbyFace = slopeAhead;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    const s = terrain.slopeDegreesAt(px + Math.cos(a) * 4.5, pz + Math.sin(a) * 4.5);
    if (s > steepestNearbyFace) steepestNearbyFace = s;
  }

  const shorePt = findNearestShorePoint(terrain, state.position, false);
  const waterDist = shorePt ? Number(shorePt.dist.toFixed(1)) : 99;
  const waterBearingDeg = shorePt ? Math.round(shorePt.bearingDeg) : 0;

  // Nearest summit with reachability flag
  const nav = placement?.navigation;
  let nearestSummit = null;
  let bestSummitDist = Infinity;
  for (const s of summits) {
    const d = Math.hypot(s.x - px, s.z - pz);
    if (d < bestSummitDist) {
      bestSummitDist = d;
      const reachable = nav
        ? Boolean(nav.isTraversable(s.x, s.z, { allowScramble: true }))
        : true;
      nearestSummit = {
        id: s.id,
        distance_m: Number(d.toFixed(1)),
        bearing_deg: Math.round(bearingDegBetween(px, pz, s.x, s.z)),
        elevation_m: Number((s.height ?? terrain.sampleHeight(s.x, s.z)).toFixed(1)),
        reachable,
      };
    }
  }

  return {
    slope_ahead_deg: slopeAhead,
    elevation_m: elevation,
    water_distance_m: waterDist,
    water_bearing_deg: waterBearingDeg,
    nearest_summit: nearestSummit,
    steepest_nearby_face_deg: Number(steepestNearbyFace.toFixed(1)),
    _rawWaterDist: waterDist,
  };
}

function classifyMassClass(massKg = 1) {
  if (massKg <= 5) return 'light';
  if (massKg <= 25) return 'carryable';
  if (massKg <= 80) return 'pushable';
  return 'heavy';
}

/**
 * Build full C1/I1 Perception Report JSON.
 */
export function buildPerceptionReport({
  controller,
  executor,
  terrain,
  placement,
  physics = null,
  summits = [],
  recentEvents = [],
  drives,
  personality,
  memory = [],
  overseerHands = null,
  dynamicObjects = null,
}) {
  const state = controller.getTelemetry();
  const headingDeg = Math.round(wrapDeg((state.heading * 180) / Math.PI));
  const terrainCtx = sampleTerrainContext(terrain, placement, state, summits);
  const { _rawWaterDist, ...terrainReport } = terrainCtx;

  let nearestThreat = null;
  if (physics && typeof physics.predictThreats === 'function') {
    const tRes = physics.predictThreats(state.position, 12, { heading: state.heading });
    if (tRes?.nearestThreat) {
      nearestThreat = {
        id: tRes.nearestThreat.id,
        timeToImpact: tRes.nearestThreat.timeToImpact,
        bearing: tRes.nearestThreat.bearing,
        energy: tRes.nearestThreat.energy,
        impactDistM: tRes.nearestThreat.impactDistM,
      };
    }
  }

  const rawLandmarks = getNamedLandmarks(terrain, placement, summits);
  const landmarks = rawLandmarks
    .map((lm) => {
      const dist = Math.hypot(lm.x - state.position.x, lm.z - state.position.z);
      const bDeg = bearingDegBetween(state.position.x, state.position.z, lm.x, lm.z);
      const relDeg = wrapDeg(bDeg - headingDeg);
      return {
        id: lm.id,
        kind: lm.kind,
        distance_m: Number(dist.toFixed(1)),
        bearing_deg: Math.round(bDeg),
        rel_bearing_deg: Math.round(relDeg),
        elevation_m: Number((lm.y ?? terrain.sampleHeight(lm.x, lm.z)).toFixed(1)),
      };
    })
    .sort((a, b) => a.distance_m - b.distance_m)
    .slice(0, 10);

  const nav = placement?.navigation;
  const carried = executor?.getCarriedObject?.() || null;
  const rawDyn = Array.isArray(dynamicObjects)
    ? dynamicObjects
    : (executor?.listDynamicObjects?.() || []);
  const nearby_objects = rawDyn
    .map((o) => {
      const dist = Math.hypot((o.position?.x ?? 0) - state.position.x, (o.position?.z ?? 0) - state.position.z);
      const bDeg = bearingDegBetween(state.position.x, state.position.z, o.position?.x ?? 0, o.position?.z ?? 0);
      const relDeg = wrapDeg(bDeg - headingDeg);
      const massKg = Number((o.massKg ?? 1).toFixed(1));
      const reachable = dist <= 28 && (!nav || Boolean(nav.isTraversable(o.position?.x ?? 0, o.position?.z ?? 0, { allowScramble: true })) || dist <= 3.5);
      return {
        id: o.id,
        name: o.name,
        archetype: o.archetype || null,
        affordances: Array.isArray(o.affordances) ? [...o.affordances] : [],
        mass_kg: massKg,
        mass_class: classifyMassClass(massKg),
        distance_m: Number(dist.toFixed(2)),
        bearing_deg: Math.round(bDeg),
        rel_bearing_deg: Math.round(relDeg),
        reachable,
        carried: Boolean(o.isCarried || carried?.id === o.id),
      };
    })
    .filter((o) => o.carried || o.distance_m <= 28)
    .sort((a, b) => a.distance_m - b.distance_m)
    .slice(0, 12);

  const active = executor?.getActiveSkill?.();
  return {
    self: {
      position: [
        Number(state.position.x.toFixed(2)),
        Number(state.position.y.toFixed(2)),
        Number(state.position.z.toFixed(2)),
      ],
      heading_deg: headingDeg,
      speed: Number(state.speed.toFixed(2)),
      state: state.state,
      mood: state.mood || 'calm',
      posture: executor?.getPostureState?.() || 'standing',
      current_skill: active ? active.name : null,
      carrying: carried
        ? {
            id: carried.id,
            name: carried.name,
            archetype: carried.archetype || null,
            affordances: Array.isArray(carried.affordances) ? [...carried.affordances] : [],
          }
        : null,
      last_outcomes: (executor?.getLastOutcomes?.() || []).slice(-5),
    },
    terrain: terrainReport,
    threat: nearestThreat,
    overseer_hands: overseerHands || { active_count: 0, hands: [] },
    nearby_objects,
    landmarks,
    recent_events: recentEvents.slice(-10),
    drives: {
      curiosity: Number(drives.curiosity.toFixed(2)),
      caution: Number(drives.caution.toFixed(2)),
      restedness: Number(drives.restedness.toFixed(2)),
    },
    personality: {
      obedience: personality.obedience,
      curiosity: personality.curiosity,
      fearfulness: personality.fearfulness,
    },
    memory: memory.slice(-6),
    _meta: {
      waterDist: _rawWaterDist,
    },
  };
}
