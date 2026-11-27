// Unified single source of truth for terrain height, normal, slope, and edit overlay access (P1 / I1).
// Pure JS module — zero Three.js or DOM imports.
//
// Triangle split matches render/terrainMesh.js AND @dimforge/rapier3d-compat heightfield:
// quad (ix0, iz0)..(ix1, iz1) splits along diagonal (b=(ix1,iz0), c=(ix0,iz1)), i.e. tx + tz = 1.

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function createHeightAccess(terrain) {
  if (!terrain || !terrain.heights || !terrain.segments || !terrain.worldSize) {
    throw new Error('createHeightAccess requires terrain with heights, segments, and worldSize');
  }

  const segments = terrain.segments;
  const gridSize = terrain.gridSize ?? segments + 1;
  const worldSize = terrain.worldSize;
  const halfWorld = worldSize * 0.5;
  const step = worldSize / segments;
  const rawHeights = terrain.heights;
  const effectiveHeights = new Float32Array(rawHeights);

  let edits = [];
  let version = 0;

  function sampleRawHeight(x, z) {
    return sampleFromArray(rawHeights, x, z);
  }

  function sampleFromArray(arr, x, z) {
    const gx = clamp((x + halfWorld) / step, 0, segments);
    const gz = clamp((z + halfWorld) / step, 0, segments);

    const ix0 = Math.min(segments - 1, Math.floor(gx));
    const iz0 = Math.min(segments - 1, Math.floor(gz));
    const ix1 = ix0 + 1;
    const iz1 = iz0 + 1;

    const tx = gx - ix0;
    const tz = gz - iz0;

    const h00 = arr[iz0 * gridSize + ix0];
    const h10 = arr[iz0 * gridSize + ix1];
    const h01 = arr[iz1 * gridSize + ix0];
    const h11 = arr[iz1 * gridSize + ix1];

    if (tx + tz <= 1.0) {
      return h00 + tx * (h10 - h00) + tz * (h01 - h00);
    }
    return h11 + (1.0 - tx) * (h01 - h11) + (1.0 - tz) * (h10 - h11);
  }

  function sampleBilinearFromArray(arr, x, z) {
    const gx = clamp((x + halfWorld) / step, 0, segments);
    const gz = clamp((z + halfWorld) / step, 0, segments);

    const ix0 = Math.min(segments - 1, Math.floor(gx));
    const iz0 = Math.min(segments - 1, Math.floor(gz));
    const ix1 = ix0 + 1;
    const iz1 = iz0 + 1;

    const tx = gx - ix0;
    const tz = gz - iz0;

    const h00 = arr[iz0 * gridSize + ix0];
    const h10 = arr[iz0 * gridSize + ix1];
    const h01 = arr[iz1 * gridSize + ix0];
    const h11 = arr[iz1 * gridSize + ix1];

    const h0 = h00 + tx * (h10 - h00);
    const h1 = h01 + tx * (h11 - h01);
    return h0 + tz * (h1 - h0);
  }

  function getHeight(x, z) {
    return sampleFromArray(effectiveHeights, x, z);
  }

  function getTriangleNormal(x, z) {
    const gx = clamp((x + halfWorld) / step, 0, segments);
    const gz = clamp((z + halfWorld) / step, 0, segments);

    const ix0 = Math.min(segments - 1, Math.floor(gx));
    const iz0 = Math.min(segments - 1, Math.floor(gz));
    const ix1 = ix0 + 1;
    const iz1 = iz0 + 1;

    const tx = gx - ix0;
    const tz = gz - iz0;

    const h00 = effectiveHeights[iz0 * gridSize + ix0];
    const h10 = effectiveHeights[iz0 * gridSize + ix1];
    const h01 = effectiveHeights[iz1 * gridSize + ix0];
    const h11 = effectiveHeights[iz1 * gridSize + ix1];

    let dhdx;
    let dhdz;
    if (tx + tz <= 1.0) {
      dhdx = (h10 - h00) / step;
      dhdz = (h01 - h00) / step;
    } else {
      dhdx = (h11 - h01) / step;
      dhdz = (h11 - h10) / step;
    }

    const nx = -dhdx;
    const ny = 1.0;
    const nz = -dhdz;
    const len = Math.hypot(nx, ny, nz) || 1;
    return { x: nx / len, y: ny / len, z: nz / len };
  }

  function getNormal(x, z) {
    const eps = step;
    const hL = sampleBilinearFromArray(effectiveHeights, x - eps, z);
    const hR = sampleBilinearFromArray(effectiveHeights, x + eps, z);
    const hD = sampleBilinearFromArray(effectiveHeights, x, z - eps);
    const hU = sampleBilinearFromArray(effectiveHeights, x, z + eps);

    const dhdx = (hR - hL) / (2 * eps);
    const dhdz = (hU - hD) / (2 * eps);

    const nx = -dhdx;
    const ny = 1.0;
    const nz = -dhdz;
    const len = Math.hypot(nx, ny, nz) || 1;

    return {
      x: nx / len,
      y: ny / len,
      z: nz / len,
    };
  }

  function slopeAt(x, z) {
    const n = getNormal(x, z);
    return Math.sqrt(Math.max(0, 1 - n.y * n.y));
  }

  function slopeDegreesAt(x, z) {
    const n = getNormal(x, z);
    return (Math.acos(clamp(n.y, -1, 1)) * 180) / Math.PI;
  }

  function rebuildWindowFromEdits(bounds = null) {
    const minIx = bounds ? Math.max(0, Math.floor((bounds.minX + halfWorld) / step) - 1) : 0;
    const maxIx = bounds ? Math.min(gridSize - 1, Math.ceil((bounds.maxX + halfWorld) / step) + 1) : gridSize - 1;
    const minIz = bounds ? Math.max(0, Math.floor((bounds.minZ + halfWorld) / step) - 1) : 0;
    const maxIz = bounds ? Math.min(gridSize - 1, Math.ceil((bounds.maxZ + halfWorld) / step) + 1) : gridSize - 1;

    for (let iz = minIz; iz <= maxIz; iz++) {
      const z = -halfWorld + iz * step;
      for (let ix = minIx; ix <= maxIx; ix++) {
        const x = -halfWorld + ix * step;
        const idx = iz * gridSize + ix;
        const baseH = rawHeights[idx];
        let totalDelta = 0;
        for (let ei = 0; ei < edits.length; ei++) {
          const e = edits[ei];
          const dx = x - e.x;
          const dz = z - e.z;
          const r = e.radius;
          const dSq = dx * dx + dz * dz;
          if (dSq >= r * r) continue;
          const t = Math.sqrt(dSq) / r;
          const falloff = (1 - t * t) * (1 - t * t);
          totalDelta += e.delta * falloff;
        }
        // Respect max cumulative dig depth (-1.2 m nominal cap) unless explicit positive berm
        if (totalDelta < -1.2) totalDelta = -1.2;
        effectiveHeights[idx] = baseH + totalDelta;
      }
    }
    version++;
    return { minIx, maxIx, minIz, maxIz, version };
  }

  function setEdits(nextEdits = [], bounds = null) {
    edits = Array.isArray(nextEdits) ? nextEdits.map((e) => ({ ...e })) : [];
    return rebuildWindowFromEdits(bounds);
  }

  function clearEdits() {
    edits = [];
    effectiveHeights.set(rawHeights);
    version++;
    return version;
  }

  function toRapierColumnMajor(outArray = null) {
    const target = outArray && outArray.length === effectiveHeights.length
      ? outArray
      : new Float32Array(effectiveHeights.length);
    for (let iz = 0; iz < gridSize; iz++) {
      for (let ix = 0; ix < gridSize; ix++) {
        target[ix * gridSize + iz] = effectiveHeights[iz * gridSize + ix];
      }
    }
    return target;
  }

  return {
    segments,
    gridSize,
    worldSize,
    halfWorld,
    step,
    waterLevel: terrain.waterLevel ?? 0,
    rawHeights,
    heights: effectiveHeights,
    getVersion: () => version,
    getEdits: () => edits.map((e) => ({ ...e })),
    setEdits,
    clearEdits,
    getHeight,
    sampleHeight: getHeight,
    sampleRawHeight,
    getNormal,
    sampleNormal: getNormal,
    getTriangleNormal,
    slopeAt,
    slopeDegreesAt,
    toRapierColumnMajor,
  };
}
