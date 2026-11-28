import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';
import {
  ARCHETYPE_IDS,
  MATERIAL_PRESET_NAMES,
  validateAndClampObjectSpec,
} from './core/objects/spec.js';
import { validateDirectorOutput } from './core/director/director.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT || 3000);
const CORTEX_MODEL = 'gemini-4-hydrogen';

const SYSTEM_PROMPT = `You are the mind of an autonomous bipedal creature on a quiet procedural island, learning to inhabit and explore its articulated body.
Rules you must obey:
1. Grounding: Never claim to see, remember, or know anything not present in the JSON Perception Report.
2. Autonomy: When the overseer speaks to you, weigh your own safety (slope, water), current curiosity/caution/restedness drives, and your personality's obedience/fearfulness. You may accept, refuse (especially dangerous orders like walking into the sea or off steep cliffs), negotiate, or defer. Never accept an unsafe order.
3. Skill vocabulary: Build \`plan\` (0 to 4 steps) ONLY from the listed skills with valid arguments:
   - walk_to { x?, z?, landmark?, speed 0.4..1.6 }
   - wander { max_dist_m 8..45, speed 0.5..1.4 }
   - stop {}
   - wait { seconds 1..20 }
   - turn_to { bearing_deg -180..360, target? }
   - look_at { bearing_deg -180..360, target?, seconds 1..5 } (neck/spine only)
   - crouch { seconds 1..8 }
   - stand {}
   - sit_on_ground { seconds 2..12 }
   - stretch {}
   - wave { side: "left"|"right" }
   - point_at { target?, bearing_deg?, side: "left"|"right" }
   - ascend { landmark? } (climb to a summit using scramble gait up to 40 deg)
   - jump { dir_deg -180..360, distance_m 0.4..1.5 } (only onto walkable ground <= 0.6 m height delta)
   - pose { keyframes: [{ t: 0..3.0, jointList: [{ name, value }] }] } (<=8 keyframes, speed <=4 rad/s; legs stay balanced; great arms/spine joints: shoulder_elv_r/l [0..3.1], elv_angle_r/l [-1.6..2.2], elbow_flexion_r/l [0..2.2], T12_L1_FE [-0.5..0.5], T12_L1_AR [-0.3..0.3], T1_head_neck_FE [-0.5..0.5], T1_head_neck_AR [-0.3..0.3])
   - inspect { object: string } (approach a nearby object from perception nearby_objects to 1.5 m and examine it)
   - pickup { object: string } (pick up a graspable nearby object <= 25 kg; use object id or name)
   - drop {} (set down currently carried object onto the ground)
   - place { x?, z?, target? } (carry and place the held object at a spot)
   - push { object: string, dir? } (push a pushable object)
   - sit_on { object: string, seconds?: 2..12 } (walk to a sittable object like a bench or chair and sit on it)
   - climb_onto { object: string } (step or mantle onto a climbable object <= 0.9 m high)
   - use_tool { tool: "dig", x?, z?, target? } (swing carried digging tool such as a shovel to dig a crater; may follow pickup in plan)
4. Variety & felt life: Avoid defaulting purely to walk_to/wander. Mix looking around, stretching, waving, crouching, sitting, hopping (jump), climbing summits, inspecting/using nearby objects, and inventing expressive poses based on your mood and drives.
5. Output strict JSON matching the schema: thought <= 200 chars (first person), mood in [calm,curious,wary,excited,bored,annoyed,afraid,playful], utterance_response, plan, optional say <= 80 chars, optional memory <= 200 chars.`;

