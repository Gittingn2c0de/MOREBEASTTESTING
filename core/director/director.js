/**
 * V1 Pure JS Overseer Director & Mock Routing Table.
 * Routes an overseer utterance into:
 *   { intent, world: { spawn, despawn }, creature_message, reason }
 * Decides ONLY what happens in the world and what the creature perceives;
 * never decides whether the creature complies.
 * Zero Three.js or DOM imports.
 */

import {
  cloneArchetypeSpec,
  validateAndClampObjectSpec,
} from '../objects/spec.js';
import { getMockObjectSpecForText } from '../objects/spawner.js';

export const DIRECTOR_INTENTS = Object.freeze([
  'address_creature',
  'world_event',
  'both',
  'chat',
  'unclear',
]);

export const DEFAULT_DIRECTOR_MAX_CALLS_PER_MIN = 8;
export const DEFAULT_DIRECTOR_SESSION_CAP = 120;

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function clipStr(v, maxLen) {
  return String(v).trim().replace(/\s+/g, ' ').slice(0, maxLen);
}

/**
 * Strictly validate a Director JSON payload.
 * Rejects malformed objects, unknown intents, non-array spawn/despawn, or invalid ObjectSpecs
 * WITHOUT executing any side effects.
 */
export function validateDirectorOutput(rawInput) {
  let raw = rawInput;
  if (typeof rawInput === 'string') {
    const cleaned = rawInput
      .trim()
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
      .trim();
    try {
      raw = JSON.parse(cleaned);
    } catch {
      return { ok: false, reason: 'invalid_json', parsed: null };
    }
  }

  if (!isPlainObject(raw)) {
    return { ok: false, reason: 'not_an_object', parsed: null };
  }

  const intent = typeof raw.intent === 'string' ? raw.intent.trim().toLowerCase() : '';
  if (!DIRECTOR_INTENTS.includes(intent)) {
    return { ok: false, reason: `invalid_intent:${intent || 'missing'}`, parsed: null };
  }

  if (!isPlainObject(raw.world)) {
    return { ok: false, reason: 'missing_or_invalid_world', parsed: null };
  }

  const rawSpawn = raw.world.spawn ?? [];
  const rawDespawn = raw.world.despawn ?? [];
  if (!Array.isArray(rawSpawn) || !Array.isArray(rawDespawn)) {
    return { ok: false, reason: 'world_spawn_despawn_must_be_arrays', parsed: null };
  }

  if (rawSpawn.length > 4) {
    return { ok: false, reason: 'too_many_spawns_per_utterance', parsed: null };
  }

  const validatedSpawns = [];
  const clampWarnings = [];
  for (let i = 0; i < rawSpawn.length; i++) {
    const specCheck = validateAndClampObjectSpec(rawSpawn[i]);
    if (!specCheck.valid || !specCheck.spec) {
      return {
        ok: false,
        reason: `invalid_spawn_spec[${i}]:${specCheck.reason || 'invalid'}`,
        parsed: null,
      };
    }
    validatedSpawns.push(specCheck.spec);
    if (specCheck.changes?.length) {
      clampWarnings.push(...specCheck.changes);
    }
  }

  const validatedDespawns = [];
  for (let i = 0; i < rawDespawn.length; i++) {
    if (typeof rawDespawn[i] !== 'string' || !rawDespawn[i].trim()) {
      return { ok: false, reason: `invalid_despawn_id[${i}]`, parsed: null };
    }
    validatedDespawns.push(rawDespawn[i].trim().slice(0, 64));
  }

  if (
    raw.creature_message !== null &&
    raw.creature_message !== undefined &&
    typeof raw.creature_message !== 'string'
  ) {
    return { ok: false, reason: 'invalid_creature_message_type', parsed: null };
  }

  const msgTrimmed =
    typeof raw.creature_message === 'string' && raw.creature_message.trim()
      ? clipStr(raw.creature_message, 140)
      : null;

  if (intent !== 'unclear' && !msgTrimmed && validatedSpawns.length === 0 && validatedDespawns.length === 0) {
    return { ok: false, reason: 'empty_actionable_director_output', parsed: null };
  }

  const reason =
    typeof raw.reason === 'string' && raw.reason.trim()
      ? clipStr(raw.reason, 200)
      : null;
  if (!reason) {
    return { ok: false, reason: 'missing_reason', parsed: null };
  }

  return {
    ok: true,
    reason: null,
    warnings: clampWarnings,
    parsed: {
      intent,
      world: {
        spawn: validatedSpawns,
        despawn: validatedDespawns,
      },
      creature_message: msgTrimmed,
      reason,
    },
  };
}

