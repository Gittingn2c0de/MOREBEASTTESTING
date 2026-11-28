// Three.js translucent ghost hand renderer + surface depth shadow ring for H1.
// Zero per-frame GC allocations; fog-correct liminal glass-ghost material.

import * as THREE from 'three';
import { HAND_BONE_PAIRS } from '../../core/hands/mapping.js';

const _vA = new THREE.Vector3();
const _vB = new THREE.Vector3();
const _mid = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _quat = new THREE.Quaternion();
const _norm = new THREE.Vector3();

function createHandVisualSlot(scene) {
  const root = new THREE.Group();
  root.visible = false;

  const jointMat = new THREE.MeshStandardMaterial({
    color: 0x9be7ff,
    emissive: 0x3b8ea5,
    emissiveIntensity: 0.42,
    roughness: 0.28,
    metalness: 0.1,
    transparent: true,
    opacity: 0.56,
    depthWrite: false,
    fog: true,
  });

  const boneMat = new THREE.MeshStandardMaterial({
    color: 0x7bcce8,
    emissive: 0x26657c,
    emissiveIntensity: 0.34,
    roughness: 0.32,
    metalness: 0.08,
    transparent: true,
    opacity: 0.42,
    depthWrite: false,
    fog: true,
  });

  const palmMat = new THREE.MeshStandardMaterial({
    color: 0x86d7f2,
    emissive: 0x2e758d,
    emissiveIntensity: 0.32,
    roughness: 0.36,
    metalness: 0.08,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
    fog: true,
  });

  const jointGeo = new THREE.SphereGeometry(1, 10, 8);
  const boneGeo = new THREE.CylinderGeometry(1, 1, 1, 8, 1);
  const palmGeo = new THREE.BoxGeometry(1, 1, 1);

  const jointMeshes = [];
  for (let i = 0; i < 21; i++) {
    const m = new THREE.Mesh(jointGeo, jointMat);
    m.renderOrder = 14;
    m.frustumCulled = false;
    root.add(m);
    jointMeshes.push(m);
  }

  const boneMeshes = [];
  for (let i = 0; i < HAND_BONE_PAIRS.length; i++) {
    const m = new THREE.Mesh(boneGeo, boneMat);
    m.renderOrder = 13;
    m.frustumCulled = false;
    root.add(m);
    boneMeshes.push(m);
  }

  const palmMesh = new THREE.Mesh(palmGeo, palmMat);
  palmMesh.renderOrder = 12;
  palmMesh.frustumCulled = false;
  root.add(palmMesh);

  // Surface depth shadow ring projected directly onto surface beneath hand
  const ringGroup = new THREE.Group();
  const ringGeo = new THREE.RingGeometry(0.45, 0.72, 24);
  ringGeo.rotateX(-Math.PI * 0.5);
  const ringMat = new THREE.MeshBasicMaterial({
    color: 0x8ae2ff,
    transparent: true,
    opacity: 0.45,
    side: THREE.DoubleSide,
    depthWrite: false,
    fog: true,
  });
  const ringMesh = new THREE.Mesh(ringGeo, ringMat);
  ringMesh.renderOrder = 11;
  ringGroup.add(ringMesh);

  const discGeo = new THREE.CircleGeometry(0.44, 24);
  discGeo.rotateX(-Math.PI * 0.5);
  const discMat = new THREE.MeshBasicMaterial({
    color: 0x0b1620,
    transparent: true,
    opacity: 0.28,
    side: THREE.DoubleSide,
    depthWrite: false,
    fog: true,
  });
  const discMesh = new THREE.Mesh(discGeo, discMat);
  discMesh.renderOrder = 10;
  ringGroup.add(discMesh);
  scene.add(ringGroup);
  ringGroup.visible = false;

  scene.add(root);

  return {
    root,
    ringGroup,
    jointMeshes,
    boneMeshes,
    palmMesh,
    ringMat,
    discMat,
    jointMat,
    boneMat,
    palmMat,
    dispose() {
      scene.remove(root);
      scene.remove(ringGroup);
      jointGeo.dispose();
      boneGeo.dispose();
      palmGeo.dispose();
      ringGeo.dispose();
      discGeo.dispose();
      jointMat.dispose();
      boneMat.dispose();
      palmMat.dispose();
      ringMat.dispose();
      discMat.dispose();
    },
  };
}

