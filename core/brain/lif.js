// Engine-agnostic multi-creature Leaky Integrate-and-Fire (LIF) brain runtime.
// Follows Shiu et al. (Nature 2024) Drosophila whole-brain LIF equations and parameters.
// Zero Three.js and zero DOM dependencies; runs in Node, main thread, or Web Workers.

export const SHIU_2024_DEFAULTS = Object.freeze({
  model: 'Shiu2024-LIF',
  dtMs: 1.0,
  tauMs: 20.0,
  vRest: -52.0,
  vReset: -52.0,
  vThresh: -45.0,
  refractoryMs: 2.2,
  synTauMs: 5.0,
  synDelayMs: 1.8,
  wSynMv: 0.275,
  synGain: 0.275,
  inputGain: 24.0,
  noiseMeanMv: 1.6,
  noiseStdMv: 11.4,
  rateWindowMs: 150.0,
  outputSmoothTauMs: 60.0,
  speedMax: 1.6,
  turnMax: 2.0,
  speedGain: 0.16,
  speedRestOffsetHz: 8.0,
  turnEpsHz: 1.0,
  turnActivityHalfHz: 14.0,
  stopRatioK: 1.35,
  stopMinHz: 45.0,
});

/**
 * B5a sensorimotor calibration gains (documented overrides over raw meta.params):
 * - inputGain 15.0: prevents 333 Hz refractory saturation below 0.5 stimulus so turnR/turnL scale smoothly across 0.2/0.5/0.9.
 * - turnDeadbandHz 16.0 & speedDeadbandHz 10.0: zero out resting noise drift (0.000 speed / 0.000 turnRate at silence).
 * - turnDiffScaleHz 215.0 & turnCoactDampHz 65.0: graded tanh response over (lRate - rRate) attenuated when both turn groups coactivate (symmetric obstacles / shuffled control).
 * - speedScaleHz 115.0: continuous tanh ramp above speedDeadbandHz with zero discontinuity at takeoff.
 */
export const B5A_CALIBRATION = Object.freeze({
  inputGain: 15.0,
  speedDeadbandHz: 10.0,
  speedScaleHz: 115.0,
  turnDeadbandHz: 16.0,
  turnDiffScaleHz: 215.0,
  turnCoactDampHz: 65.0,
});

export const SENSOR_CHANNELS = Object.freeze([
  'obstacleL',
  'obstacleR',
  'obstacleFront',
  'slopeAhead',
  'waterNear',
  'goalBearingL',
  'goalBearingR',
  'goalProximity',
  'fbSpeed',
  'fbTurn',
  'fbStance',
]);

export const OUTPUT_GROUPS = Object.freeze(['forward', 'turnL', 'turnR', 'stop']);

// Fast zero-mean unit-variance symmetric noise factor: sqrt(6) / 65535
const TRI_NOISE_SCALE = Math.sqrt(6) / 65535.0;

function hashSeedUint32(seed) {
  let h = 2166136261 >>> 0;
  const str = String(seed ?? '41827');
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return (h >>> 0) || 1;
}

function clamp01(x) {
  if (!Number.isFinite(x)) return 0;
  return x < 0 ? 0 : x > 1 ? 1 : x;
}

function sigmoid(x) {
  if (x >= 20) return 1;
  if (x <= -20) return 0;
  return 1 / (1 + Math.exp(-x));
}

function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/**
 * Resolve B4 input/feedback channels to concrete neuron index arrays in meta.groups,
 * with fallback mappings when running a real BANC-reduced file that only defines core groups.
 */
