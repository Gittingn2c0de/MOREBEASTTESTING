// Web Worker wrapper for the multi-creature LIF brain simulation.
// Loads brain.bin, brain.meta.json, and brain_shuffled.bin; executes fixed 1 ms substeps off the UI thread.

import { parseBrainBinary, parseBrainPackage } from '../core/brain/brainFormat.js';
import { createBrainRuntime } from '../core/brain/lif.js';

let runtime = null;

async function handleInit(payload) {
  const {
    binUrl = '/assets/brain/brain.bin',
    metaUrl = '/assets/brain/brain.meta.json',
    shuffledUrl = '/assets/brain/brain_shuffled.bin',
    creatureCount = 3,
    seed = '41827',
  } = payload || {};

  const [binResp, metaResp] = await Promise.all([fetch(binUrl), fetch(metaUrl)]);
  if (!binResp.ok) throw new Error(`Failed to fetch ${binUrl}: HTTP ${binResp.status}`);
  if (!metaResp.ok) throw new Error(`Failed to fetch ${metaUrl}: HTTP ${metaResp.status}`);

  const [binBuf, meta] = await Promise.all([binResp.arrayBuffer(), metaResp.json()]);
  const brainPkg = parseBrainPackage(binBuf, meta);

  let shuffledGraph = null;
  if (shuffledUrl) {
    try {
      const shufResp = await fetch(shuffledUrl);
      if (shufResp.ok) {
        shuffledGraph = parseBrainBinary(await shufResp.arrayBuffer());
      }
    } catch {
      shuffledGraph = null;
    }
  }

  runtime = createBrainRuntime(brainPkg, {
    creatureCount,
    seed,
    shuffledGraph,
    budgetMs: payload?.budgetMs ?? 12.0,
    maxCatchupMs: payload?.maxCatchupMs ?? 60.0,
  });

  return {
    snapshot: runtime.getSnapshot(),
    hasShuffled: Boolean(shuffledGraph),
    groups: Object.keys({
      ...(meta.groups?.inputs || {}),
      ...(meta.groups?.outputs || {}),
      ...(meta.groups?.feedback || {}),
    }),
  };
}

self.onmessage = async (event) => {
  const msg = event.data || {};
  const { id, type, payload } = msg;

  try {
    if (type === 'init') {
      const result = await handleInit(payload);
      self.postMessage({ id, ok: true, type: 'init', result });
      return;
    }

    if (!runtime) {
      throw new Error(`Brain worker not initialized before "${type}"`);
    }

    switch (type) {
      case 'stepFrame': {
        if (payload?.inputs) {
          for (let i = 0; i < payload.inputs.length; i++) {
            if (payload.inputs[i]) runtime.setInputs(i, payload.inputs[i]);
          }
        }
        const snapshot = runtime.stepFrame(payload?.dtMs ?? 16.0);
        const raster =
          payload?.includeRaster !== undefined && payload.includeRaster !== null
            ? runtime.getRaster(payload.includeRaster, payload.rasterWindowMs ?? 5000)
            : null;
        if (raster) {
          self.postMessage(
            { id, ok: true, type: 'stepFrame', result: { snapshot, raster } },
            [raster.times.buffer, raster.neurons.buffer]
          );
        } else {
          self.postMessage({ id, ok: true, type: 'stepFrame', result: { snapshot, raster: null } });
        }
        break;
      }

      case 'setInputs': {
        runtime.setInputs(payload?.creatureId ?? 0, payload?.sensors || {});
        self.postMessage({ id, ok: true, type: 'setInputs' });
        break;
      }

      case 'lesion': {
        const applied = runtime.lesion(payload?.groupName, payload?.enabled ?? true);
        self.postMessage({
          id,
          ok: true,
          type: 'lesion',
          result: { applied, snapshot: runtime.getSnapshot() },
        });
        break;
      }

      case 'clearLesions': {
        runtime.clearLesions();
        self.postMessage({ id, ok: true, type: 'clearLesions', result: runtime.getSnapshot() });
        break;
      }

      case 'useShuffled': {
        runtime.useShuffled(Boolean(payload?.enabled));
        self.postMessage({ id, ok: true, type: 'useShuffled', result: runtime.getSnapshot() });
        break;
      }

      case 'setNoise': {
        runtime.setNoise(payload?.scale ?? 1.0);
        self.postMessage({ id, ok: true, type: 'setNoise', result: runtime.getSnapshot() });
        break;
      }

      case 'freeze': {
        runtime.freeze(Boolean(payload?.paused));
        self.postMessage({ id, ok: true, type: 'freeze', result: runtime.getSnapshot() });
        break;
      }

      case 'reset': {
        runtime.reset(payload?.seed);
        self.postMessage({ id, ok: true, type: 'reset', result: runtime.getSnapshot() });
        break;
      }

      case 'getRaster': {
        const raster = runtime.getRaster(payload?.creatureId ?? 0, payload?.windowMs ?? 5000);
        self.postMessage(
          { id, ok: true, type: 'getRaster', result: raster },
          [raster.times.buffer, raster.neurons.buffer]
        );
        break;
      }

      case 'getSnapshot': {
        self.postMessage({ id, ok: true, type: 'getSnapshot', result: runtime.getSnapshot() });
        break;
      }

      default:
        throw new Error(`Unknown brain worker message type: ${type}`);
    }
  } catch (err) {
    self.postMessage({
      id,
      ok: false,
      type,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
