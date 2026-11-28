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
      const pers = report.personality || { obedience: 0.65, curiosity: 0.7, fearfulness: 0.35 };
      const restedness = report.drives?.restedness ?? 0.85;

      // 1. Unsafe / impossible commands -> honest autonomous refusal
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
      } else if (/\b(boulder|falling|falls above|drops from the sky|piano drops)\b/i.test(text)) {
        // React to a falling object / hazard nearby
        const dodgeBearing = wrapDegDeg(report.self.heading_deg + 135);
        response = {
          thought: 'Something heavy is dropping out of the sky nearby! Stepping clear and watching carefully.',
          mood: pers.fearfulness > 0.55 ? 'afraid' : 'wary',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Stepping aside and tracking the falling object.',
          },
          plan: [
            { skill: 'turn_to', args: { bearing_deg: dodgeBearing } },
            { skill: 'jump', args: { dir_deg: dodgeBearing, distance_m: 0.9 } },
          ],
          say: 'Whoa — dodging that drop!',
          memory: 'Evaded a falling object dropped by the overseer.',
        };
      } else if (/\b(here is a shovel|placed a shovel|wooden crate appeared|brought .* nearby)\b/i.test(text)) {
        response = {
          thought: 'A new object just materialized nearby. Turning to look closely at what appeared.',
          mood: pers.curiosity >= 0.45 ? 'curious' : 'wary',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: 'Observing the newly materialized object.',
          },
          plan: [
            { skill: 'look_at', args: { target: 'overseer', seconds: 1.4 } },
            { skill: 'stretch', args: {} },
          ],
          say: 'I see it there!',
          memory: 'Observed a newly spawned object from the overseer.',
        };
      } else if (/\b(are you tired|tired\??|how are you)\b/i.test(text)) {
        if (restedness < 0.48) {
          response = {
            thought: `My restedness is ${restedness.toFixed(2)}, so taking a short sit sounds right.`,
            mood: 'calm',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: 'Feeling tired; answering honestly and resting.',
            },
            plan: [{ skill: 'sit_on_ground', args: { seconds: 3.5 } }],
            say: 'A little tired — resting a bit.',
            memory: 'Told the overseer I felt tired.',
          };
        } else {
          response = {
            thought: `My restedness is ${restedness.toFixed(2)}; I feel alert and steady.`,
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: 'Answering energy check honestly.',
            },
            plan: [
              { skill: 'look_at', args: { target: 'overseer', seconds: 1.4 } },
              { skill: 'stretch', args: {} },
            ],
            say: 'Not tired — feeling steady!',
            memory: 'Reported feeling energetic to the overseer.',
          };
        }
      } else if (/\b(dig|excavate|hole|shovel)\b/i.test(text) && !/\b(drop|put down|release)\b/i.test(text)) {
        const nearbyObjs = report.nearby_objects || [];
        const carrying = report.self?.carrying || null;
        const alreadyCarryingDig = carrying && Array.isArray(carrying.affordances) && carrying.affordances.includes('tool_dig');
        const digTool = nearbyObjs.find(
          (o) => Array.isArray(o.affordances) && o.affordances.includes('tool_dig')
        );
        if (alreadyCarryingDig) {
          response = {
            thought: `Using my carried ${carrying.name} to dig into the ground.`,
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Digging with ${carrying.name}.`,
            },
            plan: [{ skill: 'use_tool', args: { tool: 'dig' } }],
            say: 'Digging a hole here!',
            memory: 'Dug into the soil with the shovel.',
          };
        } else if (digTool) {
          response = {
            thought: `Picking up ${digTool.name} and digging a hole right ahead.`,
            mood: 'excited',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Picking up ${digTool.name} and digging.`,
            },
            plan: [
              { skill: 'pickup', args: { object: digTool.id } },
              { skill: 'use_tool', args: { tool: 'dig' } },
            ],
            say: 'Grabbing the shovel to dig!',
            memory: 'Picked up a shovel and dug a hole.',
          };
        } else {
          response = {
            thought: 'I need a shovel or digging tool nearby before I can dig into the ground.',
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'No shovel nearby to dig with; inspecting the soil instead.',
            },
            plan: [{ skill: 'crouch', args: { seconds: 2.0 } }],
            say: 'No shovel nearby — give me one first?',
            memory: 'Looked for a shovel to dig with.',
          };
        }
      } else if (/\b(pick up|grab|take|carry)\b/i.test(text)) {
        const nearbyObjs = report.nearby_objects || [];
        const match = nearbyObjs.find((o) => {
          const nm = String(o.name || '').toLowerCase();
          const arch = String(o.archetype || '').toLowerCase();
          return (nm && text.includes(nm)) || (arch && text.includes(arch));
        }) || nearbyObjs.find((o) => Array.isArray(o.affordances) && o.affordances.includes('graspable')) || nearbyObjs[0];
        if (match) {
          response = {
            thought: `Reaching over to pick up ${match.name}.`,
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Picking up ${match.name}.`,
            },
            plan: [{ skill: 'pickup', args: { object: match.id } }],
            say: `Picking up ${match.name}!`,
            memory: `Picked up ${match.name}.`,
          };
        } else {
          response = {
            thought: 'I do not see an object nearby to pick up.',
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'No nearby object to pick up.',
            },
            plan: [{ skill: 'look_at', args: { target: 'overseer', seconds: 1.4 } }],
            say: 'Nothing nearby to pick up.',
            memory: null,
          };
        }
      } else if (/\b(drop|put down|release|set down|place)\b/i.test(text)) {
        const carrying = report.self?.carrying || null;
        if (carrying) {
          const isPlace = /\b(place|set|put)\b/i.test(text);
          response = {
            thought: isPlace ? `Setting ${carrying.name} down carefully.` : `Dropping ${carrying.name}.`,
            mood: 'calm',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: isPlace ? 'Placing carried item down.' : 'Dropping carried item.',
            },
            plan: [{ skill: isPlace ? 'place' : 'drop', args: {} }],
            say: `Setting ${carrying.name} down.`,
            memory: null,
          };
        } else {
          response = {
            thought: 'My hands are empty right now.',
            mood: 'calm',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'Not carrying any object.',
            },
            plan: [{ skill: 'look_at', args: { target: 'overseer', seconds: 1.2 } }],
            say: 'Not carrying anything.',
            memory: null,
          };
        }
      } else if (/\b(sit on|bench|chair|log)\b/i.test(text) && !/\b(ground|grass)\b/i.test(text)) {
        const nearbyObjs = report.nearby_objects || [];
        const seatObj = nearbyObjs.find((o) => {
          const nm = String(o.name || '').toLowerCase();
          const arch = String(o.archetype || '').toLowerCase();
          return (nm && text.includes(nm)) || (arch && text.includes(arch));
        }) || nearbyObjs.find((o) => Array.isArray(o.affordances) && o.affordances.includes('sittable'));
        if (seatObj) {
          response = {
            thought: `Heading over to sit on ${seatObj.name}.`,
            mood: 'calm',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Sitting on ${seatObj.name}.`,
            },
            plan: [{ skill: 'sit_on', args: { object: seatObj.id, seconds: 5 } }],
            say: `Sitting on ${seatObj.name}.`,
            memory: `Sat on ${seatObj.name}.`,
          };
        } else {
          response = {
            thought: 'I do not see a bench or seat nearby; I can sit on the ground instead.',
            mood: 'calm',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'No seat object nearby.',
            },
            plan: [{ skill: 'sit_on_ground', args: { seconds: 3.5 } }],
            say: 'No bench nearby — sitting on the ground.',
            memory: null,
          };
        }
      } else if (/\b(push|shove)\b/i.test(text)) {
        const nearbyObjs = report.nearby_objects || [];
        const pushObj = nearbyObjs.find((o) => {
          const nm = String(o.name || '').toLowerCase();
          const arch = String(o.archetype || '').toLowerCase();
          return (nm && text.includes(nm)) || (arch && text.includes(arch));
        }) || nearbyObjs.find((o) => Array.isArray(o.affordances) && o.affordances.includes('pushable')) || nearbyObjs[0];
        if (pushObj) {
          response = {
            thought: `Walking up to push ${pushObj.name}.`,
            mood: 'excited',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Pushing ${pushObj.name}.`,
            },
            plan: [{ skill: 'push', args: { object: pushObj.id } }],
            say: `Pushing ${pushObj.name}!`,
            memory: `Pushed ${pushObj.name}.`,
          };
        } else {
          response = {
            thought: 'No object nearby to push.',
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'No movable object nearby.',
            },
            plan: [{ skill: 'look_at', args: { target: 'overseer', seconds: 1.2 } }],
            say: 'Nothing here to push.',
            memory: null,
          };
        }
      } else if (/\b(climb onto|step onto|get onto|mantle)\b/i.test(text)) {
        const nearbyObjs = report.nearby_objects || [];
        const climbObj = nearbyObjs.find((o) => {
          const nm = String(o.name || '').toLowerCase();
          const arch = String(o.archetype || '').toLowerCase();
          return (nm && text.includes(nm)) || (arch && text.includes(arch));
        }) || nearbyObjs.find((o) => Array.isArray(o.affordances) && o.affordances.includes('climbable'));
        if (climbObj) {
          response = {
            thought: `Climbing onto ${climbObj.name}.`,
            mood: 'excited',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'accept',
              reason: `Climbing onto ${climbObj.name}.`,
            },
            plan: [{ skill: 'climb_onto', args: { object: climbObj.id } }],
            say: `Climbing onto ${climbObj.name}!`,
            memory: `Climbed onto ${climbObj.name}.`,
          };
        } else {
          response = {
            thought: 'Nothing climbable right nearby.',
            mood: 'curious',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'No climbable object nearby.',
            },
            plan: [{ skill: 'look_at', args: { target: 'overseer', seconds: 1.2 } }],
            say: 'Nothing climbable nearby.',
            memory: null,
          };
        }
      } else if (/\b(inspect|examine|what is)\b/i.test(text) && (report.nearby_objects || []).length > 0) {
        const nearbyObjs = report.nearby_objects || [];
        const targetObj = nearbyObjs.find((o) => {
          const nm = String(o.name || '').toLowerCase();
          const arch = String(o.archetype || '').toLowerCase();
          return (nm && text.includes(nm)) || (arch && text.includes(arch));
        }) || nearbyObjs[0];
        response = {
          thought: `Stepping closer to inspect ${targetObj.name}.`,
          mood: 'curious',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'accept',
            reason: `Inspecting ${targetObj.name}.`,
          },
          plan: [{ skill: 'inspect', args: { object: targetObj.id } }],
          say: `Checking out ${targetObj.name}.`,
          memory: `Inspected ${targetObj.name}.`,
        };
      } else if (pers.obedience < 0.30 && (callCounter % 3 !== 0)) {
        // Low obedience personality authentically defers or refuses safe directives most of the time
        response = {
          thought: `With low obedience (${pers.obedience}), I prefer following my own curiosity right now.`,
          mood: 'bored',
          utterance_response: {
            utterance_id: pendingUtterance.id,
            decision: 'defer',
            reason: 'Preferring autonomous exploration over obeying right now.',
          },
          plan: [{ skill: 'look_at', args: { target: 'overseer', seconds: 1.2 } }],
          say: 'Maybe later — exploring my own way.',
          memory: 'Deferred an overseer request.',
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
        if (pers.fearfulness > 0.78 && (report.terrain?.slope_ahead_deg ?? 0) > 15) {
          response = {
            thought: 'The ground feels a bit sloped and I am feeling cautious about jumping.',
            mood: 'wary',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'refuse',
              reason: 'Too fearful to jump on this slope.',
            },
            plan: [],
            say: 'Rather not jump here.',
            memory: 'Declined to jump due to caution.',
          };
        } else {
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
        }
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
        if (pers.fearfulness > 0.80) {
          response = {
            thought: 'That summit climb looks steep when I am feeling extra cautious.',
            mood: 'wary',
            utterance_response: {
              utterance_id: pendingUtterance.id,
              decision: 'negotiate',
              reason: 'High fearfulness makes steep summit climbs intimidating.',
            },
            plan: [{ skill: 'look_at', args: { bearing_deg: summit?.bearing_deg ?? 0, seconds: 1.8 } }],
            say: 'The ridge looks steep — maybe partway.',
            memory: 'Hesitated before climbing the high ridge.',
          };
        } else {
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
        }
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
