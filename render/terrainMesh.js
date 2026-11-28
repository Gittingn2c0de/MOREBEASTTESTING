import * as THREE from 'three';
import { createNoise } from '../core/noise.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function smoothstep(edge0, edge1, x) {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

// Muted, slightly desaturated biome palette (sRGB hex converted to linear by THREE.Color)
const PALETTE = {
  seabed: new THREE.Color(0x20272c),
  wetSand: new THREE.Color(0x47453d),
  drySand: new THREE.Color(0x6d6556),
  soil: new THREE.Color(0x5b5446),
  grassSparse: new THREE.Color(0x4d5640),
  grassLush: new THREE.Color(0x414a37),
  moss: new THREE.Color(0x595e47),
  rockDark: new THREE.Color(0x313439),
  rockLight: new THREE.Color(0x474a4f),
};

const _tmpColorA = new THREE.Color();
const _tmpColorB = new THREE.Color();

function computeTerrainVertexColor(colorNoise, x, y, z, n, outColors, p3) {
  const slope = Math.sqrt(Math.max(0, 1 - n.y * n.y));

  // Multi-scale noise variation so no zone reads as a flat single color
  const broadVar = colorNoise.fbm(x * 0.045, z * 0.045, { octaves: 3 });
  const fineVar = colorNoise.fbm(x * 0.17 + 19.3, z * 0.17 - 11.7, { octaves: 2 });
  const strataVar = Math.sin(y * 1.15 + broadVar * 3.2) * 0.5 + 0.5;

  // 1. Seabed -> Wet Sand -> Dry Sand / Soil by elevation
  const wetFactor = smoothstep(-2.4, -0.1, y);
  _tmpColorA.copy(PALETTE.seabed).lerp(PALETTE.wetSand, wetFactor);

  const dryBeachEdge = 0.68 + broadVar * 0.35;
  const dryFactor = smoothstep(dryBeachEdge, dryBeachEdge + 1.15, y);
  _tmpColorB.copy(PALETTE.drySand).lerp(PALETTE.soil, smoothstep(1.2, 4.5, y) * 0.6 + fineVar * 0.2);
  _tmpColorA.lerp(_tmpColorB, dryFactor);

  // 2. Sparse grass & coastal scrub on gentle-to-moderate inland slopes
  const grassElevIn = smoothstep(1.9 + broadVar * 0.7, 3.6 + broadVar * 0.7, y);
  const grassElevOut = 1.0 - smoothstep(12.5, 18.5, y);
  const grassSlopeAllow = 1.0 - smoothstep(0.22, 0.44, slope);
  const grassPatchiness = smoothstep(-0.35, 0.35, broadVar * 0.65 + fineVar * 0.35);
  const grassWeight = grassElevIn * grassElevOut * grassSlopeAllow * (0.45 + 0.55 * grassPatchiness);

  _tmpColorB
    .copy(PALETTE.grassLush)
    .lerp(PALETTE.grassSparse, clamp(0.5 + broadVar * 0.6, 0, 1))
    .lerp(PALETTE.moss, clamp(0.25 + fineVar * 0.45, 0, 1));
  _tmpColorA.lerp(_tmpColorB, grassWeight);

  // 3. Dark rock on steep slopes and high ridge crags
  const rockBySlope = smoothstep(0.28 - fineVar * 0.05, 0.52, slope);
  const rockByHeight = smoothstep(13.0 + broadVar * 2.5, 19.5, y);
  const rockWeight = clamp(Math.max(rockBySlope, rockByHeight * 0.9), 0, 1);

  _tmpColorB.copy(PALETTE.rockDark).lerp(PALETTE.rockLight, strataVar * 0.65 + fineVar * 0.25);
  _tmpColorA.lerp(_tmpColorB, rockWeight);

  // Subtle micro-tint modulation
  const shadeMod = 0.93 + fineVar * 0.14;
  outColors[p3] = clamp(_tmpColorA.r * shadeMod, 0, 1);
  outColors[p3 + 1] = clamp(_tmpColorA.g * shadeMod, 0, 1);
  outColors[p3 + 2] = clamp(_tmpColorA.b * shadeMod, 0, 1);
}

