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
| P1 | Rapier physics, heightfield match, object colliders, creature capsule, dynamic nav layer, hazard prediction | P1 | | DONE (6/6 P1 tests pass, 52/52 full suite pass; heightfield maxErr 0.020mm mean 0.005mm; 30m drop 40/40 settled maxRestErr 17.68mm @ 5.93s; mu=0.6 slope cliff 30°=0.011m vs 32°=0.820m; wood y=0.004m vs rock seabed -8.749m; KCC heavy/light/0.20m autostep pass; 0.206ms/step @ 40 bodies; Browser SoftwareGL: 7.19 FPS idle / 1.3-2.7 FPS debug, wood y=0.013m rock y=-4.361m, doorway open, Reset+Regenerate pass, 0 console/page errors) |
| G1 | Generative objects: ObjectSpec, archetypes, materialize effects, drop/throw | G1 | P1 | DONE* (5/5 G1 tests + 6/6 P1 tests pass, 11/11 archetypes visual/collider <=5cm, 40m drop offset 0.145m + nav obstacle + 40-body dissolve eviction, wood crate floats y=0.339m vs anvil sinks seabed -8.544m, 11 mock phrases + refusal; `/api/objects/spec` gemini-4-hydrogen wired; Browser SoftwareGL: piano shimmer/fall/impact, shovel dissolve-in, lantern-on-pole 1 PointLight, crate/anvil water, Last Spec + WORLD log, 0 console/page errors; live Gemini object prompts need configured key) |
| V1 | Speech-to-text, director routing, overseer UI | V1 | C1, G1 | DONE* (12/12 C1+V1 serial tests pass, compile+lint clean; Web Speech primary + MediaRecorder `/api/transcribe` fallback + typed fallback + `V` PTT + Cont./Lang/Director toggles + debug personality sliders; `/api/director` wired to `gemini-4-hydrogen` + `3.1-flash-lite` fallback [live HTTP probe timed out 502 in sandbox, auto-falls back to Mock/RULE]; SoftwareGL Chromium 1.9 FPS verified typed `"piano drops near you"`, injected `"go to the highest hill"` & `"walk into the sea"` refusal, Director OFF routing, 0 console/page errors; real mic & SpeechRecognition/MediaRecorder require user browser check) |
| H1 | Webcam hand tracking, virtual hands, grab/push/throw, creature touch (terrain touch optional) | H1 | P1, G1 | DONE* (5/5 `h1Hands.test.js` pass: One Euro jitter -78.0% [RMS 0.0140->0.0031], 11-part collider track err 0.000cm @scale=1, throw 12.47 vs 14.88m/s + P1 threat, push 20kg 1.483m vs 2000kg 0.039m, 60s stress maxVel 2.77m/s / 0 NaNs / 0 tunnels; `@mediapipe/tasks-vision@0.10.21` local-only webcam + MouseSource + ReplaySource + Depth modes + 3s calibrator + `metadata.json` camera perm; Chromium SoftwareGL verified ghost hand, aligned depth ring, pinch grab `dyn-1` lift + `hand_grabbed`/`hand_released` `PERCEPT`/`WORLD` logs, replay debug telemetry, 0 console/page errors; webcam/FPS require real-browser user check per H1 checklist; H1c creature touch/held & terrain poke follow in I1) |
| I1 | Arm IK, pickup/push/sit/climb/dig, terrain edits, impact craters, dodge/hit reactions | I1 | P1, G1, C1 | DONE* (5/5 `i1Interactions.test.js` pass + 30/30 core/gait/physics/C1 serial pass: 100/100 IK targets <=2cm mean=0.17cm max=0.45cm; 50-pt crater parity nav=0.00mm raycast=0.00mm; carry err 0.00cm; push crate 2.00m vs boulder can't budge; all 8 object skills + dodge drops shovel; 100 hazard drops [50 pianos + 50 boulders]: dodges=98 flinches=2 pianoHits=3 boulderHits=0 knockdowns=3 staggers=0; H1c pinch-hold & terrain poke; Chromium SoftwareGL verified pickup/dig [`editCount=1`, `rebuildMs=2.3ms`, mound/particles], sleeping-bench sit_on [`seatHeightM=0.312m, pelvisY=4.122m`], push [`0.327m`], climb_onto [`topY=4.514m`], 40m piano `10035J` impact crater [`editCount=3`], Reset clears `editCount=0`, 0 console/page errors; terrain is a heightfield [no crumbling/erosion/water flow—only built structures fracture in S1]) |
| S1 | Creature builds shelters (creative parity), part-fracture strength model, learning from outcomes | S1 | P1, G1, C1, I1 | NOT STARTED |
| UI | Original handoff controls: Reset, Pause, Camera, Show/Hide, Debug (nav, path, destination, wireframe) | | | DONE (including Roaming mode dropdown + Rapier collision/contact/AABB/velocity/capsule debug toggles & spawn buttons verified in Chromium) |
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
