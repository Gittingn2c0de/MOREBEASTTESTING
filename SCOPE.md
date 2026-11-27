# SCOPE LEDGER: everything planned for the island project, in one place

Save this file in the repo as `SCOPE.md` and every brief under `docs/briefs/` (verbatim). The agent's context gets compacted between turns (the audit says so); anything not in the repo is forgotten. At the start of every milestone the agent re-reads `SCOPE.md` and the relevant brief. Every milestone report ends with a **Ledger delta**: which rows changed status and the evidence (test names/counts, screenshots, measured numbers).

Status words: DONE (verified), DONE* (verified with caveats), PARTIAL, OPEN BUG, NOT STARTED, USER ACTION, DEFERRED. Status below is from the workspace audit of this turn plus earlier reports.

## Gate 0: stabilize before building more
1. Fix the open B2c.2 failure: 35 deg scramble ramp grounding error 0.071 m vs 0.02 m tolerance (pelvis vertical tracking / stance foot step in `core/body/gait.js`).
2. Run `npm test` serially in full (the audit says several suites were last run before the final gait edit, and `tests/core.test.js`, B2c.3 are unverified). Make the `brainRuntime` timing assertion robust (it failed at 9.1 ms vs 6 ms only under 4x CPU contention: compare against a measured baseline or run it serially; do not just loosen it without saying so).
3. Delete the truncated `assets/body/muscles.json` (replaced in B1c).
4. Rebuild `dist/`, re-run the headless render check, re-run lint.
5. Create `docs/briefs/` and `SCOPE.md` as above.
Report each item with evidence before starting C1.

## Ledger

| ID | Feature (where it came from) | Brief | Depends | Status |
|---|---|---|---|---|
| A | Procedural island terrain, irregular coast, relief, seed, wireframe | M1 | | DONE* (opaque water, faint mist: see POL) |
| B | Materials, fog, lighting, sky, water | M1 | | DONE* |
| C | Rocks, trees, watchpost, cairn, path (about 38 objects) | M2 | | DONE |
| NAV | Walkability grid, A*, string-pull, scramble 30-40 deg, summits | M2 / B2c | | DONE* |
| B1 | MS-Human-700 FK rig viewer, sign table | B1 | | DONE |
| B1b | Real bone meshes (6 text parts, 132 meshes) | B1b | decode_bundle.js | USER ACTION (paste parts) |
| B1c | Muscle layer (3 text parts, 700 muscles); replaces corrupt file | B1c | decode_bundle.js | NOT STARTED |
| B2 | Gait, grounding, creature on island, follow camera | B2 | | DONE* |
| B2c | Explore hills: diagnosis, scramble, curiosity goals | B2c | | DONE (30/30 tests pass; 35 deg ramp maxGroundErr 0.00146 m) |
| B3 | Brain data pipeline + synthetic network | B3 | | DONE (synthetic only) |
| B3r | Real BANC reduction | B3 | user runs `inspect` locally | USER ACTION |
| B4 | LIF runtime in a Web Worker, harness | B4 | | DONE* (steering saturated, near budget) |
| B5a | Brain wired into the live creature (neural vs rule-based toggle, calibration) | B5a | Gate 0 | DONE (5/5 10-min neural seeds pass: 88231=431.72m/7g/0.1r/m, 41827=568.9m/7g/0.5r/m, 104729=789.6m/12g/0r/m, 55109=544.62m/8g/2r/m, 31415=291.58m/4g/0.3r/m, 0 unwalk/0 NaN/maxStuck<=4.55s; ablations 180s s41827: intact 194.89m/2g vs lesion_fwd 0m vs shuffled 0m vs const 31.98m vs rule 182.62m/2g; calibration graded 105.0/187.5/262.9Hz; 1-creature cost 1.500 ms/frame vs 4ms guard = 2.500ms headroom; Browser SoftwareGL: 1.5-3.2 FPS, raster live, lesion fwd->0Hz stops creature) |
| B5 | 3 creatures, population tests, ablations | B5 | B5a, P1 | NOT STARTED |
| C1 | Gemini cortex, skills (jump, pose, crouch, wave, ascend...), perception, thought log, aliveness | C1 | Gate 0 | DONE (Mock: 8/8 C1 tests, 50 jumps maxErr 0.000m, 10m diversity 13 skills / 10.9% walk+wander / 21 mood changes, browser UI verified; Live gemini-4-hydrogen: 20/20 valid JSON, 0 schema fails, p50=5871ms p95=8288ms, 12 skills, 2/2 sea refusals) |
| P1 | Rapier physics, heightfield match, object colliders, creature capsule, dynamic nav layer, hazard prediction | P1 | | NOT STARTED |
| G1 | Generative objects: ObjectSpec, archetypes, materialize effects, drop/throw | G1 | P1 | NOT STARTED |
| V1 | Speech-to-text, director routing, overseer UI | V1 | C1, G1 | NOT STARTED |
| H1 | Webcam hand tracking, virtual hands, grab/push/throw, creature touch (terrain touch optional) | H1 | P1, G1 | NOT STARTED |
| I1 | Arm IK, pickup/push/sit/climb/dig, terrain edits, impact craters, dodge/hit reactions | I1 | P1, G1, C1 | NOT STARTED |
| S1 | Creature builds shelters (creative parity), part-fracture strength model, learning from outcomes | S1 | P1, G1, C1, I1 | NOT STARTED |
| UI | Original handoff controls: Reset, Pause, Camera, Show/Hide, Debug (nav, path, destination, wireframe) | | | DONE (including Roaming mode dropdown in B5a; Rapier collision-geometry debug pending P1) |
| POL | Cinematic camera, shallow-water gradient and mist, final verification report (old M5) | to be written after features land | all | NOT STARTED |
| PC | PlayCanvas interop spike (old M6, from the original handoff) | not written | | DEFERRED (decision: drop or do at the end) |

