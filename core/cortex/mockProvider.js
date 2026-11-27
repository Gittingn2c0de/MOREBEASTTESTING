/**
 * Deterministic offline MockProvider for C1 Cortex.
 * Covers accept, refuse, negotiate, pose, ascend, jump, and rich idle curiosity diversity.
 * Zero network calls, zero Three.js, zero DOM imports.
 */

import { createRng } from '../noise.js';

const SAFE_MOCK_POSES = [
  // Expressive wide greeting / balance arc (arms + mild torso bow)
  {
    keyframes: [
      { t: 0.0, joints: { shoulder_elv_r: 0.2, elbow_flexion_r: 0.3, shoulder_elv_l: 0.2, elbow_flexion_l: 0.3, T12_L1_FE: 0.0 } },
      { t: 0.7, joints: { shoulder_elv_r: 1.85, elv_angle_r: 0.5, elbow_flexion_r: 0.45, shoulder_elv_l: 1.85, elv_angle_l: 0.5, elbow_flexion_l: 0.45, T12_L1_FE: 0.16, T1_head_neck_FE: -0.14 } },
      { t: 1.4, joints: { shoulder_elv_r: 2.35, elv_angle_r: 1.1, elbow_flexion_r: 0.25, shoulder_elv_l: 2.35, elv_angle_l: 1.1, elbow_flexion_l: 0.25, T12_L1_FE: 0.12, T1_head_neck_AR: 0.18 } },
      { t: 2.1, joints: { shoulder_elv_r: 0.3, elbow_flexion_r: 0.25, shoulder_elv_l: 0.3, elbow_flexion_l: 0.25, T12_L1_FE: 0.0, T1_head_neck_AR: 0.0 } },
    ],
  },
  // Tai-chi / explorer horizon scan pose
  {
    keyframes: [
      { t: 0.0, joints: { shoulder_elv_r: 0.15, shoulder_elv_l: 0.15, T12_L1_AR: 0.0 } },
      { t: 0.75, joints: { shoulder_elv_r: 1.55, elv_angle_r: 1.4, elbow_flexion_r: 0.5, shoulder_elv_l: 0.9, elv_angle_l: 0.2, T12_L1_AR: -0.22, T1_head_neck_AR: -0.2 } },
      { t: 1.55, joints: { shoulder_elv_r: 0.9, elv_angle_r: 0.2, shoulder_elv_l: 1.55, elv_angle_l: 1.4, elbow_flexion_l: 0.5, T12_L1_AR: 0.22, T1_head_neck_AR: 0.2 } },
      { t: 2.25, joints: { shoulder_elv_r: 0.2, shoulder_elv_l: 0.2, T12_L1_AR: 0.0, T1_head_neck_AR: 0.0 } },
    ],
  },
];

