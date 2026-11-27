import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import path from 'path';
import { fileURLToPath } from 'url';
import { GoogleGenAI, Type } from '@google/genai';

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
4. Variety & felt life: Avoid defaulting purely to walk_to/wander. Mix looking around, stretching, waving, crouching, sitting, hopping (jump), climbing summits, and inventing expressive poses based on your mood and drives.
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
