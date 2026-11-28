import * as THREE from 'three';
import {
  AGENT_RADIUS,
  CELL_OBSTACLE,
  CELL_SCRAMBLE,
  CELL_TOO_STEEP,
  CELL_WALKABLE,
  CELL_WATER,
} from '../core/navigation.js';

function writeWalkabilityPixel(rgba, i, cellType) {
  const p = i * 4;
  if (cellType === CELL_WALKABLE) {
    rgba[p] = 44;
    rgba[p + 1] = 192;
    rgba[p + 2] = 92;
    rgba[p + 3] = 180;
  } else if (cellType === CELL_SCRAMBLE) {
    rgba[p] = 234;
    rgba[p + 1] = 179;
    rgba[p + 2] = 24;
    rgba[p + 3] = 198;
  } else if (cellType === CELL_WATER) {
    rgba[p] = 42;
    rgba[p + 1] = 124;
    rgba[p + 2] = 235;
    rgba[p + 3] = 190;
  } else if (cellType === CELL_TOO_STEEP) {
    rgba[p] = 224;
    rgba[p + 1] = 56;
    rgba[p + 2] = 56;
    rgba[p + 3] = 200;
  } else {
    // CELL_OBSTACLE
    rgba[p] = 244;
    rgba[p + 1] = 148;
    rgba[p + 2] = 34;
    rgba[p + 3] = 222;
  }
}

export function createWalkabilityTexture(navigation) {
  const { cols, rows, grid } = navigation;
  const rgba = new Uint8Array(cols * rows * 4);

  for (let i = 0; i < grid.length; i++) {
    writeWalkabilityPixel(rgba, i, grid[i]);
  }

  const texture = new THREE.DataTexture(rgba, cols, rows, THREE.RGBAFormat);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.minFilter = THREE.NearestFilter;
  texture.magFilter = THREE.NearestFilter;
  texture.generateMipmaps = false;
  texture.flipY = false;
  texture.needsUpdate = true;
  return texture;
}

function buildTerrainCircleSegments(terrain, cx, cz, radius, segs, outPositions, lift = 0.16) {
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const x0 = cx + Math.cos(a0) * radius;
    const z0 = cz + Math.sin(a0) * radius;
    const x1 = cx + Math.cos(a1) * radius;
    const z1 = cz + Math.sin(a1) * radius;
    const y0 = Math.max(terrain.waterLevel + 0.08, terrain.sampleHeight(x0, z0)) + lift;
    const y1 = Math.max(terrain.waterLevel + 0.08, terrain.sampleHeight(x1, z1)) + lift;

    outPositions.push(x0, y0, z0, x1, y1, z1);
  }
}

function buildCollisionLines(terrain, objects, agentRadius) {
  const segs = 28;
  const innerPos = [];
  const outerPos = [];

  for (const obj of objects) {
    const rInner = Math.max(0.2, obj.radius ?? 0.5);
    const rOuter = rInner + agentRadius;
    buildTerrainCircleSegments(terrain, obj.x, obj.z, rInner, segs, innerPos, 0.16);
    buildTerrainCircleSegments(terrain, obj.x, obj.z, rOuter, segs, outerPos, 0.16);
  }

  const innerGeo = new THREE.BufferGeometry();
  innerGeo.setAttribute('position', new THREE.Float32BufferAttribute(innerPos, 3));
  const innerMat = new THREE.LineBasicMaterial({
    color: 0xff8c1a,
    fog: false,
  });
  const innerLines = new THREE.LineSegments(innerGeo, innerMat);
  innerLines.name = 'DebugObstacleRadii';

  const outerGeo = new THREE.BufferGeometry();
  outerGeo.setAttribute('position', new THREE.Float32BufferAttribute(outerPos, 3));
  const outerMat = new THREE.LineBasicMaterial({
    color: 0xffd166,
    transparent: true,
    opacity: 0.72,
    fog: false,
  });
  const outerLines = new THREE.LineSegments(outerGeo, outerMat);
  outerLines.name = 'DebugClearanceRadii';

  return {
    innerLines,
    outerLines,
    dispose: () => {
      innerGeo.dispose();
      innerMat.dispose();
      outerGeo.dispose();
      outerMat.dispose();
    },
  };
}

function buildTerrainMarkerRing(terrain, x, z, radius, colorHex) {
  const pos = [];
  buildTerrainCircleSegments(terrain, x, z, radius, 24, pos, 0.25);
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const mat = new THREE.LineBasicMaterial({ color: colorHex, fog: false });
  const mesh = new THREE.LineSegments(geo, mat);
  return {
    mesh,
    dispose: () => {
      geo.dispose();
      mat.dispose();
    },
  };
}

