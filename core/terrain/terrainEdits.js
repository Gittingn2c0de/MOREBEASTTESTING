/**
 * Overlay terrain edit manager for I1 digs, impact craters, and H1c hand pokes.
 * Never mutates seeded rawHeights; manages <= 30 edits with merge/blend-out budget,
 * syncs heightAccess, navigation local region, Rapier heightfield collider, and mesh window.
 * Pure JS engine module — zero Three.js or DOM imports.
 */

export const MAX_TERRAIN_EDITS = 30;
export const MAX_CUMULATIVE_DEPTH_M = 1.2;
export const DEFAULT_DIG_RADIUS_M = 0.8;
export const DEFAULT_DIG_DEPTH_M = 0.25;
export const IMPACT_CRATER_ENERGY_THRESHOLD_KJ = 20;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function mergeBounds(a, b) {
  if (!a) return b ? { ...b } : null;
  if (!b) return { ...a };
  return {
    minX: Math.min(a.minX, b.minX),
    maxX: Math.max(a.maxX, b.maxX),
    minZ: Math.min(a.minZ, b.minZ),
    maxZ: Math.max(a.maxZ, b.maxZ),
  };
}

function editBounds(edit) {
  return {
    minX: edit.x - edit.radius - 0.5,
    maxX: edit.x + edit.radius + 0.5,
    minZ: edit.z - edit.radius - 0.5,
    maxZ: edit.z + edit.radius + 0.5,
  };
}

export function computeImpactCraterParams(energyKJ) {
  if (!Number.isFinite(energyKJ) || energyKJ <= IMPACT_CRATER_ENERGY_THRESHOLD_KJ) {
    return null;
  }
  const radius = Math.min(2.5, 0.35 * Math.cbrt(energyKJ));
  const depth = 0.4 * radius;
  return {
    radius: Number(radius.toFixed(3)),
    depth: Number(depth.toFixed(3)),
  };
}

