// Pure JS object spawner & lifecycle controller (mock + remote spec schema + shimmer/materialize/dissolve/drop/throw).
// Zero Three.js or DOM imports. Works identically in headless Node tests and browser main loop.

import {
  ARCHETYPES,
  CREATURE_MAX_OWNED_OBJECTS,
  DEFAULT_TELEGRAPH_S,
  cloneArchetypeSpec,
  validateAndClampObjectSpec,
} from './spec.js';
import { buildColliderPartsFromSpec } from './colliders.js';
import { createRng, hashSeed } from '../noise.js';

export const MATERIALIZE_DURATION_S = 1.2;
export const DROP_SHIMMER_DURATION_S = DEFAULT_TELEGRAPH_S;
export const DISSOLVE_OUT_DURATION_S = 0.8;

const MOCK_COMPOSED_OBJECTS = {
  lantern_on_pole: {
    name: 'Lantern on a Pole',
    parts: [
      { shape: 'cylinder', size: [0.10, 0.16, 0.10], pos: [0, -1.02, 0], rot_deg: [0, 0, 0], material: { preset: 'stone', color: '#5c6066' } },
      { shape: 'cylinder', size: [0.06, 2.0, 0.06], pos: [0, 0.04, 0], rot_deg: [0, 0, 0], material: { preset: 'wood_dark', color: '#47301e' } },
      { shape: 'box', size: [0.05, 0.05, 0.36], pos: [0, 0.98, 0.16], rot_deg: [0, 0, 0], material: { preset: 'metal_rust', color: '#45484d' } },
      { shape: 'cylinder', size: [0.16, 0.22, 0.16], pos: [0, 0.80, 0.31], rot_deg: [0, 0, 0], material: { preset: 'glass' } },
      { shape: 'sphere', size: [0.09, 0.09, 0.09], pos: [0, 0.80, 0.31], rot_deg: [0, 0, 0], material: { preset: 'glow', emissive: '#ff9d2e', emissiveIntensity: 2.4 } },
      { shape: 'cone', size: [0.22, 0.09, 0.22], pos: [0, 0.94, 0.31], rot_deg: [0, 0, 0], material: { preset: 'metal_brushed', color: '#9c7830' } },
    ],
    physics: { mass_kg: 18, friction: 0.72, restitution: 0.05, collider: 'compound' },
    affordances: ['light_source', 'climbable'],
    spawn: { mode: 'materialize', near: 'creature', distance_m: 3.0, bearing_deg: 10, height_m: 1.1 },
  },
};