function buildPathPolyline(terrain, path, colorHex = 0x38bdf8, name = 'DebugAStarPath') {
  const points = [];
  for (let i = 0; i < path.length - 1; i++) {
    const a = path[i];
    const b = path[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    const steps = Math.max(1, Math.ceil(segLen / 0.85));
    const startK = i === 0 ? 0 : 1;
    for (let k = startK; k <= steps; k++) {
      const t = k / steps;
      const px = a.x + (b.x - a.x) * t;
      const pz = a.z + (b.z - a.z) * t;
      const py = Math.max(terrain.waterLevel + 0.1, terrain.sampleHeight(px, pz)) + 0.26;
      points.push(new THREE.Vector3(px, py, pz));
    }
  }

  const geo = new THREE.BufferGeometry().setFromPoints(points);
  const mat = new THREE.LineBasicMaterial({
    color: colorHex,
    fog: false,
  });
  const line = new THREE.Line(geo, mat);
  line.name = name;
  line.renderOrder = 10;

  return {
    line,
    dispose: () => {
      geo.dispose();
      mat.dispose();
    },
  };
}

function buildSummitMarkers(terrain, summits = []) {
  const pos = [];
  for (const s of summits) {
    buildTerrainCircleSegments(terrain, s.x, s.z, 1.35, 20, pos, 0.3);
    const h = terrain.sampleHeight(s.x, s.z);
    pos.push(s.x, h + 0.2, s.z, s.x, h + 2.8, s.z);
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  const mat = new THREE.LineBasicMaterial({ color: 0xfbbf24, fog: false });
  const lines = new THREE.LineSegments(geo, mat);
  lines.name = 'DebugSummitMarkers';
  return {
    lines,
    dispose: () => {
      geo.dispose();
      mat.dispose();
    },
  };
}

function computePathLength(path) {
  if (!path || path.length < 2) return 0;
  let total = 0;
  for (let i = 0; i < path.length - 1; i++) {
    total += Math.hypot(path[i + 1].x - path[i].x, path[i + 1].z - path[i].z);
  }
  return total;
}

export function createDebugOverlay({
  scene,
  renderer,
  camera,
  domElement,
  terrainMesh,
  water,
  getContextData,
  hudElements,
}) {
  const debugGroup = new THREE.Group();
  debugGroup.name = 'DebugOverlayGroup';
  debugGroup.visible = false;
  scene.add(debugGroup);

  const raycaster = new THREE.Raycaster();
  const pointerDownPos = { x: 0, y: 0 };

  let enabled = false;
  let heatmapEnabled = false;
  let walkabilityTex = null;
  let heatmapTex = null;
  let collisionDispose = null;
  let summitDispose = null;
  let creaturePathDispose = null;
  let lastCreaturePathRef = null;
  let pathGroup = new THREE.Group();
  pathGroup.name = 'DebugPathTestGroup';
  debugGroup.add(pathGroup);
  let pathDisposers = [];

  let startPoint = null;
  let goalPoint = null;
  let lastClickInfo = null;
  let lastPathResult = null; // null | Array<{x,z}>
  let lastTestState = 'idle'; // 'idle' | 'found' | 'no-path'

  // Physics debug overlay state (P1)
  const physicsDebugFlags = {
    colliders: true,
    contacts: true,
    aabbs: false,
    velocities: true,
    capsule: true,
  };
  const physicsGroup = new THREE.Group();
  physicsGroup.name = 'DebugPhysicsGroup';
  debugGroup.add(physicsGroup);

  const unitBoxEdges = new THREE.EdgesGeometry(new THREE.BoxGeometry(1, 1, 1));
  const unitSphereEdges = new THREE.EdgesGeometry(new THREE.SphereGeometry(1, 10, 8), 18);
  const unitCylEdges = new THREE.EdgesGeometry(new THREE.CylinderGeometry(1, 1, 1, 12), 18);
  const capsuleGeo = new THREE.CapsuleGeometry(0.28, 1.14, 6, 12);
  const capsuleEdges = new THREE.EdgesGeometry(capsuleGeo, 15);

  const matAwake = new THREE.LineBasicMaterial({ color: 0x22d3ee, fog: false });
  const matSleep = new THREE.LineBasicMaterial({ color: 0x64748b, fog: false });
  const matStaticCol = new THREE.LineBasicMaterial({ color: 0xf97316, transparent: true, opacity: 0.72, fog: false });
  const matTerrainHf = new THREE.LineBasicMaterial({ color: 0x2dd4bf, transparent: true, opacity: 0.42, fog: false });
  const matAabb = new THREE.LineBasicMaterial({ color: 0xa3e635, fog: false });
  const matVel = new THREE.LineBasicMaterial({ color: 0xf472b6, fog: false });
  const matCapsule = new THREE.LineBasicMaterial({ color: 0x34d399, fog: false });
  const matContacts = new THREE.PointsMaterial({ color: 0xfacc15, size: 8, sizeAttenuation: false, fog: false });

  let terrainPatchLine = null;
  let lastPatchCenter = { x: Infinity, z: Infinity };
  let staticColLine = null;
  const dynamicWirePool = [];
  const dynamicColGroup = new THREE.Group();
  physicsGroup.add(dynamicColGroup);

  const capsuleMesh = new THREE.LineSegments(capsuleEdges, matCapsule);
  capsuleMesh.name = 'DebugCreatureCapsule';
  capsuleMesh.visible = false;
  physicsGroup.add(capsuleMesh);

  const aabbGeo = new THREE.BufferGeometry();
  const aabbLines = new THREE.LineSegments(aabbGeo, matAabb);
  aabbLines.frustumCulled = false;
  physicsGroup.add(aabbLines);

  const velGeo = new THREE.BufferGeometry();
  const velLines = new THREE.LineSegments(velGeo, matVel);
  velLines.frustumCulled = false;
  physicsGroup.add(velLines);

  const contactsGeo = new THREE.BufferGeometry();
  const contactPoints = new THREE.Points(contactsGeo, matContacts);
  contactPoints.frustumCulled = false;
  contactPoints.renderOrder = 15;
  physicsGroup.add(contactPoints);

  // FPS tracking
  let fpsAccum = 0;
  let fpsFrames = 0;
  let currentFps = 0;
  let lastPerfTs = performance.now();

  function clearPathVisuals() {
    while (pathGroup.children.length > 0) {
      pathGroup.remove(pathGroup.children[0]);
    }
    pathDisposers.forEach((fn) => fn());
    pathDisposers = [];
  }

  function clearCollisionVisuals() {
    if (collisionDispose) {
      collisionDispose();
      collisionDispose = null;
    }
    if (summitDispose) {
      summitDispose();
      summitDispose = null;
    }
    if (creaturePathDispose) {
      creaturePathDispose();
      creaturePathDispose = null;
    }
    lastCreaturePathRef = null;
    if (terrainPatchLine) {
      terrainPatchLine.geometry.dispose();
      physicsGroup.remove(terrainPatchLine);
      terrainPatchLine = null;
    }
    lastPatchCenter = { x: Infinity, z: Infinity };
    if (staticColLine) {
      staticColLine.geometry.dispose();
      physicsGroup.remove(staticColLine);
      staticColLine = null;
    }
    for (let i = debugGroup.children.length - 1; i >= 0; i--) {
      const child = debugGroup.children[i];
      if (child !== pathGroup && child !== physicsGroup) {
        debugGroup.remove(child);
      }
    }
  }

  function refreshCreatureExploreVisuals() {
    const { terrain, goalPlanner } = getContextData();
    if (!goalPlanner) return;
    const planPath = goalPlanner.getActivePath();
    if (planPath === lastCreaturePathRef) return;
    lastCreaturePathRef = planPath;
    if (creaturePathDispose) {
      creaturePathDispose();
      creaturePathDispose = null;
    }
    for (let i = debugGroup.children.length - 1; i >= 0; i--) {
      if (debugGroup.children[i].name === 'DebugCreatureGoalPath') {
        debugGroup.remove(debugGroup.children[i]);
      }
    }
    if (planPath && planPath.length >= 2) {
      const poly = buildPathPolyline(terrain, planPath, 0xf59e0b, 'DebugCreatureGoalPath');
      debugGroup.add(poly.line);
      creaturePathDispose = poly.dispose;
    }
  }

  function pushBoxWireframeSegments(pos, center, hx, hy, hz, rotQ = null) {
    const corners = [
      [-hx, -hy, -hz], [hx, -hy, -hz], [hx, -hy, hz], [-hx, -hy, hz],
      [-hx, hy, -hz], [hx, hy, -hz], [hx, hy, hz], [-hx, hy, hz],
    ];
    const tmp = new THREE.Vector3();
    const q = rotQ ? new THREE.Quaternion(rotQ.x, rotQ.y, rotQ.z, rotQ.w) : null;
    const worldCorners = corners.map(([cx, cy, cz]) => {
      tmp.set(cx, cy, cz);
      if (q) tmp.applyQuaternion(q);
      return [center[0] + tmp.x, center[1] + tmp.y, center[2] + tmp.z];
    });
    const edges = [
      [0, 1], [1, 2], [2, 3], [3, 0],
      [4, 5], [5, 6], [6, 7], [7, 4],
      [0, 4], [1, 5], [2, 6], [3, 7],
    ];
    for (const [a, b] of edges) {
      pos.push(...worldCorners[a], ...worldCorners[b]);
    }
  }

  function buildStaticColliderWireframe(terrain, placement) {
    const pos = [];
    for (const o of placement.objects) {
      if (o.type === 'tree') {
        const r = o.radius * 0.92;
        const h = Math.max(2.4, o.height * 0.88);
        const segs = 10;
        for (let i = 0; i < segs; i++) {
          const a0 = (i / segs) * Math.PI * 2;
          const a1 = ((i + 1) / segs) * Math.PI * 2;
          const x0 = o.x + Math.cos(a0) * r; const z0 = o.z + Math.sin(a0) * r;
          const x1 = o.x + Math.cos(a1) * r; const z1 = o.z + Math.sin(a1) * r;
          pos.push(x0, o.y, z0, x1, o.y, z1);
          pos.push(x0, o.y + h, z0, x1, o.y + h, z1);
          if (i % 2 === 0) pos.push(x0, o.y, z0, x0, o.y + h, z0);
        }
      } else if (o.type === 'structure') {
        const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, o.rotation, 0));
        const localParts = [
          { size: [5.15, 0.72, 4.15], off: [0, 0.0, 0] },
          { size: [4.8, 2.45, 0.28], off: [0, 1.585, -1.76] },
          { size: [1.82, 2.45, 0.28], off: [-1.49, 1.585, 1.76] },
          { size: [1.82, 2.45, 0.28], off: [1.49, 1.585, 1.76] },
          { size: [1.24, 0.44, 0.28], off: [0, 2.6, 1.76] },
          { size: [0.28, 2.45, 3.8], off: [-2.26, 1.585, 0] },
          { size: [0.28, 2.45, 3.8], off: [2.26, 1.585, 0] },
        ];
        const tmp = new THREE.Vector3();
        for (const lp of localParts) {
          tmp.set(lp.off[0], lp.off[1], lp.off[2]).applyQuaternion(q);
          pushBoxWireframeSegments(
            pos,
            [o.x + tmp.x, o.y + tmp.y, o.z + tmp.z],
            lp.size[0] * 0.5,
            lp.size[1] * 0.5,
            lp.size[2] * 0.5,
            q
          );
        }
      } else {
        // rock & landmark wireframe cylinder/dome
        const r = Math.max(0.25, o.radius * 0.95);
        const h = Math.max(0.45, o.height);
        const segs = 12;
        for (let i = 0; i < segs; i++) {
          const a0 = (i / segs) * Math.PI * 2;
          const a1 = ((i + 1) / segs) * Math.PI * 2;
          const x0 = o.x + Math.cos(a0) * r; const z0 = o.z + Math.sin(a0) * r;
          const x1 = o.x + Math.cos(a1) * r; const z1 = o.z + Math.sin(a1) * r;
          pos.push(x0, o.y + 0.05, z0, x1, o.y + 0.05, z1);
          pos.push(x0, o.y + h * 0.72, z0, x1, o.y + h * 0.72, z1);
          if (i % 3 === 0) pos.push(x0, o.y + 0.05, z0, x0, o.y + h * 0.72, z0);
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    const lines = new THREE.LineSegments(geo, matStaticCol);
    lines.name = 'DebugStaticColliders';
    return lines;
  }

  function rebuildTerrainPatchWireframe(terrain, cx, cz) {
    const ha = terrain.heightAccess;
    const step = ha ? ha.step : terrain.worldSize / terrain.segments;
    const halfW = terrain.worldSize * 0.5;
    const ixCenter = Math.round((cx + halfW) / step);
    const izCenter = Math.round((cz + halfW) / step);
    const span = 8;
    const minIx = Math.max(0, ixCenter - span);
    const maxIx = Math.min(terrain.segments - 1, ixCenter + span);
    const minIz = Math.max(0, izCenter - span);
    const maxIz = Math.min(terrain.segments - 1, izCenter + span);
    const pos = [];
    const lift = 0.04;
    const g = (ix, iz) => {
      const x = -halfW + ix * step;
      const z = -halfW + iz * step;
      const y = (ha ? ha.getHeight(x, z) : terrain.sampleHeight(x, z)) + lift;
      return [x, y, z];
    };
    for (let iz = minIz; iz <= maxIz; iz++) {
      for (let ix = minIx; ix <= maxIx; ix++) {
        const p00 = g(ix, iz);
        const p10 = g(ix + 1, iz);
        const p01 = g(ix, iz + 1);
        const p11 = g(ix + 1, iz + 1);
        // Triangle split matches Rapier heightfield diagonal (p10 <-> p01)
        pos.push(...p00, ...p10, ...p10, ...p01, ...p01, ...p00);
        pos.push(...p10, ...p11, ...p11, ...p01);
      }
    }
    if (!terrainPatchLine) {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      terrainPatchLine = new THREE.LineSegments(geo, matTerrainHf);
      terrainPatchLine.name = 'DebugHeightfieldPatch';
      physicsGroup.add(terrainPatchLine);
    } else {
      terrainPatchLine.geometry.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      terrainPatchLine.geometry.computeBoundingSphere();
    }
    lastPatchCenter = { x: cx, z: cz };
  }

  function refreshPhysicsVisuals() {
    if (!enabled) return;
    const { terrain, placement, getPhysicsSnapshot, getCreatureTelemetry } = getContextData();
    const snap = getPhysicsSnapshot ? getPhysicsSnapshot() : null;
    const ct = getCreatureTelemetry ? getCreatureTelemetry() : null;

    physicsGroup.visible = Boolean(snap?.ready);
    if (!snap?.ready) return;

    // 1. Local heightfield triangle collider patch around creature (or first dynamic body)
    if (physicsDebugFlags.colliders) {
      if (!staticColLine) {
        staticColLine = buildStaticColliderWireframe(terrain, placement);
        physicsGroup.add(staticColLine);
      }
      staticColLine.visible = true;

      const patchTarget = ct?.position || snap.bodies?.[0]?.position || { x: 0, z: 0 };
      if (!terrainPatchLine || Math.hypot(patchTarget.x - lastPatchCenter.x, patchTarget.z - lastPatchCenter.z) > 2.0) {
        rebuildTerrainPatchWireframe(terrain, patchTarget.x, patchTarget.z);
      }
      if (terrainPatchLine) terrainPatchLine.visible = true;
    } else {
      if (staticColLine) staticColLine.visible = false;
      if (terrainPatchLine) terrainPatchLine.visible = false;
    }

    // 2. Dynamic body colliders (awake cyan vs sleeping slate)
    dynamicColGroup.visible = physicsDebugFlags.colliders;
    let poolUsed = 0;
    const bodyPosVec = new THREE.Vector3();
    const bodyQuat = new THREE.Quaternion();
    const partPosVec = new THREE.Vector3();
    const partQuat = new THREE.Quaternion();

    if (physicsDebugFlags.colliders) {
      for (let i = 0; i < snap.bodies.length; i++) {
        const b = snap.bodies[i];
        bodyPosVec.set(b.position.x, b.position.y, b.position.z);
        bodyQuat.set(b.rotation.x, b.rotation.y, b.rotation.z, b.rotation.w);
        const parts = b.parts && b.parts.length > 0
          ? b.parts
          : [{ shape: b.shape || 'box', halfExtents: b.halfExtents, pos: [0, 0, 0], rot: { x: 0, y: 0, z: 0, w: 1 } }];

        for (let pi = 0; pi < parts.length; pi++) {
          const part = parts[pi];
          let wireObj = dynamicWirePool[poolUsed];
          const targetGeo = part.shape === 'sphere'
            ? unitSphereEdges
            : part.shape === 'cylinder' || part.shape === 'capsule' || part.shape === 'cone'
              ? unitCylEdges
              : unitBoxEdges;

          if (!wireObj) {
            wireObj = new THREE.LineSegments(targetGeo, b.sleeping ? matSleep : matAwake);
            dynamicWirePool.push(wireObj);
            dynamicColGroup.add(wireObj);
          } else {
            if (wireObj.geometry !== targetGeo) wireObj.geometry = targetGeo;
            wireObj.material = b.sleeping ? matSleep : matAwake;
          }

          partPosVec.set(part.pos?.[0] || 0, part.pos?.[1] || 0, part.pos?.[2] || 0).applyQuaternion(bodyQuat).add(bodyPosVec);
          partQuat.set(part.rot?.x || 0, part.rot?.y || 0, part.rot?.z || 0, part.rot?.w ?? 1);
          wireObj.position.copy(partPosVec);
          wireObj.quaternion.copy(bodyQuat).multiply(partQuat);

          if (part.shape === 'sphere') {
            const r = Math.max(0.03, part.radius || b.halfExtents.x);
            wireObj.scale.set(r, r, r);
          } else if (part.shape === 'cylinder' || part.shape === 'capsule' || part.shape === 'cone') {
            const r = Math.max(0.03, part.radius || b.halfExtents.x);
            const h = Math.max(0.05, part.height || b.halfExtents.y * 2);
            wireObj.scale.set(r, h, r);
          } else {
            const hx = part.halfExtents?.x || b.halfExtents.x;
            const hy = part.halfExtents?.y || b.halfExtents.y;
            const hz = part.halfExtents?.z || b.halfExtents.z;
            wireObj.scale.set(hx * 2, hy * 2, hz * 2);
          }
          wireObj.visible = true;
          poolUsed++;
        }
      }
    }
    for (let i = poolUsed; i < dynamicWirePool.length; i++) {
      dynamicWirePool[i].visible = false;
    }

    // 3. Creature KCC capsule
    if (physicsDebugFlags.capsule && snap.creatureCapsule) {
      capsuleMesh.visible = true;
      capsuleMesh.position.set(
        snap.creatureCapsule.position.x,
        snap.creatureCapsule.position.y,
        snap.creatureCapsule.position.z
      );
    } else {
      capsuleMesh.visible = false;
    }

    // 4. Body AABBs
    if (physicsDebugFlags.aabbs && snap.bodies.length > 0) {
      const aabbPos = [];
      for (const b of snap.bodies) {
        const ah = b.aabbHalfExtents || b.halfExtents;
        pushBoxWireframeSegments(aabbPos, [b.position.x, b.position.y, b.position.z], ah.x, ah.y, ah.z, null);
      }
      aabbGeo.setAttribute('position', new THREE.Float32BufferAttribute(aabbPos, 3));
      aabbGeo.computeBoundingSphere();
      aabbLines.visible = true;
    } else {
      aabbLines.visible = false;
    }

    // 5. Velocity vectors
    if (physicsDebugFlags.velocities && snap.bodies.length > 0) {
      const velPos = [];
      for (const b of snap.bodies) {
        const spd = Math.hypot(b.linvel.x, b.linvel.y, b.linvel.z);
        if (spd < 0.04) continue;
        const x0 = b.position.x; const y0 = b.position.y; const z0 = b.position.z;
        const x1 = x0 + b.linvel.x * 0.55;
        const y1 = y0 + b.linvel.y * 0.55;
        const z1 = z0 + b.linvel.z * 0.55;
        velPos.push(x0, y0, z0, x1, y1, z1);
        velPos.push(x1 - 0.08, y1, z1, x1 + 0.08, y1, z1);
      }
      velGeo.setAttribute('position', new THREE.Float32BufferAttribute(velPos, 3));
      velGeo.computeBoundingSphere();
      velLines.visible = velPos.length > 0;
    } else {
      velLines.visible = false;
    }

    // 6. Active contact manifold points
    if (physicsDebugFlags.contacts && snap.activeContacts.length > 0) {
      const cPos = [];
      for (const pt of snap.activeContacts) {
        cPos.push(pt.x, pt.y + 0.02, pt.z);
      }
      contactsGeo.setAttribute('position', new THREE.Float32BufferAttribute(cPos, 3));
      contactsGeo.computeBoundingSphere();
      contactPoints.visible = true;
    } else {
      contactPoints.visible = false;
    }
  }

  function updateHeatmapTexture(visitTracker) {
    if (!visitTracker) return;
    const rgba = visitTracker.buildHeatmapRgba();
    if (!heatmapTex || heatmapTex.image.width !== visitTracker.cols || heatmapTex.image.height !== visitTracker.rows) {
      if (heatmapTex) heatmapTex.dispose();
      heatmapTex = new THREE.DataTexture(rgba, visitTracker.cols, visitTracker.rows, THREE.RGBAFormat);
      heatmapTex.colorSpace = THREE.SRGBColorSpace;
      heatmapTex.minFilter = THREE.NearestFilter;
      heatmapTex.magFilter = THREE.NearestFilter;
      heatmapTex.generateMipmaps = false;
      heatmapTex.flipY = false;
    } else {
      heatmapTex.image.data.set(rgba);
    }
    heatmapTex.needsUpdate = true;
    if (heatmapEnabled) {
      const { terrain } = getContextData();
      terrainMesh.setHeatmapOverlay(true, heatmapTex, terrain.worldSize);
    }
  }

  function rebuildData() {
    const { terrain, placement, goalPlanner } = getContextData();
    const navigation = placement.navigation;

    if (walkabilityTex) {
      walkabilityTex.dispose();
    }
    walkabilityTex = createWalkabilityTexture(navigation);

    clearCollisionVisuals();
    const rings = buildCollisionLines(terrain, placement.objects, navigation.agentRadius ?? AGENT_RADIUS);
    debugGroup.add(rings.innerLines);
    debugGroup.add(rings.outerLines);
    collisionDispose = rings.dispose;

    if (goalPlanner?.summits?.length) {
      const sm = buildSummitMarkers(terrain, goalPlanner.summits);
      debugGroup.add(sm.lines);
      summitDispose = sm.dispose;
    }

    if (goalPlanner?.visitTracker) {
      updateHeatmapTexture(goalPlanner.visitTracker);
    }

    // Reset click test state cleanly for the new island/seed
    startPoint = placement.pathEndpoints?.start
      ? { x: placement.pathEndpoints.start.x, z: placement.pathEndpoints.start.z }
      : navigation.findNearestWalkable(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z, 35);
    goalPoint = null;
    lastClickInfo = null;
    lastPathResult = null;
    lastTestState = 'idle';
    clearPathVisuals();

    if (enabled) {
      terrainMesh.setDebugOverlay(true, walkabilityTex, terrain.worldSize);
      water.setDebugOverlay(true, walkabilityTex, terrain.worldSize);
      refreshCreatureExploreVisuals();
    }
    if (heatmapEnabled && heatmapTex) {
      terrainMesh.setHeatmapOverlay(true, heatmapTex, terrain.worldSize);
    }
    updateHudText();
  }

  function redrawPathVisuals() {
    clearPathVisuals();
    const { terrain } = getContextData();

    if (startPoint) {
      const startMarker = buildTerrainMarkerRing(terrain, startPoint.x, startPoint.z, 0.72, 0x4ade80);
      pathGroup.add(startMarker.mesh);
      pathDisposers.push(startMarker.dispose);
    }

    if (goalPoint) {
      const goalColor = lastTestState === 'no-path' ? 0xf87171 : 0x38bdf8;
      const goalMarker = buildTerrainMarkerRing(terrain, goalPoint.x, goalPoint.z, 0.72, goalColor);
      pathGroup.add(goalMarker.mesh);
      pathDisposers.push(goalMarker.dispose);
    }

    if (lastPathResult && lastPathResult.length >= 2) {
      const poly = buildPathPolyline(terrain, lastPathResult);
      pathGroup.add(poly.line);
      pathDisposers.push(poly.dispose);
    }
  }

  function evaluateClick(x, z, isShift) {
    const { terrain, placement } = getContextData();
    const navigation = placement.navigation;
    const height = terrain.sampleHeight(x, z);
    const slopeDeg = terrain.slopeDegreesAt(x, z);
    const walkable = navigation.isWalkable(x, z);
    const cellType = navigation.getCellType(x, z);

    lastClickInfo = {
      x: Number(x.toFixed(2)),
      z: Number(z.toFixed(2)),
      height: Number(height.toFixed(2)),
      slopeDegrees: Number(slopeDeg.toFixed(1)),
      walkable,
      cellType,
    };

    if (isShift) {
      startPoint = { x, z };
    } else {
      if (!startPoint) {
        startPoint =
          placement.pathEndpoints?.start ??
          navigation.findNearestWalkable(terrain.features.meadowCenter.x, terrain.features.meadowCenter.z, 35);
      }
      goalPoint = { x, z };
    }

    if (startPoint && goalPoint) {
      const path = navigation.findPath(startPoint, goalPoint, { allowScramble: true });
      if (path && path.length >= 2) {
        lastPathResult = path;
        lastTestState = 'found';
      } else {
        lastPathResult = null;
        lastTestState = 'no-path';
      }
    } else {
      lastPathResult = null;
      lastTestState = startPoint && !navigation.isWalkable(startPoint.x, startPoint.z) ? 'no-path' : 'idle';
    }

    redrawPathVisuals();
    updateHudText();
  }

  function updateHudText() {
    if (!hudElements || (!enabled && !heatmapEnabled)) return;

    const { placement, goalPlanner, getCreatureTelemetry } = getContextData();
    const navStats = placement.navigation.getStats();

    if (hudElements.perfEl) {
      const tris = renderer.info.render.triangles;
      const calls = renderer.info.render.calls;
      const fpsDisplay =
        currentFps <= 0
          ? '...'
          : currentFps < 10
            ? currentFps.toFixed(1)
            : String(Math.round(currentFps));
      hudElements.perfEl.textContent = `${fpsDisplay} FPS | ${tris.toLocaleString()} tris | ${calls} calls`;
    }

    if (hudElements.navEl) {
      const walkPct = (navStats.walkableLandFraction * 100).toFixed(1);
      const scramPct = (navStats.scrambleLandFraction * 100).toFixed(1);
      const reachPct = (navStats.scrambleReachableFractionFromCenter * 100).toFixed(1);
      hudElements.navEl.textContent = `Walk<=30°: ${walkPct}% | +Scramble<=40°: ${scramPct}% (+${navStats.expansionPct}%) | Reach: ${reachPct}%`;
    }

    if (hudElements.goalEl && goalPlanner) {
      const stats = goalPlanner.getStats();
      const ch = stats.lastDecision?.chosen;
      const ct = getCreatureTelemetry ? getCreatureTelemetry() : null;
      const posTxt = ct ? `h=${ct.groundY.toFixed(1)}m s=${ct.slopeDeg.toFixed(0)}° ${ct.scrambling ? '[SCRAMBLE]' : ''}` : '';
      if (ch) {
        const kind = ch.isSummit ? `Summit ${ch.id}` : 'Terrain';
        hudElements.goalEl.textContent =
          `Goal #${stats.goalCount} (${kind} @ ${ch.height}m, w=${ch.totalWeight}: elev=${ch.normHeight} nov=${ch.novelty} vis=${ch.vista}) | Summits=${stats.visitedSummits.length}/${stats.summitCount} | ${posTxt}`;
      } else {
        hudElements.goalEl.textContent = `Summits: ${stats.summitCount} | ${posTxt}`;
      }
    }

    if (hudElements.clickEl) {
      if (!lastClickInfo) {
        hudElements.clickEl.textContent = 'Click terrain: set goal | Shift+click: set start';
      } else {
        const walkLabel = lastClickInfo.walkable ? 'Yes' : lastClickInfo.cellType === CELL_SCRAMBLE ? 'Scramble' : 'No';
        let pathLabel = 'Select goal';
        if (lastTestState === 'no-path') {
          pathLabel = 'no path';
        } else if (lastTestState === 'found' && lastPathResult) {
          const dist = computePathLength(lastPathResult).toFixed(1);
          pathLabel = `${lastPathResult.length} pts (${dist} m)`;
        }
        hudElements.clickEl.textContent =
          `(${lastClickInfo.x}, ${lastClickInfo.z}) | h: ${lastClickInfo.height} m | ` +
          `slope: ${lastClickInfo.slopeDegrees}° | walkable: ${walkLabel} | path: ${pathLabel}`;
      }
    }

    if (hudElements.physicsPerfEl) {
      const { getPhysicsSnapshot } = getContextData();
      const ps = getPhysicsSnapshot ? getPhysicsSnapshot() : null;
      if (ps?.ready) {
        const thTxt = ps.nearestThreat
          ? ` | threat: ${ps.nearestThreat.id} t=${ps.nearestThreat.timeToImpact}s`
          : '';
        hudElements.physicsPerfEl.textContent =
          `Physics: bodies ${ps.bodyCount}/${ps.maxDynamicBodies} (${ps.awakeCount} awake) | step ${ps.lastStepMs.toFixed(2)} ms | contacts ${ps.contactsPerStep}${thTxt}`;
      } else {
        hudElements.physicsPerfEl.textContent = 'Physics: initializing...';
      }
    }
  }

  function onPointerDown(event) {
    if (!enabled || event.button !== 0) return;
    pointerDownPos.x = event.clientX;
    pointerDownPos.y = event.clientY;
  }

  function onPointerUp(event) {
    if (!enabled || event.button !== 0) return;
    const moveDist = Math.hypot(event.clientX - pointerDownPos.x, event.clientY - pointerDownPos.y);
    if (moveDist > 5) return; // Ignore orbit drags

    const rect = domElement.getBoundingClientRect();
    const ndc = new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1
    );

    raycaster.setFromCamera(ndc, camera);
    const hits = raycaster.intersectObjects([terrainMesh.mesh, water.mesh], false);
    if (hits.length === 0) return;

    const pt = hits[0].point;
    evaluateClick(pt.x, pt.z, event.shiftKey);
  }

  domElement.addEventListener('pointerdown', onPointerDown);
  domElement.addEventListener('pointerup', onPointerUp);

  function setEnabled(nextEnabled) {
    enabled = Boolean(nextEnabled);
    debugGroup.visible = enabled;

    const { terrain } = getContextData();
    terrainMesh.setDebugOverlay(enabled, walkabilityTex, terrain.worldSize);
    water.setDebugOverlay(enabled, walkabilityTex, terrain.worldSize);

    if (hudElements?.panelEl) {
      hudElements.panelEl.hidden = !enabled;
    }
    if (enabled) {
      lastPerfTs = performance.now();
      fpsAccum = 0;
      fpsFrames = 0;
      refreshCreatureExploreVisuals();
      refreshPhysicsVisuals();
      redrawPathVisuals();
      updateHudText();
    }
  }

  function setHeatmapEnabled(nextEnabled) {
    heatmapEnabled = Boolean(nextEnabled);
    const { terrain, goalPlanner } = getContextData();
    if (goalPlanner?.visitTracker) {
      updateHeatmapTexture(goalPlanner.visitTracker);
    }
    terrainMesh.setHeatmapOverlay(heatmapEnabled, heatmapTex, terrain.worldSize);
  }

  function refreshVisuals() {
    if (enabled) {
      refreshCreatureExploreVisuals();
      refreshPhysicsVisuals();
    }
    const { goalPlanner } = getContextData();
    if (heatmapEnabled && goalPlanner?.visitTracker) {
      updateHeatmapTexture(goalPlanner.visitTracker);
    }
  }

  function tickPerf() {
    const now = performance.now();
    const dt = now - lastPerfTs;
    lastPerfTs = now;
    if (dt > 0 && dt < 20000) {
      fpsAccum += dt;
      fpsFrames++;
      const instFps = 1000 / dt;
      if (currentFps === 0) {
        currentFps = instFps;
      }
      if (fpsAccum >= 250 || fpsFrames === 1) {
        const avgFps = (fpsFrames * 1000) / Math.max(1, fpsAccum);
        currentFps = currentFps * 0.4 + avgFps * 0.6;
        if (fpsAccum >= 250) {
          fpsAccum = 0;
          fpsFrames = 0;
        }
        if (enabled) {
          updateHudText();
        }
      }
    }
  }

  rebuildData();

  return {
    isEnabled: () => enabled,
    setEnabled,
    isHeatmapEnabled: () => heatmapEnabled,
    setHeatmapEnabled,
    updateHeatmapTexture,
    rebuildData,
    updateWalkabilityRegion: (bounds = null) => {
      if (!walkabilityTex) return;
      const { placement } = getContextData();
      const navigation = placement?.navigation;
      if (!navigation) return;
      const { cols, rows, grid, cellSize, worldSize } = navigation;
      const halfWorld = worldSize * 0.5;
      const rgba = walkabilityTex.image.data;
      const minIx = bounds ? Math.max(0, Math.floor((bounds.minX + halfWorld) / cellSize) - 1) : 0;
      const maxIx = bounds ? Math.min(cols - 1, Math.ceil((bounds.maxX + halfWorld) / cellSize) + 1) : cols - 1;
      const minIz = bounds ? Math.max(0, Math.floor((bounds.minZ + halfWorld) / cellSize) - 1) : 0;
      const maxIz = bounds ? Math.min(rows - 1, Math.ceil((bounds.maxZ + halfWorld) / cellSize) + 1) : rows - 1;
      for (let iz = minIz; iz <= maxIz; iz++) {
        for (let ix = minIx; ix <= maxIx; ix++) {
          const idx = iz * cols + ix;
          writeWalkabilityPixel(rgba, idx, grid[idx]);
        }
      }
      walkabilityTex.needsUpdate = true;
      lastPatchCenter = { x: Infinity, z: Infinity };
      if (enabled) {
        refreshPhysicsVisuals();
        updateHudText();
      }
    },
    refreshVisuals,
    tickPerf,
    setPhysicsDebugFlags: (flags = {}) => {
      Object.assign(physicsDebugFlags, flags);
      refreshPhysicsVisuals();
    },
    getPhysicsDebugFlags: () => ({ ...physicsDebugFlags }),
    testClickAt: (x, z, isShift = false) => {
      evaluateClick(x, z, isShift);
      return {
        clickInfo: lastClickInfo,
        path: lastPathResult,
        status: lastTestState,
      };
    },
    getTestState: () => ({
      start: startPoint,
      goal: goalPoint,
      clickInfo: lastClickInfo,
      path: lastPathResult,
      status: lastTestState,
    }),
    dispose: () => {
      domElement.removeEventListener('pointerdown', onPointerDown);
      domElement.removeEventListener('pointerup', onPointerUp);
      clearCollisionVisuals();
      clearPathVisuals();
      unitBoxEdges.dispose();
      unitSphereEdges.dispose();
      unitCylEdges.dispose();
      capsuleGeo.dispose();
      capsuleEdges.dispose();
      aabbGeo.dispose();
      velGeo.dispose();
      contactsGeo.dispose();
      matAwake.dispose();
      matSleep.dispose();
      matStaticCol.dispose();
      matTerrainHf.dispose();
      matAabb.dispose();
      matVel.dispose();
      matCapsule.dispose();
      matContacts.dispose();
      if (walkabilityTex) walkabilityTex.dispose();
      if (heatmapTex) heatmapTex.dispose();
      scene.remove(debugGroup);
    },
  };
}
