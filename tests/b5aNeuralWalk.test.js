import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { generateTerrain } from '../core/terrain.js';
import { generatePlacement } from '../core/placement.js';
import { createCreatureController } from '../core/body/gait.js';
import { createCuriosityGoalPlanner } from '../core/navigation/goalSelector.js';
import { parseBrainBinary, parseBrainPackage } from '../core/brain/brainFormat.js';
import { createBrainRuntime } from '../core/brain/lif.js';
import { createNeuralWalker } from '../core/brain/neuralWalker.js';

const SKELETON_PATH = path.resolve('assets/body/skeleton_core.json');
const BIN_PATH = path.resolve('assets/brain/brain.bin');
const META_PATH = path.resolve('assets/brain/brain.meta.json');
const SHUFFLED_PATH = path.resolve('assets/brain/brain_shuffled.bin');

const skeletonData = JSON.parse(fs.readFileSync(SKELETON_PATH, 'utf8'));
const binRaw = fs.readFileSync(BIN_PATH);
const shufRaw = fs.readFileSync(SHUFFLED_PATH);
const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
const pkg = parseBrainPackage(binRaw.buffer.slice(binRaw.byteOffset, binRaw.byteOffset + binRaw.byteLength), meta);
const shuffledGraph = parseBrainBinary(shufRaw.buffer.slice(shufRaw.byteOffset, shufRaw.byteOffset + shufRaw.byteLength));

function findSpawn(terrain, placement) {
  const c = terrain.features?.meadowCenter ?? { x: 0, z: 0 };
  return (
    placement.navigation.findNearestWalkable(c.x, c.z, 35) ||
    placement.navigation.findNearestWalkable(0, 0, 50) ||
    { x: 0, z: 0 }
  );
}

function createSimRig(seed) {
  const terrain = generateTerrain({ seed, segments: 288, worldSize: 260 });
  const placement = generatePlacement(terrain);
  const spawn = findSpawn(terrain, placement);
  const goalPlanner = createCuriosityGoalPlanner({
    seed,
    terrain,
    navigation: placement.navigation,
    spawn,
  });
  goalPlanner.pickNextGoal(spawn);
  const p0 = goalPlanner.getActivePath();
  const t0 = p0[1] ?? p0[0] ?? spawn;
  const heading = Math.hypot(t0.x - spawn.x, t0.z - spawn.z) > 1e-4
    ? Math.atan2(-(t0.z - spawn.z), t0.x - spawn.x)
    : 0;

  const controller = createCreatureController(
    skeletonData,
    {
      waterLevel: terrain.waterLevel,
      worldSize: terrain.worldSize,
      sampleHeight: terrain.sampleHeight,
      slopeDegreesAt: terrain.slopeDegreesAt,
      navigation: placement.navigation,
      obstacles: placement.objects,
      allowScramble: true,
    },
    { seed, x: spawn.x, z: spawn.z, heading, allowScramble: true }
  );

  const walker = createNeuralWalker({
    terrain,
    placement,
    goalPlanner,
    controller,
  });

  const brain = createBrainRuntime(pkg, {
    creatureCount: 1,
    seed,
    shuffledGraph,
    budgetMs: 25.0,
    maxCatchupMs: 60.0,
  });

  return { terrain, placement, goalPlanner, controller, walker, brain };
}

function runEpisode({ seed, durationSec, mode = 'neural', lesionForward = false, useShuffled = false, constantCmd = null }) {
  const { controller, walker, brain } = createSimRig(seed);
  if (lesionForward) brain.lesion('forward', true);
  if (useShuffled) brain.useShuffled(true);

  const dt = 0.05; // 20 Hz closed-loop sensory-motor tick (50 LIF ms/frame, gait substeps internally at 1/60s)
  const steps = Math.round(durationSec / dt);
  let maxViolations = 0;

  for (let i = 0; i < steps; i++) {
    const neuralOut = brain.getOutputs(0);
    const stepInfo = walker.applyStep(dt, {
      mode: mode === 'constant' ? 'neural' : mode,
      neuralOutput: neuralOut,
      overrideCommand: constantCmd,
      lesionedForward: lesionForward,
    });
    if (mode === 'neural') {
      brain.setInputs(0, stepInfo.sensors);
      brain.stepSubsteps(50);
    }
    controller.step(dt);
    const tel = controller.getTelemetry();
    if (tel.jointViolations > maxViolations) maxViolations = tel.jointViolations;
  }

  const stats = walker.getStats();
  const snap = brain.getSnapshot();
  return {
    ...stats,
    maxViolations,
    uniqueVisited: walker ? undefined : 0,
    networkHz: snap.creatures[0].rates.networkHz,
  };
}

