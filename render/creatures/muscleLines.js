import * as THREE from 'three';

/**
 * Single configurable URL constant for lazy-loading MS-Human-700 muscle & tendon geometry.
 */
export const MUSCLES_JSON_URL = '/assets/body/muscles.json';

/**
 * Lazy loader & validator for muscles.json.
 * Rejects cleanly with a descriptive error if the file is missing or incomplete.
 */
export async function loadMusclesData(url = MUSCLES_JSON_URL) {
  const res = await fetch(url);
  if (!res.ok) {
    throw new Error(`Failed to load muscles JSON (${res.status} ${res.statusText}) from ${url}`);
  }
  let data;
  try {
    data = await res.json();
  } catch (err) {
    throw new Error(
      `Muscles JSON at "${url}" is incomplete or invalid (${err instanceof Error ? err.message : String(err)})`
    );
  }
  if (!data || !data.sites || !data.tendons || !Array.isArray(data.muscles)) {
    throw new Error(`Muscles JSON at "${url}" is missing sites, tendons, or muscles fields.`);
  }
  return data;
}

/**
 * Builds a single batched THREE.LineSegments mesh representing up to 700 tendon paths
 * connecting ordered body-local site world positions (ignoring wrap geometries per B1 spec).
 */
export function createMuscleLinesLayer(solver, musclesData) {
  // 1. Index every site: siteName -> { bodyIndex, x, y, z }
  const siteMap = new Map();
  for (const [bodyName, siteList] of Object.entries(musclesData.sites)) {
    const bodyIndex = solver.bodyIndexByName.get(bodyName);
    if (bodyIndex === undefined || !Array.isArray(siteList)) continue;
    for (const s of siteList) {
      siteMap.set(s.name, {
        bodyIndex,
        x: s.pos[0],
        y: s.pos[1],
        z: s.pos[2],
      });
    }
  }

  // 2. Flatten tendon paths into segment pairs (siteA, siteB) grouped by muscle index
  const segments = []; // each entry: { muscleIdx, a, b }
  const muscles = musclesData.muscles;
  for (let mi = 0; mi < muscles.length; mi++) {
    const m = muscles[mi];
    const path = musclesData.tendons[m.tendon || m.name];
    if (!Array.isArray(path)) continue;
    const pts = [];
    for (let k = 0; k < path.length; k++) {
      const node = path[k];
      if (!node || !node.site) continue; // Ignore wrap entries per B1 spec
      const sRef = siteMap.get(node.site);
      if (sRef) pts.push(sRef);
    }
    for (let k = 0; k < pts.length - 1; k++) {
      segments.push({ muscleIdx: mi, a: pts[k], b: pts[k + 1] });
    }
  }

  const segCount = segments.length;
  const positions = new Float32Array(segCount * 6);
  const colors = new Float32Array(segCount * 6);

  const geometry = new THREE.BufferGeometry();
  const posAttr = new THREE.BufferAttribute(positions, 3);
  posAttr.setUsage(THREE.DynamicDrawUsage);
  const colAttr = new THREE.BufferAttribute(colors, 3);
  colAttr.setUsage(THREE.DynamicDrawUsage);

  geometry.setAttribute('position', posAttr);
  geometry.setAttribute('color', colAttr);

  const material = new THREE.LineBasicMaterial({
    vertexColors: true,
    transparent: true,
    opacity: 0.72,
    depthTest: true,
  });

  const lineSegments = new THREE.LineSegments(geometry, material);
  lineSegments.name = 'ms-human-700-muscles';
  lineSegments.frustumCulled = false;

  // Color ramp for per-muscle activation 0..1 (default 0: cool plum-slate; 1: vivid crimson)
  const REST_R = 0.42, REST_G = 0.25, REST_B = 0.30;
  const ACT_R = 0.94, ACT_G = 0.24, ACT_B = 0.18;

  function update(worldMatrices, activations = null) {
    const wm = worldMatrices || solver.worldMatrices;
    for (let s = 0; s < segCount; s++) {
      const seg = segments[s];
      const base = s * 6;

      // Endpoint A
      const a = seg.a;
      const ao = a.bodyIndex * 16;
      positions[base]     = wm[ao] * a.x + wm[ao + 4] * a.y + wm[ao + 8] * a.z + wm[ao + 12];
      positions[base + 1] = wm[ao + 1] * a.x + wm[ao + 5] * a.y + wm[ao + 9] * a.z + wm[ao + 13];
      positions[base + 2] = wm[ao + 2] * a.x + wm[ao + 6] * a.y + wm[ao + 10] * a.z + wm[ao + 14];

      // Endpoint B
      const b = seg.b;
      const bo = b.bodyIndex * 16;
      positions[base + 3] = wm[bo] * b.x + wm[bo + 4] * b.y + wm[bo + 8] * b.z + wm[bo + 12];
      positions[base + 4] = wm[bo + 1] * b.x + wm[bo + 5] * b.y + wm[bo + 9] * b.z + wm[bo + 13];
      positions[base + 5] = wm[bo + 2] * b.x + wm[bo + 6] * b.y + wm[bo + 10] * b.z + wm[bo + 14];

      // Activation color
      const actRaw = activations ? (activations[seg.muscleIdx] ?? 0) : 0;
      const t = actRaw < 0 ? 0 : actRaw > 1 ? 1 : actRaw;
      const r = REST_R + (ACT_R - REST_R) * t;
      const g = REST_G + (ACT_G - REST_G) * t;
      const bl = REST_B + (ACT_B - REST_B) * t;

      colors[base] = r; colors[base + 1] = g; colors[base + 2] = bl;
      colors[base + 3] = r; colors[base + 4] = g; colors[base + 5] = bl;
    }

    posAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
  }

  update(solver.worldMatrices, null);

  return {
    lineSegments,
    muscleCount: muscles.length,
    segmentCount: segCount,
    update,
    dispose() {
      geometry.dispose();
      material.dispose();
    },
  };
}