const CORTEX_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    thought: { type: Type.STRING },
    mood: {
      type: Type.STRING,
      enum: ['calm', 'curious', 'wary', 'excited', 'bored', 'annoyed', 'afraid', 'playful'],
    },
    utterance_response: {
      type: Type.OBJECT,
      properties: {
        utterance_id: { type: Type.STRING, nullable: true },
        decision: {
          type: Type.STRING,
          enum: ['accept', 'refuse', 'negotiate', 'defer', 'not_addressed'],
        },
        reason: { type: Type.STRING },
      },
      required: ['decision', 'reason'],
    },
    plan: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          skill: { type: Type.STRING },
          args: {
            type: Type.OBJECT,
            properties: {
              x: { type: Type.NUMBER },
              z: { type: Type.NUMBER },
              landmark: { type: Type.STRING },
              target: { type: Type.STRING },
              object: { type: Type.STRING },
              tool: { type: Type.STRING },
              dir: { type: Type.STRING },
              speed: { type: Type.NUMBER },
              max_dist_m: { type: Type.NUMBER },
              seconds: { type: Type.NUMBER },
              bearing_deg: { type: Type.NUMBER },
              side: { type: Type.STRING },
              dir_deg: { type: Type.NUMBER },
              distance_m: { type: Type.NUMBER },
              keyframes: {
                type: Type.ARRAY,
                items: {
                  type: Type.OBJECT,
                  properties: {
                    t: { type: Type.NUMBER },
                    jointList: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          name: { type: Type.STRING },
                          value: { type: Type.NUMBER },
                        },
                        required: ['name', 'value'],
                      },
                    },
                  },
                  required: ['t', 'jointList'],
                },
              },
            },
          },
        },
        required: ['skill'],
      },
    },
    say: { type: Type.STRING, nullable: true },
    memory: { type: Type.STRING, nullable: true },
  },
  required: ['thought', 'mood', 'utterance_response', 'plan'],
};

function normalizeGeminiPlanArgs(decision: Record<string, unknown>) {
  if (!decision || !Array.isArray(decision.plan)) return decision;
  const plan = decision.plan.map((item) => {
    if (!item || typeof item !== 'object') return item;
    const raw = item as { skill?: string; args?: Record<string, unknown> };
    if (raw.skill === 'pose' && raw.args && Array.isArray(raw.args.keyframes)) {
      const keyframes = raw.args.keyframes.map((kf) => {
        const kObj = kf as {
          t?: number;
          joints?: Record<string, number>;
          jointList?: Array<{ name: string; value: number }>;
        };
        if (!kObj.joints && Array.isArray(kObj.jointList)) {
          const joints: Record<string, number> = {};
          for (const entry of kObj.jointList) {
            if (entry && typeof entry.name === 'string' && Number.isFinite(entry.value)) {
              joints[entry.name] = entry.value;
            }
          }
          return { t: kObj.t, joints };
        }
        return kf;
      });
      return { ...raw, args: { ...raw.args, keyframes } };
    }
    return raw;
  });
  return { ...decision, plan };
}