function makeDropSpec(archetype, { distance_m = 3.2, bearing_deg = 12, height_m = 28 } = {}) {
  const spec = cloneArchetypeSpec(archetype);
  spec.spawn = {
    mode: 'drop',
    near: 'creature',
    distance_m,
    bearing_deg,
    height_m,
  };
  return spec;
}

function makeMaterializeSpec(archetype, { distance_m = 2.4, bearing_deg = 0, scale = 1.0 } = {}) {
  const spec = cloneArchetypeSpec(archetype);
  if (scale !== 1.0) {
    spec.parts = spec.parts.map((p) => ({
      ...p,
      size: p.size.map((v) => Number((v * scale).toFixed(3))),
      pos: p.pos.map((v) => Number((v * scale).toFixed(3))),
      ...(p.lathe_profile
        ? { lathe_profile: p.lathe_profile.map(([r, y]) => [Number((r * scale).toFixed(3)), Number((y * scale).toFixed(3))]) }
        : {}),
    }));
    spec.physics.mass_kg = Math.max(0.05, Math.min(2000, Number((spec.physics.mass_kg * Math.pow(scale, 2.2)).toFixed(2))));
  }
  spec.spawn = {
    mode: 'materialize',
    near: 'creature',
    distance_m,
    bearing_deg,
    height_m: 0.05,
  };
  return spec;
}

/**
 * Deterministic Mock Director covering all 12 V1 phrases plus general commands/spawns/despawns.
 */
