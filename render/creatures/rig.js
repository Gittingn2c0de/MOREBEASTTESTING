import * as THREE from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';

/**
 * Single configurable URL constant for the optional MS-Human-700 decimated bone meshes GLB.
 * Can be overridden at runtime via URL query parameter `?bonesUrl=...` or the viewer loader UI.
 */
export const BONES_GLB_URL = '/assets/body/bones_lite.glb';

const _mat4 = new THREE.Matrix4();
const _vecA = new THREE.Vector3();
const _vecB = new THREE.Vector3();
const _vecC = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _box = new THREE.Box3();

const SHARED_UNIT_CYL = new THREE.CylinderGeometry(1, 1, 1, 10, 1);
const SHARED_JOINT_SPHERE = new THREE.SphereGeometry(1, 12, 10);

function orientStrutBetween(mesh, a, b, radius) {
  _dir.subVectors(b, a);
  const len = _dir.length();
  if (len < 1e-5) {
    mesh.visible = false;
    return;
  }
  mesh.visible = true;
  mesh.position.addVectors(a, b).multiplyScalar(0.5);
  _dir.divideScalar(len);
  mesh.quaternion.setFromUnitVectors(_up, _dir);
  mesh.scale.set(radius, len, radius);
}

function getBodyDebugStyle(name) {
  if (name === 'pelvis' || name === 'sacrum') return { jointR: 0.022, strutR: 0.015, color: 0xd6cfc2 };
  if (name.startsWith('femur') || name.startsWith('tibia')) return { jointR: 0.022, strutR: 0.016, color: 0xe3dccf };
  if (name.startsWith('humerus') || name.startsWith('ulna') || name.startsWith('radius')) {
    return { jointR: 0.015, strutR: 0.011, color: 0xe3dccf };
  }
  if (name.startsWith('rib')) return { jointR: 0.005, strutR: 0.005, color: 0xc8c1b4 };
  if (name.startsWith('lumbar') || name.startsWith('thoracic')) return { jointR: 0.011, strutR: 0.014, color: 0xd8d1c5 };
  if (name === 'head_neck') return { jointR: 0.014, strutR: 0.013, color: 0xe3dccf };
  if (name.startsWith('talus') || name.startsWith('calcn') || name.startsWith('toes')) {
    return { jointR: 0.011, strutR: 0.010, color: 0xddd6c8 };
  }
  if (name.startsWith('hand') || name.startsWith('proximal_row')) {
    return { jointR: 0.009, strutR: 0.008, color: 0xddd6c8 };
  }
  return { jointR: 0.009, strutR: 0.008, color: 0xd8d1c5 };
}

function addLocalCapsuleMesh(parent, pos, quatWxyz, radius, halfLen, material, bodyName) {
  const geom = new THREE.CapsuleGeometry(radius, halfLen * 2, 8, 16);
  // MuJoCo capsule local axis is +Z; Three.js CapsuleGeometry aligns along +Y.
  geom.rotateX(Math.PI / 2);
  const mesh = new THREE.Mesh(geom, material);
  mesh.position.set(pos[0], pos[1], pos[2]);
  mesh.quaternion.set(quatWxyz[1], quatWxyz[2], quatWxyz[3], quatWxyz[0]);
  mesh.userData.bodyName = bodyName;
  mesh.userData.isSkinCapsule = true;
  mesh.renderOrder = 2;
  parent.add(mesh);
  return mesh;
}

function addLocalPartMesh(parent, geometry, material, bodyName, px, py, pz, sx = 1, sy = 1, sz = 1) {
  const mesh = new THREE.Mesh(geometry, material);
  mesh.position.set(px, py, pz);
  mesh.scale.set(sx, sy, sz);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  mesh.userData.bodyName = bodyName;
  mesh.userData.isDebugPart = true;
  parent.add(mesh);
  return mesh;
}

/**
 * Create a rigid articulated MS-Human-700 Three.js rig driven by core/body/fk.js.
 */
