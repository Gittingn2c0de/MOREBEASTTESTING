import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MATERIAL_PRESETS } from '../../core/objects/spec.js';

const DEG2RAD = Math.PI / 180;
const MAX_ACTIVE_LIGHTS = 2;

// Shared procedural surface detail textures cached once per preset family
const _textureCache = new Map();

function createProceduralSurfaceTexture(presetName) {
  if (_textureCache.has(presetName)) return _textureCache.get(presetName);

  const canvas = document.createElement('canvas');
  canvas.width = 128;
  canvas.height = 128;
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;

  ctx.fillStyle = '#dcdcdc';
  ctx.fillRect(0, 0, 128, 128);

  // Subtle deterministic grain/streaks per surface class
  let seed = 1337;
  for (let i = 0; i < presetName.length; i++) seed = (seed * 31 + presetName.charCodeAt(i)) >>> 0;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0xffffffff;
  };

  if (presetName.startsWith('wood')) {
    for (let y = 0; y < 128; y += 2) {
      const wave = Math.sin(y * 0.28) * 10 + (rand() - 0.5) * 14;
      const lum = Math.max(155, Math.min(248, Math.round(215 + wave)));
      ctx.fillStyle = `rgb(${lum},${Math.round(lum * 0.96)},${Math.round(lum * 0.9)})`;
      ctx.fillRect(0, y, 128, 2);
    }
    // Fine grain knots/flecks
    for (let k = 0; k < 48; k++) {
      const kx = rand() * 128;
      const ky = rand() * 128;
      const kw = 8 + rand() * 24;
      const lum = 175 + Math.round(rand() * 35);
      ctx.fillStyle = `rgba(${lum},${Math.round(lum * 0.9)},${Math.round(lum * 0.8)},0.35)`;
      ctx.fillRect(kx, ky, kw, 1.5);
    }
  } else if (presetName.startsWith('metal')) {
    for (let y = 0; y < 128; y++) {
      const lum = 205 + Math.round((rand() - 0.5) * 32);
      ctx.fillStyle = `rgb(${lum},${lum},${lum})`;
      ctx.fillRect(0, y, 128, 1);
    }
    if (presetName === 'metal_rust') {
      for (let i = 0; i < 90; i++) {
        ctx.fillStyle = `rgba(${130 + Math.round(rand() * 40)},${90 + Math.round(rand() * 30)},${75},0.3)`;
        ctx.beginPath();
        ctx.arc(rand() * 128, rand() * 128, 1.5 + rand() * 5, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  } else if (presetName === 'stone' || presetName === 'ceramic' || presetName === 'bone') {
    for (let i = 0; i < 420; i++) {
      const lum = 175 + Math.round(rand() * 75);
      ctx.fillStyle = `rgba(${lum},${lum},${lum},0.28)`;
      ctx.fillRect(rand() * 128, rand() * 128, 1 + rand() * 4, 1 + rand() * 4);
    }
  } else if (presetName === 'cloth') {
    for (let y = 0; y < 128; y += 3) {
      ctx.fillStyle = y % 6 === 0 ? 'rgba(205,205,205,0.45)' : 'rgba(235,235,235,0.45)';
      ctx.fillRect(0, y, 128, 2);
      ctx.fillRect(y, 0, 2, 128);
    }
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.needsUpdate = true;
  _textureCache.set(presetName, tex);
  return tex;
}

function createBeveledBoxGeometry(w, h, d) {
  const bevel = Math.min(0.016, Math.min(w, h, d) * 0.14);
  if (bevel < 0.004) {
    return new THREE.BoxGeometry(w, h, d);
  }
  const iw = Math.max(0.006, w - bevel * 2);
  const ih = Math.max(0.006, h - bevel * 2);
  const id = Math.max(0.004, d - bevel * 2);

  const shape = new THREE.Shape();
  const hw = iw * 0.5;
  const hh = ih * 0.5;
  shape.moveTo(-hw, -hh);
  shape.lineTo(hw, -hh);
  shape.lineTo(hw, hh);
  shape.lineTo(-hw, hh);
  shape.closePath();

  const geo = new THREE.ExtrudeGeometry(shape, {
    depth: id,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments: 2,
  });
  geo.center();
  geo.computeVertexNormals();
  return geo;
}

function applyVertexWearAndNormalize(geo, wearAmount = 0.1) {
  const nonIndexed = geo.index ? geo.toNonIndexed() : geo;
  if (!nonIndexed.getAttribute('normal')) {
    nonIndexed.computeVertexNormals();
  }
  const pos = nonIndexed.getAttribute('position');
  if (!nonIndexed.getAttribute('uv')) {
    const uvs = new Float32Array(pos.count * 2);
    for (let i = 0; i < pos.count; i++) {
      uvs[i * 2] = pos.getX(i) * 0.5 + 0.5;
      uvs[i * 2 + 1] = pos.getY(i) * 0.5 + 0.5;
    }
    nonIndexed.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  }

  // Subtle ambient occlusion + procedural wear near extremities
  const colors = new Float32Array(pos.count * 3);
  nonIndexed.computeBoundingBox();
  const bb = nonIndexed.boundingBox;
  const heightSpan = Math.max(0.05, (bb?.max.y ?? 0.5) - (bb?.min.y ?? -0.5));
  const minY = bb?.min.y ?? -0.5;

  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i);
    const y = pos.getY(i);
    const z = pos.getZ(i);
    const normY = (y - minY) / heightSpan;
    const nNoise = Math.sin(x * 19.3 + y * 13.7 + z * 23.1) * 0.5 + 0.5;
    const shade = 0.86 + normY * 0.14 - wearAmount * (0.35 - nNoise * 0.45);
    const clamped = Math.max(0.66, Math.min(1.08, shade));
    colors[i * 3] = clamped;
    colors[i * 3 + 1] = clamped;
    colors[i * 3 + 2] = clamped;
  }
  nonIndexed.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return nonIndexed;
}

function buildPartGeometry(part, radialSegments = 16) {
  const shape = part.shape || 'box';
  const sz = part.size || [0.4, 0.4, 0.4];
  let geo;
  if (shape === 'sphere') {
    geo = new THREE.SphereGeometry(0.5, radialSegments, Math.max(8, Math.round(radialSegments * 0.75)));
    geo.scale(sz[0] ?? 0.4, sz[1] ?? sz[0] ?? 0.4, sz[2] ?? sz[0] ?? 0.4);
  } else if (shape === 'cylinder') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.03, sz[1] ?? 0.6);
    geo = new THREE.CylinderGeometry(r, r, h, radialSegments);
  } else if (shape === 'capsule') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.04, sz[1] ?? 0.6);
    const cylH = Math.max(0.005, h - 2 * r);
    geo = new THREE.CapsuleGeometry(r, cylH, 5, radialSegments);
  } else if (shape === 'cone') {
    const r = Math.max(0.015, (sz[0] ?? 0.3) * 0.5);
    const h = Math.max(0.03, sz[1] ?? 0.6);
    geo = new THREE.ConeGeometry(r, h, radialSegments);
  } else if (shape === 'torus') {
    const majorR = Math.max(0.03, (sz[0] ?? 0.4) * 0.5);
    const tubeR = Math.max(0.008, (sz[1] ?? 0.08) * 0.5);
    geo = new THREE.TorusGeometry(majorR, tubeR, Math.max(8, Math.round(radialSegments * 0.6)), radialSegments);
    // Align ring to horizontal XZ plane by default (rot_deg = [0,0,0])
    geo.rotateX(Math.PI * 0.5);
  } else if (shape === 'lathe' && Array.isArray(part.lathe_profile) && part.lathe_profile.length >= 2) {
    const pts = part.lathe_profile.map(([r, y]) => new THREE.Vector2(Math.max(0, r), y));
    geo = new THREE.LatheGeometry(pts, radialSegments);
  } else {
    geo = createBeveledBoxGeometry(sz[0] ?? 0.5, sz[1] ?? 0.5, sz[2] ?? 0.5);
  }

  // Transform into object-local coordinate space before batching per material
  const q = new THREE.Quaternion().setFromEuler(
    new THREE.Euler(
      (part.rot_deg?.[0] || 0) * DEG2RAD,
      (part.rot_deg?.[1] || 0) * DEG2RAD,
      (part.rot_deg?.[2] || 0) * DEG2RAD,
      'XYZ'
    )
  );
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3(part.pos?.[0] || 0, part.pos?.[1] || 0, part.pos?.[2] || 0),
    q,
    new THREE.Vector3(1, 1, 1)
  );
  geo.applyMatrix4(m);

  const wear = MATERIAL_PRESETS[part.material?.preset]?.wear ?? 0.1;
  return applyVertexWearAndNormalize(geo, wear);
}

