/**
 * C1 Skill Vocabulary & Parametric Definitions (15 baseline skills).
 * Pure engine module — zero Three.js or DOM imports.
 */

export const SKILL_CATALOG = Object.freeze({
  walk_to: {
    name: 'walk_to',
    args: '{ x?: number, z?: number, landmark?: string, speed?: 0.4..1.6 }',
    description: 'Walk along walkable path to (x, z) or a named landmark.',
  },
  wander: {
    name: 'wander',
    args: '{ max_dist_m?: 8..45, speed?: 0.5..1.4 }',
    description: 'Pick a nearby interesting reachable spot and stroll there.',
  },
  stop: {
    name: 'stop',
    args: '{}',
    description: 'Decelerate smoothly to a standstill.',
  },
  wait: {
    name: 'wait',
    args: '{ seconds?: 1..20 }',
    description: 'Pause calmly in place and observe.',
  },
  turn_to: {
    name: 'turn_to',
    args: '{ bearing_deg?: -180..360, target?: string|{x,z} }',
    description: 'Rotate body orientation to face a bearing or target.',
  },
  look_at: {
    name: 'look_at',
    args: '{ bearing_deg?: -180..360, target?: string|{x,z}, seconds?: 1..5 }',
    description: 'Turn neck/spine only (without stepping) toward a direction or target.',
  },
  crouch: {
    name: 'crouch',
    args: '{ seconds?: 1..8 }',
    description: 'Lower into an attentive crouch holding balance.',
  },
  stand: {
    name: 'stand',
    args: '{}',
    description: 'Return smoothly from crouch or sit to an upright standing stance.',
  },
  sit_on_ground: {
    name: 'sit_on_ground',
    args: '{ seconds?: 2..12 }',
    description: 'Lower smoothly to sit and rest on the ground.',
  },
  stretch: {
    name: 'stretch',
    args: '{}',
    description: 'Reach arms upward and arch spine in an unhurried stretch.',
  },
  wave: {
    name: 'wave',
    args: '{ side?: "left"|"right" }',
    description: 'Raise one arm and wave warmly.',
  },
  point_at: {
    name: 'point_at',
    args: '{ target?: string|{x,z}, bearing_deg?: -180..360, side?: "left"|"right" }',
    description: 'Extend an arm and gaze toward a landmark or bearing.',
  },
  ascend: {
    name: 'ascend',
    args: '{ landmark?: string }',
    description: 'Climb up to a hill or ridge summit using scramble gait (up to 40 deg).',
  },
  jump: {
    name: 'jump',
    args: '{ dir_deg?: -180..360, distance_m?: 0.4..1.5 }',
    description: 'Hop cleanly onto nearby walkable ground (height change <= 0.6 m).',
  },
  pose: {
    name: 'pose',
    args: '{ keyframes: [{ t: 0..3, joints: { jointName: rad } }] (<=8) }',
    description: 'Perform an expressive custom kinematic movement within joint and balance limits.',
  },
  inspect: {
    name: 'inspect',
    args: '{ object: string }',
    description: 'Approach an object to 1.5 m, look closely at it, and inspect its affordances and mass.',
  },
  pickup: {
    name: 'pickup',
    args: '{ object: string }',
    description: 'Approach a graspable object (<= 25 kg, within reach/travel), reach to it, and lift into carry pose.',
  },
  drop: {
    name: 'drop',
    args: '{}',
    description: 'Release the currently carried object gently onto the ground.',
  },
  place: {
    name: 'place',
    args: '{ x?: number, z?: number, target?: string|{x,z} }',
    description: 'Carry and set down the held object carefully at a target spot.',
  },
  push: {
    name: 'push',
    args: '{ object: string, dir?: number|"forward"|"north"|"south"|"east"|"west" }',
    description: 'Walk up and push a movable object with hands and body.',
  },
  sit_on: {
    name: 'sit_on',
    args: '{ object: string, seconds?: 2..12 }',
    description: 'Approach a sittable object (bench, chair, log), turn, and sit cleanly on it.',
  },
  climb_onto: {
    name: 'climb_onto',
    args: '{ object: string }',
    description: 'Step up or mantle onto a climbable object up to 0.9 m high.',
  },
  use_tool: {
    name: 'use_tool',
    args: '{ tool: "dig", x?: number, z?: number, target?: string|{x,z} }',
    description: 'Swing the carried tool at a ground target (e.g. dig a hole with a carried shovel).',
  },
  build_structure: {
    name: 'build_structure',
    args: '{ kind: "wall"|"canopy"|"lean_to"|"deflector"|"pit"|"berm"|"compose", material?: "wood"|"stone"|"metal", size?: object, near?: {x,z}, spec?: object }',
    description: 'Construct a validated defensive structure, berm, or trench within 6m reach using creative parity limits.',
  },
  fortify: {
    name: 'fortify',
    args: '{ structure?: string }',
    description: 'Repair or reinforce an existing built structure near you.',
  },
  dismantle: {
    name: 'dismantle',
    args: '{ structure?: string }',
    description: 'Dissolve a creature-owned structure and refund part of its matter cost.',
  },
  retreat_to: {
    name: 'retreat_to',
    args: '{ target?: "structure"|"home"|string }',
    description: 'Move quickly under an intact shelter or back to your home spot.',
  },
});

