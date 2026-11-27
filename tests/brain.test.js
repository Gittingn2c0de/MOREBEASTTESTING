import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

import {
  BRAIN_FORMAT_VERSION,
  BRAIN_HEADER_BYTES,
  parseBrainBinary,
  parseBrainPackage,
} from '../core/brain/brainFormat.js';

const ASSETS_DIR = path.resolve('assets/brain');
const BIN_PATH = path.join(ASSETS_DIR, 'brain.bin');
const META_PATH = path.join(ASSETS_DIR, 'brain.meta.json');
const SHUFFLED_PATH = path.join(ASSETS_DIR, 'brain_shuffled.bin');
const BUILD_SCRIPT = path.resolve('tools/build_brain.py');

function readArrayBuffer(filePath) {
  const buf = fs.readFileSync(filePath);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}

function simulateJsLifBattery(graph, meta, steps = 120) {
  const n = graph.neuronCount;
  const { rowPtr, colIdx, weights } = graph;
  const params = meta.params || {};
  const dtMs = params.dtMs ?? 1.0;
  const tauM = params.tauMs ?? 20.0;
  const tauS = params.synTauMs ?? 6.0;
  const vRest = params.vRest ?? -65.0;
  const vReset = params.vReset ?? -65.0;
  const vThresh = params.vThresh ?? -50.0;
  const refracSteps = Math.max(1, Math.round((params.refractoryMs ?? 2.0) / dtMs));
  const inputGain = params.inputGain ?? 28.0;
  const synGain = params.synGain ?? 1.35;

  const decayV = Math.exp(-dtMs / tauM);
  const decayS = Math.exp(-dtMs / tauS);

  const inputs = meta.groups.inputs;
  const outputs = meta.groups.outputs;
  const stimuli = [
    ['silence', []],
    ...Object.keys(inputs).map((k) => [`only_${k}`, [k]]),
  ];

  const out = {};
  for (const [stimName, activeKeys] of stimuli) {
    const v = new Float64Array(n).fill(vRest);
    let syn = new Float64Array(n);
    let nextSyn = new Float64Array(n);
    const refrac = new Int32Array(n);
    const spikes = new Int32Array(n);

    const active = new Uint8Array(n);
    for (const k of activeKeys) {
      for (const idx of inputs[k]) active[idx] = 1;
    }

    for (let t = 0; t < steps; t++) {
      for (let i = 0; i < n; i++) nextSyn[i] = syn[i] * decayS;

      for (let u = 0; u < n; u++) {
        if (refrac[u] > 0) {
          refrac[u]--;
          v[u] = vReset;
          continue;
        }
        const iExt = active[u] ? inputGain : 0.0;
        const iSyn = syn[u] * synGain;
        const vNew = vRest + (v[u] - vRest) * decayV + (iExt + iSyn) * (1.0 - decayV);
        if (vNew >= vThresh) {
          v[u] = vReset;
          refrac[u] = refracSteps;
          spikes[u]++;
          for (let p = rowPtr[u]; p < rowPtr[u + 1]; p++) {
            nextSyn[colIdx[p]] += weights[p];
          }
        } else {
          v[u] = vNew;
        }
      }
      const tmp = syn;
      syn = nextSyn;
      nextSyn = tmp;
    }

    const simSec = (steps * dtMs) / 1000.0;
    const rates = {};
    for (const [outName, outIds] of Object.entries(outputs)) {
      let total = 0;
      for (const id of outIds) total += spikes[id];
      rates[outName] = total / (outIds.length * simSec);
    }
    out[stimName] = rates;
  }
  return out;
}