export function createHandView(scene) {
  const slots = [
    createHandVisualSlot(scene),
    createHandVisualSlot(scene),
  ];

  function update(handsList = [], handScale = 6) {
    const sRatio = Math.max(1, Math.min(12, handScale)) / 6;
    const jointRBase = 0.062 * sRatio;
    const boneRBase = 0.044 * sRatio;

    for (let si = 0; si < slots.length; si++) {
      const slot = slots[si];
      const h = handsList[si];
      if (!h || !Array.isArray(h.jointsWorld) || h.jointsWorld.length < 21 || (h.opacity ?? 1) <= 0.02) {
        slot.root.visible = false;
        slot.ringGroup.visible = false;
        continue;
      }

      const op = Math.max(0, Math.min(1, h.opacity ?? 1));
      const isPinch = h.gesture === 'pinch' || h.heldBodyId;
      const isFist = h.gesture === 'fist';
      const tintHex = h.heldBodyId ? 0xf6c96a : (isPinch ? 0x7ef7c9 : (isFist ? 0xffa878 : 0x8be3ff));

      slot.jointMat.color.setHex(tintHex);
      slot.boneMat.color.setHex(tintHex);
      slot.palmMat.color.setHex(tintHex);
      slot.ringMat.color.setHex(tintHex);

      slot.jointMat.opacity = 0.58 * op;
      slot.boneMat.opacity = 0.42 * op;
      slot.palmMat.opacity = 0.30 * op;
      slot.ringMat.opacity = 0.50 * op;
      slot.discMat.opacity = 0.28 * op;

      slot.root.visible = true;

      // Update 21 joint nodes
      for (let ji = 0; ji < 21; ji++) {
        const pt = h.jointsWorld[ji];
        const jm = slot.jointMeshes[ji];
        jm.position.set(pt.x, pt.y, pt.z);
        const r = (ji === 0 || ji === 5 || ji === 9 || ji === 13 || ji === 17)
          ? jointRBase * 1.18
          : (ji === 4 || ji === 8) ? jointRBase * 1.08 : jointRBase * 0.85;
        jm.scale.setScalar(r);
      }

      // Update 20 bone capsules
      for (let bi = 0; bi < HAND_BONE_PAIRS.length; bi++) {
        const [ia, ib] = HAND_BONE_PAIRS[bi];
        const a = h.jointsWorld[ia];
        const b = h.jointsWorld[ib];
        _vA.set(a.x, a.y, a.z);
        _vB.set(b.x, b.y, b.z);
        _mid.copy(_vA).add(_vB).multiplyScalar(0.5);
        _dir.copy(_vB).sub(_vA);
        const len = Math.max(0.01, _dir.length());
        _dir.divideScalar(len);
        _quat.setFromUnitVectors(_up, _dir);

        const bm = slot.boneMeshes[bi];
        bm.position.copy(_mid);
        bm.quaternion.copy(_quat);
        const r = bi < 6 ? boneRBase * 1.15 : boneRBase;
        bm.scale.set(r, len, r);
      }

      // Update palm cuboid aligned cleanly across wrist(0)->middleMCP(9) & indexMCP(5)->pinkyMCP(17)
      const p0 = h.jointsWorld[0];
      const p5 = h.jointsWorld[5];
      const p9 = h.jointsWorld[9];
      const p17 = h.jointsWorld[17];
      slot.palmMesh.position.set(
        (p0.x + p9.x) * 0.5,
        (p0.y + p9.y) * 0.5,
        (p0.z + p9.z) * 0.5
      );
      const pw = Math.max(0.05, Math.hypot(p5.x - p17.x, p5.y - p17.y, p5.z - p17.z) * 0.88);
      const pl = Math.max(0.05, Math.hypot(p0.x - p9.x, p0.y - p9.y, p0.z - p9.z) * 0.82);
      const pt = 0.11 * sRatio;
      _vA.set(p9.x - p0.x, p9.y - p0.y, p9.z - p0.z).normalize();
      _vB.set(p17.x - p5.x, p17.y - p5.y, p17.z - p5.z).normalize();
      _norm.crossVectors(_vB, _vA).normalize();
      if (_norm.lengthSq() > 0.1) {
        _quat.setFromUnitVectors(_up, _norm);
        slot.palmMesh.quaternion.copy(_quat);
      }
      slot.palmMesh.scale.set(pw, pt, pl);

      // Update surface shadow ring beneath hand
      if (h.shadowRing) {
        slot.ringGroup.visible = true;
        slot.ringGroup.position.set(h.shadowRing.x, h.shadowRing.y, h.shadowRing.z);
        const n = h.shadowRing.normal || { x: 0, y: 1, z: 0 };
        _norm.set(n.x, n.y, n.z).normalize();
        if (_norm.lengthSq() > 0.1) {
          _quat.setFromUnitVectors(_up, _norm);
          slot.ringGroup.quaternion.copy(_quat);
        }
        const ringScale = Math.max(0.35, Math.min(2.2, 0.55 * sRatio + h.shadowRing.distAbove * 0.08));
        slot.ringGroup.scale.setScalar(ringScale);
      } else {
        slot.ringGroup.visible = false;
      }
    }
  }

  function dispose() {
    for (const s of slots) s.dispose();
  }

  return {
    update,
    dispose,
  };
}
