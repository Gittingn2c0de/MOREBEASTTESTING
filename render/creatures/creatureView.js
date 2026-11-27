import * as THREE from 'three';
import { createAnatomicalRig } from './rig.js';

function createContactShadowTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const cx = size * 0.5;
  const grad = ctx.createRadialGradient(cx, cx, size * 0.06, cx, cx, size * 0.48);
  grad.addColorStop(0, 'rgba(10, 14, 20, 0.52)');
  grad.addColorStop(0.5, 'rgba(10, 14, 20, 0.24)');
  grad.addColorStop(1, 'rgba(10, 14, 20, 0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Renders one articulated MS-Human-700 creature on the main island with:
 * - B1 debug/bone rig + 14 translucent skin capsules for clear silhouette readability
 * - Soft local rim fill light so the 1.7 m mannequin reads crisply against terrain
 * - Faint terrain-hugging ground contact shadow
 */
export function createCreatureView(skeletonData, controller, getTerrain) {
  const group = new THREE.Group();
  group.name = 'IslandCreatureRoot';

  const rig = createAnatomicalRig(skeletonData, controller.solver, {
    showCapsules: true,
    showJointAxes: false,
  });

  // Slightly brighten mannequin bone/limb materials so creature stands out clearly against dark island
  rig.root.traverse((obj) => {
    if (obj.isMesh && obj.material && obj.userData.isDebugPart) {
      if (obj.material.color) {
        obj.material.color.setHex(0xf1eadf);
      }
      if (obj.material.emissive) {
        obj.material.emissive.setHex(0x1f2630);
        obj.material.emissiveIntensity = 0.22;
      }
    }
    if (obj.isMesh && obj.material && obj.userData.isSkinCapsule) {
      obj.material.color.setHex(0x88b8e6);
      obj.material.opacity = 0.34;
    }
  });

  group.add(rig.root);

  // Soft silhouette rim light moving with the creature
  const rimLight = new THREE.PointLight(0xdce8fa, 2.6, 8.5, 1.5);
  rimLight.position.set(-1.1, 2.25, 0.9);
  rimLight.castShadow = false;
  rig.root.add(rimLight);

  // Faint ground contact shadow projected on terrain beneath pelvis
  const shadowTex = createContactShadowTexture();
  const shadowGeo = new THREE.PlaneGeometry(1.15, 1.15);
  shadowGeo.rotateX(-Math.PI / 2);
  const shadowMat = new THREE.MeshBasicMaterial({
    map: shadowTex,
    transparent: true,
    opacity: 0.78,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -2,
  });
  const contactShadow = new THREE.Mesh(shadowGeo, shadowMat);
  contactShadow.renderOrder = 3;
  group.add(contactShadow);

  function sync() {
    const state = controller.getTelemetry();
    rig.root.position.set(state.position.x, state.baseY, state.position.z);
    rig.root.rotation.y = state.heading;
    rig.applyPose();

    const terrain = getTerrain ? getTerrain() : null;
    const groundY = terrain ? terrain.sampleHeight(state.position.x, state.position.z) : state.groundY;
    contactShadow.position.set(state.position.x, groundY + 0.035, state.position.z);
    if (terrain) {
      const hX = terrain.sampleHeight(state.position.x + 0.35, state.position.z) -
        terrain.sampleHeight(state.position.x - 0.35, state.position.z);
      const hZ = terrain.sampleHeight(state.position.x, state.position.z + 0.35) -
        terrain.sampleHeight(state.position.x, state.position.z - 0.35);
      contactShadow.rotation.set(Math.atan2(-hZ, 0.7), 0, Math.atan2(hX, 0.7));
    }
    return state;
  }

  function setVisible(v) {
    group.visible = Boolean(v);
  }

  function dispose() {
    rig.dispose();
    shadowGeo.dispose();
    shadowMat.dispose();
    shadowTex.dispose();
  }

  sync();

  return {
    group,
    rig,
    sync,
    setVisible,
    isVisible: () => group.visible,
    dispose,
  };
}