export function buildTerrainGeometry(terrain) {
  const { gridSize, segments, worldSize, seed } = terrain;
  const heights = terrain.heightAccess?.heights ?? terrain.heights;
  const sampleNormal = terrain.heightAccess?.getNormal ?? terrain.sampleNormal;
  const vertexCount = gridSize * gridSize;

  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);

  const colorNoise = createNoise(`${seed}-color`);
  const halfWorld = worldSize * 0.5;
  const step = worldSize / segments;

  for (let iz = 0; iz < gridSize; iz++) {
    const z = -halfWorld + iz * step;
    const v = iz / segments;

    for (let ix = 0; ix < gridSize; ix++) {
      const x = -halfWorld + ix * step;
      const u = ix / segments;
      const idx = iz * gridSize + ix;
      const y = heights[idx];

      const p3 = idx * 3;
      positions[p3] = x;
      positions[p3 + 1] = y;
      positions[p3 + 2] = z;

      const u2 = idx * 2;
      uvs[u2] = u;
      uvs[u2 + 1] = v;

      // Analytical normal from active heightfield sampler
      const n = sampleNormal(x, z);
      normals[p3] = n.x;
      normals[p3 + 1] = n.y;
      normals[p3 + 2] = n.z;

      computeTerrainVertexColor(colorNoise, x, y, z, n, colors, p3);
    }
  }

  const indexCount = segments * segments * 6;
  const indices = new Uint32Array(indexCount);
  let ptr = 0;
  for (let iz = 0; iz < segments; iz++) {
    for (let ix = 0; ix < segments; ix++) {
      const a = iz * gridSize + ix;
      const b = a + 1;
      const c = (iz + 1) * gridSize + ix;
      const d = c + 1;

      // Counter-clockwise winding for +Y upward normals
      indices[ptr++] = a;
      indices[ptr++] = c;
      indices[ptr++] = b;

      indices[ptr++] = b;
      indices[ptr++] = c;
      indices[ptr++] = d;
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();

  return geometry;
}

const _dummyTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat);
_dummyTex.needsUpdate = true;

