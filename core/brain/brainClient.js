// Main-thread client facade over workers/brain.worker.js.
// Handles async RPCs, transferable raster responses, and clean disposal.

export function createBrainClient(options = {}) {
  const worker = new Worker(new URL('../../workers/brain.worker.js', import.meta.url), {
    type: 'module',
  });

  let nextId = 1;
  const pending = new Map();
  let disposed = false;

  worker.onmessage = (event) => {
    const { id, ok, result, error } = event.data || {};
    const entry = pending.get(id);
    if (!entry) return;
    pending.delete(id);
    if (ok) entry.resolve(result);
    else entry.reject(new Error(error || 'Brain worker error'));
  };

  worker.onerror = (err) => {
    for (const entry of pending.values()) {
      entry.reject(new Error(err?.message || 'Brain worker crashed'));
    }
    pending.clear();
  };

  function call(type, payload) {
    if (disposed) {
      return Promise.reject(new Error('BrainClient is disposed'));
    }
    const id = nextId++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      worker.postMessage({ id, type, payload });
    });
  }

  return {
    init: (initOpts) => call('init', { ...options, ...initOpts }),
    stepFrame: (dtMs, inputs, includeRaster = null, rasterWindowMs = 5000) =>
      call('stepFrame', { dtMs, inputs, includeRaster, rasterWindowMs }),
    setInputs: (creatureId, sensors) => call('setInputs', { creatureId, sensors }),
    lesion: (groupName, enabled = true) => call('lesion', { groupName, enabled }),
    clearLesions: () => call('clearLesions'),
    useShuffled: (enabled) => call('useShuffled', { enabled }),
    setNoise: (scale) => call('setNoise', { scale }),
    freeze: (paused) => call('freeze', { paused }),
    reset: (seed) => call('reset', { seed }),
    getRaster: (creatureId = 0, windowMs = 5000) => call('getRaster', { creatureId, windowMs }),
    getSnapshot: () => call('getSnapshot'),
    dispose: () => {
      disposed = true;
      for (const entry of pending.values()) {
        entry.reject(new Error('BrainClient disposed'));
      }
      pending.clear();
      worker.terminate();
    },
  };
}