test('brainFormat parses brain.bin + brain.meta.json and satisfies size, E/I, and CSR invariants', () => {
  const binStat = fs.statSync(BIN_PATH);
  assert.ok(binStat.size < 15 * 1024 * 1024, `brain.bin exceeds 15 MB: ${binStat.size}`);
  assert.ok(binStat.size > BRAIN_HEADER_BYTES);

  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'));
  const pkg = parseBrainPackage(readArrayBuffer(BIN_PATH), meta);

  assert.equal(pkg.source, 'synthetic');
  assert.equal(pkg.graph.version, BRAIN_FORMAT_VERSION);
  assert.equal(pkg.graph.neuronCount, 6000);
  assert.ok(pkg.graph.edgeCount > 50000);

  // Verify signed E/I edge balance & no self-loops / strict per-row sorted colIdx
  let posEdges = 0;
  let negEdges = 0;
  const { neuronCount, rowPtr, colIdx, weights } = pkg.graph;
  for (let u = 0; u < neuronCount; u++) {
    let prevV = -1;
    for (let p = rowPtr[u]; p < rowPtr[u + 1]; p++) {
      const v = colIdx[p];
      assert.notEqual(v, u, `Self-loop detected at neuron ${u}`);
      assert.ok(v > prevV, `Unsorted or duplicate colIdx at neuron ${u}`);
      prevV = v;
      if (weights[p] > 0) posEdges++;
      else if (weights[p] < 0) negEdges++;
    }
  }
  assert.ok(posEdges > 0 && negEdges > 0, 'Expected both excitatory and inhibitory edges');

  // Verify inhibitory neuron annotation fraction (~15-25%)
  const inhibNeurons = meta.neurons.nt.filter((nt) => nt === 'GABA' || nt === 'glutamate').length;
  const inhibFrac = inhibNeurons / neuronCount;
  assert.ok(inhibFrac >= 0.14 && inhibFrac <= 0.25, `Unexpected inhib neuron fraction: ${inhibFrac}`);

  // Verify non-empty required input/output/feedback groups
  for (const k of ['obstacleL', 'obstacleR', 'food', 'threat']) {
    assert.ok(meta.groups.inputs[k].length >= 16, `Missing input group ${k}`);
  }
  for (const k of ['forward', 'turnL', 'turnR', 'stop']) {
    assert.ok(meta.groups.outputs[k].length >= 16, `Missing output group ${k}`);
  }
  for (const k of ['speedFb', 'turnFb', 'loadFb']) {
    assert.ok(meta.groups.feedback[k].length >= 16, `Missing feedback group ${k}`);
  }
});

test('brainFormat rejects invalid magic, truncated buffer, and mismatched metadata', () => {
  const raw = readArrayBuffer(BIN_PATH);
  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'));

  // Bad magic
  const badMagic = raw.slice(0);
  new Uint8Array(badMagic)[0] = 0x58;
  assert.throws(() => parseBrainBinary(badMagic), /Invalid brain\.bin magic/);

  // Truncated buffer
  assert.throws(() => parseBrainBinary(raw.slice(0, 100)), /size mismatch/);

  // Mismatched meta neuron count
  const badMeta = structuredClone(meta);
  badMeta.counts.neurons = meta.counts.neurons + 1;
  assert.throws(() => parseBrainPackage(raw, badMeta), /Meta neuron count/);

  // Out-of-range group index
  const badGroupMeta = structuredClone(meta);
  badGroupMeta.groups.outputs.forward = [meta.counts.neurons + 5];
  assert.throws(() => parseBrainPackage(raw, badGroupMeta), /out-of-range neuron index/);
});

test('brain_shuffled.bin preserves exact out-degrees, in-degrees, and outgoing weight sums while rewiring edges', () => {
  const intact = parseBrainBinary(readArrayBuffer(BIN_PATH));
  const shuffled = parseBrainBinary(readArrayBuffer(SHUFFLED_PATH));

  assert.equal(shuffled.neuronCount, intact.neuronCount);
  assert.equal(shuffled.edgeCount, intact.edgeCount);

  const n = intact.neuronCount;
  const inDegIntact = new Uint32Array(n);
  const inDegShuf = new Uint32Array(n);
  let totalWeightIntact = 0;
  let totalWeightShuf = 0;

  for (let u = 0; u < n; u++) {
    const outDegI = intact.rowPtr[u + 1] - intact.rowPtr[u];
    const outDegS = shuffled.rowPtr[u + 1] - shuffled.rowPtr[u];
    assert.equal(outDegS, outDegI, `Out-degree mismatch at neuron ${u}`);

    let rowSumI = 0;
    let prevVi = -1;
    for (let p = intact.rowPtr[u]; p < intact.rowPtr[u + 1]; p++) {
      const v = intact.colIdx[p];
      assert.ok(v > prevVi && v !== u);
      prevVi = v;
      inDegIntact[v]++;
      rowSumI += intact.weights[p];
    }

    let rowSumS = 0;
    let prevVs = -1;
    for (let p = shuffled.rowPtr[u]; p < shuffled.rowPtr[u + 1]; p++) {
      const v = shuffled.colIdx[p];
      assert.ok(v > prevVs && v !== u);
      prevVs = v;
      inDegShuf[v]++;
      rowSumS += shuffled.weights[p];
    }

    assert.ok(
      Math.abs(rowSumS - rowSumI) < 1e-2,
      `Outgoing weight sum mismatch at neuron ${u}: ${rowSumS} vs ${rowSumI}`
    );
    totalWeightIntact += rowSumI;
    totalWeightShuf += rowSumS;
  }

  for (let v = 0; v < n; v++) {
    assert.equal(inDegShuf[v], inDegIntact[v], `In-degree mismatch at neuron ${v}`);
  }
  assert.ok(Math.abs(totalWeightShuf - totalWeightIntact) < 1e-1);

  // Confirm substantial rewiring actually occurred
  let identicalPositions = 0;
  for (let e = 0; e < intact.edgeCount; e++) {
    if (intact.colIdx[e] === shuffled.colIdx[e]) identicalPositions++;
  }
  const sameFrac = identicalPositions / intact.edgeCount;
  assert.ok(sameFrac < 0.1, `Expected rewired edges, but ${(sameFrac * 100).toFixed(1)}% stayed identical`);
});