export function getMockObjectSpecForText(rawText) {
  const text = String(rawText || '').trim();
  if (!text) {
    return { refused: true, reason: 'Empty object prompt' };
  }
  const low = text.toLowerCase();

  // Composed example required in brief
  if (low.includes('lantern') && (low.includes('pole') || low.includes('post') || low.includes('staff'))) {
    const spec = JSON.parse(JSON.stringify(MOCK_COMPOSED_OBJECTS.lantern_on_pole));
    if (low.includes('drop')) spec.spawn.mode = 'drop';
    return { spec, source: 'mock' };
  }

  let archId = null;
  if (low.includes('piano')) archId = 'piano';
  else if (low.includes('shovel') || low.includes('spade')) archId = 'shovel';
  else if (low.includes('crate') || low.includes('box')) archId = 'crate';
  else if (low.includes('barrel') || low.includes('cask')) archId = 'barrel';
  else if (low.includes('ball') || low.includes('sphere')) archId = 'ball';
  else if (low.includes('bench')) archId = 'bench';
  else if (low.includes('chair') || low.includes('seat')) archId = 'chair';
  else if (low.includes('lantern') || low.includes('lamp')) archId = 'lantern';
  else if (low.includes('anvil')) archId = 'anvil';
  else if (low.includes('log') || low.includes('timber')) archId = 'log';
  else if (low.includes('boulder') || low.includes('rock')) archId = 'boulder';

  if (!archId) {
    return { refused: true, reason: `Unknown object request: "${text}"` };
  }

  const spec = cloneArchetypeSpec(archId);
  if (low.includes('big') || low.includes('large') || low.includes('heavy')) {
    spec.parts = spec.parts.map((p) => ({
      ...p,
      size: p.size.map((v) => v * 1.35),
      pos: p.pos.map((v) => v * 1.35),
      ...(p.lathe_profile ? { lathe_profile: p.lathe_profile.map(([r, y]) => [r * 1.35, y * 1.35]) } : {}),
    }));
    spec.physics.mass_kg = Math.min(2000, Number((spec.physics.mass_kg * 2.2).toFixed(2)));
  }
  if (low.includes('small') || low.includes('tiny')) {
    spec.parts = spec.parts.map((p) => ({
      ...p,
      size: p.size.map((v) => v * 0.7),
      pos: p.pos.map((v) => v * 0.7),
      ...(p.lathe_profile ? { lathe_profile: p.lathe_profile.map(([r, y]) => [r * 0.7, y * 0.7]) } : {}),
    }));
    spec.physics.mass_kg = Math.max(0.05, Number((spec.physics.mass_kg * 0.4).toFixed(2)));
  }
  if (low.includes('throw') || low.includes('toss') || low.includes('hurl')) {
    spec.spawn.mode = 'throw';
    spec.spawn.aim = low.includes('offset') || low.includes('near') ? 'offset' : 'creature';
    spec.spawn.speed_mps = low.includes('fast') ? 22 : 16;
    spec.spawn.spread_deg = low.includes('accurate') ? 0.5 : 2.5;
    spec.spawn.distance_m = Math.max(7.5, Math.min(10, spec.spawn.distance_m || 9));
    spec.spawn.height_m = Math.max(1.8, Math.min(4.0, spec.spawn.height_m || 2.4));
  } else if (low.includes('drop') || low.includes('sky') || low.includes('fall')) {
    spec.spawn.mode = 'drop';
    if (low.includes('sky') || low.includes('40')) spec.spawn.height_m = 40;
    else if (!spec.spawn.height_m || spec.spawn.height_m < 4) spec.spawn.height_m = 18;
  } else if (low.includes('materialize') || low.includes('appear') || low.includes('here is')) {
    spec.spawn.mode = 'materialize';
  }
  if (low.includes('no warning') || low.includes('telegraph 0') || low.includes('sudden')) {
    spec.spawn.telegraph_s = 0;
  }
  if (low.includes('hand')) {
    spec.spawn.mode = 'in_hand';
  }

  return { spec, source: 'mock' };
}