function injectDissolveShader(mat, uniformState) {
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uDissolveThreshold = uniformState.threshold;
    shader.uniforms.uDissolveEdgeColor = uniformState.edgeColor;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vObjLocalPos;`
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vObjLocalPos = position;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uDissolveThreshold;
        uniform vec3 uDissolveEdgeColor;
        varying vec3 vObjLocalPos;
        float hash31(vec3 p) {
          p = fract(p * 0.3183099 + vec3(0.11, 0.17, 0.23));
          p *= 17.0;
          return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
        }`
      )
      .replace(
        '#include <dithering_fragment>',
        `if (uDissolveThreshold > 0.001) {
          float n = hash31(floor(vObjLocalPos * 22.0));
          float wipe = clamp((vObjLocalPos.y + 1.2) * 0.42, 0.0, 1.0);
          float val = mix(n, wipe, 0.42);
          if (val < uDissolveThreshold) discard;
          if (val < uDissolveThreshold + 0.085) {
            gl_FragColor.rgb = mix(gl_FragColor.rgb, uDissolveEdgeColor, 0.92);
          }
        }
        #include <dithering_fragment>`
      );
  };
  mat.customProgramCacheKey = () => 'island-g1-dissolve-v1';
}

export function createObjectMeshFactory({ isSoftwareGl = false, renderer = null } = {}) {
  const activePointLights = [];
  const maxAniso = renderer?.capabilities?.getMaxAnisotropy ? Math.min(4, renderer.capabilities.getMaxAnisotropy()) : 1;

  function acquirePointLight(parentGroup, localPos) {
    if (activePointLights.length >= MAX_ACTIVE_LIGHTS) {
      return null;
    }
    const light = new THREE.PointLight(0xffb454, 2.2, 11.5, 1.8);
    light.castShadow = false;
    light.position.set(localPos[0] || 0, localPos[1] || 0, localPos[2] || 0);
    parentGroup.add(light);
    const entry = {
      light,
      baseIntensity: 2.2,
      phase: (activePointLights.length + 1) * 2.17,
    };
    activePointLights.push(entry);
    return entry;
  }

  function releaseLightsForGroup(group) {
    for (let i = activePointLights.length - 1; i >= 0; i--) {
      if (activePointLights[i].light.parent === group) {
        group.remove(activePointLights[i].light);
        activePointLights[i].light.dispose?.();
        activePointLights.splice(i, 1);
      }
    }
  }

  function updateLights(elapsedS) {
    for (let i = 0; i < activePointLights.length; i++) {
      const e = activePointLights[i];
      const f =
        Math.sin(elapsedS * 7.3 + e.phase) * 0.14 +
        Math.sin(elapsedS * 17.9 + e.phase * 1.7) * 0.08;
      e.light.intensity = Math.max(0.8, e.baseIntensity * (1 + f));
    }
  }

  function buildVisualForSpec(spec, { radialSegments = 16 } = {}) {
    const group = new THREE.Group();
    group.name = `GenObj_${spec.name.replace(/\s+/g, '_')}`;
    const disposables = [];
    const uniformState = {
      threshold: { value: 0 },
      edgeColor: { value: new THREE.Color(0xfbbf24) },
    };

    // Group parts by material key to minimize draw calls while preserving crisp material contrast
    const buckets = new Map();
    let lightPartPos = null;

    for (const part of spec.parts) {
      const mSpec = part.material || {};
      const preset = mSpec.preset || 'wood_light';
      const pDef = MATERIAL_PRESETS[preset] || MATERIAL_PRESETS.wood_light;
      const key = JSON.stringify([
        preset,
        mSpec.color || pDef.color,
        Number(mSpec.roughness ?? pDef.roughness).toFixed(2),
        Number(mSpec.metalness ?? pDef.metalness).toFixed(2),
        mSpec.emissive || pDef.emissive || '',
        Number(mSpec.emissiveIntensity ?? pDef.emissiveIntensity ?? 0).toFixed(2),
      ]);

      if (!buckets.has(key)) {
        buckets.set(key, {
          preset,
          matSpec: {
            color: mSpec.color || pDef.color,
            roughness: mSpec.roughness ?? pDef.roughness,
            metalness: mSpec.metalness ?? pDef.metalness,
            emissive: mSpec.emissive || pDef.emissive || '#000000',
            emissiveIntensity: mSpec.emissiveIntensity ?? pDef.emissiveIntensity ?? 0,
            transparent: Boolean(pDef.transparent),
            opacity: pDef.opacity ?? 1.0,
          },
          geos: [],
        });
      }
      const g = buildPartGeometry(part, radialSegments);
      buckets.get(key).geos.push(g);

      if ((mSpec.emissiveIntensity ?? 0) > 0.5 || preset === 'glow') {
        lightPartPos = part.pos || [0, 0, 0];
      }
    }

    for (const bucket of buckets.values()) {
      const merged = bucket.geos.length === 1
        ? bucket.geos[0]
        : mergeGeometries(bucket.geos, false);
      if (bucket.geos.length > 1) {
        bucket.geos.forEach((g) => g.dispose());
      }
      if (!merged) continue;
      disposables.push(merged);

      const tex = createProceduralSurfaceTexture(bucket.preset);
      if (tex) tex.anisotropy = maxAniso;

      const mat = new THREE.MeshStandardMaterial({
        color: new THREE.Color(bucket.matSpec.color),
        roughness: bucket.matSpec.roughness,
        metalness: bucket.matSpec.metalness,
        emissive: new THREE.Color(bucket.matSpec.emissive),
        emissiveIntensity: bucket.matSpec.emissiveIntensity,
        map: bucket.preset === 'glass' || bucket.preset === 'glow' ? null : tex,
        vertexColors: true,
        transparent: bucket.matSpec.transparent,
        opacity: bucket.matSpec.opacity,
        depthWrite: !bucket.matSpec.transparent,
      });
      injectDissolveShader(mat, uniformState);
      disposables.push(mat);

      const mesh = new THREE.Mesh(merged, mat);
      mesh.castShadow = !isSoftwareGl && !bucket.matSpec.transparent;
      mesh.receiveShadow = true;
      group.add(mesh);
    }

    let lightEntry = null;
    if (spec.affordances?.includes('light_source') || lightPartPos) {
      lightEntry = acquirePointLight(group, lightPartPos || [0, 0.1, 0]);
    }

    return {
      group,
      setDissolve: (threshold01, edgeHex = null) => {
        uniformState.threshold.value = Math.max(0, Math.min(1.05, threshold01));
        if (edgeHex) uniformState.edgeColor.value.set(edgeHex);
        if (lightEntry) {
          lightEntry.baseIntensity = Math.max(0, 2.2 * (1 - threshold01));
        }
      },
      dispose: () => {
        releaseLightsForGroup(group);
        disposables.forEach((d) => d.dispose());
      },
    };
  }

  return {
    buildVisualForSpec,
    updateLights,
    getActiveLightCount: () => activePointLights.length,
    disposeAllLights: () => {
      for (const e of activePointLights) {
        e.light.parent?.remove(e.light);
        e.light.dispose?.();
      }
      activePointLights.length = 0;
    },
  };
}
