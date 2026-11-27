import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

export const ATMOSPHERE_DEFAULTS = {
  fogColor: new THREE.Color(0x5c6776),
  fogDensity: 0.0036,
  sunDirection: new THREE.Vector3(-0.74, 0.25, -0.62).normalize(),
};

function createMistTexture() {
  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  ctx.clearRect(0, 0, size, size);

  const puffs = [
    { x: 0.5, y: 0.5, r: 0.45, a: 0.52 },
    { x: 0.36, y: 0.48, r: 0.3, a: 0.34 },
    { x: 0.64, y: 0.52, r: 0.3, a: 0.34 },
    { x: 0.5, y: 0.39, r: 0.28, a: 0.26 },
    { x: 0.48, y: 0.61, r: 0.28, a: 0.26 },
  ];

  for (const puff of puffs) {
    const cx = puff.x * size;
    const cy = puff.y * size;
    const r = puff.r * size;
    const grad = ctx.createRadialGradient(cx, cy, r * 0.08, cx, cy, r);
    grad.addColorStop(0, `rgba(205, 214, 224, ${puff.a})`);
    grad.addColorStop(0.55, `rgba(185, 196, 208, ${puff.a * 0.42})`);
    grad.addColorStop(1, 'rgba(170, 182, 196, 0)');
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    ctx.fill();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
}

export function createLighting(scene, renderer, options = {}) {
  const isSoftwareGl = Boolean(options.isSoftwareGl);
  const fogColor = options.fogColor ?? ATMOSPHERE_DEFAULTS.fogColor;
  const fogDensity = options.fogDensity ?? ATMOSPHERE_DEFAULTS.fogDensity;
  const sunDirection = (options.sunDirection ?? ATMOSPHERE_DEFAULTS.sunDirection).clone().normalize();

  // Exponential fog matching horizon sky color
  scene.fog = new THREE.FogExp2(fogColor.clone(), fogDensity);
  scene.background = fogColor.clone();

  // Studio PMREM environment map for PBR specular continuity
  const pmremGenerator = new THREE.PMREMGenerator(renderer);
  const roomEnv = new RoomEnvironment();
  const envTarget = pmremGenerator.fromScene(roomEnv, 0.04);
  scene.environment = envTarget.texture;
  scene.environmentIntensity = 0.26;
  roomEnv.dispose();
  pmremGenerator.dispose();

  // Low, soft late-day / pre-dawn directional key light
  const dirLight = new THREE.DirectionalLight(0xe6c1a0, 1.9);
  dirLight.position.copy(sunDirection).multiplyScalar(220);
  dirLight.target.position.set(0, 0, 0);
  dirLight.castShadow = !isSoftwareGl;

  const shadowSize = isSoftwareGl ? 1024 : 2048;
  dirLight.shadow.mapSize.set(shadowSize, shadowSize);
  dirLight.shadow.camera.left = -135;
  dirLight.shadow.camera.right = 135;
  dirLight.shadow.camera.top = 135;
  dirLight.shadow.camera.bottom = -135;
  dirLight.shadow.camera.near = 40;
  dirLight.shadow.camera.far = 430;
  dirLight.shadow.bias = -0.0005;
  dirLight.shadow.normalBias = 0.045;
  dirLight.shadow.radius = 3.0;

  scene.add(dirLight);
  scene.add(dirLight.target);

  // Cool twilight sky / dark earth hemisphere fill
  const hemiLight = new THREE.HemisphereLight(0x7c8ea6, 0x252a30, 0.72);
  hemiLight.position.set(0, 60, 0);
  scene.add(hemiLight);

  // Layered low-lying mist planes hovering gently near the waterline
  const mistTexture = createMistTexture();
  const mistGroup = new THREE.Group();
  mistGroup.name = 'WaterlineMist';

  const mistGeo = new THREE.PlaneGeometry(1, 1);
  mistGeo.rotateX(-Math.PI / 2);

  const mistEntries = [];
  const mistPlacements = [
    { angle: 0.35, radius: 92, y: 0.85, scaleX: 64, scaleZ: 44, opacity: 0.09, speed: 0.08 },
    { angle: 1.15, radius: 86, y: 1.35, scaleX: 72, scaleZ: 48, opacity: 0.08, speed: -0.06 },
    { angle: 2.05, radius: 96, y: 0.75, scaleX: 58, scaleZ: 42, opacity: 0.1, speed: 0.07 },
    { angle: 2.85, radius: 88, y: 1.55, scaleX: 76, scaleZ: 52, opacity: 0.075, speed: -0.05 },
    { angle: 3.75, radius: 94, y: 0.95, scaleX: 62, scaleZ: 46, opacity: 0.085, speed: 0.09 },
    { angle: 4.55, radius: 84, y: 1.45, scaleX: 68, scaleZ: 44, opacity: 0.08, speed: -0.07 },
    { angle: 5.4, radius: 95, y: 0.8, scaleX: 66, scaleZ: 48, opacity: 0.09, speed: 0.06 },
    { angle: 6.05, radius: 102, y: 1.9, scaleX: 84, scaleZ: 56, opacity: 0.07, speed: -0.04 },
  ];

  mistPlacements.forEach((cfg, idx) => {
    const mat = new THREE.MeshBasicMaterial({
      map: mistTexture,
      color: 0xb7c2cf,
      transparent: true,
      opacity: cfg.opacity,
      depthWrite: false,
      side: THREE.DoubleSide,
      fog: true,
    });

    const plane = new THREE.Mesh(mistGeo, mat);
    const baseX = Math.cos(cfg.angle) * cfg.radius;
    const baseZ = Math.sin(cfg.angle) * cfg.radius;
    plane.position.set(baseX, cfg.y, baseZ);
    plane.rotation.y = cfg.angle + Math.PI * 0.35;
    plane.scale.set(cfg.scaleX, 1, cfg.scaleZ);
    plane.renderOrder = 2;

    mistGroup.add(plane);
    mistEntries.push({
      mesh: plane,
      material: mat,
      baseX,
      baseZ,
      baseOpacity: cfg.opacity,
      phase: idx * 1.17,
      speed: cfg.speed,
    });
  });

  scene.add(mistGroup);

  function update(elapsedSeconds) {
    for (let i = 0; i < mistEntries.length; i++) {
      const m = mistEntries[i];
      const t = elapsedSeconds * m.speed + m.phase;
      m.mesh.position.x = m.baseX + Math.sin(t) * 4.5;
      m.mesh.position.z = m.baseZ + Math.cos(t * 0.85) * 4.5;
      m.material.opacity = m.baseOpacity * (0.85 + 0.15 * Math.sin(t * 1.3));
    }
  }

  function dispose() {
    scene.remove(dirLight);
    scene.remove(dirLight.target);
    scene.remove(hemiLight);
    scene.remove(mistGroup);

    envTarget.dispose();
    mistGeo.dispose();
    mistTexture.dispose();
    for (const m of mistEntries) {
      m.material.dispose();
    }
  }

  return {
    dirLight,
    hemiLight,
    mistGroup,
    update,
    dispose,
  };
}