function buildChannelMapping(meta) {
  const inputs = meta?.groups?.inputs || {};
  const feedback = meta?.groups?.feedback || {};
  const outputs = meta?.groups?.outputs || {};

  const map = new Map();
  const addTarget = (channelName, groupIndices, scale) => {
    if (!Array.isArray(groupIndices) || groupIndices.length === 0) return;
    if (!map.has(channelName)) map.set(channelName, []);
    map.get(channelName).push({ indices: Int32Array.from(groupIndices), scale });
  };

  // Direct groups if present
  for (const ch of SENSOR_CHANNELS) {
    if (Array.isArray(inputs[ch]) && inputs[ch].length > 0) {
      addTarget(ch, inputs[ch], 1.0);
    } else if (Array.isArray(feedback[ch]) && feedback[ch].length > 0) {
      addTarget(ch, feedback[ch], 1.0);
    }
  }
  // Legacy aliases (for BANC-reduced compatibility & tests)
  if (Array.isArray(inputs.food)) addTarget('food', inputs.food, 1.0);
  if (Array.isArray(inputs.threat)) addTarget('threat', inputs.threat, 1.0);

  // Fallbacks when a reduced BANC file uses base groups {obstacleL, obstacleR, food, threat, speedFb, turnFb, loadFb}
  if (!map.has('obstacleFront')) {
    if (inputs.obstacleL && inputs.obstacleR) {
      addTarget('obstacleFront', inputs.obstacleL, 0.55);
      addTarget('obstacleFront', inputs.obstacleR, 0.55);
    }
    if (inputs.threat) addTarget('obstacleFront', inputs.threat, 0.45);
  }
  if (!map.has('slopeAhead') && inputs.threat) {
    addTarget('slopeAhead', inputs.threat, 0.7);
  }
  if (!map.has('waterNear') && inputs.threat) {
    addTarget('waterNear', inputs.threat, 0.9);
  }
  if (!map.has('goalBearingL') && inputs.food) {
    addTarget('goalBearingL', inputs.food, 0.65);
  }
  if (!map.has('goalBearingR') && inputs.food) {
    addTarget('goalBearingR', inputs.food, 0.65);
  }
  if (!map.has('goalProximity') && inputs.threat) {
    addTarget('goalProximity', inputs.threat, 0.35);
  }
  if (!map.has('fbSpeed') && feedback.speedFb) {
    addTarget('fbSpeed', feedback.speedFb, 1.0);
  }
  if (!map.has('fbTurn') && feedback.turnFb) {
    addTarget('fbTurn', feedback.turnFb, 1.0);
  }
  if (!map.has('fbStance') && feedback.loadFb) {
    addTarget('fbStance', feedback.loadFb, 1.0);
  }

  // Output group index arrays & reverse lookup for O(1) spike counting
  const outputIndices = {};
  for (const name of OUTPUT_GROUPS) {
    outputIndices[name] = Int32Array.from(outputs[name] || []);
  }

  // Named groups dictionary for lesion() and telemetry
  const allNamedGroups = {};
  for (const [k, v] of Object.entries(inputs)) {
    if (Array.isArray(v)) allNamedGroups[k] = Int32Array.from(v);
  }
  for (const [k, v] of Object.entries(feedback)) {
    if (Array.isArray(v)) allNamedGroups[k] = Int32Array.from(v);
  }
  for (const [k, v] of Object.entries(outputs)) {
    if (Array.isArray(v)) allNamedGroups[k] = Int32Array.from(v);
  }

  return { channelTargets: map, outputIndices, allNamedGroups };
}