export function createObjectSpawner({
  seed = '41827',
  physicsWorld,
  heightAccess,
  objectsList = [],
  getCreatureState = null,
  getHandTarget = null,
  onEvent = null,
  onVisualSpawn = null,
  onVisualUpdate = null,
  onVisualRemove = null,
  onDustBurst = null,
  fetchRemoteSpec = null,
} = {}) {
  let seq = 1;
  let lastSpecRecord = null;
  const activeRecords = new Map(); // id -> record
  const pendingRecords = new Map(); // id -> pending shimmer/materialize/dissolve record
  const knownObjects = objectsList;
  const rng = createRng(hashSeed(`${seed}:spawner`));

  function emit(ev) {
    if (typeof onEvent === 'function') {
      try {
        onEvent(ev);
      } catch {
        // ignore listener failure
      }
    }
  }

  function resolveSpawnWorldPosition(spawn, colliderInfo, overridePos = null) {
    if (overridePos && Number.isFinite(overridePos.x) && Number.isFinite(overridePos.z)) {
      const groundH = heightAccess ? heightAccess.getHeight(overridePos.x, overridePos.z) : 0;
      const halfY = colliderInfo.bounds.halfExtents[1] || 0.3;
      const y = Number.isFinite(overridePos.y)
        ? overridePos.y
        : Math.max(groundH + halfY + 0.04, groundH + (spawn.height_m || 0) + halfY);
      return { x: overridePos.x, y, z: overridePos.z, groundH };
    }

    const ct = getCreatureState ? getCreatureState() : { position: { x: 0, y: 0, z: 0 }, heading: 0 };
    let anchorX = ct.position?.x ?? 0;
    let anchorZ = ct.position?.z ?? 0;
    let baseHeading = ct.heading ?? 0;

    if (spawn.near === 'point' && Array.isArray(spawn.point)) {
      anchorX = spawn.point[0];
      anchorZ = spawn.point[1];
      baseHeading = 0;
    } else if (spawn.near === 'landmark' && knownObjects.length > 0) {
      const lm = spawn.landmark
        ? knownObjects.find((o) => o.id === spawn.landmark || o.type === spawn.landmark)
        : knownObjects.find((o) => o.type === 'landmark' || o.type === 'structure');
      if (lm) {
        anchorX = lm.x;
        anchorZ = lm.z;
        baseHeading = 0;
      }
    }

    const bearingRad = baseHeading - ((spawn.bearing_deg || 0) * Math.PI) / 180;
    const dist = spawn.distance_m ?? 3.0;
    const tx = Math.max(-122, Math.min(122, anchorX + Math.cos(bearingRad) * dist));
    const tz = Math.max(-122, Math.min(122, anchorZ - Math.sin(bearingRad) * dist));
    const groundH = heightAccess ? heightAccess.getHeight(tx, tz) : 0;
    const halfY = colliderInfo.bounds.halfExtents[1] || 0.3;
    const extraH = spawn.mode === 'drop'
      ? Math.max(0.5, spawn.height_m ?? 20)
      : Math.max(0.04, Math.min(1.5, spawn.height_m ?? 0.04));
    const ty = groundH + halfY + extraH;
    return { x: tx, y: ty, z: tz, groundH };
  }

  function findEvictableOldestId(preferDissolving = false, ownerFilter = null) {
    if (preferDissolving) {
      for (const [id, rec] of activeRecords.entries()) {
        if (rec.dissolving && (!ownerFilter || rec.owner === ownerFilter)) return id;
      }
    }
    for (const [id, rec] of activeRecords.entries()) {
      if (!rec.dissolving && !rec.protected && (!ownerFilter || rec.owner === ownerFilter)) return id;
    }
    for (const [id, rec] of activeRecords.entries()) {
      if (!rec.protected && (!ownerFilter || rec.owner === ownerFilter)) return id;
    }
    if (ownerFilter) return null;
    return activeRecords.keys().next().value || null;
  }

  function countOwnerObjects(ownerName) {
    let count = 0;
    for (const r of pendingRecords.values()) {
      if (r.owner === ownerName) count++;
    }
    for (const r of activeRecords.values()) {
      if (r.owner === ownerName && !r.dissolving) count++;
    }
    return count;
  }

  function activatePhysicsForPending(pending) {
    if (!physicsWorld) return null;
    if (pending.owner === 'creature') {
      let cCount = 0;
      for (const r of activeRecords.values()) {
        if (r.owner === 'creature' && !r.dissolving) cCount++;
      }
      if (cCount >= CREATURE_MAX_OWNED_OBJECTS) {
        const evictCreatureId = findEvictableOldestId(true, 'creature');
        if (evictCreatureId) removeImmediately(evictCreatureId, 'creature_cap_evict');
      }
    }
    while (activeRecords.size >= 40) {
      const evictId = findEvictableOldestId(true, pending.owner === 'debris' ? 'debris' : null)
        || findEvictableOldestId(true);
      if (!evictId) break;
      removeImmediately(evictId, 'cap_evict');
    }
    const { id, spec, colliderInfo, position, owner, linvel, angvel } = pending;

    const physicsId = physicsWorld.addDynamic({
      id,
      parts: colliderInfo.parts,
      mass_kg: colliderInfo.mass_kg,
      friction: colliderInfo.friction,
      restitution: colliderInfo.restitution,
      x: position.x,
      y: position.y,
      z: position.z,
      linvel,
      angvel,
      contactForceEvents: Boolean(pending.contactForceEvents),
      canSleep: true,
      protected: Boolean(pending.protected),
      userData: {
        spec,
        owner,
        archetype: spec.archetype || null,
        affordances: spec.affordances,
        name: spec.name,
      },
    });

    const rec = {
      id: physicsId,
      spec,
      colliderInfo,
      owner,
      spawnPos: { ...position },
      ageS: 0,
      lifetime_s: spec.lifetime_s ?? null,
      dissolving: false,
      dissolveProgress: 0,
      effectMode: pending.mode === 'materialize' ? 'solid' : 'solid',
      lastContactStep: -1,
      protected: Boolean(pending.protected),
    };
    activeRecords.set(physicsId, rec);

    if (onVisualSpawn) {
      onVisualSpawn(physicsId, spec, rec);
    }
    emit({
      type: 'object_activated',
      id: physicsId,
      name: spec.name,
      archetype: spec.archetype || null,
      mass_kg: spec.physics.mass_kg,
      affordances: spec.affordances,
      position: { ...position },
      owner,
    });
    return physicsId;
  }

  function beginDissolveOut(id, reason = 'lifetime') {
    const rec = activeRecords.get(id);
    if (!rec || rec.dissolving) return false;
    rec.dissolving = true;
    rec.dissolveReason = reason;
    rec.dissolveTimer = 0;
    if (onVisualUpdate) {
      onVisualUpdate(id, { dissolve: 0.01, reason });
    }
    emit({ type: 'object_dissolve_start', id, name: rec.spec.name, reason });
    return true;
  }

  function removeImmediately(id, reason = 'removed') {
    pendingRecords.delete(id);
    const rec = activeRecords.get(id);
    if (rec) {
      activeRecords.delete(id);
      if (physicsWorld) physicsWorld.remove(id);
    }
    if (onVisualRemove) onVisualRemove(id, reason);
  }

  function spawnFromSpec(rawSpec, options = {}) {
    const validation = validateAndClampObjectSpec(rawSpec);
    lastSpecRecord = {
      timestamp: Date.now(),
      source: options.source || 'spec',
      inputText: options.inputText || null,
      ...validation,
    };

    if (!validation.valid || !validation.spec) {
      emit({
        type: 'object_rejected',
        reason: validation.reason,
        changes: validation.changes,
        inputText: options.inputText || null,
      });
      return { ok: false, id: null, validation };
    }

    const spec = validation.spec;
    const colliderInfo = buildColliderPartsFromSpec(spec);
    const id = options.id || `obj-${seq++}`;
    const owner = options.owner || spec.owner || 'overseer';

    let mode = spec.spawn.mode;
    let overridePos = options.overridePos || null;
    if (mode === 'in_hand') {
      const handPt = getHandTarget ? getHandTarget() : null;
      if (handPt) {
        overridePos = handPt;
      } else {
        mode = 'materialize';
      }
    }

    const worldPos = resolveSpawnWorldPosition(spec.spawn, colliderInfo, overridePos);
    const immediatePhysics = Boolean(options.immediatePhysics);
    const shimmerDuration = spec.spawn.telegraph_s !== undefined
      ? spec.spawn.telegraph_s
      : (mode === 'drop' || mode === 'throw' ? DROP_SHIMMER_DURATION_S : 0);

    // Compute throw velocity + ballistic gravity compensation + seeded spread_deg when mode === 'throw'
    let linvel = null;
    let throwTarget = null;
    if (mode === 'throw') {
      const ct = getCreatureState ? getCreatureState() : { position: { x: 0, y: 0, z: 0 }, heading: 0 };
      const spd = spec.spawn.speed_mps || 14;
      const aimOff = spec.spawn.aim === 'offset' ? 2.6 : 0;
      const perpAngle = (ct.heading ?? 0) + Math.PI * 0.5;
      const aimX = (ct.position?.x ?? 0) + Math.cos(perpAngle) * aimOff;
      const aimZ = (ct.position?.z ?? 0) - Math.sin(perpAngle) * aimOff;
      const aimGround = heightAccess ? heightAccess.getHeight(aimX, aimZ) : (ct.position?.y ?? worldPos.groundH);
      const aimY = Math.max(aimGround + 0.85, ct.position?.y ?? aimGround + 0.85);
      const dx = aimX - worldPos.x;
      const dy = aimY - worldPos.y;
      const dz = aimZ - worldPos.z;
      const horizD = Math.hypot(dx, dz) || 1;
      const spreadRad = ((spec.spawn.spread_deg ?? 2) * Math.PI) / 180;
      const yawJitter = (rng() * 2 - 1) * spreadRad;
      const pitchJitter = (rng() * 2 - 1) * spreadRad * 0.5;
      const baseYaw = Math.atan2(dz, dx) + yawJitter;
      const flightT = Math.max(0.12, horizD / spd);
      const vyNeeded = dy / flightT + 0.5 * 9.81 * flightT + Math.sin(pitchJitter) * spd;
      const horizSpeed = Math.max(3.5, Math.sqrt(Math.max(4, spd * spd - Math.min(vyNeeded * vyNeeded * 0.2, spd * spd * 0.45))));
      linvel = {
        x: Math.cos(baseYaw) * horizSpeed,
        y: Math.min(spd * 0.9, vyNeeded),
        z: Math.sin(baseYaw) * horizSpeed,
      };
      throwTarget = { x: aimX, y: aimY, z: aimZ, flightT };
    }

    // Separate creature 20-cap vs world 40-cap
    if (owner === 'creature') {
      if (countOwnerObjects('creature') >= CREATURE_MAX_OWNED_OBJECTS) {
        const oldestCreatureId = findEvictableOldestId(false, 'creature');
        if (oldestCreatureId) {
          beginDissolveOut(oldestCreatureId, 'creature_cap_evict');
        } else {
          return { ok: false, id: null, reason: 'creature_object_cap_reached' };
        }
      }
    }

    let nonDissolvingCount = pendingRecords.size;
    for (const r of activeRecords.values()) {
      if (!r.dissolving) nonDissolvingCount++;
    }
    if (nonDissolvingCount >= 40) {
      const oldestKey = findEvictableOldestId(false, owner === 'debris' ? 'debris' : null)
        || findEvictableOldestId(false);
      if (oldestKey) {
        beginDissolveOut(oldestKey, 'cap_evict');
      }
    }

    const halfY = colliderInfo.bounds.halfExtents[1] || 0.3;
    const predictedImpact = mode === 'drop'
      ? { x: worldPos.x, y: worldPos.groundH, z: worldPos.z, radius: Math.max(colliderInfo.bounds.halfExtents[0], colliderInfo.bounds.halfExtents[2]) }
      : (throwTarget ? { x: throwTarget.x, y: throwTarget.y - 0.85, z: throwTarget.z, radius: Math.max(colliderInfo.bounds.halfExtents[0], colliderInfo.bounds.halfExtents[2]) } : null);

    if (immediatePhysics || ((mode === 'drop' || mode === 'throw') && shimmerDuration <= 0)) {
      const pending = {
        id,
        spec,
        colliderInfo,
        position: worldPos,
        mode,
        owner,
        linvel,
        throwTarget,
        predictedImpact,
        halfY,
        contactForceEvents: options.contactForceEvents,
        protected: options.protected,
      };
      const spawnedId = activatePhysicsForPending(pending);
      return { ok: Boolean(spawnedId), id: spawnedId, spec, validation, worldPos, colliderInfo, predictedImpact };
    }

    const duration = mode === 'materialize' ? MATERIALIZE_DURATION_S : Math.max(0.05, shimmerDuration);
    const pending = {
      id,
      spec,
      colliderInfo,
      position: worldPos,
      mode,
      owner,
      linvel,
      throwTarget,
      predictedImpact,
      halfY,
      elapsedS: 0,
      durationS: duration,
      contactForceEvents: options.contactForceEvents,
      protected: options.protected,
    };
    pendingRecords.set(id, pending);

    if (onVisualSpawn) {
      onVisualSpawn(id, spec, {
        pending: true,
        mode,
        position: worldPos,
        durationS: duration,
        predictedImpact,
      });
    }
    emit({
      type: 'object_spawning',
      id,
      name: spec.name,
      archetype: spec.archetype || null,
      mode,
      durationS: duration,
      telegraph_s: duration,
      position: { ...worldPos },
      predictedImpact,
      mass_kg: colliderInfo.mass_kg,
      owner,
    });

    return { ok: true, id, pending: true, spec, validation, worldPos, colliderInfo, predictedImpact };
  }

  async function spawnFromText(text, options = {}) {
    const trimmed = String(text || '').trim();
    if (!trimmed) {
      return { ok: false, id: null, refused: true, reason: 'Empty input' };
    }

    const useGemini = Boolean(options.useGemini && typeof fetchRemoteSpec === 'function');
    if (useGemini) {
      try {
        const res = await fetchRemoteSpec(trimmed);
        if (res?.refused) {
          lastSpecRecord = {
            timestamp: Date.now(),
            source: 'gemini',
            inputText: trimmed,
            valid: false,
            reason: res.reason || 'Gemini refused unknown request',
            changes: [],
            spec: null,
          };
          emit({ type: 'object_refused', inputText: trimmed, reason: lastSpecRecord.reason, source: 'gemini' });
          return { ok: false, id: null, refused: true, reason: lastSpecRecord.reason };
        }
        if (res?.spec) {
          return spawnFromSpec(res.spec, { ...options, source: 'gemini', inputText: trimmed });
        }
      } catch (err) {
        emit({
          type: 'object_error',
          inputText: trimmed,
          reason: err?.message || 'Remote object generator failed',
        });
        // Fall through to mock only if fallback permitted, otherwise refuse cleanly
        if (options.strictRemote) {
          return { ok: false, id: null, refused: true, reason: err?.message || 'Remote failure' };
        }
      }
    }

    const mockRes = getMockObjectSpecForText(trimmed);
    if (mockRes.refused || !mockRes.spec) {
      lastSpecRecord = {
        timestamp: Date.now(),
        source: 'mock',
        inputText: trimmed,
        valid: false,
        reason: mockRes.reason || 'Unknown object',
        changes: [],
        spec: null,
      };
      emit({
        type: 'object_refused',
        inputText: trimmed,
        reason: mockRes.reason,
        source: 'mock',
      });
      return { ok: false, id: null, refused: true, reason: mockRes.reason };
    }

    return spawnFromSpec(mockRes.spec, { ...options, source: 'mock', inputText: trimmed });
  }

  function step(dt) {
    if (!Number.isFinite(dt) || dt <= 0) return;

    // 1. Advance pending materialize / drop-shimmer objects
    for (const [id, p] of Array.from(pendingRecords.entries())) {
      p.elapsedS += dt;
      const frac = Math.min(1, p.elapsedS / Math.max(1e-4, p.durationS));
      if (onVisualUpdate) {
        onVisualUpdate(id, {
          pending: true,
          mode: p.mode,
          materializeProgress: p.mode === 'materialize' ? frac : 1,
          shimmerProgress: frac,
        });
      }
      if (p.elapsedS >= p.durationS) {
        pendingRecords.delete(id);
        activatePhysicsForPending(p);
      }
    }

    // 2. Advance active objects: lifetime + dissolve-out
    for (const [id, rec] of Array.from(activeRecords.entries())) {
      rec.ageS += dt;
      if (!rec.dissolving && rec.lifetime_s && rec.ageS >= rec.lifetime_s) {
        beginDissolveOut(id, 'lifetime');
      }
      if (rec.dissolving) {
        rec.dissolveTimer += dt;
        const frac = Math.min(1, rec.dissolveTimer / DISSOLVE_OUT_DURATION_S);
        if (onVisualUpdate) {
          onVisualUpdate(id, { dissolve: frac, reason: rec.dissolveReason });
        }
        if (rec.dissolveTimer >= DISSOLVE_OUT_DURATION_S) {
          removeImmediately(id, rec.dissolveReason || 'dissolved');
        }
      }
    }

    // 3. Reconcile any bodies evicted or removed directly inside Rapier
    if (physicsWorld) {
      for (const id of Array.from(activeRecords.keys())) {
        if (!physicsWorld.getTransform(id)) {
          activeRecords.delete(id);
          if (onVisualRemove) onVisualRemove(id, 'evicted');
        }
      }
    }

    // 4. Inspect physics contact events for impact dust puffs + logging
    if (physicsWorld) {
      const contactEvs = physicsWorld.getContactEvents();
      for (let i = contactEvs.length - 1; i >= 0; i--) {
        const ev = contactEvs[i];
        if (!ev.started) continue;
        const dynId = ev.a?.kind === 'dynamic' ? ev.a.id : (ev.b?.kind === 'dynamic' ? ev.b.id : null);
        if (!dynId) continue;
        const rec = activeRecords.get(dynId);
        if (!rec || rec.lastContactStep >= ev.step) continue;
        const tr = physicsWorld.getTransform(dynId);
        if (!tr) continue;
        const spd = Math.hypot(tr.linvel.x, tr.linvel.y, tr.linvel.z);
        const energyJ = 0.5 * rec.colliderInfo.mass_kg * spd * spd;
        if (energyJ >= 25) {
          rec.lastContactStep = ev.step;
          if (onDustBurst) {
            onDustBurst(tr.position, energyJ, rec.spec.name);
          }
          emit({
            type: 'object_impact',
            id: dynId,
            name: rec.spec.name,
            energyJ: Number(energyJ.toFixed(1)),
            speedMps: Number(spd.toFixed(2)),
            position: tr.position,
            hitKind: ev.a?.id === dynId ? ev.b?.kind : ev.a?.kind,
          });
        }
      }
    }
  }

  /**
   * Expose pending drop/throw objects during their telegraph_s warning window
   * so reactions, S1 learning, and threat debug overlays see predicted arrival before physics spawn.
   */
  function getPendingThreats(targetPos, maxRangeM = 16, opts = {}) {
    if (!targetPos || pendingRecords.size === 0) return [];
    const tx = targetPos.x ?? 0;
    const tz = targetPos.z ?? 0;
    const heading = opts.heading ?? 0;
    const out = [];
    for (const p of pendingRecords.values()) {
      if (p.mode !== 'drop' && p.mode !== 'throw') continue;
      if (p.owner === 'creature') continue;
      const remTele = Math.max(0, p.durationS - p.elapsedS);
      const imp = p.predictedImpact || { x: p.position.x, y: p.position.groundH, z: p.position.z, radius: 0.5 };
      const dist = Math.hypot(p.position.x - tx, p.position.z - tz);
      const impDist = Math.hypot(imp.x - tx, imp.z - tz);
      if (dist > maxRangeM && impDist > maxRangeM) continue;

      let flightT = 1.0;
      let energyJ = 100;
      const m = p.colliderInfo?.mass_kg || 50;
      if (p.mode === 'drop') {
        const dropH = Math.max(0.4, p.position.y - (p.halfY || 0.3) - p.position.groundH);
        flightT = Math.sqrt((2 * dropH) / 9.81);
        const vImp = Math.sqrt(2 * 9.81 * dropH);
        energyJ = 0.5 * m * vImp * vImp;
      } else if (p.linvel) {
        flightT = p.throwTarget?.flightT || Math.max(0.25, dist / Math.max(5, Math.hypot(p.linvel.x, p.linvel.z)));
        const vyImp = p.linvel.y - 9.81 * flightT;
        const vSq = p.linvel.x * p.linvel.x + vyImp * vyImp + p.linvel.z * p.linvel.z;
        energyJ = 0.5 * m * vSq;
      }

      const bearingRad = Math.atan2(-(p.position.z - tz), p.position.x - tx);
      const bearingDeg = (bearingRad * 180) / Math.PI;
      let relRad = (bearingRad - heading) % (Math.PI * 2);
      if (relRad > Math.PI) relRad -= Math.PI * 2;
      if (relRad < -Math.PI) relRad += Math.PI * 2;

      out.push({
        id: p.id,
        archetype: p.spec.archetype || p.spec.name,
        mode: p.mode,
        telegraphing: true,
        telegraphRemainingS: Number(remTele.toFixed(2)),
        timeToImpact: Number((remTele + flightT).toFixed(2)),
        bearing: Number(bearingDeg.toFixed(1)),
        bearingRad: Number(bearingRad.toFixed(3)),
        relBearingDeg: Number(((relRad * 180) / Math.PI).toFixed(1)),
        energy: Number(energyJ.toFixed(1)),
        mass_kg: Number(m.toFixed(2)),
        speed: p.mode === 'throw' && p.linvel ? Number(Math.hypot(p.linvel.x, p.linvel.y, p.linvel.z).toFixed(2)) : 0,
        distanceM: Number(dist.toFixed(2)),
        impactDistM: Number(impDist.toFixed(2)),
        impactPos: {
          x: Number(imp.x.toFixed(2)),
          y: Number((imp.y ?? p.position.groundH).toFixed(2)),
          z: Number(imp.z.toFixed(2)),
        },
        impactRadius: Number((imp.radius ?? 0.5).toFixed(2)),
        originPos: { x: p.position.x, y: p.position.y, z: p.position.z },
        velocity: p.linvel ? { ...p.linvel } : { x: 0, y: -Math.sqrt(2 * 9.81 * Math.max(0.4, p.position.y - p.position.groundH)), z: 0 },
      });
    }
    out.sort((a, b) => a.timeToImpact - b.timeToImpact);
    return out;
  }

  function reset() {
    for (const id of Array.from(pendingRecords.keys())) {
      if (onVisualRemove) onVisualRemove(id, 'reset');
    }
    pendingRecords.clear();
    for (const id of Array.from(activeRecords.keys())) {
      if (onVisualRemove) onVisualRemove(id, 'reset');
    }
    activeRecords.clear();
  }

  return {
    spawnFromSpec,
    spawnFromText,
    step,
    despawn: (id) => beginDissolveOut(id, 'despawn'),
    removeImmediately,
    reset,
    getActiveIds: () => Array.from(activeRecords.keys()),
    getPendingIds: () => Array.from(pendingRecords.keys()),
    getCreatureObjectCount: () => countOwnerObjects('creature'),
    getPendingThreats,
    getRecord: (id) => activeRecords.get(id) || pendingRecords.get(id) || null,
    getLastSpecRecord: () => lastSpecRecord,
    getArchetypes: () => ({ ...ARCHETYPES }),
  };
}