export const SKILL_NAMES = Object.freeze(Object.keys(SKILL_CATALOG));

export function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function wrapAngle(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

export function smoothstep(e0, e1, x) {
  const t = clamp((x - e0) / (e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
}

/** World heading convention: 0 rad = +X, +PI/2 = -Z, -PI/2 = +Z */
export function bearingDegBetween(fromX, fromZ, toX, toZ) {
  return (Math.atan2(-(toZ - fromZ), toX - fromX) * 180) / Math.PI;
}

/**
 * Collect canonical named landmarks from terrain + placement.
 */
export function getNamedLandmarks(terrain, placement, summits = []) {
  const out = [];
  const objs = placement?.objects || [];

  for (const o of objs) {
    if (o.type === 'structure' || o.type === 'landmark') {
      out.push({
        id: o.id,
        kind: o.subtype || o.type,
        aliases:
          o.type === 'structure'
            ? [o.id, 'structure', 'watchpost', 'shelter', 'cabin', 'house']
            : [o.id, 'landmark', 'standing-stone', 'standing stone', 'stone', 'cairn', 'monolith'],
        x: o.x,
        z: o.z,
        y: o.y ?? terrain.sampleHeight(o.x, o.z),
        radius: o.radius ?? 1.5,
        isObstacle: true,
        isSummit: false,
      });
    }
  }

  for (const s of summits) {
    out.push({
      id: s.id,
      kind: 'summit',
      aliases: [s.id, 'summit', 'peak', 'hill', 'ridge'],
      x: s.x,
      z: s.z,
      y: s.height ?? terrain.sampleHeight(s.x, s.z),
      radius: 0,
      isObstacle: false,
      isSummit: true,
      requiresScramble: Boolean(s.requiresScramble),
    });
  }

  // Nearest several trees for inspection/pointing
  let treeCount = 0;
  for (const o of objs) {
    if (o.type === 'tree' && treeCount < 6) {
      out.push({
        id: o.id,
        kind: 'tree',
        aliases: [o.id, treeCount === 0 ? 'tree' : o.id],
        x: o.x,
        z: o.z,
        y: o.y ?? terrain.sampleHeight(o.x, o.z),
        radius: o.radius ?? 0.7,
        isObstacle: true,
        isSummit: false,
      });
      treeCount++;
    }
  }

  if (terrain?.features?.meadowCenter) {
    const mc = terrain.features.meadowCenter;
    out.push({
      id: 'meadow',
      kind: 'meadow',
      aliases: ['meadow', 'center', 'clearing'],
      x: mc.x,
      z: mc.z,
      y: terrain.sampleHeight(mc.x, mc.z),
      radius: 0,
      isObstacle: false,
      isSummit: false,
    });
  }

  return out;
}

export function toOptNum(v) {
  if (v === null || v === undefined || v === '' || typeof v === 'boolean') return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolve a target specification (`{ x, z }`, `{ landmark }`, `{ target }`, or `{ bearing_deg }`)
 * into world coordinates and optional landmark metadata.
 */
export function resolveTargetSpec(args = {}, state, context = {}) {
  const { terrain, placement, landmarks = [], overseerPos = null } = context;

  const optX = toOptNum(args?.x);
  const optZ = toOptNum(args?.z);
  if (optX !== null && optZ !== null) {
    return {
      ok: true,
      x: optX,
      z: optZ,
      label: `(${optX.toFixed(1)}, ${optZ.toFixed(1)})`,
      landmark: null,
    };
  }

  const rawTarget = args?.target ?? args?.landmark ?? null;
  if (rawTarget && typeof rawTarget === 'object') {
    const tx = toOptNum(rawTarget.x);
    const tz = toOptNum(rawTarget.z);
    if (tx !== null && tz !== null) {
      return {
        ok: true,
        x: tx,
        z: tz,
        label: `(${tx.toFixed(1)}, ${tz.toFixed(1)})`,
        landmark: null,
      };
    }
  }

  if (typeof rawTarget === 'string' && rawTarget.trim() !== '') {
    const q = rawTarget.trim().toLowerCase();
    if ((q === 'overseer' || q === 'camera' || q === 'you') && overseerPos) {
      return {
        ok: true,
        x: overseerPos.x,
        z: overseerPos.z,
        label: 'overseer',
        landmark: null,
      };
    }
    if (q === 'water' || q === 'sea' || q === 'shore' || q === 'ocean') {
      const seaPt = findNearestShorePoint(terrain, state.position, true);
      if (seaPt) {
        return { ok: true, x: seaPt.x, z: seaPt.z, label: q, landmark: null };
      }
    }
    // Exact id first, then alias match (closest if multiple like 'tree' or 'summit')
    const exact = landmarks.find((l) => l.id.toLowerCase() === q);
    if (exact) {
      return { ok: true, x: exact.x, z: exact.z, label: exact.id, landmark: exact };
    }
    const matching = landmarks.filter((l) =>
      l.aliases.some((a) => a.toLowerCase() === q || q.includes(a.toLowerCase()))
    );
    if (matching.length > 0) {
      matching.sort(
        (a, b) =>
          Math.hypot(a.x - state.position.x, a.z - state.position.z) -
          Math.hypot(b.x - state.position.x, b.z - state.position.z)
      );
      const chosen = matching[0];
      return { ok: true, x: chosen.x, z: chosen.z, label: chosen.id, landmark: chosen };
    }
    // Also scan all placement objects by prefix/id
    const objExact = (placement?.objects || []).find((o) => o.id.toLowerCase() === q);
    if (objExact) {
      return {
        ok: true,
        x: objExact.x,
        z: objExact.z,
        label: objExact.id,
        landmark: {
          id: objExact.id,
          kind: objExact.subtype || objExact.type,
          x: objExact.x,
          z: objExact.z,
          radius: objExact.radius ?? 1,
          isObstacle: true,
        },
      };
    }
    return { ok: false, reason: `unknown_landmark:${rawTarget}` };
  }

  const optBearing = toOptNum(args?.bearing_deg);
  if (optBearing !== null) {
    const rad = (optBearing * Math.PI) / 180;
    const dist = 12;
    return {
      ok: true,
      x: state.position.x + Math.cos(rad) * dist,
      z: state.position.z - Math.sin(rad) * dist,
      bearingRad: wrapAngle(rad),
      label: `${Math.round(optBearing)}deg`,
      landmark: null,
    };
  }

  return { ok: false, reason: 'missing_target' };
}

/**
 * Resolve a dynamic/interactive object reference (id, archetype, name, or partial match)
 * ordered closest to the creature (or filtered by required affordance if omitted).
 */
export function resolveObjectTarget(objectRef, state, dynamicObjects = [], opts = {}) {
  const list = Array.isArray(dynamicObjects) ? dynamicObjects.filter(Boolean) : [];
  if (list.length === 0) {
    return { ok: false, reason: 'unknown_object' };
  }

  const posX = state?.position?.x ?? 0;
  const posZ = state?.position?.z ?? 0;
  const reqAff = opts.requiredAffordance || null;
  const q = typeof objectRef === 'string' ? objectRef.trim().toLowerCase() : '';

  const distOf = (o) => Math.hypot((o.position?.x ?? 0) - posX, (o.position?.z ?? 0) - posZ);

  if (!q) {
    const filtered = reqAff
      ? list.filter((o) => Array.isArray(o.affordances) && o.affordances.includes(reqAff))
      : list;
    if (filtered.length === 0) {
      return { ok: false, reason: 'unknown_object' };
    }
    filtered.sort((a, b) => distOf(a) - distOf(b));
    return { ok: true, object: filtered[0] };
  }

  // Exact ID match
  const exactId = list.find((o) => String(o.id || '').toLowerCase() === q);
  if (exactId) return { ok: true, object: exactId };

  // Archetype or exact name match
  const archMatches = list.filter((o) => {
    const arch = String(o.archetype || '').toLowerCase();
    const nm = String(o.name || '').toLowerCase();
    return arch === q || nm === q;
  });
  if (archMatches.length > 0) {
    archMatches.sort((a, b) => distOf(a) - distOf(b));
    return { ok: true, object: archMatches[0] };
  }

  // Substring match (e.g. "shovel" in "Garden Shovel", "bench" in "Park Bench")
  const subMatches = list.filter((o) => {
    const arch = String(o.archetype || '').toLowerCase();
    const nm = String(o.name || '').toLowerCase();
    const id = String(o.id || '').toLowerCase();
    return nm.includes(q) || arch.includes(q) || id.includes(q) || q.includes(arch && arch.length > 2 ? arch : '___');
  });
  if (subMatches.length > 0) {
    subMatches.sort((a, b) => distOf(a) - distOf(b));
    return { ok: true, object: subMatches[0] };
  }

  return { ok: false, reason: `unknown_object:${objectRef}` };
}

export function findNearestShorePoint(terrain, pos, intoWater = false) {
  if (!terrain) return null;
  let best = null;
  let bestDist = Infinity;
  const waterLevel = terrain.waterLevel ?? 0;
  for (let angleIdx = 0; angleIdx < 24; angleIdx++) {
    const ang = (angleIdx / 24) * Math.PI * 2;
    const cos = Math.cos(ang);
    const sin = Math.sin(ang);
    for (let r = 4; r <= 120; r += 4) {
      const x = pos.x + cos * r;
      const z = pos.z + sin * r;
      if (Math.abs(x) >= terrain.worldSize * 0.48 || Math.abs(z) >= terrain.worldSize * 0.48) break;
      const h = terrain.sampleHeight(x, z);
      const match = intoWater ? h < waterLevel - 0.2 : h < waterLevel + 0.55;
      if (match) {
        if (r < bestDist) {
          bestDist = r;
          best = { x, z, h, dist: r, bearingDeg: (Math.atan2(-sin, cos) * 180) / Math.PI };
        }
        break;
      }
    }
  }
  return best;
}

/**
 * Clamp and normalize cortex-supplied skill arguments cleanly.
 */
export function sanitizeSkillArgs(skillName, rawArgs = {}) {
  const args = {};
  if (rawArgs && typeof rawArgs === 'object') {
    for (const [k, v] of Object.entries(rawArgs)) {
      if (v !== null && v !== undefined) args[k] = v;
    }
  }
  const clamped = [];

  switch (skillName) {
    case 'walk_to': {
      if (args.speed !== undefined) {
        const s = Number(args.speed);
        const cs = clamp(Number.isFinite(s) ? s : 1.0, 0.4, 1.6);
        if (Number.isFinite(s) && Math.abs(cs - s) > 1e-6) clamped.push('speed');
        args.speed = cs;
      } else {
        args.speed = 1.05;
      }
      break;
    }
    case 'wander': {
      if (args.speed !== undefined) {
        const s = Number(args.speed);
        const cs = clamp(Number.isFinite(s) ? s : 0.9, 0.4, 1.5);
        if (Number.isFinite(s) && Math.abs(cs - s) > 1e-6) clamped.push('speed');
        args.speed = cs;
      } else {
        args.speed = 0.92;
      }
      if (args.max_dist_m !== undefined) {
        const d = Number(args.max_dist_m);
        const cd = clamp(Number.isFinite(d) ? d : 26, 6, 55);
        if (Number.isFinite(d) && Math.abs(cd - d) > 1e-6) clamped.push('max_dist_m');
        args.max_dist_m = cd;
      }
      break;
    }
    case 'wait': {
      const sec = Number(args.seconds ?? args.duration ?? 3);
      const csec = clamp(Number.isFinite(sec) ? sec : 3, 1, 20);
      if (Number.isFinite(sec) && Math.abs(csec - sec) > 1e-6) clamped.push('seconds');
      args.seconds = csec;
      break;
    }
    case 'look_at': {
      if (args.seconds !== undefined) {
        const sec = Number(args.seconds);
        const csec = clamp(Number.isFinite(sec) ? sec : 2.2, 0.8, 6);
        if (Number.isFinite(sec) && Math.abs(csec - sec) > 1e-6) clamped.push('seconds');
        args.seconds = csec;
      }
      break;
    }
    case 'crouch': {
      if (args.seconds !== undefined) {
        const sec = Number(args.seconds);
        args.seconds = clamp(Number.isFinite(sec) ? sec : 2.2, 0.8, 12);
      }
      break;
    }
    case 'sit_on_ground': {
      if (args.seconds !== undefined) {
        const sec = Number(args.seconds);
        args.seconds = clamp(Number.isFinite(sec) ? sec : 4.0, 1.5, 16);
      }
      break;
    }
    case 'wave': {
      const side = String(args.side || 'right').toLowerCase();
      args.side = side === 'left' || side === 'l' ? 'left' : 'right';
      break;
    }
    case 'point_at': {
      const side = String(args.side || 'right').toLowerCase();
      args.side = side === 'left' || side === 'l' ? 'left' : 'right';
      break;
    }
    case 'jump': {
      const d = Number(args.distance_m ?? 0.9);
      const cd = clamp(Number.isFinite(d) ? d : 0.9, 0.4, 1.5);
      if (Number.isFinite(d) && Math.abs(cd - d) > 1e-6) clamped.push('distance_m');
      args.distance_m = cd;
      if (args.dir_deg !== undefined && !Number.isFinite(Number(args.dir_deg))) {
        delete args.dir_deg;
      }
      break;
    }
    case 'inspect':
    case 'pickup':
    case 'climb_onto': {
      if (args.object !== undefined) {
        args.object = String(args.object).trim();
      } else if (args.target !== undefined) {
        args.object = String(args.target).trim();
      }
      break;
    }
    case 'sit_on': {
      if (args.object !== undefined) {
        args.object = String(args.object).trim();
      } else if (args.target !== undefined) {
        args.object = String(args.target).trim();
      }
      if (args.seconds !== undefined) {
        const sec = Number(args.seconds);
        args.seconds = clamp(Number.isFinite(sec) ? sec : 4.0, 1.5, 16);
      }
      break;
    }
    case 'push': {
      if (args.object !== undefined) {
        args.object = String(args.object).trim();
      } else if (args.target !== undefined) {
        args.object = String(args.target).trim();
      }
      if (args.dir !== undefined && typeof args.dir === 'number' && !Number.isFinite(args.dir)) {
        delete args.dir;
      }
      break;
    }
    case 'use_tool': {
      args.tool = String(args.tool || 'dig').trim().toLowerCase();
      if (args.x !== undefined) {
        const nx = Number(args.x);
        if (Number.isFinite(nx)) args.x = nx;
        else delete args.x;
      }
      if (args.z !== undefined) {
        const nz = Number(args.z);
        if (Number.isFinite(nz)) args.z = nz;
        else delete args.z;
      }
      break;
    }
    case 'build_structure': {
      const validKinds = ['wall', 'canopy', 'lean_to', 'deflector', 'pit', 'berm', 'compose'];
      const rk = String(args.kind || 'canopy').trim().toLowerCase();
      args.kind = validKinds.includes(rk) ? rk : 'canopy';
      args.material = String(args.material || 'wood').trim().toLowerCase();
      if (args.persistent !== undefined) args.persistent = Boolean(args.persistent);
      break;
    }
    case 'fortify':
    case 'dismantle': {
      if (args.structure !== undefined) args.structure = String(args.structure).trim();
      else if (args.target !== undefined) args.structure = String(args.target).trim();
      break;
    }
    case 'retreat_to': {
      if (args.target !== undefined) args.target = String(args.target).trim();
      else if (args.structure !== undefined) args.target = String(args.structure).trim();
      else args.target = 'shelter';
      break;
    }
    default:
      break;
  }

  return { args, clamped };
}