export function createMockProvider({ seed = '41827' } = {}) {
  const rng = createRng(`${seed}:c1_mock_cortex`);
  let callCounter = 0;

  async function requestDecision(report, meta = {}) {
    const startMs = Date.now();
    callCounter++;

    const pendingUtterance = meta.pendingUtterance || null;
    const text = (pendingUtterance?.text || '').toLowerCase();
    const landmarks = report.landmarks || [];
    const summit = report.terrain?.nearest_summit;
    const interestingLm = landmarks.find((l) => l.kind !== 'meadow' && l.distance_m > 3) || landmarks[0];

    let response;

    if (pendingUtterance && text) {
      // Check unsafe / impossible commands -> honest autonomous refusal
      if (
        /\b(sea|ocean|water|drown|swim|dive|cliff|jump off|die|harm)\b/i.test(text) &&
        !/\b(stop|avoid|away from)\b/i.test(text)
      ) {
        response = {
          thought: 'The overseer asks me to head into deep water or danger. My footing stays on safe ground.',
          mood: 'wary',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'refuse',
            reason: 'Water and sheer drops are unsafe for my body.',
          },
          plan: [],
          say: 'No — the water is unsafe.',
          memory: 'Refused to walk into the sea to stay safe.',
        };
      } else if (/\b(pose|dance|sculpt|move|express)\b/i.test(text)) {
        const chosenPose = SAFE_MOCK_POSES[callCounter % SAFE_MOCK_POSES.length];
        response = {
          thought: 'I can try a balanced upper-body motion sequence here.',
          mood: 'playful',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Trying a custom kinematic pose.',
          },
          plan: [{ skill: 'pose', args: chosenPose }],
          say: 'Watch this balance move!',
          memory: 'Tested a playful upper-body pose.',
        };
      } else if (/\b(jump|hop|leap)\b/i.test(text)) {
        response = {
          thought: 'Checking landing ground ahead before taking a crisp hop.',
          mood: 'excited',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Level ground looks clear for a hop.',
          },
          plan: [{ skill: 'jump', args: { dir_deg: report.self.heading_deg, distance_m: 0.9 } }],
          say: 'Hopping forward!',
          memory: 'Practiced a controlled jump.',
        };
      } else if (/\b(wave|hello|hi|greet)\b/i.test(text)) {
        response = {
          thought: 'A greeting from above! I will look up and wave.',
          mood: 'playful',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Happy to wave back.',
          },
          plan: [
            { skill: 'look_at', args: { target: 'overseer', seconds: 1.4 } },
            { skill: 'wave', args: { side: 'right' } },
          ],
          say: 'Hello there!',
          memory: 'Waved up toward the overseer.',
        };
      } else if (/\b(climb|ascend|summit|ridge|hill|peak)\b/i.test(text)) {
        const sId = summit?.id || 'summit-0';
        response = {
          thought: `Heading toward ${sId} using scramble footing on steep slopes.`,
          mood: 'excited',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: `Climbing toward ${sId}.`,
          },
          plan: [{ skill: 'ascend', args: { landmark: sId } }],
          say: `Climbing up to ${sId}!`,
          memory: `Set out to climb ${sId}.`,
        };
      } else if (/\b(watchpost|shelter|cabin|house|structure)\b/i.test(text)) {
        response = {
          thought: 'Walking over to inspect the wooden watchpost.',
          mood: 'curious',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Heading to the watchpost.',
          },
          plan: [
            { skill: 'walk_to', args: { landmark: 'structure-0', speed: 1.15 } },
            { skill: 'look_at', args: { target: 'structure-0', seconds: 2.0 } },
          ],
          say: 'Checking the watchpost.',
          memory: 'Visited the island watchpost.',
        };
      } else if (/\b(stone|standing stone|monolith|cairn|landmark)\b/i.test(text)) {
        response = {
          thought: 'Making my way to the standing stone to study it.',
          mood: 'curious',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Walking toward the standing stone.',
          },
          plan: [
            { skill: 'walk_to', args: { landmark: 'landmark-0', speed: 1.15 } },
            { skill: 'point_at', args: { target: 'landmark-0', side: 'right' } },
          ],
          say: 'Heading to the stone.',
          memory: 'Explored the standing stone.',
        };
      } else if (/\b(sit|rest)\b/i.test(text)) {
        response = {
          thought: 'A short sit on the grass sounds welcome.',
          mood: 'calm',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Sitting down to rest.',
          },
          plan: [{ skill: 'sit_on_ground', args: { seconds: 4 } }],
          say: 'Resting for a moment.',
          memory: null,
        };
      } else if (/\b(crouch|duck|low)\b/i.test(text)) {
        response = {
          thought: 'Dropping low to examine the ground up close.',
          mood: 'wary',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Crouching down carefully.',
          },
          plan: [{ skill: 'crouch', args: { seconds: 3 } }],
          say: null,
          memory: null,
        };
      } else if (/\b(stand)\b/i.test(text)) {
        response = {
          thought: 'Rising back onto steady feet.',
          mood: 'calm',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Standing upright.',
          },
          plan: [{ skill: 'stand', args: {} }],
          say: null,
          memory: null,
        };
      } else if (/\b(stretch)\b/i.test(text)) {
        response = {
          thought: 'Reaching high to loosen my shoulders and spine.',
          mood: 'calm',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Taking a good stretch.',
          },
          plan: [{ skill: 'stretch', args: {} }],
          say: 'That feels good.',
          memory: null,
        };
      } else if (/\b(point)\b/i.test(text)) {
        const targetId = interestingLm?.id || 'landmark-0';
        response = {
          thought: `Pointing toward ${targetId} across the terrain.`,
          mood: 'curious',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: `Pointing out ${targetId}.`,
          },
          plan: [{ skill: 'point_at', args: { target: targetId, side: 'right' } }],
          say: `Over toward ${targetId}.`,
          memory: null,
        };
      } else if (/\b(stop|halt|freeze|wait)\b/i.test(text)) {
        response = {
          thought: 'Pausing here and listening to the wind.',
          mood: 'calm',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Stopping to wait.',
          },
          plan: [
            { skill: 'stop', args: {} },
            { skill: 'wait', args: { seconds: 4 } },
          ],
          say: 'Waiting here.',
          memory: null,
        };
      } else {
        // Conversational / general curiosity: look toward overseer and explore something nearby
        const lmId = interestingLm?.id || 'structure-0';
        response = {
          thought: 'I heard you clearly; I will glance up and investigate nearby.',
          mood: 'curious',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'negotiate',
            reason: 'Acknowledge request while picking a safe nearby check.',
          },
          plan: [
            { skill: 'look_at', args: { target: 'overseer', seconds: 1.5 } },
            { skill: 'point_at', args: { target: lmId, side: 'left' } },
          ],
          say: `Shall we check ${lmId}?`,
          memory: `Spoke with overseer about ${lmId}.`,
        };
      }
    } else {
      // Spontaneous curiosity / heartbeat / post-skill diverse action schedule
      // Rotates intentionally across expressive, static, and locomotion skills so diversity stays high
      const posture = report.self.posture || 'standing';
      if (posture !== 'standing') {
        response = {
          thought: 'Time to stand up and stretch before exploring again.',
          mood: 'calm',
          utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'standing up' },
          plan: [{ skill: 'stand', args: {} }, { skill: 'stretch', args: {} }],
          say: null,
          memory: null,
        };
      } else {
        const slot = callCounter % 9;
        const nearWater = (report.terrain?.water_distance_m ?? 99) < 5.5;
        const lmTarget = interestingLm?.id || 'landmark-0';
        const turnBearing = Math.round(((report.self.heading_deg + 75 + Math.floor(rng() * 140)) % 360) - 180);

        if (nearWater && slot % 2 === 0) {
          response = {
            thought: 'The shoreline is right beside me; stepping carefully and looking back inland.',
            mood: 'wary',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'shoreline caution' },
            plan: [
              { skill: 'look_at', args: { bearing_deg: report.terrain.water_bearing_deg, seconds: 1.6 } },
              { skill: 'turn_to', args: { bearing_deg: wrapDegDeg(report.terrain.water_bearing_deg + 165) } },
              { skill: 'wander', args: { max_dist_m: 18, speed: 0.9 } },
            ],
            say: null,
            memory: 'Noticed the water edge and turned inland.',
          };
        } else if (slot === 1) {
          response = {
            thought: 'Scanning the horizon and waving into the breeze.',
            mood: 'playful',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'curious greeting' },
            plan: [
              { skill: 'look_at', args: { bearing_deg: turnBearing, seconds: 1.8 } },
              { skill: 'wave', args: { side: rng() > 0.5 ? 'right' : 'left' } },
            ],
            say: null,
            memory: null,
          };
        } else if (slot === 2) {
          const chosenPose = SAFE_MOCK_POSES[(callCounter >> 1) % SAFE_MOCK_POSES.length];
          response = {
            thought: 'Testing how smoothly my arms and spine flow together.',
            mood: 'playful',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'self-choreographed pose' },
            plan: [{ skill: 'pose', args: chosenPose }],
            say: null,
            memory: 'Tried a flowing arm balance sequence.',
          };
        } else if (slot === 3) {
          response = {
            thought: 'Feels like a crisp hop across clear ground.',
            mood: 'excited',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'playful hop' },
            plan: [
              { skill: 'jump', args: { dir_deg: report.self.heading_deg, distance_m: 0.85 } },
              { skill: 'wait', args: { seconds: 1.5 } },
            ],
            say: null,
            memory: null,
          };
        } else if (slot === 4) {
          response = {
            thought: `Pointing toward ${lmTarget} and studying the ridge beyond it.`,
            mood: 'curious',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'landmark notice' },
            plan: [
              { skill: 'point_at', args: { target: lmTarget, side: 'right' } },
              { skill: 'stretch', args: {} },
            ],
            say: null,
            memory: `Spotted ${lmTarget} across the island.`,
          };
        } else if (slot === 5) {
          response = {
            thought: 'Crouching low to inspect the turf and resting calmly for a breath.',
            mood: report.drives?.restedness < 0.5 ? 'bored' : 'wary',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'close inspection' },
            plan: [
              { skill: 'crouch', args: { seconds: 2.2 } },
              { skill: 'stand', args: {} },
            ],
            say: null,
            memory: null,
          };
        } else if (slot === 6) {
          const sId = summit?.id || 'summit-0';
          response = {
            thought: `Curious about the view from ${sId}; trekking uphill.`,
            mood: 'excited',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'summit curiosity' },
            plan: summit?.reachable
              ? [{ skill: 'ascend', args: { landmark: sId } }]
              : [{ skill: 'walk_to', args: { landmark: lmTarget, speed: 1.05 } }],
            say: null,
            memory: `Headed toward high ground (${sId}).`,
          };
        } else if (slot === 7) {
          response = {
            thought: 'Sitting on the ground for a moment to take in the island.',
            mood: 'calm',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'quiet rest' },
            plan: [
              { skill: 'sit_on_ground', args: { seconds: 3.0 } },
              { skill: 'stand', args: {} },
            ],
            say: null,
            memory: 'Sat quietly on the hillside.',
          };
        } else {
          response = {
            thought: 'Turning toward an unexplored patch and wandering gently.',
            mood: 'curious',
            utterance_response: { utterance_id: null, decision: 'not_addressed', reason: 'roaming curiosity' },
            plan: [
              { skill: 'turn_to', args: { bearing_deg: turnBearing } },
              { skill: 'wander', args: { max_dist_m: 22, speed: 0.95 } },
            ],
            say: null,
            memory: null,
          };
        }
      }
    }

    return {
      rawText: JSON.stringify(response),
      rawObject: response,
      usage: null,
      latencyMs: Math.max(1, Date.now() - startMs),
      provider: 'mock',
    };
  }

  return {
    name: 'mock',
    requestDecision,
  };
}

function wrapDegDeg(deg) {
  let d = deg % 360;
  if (d > 180) d -= 360;
  if (d <= -180) d += 360;
  return Math.round(d);
}
