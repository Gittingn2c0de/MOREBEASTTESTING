# B5a: Wire the neural brain into the one creature (before the 3-creature B5)

Audit status: `core/brain/lif.js`, the worker and the client exist but run only in `brain-harness.html`; `main.js` does not use them. Nothing neural currently steers the creature. Fix that for ONE creature, then B5 later scales to three.

Prereqs: B2/B2c stable (Gate 0). Read `BRIEF_B4_brain_runtime.md` (I/O contract) and `BRIEF_B5_island_creatures.md` (sensor definitions, reflex rules).

## Do
1. Start `brain.worker.js` from `main.js` with one creature state (keep the harness page working). Show `SYNTHETIC BRAIN` (or the real source) in the UI.
2. Per frame: build the 11 sensor channels from the real world (obstacle sectors from navigation/physics when present, slope ahead, water near, bearing and proximity to the current goal, and feedback channels from gait speed/turn/stance); send; receive `{speed, turnRate, stop}`; call `setCommand`.
3. Goals still come from the rule-based goal selector (B2c). C1's cortex will later set the goal and mode; the network keeps doing approach, steering and stopping.
4. Safety reflex stays on and logged as `RULE` with a counter; it must be rare. Report the per-minute rate.
5. Toggles: Roaming mode = `neural` | `rule-based` (the old direct mover), so both can be compared; lesion groups; shuffled network; noise. Debug panel: output group rates, a compact spike raster, brain ms per frame, `reflexCount`.
6. Calibration problems found earlier must be fixed here, with measurements: steering saturates (turn rate near the maximum for any strong input); firing rates are not graded; resting bias (small constant drift). Add a graded-response test (obstacle 0.2/0.5/0.9 must give increasing, not saturated, turn rates) and tune gains in a documented place.

## Tests and verification
- 10 minutes simulated, 5 seeds, neural mode: destinations reached, distance, reflex rate, no unwalkable cell entered, no NaN, no stuck over 20 s.
- Ablations: forward group lesioned, shuffled network, constant command, rule-based mover. Report numbers and say plainly what the network contributes.
- Browser: creature moving under neural control (position telemetry vs gait phase), raster live, lesion visibly slows/stops it. Report FPS and brain ms; the earlier measured cost was already near the 4 ms guard for 3 creatures, so with one creature report the headroom.

## Not in B5a
Cortex, objects, 3 creatures (B5), real BANC data (separate: user must run `tools/build_brain.py inspect` locally and share the output).