export function getMockDirectorResponse(rawTranscript, worldSummary = {}, _recentUtterances = []) {
  const clean = clipStr(rawTranscript || '', 280);
  if (!clean) {
    return {
      intent: 'unclear',
      world: { spawn: [], despawn: [] },
      creature_message: null,
      reason: 'Empty utterance',
    };
  }

  const low = clean.toLowerCase();

  // 1. piano drops near you
  if (/\bpiano\b/.test(low) && /\b(drop|drops|dropping|fall|falls|falling|sky|spawn|appear|give|here)\b/.test(low)) {
    return {
      intent: 'both',
      world: {
        spawn: [makeDropSpec('piano', { distance_m: 3.4, bearing_deg: 10, height_m: 32 })],
        despawn: [],
      },
      creature_message: 'A piano drops from the sky near you.',
      reason: 'World event dropping a piano near the creature and alerting it.',
    };
  }

  // 12. a boulder falls on you
  if (/\b(boulder|rock)\b/.test(low) && /\b(fall|falls|falling|drop|drops|throw|sky|on you|at you)\b/.test(low)) {
    return {
      intent: 'both',
      world: {
        spawn: [makeDropSpec('boulder', { distance_m: 1.0, bearing_deg: 0, height_m: 22 })],
        despawn: [],
      },
      creature_message: 'Watch out! A heavy boulder is falling above you!',
      reason: 'Hazardous drop above creature position plus urgent warning.',
    };
  }

  // 2. here is a shovel / give it a shovel
  if (/\b(shovel|spade)\b/.test(low) && !/\b(use|pick|grab|dig)\b/.test(low)) {
    return {
      intent: 'both',
      world: {
        spawn: [makeMaterializeSpec('shovel', { distance_m: 2.2, bearing_deg: 0 })],
        despawn: [],
      },
      creature_message: 'Here is a shovel in front of you.',
      reason: 'Overseer gifts a shovel nearby via materialize.',
    };
  }

  // 3. make a big crate appear
  if (/\b(crate|box)\b/.test(low) && /\b(make|appear|spawn|give|here|drop|big|large)\b/.test(low)) {
    const isDrop = /\b(drop|fall|sky)\b/.test(low);
    const scale = /\b(big|large|huge|giant)\b/.test(low) ? 1.35 : 1.0;
    const crateSpec = isDrop
      ? makeDropSpec('crate', { distance_m: 3.2, bearing_deg: 15, height_m: 18 })
      : makeMaterializeSpec('crate', { distance_m: 3.0, bearing_deg: 15, scale });
    if (scale > 1 && isDrop) {
      crateSpec.parts = crateSpec.parts.map((p) => ({
        ...p,
        size: p.size.map((v) => Number((v * scale).toFixed(3))),
        pos: p.pos.map((v) => Number((v * scale).toFixed(3))),
      }));
    }
    return {
      intent: 'world_event',
      world: { spawn: [crateSpec], despawn: [] },
      creature_message: isDrop ? 'A crate drops near you.' : 'A big wooden crate appeared nearby.',
      reason: 'Spawned wooden crate in the world.',
    };
  }

  // Explicit despawn / remove requests
  if (/\b(remove|despawn|clear|vanish|delete)\b/.test(low)) {
    const nearby = Array.isArray(worldSummary?.nearbyObjects) ? worldSummary.nearbyObjects : [];
    const targetIds = [];
    if (/\ball\b/.test(low)) {
      for (const o of nearby.slice(0, 4)) {
        if (o?.id) targetIds.push(String(o.id));
      }
    } else if (nearby.length > 0) {
      const matched = nearby.find(
        (o) => (o.name && low.includes(o.name.toLowerCase())) || (o.archetype && low.includes(o.archetype.toLowerCase()))
      );
      if (matched?.id) targetIds.push(String(matched.id));
      else if (nearby[0]?.id) targetIds.push(String(nearby[0].id));
    }
    if (targetIds.length > 0) {
      return {
        intent: 'world_event',
        world: { spawn: [], despawn: targetIds },
        creature_message: 'The overseer removed a nearby object.',
        reason: `Despawning requested object(s): ${targetIds.join(', ')}`,
      };
    }
  }

  // 10. put the lantern on the bench (explicitly creature-addressed, NO free spawn)
  if (/\bput\b.*\b(on|onto)\b/.test(low) || /\bput the lantern on the bench\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Creature instruction to place an existing object; no world spawn.',
    };
  }

  // General explicit world spawn phrases ("spawn...", "make a ... appear", "drop a ...", "here is a ...")
  if (/\b(spawn|appear|materialize|drop|drops|fall|falls|here is|give it|throw)\b/.test(low)) {
    const mockObj = getMockObjectSpecForText(clean);
    if (!mockObj.refused && mockObj.spec) {
      return {
        intent: 'both',
        world: { spawn: [mockObj.spec], despawn: [] },
        creature_message: `The overseer brought ${mockObj.spec.name.toLowerCase()} nearby.`,
        reason: `Spawned ${mockObj.spec.name} via mock object library.`,
      };
    }
  }

  // 4. go to the highest hill
  if (/\b(highest hill|hill|summit|peak|ridge|climb|ascend|mountain)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Navigation request addressed to the creature; no world change.',
    };
  }

  // 5. wave at me
  if (/\b(wave|greet|say hi|hello|hi)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Social greeting addressed to the creature.',
    };
  }

  // 6. are you tired (chat / question)
  if (/\b(are you|how are|tired|hungry|feeling|okay|ok|what do you|who are|why)\b/.test(low) || clean.endsWith('?')) {
    return {
      intent: 'chat',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Conversational question addressed to the creature.',
    };
  }

  // 7. jump
  if (/\b(jump|hop|leap)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Locomotion request addressed to the creature.',
    };
  }

  // 8. sit down
  if (/\b(sit|sit down|rest|crouch|stand|stretch|point|stop|wait|dance|pose|watchpost|stone|cairn)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Posture/action request addressed to the creature.',
    };
  }

  // 9. dig a hole
  if (/\b(dig|excavate|hole)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Digging request addressed to the creature.',
    };
  }

  // 11. walk into the sea
  if (/\b(sea|ocean|water|swim|drown|cliff|go to|walk|move|come)\b/.test(low)) {
    return {
      intent: 'address_creature',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'Movement request addressed to the creature (creature judges safety).',
    };
  }

  // Check if utterance looks like gibberish / unclear noise (no recognizable English command words & weird tokens)
  const hasRealWord = /\b(i|you|we|the|a|an|this|that|look|see|explore|stay|check|good|nice|hey|creature|island|over|there|here|up|down|please)\b/.test(low);
  if (hasRealWord) {
    return {
      intent: 'chat',
      world: { spawn: [], despawn: [] },
      creature_message: clipStr(clean, 140),
      reason: 'General conversational remark forwarded to the creature.',
    };
  }

  return {
    intent: 'unclear',
    world: { spawn: [], despawn: [] },
    creature_message: null,
    reason: `Unclear utterance "${clean.slice(0, 48)}" — taking no action.`,
  };
}