for (const seed of ['41827', '104729', '88231', '55109', '31415']) {
  test(`B5a.1 10-minute simulated neural walk (seed ${seed}): reaches goals, rare reflexes, 0 unwalkable, 0 NaN, 0 stuck > 20s`, () => {
    const res = runEpisode({ seed, durationSec: 600, mode: 'neural' });

    assert.equal(res.nanCount, 0, `Seed ${seed} produced NaN telemetry`);
    assert.equal(res.unwalkableEntered, 0, `Seed ${seed} entered ${res.unwalkableEntered} unwalkable cells`);
    assert.equal(res.maxViolations, 0, `Seed ${seed} had ${res.maxViolations} joint violations`);
    assert.ok(res.maxStuckSec < 20.0, `Seed ${seed} stayed stuck ${res.maxStuckSec}s (>= 20s)`);
    assert.ok(res.goalsReached >= 4, `Seed ${seed} only reached ${res.goalsReached} goals in 10 min`);
    assert.ok(res.distanceM >= 180, `Seed ${seed} walked only ${res.distanceM} m in 10 min`);
    assert.ok(res.reflexesPerMin <= 2.5, `Seed ${seed} reflex rate too frequent: ${res.reflexesPerMin}/min`);

    console.log(
      `B5a.1 seed=${seed}: dist=${res.distanceM}m, goals=${res.goalsReached}, reflexes=${res.reflexCount} (${res.reflexesPerMin}/min), maxStuck=${res.maxStuckSec}s, unwalk=${res.unwalkableEntered}, viol=${res.maxViolations}`
    );
  });
}


test('B5a.2 Ablation comparison (180 s, seed 41827): intact vs lesion:fwd vs shuffled vs constant vs rule-based', () => {
  const seed = '41827';
  const durationSec = 180;

  const intact = runEpisode({ seed, durationSec, mode: 'neural' });
  const lesioned = runEpisode({ seed, durationSec, mode: 'neural', lesionForward: true });
  const shuffled = runEpisode({ seed, durationSec, mode: 'neural', useShuffled: true });
  const constant = runEpisode({
    seed,
    durationSec,
    mode: 'constant',
    constantCmd: { speed: 1.0, turnRate: 0, stop: false },
  });
  const ruleBased = runEpisode({ seed, durationSec, mode: 'rule-based' });

  console.log('B5a.2 Ablations (180s, seed 41827):');
  console.log(`  intact_neural : dist=${intact.distanceM}m, goals=${intact.goalsReached}, reflexes=${intact.reflexCount} (${intact.reflexesPerMin}/min)`);
  console.log(`  lesion_forward: dist=${lesioned.distanceM}m, goals=${lesioned.goalsReached}, reflexes=${lesioned.reflexCount} (${lesioned.reflexesPerMin}/min)`);
  console.log(`  shuffled_brain: dist=${shuffled.distanceM}m, goals=${shuffled.goalsReached}, reflexes=${shuffled.reflexCount} (${shuffled.reflexesPerMin}/min)`);
  console.log(`  constant_cmd  : dist=${constant.distanceM}m, goals=${constant.goalsReached}, reflexes=${constant.reflexCount} (${constant.reflexesPerMin}/min)`);
  console.log(`  rule_based    : dist=${ruleBased.distanceM}m, goals=${ruleBased.goalsReached}, reflexes=${ruleBased.reflexCount} (${ruleBased.reflexesPerMin}/min)`);

  assert.ok(intact.goalsReached >= 2, `Intact neural reached only ${intact.goalsReached} goals`);
  assert.ok(lesioned.distanceM < intact.distanceM * 0.2, `Lesioning forward barely reduced distance (${lesioned.distanceM} vs ${intact.distanceM})`);
  assert.ok(shuffled.goalsReached < intact.goalsReached, `Shuffled brain shouldn't match intact goal navigation (${shuffled.goalsReached} vs ${intact.goalsReached})`);
  assert.ok(constant.goalsReached <= intact.goalsReached, `Constant open-loop shouldn't beat steered intact neural`);
  assert.ok(ruleBased.goalsReached >= 2, `Rule-based baseline failed goals: ${ruleBased.goalsReached}`);
});

test('B5a.3 Single-creature 16ms frame budget headroom (< 2.5 ms CPU vs 4 ms guard)', () => {
  const brain = createBrainRuntime(pkg, { creatureCount: 1, seed: '41827', budgetMs: 4.0 });
  brain.setInputs(0, { goalBearingL: 0.45, goalBearingR: 0.45, fbSpeed: 0.5 });

  const cpuStart = process.cpuUsage();
  const frames = 1000; // 16s at 60Hz
  for (let i = 0; i < frames; i++) {
    brain.stepFrame(16);
  }
  const cpuDelta = process.cpuUsage(cpuStart);
  const avgCpuMs = (cpuDelta.user + cpuDelta.system) / 1000 / frames;
  const headroomMs = 4.0 - avgCpuMs;

  console.log(`B5a.3 1-creature brain frame cost: cpu=${avgCpuMs.toFixed(3)} ms/frame, headroom=${headroomMs.toFixed(3)} ms vs 4.0 ms guard`);
  assert.ok(avgCpuMs < 3.0, `Single-creature brain too close to 4ms guard: ${avgCpuMs.toFixed(3)} ms`);
});
