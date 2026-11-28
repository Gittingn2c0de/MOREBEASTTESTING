/**
 * C1 Cortex Coordinator: manages triggers, rate limits (1 in-flight, <=6/min, session cap,
 * backoff), provider switching (mock vs gemini), instant fallback to wander on any error,
 * sub-400ms overseer acknowledgement, mood/curiosity cadence, and diversity metrics.
 * Pure JS engine module — zero Three.js or DOM imports.
 */

import {
  createSeededPersonality,
  createDriveState,
  updateDrives,
  buildPerceptionReport,
} from './perception.js';
import { validateCortexResponse } from './schema.js';
import { createMockProvider } from './mockProvider.js';
import { createGeminiProvider } from './geminiProvider.js';

export const DEFAULT_MAX_CALLS_PER_MIN = 6;
export const DEFAULT_SESSION_CAP = 120;
export const HEARTBEAT_MIN_S = 12.0;
export const HEARTBEAT_MAX_S = 25.0;

export function createCortex({
  seed = '41827',
  controller,
  executor,
  terrain,
  placement,
  physics = null,
  summits = [],
  providerMode = 'mock',
  providers = {},
  rateLimitPerMin = DEFAULT_MAX_CALLS_PER_MIN,
  sessionCap = DEFAULT_SESSION_CAP,
  heartbeatMinS = HEARTBEAT_MIN_S,
  heartbeatMaxS = HEARTBEAT_MAX_S,
  nowFn = () => Date.now(),
  onLog = null,
  getHandPerception = null,
} = {}) {
  const seededPersonality = createSeededPersonality(seed);
  const personality = {
    obedience: seededPersonality.obedience,
    curiosity: seededPersonality.curiosity,
    fearfulness: seededPersonality.fearfulness,
  };
  const drives = createDriveState();
  const mockProvider = providers.mock || createMockProvider({ seed });
  const geminiProvider = providers.gemini || createGeminiProvider();

  let activeProviderMode = providerMode === 'gemini' ? 'gemini' : 'mock';
  let recentEvents = [];
  let memoryNotes = [];
  let pendingUtterance = null;
  let utteranceSeq = 0;
  let eventSeq = 0;

  // Rate limit, backoff & session caps
  let inFlight = false;
  let callEpoch = 0;
  let callTimestamps = [];
  let totalCalls = 0;
  let acceptedCount = 0;
  let refusedCount = 0;
  let fallbackCount = 0;
  let consecutiveErrors = 0;
  let backoffUntilMs = 0;
  let callScheduledTrigger = null;

  // Timers in simulation seconds
  let idleElapsedSec = 0;
  let nextHeartbeatSec = heartbeatMinS;
  let sayState = { text: null, remainingSec: 0 };
  let attentionCueTimer = 0;

  // Prompt inspector snapshot & diversity stats
  let lastInspector = {
    provider: activeProviderMode,
    latencyMs: 0,
    usage: null,
    lastRequest: null,
    lastResponse: null,
    warnings: [],
    error: null,
  };
  const skillUsageCounts = {};
  const moodUsageCounts = { calm: 1 };
  let moodChanges = 0;
  let lastRecordedMood = 'calm';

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

  function pushEvent(type, summary, extra = {}) {
    eventSeq++;
    const ev = {
      id: `ev-${eventSeq}`,
      ts: new Date(nowFn()).toISOString(),
      type,
      summary,
      ...extra,
    };
    recentEvents.push(ev);
    if (recentEvents.length > 10) {
      recentEvents = recentEvents.slice(recentEvents.length - 10);
    }
    return ev;
  }

  function setMood(nextMood) {
    const valid = nextMood || 'calm';
    controller.setMood(valid);
    moodUsageCounts[valid] = (moodUsageCounts[valid] || 0) + 1;
    if (valid !== lastRecordedMood) {
      moodChanges++;
      lastRecordedMood = valid;
    }
  }

  function recordSkillStartStat(skillName) {
    skillUsageCounts[skillName] = (skillUsageCounts[skillName] || 0) + 1;
  }

  // Subscribe to executor skill events for clean log entries and diversity metrics
  // (Handled via wrapper or direct calls when executor emits)
  function handleExecutorEvent(ev) {
    if (!ev) return;
    if (ev.type === 'skill_start') {
      recordSkillStartStat(ev.skill);
      const clampMsg = ev.clamped?.length ? ` [clamped: ${ev.clamped.join(', ')}]` : '';
      logEntry('ACTION', `Start ${ev.skill}${ev.label ? ` -> ${ev.label}` : ''}${clampMsg}`, ev);
    } else if (ev.type === 'skill_end') {
      const m = Object.entries(ev.measured || {})
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      logEntry(
        'ACTION',
        `Finished ${ev.skill} (${ev.status}${ev.reason ? `: ${ev.reason}` : ''})${m ? ` — ${m}` : ''}`,
        ev
      );
      pushEvent(
        ev.status === 'done' ? 'skill_done' : 'skill_interrupted',
        `${ev.skill} ${ev.status}${ev.reason ? ` (${ev.reason})` : ''}`
      );
      if (ev.status === 'interrupted' && ev.reason === 'blocked') {
        requestTrigger('blocked');
      } else if (executor.isIdle() && executor.getQueueLength() === 0) {
        idleElapsedSec = 0;
        nextHeartbeatSec = computeNextHeartbeat();
      }
    } else if (ev.type === 'skill_failed') {
      logEntry('RULE', `Skill precondition rejected ${ev.skill}: ${ev.reason}`, ev);
      pushEvent('skill_failed', `${ev.skill} failed precondition: ${ev.reason}`);
    }
  }

  function computeNextHeartbeat() {
    const curiosityBoost = drives.curiosity > 0.7 ? 0.82 : 1.0;
    const span = Math.max(0.5, heartbeatMaxS - heartbeatMinS);
    const pseudo = ((totalCalls * 37 + eventSeq * 13) % 100) / 100;
    return (heartbeatMinS + pseudo * span) * curiosityBoost;
  }

  function getCallsInLastMinute(nowMs) {
    const cutoff = nowMs - 60000;
    callTimestamps = callTimestamps.filter((t) => t > cutoff);
    return callTimestamps.length;
  }

  function triggerFallback(reasonText) {
    fallbackCount++;
    logEntry('RULE', `cortex unavailable, roaming (${reasonText})`);
    pushEvent('cortex_fallback', reasonText);
    const res = executor.startSkill('wander', { speed: 0.92, max_dist_m: 24 });
    if (res.ok) {
      recordSkillStartStat('wander');
    } else {
      // Even if wander couldn't sample far, stand calmly and wait briefly (never freeze)
      executor.startSkill('wait', { seconds: 2.5 });
      recordSkillStartStat('wait');
    }
  }

  async function invokeCortexNow(triggerName = 'heartbeat', overseerPos = null) {
    const nowMs = nowFn();
    if (inFlight) {
      callScheduledTrigger = triggerName;
      return { skipped: true, reason: 'in_flight' };
    }
    if (totalCalls >= sessionCap) {
      logEntry('RULE', `Session cap (${sessionCap}) reached; continuing autonomously.`);
      triggerFallback('session_cap');
      return { skipped: true, reason: 'session_cap' };
    }
    if (nowMs < backoffUntilMs) {
      logEntry('RULE', 'Cortex backoff active; roaming.');
      triggerFallback('backoff');
      return { skipped: true, reason: 'backoff' };
    }
    if (getCallsInLastMinute(nowMs) >= rateLimitPerMin) {
      logEntry('RULE', `Rate limit (${rateLimitPerMin}/min) reached; roaming.`);
      triggerFallback('rate_limit');
      return { skipped: true, reason: 'rate_limit' };
    }

    inFlight = true;
    const myEpoch = callEpoch;
    totalCalls++;
    callTimestamps.push(nowMs);

    const activeUtterance = pendingUtterance;
    pendingUtterance = null;

    const rawReport = buildPerceptionReport({
      controller,
      executor,
      terrain,
      placement,
      physics,
      summits,
      recentEvents,
      drives,
      personality,
      memory: memoryNotes,
      overseerHands: typeof getHandPerception === 'function' ? getHandPerception() : null,
    });
    const { _meta, ...cleanReport } = rawReport;

    logEntry(
      'PERCEPT',
      `trigger=${triggerName}, elev=${cleanReport.terrain.elevation_m}m, slope=${cleanReport.terrain.slope_ahead_deg}deg, water=${cleanReport.terrain.water_distance_m}m`,
      cleanReport
    );

    const provider = activeProviderMode === 'gemini' ? geminiProvider : mockProvider;
    lastInspector = {
      ...lastInspector,
      provider: provider.name,
      lastRequest: { trigger: triggerName, pendingUtterance: activeUtterance, report: cleanReport },
      error: null,
    };

    try {
      const result = await provider.requestDecision(cleanReport, {
        trigger: triggerName,
        pendingUtterance: activeUtterance,
      });

      if (myEpoch !== callEpoch) {
        return { skipped: true, reason: 'superseded' };
      }

      const validation = validateCortexResponse(result.rawObject ?? result.rawText, {
        executor,
        overseerPos,
        lastUtteranceId: activeUtterance?.id ?? null,
      });

      lastInspector = {
        provider: provider.name,
        latencyMs: result.latencyMs || 0,
        usage: result.usage || null,
        lastRequest: { trigger: triggerName, pendingUtterance: activeUtterance, report: cleanReport },
        lastResponse: validation.parsed ?? result.rawText,
        warnings: validation.warnings,
        error: validation.ok ? null : validation.fatalReason,
      };

      if (!validation.ok) {
        consecutiveErrors++;
        backoffUntilMs = nowFn() + Math.min(30000, 1500 * Math.pow(2, consecutiveErrors - 1));
        triggerFallback(validation.fatalReason || 'invalid_json');
        return { ok: false, fallback: true, reason: validation.fatalReason };
      }

      consecutiveErrors = 0;
      backoffUntilMs = 0;
      const dec = validation.parsed;

      // Apply mood
      setMood(dec.mood);

      // Update creature memory notes (max 6)
      if (dec.memory) {
        memoryNotes.push(dec.memory);
        if (memoryNotes.length > 6) {
          memoryNotes = memoryNotes.slice(memoryNotes.length - 6);
        }
      }

      // Report validation rejections / warnings into recentEvents & RULE log
      for (const w of validation.warnings) {
        logEntry('RULE', `Validation: ${w}`);
      }
      for (const rej of validation.rejectedActions) {
        pushEvent('plan_rejected', `${rej.skill} rejected: ${rej.reason}`);
      }

      // Utterance decision tracking & log
      const uResp = dec.utterance_response;
      if (uResp.decision === 'refuse') {
        refusedCount++;
      } else if (uResp.decision === 'accept' || uResp.decision === 'negotiate') {
        acceptedCount++;
      }

      const decisionTag =
        uResp.decision !== 'not_addressed' ? ` [${uResp.decision}: ${uResp.reason}]` : '';
      logEntry('MODEL', `${dec.thought}${decisionTag}`, {
        mood: dec.mood,
        decision: uResp,
        plan: dec.plan,
        say: dec.say,
      });

      if (dec.say) {
        sayState = { text: dec.say, remainingSec: 4.5 };
      }

      // Execute plan only if not a refusal with empty plan
      if (dec.plan.length > 0) {
        const queuedRes = executor.setPlan(dec.plan, {
          overseerPos,
          interrupt: true,
          interruptReason: activeUtterance ? 'overseer' : 'plan',
        });
        for (const r of queuedRes.rejected || []) {
          pushEvent('skill_precondition_failed', `${r.skill}: ${r.reason}`);
        }
      } else if (uResp.decision === 'refuse') {
        // Ensure any queued walk toward sea stops cleanly; no unsafe skill runs
        executor.interruptActive('overseer');
        controller.setCommand({ speed: 0, turnRate: 0, stop: true });
      }

      return { ok: true, decision: dec, validation };
    } catch (err) {
      if (myEpoch !== callEpoch) {
        return { skipped: true, reason: 'superseded' };
      }
      consecutiveErrors++;
      const errMsg = err?.message || 'provider_error';
      const isBackoffErr = err?.status === 429 || err?.isTimeout;
      backoffUntilMs = isBackoffErr
        ? nowFn() + Math.min(30000, 2000 * Math.pow(2, consecutiveErrors - 1))
        : nowFn() + 1500;

      lastInspector = {
        ...lastInspector,
        provider: provider.name,
        latencyMs: err?.latencyMs || 0,
        error: errMsg,
      };
      triggerFallback(errMsg);
      return { ok: false, fallback: true, reason: errMsg };
    } finally {
      if (myEpoch === callEpoch) {
        inFlight = false;
        idleElapsedSec = 0;
        nextHeartbeatSec = computeNextHeartbeat();
        if (callScheduledTrigger && callScheduledTrigger !== triggerName) {
          const nextTrig = callScheduledTrigger;
          callScheduledTrigger = null;
          if (nextTrig === 'overseer_utterance' && pendingUtterance) {
            void invokeCortexNow(nextTrig, overseerPos);
          }
        } else {
          callScheduledTrigger = null;
        }
      }
    }
  }

  function requestTrigger(triggerName, overseerPos = null) {
    return invokeCortexNow(triggerName, overseerPos);
  }

  /**
   * Overseer text/voice input (direct or pre-routed by Director):
   * 1. Optionally logs USER entry and always adds overseer event with utterance_id
   * 2. Triggers sub-400ms instant attention cue (head turn + brief pause)
   * 3. Dispatches cortex call immediately -> PERCEPT -> MODEL -> ACTION
   */
  function submitPreparedUtterance(prepared, overseerPos = null, { skipUserLog = false } = {}) {
    const clean = String(prepared?.text || '').trim();
    if (!clean) return null;
    let id = prepared?.id;
    if (!id) {
      utteranceSeq++;
      id = `utt-${utteranceSeq}`;
    }
    const utt = {
      id,
      text: clean.slice(0, 280),
      rawText: prepared?.rawText ? String(prepared.rawText).slice(0, 280) : clean.slice(0, 280),
      intent: prepared?.intent || 'overseer',
      ts: prepared?.ts || new Date(nowFn()).toISOString(),
    };
    pendingUtterance = utt;
    if (!skipUserLog) {
      logEntry('USER', clean, utt);
    }
    pushEvent('overseer', `Overseer: "${utt.text}"`, {
      utterance_id: utt.id,
      intent: utt.intent,
    });

    // Instant <400ms felt-aliveness acknowledgement (synchronous within current frame)
    if (overseerPos) {
      executor.triggerAttentionCue(overseerPos, 0.85);
    } else {
      executor.triggerAttentionCue((controller.getTelemetry().heading * 180) / Math.PI, 0.75);
    }
    attentionCueTimer = 0.85;
    logEntry('RULE', 'Instant attention cue: head turn + brief pause (<400ms)');

    return invokeCortexNow('overseer_utterance', overseerPos);
  }

  function submitUtterance(text, overseerPos = null) {
    const clean = String(text || '').trim();
    if (!clean) return null;
    utteranceSeq++;
    return submitPreparedUtterance(
      { id: `utt-${utteranceSeq}`, text: clean, ts: new Date(nowFn()).toISOString() },
      overseerPos,
      { skipUserLog: false }
    );
  }

  function step(dt, overseerPos = null, { allowHeartbeat = true } = {}) {
    if (!Number.isFinite(dt) || dt <= 0) return;

    const state = controller.getTelemetry();
    const shoreDistEstimate = _quickWaterEstimate(terrain, state.position);
    updateDrives(drives, dt, state, executor, { waterDist: shoreDistEstimate });

    if (sayState.remainingSec > 0) {
      sayState.remainingSec = Math.max(0, sayState.remainingSec - dt);
      if (sayState.remainingSec === 0) sayState.text = null;
    }

    if (attentionCueTimer > 0) {
      attentionCueTimer = Math.max(0, attentionCueTimer - dt);
    }

    if (allowHeartbeat && executor.isIdle() && executor.getQueueLength() === 0 && !inFlight) {
      idleElapsedSec += dt;
      if (idleElapsedSec >= nextHeartbeatSec) {
        idleElapsedSec = 0;
        nextHeartbeatSec = computeNextHeartbeat();
        void invokeCortexNow('heartbeat', overseerPos);
      }
    } else if (!executor.isIdle() || !allowHeartbeat) {
      idleElapsedSec = 0;
    }
  }

  function getDiversityReport() {
    const totalSkills = Object.values(skillUsageCounts).reduce((a, b) => a + b, 0);
    const walkOrWander = (skillUsageCounts.walk_to || 0) + (skillUsageCounts.wander || 0);
    const walkWanderShare = totalSkills > 0 ? walkOrWander / totalSkills : 0;
    const distinctSkills = Object.keys(skillUsageCounts).length;
    return {
      totalSkillRuns: totalSkills,
      distinctSkills,
      skillCounts: { ...skillUsageCounts },
      walkWanderShare: Number(walkWanderShare.toFixed(3)),
      moodCounts: { ...moodUsageCounts },
      moodChanges,
    };
  }

  function reset() {
    callEpoch++;
    recentEvents = [];
    memoryNotes = [];
    pendingUtterance = null;
    inFlight = false;
    backoffUntilMs = 0;
    consecutiveErrors = 0;
    idleElapsedSec = 0;
    sayState = { text: null, remainingSec: 0 };
    attentionCueTimer = 0;
    setMood('calm');
  }

  return {
    getProviderMode: () => activeProviderMode,
    setProviderMode: (mode) => {
      callEpoch++;
      activeProviderMode = mode === 'gemini' ? 'gemini' : 'mock';
      inFlight = false;
      callScheduledTrigger = null;
      backoffUntilMs = 0;
      consecutiveErrors = 0;
      lastInspector.provider = activeProviderMode;
    },
    handleExecutorEvent,
    submitUtterance,
    submitPreparedUtterance,
    requestTrigger,
    pushExternalEvent: (type, summary, extra = {}, logPercept = true) => {
      const ev = pushEvent(type, summary, extra);
      if (logPercept) {
        logEntry('PERCEPT', `${type}: ${summary}`, extra);
      }
      return ev;
    },
    step,
    reset,
    getSayText: () => sayState.text,
    isAttentionCueVisible: () => attentionCueTimer > 0 || executor.isAttentionActive(),
    getDrives: () => ({ ...drives }),
    getPersonality: () => ({ ...personality }),
    setPersonality: (partial = {}) => {
      if (Number.isFinite(Number(partial.obedience))) {
        personality.obedience = Number(Math.max(0, Math.min(1, Number(partial.obedience))).toFixed(2));
      }
      if (Number.isFinite(Number(partial.curiosity))) {
        personality.curiosity = Number(Math.max(0, Math.min(1, Number(partial.curiosity))).toFixed(2));
      }
      if (Number.isFinite(Number(partial.fearfulness))) {
        personality.fearfulness = Number(Math.max(0, Math.min(1, Number(partial.fearfulness))).toFixed(2));
      }
      return { ...personality };
    },
    resetPersonality: () => {
      personality.obedience = seededPersonality.obedience;
      personality.curiosity = seededPersonality.curiosity;
      personality.fearfulness = seededPersonality.fearfulness;
      return { ...personality };
    },
    getCounters: () => ({
      totalCalls,
      acceptedCount,
      refusedCount,
      fallbackCount,
      sessionCap,
      rateLimitPerMin,
      callsLastMinute: getCallsInLastMinute(nowFn()),
      inFlight,
    }),
    getInspectorState: () => ({
      ...lastInspector,
      counters: {
        totalCalls,
        acceptedCount,
        refusedCount,
        fallbackCount,
        sessionCap,
      },
    }),
    getDiversityReport,
  };
}

function _quickWaterEstimate(terrain, pos) {
  const wl = terrain.waterLevel ?? 0;
  let minD = 30;
  for (let i = 0; i < 8; i++) {
    const a = (i / 8) * Math.PI * 2;
    for (const r of [3, 6, 12]) {
      const h = terrain.sampleHeight(pos.x + Math.cos(a) * r, pos.z + Math.sin(a) * r);
      if (h < wl + 0.5) {
        if (r < minD) minD = r;
        break;
      }
    }
  }
  return minD;
}