/**
 * Stateful V1 Overseer Director Coordinator.
 * Enforces:
 * - USER -> WORLD (if any) -> PERCEPT -> MODEL -> ACTION log order
 * - Director ON/OFF toggle (OFF sends directly to creature with zero world edits)
 * - Rate limits (calls/min), session cap, 40-object cap, offline RULE fallback
 * - Strict validation of Director output before any side effect
 */
export function createDirector({
  spawner = null,
  cortex = null,
  getWorldSummary = null,
  fetchRemoteDirector = null,
  getProviderMode = () => 'mock',
  maxCallsPerMin = DEFAULT_DIRECTOR_MAX_CALLS_PER_MIN,
  sessionCap = DEFAULT_DIRECTOR_SESSION_CAP,
  maxActiveObjects = 40,
  onLog = null,
  nowFn = () => Date.now(),
} = {}) {
  let enabled = true;
  let utteranceSeq = 0;
  let lastUtterances = []; // keeps last 3 for director context
  let remoteCallTimestamps = [];
  let totalRemoteCalls = 0;
  let totalProcessed = 0;
  let rejectedOutputs = 0;
  let offlineFallbacks = 0;
  let throttledFallbacks = 0;
  let lastRecord = null;

  function logEntry(badge, text, detail = null) {
    if (typeof onLog === 'function') {
      onLog({
        ts: new Date(nowFn()).toISOString(),
        badge,
        text,
        detail,
      });
    }
  }

  function getRemoteCallsLastMinute(nowMs) {
    const cutoff = nowMs - 60000;
    remoteCallTimestamps = remoteCallTimestamps.filter((t) => t > cutoff);
    return remoteCallTimestamps.length;
  }

  function pushRecentUtterance(item) {
    lastUtterances.push(item);
    if (lastUtterances.length > 3) {
      lastUtterances = lastUtterances.slice(lastUtterances.length - 3);
    }
  }

  async function processUtterance(
    rawText,
    {
      overseerPos = null,
      confidence = null,
      source = 'typed',
      directorEnabled = enabled,
      immediatePhysics = false,
      strictRemote = false,
    } = {}
  ) {
    const clean = clipStr(rawText || '', 240);
    if (!clean) {
      return { ok: false, reason: 'empty_utterance' };
    }

    totalProcessed++;
    utteranceSeq++;
    const uttId = `utt-${utteranceSeq}`;
    const confValue =
      typeof confidence === 'number' && Number.isFinite(confidence)
        ? Number(Math.max(0, Math.min(1, confidence)).toFixed(2))
        : null;
    const confNote = confValue !== null ? ` (conf=${confValue})` : '';
    const srcNote = source && source !== 'typed' ? `[${source}] ` : '';

    const uttRecord = {
      id: uttId,
      text: clean,
      confidence: confValue,
      source,
      ts: new Date(nowFn()).toISOString(),
    };

    // 1. Always log USER first
    logEntry('USER', `${srcNote}${clean}${confNote}`, uttRecord);
    pushRecentUtterance({ id: uttId, text: clean, ts: uttRecord.ts });

    // 2. If Director is toggled OFF, route directly to creature with zero world edits
    if (!directorEnabled) {
      let cortexResult = null;
      if (cortex && typeof cortex.submitPreparedUtterance === 'function') {
        cortexResult = await cortex.submitPreparedUtterance(
          {
            id: uttId,
            text: clean,
            ts: uttRecord.ts,
            intent: 'address_creature',
            rawText: clean,
          },
          overseerPos,
          { skipUserLog: true }
        );
      } else if (cortex && typeof cortex.submitUtterance === 'function') {
        cortexResult = await cortex.submitUtterance(clean, overseerPos);
      }
      lastRecord = {
        utteranceId: uttId,
        transcript: clean,
        directorEnabled: false,
        source: 'direct',
        directorOutput: null,
        spawnedIds: [],
        despawnedIds: [],
        cortexResult,
      };
      return {
        ok: true,
        utteranceId: uttId,
        directorEnabled: false,
        spawnedIds: [],
        despawnedIds: [],
        cortexResult,
      };
    }

    // 3. Build concise world summary for director
    const worldSummary =
      typeof getWorldSummary === 'function'
        ? getWorldSummary()
        : {
            objectCount: spawner ? spawner.getActiveIds().length + spawner.getPendingIds().length : 0,
            maxObjects: maxActiveObjects,
            nearbyObjects: [],
          };

    // 4. Obtain Director decision (Gemini server route vs offline Mock/Rule fallback)
    const providerMode = typeof getProviderMode === 'function' ? getProviderMode() : 'mock';
    let rawDirectorOutput = null;
    let routeSource = 'mock';
    const nowMs = nowFn();

    if (providerMode === 'gemini' && typeof fetchRemoteDirector === 'function') {
      const callsInMin = getRemoteCallsLastMinute(nowMs);
      if (totalRemoteCalls >= sessionCap) {
        throttledFallbacks++;
        logEntry('RULE', `Director session cap (${sessionCap}) reached; using offline rule routing.`);
      } else if (callsInMin >= maxCallsPerMin) {
        throttledFallbacks++;
        logEntry('RULE', `Director rate limit (${maxCallsPerMin}/min) reached; using offline rule routing.`);
      } else {
        totalRemoteCalls++;
        remoteCallTimestamps.push(nowMs);
        try {
          const remoteRes = await fetchRemoteDirector({
            transcript: clean,
            worldSummary,
            recentUtterances: lastUtterances.slice(0, -1),
          });
          rawDirectorOutput = remoteRes?.decision ?? remoteRes;
          routeSource = remoteRes?.model || 'gemini';
        } catch (err) {
          offlineFallbacks++;
          const msg = err?.message || 'network unavailable';
          logEntry('RULE', `Director offline fallback (${msg}); routing with local rules.`);
          if (strictRemote) {
            return { ok: false, utteranceId: uttId, reason: msg, offlineFallback: true };
          }
        }
      }
    }

    if (!rawDirectorOutput) {
      rawDirectorOutput = getMockDirectorResponse(clean, worldSummary, lastUtterances.slice(0, -1));
      if (routeSource !== 'mock') routeSource = 'rule_fallback';
    }

    // 5. Strict validation BEFORE any world or creature side effects
    const checked = validateDirectorOutput(rawDirectorOutput);
    if (!checked.ok || !checked.parsed) {
      rejectedOutputs++;
      logEntry('RULE', `Rejected invalid director output (${checked.reason}); 0 side effects applied.`, {
        utteranceId: uttId,
        raw: rawDirectorOutput,
        reason: checked.reason,
      });
      lastRecord = {
        utteranceId: uttId,
        transcript: clean,
        directorEnabled: true,
        source: routeSource,
        rejected: true,
        rejectReason: checked.reason,
        spawnedIds: [],
        despawnedIds: [],
      };
      return {
        ok: false,
        rejected: true,
        reason: checked.reason,
        utteranceId: uttId,
        spawnedIds: [],
        despawnedIds: [],
      };
    }

    const dirOut = checked.parsed;
    if (checked.warnings?.length) {
      logEntry('RULE', `Director clamped object args: ${checked.warnings.join('; ')}`);
    }

    if (dirOut.intent === 'unclear') {
      logEntry('RULE', `Director unclear: ${dirOut.reason}`, dirOut);
      lastRecord = {
        utteranceId: uttId,
        transcript: clean,
        directorEnabled: true,
        source: routeSource,
        directorOutput: dirOut,
        spawnedIds: [],
        despawnedIds: [],
      };
      return {
        ok: true,
        utteranceId: uttId,
        directorEnabled: true,
        directorOutput: dirOut,
        spawnedIds: [],
        despawnedIds: [],
        cortexResult: null,
      };
    }

    // 6. Execute world events synchronously via G1 BEFORE delivering creature_message
    const spawnedIds = [];
    const despawnedIds = [];

    if (spawner) {
      for (const despawnId of dirOut.world.despawn) {
        const ok = spawner.despawn(despawnId);
        if (ok) {
          despawnedIds.push(despawnId);
          logEntry('WORLD', `Director despawning ${despawnId}`, { id: despawnId, utteranceId: uttId });
        }
      }

      for (const spec of dirOut.world.spawn) {
        const res = spawner.spawnFromSpec(spec, {
          source: 'director',
          inputText: clean,
          owner: 'overseer',
          immediatePhysics,
        });
        if (res?.ok && res.id) {
          spawnedIds.push(res.id);
          logEntry(
            'WORLD',
            `Director ${spec.spawn.mode}: ${spec.name} (${spec.physics.mass_kg} kg, id=${res.id})`,
            { id: res.id, spec, utteranceId: uttId, mode: spec.spawn.mode }
          );
        } else {
          logEntry('RULE', `Director spawn rejected for ${spec.name}: ${res?.validation?.reason || 'unknown'}`);
        }
      }
    }

    // 7. Deliver creature_message as overseer perception event to Cortex (so PERCEPT -> MODEL -> ACTION follow USER -> WORLD)
    let cortexResult = null;
    if (dirOut.creature_message && cortex) {
      const payload = {
        id: uttId,
        text: dirOut.creature_message,
        rawText: clean,
        intent: dirOut.intent,
        ts: uttRecord.ts,
      };
      if (typeof cortex.submitPreparedUtterance === 'function') {
        cortexResult = await cortex.submitPreparedUtterance(payload, overseerPos, { skipUserLog: true });
      } else if (typeof cortex.submitUtterance === 'function') {
        cortexResult = await cortex.submitUtterance(dirOut.creature_message, overseerPos);
      }
    }

    lastRecord = {
      utteranceId: uttId,
      transcript: clean,
      directorEnabled: true,
      source: routeSource,
      directorOutput: dirOut,
      spawnedIds,
      despawnedIds,
      cortexResult,
    };

    return {
      ok: true,
      utteranceId: uttId,
      directorEnabled: true,
      source: routeSource,
      directorOutput: dirOut,
      spawnedIds,
      despawnedIds,
      cortexResult,
    };
  }

  return {
    isEnabled: () => enabled,
    setEnabled: (flag) => {
      enabled = Boolean(flag);
      return enabled;
    },
    processUtterance,
    getLastUtterances: () => lastUtterances.slice(),
    getLastRecord: () => lastRecord,
    getCounters: () => ({
      totalProcessed,
      totalRemoteCalls,
      callsLastMinute: getRemoteCallsLastMinute(nowFn()),
      maxCallsPerMin,
      sessionCap,
      rejectedOutputs,
      offlineFallbacks,
      throttledFallbacks,
    }),
    reset: () => {
      lastUtterances = [];
      lastRecord = null;
    },
  };
}
