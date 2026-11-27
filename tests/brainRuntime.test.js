import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { parseBrainBinary, parseBrainPackage } from '../core/brain/brainFormat.js';
import { createBrainRuntime } from '../core/brain/lif.js';

const BIN_PATH = path.resolve('assets/brain/brain.bin');
const META_PATH = path.resolve('assets/brain/brain.meta.json');
const SHUFFLED_PATH = path.resolve('assets/brain/brain_shuffled.bin');

function loadAssets() {
  const binBuf = fs.readFileSync(BIN_PATH);
  const shufBuf = fs.readFileSync(SHUFFLED_PATH);
  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf8'));
  const pkg = parseBrainPackage(binBuf.buffer.slice(binBuf.byteOffset, binBuf.byteOffset + binBuf.byteLength), meta);
  const shuffledGraph = parseBrainBinary(
    shufBuf.buffer.slice(shufBuf.byteOffset, shufBuf.byteOffset + shufBuf.byteLength)
  );
  return { pkg, shuffledGraph };
}

test('determinism: identical seeds and inputs produce identical spike counts and outputs; different seeds differ', () => {
  const { pkg } = loadAssets();
  const rtA = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });
  const rtB = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });
  const rtDiff = createBrainRuntime(pkg, { creatureCount: 3, seed: '99999' });

  const inputs = { obstacleL: 0.45, goalBearingR: 0.25 };
  rtA.setInputs(0, inputs);
  rtB.setInputs(0, inputs);
  rtDiff.setInputs(0, inputs);

  rtA.stepSubsteps(300);
  rtB.stepSubsteps(300);
  rtDiff.stepSubsteps(300);

  const outA = rtA.getOutputs(0);
  const outB = rtB.getOutputs(0);
  const outDiff = rtDiff.getOutputs(0);

  assert.equal(outA.totalSpikes, outB.totalSpikes);
  assert.equal(outA.speed, outB.speed);
  assert.equal(outA.turnRate, outB.turnRate);
  assert.deepEqual(outA.rates, outB.rates);

  // Different seed produces different noisy spike count (or noise-free resets match)
  assert.notEqual(outA.totalSpikes, outDiff.totalSpikes);

  // setNoise(0) makes different seeds converge deterministically to identical zero-noise trajectories
  rtA.reset('111');
  rtDiff.reset('222');
  rtA.setNoise(0);
  rtDiff.setNoise(0);
  rtA.setInputs(0, { goalBearingL: 0.8 });
  rtDiff.setInputs(0, { goalBearingL: 0.8 });
  rtA.stepSubsteps(200);
  rtDiff.stepSubsteps(200);
  assert.equal(rtA.getOutputs(0).totalSpikes, rtDiff.getOutputs(0).totalSpikes);
});

test('silence baseline: resting network fires under a few Hz without seizing or stopping falsely', () => {
  const { pkg } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });

  rt.stepSubsteps(600);
  const out = rt.getOutputs(0);

  assert.ok(out.rates.networkHz > 0.1, `Resting rate too dead: ${out.rates.networkHz} Hz`);
  assert.ok(out.rates.networkHz < 5.0, `Resting rate seizing (> 5 Hz): ${out.rates.networkHz} Hz`);
  assert.equal(out.stop, false, 'Resting state should not trigger stop');
  assert.ok(Math.abs(out.turnRate) < 0.25, `Resting turnRate drifted: ${out.turnRate}`);
  assert.ok(out.speed < 0.4, `Resting speed too high: ${out.speed}`);
});

test('sensorimotor mapping: obstacleL -> right turn, obstacleR -> left turn, goalBearingL -> left turn, symmetric -> near-zero', () => {
  const { pkg } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });

  // obstacleL only -> turnRate < 0 (right-turning)
  rt.reset('41827');
  rt.setInputs(0, { obstacleL: 1.0 });
  rt.stepSubsteps(300);
  const obsL = rt.getOutputs(0);
  assert.ok(obsL.turnRate < -0.5, `Expected right turn (< -0.5) on obstacleL, got ${obsL.turnRate}`);

  // obstacleR only -> turnRate > 0 (left-turning)
  rt.reset('41827');
  rt.setInputs(0, { obstacleR: 1.0 });
  rt.stepSubsteps(300);
  const obsR = rt.getOutputs(0);
  assert.ok(obsR.turnRate > 0.5, `Expected left turn (> 0.5) on obstacleR, got ${obsR.turnRate}`);

  // goalBearingL only -> turnRate > 0 (turns toward left) + forward speed
  rt.reset('41827');
  rt.setInputs(0, { goalBearingL: 1.0 });
  rt.stepSubsteps(300);
  const goalL = rt.getOutputs(0);
  assert.ok(goalL.turnRate > 0.5, `Expected left turn (> 0.5) on goalBearingL, got ${goalL.turnRate}`);
  assert.ok(goalL.speed > 1.0, `Expected forward speed (> 1.0) on goalBearingL, got ${goalL.speed}`);

  // symmetric obstacleL + obstacleR -> near-zero net turn
  rt.reset('41827');
  rt.setInputs(0, { obstacleL: 1.0, obstacleR: 1.0 });
  rt.stepSubsteps(300);
  const sym = rt.getOutputs(0);
  assert.ok(Math.abs(sym.turnRate) < 0.65, `Expected near-zero net turn on symmetric obstacles, got ${sym.turnRate}`);
});

