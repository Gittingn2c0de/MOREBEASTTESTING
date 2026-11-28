/**
 * Strict schema validation & action precondition gate for Cortex responses.
 * Drops unknown skills, clamps args, rejects unreachable targets with reasons,
 * and never throws on malformed model output. Pure JS module.
 */

import { SKILL_CATALOG, sanitizeSkillArgs } from '../body/skills/skills.js';

export const ALLOWED_MOODS = Object.freeze([
  'calm',
  'curious',
  'wary',
  'excited',
  'bored',
  'annoyed',
  'afraid',
  'playful',
]);

export const ALLOWED_DECISIONS = Object.freeze([
  'accept',
  'refuse',
  'negotiate',
  'defer',
  'not_addressed',
]);

function clipText(val, maxLen, fallback = '') {
  if (typeof val !== 'string') return fallback;
  const trimmed = val.trim().replace(/\s+/g, ' ');
  if (!trimmed) return fallback;
  return trimmed.length > maxLen ? trimmed.slice(0, maxLen) : trimmed;
}

/**
 * Parse and validate a cortex response JSON object/string, optionally validating
 * every planned skill against live world preconditions (`executor.prepareSkill`).
 */
export function validateCortexResponse(rawInput, { executor = null, overseerPos = null, lastUtteranceId = null } = {}) {
  const warnings = [];
  const rejectedActions = [];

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
      return {
        ok: false,
        fatalReason: 'invalid_json',
        parsed: null,
        warnings: ['Response could not be parsed as JSON'],
        rejectedActions,
      };
    }
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      ok: false,
      fatalReason: 'not_an_object',
      parsed: null,
      warnings: ['Response JSON must be an object'],
      rejectedActions,
    };
  }

  const thought = clipText(raw.thought, 200, '');
  if (!thought) {
    warnings.push('missing_or_empty_thought');
  }

  let mood = typeof raw.mood === 'string' ? raw.mood.trim().toLowerCase() : 'calm';
  if (!ALLOWED_MOODS.includes(mood)) {
    warnings.push(`invalid_mood:${mood}`);
    mood = 'calm';
  }

  const rawResp = raw.utterance_response && typeof raw.utterance_response === 'object'
    ? raw.utterance_response
    : {};
  let decision = typeof rawResp.decision === 'string'
    ? rawResp.decision.trim().toLowerCase()
    : (lastUtteranceId ? 'accept' : 'not_addressed');
  if (!ALLOWED_DECISIONS.includes(decision)) {
    warnings.push(`invalid_decision:${decision}`);
    decision = lastUtteranceId ? 'accept' : 'not_addressed';
  }

  const utterance_response = {
    utterance_id:
      typeof rawResp.utterance_id === 'string' && rawResp.utterance_id.trim()
        ? rawResp.utterance_id.trim().slice(0, 64)
        : (lastUtteranceId ?? null),
    decision,
    reason: clipText(rawResp.reason, 140, decision === 'not_addressed' ? 'no pending utterance' : 'considered'),
  };

  const say = typeof raw.say === 'string' && raw.say.trim() ? clipText(raw.say, 80, null) : null;
  const memory =
    typeof raw.memory === 'string' && raw.memory.trim() ? clipText(raw.memory, 200, null) : null;

  const rawPlan = Array.isArray(raw.plan) ? raw.plan : [];
  if (rawPlan.length > 4) {
    warnings.push(`plan_truncated:${rawPlan.length}->4`);
  }

  const validatedPlan = [];
  let projectedCarrying = null;
  for (const item of rawPlan.slice(0, 4)) {
    if (!item || typeof item !== 'object') {
      warnings.push('dropped_malformed_plan_item');
      continue;
    }
    const skillName = typeof item.skill === 'string' ? item.skill.trim() : '';
    if (!SKILL_CATALOG[skillName]) {
      warnings.push(`dropped_unknown_skill:${skillName || 'empty'}`);
      rejectedActions.push({
        skill: skillName || 'unknown',
        reason: `unknown_skill:${skillName || 'empty'}`,
      });
      continue;
    }

    const { args, clamped } = sanitizeSkillArgs(skillName, item.args || {});
    if (clamped.length > 0) {
      warnings.push(`clamped_${skillName}:${clamped.join(',')}`);
    }

    if (executor && typeof executor.prepareSkill === 'function') {
      const prep = executor.prepareSkill(skillName, args, {
        overseerPos,
        projectedCarrying,
      });
      if (!prep.ok) {
        warnings.push(`rejected_${skillName}:${prep.reason}`);
        rejectedActions.push({
          skill: skillName,
          args,
          reason: prep.reason,
          detail: prep.detail || null,
        });
        continue;
      }
      if (skillName === 'pickup') {
        projectedCarrying = {
          id: prep.data?.objectId || args.object || 'picked_object',
          name: prep.data?.name || args.object || 'object',
          affordances: prep.data?.affordances || ['graspable', 'tool_dig'],
        };
      } else if (skillName === 'drop' || skillName === 'place') {
        projectedCarrying = null;
      }
      validatedPlan.push({
        skill: skillName,
        args: prep.args,
        clamped: prep.clamped,
      });
    } else {
      validatedPlan.push({ skill: skillName, args, clamped });
    }
  }

  // Ensure a valid thought string exists if everything else parsed properly
  const finalThought = thought || (validatedPlan[0] ? `Decided to ${validatedPlan[0].skill}.` : 'Taking in the island.');

  return {
    ok: true,
    fatalReason: null,
    parsed: {
      thought: finalThought,
      mood,
      utterance_response,
      plan: validatedPlan,
      say,
      memory,
    },
    warnings,
    rejectedActions,
  };
}
