import * as THREE from 'three';

const _dummyDebugTex = new THREE.DataTexture(new Uint8Array([0, 0, 0, 0]), 1, 1, THREE.RGBAFormat);
_dummyDebugTex.needsUpdate = true;

export function createWater({ waterLevel = 0, radius = 3200 } = {}) {
  const geometry = new THREE.CircleGeometry(radius, 96);
  geometry.rotateX(-Math.PI / 2);

  const uniforms = {
    uTime: { value: 0 },
    uDebugEnabled: { value: 0 },
    uDebugMap: { value: _dummyDebugTex },
    uDebugWorldSize: { value: 260 },
  };

  const material = new THREE.MeshPhysicalMaterial({
    color: new THREE.Color(0x131b23),
    roughness: 0.22,
    metalness: 0.08,
    specularIntensity: 0.34,
    specularColor: new THREE.Color(0xb8c3cf),
    envMapIntensity: 0.12,
    transparent: false,
  });

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uTime = uniforms.uTime;
    shader.uniforms.uDebugEnabled = uniforms.uDebugEnabled;
    shader.uniforms.uDebugMap = uniforms.uDebugMap;
    shader.uniforms.uDebugWorldSize = uniforms.uDebugWorldSize;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vWaterWorldPos;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vWaterWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uTime;
        uniform float uDebugEnabled;
        uniform sampler2D uDebugMap;
        uniform float uDebugWorldSize;
        varying vec3 vWaterWorldPos;`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if (uDebugEnabled > 0.5) {
          vec2 dbgUv = (vWaterWorldPos.xz / uDebugWorldSize) + 0.5;
          if (dbgUv.x >= 0.0 && dbgUv.x <= 1.0 && dbgUv.y >= 0.0 && dbgUv.y <= 1.0) {
            vec4 dbg = texture2D(uDebugMap, dbgUv);
            diffuseColor.rgb = mix(diffuseColor.rgb, dbg.rgb, dbg.a * 0.62);
          }
        }`
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#include <normal_fragment_maps>
        float distFromOrigin = length(vWaterWorldPos.xz);
        float rippleAtten = 1.0 - smoothstep(140.0, 520.0, distFromOrigin);

        vec2 p = vWaterWorldPos.xz;
        float t = uTime * 0.55;

        float w3 = sin(p.x * 0.47 + p.y * 0.39 + t * 1.45) * 0.45;
        float w4 = cos(p.x * 0.33 - p.y * 0.51 + t * 1.25) * 0.4;

        float dHx = (0.21 * cos(p.x * 0.21 + p.y * 0.13 + t * 1.1) - 0.15 * sin(p.x * 0.15 - p.y * 0.24 - t * 0.85) + 0.21 * w3 - 0.13 * w4);
        float dHz = (0.13 * cos(p.x * 0.21 + p.y * 0.13 + t * 1.1) + 0.24 * sin(p.x * 0.15 - p.y * 0.24 - t * 0.85) + 0.18 * w3 + 0.20 * w4);

        vec3 rippleOffset = vec3(dHx, 0.0, dHz) * (0.044 * rippleAtten);
        normal = normalize(normal + rippleOffset);`
      );
  };

  material.customProgramCacheKey = () => 'still-water-v4';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'OceanWater';
  mesh.position.y = waterLevel;
  mesh.receiveShadow = true;

  function update(elapsedSeconds) {
    uniforms.uTime.value = elapsedSeconds;
  }

  function setDebugOverlay(enabled, texture = null, worldSize = 260) {
    uniforms.uDebugEnabled.value = enabled ? 1 : 0;
    if (texture) {
      uniforms.uDebugMap.value = texture;
    }
    uniforms.uDebugWorldSize.value = worldSize;
  }

  function dispose() {
    geometry.dispose();
    material.dispose();
  }

  return {
    mesh,
    update,
    setDebugOverlay,
    dispose,
  };
}