export function createTerrainMaterial() {
  const debugUniforms = {
    uDebugEnabled: { value: 0 },
    uDebugMap: { value: _dummyTex },
    uDebugWorldSize: { value: 260 },
    uHeatmapEnabled: { value: 0 },
    uHeatmapMap: { value: _dummyTex },
  };

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.02,
    envMapIntensity: 0.16,
    wireframe: false,
  });

  // Splat-style fragment micro-variation, wet shoreline roughness modulation, and optional debug/heatmap overlay
  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDebugEnabled = debugUniforms.uDebugEnabled;
    shader.uniforms.uDebugMap = debugUniforms.uDebugMap;
    shader.uniforms.uDebugWorldSize = debugUniforms.uDebugWorldSize;
    shader.uniforms.uHeatmapEnabled = debugUniforms.uHeatmapEnabled;
    shader.uniforms.uHeatmapMap = debugUniforms.uHeatmapMap;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vTerrainWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;
        vTerrainWorldNormal = normalize(mat3(modelMatrix) * objectNormal);`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uDebugEnabled;
        uniform sampler2D uDebugMap;
        uniform float uDebugWorldSize;
        uniform float uHeatmapEnabled;
        uniform sampler2D uHeatmapMap;
        varying vec3 vTerrainWorldPos;
        varying vec3 vTerrainWorldNormal;

        float terrainHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453123);
        }

        float terrainValueNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(terrainHash(i + vec2(0.0, 0.0)), terrainHash(i + vec2(1.0, 0.0)), u.x),
            mix(terrainHash(i + vec2(0.0, 1.0)), terrainHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float grainFine = terrainValueNoise(vTerrainWorldPos.xz * 1.45);
        float grainCoarse = terrainValueNoise(vTerrainWorldPos.xz * 0.28 + 13.7);
        float microShade = mix(0.88, 1.12, grainFine * 0.65 + grainCoarse * 0.35);

        // Subtle dark rock strata crevices on steeper slopes
        float slopeAmt = 1.0 - clamp(vTerrainWorldNormal.y, 0.0, 1.0);
        float strata = terrainValueNoise(vec2(vTerrainWorldPos.y * 1.6, (vTerrainWorldPos.x + vTerrainWorldPos.z) * 0.2));
        float rockDetail = mix(1.0, 0.84 + strata * 0.32, smoothstep(0.12, 0.35, slopeAmt));

        // Wet sand darkening right near the waterline
        float wetZone = 1.0 - smoothstep(-0.35, 0.85, vTerrainWorldPos.y);
        diffuseColor.rgb *= microShade * rockDetail * mix(1.0, 0.72, wetZone);

        vec2 dbgUv = (vTerrainWorldPos.xz / uDebugWorldSize) + 0.5;
        if (dbgUv.x >= 0.0 && dbgUv.x <= 1.0 && dbgUv.y >= 0.0 && dbgUv.y <= 1.0) {
          if (uDebugEnabled > 0.5) {
            vec4 dbg = texture2D(uDebugMap, dbgUv);
            diffuseColor.rgb = mix(diffuseColor.rgb, dbg.rgb, dbg.a * 0.64);
          }
          if (uHeatmapEnabled > 0.5) {
            vec4 hm = texture2D(uHeatmapMap, dbgUv);
            diffuseColor.rgb = mix(diffuseColor.rgb, hm.rgb, hm.a * 0.78);
          }
        }`
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        float wetShoreRough = 1.0 - smoothstep(-0.2, 0.9, vTerrainWorldPos.y);
        roughnessFactor = mix(roughnessFactor, 0.44, wetShoreRough * 0.85);`
      );
  };

  material.customProgramCacheKey = () => 'terrain-splat-v3';
  return { material, debugUniforms };
}

export function createTerrainMesh(terrain) {
  const geometry = buildTerrainGeometry(terrain);
  const { material, debugUniforms } = createTerrainMaterial();
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'IslandTerrain';
  mesh.castShadow = true;
  mesh.receiveShadow = true;

  function update(nextTerrain) {
    const oldGeo = mesh.geometry;
    mesh.geometry = buildTerrainGeometry(nextTerrain);
    oldGeo.dispose();
  }

  function updateRegion(nextTerrain, bounds = null) {
    const geo = mesh.geometry;
    const posAttr = geo.attributes.position;
    const normAttr = geo.attributes.normal;
    const colAttr = geo.attributes.color;
    if (!posAttr || !normAttr || !colAttr) return;

    const { gridSize, segments, worldSize, seed } = nextTerrain;
    const heights = nextTerrain.heightAccess?.heights ?? nextTerrain.heights;
    const sampleNormal = nextTerrain.heightAccess?.getNormal ?? nextTerrain.sampleNormal;
    const halfWorld = worldSize * 0.5;
    const step = worldSize / segments;
    const colorNoise = createNoise(`${seed}-color`);

    const minIx = bounds ? Math.max(0, Math.floor((bounds.minX + halfWorld) / step) - 1) : 0;
    const maxIx = bounds ? Math.min(gridSize - 1, Math.ceil((bounds.maxX + halfWorld) / step) + 1) : gridSize - 1;
    const minIz = bounds ? Math.max(0, Math.floor((bounds.minZ + halfWorld) / step) - 1) : 0;
    const maxIz = bounds ? Math.min(gridSize - 1, Math.ceil((bounds.maxZ + halfWorld) / step) + 1) : gridSize - 1;

    const posArr = posAttr.array;
    const normArr = normAttr.array;
    const colArr = colAttr.array;

    for (let iz = minIz; iz <= maxIz; iz++) {
      const z = -halfWorld + iz * step;
      for (let ix = minIx; ix <= maxIx; ix++) {
        const x = -halfWorld + ix * step;
        const idx = iz * gridSize + ix;
        const y = heights[idx];
        const p3 = idx * 3;
        posArr[p3 + 1] = y;

        const n = sampleNormal(x, z);
        normArr[p3] = n.x;
        normArr[p3 + 1] = n.y;
        normArr[p3 + 2] = n.z;

        computeTerrainVertexColor(colorNoise, x, y, z, n, colArr, p3);
      }
    }

    posAttr.needsUpdate = true;
    normAttr.needsUpdate = true;
    colAttr.needsUpdate = true;
    geo.computeBoundingBox();
    geo.computeBoundingSphere();
  }

  function setWireframe(enabled) {
    material.wireframe = Boolean(enabled);
  }

  function setDebugOverlay(enabled, texture = null, worldSize = 260) {
    debugUniforms.uDebugEnabled.value = enabled ? 1 : 0;
    if (texture) {
      debugUniforms.uDebugMap.value = texture;
    }
    debugUniforms.uDebugWorldSize.value = worldSize;
  }

  function setHeatmapOverlay(enabled, texture = null, worldSize = 260) {
    debugUniforms.uHeatmapEnabled.value = enabled ? 1 : 0;
    if (texture) {
      debugUniforms.uHeatmapMap.value = texture;
    }
    debugUniforms.uDebugWorldSize.value = worldSize;
  }

  function dispose() {
    mesh.geometry.dispose();
    material.dispose();
  }

  return {
    mesh,
    update,
    updateRegion,
    setWireframe,
    setDebugOverlay,
    setHeatmapOverlay,
    dispose,
  };
}
