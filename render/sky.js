import * as THREE from 'three';

export function createSky({ fogColor, sunDirection }) {
  const geometry = new THREE.SphereGeometry(3800, 48, 32);

  // Match Three.js FogExp2 output space: fogColor is applied AFTER toneMapping & colorspace_fragment
  const fogSrgb = new THREE.Color();
  fogColor.getRGB(fogSrgb, THREE.SRGBColorSpace);

  const material = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    toneMapped: true,
    uniforms: {
      uHorizonColorLinear: { value: fogColor.clone() },
      uHorizonColorSrgb: { value: new THREE.Vector3(fogSrgb.r, fogSrgb.g, fogSrgb.b) },
      uMidSkyColor: { value: new THREE.Color(0x3a4758) },
      uZenithColor: { value: new THREE.Color(0x1d2836) },
      uSunGlowColor: { value: new THREE.Color(0xc49a78) },
      uSunDir: { value: sunDirection.clone().normalize() },
    },
    vertexShader: `
      varying vec3 vViewRay;

      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vViewRay = worldPos.xyz - cameraPosition;
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uHorizonColorLinear;
      uniform vec3 uHorizonColorSrgb;
      uniform vec3 uMidSkyColor;
      uniform vec3 uZenithColor;
      uniform vec3 uSunGlowColor;
      uniform vec3 uSunDir;

      varying vec3 vViewRay;

      void main() {
        vec3 dir = normalize(vViewRay);
        float h = clamp(dir.y, 0.0, 1.0);

        float lowBand = smoothstep(0.0, 0.26, h);
        float highBand = smoothstep(0.16, 0.80, h);

        vec3 sky = mix(uHorizonColorLinear, uMidSkyColor, lowBand);
        sky = mix(sky, uZenithColor, highBand);

        // Soft muted late-day / pre-dawn solar scatter above the horizon mist
        float sunAlign = max(dot(dir, uSunDir), 0.0);
        float horizonFade = smoothstep(0.02, 0.09, h) * (1.0 - smoothstep(0.09, 0.56, h));
        float sunGlow = pow(sunAlign, 8.0) * 0.34 * horizonFade;
        float sunHalo = pow(sunAlign, 48.0) * 0.26 * smoothstep(0.02, 0.055, h);

        sky += uSunGlowColor * (sunGlow + sunHalo);

        gl_FragColor = vec4(sky, 1.0);
        #include <tonemapping_fragment>
        #include <colorspace_fragment>

        // Lock the horizon band strictly to the exact post-tonemap sRGB fogColor
        // used by Three.js FogExp2 so there is zero visible horizon seam.
        float fogMatch = 1.0 - smoothstep(0.0, 0.14, h);
        gl_FragColor.rgb = mix(gl_FragColor.rgb, uHorizonColorSrgb, fogMatch);
      }
    `,
  });

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'SkyDome';
  mesh.renderOrder = -10;
  mesh.frustumCulled = false;

  function dispose() {
    geometry.dispose();
    material.dispose();
  }

  return {
    mesh,
    dispose,
  };
}