## Order of work
Gate 0 -> C1 -> B5a -> P1 -> G1 -> V1 -> H1 -> I1 -> S1 -> B5 -> POL (-> PC if wanted). B1b and B1c can go in anywhere (cosmetic; muscles and bones are also visually strongest for demos).
Why this order: C1 first because you asked for a creature that feels alive and responsive; it works on a mock provider and then live Gemini, with the log, and needs no physics. B5a next so the fly-style network actually drives the walking (today nothing neural steers it). P1 then G1 give the world physics and generative objects. V1 adds voice, H1 your hands (needs physics and objects to touch). I1 gives the creature hands-on abilities, S1 builds on I1.

## What was missing or at risk (found in this review) and how it is now covered
- Gemini brain and generative objects are not in the app because C1 and G1 have not been run; nothing hides them. Both are in the ledger above with a fixed position.
- The creature "only walks": C1 now has a "felt aliveness" section (instant acknowledgement, mood in posture, spontaneous curiosity, a diversity metric that fails a walk-only run).
- Brain not wired: B5a (new).
- Hand tracking: H1 (new).
- Impact craters and what "damage" means: see below, in I1 (3b) and S1.
- Muscle file corrupt: B1c with three verified parts. Bones: B1b still waiting for you to paste the parts.
- Original handoff controls and PlayCanvas: tracked here (UI, PC).

## What can be damaged (honest scope)
- Built structures and objects: fracture by a threshold energy model (S1). Crude, tunable, not engineering-accurate.
- Terrain: can be dug (I1), dented by heavy impacts (I1 3b), shaped by hands (H1 stretch), all through one edit overlay with a budget; mesh, collider and nav stay consistent.
- Not planned: the island crumbling, landslides, erosion, water flow, voxel destruction. The terrain is a heightfield. If you want that later it is a separate large feature.

## What the agent cannot verify (you will need to)
Real webcam hand tracking (H1b), real microphone and speech accuracy (V1), real-GPU frame rate and feel, and how the creature's behaviour reads over a long session. Live Gemini behaviour can be tested only if the key is configured in AI Studio; reports must keep mock and live results separate.

## Paste block for the agent (first message of the next turn)
"Before anything new: complete Gate 0 in SCOPE.md. Save SCOPE.md and each supplied brief verbatim under docs/briefs/. Re-read SCOPE.md and the relevant brief at the start of every milestone. End each report with a Ledger delta. Then start C1."
