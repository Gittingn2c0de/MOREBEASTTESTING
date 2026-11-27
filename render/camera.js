import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';

export const CAMERA_MODES = ['free', 'follow', 'overview'];

export function createCameraAndControls({ width, height, domElement, getTerrain, getObstacles, isSoftwareGl }) {
  const camera = new THREE.PerspectiveCamera(46, width / height, 0.35, 5000);
  camera.position.set(132, 58, 138);

  const controls = new OrbitControls(camera, domElement);
  controls.target.set(0, 5, 0);
  controls.enableDamping = !isSoftwareGl;
  controls.dampingFactor = 0.06;
  controls.enablePan = true;
  controls.screenSpacePanning = false;
  controls.rotateSpeed = 0.72;
  controls.zoomSpeed = 0.85;
  controls.panSpeed = 0.75;

  controls.minDistance = 26;
  controls.maxDistance = 310;
  controls.minPolarAngle = 0.12;
  controls.maxPolarAngle = Math.PI * 0.465;

  let mode = 'free';
  let followTargetProvider = null;
  let lastFollowedPos = null;

  function clampAboveSurface() {
    controls.target.x = THREE.MathUtils.clamp(controls.target.x, -110, 110);
    controls.target.z = THREE.MathUtils.clamp(controls.target.z, -110, 110);
    controls.target.y = THREE.MathUtils.clamp(controls.target.y, 0, 28);

    const terrain = getTerrain();
    const groundY = terrain ? terrain.sampleHeight(camera.position.x, camera.position.z) : 0;
    const minGroundClear = mode === 'follow' ? 1.4 : 2.4;
    const minWaterY = mode === 'follow' ? 1.2 : 1.8;
    const minCameraY = Math.max(minWaterY, groundY + minGroundClear);
    if (camera.position.y < minCameraY) {
      camera.position.y = minCameraY;
    }
  }

  function applyOverviewView() {
    camera.position.set(132, 58, 138);
    controls.target.set(0, 5, 0);
    controls.minDistance = 26;
    controls.maxDistance = 310;
    controls.enablePan = true;
    controls.update();
    clampAboveSurface();
  }

  function isChasePosClear(cx, cy, cz) {
    const terrain = getTerrain ? getTerrain() : null;
    if (terrain && terrain.sampleHeight(cx, cz) > cy - 0.8) return false;
    const obstacles = getObstacles ? getObstacles() : null;
    if (obstacles && obstacles.length > 0) {
      for (let i = 0; i < obstacles.length; i++) {
        const o = obstacles[i];
        const r = (o.radius ?? 0.8) + 1.1;
        const dx = cx - o.x;
        const dz = cz - o.z;
        if (dx * dx + dz * dz < r * r && cy < (o.y ?? 0) + (o.height ?? 4) + 1.0) {
          return false;
        }
      }
    }
    return true;
  }

  function applyFollowFrame() {
    const info = followTargetProvider ? followTargetProvider() : null;
    if (!info || !info.position) return;
    const { x, y, z } = info.position;
    const heading = info.heading ?? 0;
    // Try straight behind (+X forward -> behind = heading + PI), then fan out slightly if obstructed
    const offsets = [0, 0.55, -0.55, 1.2, -1.2, Math.PI];
    let camX = x - Math.cos(heading) * 5.0;
    let camY = y + 2.5;
    let camZ = z + Math.sin(heading) * 5.0;
    for (const aOff of offsets) {
      const ang = heading + aOff;
      const candX = x - Math.cos(ang) * 5.0;
      const candZ = z + Math.sin(ang) * 5.0;
      if (isChasePosClear(candX, camY, candZ)) {
        camX = candX;
        camZ = candZ;
        break;
      }
    }

    controls.target.set(x, y, z);
    camera.position.set(camX, camY, camZ);
    lastFollowedPos = { x, y, z };
    controls.minDistance = 2.5;
    controls.maxDistance = 90;
    controls.enablePan = false;
    controls.update();
    clampAboveSurface();
  }

  function setMode(nextMode) {
    if (!CAMERA_MODES.includes(nextMode)) return mode;
    mode = nextMode;
    if (mode === 'follow') {
      controls.minDistance = 2.5;
      controls.maxDistance = 90;
      controls.enablePan = false;
      applyFollowFrame();
    } else if (mode === 'overview') {
      lastFollowedPos = null;
      applyOverviewView();
    } else {
      lastFollowedPos = null;
      controls.minDistance = 8;
      controls.maxDistance = 310;
      controls.enablePan = true;
      controls.update();
      clampAboveSurface();
    }
    return mode;
  }

  function cycleMode() {
    const idx = CAMERA_MODES.indexOf(mode);
    const next = CAMERA_MODES[(idx + 1) % CAMERA_MODES.length];
    return setMode(next);
  }

  function setFollowTarget(provider) {
    followTargetProvider = typeof provider === 'function' ? provider : null;
    if (mode === 'follow') {
      applyFollowFrame();
    }
  }

  controls.addEventListener('change', clampAboveSurface);
  controls.update();
  clampAboveSurface();

  function resize(nextWidth, nextHeight) {
    camera.aspect = nextWidth / Math.max(1, nextHeight);
    camera.updateProjectionMatrix();
  }

  function update() {
    if (mode === 'follow' && followTargetProvider) {
      const info = followTargetProvider();
      if (info && info.position) {
        const { x, y, z } = info.position;
        if (lastFollowedPos) {
          const dx = x - lastFollowedPos.x;
          const dy = y - lastFollowedPos.y;
          const dz = z - lastFollowedPos.z;
          // Shift camera & target smoothly by creature pelvis motion so user orbiting remains undisturbed
          camera.position.x += dx;
          camera.position.y += dy;
          camera.position.z += dz;
          controls.target.set(x, y, z);
        } else {
          controls.target.set(x, y, z);
        }
        lastFollowedPos = { x, y, z };
      }
    }
    controls.update();
    clampAboveSurface();
  }

  function dispose() {
    controls.removeEventListener('change', clampAboveSurface);
    controls.dispose();
  }

  return {
    camera,
    controls,
    resize,
    update,
    dispose,
    setMode,
    cycleMode,
    getMode: () => mode,
    setFollowTarget,
    reframeFollow: applyFollowFrame,
  };
}
