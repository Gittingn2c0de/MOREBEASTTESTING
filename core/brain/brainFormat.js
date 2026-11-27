// Engine-agnostic binary CSR & metadata loader for brain.bin + brain.meta.json.
// No Three.js imports. Works in Node, main browser thread, and Web Workers.

export const BRAIN_MAGIC = 'BANC';
export const BRAIN_FORMAT_VERSION = 1;
export const BRAIN_HEADER_BYTES = 24;
export const BRAIN_FLAG_INT16 = 1;

/**
 * Parse a little-endian brain.bin ArrayBuffer into CSR typed arrays.
 * Header (24 bytes):
 *   0..3   char[4]  "BANC"
 *   4..7   Uint32   version (1)
 *   8..11  Uint32   N (neuron count)
 *   12..15 Uint32   E (edge count)
 *   16..19 Uint32   flags (bit 0 = 1 -> Int16 weights, 0 -> Float32 weights)
 *   20..23 Float32  weightScale
 * Payload:
 *   rowPtr: Uint32Array(N + 1)
 *   colIdx: Uint32Array(E)
 *   weight: Float32Array(E) (or Int16Array(E) decoded to Float32Array(E) using weightScale)
 */
export function parseBrainBinary(arrayBuffer) {
  if (!(arrayBuffer instanceof ArrayBuffer)) {
    throw new TypeError('parseBrainBinary expects an ArrayBuffer');
  }
  if (arrayBuffer.byteLength < BRAIN_HEADER_BYTES) {
    throw new Error(`brain.bin too short: ${arrayBuffer.byteLength} bytes`);
  }

  const view = new DataView(arrayBuffer);
  const magic =
    String.fromCharCode(view.getUint8(0)) +
    String.fromCharCode(view.getUint8(1)) +
    String.fromCharCode(view.getUint8(2)) +
    String.fromCharCode(view.getUint8(3));

  if (magic !== BRAIN_MAGIC) {
    throw new Error(`Invalid brain.bin magic "${magic}", expected "${BRAIN_MAGIC}"`);
  }

  const version = view.getUint32(4, true);
  if (version !== BRAIN_FORMAT_VERSION) {
    throw new Error(`Unsupported brain.bin version ${version}`);
  }

  const neuronCount = view.getUint32(8, true);
  const edgeCount = view.getUint32(12, true);
  const flags = view.getUint32(16, true);
  const weightScale = view.getFloat32(20, true);
  const isInt16 = (flags & BRAIN_FLAG_INT16) !== 0;

  const weightElemBytes = isInt16 ? 2 : 4;
  const expectedByteLength =
    BRAIN_HEADER_BYTES +
    (neuronCount + 1) * 4 +
    edgeCount * 4 +
    edgeCount * weightElemBytes;

  if (arrayBuffer.byteLength !== expectedByteLength) {
    throw new Error(
      `brain.bin size mismatch: got ${arrayBuffer.byteLength} bytes, expected ${expectedByteLength}`
    );
  }

  let offset = BRAIN_HEADER_BYTES;
  const rowPtr = new Uint32Array(neuronCount + 1);
  for (let i = 0; i <= neuronCount; i++) {
    rowPtr[i] = view.getUint32(offset + i * 4, true);
  }
  offset += (neuronCount + 1) * 4;

  const colIdx = new Uint32Array(edgeCount);
  for (let i = 0; i < edgeCount; i++) {
    colIdx[i] = view.getUint32(offset + i * 4, true);
  }
  offset += edgeCount * 4;

  const weights = new Float32Array(edgeCount);
  if (isInt16) {
    for (let i = 0; i < edgeCount; i++) {
      weights[i] = view.getInt16(offset + i * 2, true) * weightScale;
    }
  } else {
    for (let i = 0; i < edgeCount; i++) {
      weights[i] = view.getFloat32(offset + i * 4, true);
    }
  }

  validateCsrInvariants(neuronCount, edgeCount, rowPtr, colIdx, weights);

  return {
    version,
    neuronCount,
    edgeCount,
    weightEncoding: isInt16 ? 'int16' : 'float32',
    weightScale,
    rowPtr,
    colIdx,
    weights,
  };
}

export function validateCsrInvariants(neuronCount, edgeCount, rowPtr, colIdx, weights) {
  if (rowPtr.length !== neuronCount + 1) {
    throw new Error(`Invalid rowPtr length ${rowPtr.length} != ${neuronCount + 1}`);
  }
  if (rowPtr[0] !== 0) {
    throw new Error(`CSR rowPtr[0] must be 0, got ${rowPtr[0]}`);
  }
  if (rowPtr[neuronCount] !== edgeCount) {
    throw new Error(`CSR rowPtr[N] must equal edgeCount (${edgeCount}), got ${rowPtr[neuronCount]}`);
  }
  for (let u = 0; u < neuronCount; u++) {
    if (rowPtr[u + 1] < rowPtr[u]) {
      throw new Error(`CSR rowPtr is not monotonic at neuron ${u}`);
    }
  }
  for (let e = 0; e < edgeCount; e++) {
    const v = colIdx[e];
    if (v >= neuronCount) {
      throw new Error(`CSR colIdx[${e}]=${v} out of range [0, ${neuronCount})`);
    }
    if (!Number.isFinite(weights[e])) {
      throw new Error(`Non-finite weight at edge ${e}`);
    }
  }
}

export function parseBrainPackage(arrayBuffer, meta) {
  if (!meta || typeof meta !== 'object') {
    throw new Error('brain.meta.json object is required');
  }
  const graph = parseBrainBinary(arrayBuffer);

  if (meta.counts) {
    if (meta.counts.neurons !== graph.neuronCount) {
      throw new Error(
        `Meta neuron count (${meta.counts.neurons}) != brain.bin (${graph.neuronCount})`
      );
    }
    if (meta.counts.edges !== graph.edgeCount) {
      throw new Error(
        `Meta edge count (${meta.counts.edges}) != brain.bin (${graph.edgeCount})`
      );
    }
  }

  const validateGroupMap = (groupObj, sectionName) => {
    if (!groupObj || typeof groupObj !== 'object') return;
    for (const [name, indices] of Object.entries(groupObj)) {
      if (!Array.isArray(indices)) {
        throw new Error(`Invalid group "${sectionName}.${name}": expected index array`);
      }
      for (const idx of indices) {
        if (!Number.isInteger(idx) || idx < 0 || idx >= graph.neuronCount) {
          throw new Error(
            `Group "${sectionName}.${name}" contains out-of-range neuron index ${idx}`
          );
        }
      }
    }
  };

  if (meta.groups) {
    validateGroupMap(meta.groups.inputs, 'inputs');
    validateGroupMap(meta.groups.outputs, 'outputs');
    validateGroupMap(meta.groups.feedback, 'feedback');
  }

  return {
    source: meta.source === 'banc-reduced' ? 'banc-reduced' : 'synthetic',
    meta,
    graph,
  };
}

export async function loadBrainFromUrls(binUrl, metaUrl) {
  const [binResp, metaResp] = await Promise.all([fetch(binUrl), fetch(metaUrl)]);
  if (!binResp.ok) {
    throw new Error(`Failed to load ${binUrl}: HTTP ${binResp.status}`);
  }
  if (!metaResp.ok) {
    throw new Error(`Failed to load ${metaUrl}: HTTP ${metaResp.status}`);
  }
  const [buffer, meta] = await Promise.all([binResp.arrayBuffer(), metaResp.json()]);
  return parseBrainPackage(buffer, meta);
}