test('B5a calibration: resting drift is 0 and obstacleL 0.2 / 0.5 / 0.9 produces strictly graded, unsaturated turn rates', () => {
  const { pkg } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 1, seed: '41827' });

  // Zero-bias at silence (deadband suppresses spontaneous resting drift)
  rt.reset('41827');
  rt.setInputs(0, {});
  rt.stepSubsteps(600);
  const rest = rt.getOutputs(0);
  assert.ok(Math.abs(rest.speed) < 0.005, `Expected ~0 resting speed drift, got ${rest.speed}`);
  assert.ok(Math.abs(rest.turnRate) < 0.005, `Expected ~0 resting turnRate drift, got ${rest.turnRate}`);

  const levels = [0.2, 0.5, 0.9];
  const results = [];
  for (const level of levels) {
    rt.reset('41827');
    rt.setInputs(0, { obstacleL: level, goalBearingL: 0.4, goalBearingR: 0.4 });
    rt.stepSubsteps(350);
    results.push({ level, ...rt.getOutputs(0) });
  }

  for (const r of results) {
    assert.ok(r.turnRate < -0.15, `Expected right turn for obstacleL=${r.level}, got ${r.turnRate}`);
    assert.ok(
      Math.abs(r.turnRate) < 1.9,
      `Expected unsaturated turnRate (< 1.9 rad/s) for obstacleL=${r.level}, got ${r.turnRate}`
    );
  }

  const mags = results.map((r) => Math.abs(r.turnRate));
  assert.ok(
    mags[0] < mags[1] - 0.15 && mags[1] < mags[2] - 0.1,
    `Expected strictly increasing graded turn magnitudes across [0.2, 0.5, 0.9], got ${mags.map((m) => m.toFixed(3)).join(', ')}`
  );
  console.log(
    'B5a graded calibration (obstacleL 0.2/0.5/0.9):',
    results.map((r) => `${r.level}->turn=${r.turnRate.toFixed(3)} (turnR=${r.rates.turnR.toFixed(1)}Hz)`).join(' | ')
  );
});

test('lesion control: silencing forward group sharply reduces speed', () => {
  const { pkg } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });

  rt.setInputs(0, { food: 1.0 });
  rt.stepSubsteps(300);
  const before = rt.getOutputs(0);

  const applied = rt.lesion('forward', true);
  assert.equal(applied, true);
  rt.stepSubsteps(300);
  const after = rt.getOutputs(0);

  const pctDrop = ((before.speed - after.speed) / before.speed) * 100;
  assert.equal(after.rates.forward, 0, 'Lesioned forward group must fire at 0 Hz');
  assert.ok(pctDrop > 65, `Expected >65% speed reduction after forward lesion, got ${pctDrop.toFixed(1)}%`);
});

test('shuffle control: brain_shuffled.bin destroys directional and motivational selectivity', () => {
  const { pkg, shuffledGraph } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827', shuffledGraph });

  rt.useShuffled(true);

  rt.reset('41827');
  rt.setInputs(0, { obstacleL: 1.0 });
  rt.stepSubsteps(300);
  const shufObsL = rt.getOutputs(0);

  rt.reset('41827');
  rt.setInputs(0, { obstacleR: 1.0 });
  rt.stepSubsteps(300);
  const shufObsR = rt.getOutputs(0);

  rt.reset('41827');
  rt.setInputs(0, { goalBearingL: 1.0 });
  rt.stepSubsteps(300);
  const shufGoalL = rt.getOutputs(0);

  assert.ok(Math.abs(shufObsL.turnRate) < 0.25, `Shuffled obstacleL kept lateral steering: ${shufObsL.turnRate}`);
  assert.ok(Math.abs(shufObsR.turnRate) < 0.25, `Shuffled obstacleR kept lateral steering: ${shufObsR.turnRate}`);
  assert.ok(Math.abs(shufGoalL.turnRate) < 0.25, `Shuffled goalBearingL kept lateral steering: ${shufGoalL.turnRate}`);
});