test('determinism: build_brain.py synthetic and shuffle produce byte-identical outputs for identical seeds', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'banc-brain-test-'));
  try {
    const dirA = path.join(tmpDir, 'a');
    const dirB = path.join(tmpDir, 'b');
    const dirDiff = path.join(tmpDir, 'diff');

    execFileSync('python3', [BUILD_SCRIPT, 'synthetic', '--out-dir', dirA, '--neurons', '1200', '--seed', '1337']);
    execFileSync('python3', [BUILD_SCRIPT, 'synthetic', '--out-dir', dirB, '--neurons', '1200', '--seed', '1337']);
    execFileSync('python3', [BUILD_SCRIPT, 'synthetic', '--out-dir', dirDiff, '--neurons', '1200', '--seed', '7331']);

    assert.equal(
      Buffer.compare(fs.readFileSync(path.join(dirA, 'brain.bin')), fs.readFileSync(path.join(dirB, 'brain.bin'))),
      0
    );
    assert.equal(
      fs.readFileSync(path.join(dirA, 'brain.meta.json'), 'utf-8'),
      fs.readFileSync(path.join(dirB, 'brain.meta.json'), 'utf-8')
    );
    assert.notEqual(
      Buffer.compare(fs.readFileSync(path.join(dirA, 'brain.bin')), fs.readFileSync(path.join(dirDiff, 'brain.bin'))),
      0
    );

    const shufA = path.join(dirA, 'shuf.bin');
    const shufB = path.join(dirB, 'shuf.bin');
    execFileSync('python3', [
      BUILD_SCRIPT,
      'shuffle',
      '--input-bin',
      path.join(dirA, 'brain.bin'),
      '--output-bin',
      shufA,
      '--seed',
      '555',
    ]);
    execFileSync('python3', [
      BUILD_SCRIPT,
      'shuffle',
      '--input-bin',
      path.join(dirB, 'brain.bin'),
      '--output-bin',
      shufB,
      '--seed',
      '555',
    ]);
    assert.equal(Buffer.compare(fs.readFileSync(shufA), fs.readFileSync(shufB)), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('JS LIF simulation on parsed brain.bin drives selective directional responses that collapse under shuffling', () => {
  const meta = JSON.parse(fs.readFileSync(META_PATH, 'utf-8'));
  const intactPkg = parseBrainPackage(readArrayBuffer(BIN_PATH), meta);
  const shuffledGraph = parseBrainBinary(readArrayBuffer(SHUFFLED_PATH));

  const intactRates = simulateJsLifBattery(intactPkg.graph, meta, 120);
  const shufRates = simulateJsLifBattery(shuffledGraph, meta, 120);

  // Intact network checks
  assert.equal(intactRates.silence.forward, 0);
  assert.equal(intactRates.silence.turnL, 0);
  assert.equal(intactRates.silence.turnR, 0);
  assert.equal(intactRates.silence.stop, 0);

  assert.ok(intactRates.only_obstacleL.turnR > intactRates.only_obstacleL.turnL + 100);
  assert.ok(intactRates.only_obstacleR.turnL > intactRates.only_obstacleR.turnR + 100);
  assert.ok(intactRates.only_food.forward > intactRates.only_food.stop + 100);
  assert.ok(intactRates.only_threat.stop > intactRates.only_threat.forward + 100);

  // Shuffled control loses directional & motivational selectivity (smears across all outputs)
  assert.ok(
    Math.abs(shufRates.only_obstacleL.turnR - shufRates.only_obstacleL.turnL) < 25,
    'Shuffled brain retained strong left/right selectivity unexpectedly'
  );
  assert.ok(shufRates.only_obstacleL.forward > 50, 'Expected shuffled activity to leak to forward');
  assert.ok(shufRates.only_food.stop > 50, 'Expected shuffled activity to leak to stop');
});