export function createTerrainEditsManager({
  heightAccess,
  navigation = null,
  physicsWorld = null,
  onTerrainEdited = null,
  minRebuildIntervalMs = 55,
  nowFn = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
} = {}) {
  if (!heightAccess) {
    throw new Error('createTerrainEditsManager requires heightAccess');
  }

  let edits = [];
  let seq = 1;
  let lastRebuildMs = 0;
  let lastRebuildCostMs = 0;
  let totalRebuildCount = 0;
  let pendingBounds = null;
  let lastRebuildTimestampMs = -Infinity;

  function syncConsumers(bounds, editRecord, forceRebuild = false) {
    if (!bounds) return { rebuildMs: 0, navMs: 0 };

    // 1. Update navigation local grid & slopes
    let navMs = 0;
    if (navigation && typeof navigation.updateTerrainRegion === 'function') {
      const n0 = nowFn();
      navigation.updateTerrainRegion(bounds);
      navMs = nowFn() - n0;
    }

    // 2. Wake resting bodies in affected window and rebuild Rapier heightfield collider
    let rebuildMs = 0;
    if (physicsWorld) {
      if (typeof physicsWorld.wakeBodiesInBounds === 'function') {
        physicsWorld.wakeBodiesInBounds(bounds);
      }
      const now = nowFn();
      if (forceRebuild || now - lastRebuildTimestampMs >= minRebuildIntervalMs) {
        const p0 = nowFn();
        physicsWorld.rebuildTerrainCollider(heightAccess);
        rebuildMs = nowFn() - p0;
        lastRebuildMs = rebuildMs;
        lastRebuildCostMs = rebuildMs;
        lastRebuildTimestampMs = now;
        totalRebuildCount++;
        pendingBounds = null;
      } else {
        pendingBounds = mergeBounds(pendingBounds, bounds);
      }
    }

    if (typeof onTerrainEdited === 'function') {
      try {
        onTerrainEdited({ bounds, edit: editRecord, rebuildMs, navMs });
      } catch {
        // ignore listener failure
      }
    }
    return { rebuildMs, navMs };
  }

  function flushPendingPhysicsRebuild() {
    if (!pendingBounds || !physicsWorld) return 0;
    const now = nowFn();
    if (now - lastRebuildTimestampMs < minRebuildIntervalMs) return 0;
    const p0 = nowFn();
    physicsWorld.rebuildTerrainCollider(heightAccess);
    const ms = nowFn() - p0;
    lastRebuildMs = ms;
    lastRebuildCostMs = ms;
    lastRebuildTimestampMs = now;
    totalRebuildCount++;
    pendingBounds = null;
    return ms;
  }

  function applyEditEntry(entry, opts = {}) {
    const halfW = heightAccess.halfWorld - 2;
    const cx = clamp(Number(entry.x) || 0, -halfW, halfW);
    const cz = clamp(Number(entry.z) || 0, -halfW, halfW);
    const radius = clamp(Number(entry.radius) || DEFAULT_DIG_RADIUS_M, 0.25, 3.2);
    const delta = clamp(Number(entry.delta) || -DEFAULT_DIG_DEPTH_M, -MAX_CUMULATIVE_DEPTH_M, 0.8);

    const newEdit = {
      id: `edit-${seq++}`,
      kind: entry.kind || 'dig',
      x: Number(cx.toFixed(3)),
      z: Number(cz.toFixed(3)),
      radius: Number(radius.toFixed(3)),
      delta: Number(delta.toFixed(4)),
      meta: entry.meta || null,
    };

    let dirtyBounds = editBounds(newEdit);

    // Budget enforcement (max 30 edits): merge with close same-sign edit if overlapping closely, else blend out oldest
    if (edits.length >= MAX_TERRAIN_EDITS) {
      let mergeIdx = -1;
      for (let i = 0; i < edits.length; i++) {
        const e = edits[i];
        const d = Math.hypot(e.x - newEdit.x, e.z - newEdit.z);
        if (d <= 0.35 * Math.min(e.radius, newEdit.radius) && Math.sign(e.delta) === Math.sign(newEdit.delta)) {
          mergeIdx = i;
          break;
        }
      }
      if (mergeIdx >= 0) {
        const target = edits[mergeIdx];
        dirtyBounds = mergeBounds(dirtyBounds, editBounds(target));
        target.x = Number(((target.x + newEdit.x) * 0.5).toFixed(3));
        target.z = Number(((target.z + newEdit.z) * 0.5).toFixed(3));
        target.radius = Math.max(target.radius, newEdit.radius);
        target.delta = clamp(target.delta + newEdit.delta, -MAX_CUMULATIVE_DEPTH_M, 0.8);
      } else {
        const evicted = edits.shift();
        if (evicted) {
          dirtyBounds = mergeBounds(dirtyBounds, editBounds(evicted));
        }
        edits.push(newEdit);
      }
    } else {
      edits.push(newEdit);
    }

    heightAccess.setEdits(edits, dirtyBounds);
    const syncInfo = syncConsumers(dirtyBounds, newEdit, opts.forceRebuild !== false);

    return {
      ok: true,
      edit: newEdit,
      bounds: dirtyBounds,
      editCount: edits.length,
      centerHeight: heightAccess.getHeight(newEdit.x, newEdit.z),
      rawHeight: heightAccess.sampleRawHeight(newEdit.x, newEdit.z),
      rebuildMs: syncInfo.rebuildMs,
    };
  }

  function addDig({
    x,
    z,
    radius = DEFAULT_DIG_RADIUS_M,
    depth = DEFAULT_DIG_DEPTH_M,
    forceRebuild = true,
  }) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      return { ok: false, reason: 'invalid_coordinates' };
    }
    const rawH = heightAccess.getHeight(x, z);
    if (rawH < (heightAccess.waterLevel ?? 0) - 0.6) {
      return { ok: false, reason: 'underwater' };
    }
    const baseH = heightAccess.sampleRawHeight(x, z);
    const curDelta = rawH - baseH;
    if (curDelta <= -MAX_CUMULATIVE_DEPTH_M + 0.01) {
      return { ok: false, reason: 'max_depth_reached' };
    }

    const absDepth = clamp(Math.abs(depth), 0.05, MAX_CUMULATIVE_DEPTH_M);
    return applyEditEntry(
      {
        kind: 'dig',
        x,
        z,
        radius,
        delta: -absDepth,
      },
      { forceRebuild }
    );
  }

  function addImpactCrater({ x, z, energyKJ, forceRebuild = true }) {
    const params = computeImpactCraterParams(energyKJ);
    if (!params) {
      return { ok: false, reason: 'energy_below_threshold' };
    }
    return applyEditEntry(
      {
        kind: 'crater',
        x,
        z,
        radius: params.radius,
        delta: -params.depth,
        meta: { energyKJ: Number(energyKJ.toFixed(1)) },
      },
      { forceRebuild }
    );
  }

  function addHandPoke({ x, z, mode = 'crater', radius = 0.85, depth = 0.16, forceRebuild = false }) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      return { ok: false, reason: 'invalid_coordinates' };
    }
    let delta = -clamp(Math.abs(depth), 0.04, 0.35);
    if (mode === 'flatten') {
      const hCenter = heightAccess.getHeight(x, z);
      const avgRing =
        0.25 *
        (heightAccess.getHeight(x + radius, z) +
          heightAccess.getHeight(x - radius, z) +
          heightAccess.getHeight(x, z + radius) +
          heightAccess.getHeight(x, z - radius));
      delta = clamp((avgRing - hCenter) * 0.85, -0.3, 0.3);
      if (Math.abs(delta) < 0.025) {
        return { ok: false, reason: 'already_flat' };
      }
    }
    return applyEditEntry(
      {
        kind: mode === 'flatten' ? 'hand_flatten' : 'hand_crater',
        x,
        z,
        radius,
        delta,
      },
      { forceRebuild }
    );
  }

  function addBerm({
    x,
    z,
    radius = 0.9,
    height = 0.34,
    forceRebuild = true,
  }) {
    if (!Number.isFinite(x) || !Number.isFinite(z)) {
      return { ok: false, reason: 'invalid_coordinates' };
    }
    const rawH = heightAccess.getHeight(x, z);
    if (rawH < (heightAccess.waterLevel ?? 0) + 0.15) {
      return { ok: false, reason: 'underwater' };
    }
    const baseH = heightAccess.sampleRawHeight(x, z);
    const curDelta = rawH - baseH;
    if (curDelta >= 0.78) {
      return { ok: false, reason: 'max_height_reached' };
    }
    const absH = clamp(Math.abs(height), 0.1, 0.75);
    return applyEditEntry(
      {
        kind: 'berm',
        x,
        z,
        radius,
        delta: absH,
      },
      { forceRebuild }
    );
  }

  function clearAll() {
    if (edits.length === 0) return { ok: true, cleared: 0 };
    let bounds = null;
    for (const e of edits) {
      bounds = mergeBounds(bounds, editBounds(e));
    }
    const count = edits.length;
    edits = [];
    pendingBounds = null;
    heightAccess.clearEdits();
    if (bounds) {
      syncConsumers(bounds, { kind: 'clear' }, true);
    }
    return { ok: true, cleared: count, bounds };
  }

  function setWorldRefs({ heightAccess: nextHa, navigation: nextNav, physicsWorld: nextPhys } = {}) {
    if (nextHa) heightAccess = nextHa;
    if (nextNav !== undefined) navigation = nextNav;
    if (nextPhys !== undefined) physicsWorld = nextPhys;
    edits = [];
    pendingBounds = null;
  }

  return {
    addDig,
    addBerm,
    addImpactCrater,
    addHandPoke,
    flushPendingPhysicsRebuild,
    clearAll,
    setWorldRefs,
    getEdits: () => edits.map((e) => ({ ...e })),
    getEditCount: () => edits.length,
    getStats: () => ({
      editCount: edits.length,
      maxEdits: MAX_TERRAIN_EDITS,
      maxDepthM: MAX_CUMULATIVE_DEPTH_M,
      lastRebuildMs: Number(lastRebuildMs.toFixed(2)),
      lastRebuildCostMs: Number(lastRebuildCostMs.toFixed(2)),
      totalRebuildCount,
      version: heightAccess.getVersion(),
    }),
  };
}