export function createAnatomicalRig(skeletonData, solver, options = {}) {
  const root = new THREE.Group();
  root.name = 'ms-human-700-rig';

  const bodyNodes = new Array(solver.bodyCount);
  const bodyNodeByName = new Map();
  const bodyBoneGroups = new Array(solver.bodyCount);
  const bodyDebugGroups = new Array(solver.bodyCount);
  const bodyCapsuleGroups = new Array(solver.bodyCount);
  const pickables = [];
  const disposableGeoms = [];
  const disposableMats = [];

  const boneMaterial = new THREE.MeshStandardMaterial({
    color: 0xe6dfd3,
    roughness: 0.56,
    metalness: 0.04,
  });
  const capsuleMaterial = new THREE.MeshStandardMaterial({
    color: 0x5c8ab8,
    roughness: 0.35,
    metalness: 0.05,
    transparent: true,
    opacity: 0.28,
    depthWrite: false,
  });
  const debugHighlightMat = new THREE.MeshStandardMaterial({
    color: 0xe6dfd3,
    roughness: 0.54,
    metalness: 0.05,
  });
  const jointHubMat = new THREE.MeshStandardMaterial({
    color: 0x64748b,
    roughness: 0.42,
    metalness: 0.18,
  });
  const ribMat = new THREE.MeshStandardMaterial({
    color: 0xcbc3b4,
    roughness: 0.62,
    metalness: 0.03,
  });

  disposableMats.push(boneMaterial, capsuleMaterial, debugHighlightMat, jointHubMat, ribMat);

  // 1. Build 80 body nodes matching exact parent hierarchy from skeleton_core.json
  for (let i = 0; i < solver.bodyCount; i++) {
    const b = solver.bodies[i];
    const node = new THREE.Group();
    node.name = b.name;
    node.matrixAutoUpdate = false;
    node.userData.bodyIndex = i;
    node.userData.bodyName = b.name;

    const boneGroup = new THREE.Group();
    boneGroup.name = `${b.name}__bones`;
    node.add(boneGroup);

    const debugGroup = new THREE.Group();
    debugGroup.name = `${b.name}__debug`;
    node.add(debugGroup);

    const capsuleGroup = new THREE.Group();
    capsuleGroup.name = `${b.name}__capsules`;
    capsuleGroup.visible = Boolean(options.showCapsules);
    node.add(capsuleGroup);

    bodyNodes[i] = node;
    bodyNodeByName.set(b.name, node);
    bodyBoneGroups[i] = boneGroup;
    bodyDebugGroups[i] = debugGroup;
    bodyCapsuleGroups[i] = capsuleGroup;

    if (b.parent >= 0) {
      bodyNodes[b.parent].add(node);
    } else {
      root.add(node);
    }
  }

  // 2. Populate 14 skin capsules + anatomical debug rig directly from skeleton_core.json
  for (let i = 0; i < solver.bodyCount; i++) {
    const b = solver.bodies[i];
    const debugGroup = bodyDebugGroups[i];
    const capsuleGroup = bodyCapsuleGroups[i];
    const style = getBodyDebugStyle(b.name);

    // Joint / body origin sphere for non-rib bodies
    const hasMeshGeoms = (b.geoms || []).some((g) => g.type === 'mesh');
    if (hasMeshGeoms && !b.name.startsWith('rib')) {
      const hub = addLocalPartMesh(
        debugGroup,
        SHARED_JOINT_SPHERE,
        jointHubMat,
        b.name,
        0,
        0,
        0,
        style.jointR,
        style.jointR,
        style.jointR
      );
      pickables.push(hub);
    }

    // Strut connecting this body back toward parent origin
    if (b.parent >= 0 && !b.name.startsWith('rib') && !b.name.includes('phant') && b.name !== 'Abdomen') {
      const pPos = b.pos;
      const dist = Math.hypot(pPos[0], pPos[1], pPos[2]);
      if (dist > 0.012) {
        const parentDebug = bodyDebugGroups[b.parent];
        const strut = new THREE.Mesh(SHARED_UNIT_CYL, debugHighlightMat);
        strut.castShadow = true;
        strut.receiveShadow = true;
        _vecA.set(0, 0, 0);
        _vecB.set(pPos[0], pPos[1], pPos[2]);
        orientStrutBetween(strut, _vecA, _vecB, style.strutR);
        // Attribute bone link to parent femur/tibia/humerus when spanning downward limb segments
        const ownerName = b.name.startsWith('tibia') || b.name.startsWith('talus') || b.name.startsWith('ulna') || b.name.startsWith('proximal_row')
          ? solver.bodies[b.parent].name
          : b.name;
        strut.userData.bodyName = ownerName;
        strut.userData.isDebugPart = true;
        parentDebug.add(strut);
        pickables.push(strut);
      }
    }

    // Skin capsules (14 leg skin capsules from skeleton_core.json)
    for (const g of b.geoms || []) {
      if (g.type === 'capsule') {
        const capMesh = addLocalCapsuleMesh(
          capsuleGroup,
          g.pos,
          g.quat,
          g.size[0],
          g.size[1],
          capsuleMaterial,
          b.name
        );
        disposableGeoms.push(capMesh.geometry);
        pickables.push(capMesh);
      }
    }
  }

  // Add anatomical landmarks directly derived from skeleton_core geom/body offsets so debug rig reads clearly
  const pelvisDebug = bodyDebugGroups[solver.getBodyIndex('pelvis')];
  const pelvisCross = addLocalPartMesh(pelvisDebug, SHARED_UNIT_CYL, debugHighlightMat, 'pelvis', -0.056, -0.078, 0, 0.022, 0.165, 0.022);
  pelvisCross.rotation.x = Math.PI / 2;
  const pelvisBowl = addLocalPartMesh(pelvisDebug, SHARED_JOINT_SPHERE, debugHighlightMat, 'pelvis', -0.03, -0.02, 0, 0.085, 0.065, 0.105);
  pickables.push(pelvisCross, pelvisBowl);

  // Patella kneecaps
  for (const side of ['r', 'l']) {
    const pDebug = bodyDebugGroups[solver.getBodyIndex(`patella_${side}`)];
    const pat = addLocalPartMesh(pDebug, SHARED_JOINT_SPHERE, debugHighlightMat, `patella_${side}`, 0.018, 0, 0, 0.018, 0.022, 0.016);
    pickables.push(pat);

    // Forefoot distal phalanx extension beyond toes_r/l origin
    const toeDebug = bodyDebugGroups[solver.getBodyIndex(`toes_${side}`)];
    const toeRod = new THREE.Mesh(SHARED_UNIT_CYL, debugHighlightMat);
    _vecA.set(0, 0, 0);
    _vecB.set(0.058, -0.004, side === 'r' ? 0.005 : -0.005);
    orientStrutBetween(toeRod, _vecA, _vecB, 0.014);
    toeRod.userData.bodyName = `toes_${side}`;
    toeDebug.add(toeRod);
    pickables.push(toeRod);

    // Calcaneal heel counter
    const calcDebug = bodyDebugGroups[solver.getBodyIndex(`calcn_${side}`)];
    const heel = addLocalPartMesh(calcDebug, SHARED_JOINT_SPHERE, debugHighlightMat, `calcn_${side}`, 0.015, 0.01, 0, 0.024, 0.022, 0.022);
    pickables.push(heel);

    // Hand palm + digits proxy
    const handDebug = bodyDebugGroups[solver.getBodyIndex(`hand_${side}`)];
    const palm = addLocalPartMesh(handDebug, SHARED_JOINT_SPHERE, debugHighlightMat, `hand_${side}`, 0.015, -0.055, 0, 0.016, 0.055, 0.026);
    pickables.push(palm);

    // Clavicle lateral span
    const clavDebug = bodyDebugGroups[solver.getBodyIndex(`clavicle_${side}`)];
    const clavStrut = new THREE.Mesh(SHARED_UNIT_CYL, debugHighlightMat);
    _vecA.set(0, 0, 0);
    _vecB.set(-0.01433, 0.02007, side === 'r' ? 0.1355 : -0.1355);
    orientStrutBetween(clavStrut, _vecA, _vecB, 0.011);
    clavStrut.userData.bodyName = `clavicle_${side}`;
    clavDebug.add(clavStrut);
    pickables.push(clavStrut);

    // Scapula plate
    const scapDebug = bodyDebugGroups[solver.getBodyIndex(`scapula_${side}`)];
    const scapPlate = addLocalPartMesh(
      scapDebug,
      SHARED_JOINT_SPHERE,
      ribMat,
      `scapula_${side}`,
      -0.028,
      -0.055,
      side === 'r' ? -0.022 : 0.022,
      0.010,
      0.058,
      0.032
    );
    pickables.push(scapPlate);
  }

  // Ribcage arches using actual rib1..12 body transforms (plus sternum plate)
  for (let n = 1; n <= 12; n++) {
    const halfSpanZ = 0.075 + Math.sin((n / 12) * Math.PI * 0.85) * 0.065;
    const fwdX = 0.055 + Math.sin((n / 12) * Math.PI * 0.78) * 0.065;
    for (const side of ['R', 'L']) {
      const idx = solver.bodyIndexByName.get(`rib${n}_${side}`);
      if (idx === undefined) continue;
      const ribDebug = bodyDebugGroups[idx];
      const zSign = side === 'R' ? 1 : -1;
      const segA = new THREE.Mesh(SHARED_UNIT_CYL, ribMat);
      _vecA.set(0, 0, 0);
      _vecB.set(fwdX * 0.55, -0.018, zSign * halfSpanZ);
      orientStrutBetween(segA, _vecA, _vecB, 0.0055);
      segA.userData.bodyName = `rib${n}_${side}`;
      ribDebug.add(segA);

      if (n <= 9) {
        const segB = new THREE.Mesh(SHARED_UNIT_CYL, ribMat);
        _vecC.set(fwdX, -0.042, zSign * halfSpanZ * 0.45);
        orientStrutBetween(segB, _vecB, _vecC, 0.005);
        segB.userData.bodyName = `rib${n}_${side}`;
        ribDebug.add(segB);
      }
    }
  }
  const sternumDebug = bodyDebugGroups[solver.getBodyIndex('sternum')];
  const sternBar = addLocalPartMesh(sternumDebug, SHARED_UNIT_CYL, debugHighlightMat, 'sternum', 0.01, -0.075, 0, 0.014, 0.145, 0.012);
  pickables.push(sternBar);

  // Skull & jaw at head_neck offsets from skeleton_core.json
  const headDebug = bodyDebugGroups[solver.getBodyIndex('head_neck')];
  const skullDome = addLocalPartMesh(headDebug, SHARED_JOINT_SPHERE, debugHighlightMat, 'head_neck', 0.016, 0.175, 0, 0.088, 0.098, 0.075);
  const jawBlock = addLocalPartMesh(headDebug, SHARED_JOINT_SPHERE, debugHighlightMat, 'head_neck', 0.042, 0.118, 0, 0.052, 0.044, 0.048);
  pickables.push(skullDome, jawBlock);

  // 3. Joint Axes Debug Aid (dynamically positioned at selected body & joint axis)
  const axesHelper = new THREE.Group();
  axesHelper.name = 'selected-joint-axes';
  axesHelper.visible = false;
  const tripod = new THREE.AxesHelper(0.18);
  tripod.renderOrder = 10;
  tripod.material.depthTest = false;
  axesHelper.add(tripod);

  const jointAxisArrow = new THREE.ArrowHelper(
    new THREE.Vector3(0, 0, 1),
    new THREE.Vector3(0, 0, 0),
    0.24,
    0xf59e0b,
    0.042,
    0.024
  );
  jointAxisArrow.line.material.depthTest = false;
  jointAxisArrow.cone.material.depthTest = false;
  jointAxisArrow.renderOrder = 11;
  axesHelper.add(jointAxisArrow);
  root.add(axesHelper);

  let bonesLoaded = false;
  let showBones = true;
  let showDebugRig = true;
  let showCapsules = Boolean(options.showCapsules);
  let showJointAxes = Boolean(options.showJointAxes);
  let selectedJointName = null;
  let selectedBodyName = null;
  let hoveredBodyName = null;

  function syncLayerVisibility() {
    for (let i = 0; i < solver.bodyCount; i++) {
      bodyBoneGroups[i].visible = bonesLoaded && showBones;
      bodyDebugGroups[i].visible = !bonesLoaded || showDebugRig || !showBones;
      bodyCapsuleGroups[i].visible = showCapsules;
    }
    axesHelper.visible = showJointAxes && (selectedJointName !== null || selectedBodyName !== null);
  }

  function updateJointAxisTransform() {
    if (!axesHelper.visible) return;
    let bodyIdx = 0;
    let axisVec = null;
    let pivotPos = null;

    if (selectedJointName && solver.jointByName.has(selectedJointName)) {
      const j = solver.jointByName.get(selectedJointName);
      bodyIdx = j.bodyIndex;
      axisVec = j.axis;
      pivotPos = j.pos;
    } else if (selectedBodyName && solver.bodyIndexByName.has(selectedBodyName)) {
      bodyIdx = solver.bodyIndexByName.get(selectedBodyName);
      const b = solver.bodies[bodyIdx];
      if (b.joints && b.joints.length > 0) {
        axisVec = b.joints[0].axis;
        pivotPos = b.joints[0].pos;
      }
    }

    const off = bodyIdx * 16;
    _mat4.fromArray(solver.worldMatrices, off);
    _mat4.decompose(_vecA, _quat, _vecB);

    if (pivotPos) {
      _vecC.set(pivotPos[0], pivotPos[1], pivotPos[2]).applyQuaternion(_quat);
      _vecA.add(_vecC);
    }

    axesHelper.position.copy(_vecA);
    axesHelper.quaternion.copy(_quat);

    if (axisVec) {
      _dir.set(axisVec[0], axisVec[1], axisVec[2]).normalize();
      jointAxisArrow.setDirection(_dir);
      jointAxisArrow.visible = true;
    } else {
      jointAxisArrow.visible = false;
    }
  }

  function applyPose(fkResult) {
    const locals = fkResult ? fkResult.localMatrices : solver.localMatrices;
    for (let i = 0; i < solver.bodyCount; i++) {
      bodyNodes[i].matrix.fromArray(locals, i * 16);
      bodyNodes[i].matrixWorldNeedsUpdate = true;
    }
    root.updateMatrixWorld(true);
    updateJointAxisTransform();
  }

  // Initial pose sync
  applyPose();
  syncLayerVisibility();

  function clearBones() {
    for (let i = 0; i < solver.bodyCount; i++) {
      const grp = bodyBoneGroups[i];
      while (grp.children.length > 0) {
        const ch = grp.children[0];
        grp.remove(ch);
      }
    }
    bonesLoaded = false;
    syncLayerVisibility();
  }

  async function loadBones(url = options.bonesUrl || BONES_GLB_URL) {
    const loader = new GLTFLoader();
    try {
      const gltf = await loader.loadAsync(url);
      clearBones();

      let matchedBodies = 0;
      let meshCount = 0;
      let triCount = 0;

      // Map GLB nodes named after skeleton_core.json bodies without re-baking hierarchy
      const toAttach = [];
      gltf.scene.traverse((obj) => {
        if (bodyNodeByName.has(obj.name)) {
          toAttach.push({ bodyName: obj.name, sourceNode: obj });
        }
      });

      for (const item of toAttach) {
        const bi = solver.getBodyIndex(item.bodyName);
        const boneGrp = bodyBoneGroups[bi];
        matchedBodies++;

        // Move or clone children meshes preserving local GLB node child transform
        const children = [...item.sourceNode.children];
        for (const ch of children) {
          ch.traverse((sub) => {
            if (sub.isMesh) {
              sub.material = boneMaterial;
              sub.castShadow = true;
              sub.receiveShadow = true;
              sub.userData.bodyName = item.bodyName;
              sub.userData.isBoneMesh = true;
              pickables.push(sub);
              meshCount++;
              const idx = sub.geometry.index;
              const posAttr = sub.geometry.attributes?.position;
              if (idx) triCount += idx.count / 3;
              else if (posAttr) triCount += posAttr.count / 3;
            }
          });
          boneGrp.add(ch);
        }
      }

      if (meshCount === 0) {
        throw new Error(`GLB loaded from "${url}" but contained 0 matching MS-Human-700 bone meshes.`);
      }

      bonesLoaded = true;
      // Once real bone meshes load cleanly, hide stick-figure debug rig unless toggled on
      showDebugRig = false;
      syncLayerVisibility();
      root.updateMatrixWorld(true);

      return { loaded: true, url, matchedBodies, meshCount, triCount: Math.round(triCount), error: null };
    } catch (err) {
      bonesLoaded = false;
      showDebugRig = true;
      syncLayerVisibility();
      const message = err instanceof Error ? err.message : String(err);
      return { loaded: false, url, matchedBodies: 0, meshCount: 0, triCount: 0, error: message };
    }
  }

  function getWorldBounds() {
    root.updateMatrixWorld(true);
    _box.makeEmpty();
    let count = 0;
    for (let i = 0; i < solver.bodyCount; i++) {
      const targetGrp = bonesLoaded && showBones ? bodyBoneGroups[i] : bodyDebugGroups[i];
      targetGrp.traverse((obj) => {
        if (obj.isMesh && obj.visible) {
          _box.expandByObject(obj);
          count++;
        }
      });
    }
    return count > 0
      ? { minY: _box.min.y, maxY: _box.max.y, height: _box.max.y - _box.min.y, source: bonesLoaded && showBones ? 'bones_lite.glb' : 'debug_rig' }
      : { minY: 0, maxY: 0, height: 0, source: 'empty' };
  }

  function dispose() {
    for (const g of disposableGeoms) g.dispose();
    for (const m of disposableMats) m.dispose();
    tripod.geometry.dispose();
    tripod.material.dispose();
    jointAxisArrow.dispose();
  }

  return {
    root,
    bodyNodes,
    bodyNodeByName,
    pickables,
    applyPose,
    loadBones,
    getWorldBounds,
    setShowBones(v) {
      showBones = Boolean(v);
      syncLayerVisibility();
    },
    setShowCapsules(v) {
      showCapsules = Boolean(v);
      syncLayerVisibility();
    },
    setShowDebugRig(v) {
      showDebugRig = Boolean(v);
      syncLayerVisibility();
    },
    setShowJointAxes(v) {
      showJointAxes = Boolean(v);
      syncLayerVisibility();
      updateJointAxisTransform();
    },
    setSelectedJoint(jointName) {
      selectedJointName = jointName;
      if (jointName && solver.jointByName.has(jointName)) {
        selectedBodyName = solver.jointByName.get(jointName).bodyName;
      }
      syncLayerVisibility();
      updateJointAxisTransform();
    },
    setSelectedBody(bodyName) {
      selectedBodyName = bodyName;
      selectedJointName = null;
      syncLayerVisibility();
      updateJointAxisTransform();
    },
    setHoveredBody(bodyName) {
      if (hoveredBodyName === bodyName) return;
      hoveredBodyName = bodyName;
    },
    isBonesLoaded: () => bonesLoaded,
    dispose,
  };
}