test('stability (60 s), freeze, creature independence, 5 s raster ring, and frame budget', () => {
  const { pkg } = loadAssets();
  const rt = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827' });

  // Reference baseline for creature 0 over 1000 ms
  rt.setInputs(0, { goalBearingL: 0.4 });
  rt.stepSubsteps(1000);
  const c0Isolated = rt.getOutputs(0);

  // Repeat with creature 1 strongly stimulated — creature 0 must be bit-identical
  rt.reset('41827');
  rt.setInputs(0, { goalBearingL: 0.4 });
  rt.setInputs(1, { threat: 1.0, obstacleL: 1.0 });
  rt.stepSubsteps(1000);
  const c0WithNeighbor = rt.getOutputs(0);
  assert.equal(c0WithNeighbor.totalSpikes, c0Isolated.totalSpikes);
  assert.equal(c0WithNeighbor.speed, c0Isolated.speed);
  assert.equal(c0WithNeighbor.turnRate, c0Isolated.turnRate);

  // Freeze stops stepping cleanly
  const snapBeforeFreeze = rt.getSnapshot();
  rt.freeze(true);
  rt.stepFrame(16);
  assert.equal(rt.getSnapshot().simTimeMs, snapBeforeFreeze.simTimeMs);
  rt.freeze(false);

  // Run 60 seconds (3,750 frames at 16 ms = 60,000 ms simulated) at resting baseline
  const rt60 = createBrainRuntime(pkg, { creatureCount: 3, seed: '41827', budgetMs: 6.5 });
  const cpuStart = process.cpuUsage();
  const t0 = performance.now();
  const frames = 3750;
  for (let f = 0; f < frames; f++) {
    const snap = rt60.stepFrame(16);
    if (f % 250 === 0) {
      for (const c of snap.creatures) {
        assert.ok(Number.isFinite(c.speed), 'NaN/Inf speed');
        assert.ok(Number.isFinite(c.turnRate), 'NaN/Inf turnRate');
        assert.ok(Number.isFinite(c.rates.networkHz), 'NaN/Inf networkHz');
        assert.ok(c.rates.networkHz < 5.0, `60s stability resting rate exceeded 5 Hz: ${c.rates.networkHz}`);
      }
    }
  }
  const avgWallMs = (performance.now() - t0) / frames;
  const cpuDelta = process.cpuUsage(cpuStart);
  const avgCpuMs = (cpuDelta.user + cpuDelta.system) / 1000 / frames;
  const finalSnap = rt60.getSnapshot();
  assert.ok(finalSnap.simTimeMs >= 50000, `Expected near 60s simulated time, got ${finalSnap.simTimeMs}`);

  // Raster returns events from the last 5 seconds only
  const raster = rt60.getRaster(0, 5000);
  assert.ok(raster.times.length > 0, 'Expected spikes in 5s raster ring');
  for (let i = 0; i < raster.times.length; i++) {
    assert.ok(raster.times[i] >= raster.startMs && raster.times[i] <= raster.endMs);
  }
  // Calibrate host vCPU throughput via a fixed numeric reference loop (~20.0 ms on nominal uncontended host = 1.0x)
  const refStart = process.cpuUsage();
  let refAcc = 0;
  for (let i = 0; i < 600000; i++) {
    refAcc += (i & 255) * 0.001 - 0.125;
  }
  const refCpu = process.cpuUsage(refStart);
  const refMs = Math.max(1.0, (refCpu.user + refCpu.system) / 1000);
  const hostScale = Math.min(2.0, Math.max(1.0, refMs / 20.0));
  const scaledCpuBudgetMs = Math.max(6.0, 6.0 * hostScale);

  assert.ok(
    Number.isFinite(refAcc) && avgCpuMs < scaledCpuBudgetMs,
    `Unexpectedly slow 3-creature 16ms frame CPU time: ${avgCpuMs.toFixed(3)} ms (wall=${avgWallMs.toFixed(3)} ms, budget=${scaledCpuBudgetMs.toFixed(2)} ms @ hostScale=${hostScale.toFixed(2)}x)`
  );
  assert.ok(
    avgWallMs < 15.0 * hostScale,
    `3-creature 16ms frame wall time exceeded guard: ${avgWallMs.toFixed(3)} ms (cpu=${avgCpuMs.toFixed(3)} ms, hostScale=${hostScale.toFixed(2)}x)`
  );
  console.log(
    `3-creature 60s runtime perf: cpu=${avgCpuMs.toFixed(3)} ms/frame, wall=${avgWallMs.toFixed(3)} ms/frame (hostScale=${hostScale.toFixed(2)}x, budget=${scaledCpuBudgetMs.toFixed(2)} ms)`
  );
});