export function createBrainRuntime(brainPackage, options = {}) {
  if (!brainPackage || !brainPackage.graph || !brainPackage.meta) {
    throw new Error('createBrainRuntime requires a parsed { graph, meta } brain package');
  }

  const intactGraph = brainPackage.graph;
  let shuffledGraph = options.shuffledGraph || null;
  let activeGraph = intactGraph;
  let usingShuffled = false;

  const meta = brainPackage.meta;
  const params = {
    ...SHIU_2024_DEFAULTS,
    ...(meta.params || {}),
    ...(options.preserveLegacyCalibration ? {} : B5A_CALIBRATION),
    ...(options.params || {}),
  };

  const neuronCount = intactGraph.neuronCount;
  const creatureCount = Math.max(1, Math.floor(options.creatureCount ?? 3));
  const rasterCapacity = Math.max(2048, Math.floor(options.rasterCapacity ?? 32768));

  const dtMs = params.dtMs;
  const decayV = Math.exp(-dtMs / params.tauMs);
  const oneMinusDecayV = 1.0 - decayV;
  const cRestTerm = params.vRest * oneMinusDecayV;
  const decayS = Math.exp(-dtMs / params.synTauMs);
  const vRest = params.vRest;
  const vReset = params.vReset;
  const vThresh = params.vThresh;
  const refracSteps = Math.max(1, Math.round(params.refractoryMs / dtMs));
  const synGain = params.synGain ?? params.wSynMv ?? 0.275;
  const inputGain = params.inputGain ?? 24.0;
  const noiseMeanMv = params.noiseMeanMv ?? 1.6;
  const noiseStdMv = params.noiseStdMv ?? 11.4;

  const scaledWeightCache = new WeakMap();
  function getScaledWeights(graph) {
    if (!graph) return null;
    let cached = scaledWeightCache.get(graph);
    if (!cached) {
      const w = graph.weights;
      const factor = synGain * oneMinusDecayV;
      cached = new Float32Array(w.length);
      for (let i = 0; i < w.length; i++) {
        cached[i] = w[i] * factor;
      }
      scaledWeightCache.set(graph, cached);
    }
    return cached;
  }
  let activeScaledWeights = getScaledWeights(activeGraph);

  // Power-of-2 raster capacity so ring wrap uses fast bitwise mask
  const reqCap = Math.max(2048, Math.floor(options.rasterCapacity ?? 32768));
  let pow2Cap = 2048;
  while (pow2Cap < reqCap) pow2Cap <<= 1;
  const rasterCapPow2 = pow2Cap;
  const rasterMask = rasterCapPow2 - 1;

  const delaySteps = Math.max(1, Math.round((params.synDelayMs ?? 1.8) / dtMs));
  const delaySlots = delaySteps + 1;

  const rateWindowSteps = Math.max(10, Math.round((params.rateWindowMs ?? 150) / dtMs));
  const outputSmoothAlpha = 1.0 - Math.exp(-dtMs / (params.outputSmoothTauMs ?? 60.0));
  const maxCatchupMs = Math.max(dtMs, options.maxCatchupMs ?? 50.0);
  const budgetMs = options.budgetMs ?? 3.8;

  const { channelTargets, outputIndices, allNamedGroups } = buildChannelMapping(meta);

  // Per-neuron output-group bitmask (bit 0: forward, 1: turnL, 2: turnR, 3: stop)
  const neuronOutMask = new Uint8Array(neuronCount);
  const outGroupSizes = new Int32Array(OUTPUT_GROUPS.length);
  for (let gIdx = 0; gIdx < OUTPUT_GROUPS.length; gIdx++) {
    const ids = outputIndices[OUTPUT_GROUPS[gIdx]];
    outGroupSizes[gIdx] = ids.length;
    const bit = 1 << gIdx;
    for (let i = 0; i < ids.length; i++) {
      neuronOutMask[ids[i]] |= bit;
    }
  }

  // Lesion mask (shared across creatures so experimental group lesions apply cleanly)
  const lesionedMask = new Uint8Array(neuronCount);
  const lesionedGroupSet = new Set();

  let baseSeed = options.seed ?? 41827;
  let noiseScale = options.noiseScale ?? 1.0;
  let frozen = false;
  let simTimeMs = 0;
  let accumulatorMs = 0;
  let lastLoadMs = 0;
  let lastSubsteps = 0;
  let lastDegraded = false;

  const creatures = [];

  function initCreature(id) {
    const gDelay = new Array(delaySlots);
    for (let s = 0; s < delaySlots; s++) {
      gDelay[s] = new Float32Array(neuronCount);
    }
    return {
      id,
      v: new Float32Array(neuronCount).fill(vRest),
      g: new Float32Array(neuronCount),
      gDelay,
      refracSteps: new Uint8Array(neuronCount),
      iExt: new Float32Array(neuronCount),
      sensors: Object.fromEntries(SENSOR_CHANNELS.map((c) => [c, 0])),
      rngState: hashSeedUint32(`${baseSeed}:creature:${id}`),
      // 150 ms sliding window ring buffers per output group
      outWindowRings: OUTPUT_GROUPS.map(() => new Uint16Array(rateWindowSteps)),
      outWindowSums: new Int32Array(OUTPUT_GROUPS.length),
      outWindowCursor: 0,
      netWindowRing: new Uint32Array(rateWindowSteps),
      netWindowSum: 0,
      totalSpikes: 0,
      // 5 s raster ring buffer
      rasterTimesMs: new Int32Array(rasterCapPow2),
      rasterNeurons: new Uint32Array(rasterCapPow2),
      rasterWritePos: 0,
      rasterCount: 0,
      // Smoothed command outputs
      speed: 0,
      turnRate: 0,
      stop: false,
      rates: { forward: 0, turnL: 0, turnR: 0, stop: 0, networkHz: 0 },
    };
  }

  for (let i = 0; i < creatureCount; i++) {
    creatures.push(initCreature(i));
  }

  function rebuildLesionMask() {
    lesionedMask.fill(0);
    for (const grp of lesionedGroupSet) {
      const ids = allNamedGroups[grp];
      if (!ids) continue;
      for (let i = 0; i < ids.length; i++) {
        lesionedMask[ids[i]] = 1;
      }
    }
  }

  function recomputeExternalCurrent(creature) {
    creature.iExt.fill(0);
    const gainScaled = inputGain * oneMinusDecayV;
    for (const [chName, rawVal] of Object.entries(creature.sensors)) {
      if (rawVal <= 0) continue;
      const targets = channelTargets.get(chName);
      if (!targets) continue;
      for (let t = 0; t < targets.length; t++) {
        const { indices, scale } = targets[t];
        const current = rawVal * scale * gainScaled;
        for (let i = 0; i < indices.length; i++) {
          creature.iExt[indices[i]] += current;
        }
      }
    }
  }

  function stepCreature1Ms(c, delaySlotWrite, delaySlotRead, stepTimeMs) {
    const v = c.v;
    const g = c.g;
    const gRead = c.gDelay[delaySlotRead];
    const gWrite = c.gDelay[delaySlotWrite];
    const refrac = c.refracSteps;
    const iExt = c.iExt;
    const rowPtr = activeGraph.rowPtr;
    const colIdx = activeGraph.colIdx;
    const scaledWeights = activeScaledWeights;
    const hasLesions = lesionedGroupSet.size > 0;

    // Clear oldest ring slot before accumulating this 1 ms step's spikes
    const wCur = c.outWindowCursor;
    const outRing0 = c.outWindowRings[0];
    const outRing1 = c.outWindowRings[1];
    const outRing2 = c.outWindowRings[2];
    const outRing3 = c.outWindowRings[3];
    const outSums = c.outWindowSums;
    c.netWindowSum -= c.netWindowRing[wCur];
    c.netWindowRing[wCur] = 0;
    outSums[0] -= outRing0[wCur];
    outRing0[wCur] = 0;
    outSums[1] -= outRing1[wCur];
    outRing1[wCur] = 0;
    outSums[2] -= outRing2[wCur];
    outRing2[wCur] = 0;
    outSums[3] -= outRing3[wCur];
    outRing3[wCur] = 0;

    let rng = c.rngState | 0;
    const hasNoise = noiseScale > 0;
    const cBase = cRestTerm + (hasNoise ? noiseMeanMv * noiseScale * oneMinusDecayV : 0);
    const stdNoiseScaled = hasNoise ? noiseStdMv * noiseScale * TRI_NOISE_SCALE * oneMinusDecayV : 0;

    let stepNetSpikes = 0;
    let outSpk0 = 0;
    let outSpk1 = 0;
    let outSpk2 = 0;
    let outSpk3 = 0;

    for (let u = 0; u < neuronCount; u++) {
      const gCur = g[u] * decayS + gRead[u];

      if (hasLesions && lesionedMask[u]) {
        v[u] = vReset;
        g[u] = 0;
        refrac[u] = 0;
        continue;
      }

      const rSteps = refrac[u];
      if (rSteps > 0) {
        refrac[u] = rSteps - 1;
        v[u] = vReset;
        g[u] = gCur;
        continue;
      }

      let vNew = cBase + v[u] * decayV + iExt[u] + gCur;
      if (hasNoise) {
        rng ^= rng << 13;
        rng ^= rng >>> 17;
        rng ^= rng << 5;
        vNew += stdNoiseScaled * ((rng & 0xffff) - (rng >>> 16));
      }
      if (vNew >= vThresh) {
        v[u] = vReset;
        g[u] = 0;
        refrac[u] = refracSteps;
        stepNetSpikes++;

        const mask = neuronOutMask[u];
        if (mask !== 0) {
          if (mask & 1) outSpk0++;
          if (mask & 2) outSpk1++;
          if (mask & 4) outSpk2++;
          if (mask & 8) outSpk3++;
        }

        // Record into 5 s circular raster ring
        const rPos = c.rasterWritePos;
        c.rasterTimesMs[rPos] = stepTimeMs;
        c.rasterNeurons[rPos] = u;
        c.rasterWritePos = (rPos + 1) & rasterMask;
        if (c.rasterCount < rasterCapPow2) c.rasterCount++;

        // Propagate sparse CSR outgoing spikes into delayed buffer
        const pStart = rowPtr[u];
        const pEnd = rowPtr[u + 1];
        for (let p = pStart; p < pEnd; p++) {
          gWrite[colIdx[p]] += scaledWeights[p];
        }
      } else {
        v[u] = vNew;
        g[u] = gCur;
      }
    }

    gRead.fill(0);

    c.rngState = rng >>> 0;
    c.totalSpikes += stepNetSpikes;

    c.netWindowRing[wCur] = stepNetSpikes;
    c.netWindowSum += stepNetSpikes;

    outRing0[wCur] = outSpk0;
    outRing1[wCur] = outSpk1;
    outRing2[wCur] = outSpk2;
    outRing3[wCur] = outSpk3;
    outSums[0] += outSpk0;
    outSums[1] += outSpk1;
    outSums[2] += outSpk2;
    outSums[3] += outSpk3;
    c.outWindowCursor = (wCur + 1) % rateWindowSteps;

    // Update sliding-window firing rates (Hz) and low-pass smoothed motor commands
    const windowSec = (rateWindowSteps * dtMs) / 1000.0;
    const fRate = outGroupSizes[0] > 0 ? c.outWindowSums[0] / (outGroupSizes[0] * windowSec) : 0;
    const lRate = outGroupSizes[1] > 0 ? c.outWindowSums[1] / (outGroupSizes[1] * windowSec) : 0;
    const rRate = outGroupSizes[2] > 0 ? c.outWindowSums[2] / (outGroupSizes[2] * windowSec) : 0;
    const sRate = outGroupSizes[3] > 0 ? c.outWindowSums[3] / (outGroupSizes[3] * windowSec) : 0;
    const netHz = c.netWindowSum / (neuronCount * windowSec);

    c.rates.forward = fRate;
    c.rates.turnL = lRate;
    c.rates.turnR = rRate;
    c.rates.stop = sRate;
    c.rates.networkHz = netHz;

    const netFwdHz = fRate - sRate;
    const speedDeadband = params.speedDeadbandHz ?? 10.0;
    const speedRaw =
      netFwdHz > speedDeadband
        ? params.speedMax * Math.tanh((netFwdHz - speedDeadband) / (params.speedScaleHz ?? 115.0))
        : 0;

    const turnDiff = lRate - rRate;
    const absTurnDiff = Math.abs(turnDiff);
    const turnDeadband = params.turnDeadbandHz ?? 16.0;
    const effTurnDiff = absTurnDiff > turnDeadband ? Math.sign(turnDiff) * (absTurnDiff - turnDeadband) : 0;
    const coactDamp = 1.0 + Math.min(lRate, rRate) / (params.turnCoactDampHz ?? 65.0);
    const turnRaw =
      effTurnDiff !== 0
        ? params.turnMax * Math.tanh(effTurnDiff / ((params.turnDiffScaleHz ?? 215.0) * coactDamp))
        : 0;

    c.speed += outputSmoothAlpha * (speedRaw - c.speed);
    c.turnRate += outputSmoothAlpha * (turnRaw - c.turnRate);
    c.stop = sRate > Math.max(params.stopMinHz ?? 45.0, fRate * (params.stopRatioK ?? 1.35));
  }

  function advanceOneSubstep() {
    const readSlot = simTimeMs % delaySlots;
    const writeSlot = (simTimeMs + delaySteps) % delaySlots;
    simTimeMs += 1;
    for (let i = 0; i < creatureCount; i++) {
      stepCreature1Ms(creatures[i], writeSlot, readSlot, simTimeMs);
    }
  }

  function setInputs(creatureId, sensorValues, replace = true) {
    const c = creatures[creatureId];
    if (!c || !sensorValues) return;
    if (replace) {
      for (const ch of SENSOR_CHANNELS) c.sensors[ch] = 0;
      c.sensors.food = 0;
      c.sensors.threat = 0;
    }
    for (const key of Object.keys(sensorValues)) {
      if (key in c.sensors || key === 'food' || key === 'threat') {
        c.sensors[key] = clamp01(sensorValues[key]);
      }
    }
    recomputeExternalCurrent(c);
  }

  function stepSubsteps(nSteps) {
    if (frozen || nSteps <= 0) return { stepsRun: 0, brainLoadMs: 0, degraded: false };
    const t0 = nowMs();
    for (let s = 0; s < nSteps; s++) {
      advanceOneSubstep();
    }
    lastLoadMs = nowMs() - t0;
    lastSubsteps = nSteps;
    lastDegraded = false;
    return { stepsRun: nSteps, brainLoadMs: lastLoadMs, degraded: false };
  }

  function stepFrame(frameDtMs) {
    if (frozen) {
      lastLoadMs = 0;
      lastSubsteps = 0;
      lastDegraded = false;
      return getSnapshot();
    }

    const clampedDt = Math.max(0, Math.min(maxCatchupMs, Number(frameDtMs) || 0));
    accumulatorMs += clampedDt;

    const plannedSteps = Math.floor(accumulatorMs / dtMs);
    let stepsRun = 0;
    let degraded = false;
    const t0 = nowMs();

    for (let s = 0; s < plannedSteps; s++) {
      advanceOneSubstep();
      stepsRun++;
      if ((stepsRun & 3) === 0 && s < plannedSteps - 1 && nowMs() - t0 >= budgetMs) {
        // Graceful degradation: drop excess accumulated backlog if CPU frame budget exceeded
        degraded = true;
        accumulatorMs = 0;
        break;
      }
    }

    if (!degraded) {
      accumulatorMs -= stepsRun * dtMs;
    }

    lastLoadMs = nowMs() - t0;
    lastSubsteps = stepsRun;
    lastDegraded = degraded;
    return getSnapshot();
  }

  function lesion(groupName, enabled = true) {
    if (!(groupName in allNamedGroups)) {
      return false;
    }
    if (enabled) lesionedGroupSet.add(groupName);
    else lesionedGroupSet.delete(groupName);
    rebuildLesionMask();
    return true;
  }

  function clearLesions() {
    lesionedGroupSet.clear();
    rebuildLesionMask();
  }

  function setShuffledGraph(graph) {
    shuffledGraph = graph;
  }

  function useShuffled(enabled, optionalGraph) {
    if (optionalGraph) shuffledGraph = optionalGraph;
    if (enabled) {
      if (!shuffledGraph) {
        throw new Error('useShuffled(true) requested but no brain_shuffled.bin graph is loaded');
      }
      if (shuffledGraph.neuronCount !== neuronCount) {
        throw new Error('Shuffled graph neuron count mismatch');
      }
      activeGraph = shuffledGraph;
      activeScaledWeights = getScaledWeights(activeGraph);
      usingShuffled = true;
    } else {
      activeGraph = intactGraph;
      activeScaledWeights = getScaledWeights(activeGraph);
      usingShuffled = false;
    }
    // Clear pending synaptic conductance so old network topology does not linger
    for (const c of creatures) {
      c.g.fill(0);
      for (const slot of c.gDelay) slot.fill(0);
    }
  }

  function setNoise(scale) {
    noiseScale = Math.max(0, Number.isFinite(scale) ? Number(scale) : 0);
  }

  function freeze(paused = true) {
    frozen = Boolean(paused);
  }

  function reset(newSeed, keepInputs = false) {
    if (newSeed !== undefined && newSeed !== null) {
      baseSeed = newSeed;
    }
    simTimeMs = 0;
    accumulatorMs = 0;
    lastLoadMs = 0;
    lastSubsteps = 0;
    lastDegraded = false;
    for (let i = 0; i < creatureCount; i++) {
      const prevSensors = keepInputs ? { ...creatures[i].sensors } : null;
      creatures[i] = initCreature(i);
      if (prevSensors) {
        creatures[i].sensors = prevSensors;
        recomputeExternalCurrent(creatures[i]);
      }
    }
  }

  function getOutputs(creatureId = 0) {
    const c = creatures[creatureId];
    if (!c) return null;
    return {
      speed: c.speed,
      turnRate: c.turnRate,
      stop: c.stop,
      totalSpikes: c.totalSpikes,
      rates: {
        forward: c.rates.forward,
        turnL: c.rates.turnL,
        turnR: c.rates.turnR,
        stop: c.rates.stop,
        networkHz: c.rates.networkHz,
      },
    };
  }

  function getRaster(creatureId = 0, windowMs = 5000, maxEvents = 4000) {
    const c = creatures[creatureId];
    if (!c) return { startMs: 0, endMs: simTimeMs, neuronCount, times: new Int32Array(0), neurons: new Uint32Array(0) };

    const endMs = simTimeMs;
    const startMs = Math.max(0, endMs - windowMs);
    const totalStored = c.rasterCount;
    const timesOut = [];
    const neuronsOut = [];

    // Walk chronologically from oldest stored entry
    const startIdx = totalStored < rasterCapPow2 ? 0 : c.rasterWritePos;
    for (let k = 0; k < totalStored; k++) {
      const idx = (startIdx + k) & rasterMask;
      const t = c.rasterTimesMs[idx];
      if (t >= startMs) {
        timesOut.push(t);
        neuronsOut.push(c.rasterNeurons[idx]);
      }
    }

    // Downsample uniformly only if huge burst exceeds display budget
    if (timesOut.length > maxEvents) {
      const stride = timesOut.length / maxEvents;
      const dt = new Int32Array(maxEvents);
      const dn = new Uint32Array(maxEvents);
      for (let i = 0; i < maxEvents; i++) {
        const src = Math.floor(i * stride);
        dt[i] = timesOut[src];
        dn[i] = neuronsOut[src];
      }
      return { startMs, endMs, neuronCount, times: dt, neurons: dn };
    }

    return {
      startMs,
      endMs,
      neuronCount,
      times: Int32Array.from(timesOut),
      neurons: Uint32Array.from(neuronsOut),
    };
  }

  function getSnapshot() {
    return {
      source: brainPackage.source === 'banc-reduced' ? 'banc-reduced' : 'synthetic',
      shuffled: usingShuffled,
      frozen,
      noiseScale,
      simTimeMs,
      neuronCount,
      edgeCount: activeGraph.edgeCount,
      creatureCount,
      brainLoadMs: lastLoadMs,
      loadRatio: lastLoadMs / 16.0,
      substeps: lastSubsteps,
      degraded: lastDegraded,
      lesionedGroups: Array.from(lesionedGroupSet),
      params,
      creatures: creatures.map((c) => ({
        id: c.id,
        speed: c.speed,
        turnRate: c.turnRate,
        stop: c.stop,
        totalSpikes: c.totalSpikes,
        rates: { ...c.rates },
      })),
    };
  }

  return {
    setInputs,
    stepSubsteps,
    stepFrame,
    lesion,
    clearLesions,
    setShuffledGraph,
    useShuffled,
    setNoise,
    freeze,
    reset,
    getOutputs,
    getRaster,
    getSnapshot,
    getMeta: () => meta,
  };
}
