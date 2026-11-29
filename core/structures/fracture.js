/**
 * S1a/S1b Structure Registry, Crude Part-Fracture Strength Model, Debris Generation,
 * Matter Budget Management, Shelter Cover Queries, & Navigation Layer Sync.
 *
 * Formula per part: strength_J = c_material * part_volume_m3
 *   wood  ~ 3e4 J/m^3
 *   stone ~ 2e5 J/m^3
 *   metal ~ 4e5 J/m^3
 *
 * Pure engine module — zero Three.js or DOM imports.
 */

import {
  CREATURE_MAX_OWNED_OBJECTS,
  MATERIAL_PRESETS,
  computePartStrengthJ,
  estimatePartVolume,
} from '../objects/spec.js';
import {
  DEFAULT_PARITY,
  buildStructureLayoutSpec,
  computeParityProfile,
  planBestStructurePlacement,
} from './builder.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function createStructureManager({
  physicsWorld = null,
  objectSpawner = null,
  heightAccess = null,
  navigation = null,
  placementObjects = [],
  parity = DEFAULT_PARITY,
  onEvent = null,
  onVisualAdd = null,
  onVisualPartBreak = null,
  onVisualUpdate = null,
  onVisualRemove = null,
  onDustBurst = null,
} = {}) {
  let seq = 1;
  let simTimeS = 0;
  let parityValue = clamp(Number.isFinite(Number(parity)) ? Number(parity) : DEFAULT_PARITY, 0, 1);
  let parityProfile = computeParityProfile(parityValue);
  let matterBudget = parityProfile.maxMatter;

  const structures = new Map(); // structureId -> structure record
  const physicsIdToStructPart = new Map(); // staticPhysicsId -> { structureId, partIdx }
  const impactCooldowns = new Map(); // `${physicsId}:${dynId}` -> untilStep

  function emit(type, payload = {}) {
    if (typeof onEvent === 'function') {
      try {
        onEvent({ type, ...payload });
      } catch {
        // ignore listener failures
      }
    }
  }

  function getCreatureOwnedCount() {
    let structCount = 0;
    for (const s of structures.values()) {
      if (s.owner === 'creature' && !s.destroyed) structCount++;
    }
    const dynCreature = objectSpawner?.getCreatureObjectCount ? objectSpawner.getCreatureObjectCount() : 0;
    return structCount + dynCreature;
  }

  function getNavObstacles() {
    const out = [];
    for (const st of structures.values()) {
      if (st.destroyed) continue;
      for (const p of st.parts) {
        if (p.fractured) continue;
        // Elevated roofs do not block ground walking paths underneath canopies
        if (p.role === 'roof' && (p.localBottomY ?? 0) > 1.25) continue;
        out.push({
          id: `${st.id}-p${p.partIdx}`,
          x: Number(p.worldPos.x.toFixed(3)),
          z: Number(p.worldPos.z.toFixed(3)),
          y: Number(p.worldPos.y.toFixed(3)),
          radius: Number((p.footprintR ?? 0.35).toFixed(3)),
          halfX: Number(((p.partSpec.size?.[0] ?? 0.4) * 0.5).toFixed(3)),
          halfZ: Number(((p.partSpec.size?.[2] ?? 0.4) * 0.5).toFixed(3)),
          rotY: Number(((((p.partSpec.rot_deg?.[1] || 0) * Math.PI) / 180)).toFixed(3)),
        });
      }
    }
    return out;
  }

  function syncNavObstacles() {
    if (!navigation || typeof navigation.setDynamicObstacles !== 'function') return;
    const sleepingObs = physicsWorld?.getSleepingObstacles ? physicsWorld.getSleepingObstacles() : [];
    const structObs = getNavObstacles();
    navigation.setDynamicObstacles([...sleepingObs, ...structObs]);
  }

  function attachPartCollider(structure, partRec) {
    if (!physicsWorld) return null;
    const p = partRec.partSpec;
    const staticId = `${structure.id}-p${partRec.partIdx}`;
    const physId = physicsWorld.addStatic({
      id: staticId,
      type: 'built_structure',
      shape: p.shape || 'box',
      size: p.size,
      position: partRec.worldPos,
      rot_deg: p.rot_deg || [0, 0, 0],
      friction: p.friction ?? 0.74,
      restitution: p.restitution ?? 0.05,
      contactForceEvents: true,
      contactForceThreshold: 35,
      userData: {
        structureId: structure.id,
        partIdx: partRec.partIdx,
        role: partRec.role,
        owner: structure.owner,
        destructible: true,
      },
      parts: [
        {
          shape: p.shape || 'box',
          size: p.size,
          pos: [0, 0, 0],
          rot_deg: [0, 0, 0],
          meta: {
            structureId: structure.id,
            partIdx: partRec.partIdx,
            role: partRec.role,
            destructible: true,
          },
        },
      ],
    });
    partRec.physicsId = physId;
    physicsIdToStructPart.set(physId, { structureId: structure.id, partIdx: partRec.partIdx });
    return physId;
  }

  /**
   * Place a validated layout into the world as a multi-part static destructible structure.
   */
  function placeStructure(layout, options = {}) {
    if (!layout || !layout.ok || !layout.spec) {
      return { ok: false, reason: layout?.reason || 'invalid_layout' };
    }
    const owner = options.owner || 'creature';
    const freeCost = Boolean(options.freeCost);
    const cost = freeCost ? 0 : (layout.matterCost ?? 5);

    if (owner === 'creature') {
      if (getCreatureOwnedCount() >= CREATURE_MAX_OWNED_OBJECTS) {
        return { ok: false, reason: 'creature_object_cap_reached' };
      }
      if (cost > matterBudget) {
        return { ok: false, reason: 'insufficient_matter', required: cost, available: matterBudget };
      }
    }

    const structureId = options.id || `struct-${seq++}`;
    const anchor = {
      x: layout.anchor.x,
      y: Number.isFinite(layout.anchor.y) ? layout.anchor.y : (heightAccess ? heightAccess.getHeight(layout.anchor.x, layout.anchor.z) : 0),
      z: layout.anchor.z,
    };

    const parts = layout.spec.parts.map((partSpec, idx) => {
      const role = layout.partRoles?.[idx] || 'part';
      const volumeM3 = estimatePartVolume(partSpec);
      const maxStrengthJ = computePartStrengthJ(partSpec);
      const wx = anchor.x + (partSpec.pos?.[0] || 0);
      const wy = anchor.y + (partSpec.pos?.[1] || 0);
      const wz = anchor.z + (partSpec.pos?.[2] || 0);
      const hx = (partSpec.size?.[0] || 0.4) * 0.5;
      const hz = (partSpec.size?.[2] || 0.4) * 0.5;
      const footprintR = Math.hypot(hx, hz);
      return {
        partIdx: idx,
        role,
        partSpec: JSON.parse(JSON.stringify(partSpec)),
        volumeM3: Number(volumeM3.toFixed(4)),
        maxStrengthJ: Number(maxStrengthJ.toFixed(1)),
        remainingStrengthJ: Number(maxStrengthJ.toFixed(1)),
        fractured: false,
        physicsId: null,
        worldPos: { x: wx, y: wy, z: wz },
        localBottomY: (partSpec.pos?.[1] || 0) - (partSpec.size?.[1] || 0.4) * 0.5,
        footprintR,
      };
    });

    const totalStrengthJ = parts.reduce((acc, p) => acc + p.maxStrengthJ, 0);
    const record = {
      id: structureId,
      owner,
      kind: layout.kind || 'canopy',
      material: layout.material || 'wood_light',
      name: layout.spec.name,
      spec: layout.spec,
      anchor,
      yawRad: layout.yawRad || 0,
      coverageRadius: layout.coverageRadius || 1.3,
      footprintRadius: layout.footprintRadius || 1.3,
      matterCost: cost,
      parts,
      totalStrengthJ: Number(totalStrengthJ.toFixed(1)),
      remainingStrengthJ: Number(totalStrengthJ.toFixed(1)),
      destroyed: false,
      builtAtS: Number(simTimeS.toFixed(2)),
      persistent: Boolean(options.persistent),
      hitCount: 0,
      heldCount: 0,
      fracturedPartCount: 0,
    };

    structures.set(structureId, record);
    if (owner === 'creature' && cost > 0) {
      matterBudget = Math.max(0, Number((matterBudget - cost).toFixed(2)));
    }

    for (const p of record.parts) {
      attachPartCollider(record, p);
    }
    syncNavObstacles();

    if (typeof onVisualAdd === 'function') {
      try {
        onVisualAdd(record);
      } catch {
        // ignore listener failures
      }
    }

    emit('structure_built', {
      structureId: record.id,
      kind: record.kind,
      material: record.material,
      owner: record.owner,
      matterCost: record.matterCost,
      matterRemaining: Number(matterBudget.toFixed(1)),
      totalStrengthJ: record.totalStrengthJ,
      anchor: record.anchor,
      coverageRadius: record.coverageRadius,
    });

    return { ok: true, structure: record };
  }

  function spawnPartDebris(structure, partRec, impPos, preVel) {
    if (!objectSpawner || typeof objectSpawner.spawnFromSpec !== 'function') return [];
    const preset = partRec.partSpec.material?.preset || 'wood_light';
    const matInfo = MATERIAL_PRESETS[preset] || MATERIAL_PRESETS.wood_light;
    const sz = partRec.partSpec.size || [0.8, 0.2, 0.8];
    const count = clamp(Math.round(2 + Math.min(2, partRec.volumeM3 * 1.4)), 2, 4);
    const debrisIds = [];

    for (let i = 0; i < count; i++) {
      const ang = (i / count) * Math.PI * 2 + partRec.partIdx * 0.7;
      const chunkSz = [
        clamp(sz[0] * (0.28 + (i % 2) * 0.08), 0.12, 0.75),
        clamp(sz[1] * 0.75, 0.08, 0.45),
        clamp(sz[2] * 0.3, 0.12, 0.75),
      ];
      const ox = Math.cos(ang) * Math.min(0.65, sz[0] * 0.28);
      const oz = Math.sin(ang) * Math.min(0.65, sz[2] * 0.28);
      const spec = {
        name: `${structure.kind} Debris`,
        parts: [
          {
            shape: 'box',
            size: chunkSz,
            pos: [0, 0, 0],
            rot_deg: [((i * 37) % 45) - 20, ((i * 73) % 180), ((i * 19) % 30) - 15],
            material: { preset, color: matInfo.color },
          },
        ],
        physics: {
          density: matInfo.defaultDensity || 700,
          friction: 0.72,
          restitution: 0.08,
          collider: 'box',
        },
        affordances: ['graspable'],
        spawn: { mode: 'materialize', near: 'point', point: [partRec.worldPos.x + ox, partRec.worldPos.z + oz], height_m: 0 },
        lifetime_s: 16,
      };
      const res = objectSpawner.spawnFromSpec(spec, {
        owner: 'debris',
        immediatePhysics: true,
        overridePos: {
          x: partRec.worldPos.x + ox,
          y: Math.max((heightAccess?.getHeight(partRec.worldPos.x + ox, partRec.worldPos.z + oz) ?? 0) + 0.25, partRec.worldPos.y),
          z: partRec.worldPos.z + oz,
        },
      });
      if (res?.ok && res.id) {
        debrisIds.push(res.id);
        if (physicsWorld?.setVelocity) {
          const scatterSpd = 1.1 + (i % 3) * 0.55;
          physicsWorld.setVelocity(
            res.id,
            {
              x: Math.cos(ang) * scatterSpd + (preVel?.x || 0) * 0.12,
              y: 1.0 + (i % 2) * 0.6 + Math.max(-2.5, (preVel?.y || 0) * 0.12),
              z: Math.sin(ang) * scatterSpd + (preVel?.z || 0) * 0.12,
            },
            { x: 1.4 - i * 0.5, y: 0.8, z: -1.1 + i * 0.4 },
            true
          );
        }
      }
    }
    return debrisIds;
  }

  function recomputeStructureTotals(st) {
    let rem = 0;
    let intact = 0;
    for (const p of st.parts) {
      if (!p.fractured) {
        rem += p.remainingStrengthJ;
        intact++;
      }
    }
    st.remainingStrengthJ = Number(rem.toFixed(1));
    if (intact === 0) {
      st.destroyed = true;
    }
  }

  /**
   * Step fracture detection, matter regeneration, and cooldown maintenance.
   */
  function step(dt, stepNumber = null) {
    if (Number.isFinite(dt) && dt > 0) {
      simTimeS += dt;
      // Passive matter regeneration toward parity cap
      if (matterBudget < parityProfile.maxMatter) {
        matterBudget = Math.min(parityProfile.maxMatter, Number((matterBudget + parityProfile.matterRegenPerS * dt).toFixed(3)));
      }
    }

    if (!physicsWorld || typeof physicsWorld.consumeStructureImpacts !== 'function') {
      return [];
    }

    const impacts = physicsWorld.consumeStructureImpacts();
    const results = [];
    let navDirty = false;

    for (const ev of impacts) {
      const ref = physicsIdToStructPart.get(ev.staticId);
      if (!ref) continue;
      const st = structures.get(ref.structureId);
      if (!st || st.destroyed) continue;
      const partRec = st.parts[ref.partIdx];
      if (!partRec || partRec.fractured) continue;

      const curStep = stepNumber ?? ev.step ?? 0;
      const cdKey = `${ev.staticId}:${ev.dynId}`;
      const cdUntil = impactCooldowns.get(cdKey) ?? -Infinity;
      if (curStep <= cdUntil && (ev.energyJ ?? 0) < 500) continue;

      const impactEnergyJ = Number((ev.energyJ || 0).toFixed(1));
      if (impactEnergyJ < 12) continue; // ignore gentle resting contact jitter

      if (impactCooldowns.size > 128) impactCooldowns.clear();
      impactCooldowns.set(cdKey, curStep + 10);

      st.hitCount++;

      if (impactEnergyJ > partRec.remainingStrengthJ) {
        // FRACTURE! Part breaks into 2-4 debris pieces, opposing impulse subtracts part strength from impactor
        const absorbedJ = partRec.remainingStrengthJ;
        const residualJ = Math.max(0, impactEnergyJ - absorbedJ);
        partRec.remainingStrengthJ = 0;
        partRec.fractured = true;
        st.fracturedPartCount++;
        recomputeStructureTotals(st);

        physicsIdToStructPart.delete(partRec.physicsId);
        physicsWorld.remove(partRec.physicsId);
        partRec.physicsId = null;
        navDirty = true;

        // Reduce impactor kinetic energy by absorbed part strength along incoming trajectory
        if (ev.massKg > 0 && physicsWorld.setVelocity) {
          const pre = ev.preVel || { x: 0, y: -1, z: 0 };
          const preMag = Math.hypot(pre.x, pre.y, pre.z) || 1;
          const postSpeed = Math.sqrt((2 * residualJ) / ev.massKg);
          const dirX = pre.x / preMag;
          const dirY = pre.y / preMag;
          const dirZ = pre.z / preMag;
          physicsWorld.setVelocity(
            ev.dynId,
            { x: dirX * postSpeed, y: dirY * postSpeed, z: dirZ * postSpeed },
            null,
            true
          );
        }

        const debrisIds = spawnPartDebris(st, partRec, ev.position, ev.preVel);
        if (typeof onVisualPartBreak === 'function') {
          try {
            onVisualPartBreak(st.id, partRec.partIdx, partRec);
          } catch {
            // ignore
          }
        }
        if (typeof onDustBurst === 'function') {
          onDustBurst(partRec.worldPos, absorbedJ, `${st.name} fractured`);
        }

        const outcome = {
          outcome: 'fractured',
          structureId: st.id,
          kind: st.kind,
          material: st.material,
          partIdx: partRec.partIdx,
          role: partRec.role,
          impactorId: ev.dynId,
          archetype: ev.archetype,
          impactEnergyJ,
          absorbedEnergyJ: Number(absorbedJ.toFixed(1)),
          residualEnergyJ: Number(residualJ.toFixed(1)),
          partStrengthJ: partRec.maxStrengthJ,
          debrisCount: debrisIds.length,
          debrisIds,
          hasContactForce: ev.hasContactForce,
          totalForceMagnitude: Number((ev.totalForceMagnitude || 0).toFixed(1)),
          structureDestroyed: st.destroyed,
        };
        results.push(outcome);
        emit('structure_part_fractured', outcome);
        if (st.destroyed) {
          emit('structure_destroyed', {
            structureId: st.id,
            kind: st.kind,
            material: st.material,
            impactorId: ev.dynId,
          });
        }
      } else {
        // HELD! Deduct energy absorbed / fatigue, static collider resists impact
        partRec.remainingStrengthJ = Math.max(0, Number((partRec.remainingStrengthJ - impactEnergyJ).toFixed(1)));
        st.heldCount++;
        recomputeStructureTotals(st);

        if (typeof onVisualUpdate === 'function') {
          try {
            onVisualUpdate(st);
          } catch {
            // ignore
          }
        }
        if (typeof onDustBurst === 'function' && impactEnergyJ >= 80) {
          onDustBurst(ev.position || partRec.worldPos, impactEnergyJ * 0.4, `${st.name} held`);
        }

        const outcome = {
          outcome: 'held',
          structureId: st.id,
          kind: st.kind,
          material: st.material,
          partIdx: partRec.partIdx,
          role: partRec.role,
          impactorId: ev.dynId,
          archetype: ev.archetype,
          impactEnergyJ,
          remainingStrengthJ: partRec.remainingStrengthJ,
          partStrengthJ: partRec.maxStrengthJ,
          strengthRatio: Number((partRec.remainingStrengthJ / Math.max(1, partRec.maxStrengthJ)).toFixed(3)),
          hasContactForce: ev.hasContactForce,
          totalForceMagnitude: Number((ev.totalForceMagnitude || 0).toFixed(1)),
        };
        results.push(outcome);
        emit('structure_part_held', outcome);
      }
    }

    if (navDirty) {
      syncNavObstacles();
    }
    return results;
  }

  function fortifyStructure(structureRef = null, opts = {}) {
    const target = resolveStructureRef(structureRef);
    if (!target || target.destroyed) {
      return { ok: false, reason: 'structure_not_found' };
    }
    const cost = 8;
    if (target.owner === 'creature' && matterBudget < cost && !opts.freeCost) {
      return { ok: false, reason: 'insufficient_matter', required: cost, available: matterBudget };
    }

    // Restore fractured/damaged parts first, or add top reinforcement slab if roof is intact
    let repairedCount = 0;
    for (const p of target.parts) {
      if (p.fractured) {
        p.fractured = false;
        p.remainingStrengthJ = p.maxStrengthJ;
        attachPartCollider(target, p);
        repairedCount++;
      } else if (p.remainingStrengthJ < p.maxStrengthJ * 0.9) {
        p.remainingStrengthJ = p.maxStrengthJ;
        repairedCount++;
      }
    }
    if (repairedCount === 0) {
      // Upgrade strength cap of main roof/wall part by +50% as reinforcement layer
      const primary = target.parts[0];
      if (primary) {
        primary.maxStrengthJ = Number((primary.maxStrengthJ * 1.5).toFixed(1));
        primary.remainingStrengthJ = primary.maxStrengthJ;
      }
    }

    target.destroyed = false;
    recomputeStructureTotals(target);
    if (target.owner === 'creature' && !opts.freeCost) {
      matterBudget = Math.max(0, Number((matterBudget - cost).toFixed(2)));
    }
    syncNavObstacles();
    if (typeof onVisualAdd === 'function') {
      onVisualAdd(target);
    }
    emit('structure_fortified', {
      structureId: target.id,
      repairedParts: repairedCount,
      totalStrengthJ: target.totalStrengthJ,
      remainingStrengthJ: target.remainingStrengthJ,
      matterRemaining: Number(matterBudget.toFixed(1)),
    });
    return { ok: true, structure: target, repairedParts: repairedCount };
  }

  function dismantleStructure(structureRef = null, requesterOwner = 'creature') {
    const target = resolveStructureRef(structureRef);
    if (!target) {
      return { ok: false, reason: 'structure_not_found' };
    }
    if (requesterOwner === 'creature' && target.owner !== 'creature') {
      return { ok: false, reason: 'not_owned_by_creature' };
    }

    for (const p of target.parts) {
      if (p.physicsId && physicsWorld) {
        physicsIdToStructPart.delete(p.physicsId);
        physicsWorld.remove(p.physicsId);
        p.physicsId = null;
      }
    }
    structures.delete(target.id);
    const refund = Number((target.matterCost * 0.6).toFixed(1));
    if (target.owner === 'creature') {
      matterBudget = Math.min(parityProfile.maxMatter, Number((matterBudget + refund).toFixed(1)));
    }
    syncNavObstacles();
    if (typeof onVisualRemove === 'function') {
      onVisualRemove(target.id, 'dismantled');
    }
    emit('structure_dismantled', {
      structureId: target.id,
      refund,
      matterRemaining: Number(matterBudget.toFixed(1)),
    });
    return { ok: true, structureId: target.id, refund };
  }

  function resolveStructureRef(ref, nearPos = null) {
    const active = Array.from(structures.values()).filter((s) => !s.destroyed);
    if (active.length === 0) return null;
    if (typeof ref === 'string' && ref.trim()) {
      const q = ref.trim().toLowerCase();
      const exact = active.find((s) => s.id.toLowerCase() === q);
      if (exact) return exact;
      const kindMatch = active.find((s) => s.kind.toLowerCase() === q || s.name.toLowerCase().includes(q));
      if (kindMatch) return kindMatch;
    }
    if (nearPos) {
      active.sort(
        (a, b) =>
          Math.hypot(a.anchor.x - nearPos.x, a.anchor.z - nearPos.z) -
          Math.hypot(b.anchor.x - nearPos.x, b.anchor.z - nearPos.z)
      );
    } else {
      active.sort((a, b) => b.builtAtS - a.builtAtS);
    }
    return active[0];
  }

  function findNearestShelter(pos, opts = {}) {
    if (!pos) return null;
    const maxDist = opts.maxDist ?? 40;
    const minStrengthJ = opts.minStrengthJ ?? 100;
    let best = null;
    let bestDist = Infinity;
    for (const s of structures.values()) {
      if (s.destroyed || s.remainingStrengthJ < minStrengthJ) continue;
      // Check roof intact for overhead cover when required
      if (opts.requireOverheadCover) {
        const roof = s.parts.find((p) => p.role === 'roof' && !p.fractured);
        if (!roof) continue;
      }
      const d = Math.hypot(s.anchor.x - pos.x, s.anchor.z - pos.z);
      if (d <= maxDist && d < bestDist) {
        best = s;
        bestDist = d;
      }
    }
    return best ? { structure: best, distanceM: Number(bestDist.toFixed(2)) } : null;
  }

  function isPointUnderCover(pos, threat = null) {
    if (!pos) return { covered: false, structure: null, remainingRoofStrengthJ: 0 };
    for (const s of structures.values()) {
      if (s.destroyed) continue;
      const roof = s.parts.find((p) => (p.role === 'roof' || p.role === 'deflector') && !p.fractured);
      if (roof && (s.kind === 'canopy' || s.kind === 'lean_to')) {
        const d = Math.hypot(pos.x - s.anchor.x, pos.z - s.anchor.z);
        if (d <= s.coverageRadius * 0.92) {
          return {
            covered: true,
            kind: s.kind,
            structure: s,
            remainingRoofStrengthJ: roof.remainingStrengthJ,
          };
        }
      }
      if ((s.kind === 'wall' || s.kind === 'deflector') && threat?.originPos) {
        const wallPart = s.parts.find((p) => !p.fractured);
        if (!wallPart) continue;
        // Check if structure sits roughly between creature and threat origin
        const toThreatX = threat.originPos.x - pos.x;
        const toThreatZ = threat.originPos.z - pos.z;
        const toWallX = s.anchor.x - pos.x;
        const toWallZ = s.anchor.z - pos.z;
        const dWall = Math.hypot(toWallX, toWallZ);
        const dThreat = Math.hypot(toThreatX, toThreatZ);
        if (dWall > 0.2 && dWall < dThreat && dWall <= 4.0) {
          const dot = (toThreatX * toWallX + toThreatZ * toWallZ) / (dThreat * dWall);
          if (dot >= 0.72) {
            return {
              covered: true,
              kind: s.kind,
              structure: s,
              remainingRoofStrengthJ: wallPart.remainingStrengthJ,
            };
          }
        }
      }
    }
    return { covered: false, structure: null, remainingRoofStrengthJ: 0 };
  }

  function setParity(nextParity) {
    parityValue = clamp(Number.isFinite(Number(nextParity)) ? Number(nextParity) : DEFAULT_PARITY, 0, 1);
    parityProfile = computeParityProfile(parityValue);
    matterBudget = Math.min(matterBudget, parityProfile.maxMatter);
    emit('parity_changed', { parity: parityValue, maxMatter: parityProfile.maxMatter });
    return { ...parityProfile };
  }

  function getSummaries() {
    return Array.from(structures.values())
      .filter((s) => !s.destroyed)
      .map((s) => ({
        id: s.id,
        kind: s.kind,
        material: s.material,
        owner: s.owner,
        anchor: { ...s.anchor },
        coverageRadius: s.coverageRadius,
        totalStrengthJ: s.totalStrengthJ,
        remainingStrengthJ: s.remainingStrengthJ,
        strengthRatio: Number((s.remainingStrengthJ / Math.max(1, s.totalStrengthJ)).toFixed(3)),
        intactParts: s.parts.filter((p) => !p.fractured).length,
        totalParts: s.parts.length,
        hitCount: s.hitCount,
        heldCount: s.heldCount,
        fracturedPartCount: s.fracturedPartCount,
        persistent: s.persistent,
      }));
  }

  function reset() {
    for (const s of structures.values()) {
      for (const p of s.parts) {
        if (p.physicsId && physicsWorld) {
          physicsWorld.remove(p.physicsId);
        }
      }
      if (typeof onVisualRemove === 'function') {
        onVisualRemove(s.id, 'reset');
      }
    }
    structures.clear();
    physicsIdToStructPart.clear();
    impactCooldowns.clear();
    matterBudget = parityProfile.maxMatter;
    simTimeS = 0;
    syncNavObstacles();
  }

  function exportStructuresState() {
    return Array.from(structures.values())
      .filter((s) => !s.destroyed)
      .map((s) => ({
        kind: s.kind,
        material: s.material,
        anchor: { ...s.anchor },
        yawRad: s.yawRad,
        persistent: s.persistent,
        spec: s.spec,
      }));
  }

  function restoreStructures(saved = []) {
    if (!Array.isArray(saved)) return 0;
    let restored = 0;
    for (const item of saved) {
      if (!item?.anchor || !item?.spec) continue;
      const layout = buildStructureLayoutSpec({
        kind: item.kind || 'canopy',
        material: item.material || 'stone',
        near: { x: item.anchor.x, z: item.anchor.z },
        creaturePos: item.anchor,
        heightAccess,
        parity: parityValue,
        existingSpec: item.kind === 'compose' ? item.spec : null,
      });
      if (layout.ok) {
        const res = placeStructure(layout, { persistent: Boolean(item.persistent), freeCost: true });
        if (res.ok) restored++;
      }
    }
    return restored;
  }

  return {
    placeStructure,
    planAndBuild: (opts = {}) => {
      const planned = planBestStructurePlacement({
        ...opts,
        heightAccess,
        navigation,
        physicsWorld,
        placementObjects,
        existingStructures: Array.from(structures.values()),
        availableMatter: opts.freeCost ? Infinity : matterBudget,
        creatureOwnedCount: getCreatureOwnedCount(),
        maxCreatureObjects: CREATURE_MAX_OWNED_OBJECTS,
        parity: parityValue,
      });
      if (!planned.ok) return planned;
      return placeStructure(planned.layout, {
        owner: opts.owner || 'creature',
        persistent: opts.persistent,
        freeCost: opts.freeCost,
      });
    },
    step,
    fortifyStructure,
    dismantleStructure,
    resolveStructureRef,
    findNearestShelter,
    isPointUnderCover,
    getNavObstacles,
    syncNavObstacles,
    setParity,
    getParity: () => parityValue,
    getParityProfile: () => ({ ...parityProfile }),
    getMatterBudget: () => Number(matterBudget.toFixed(1)),
    getMaxMatter: () => parityProfile.maxMatter,
    setMatterBudget: (v) => { matterBudget = clamp(Number(v) || 0, 0, parityProfile.maxMatter); },
    getCreatureOwnedCount,
    getStructureCount: () => Array.from(structures.values()).filter((s) => !s.destroyed).length,
    getStructure: (id) => structures.get(id) || null,
    getStructures: () => Array.from(structures.values()),
    getSummaries,
    exportStructuresState,
    restoreStructures,
    reset,
  };
}