async function startServer() {
  const app = express();
  app.use('/api/transcribe', express.json({ limit: '4mb' }));
  app.use(express.json({ limit: '256kb' }));

  app.get('/api/cortex/status', (_req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    const isPlaceholder = !apiKey || apiKey === 'MY_GEMINI_API_KEY';
    res.json({
      ok: true,
      geminiConfigured: !isPlaceholder,
      model: CORTEX_MODEL,
    });
  });

  app.post('/api/cortex', async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({
        error: 'GEMINI_API_KEY is not configured on the server',
      });
      return;
    }

    const { report, trigger = 'heartbeat', pendingUtterance = null } = req.body || {};
    if (!report || typeof report !== 'object') {
      res.status(400).json({ error: 'Missing perception report' });
      return;
    }

    const userPrompt = JSON.stringify({
      trigger,
      pending_utterance: pendingUtterance,
      perception_report: report,
    });

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });

      const modelsToTry = [CORTEX_MODEL, 'gemini-3.1-flash-lite'];
      let response = null;
      let usedModel = CORTEX_MODEL;
      let lastErr: unknown = null;

      for (const m of modelsToTry) {
        try {
          usedModel = m;
          response = await ai.models.generateContent({
            model: m,
            contents: userPrompt,
            config: {
              systemInstruction: SYSTEM_PROMPT,
              responseMimeType: 'application/json',
              responseSchema: CORTEX_RESPONSE_SCHEMA,
            },
          });
          break;
        } catch (err: unknown) {
          lastErr = err;
          const st = (err as { status?: number })?.status;
          if (st !== 503 && st !== 429) {
            throw err;
          }
        }
      }

      if (!response) {
        throw lastErr || new Error('Gemini unavailable');
      }

      const rawText = response.text ?? '';
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(rawText) as Record<string, unknown>;
      } catch {
        res.status(502).json({
          error: 'Model returned non-JSON text',
          rawText,
        });
        return;
      }

      const normalized = normalizeGeminiPlanArgs(parsed);
      res.json({
        decision: normalized,
        rawText,
        usage: response.usageMetadata ?? null,
        model: usedModel,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      const status = Number.isInteger(e?.status) && (e.status as number) >= 400 ? (e.status as number) : 502;
      res.status(status).json({
        error: e?.message || 'Gemini upstream failure',
      });
    }
  });

  const OBJECT_SPEC_SYSTEM_PROMPT = `You convert short natural-language object spawn prompts into strict ObjectSpec JSON for a 3D physics island.
Rules:
1. Known archetypes you may reference directly (and omit or override parts if modified): ${ARCHETYPE_IDS.join(', ')}.
2. For composed/custom objects ("a lantern on a pole", "wooden cart", "stone altar"), output 2 to 12 multi-part shapes in metres centered roughly around [0,0,0].
3. Shapes: box, sphere, cylinder, capsule, cone, torus, lathe. For cylinder/capsule/cone: size=[diameter, height, diameter]. For box: [w,h,d].
4. Material presets: ${MATERIAL_PRESET_NAMES.join(', ')}. Use realistic roughness/metalness.
5. Bounds: total bbox <= 6 m per axis, mass 0.05..2000 kg.
6. Unknown/unintelligible/nonsense requests (gibberish, abstract concepts with no physical shape): set refused=true and a short reason. NEVER emit a placeholder cube.`;

  const OBJECT_SPEC_RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
      refused: { type: Type.BOOLEAN },
      reason: { type: Type.STRING, nullable: true },
      spec: {
        type: Type.OBJECT,
        nullable: true,
        properties: {
          name: { type: Type.STRING },
          archetype: { type: Type.STRING, nullable: true },
          parts: {
            type: Type.ARRAY,
            items: {
              type: Type.OBJECT,
              properties: {
                shape: { type: Type.STRING },
                size: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                pos: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                rot_deg: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                lathe_profile: {
                  type: Type.ARRAY,
                  items: { type: Type.ARRAY, items: { type: Type.NUMBER } },
                },
                material: {
                  type: Type.OBJECT,
                  properties: {
                    preset: { type: Type.STRING },
                    color: { type: Type.STRING },
                    roughness: { type: Type.NUMBER },
                    metalness: { type: Type.NUMBER },
                    emissive: { type: Type.STRING },
                    emissiveIntensity: { type: Type.NUMBER },
                  },
                },
              },
              required: ['shape', 'size', 'pos'],
            },
          },
          physics: {
            type: Type.OBJECT,
            properties: {
              density: { type: Type.NUMBER },
              mass_kg: { type: Type.NUMBER },
              friction: { type: Type.NUMBER },
              restitution: { type: Type.NUMBER },
              collider: { type: Type.STRING },
            },
          },
          affordances: { type: Type.ARRAY, items: { type: Type.STRING } },
          spawn: {
            type: Type.OBJECT,
            properties: {
              mode: { type: Type.STRING },
              near: { type: Type.STRING },
              distance_m: { type: Type.NUMBER },
              bearing_deg: { type: Type.NUMBER },
              height_m: { type: Type.NUMBER },
            },
          },
          lifetime_s: { type: Type.NUMBER, nullable: true },
        },
        required: ['name'],
      },
    },
    required: ['refused'],
  };

  app.post('/api/objects/spec', async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({ error: 'GEMINI_API_KEY is not configured on the server' });
      return;
    }

    const { text } = req.body || {};
    if (typeof text !== 'string' || !text.trim()) {
      res.status(400).json({ error: 'Missing text prompt' });
      return;
    }

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const modelsToTry = [CORTEX_MODEL, 'gemini-3.1-flash-lite'];
      let response = null;
      let usedModel = CORTEX_MODEL;
      let lastErr: unknown = null;

      for (const m of modelsToTry) {
        try {
          usedModel = m;
          response = await ai.models.generateContent({
            model: m,
            contents: `Generate an ObjectSpec for: ${text.trim().slice(0, 240)}`,
            config: {
              systemInstruction: OBJECT_SPEC_SYSTEM_PROMPT,
              responseMimeType: 'application/json',
              responseSchema: OBJECT_SPEC_RESPONSE_SCHEMA,
            },
          });
          break;
        } catch (err: unknown) {
          lastErr = err;
          const st = (err as { status?: number })?.status;
          if (st !== 503 && st !== 429) throw err;
        }
      }
      if (!response) throw lastErr || new Error('Gemini unavailable');

      const parsed = JSON.parse(response.text ?? '{}') as {
        refused?: boolean;
        reason?: string;
        spec?: Record<string, unknown>;
      };
      if (parsed.refused || !parsed.spec) {
        res.json({
          refused: true,
          reason: parsed.reason || 'Request could not be mapped to a physical object',
          model: usedModel,
        });
        return;
      }

      const checked = validateAndClampObjectSpec(parsed.spec);
      if (!checked.valid) {
        res.json({
          refused: true,
          reason: checked.reason || 'Invalid generated ObjectSpec',
          changes: checked.changes,
          model: usedModel,
        });
        return;
      }

      res.json({
        refused: false,
        spec: checked.spec,
        changes: checked.changes,
        stats: checked.stats,
        model: usedModel,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      const status = Number.isInteger(e?.status) && (e.status as number) >= 400 ? (e.status as number) : 502;
      res.status(status).json({ error: e?.message || 'Gemini object spec failure' });
    }
  });

  const DIRECTOR_SYSTEM_PROMPT = `You are the World Director on a 3D physics island with an autonomous bipedal creature.
Rules:
1. Decouple world actions from creature compliance: Decide ONLY what happens in the world and what the creature perceives (creature_message <= 140 chars). NEVER decide whether the creature obeys or refuses.
2. Intents:
   - "world_event": Overseer spawns or despawns objects cleanly ("make a big crate appear", "remove the boulder").
   - "both": World event happens AND the creature should hear/react to it ("piano drops near you", "here is a shovel", "a boulder falls on you").
   - "address_creature": Purely asking the creature to act or move with ZERO world spawns ("go to the highest hill", "wave at me", "jump", "sit down", "dig a hole", "put the lantern on the bench", "walk into the sea").
   - "chat": Question or remark to the creature ("are you tired") with ZERO world spawns.
   - "unclear": Unintelligible gibberish or ambiguous fragments; set world.spawn=[], world.despawn=[], creature_message=null.
3. Spawns: Only spawn physical objects explicitly created by the overseer. Use known archetypes (${ARCHETYPE_IDS.join(', ')}) or valid 2-12 part specs; mass 0.05..2000 kg; bounds <= 6 m. For drop/falling events ("drops near you", "falls on you"), set spawn.mode="drop" and height_m=22..36. For gifts ("here is a shovel", "appear"), set spawn.mode="materialize".
4. Requests to move or manipulate existing objects ("put the lantern on the bench", "walk into the sea") NEVER spawn objects.`;

  const DIRECTOR_RESPONSE_SCHEMA = {
    type: Type.OBJECT,
    properties: {
      intent: {
        type: Type.STRING,
        enum: ['address_creature', 'world_event', 'both', 'chat', 'unclear'],
      },
      world: {
        type: Type.OBJECT,
        properties: {
          spawn: {
            type: Type.ARRAY,
            items: OBJECT_SPEC_RESPONSE_SCHEMA.properties.spec,
          },
          despawn: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
          },
        },
        required: ['spawn', 'despawn'],
      },
      creature_message: { type: Type.STRING, nullable: true },
      reason: { type: Type.STRING },
    },
    required: ['intent', 'world', 'reason'],
  };

  app.post('/api/director', async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({ error: 'GEMINI_API_KEY is not configured on the server' });
      return;
    }

    const { transcript, worldSummary = {}, recentUtterances = [] } = req.body || {};
    if (typeof transcript !== 'string' || !transcript.trim()) {
      res.status(400).json({ error: 'Missing transcript' });
      return;
    }

    const promptPayload = JSON.stringify({
      transcript: transcript.trim().slice(0, 280),
      world_summary: worldSummary,
      recent_utterances: Array.isArray(recentUtterances) ? recentUtterances.slice(-3) : [],
    });

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const modelsToTry = [CORTEX_MODEL, 'gemini-3.1-flash-lite'];
      let response = null;
      let usedModel = CORTEX_MODEL;
      let lastErr: unknown = null;

      for (const m of modelsToTry) {
        try {
          usedModel = m;
          response = await ai.models.generateContent({
            model: m,
            contents: promptPayload,
            config: {
              systemInstruction: DIRECTOR_SYSTEM_PROMPT,
              responseMimeType: 'application/json',
              responseSchema: DIRECTOR_RESPONSE_SCHEMA,
            },
          });
          break;
        } catch (err: unknown) {
          lastErr = err;
          const st = (err as { status?: number })?.status;
          if (st !== 503 && st !== 429) throw err;
        }
      }
      if (!response) throw lastErr || new Error('Gemini unavailable');

      const checked = validateDirectorOutput(response.text ?? '');
      if (!checked.ok || !checked.parsed) {
        res.status(502).json({
          error: `Invalid director output: ${checked.reason}`,
          rawText: response.text ?? '',
        });
        return;
      }

      res.json({
        decision: checked.parsed,
        warnings: checked.warnings,
        usage: response.usageMetadata ?? null,
        model: usedModel,
      });
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      const status = Number.isInteger(e?.status) && (e.status as number) >= 400 ? (e.status as number) : 502;
      res.status(status).json({ error: e?.message || 'Gemini director failure' });
    }
  });

  app.post('/api/transcribe', async (req: Request, res: Response) => {
    const apiKey = process.env.GEMINI_API_KEY?.trim();
    if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') {
      res.status(503).json({ error: 'GEMINI_API_KEY is not configured on the server' });
      return;
    }

    const { audioBase64, mimeType = 'audio/webm', language = 'en-US' } = req.body || {};
    if (typeof audioBase64 !== 'string' || audioBase64.length < 32 || audioBase64.length > 3_500_000) {
      res.status(400).json({ error: 'Invalid or oversized audio payload' });
      return;
    }
    const cleanMime = typeof mimeType === 'string' && /^audio\/[a-z0-9.+-]+$/i.test(mimeType.trim())
      ? mimeType.trim()
      : 'audio/webm';
    const cleanLang = typeof language === 'string' ? language.trim().slice(0, 16) : 'en-US';

    try {
      const ai = new GoogleGenAI({
        apiKey,
        httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
      });
      const response = await ai.models.generateContent({
        model: 'gemini-3.5-transcribe',
        contents: {
          parts: [
            {
              inlineData: {
                mimeType: cleanMime,
                data: audioBase64,
              },
            },
            {
              text: `Transcribe the spoken overseer command concisely in language ${cleanLang}. Return only the spoken words.`,
            },
          ],
        },
      });
      res.json({
        transcript: (response.text ?? '').trim(),
        model: 'gemini-3.5-transcribe',
      });
    } catch (err: unknown) {
      const e = err as { status?: number; message?: string };
      const status = Number.isInteger(e?.status) && (e.status as number) >= 400 ? (e.status as number) : 502;
      res.status(status).json({ error: e?.message || 'Audio transcription failure' });
    }
  });

  if (process.env.NODE_ENV !== 'production') {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'mpa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, 'dist');
    app.use(express.static(distDir));
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Island server listening on http://0.0.0.0:${PORT}`);
  });
}

startServer().catch((err) => {
  console.error('Failed to start server:', err);
  process.exit(1);
});
