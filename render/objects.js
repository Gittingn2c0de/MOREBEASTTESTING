import * as THREE from 'three';
import { createNoise, createRng, hashSeed } from '../core/noise.js';

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function mergeGeometriesSimple(geometries) {
  let totalVerts = 0;
  let totalIndices = 0;

  for (const geo of geometries) {
    totalVerts += geo.attributes.position.count;
    totalIndices += geo.index ? geo.index.count : geo.attributes.position.count;
  }

  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 3);
  const indices = new Uint32Array(totalIndices);

  let vertOffset = 0;
  let idxOffset = 0;

  for (const geo of geometries) {
    const posAttr = geo.attributes.position;
    const normAttr = geo.attributes.normal;
    const colAttr = geo.attributes.color;
    const count = posAttr.count;

    positions.set(posAttr.array, vertOffset * 3);
    if (normAttr) {
      normals.set(normAttr.array, vertOffset * 3);
    }
    if (colAttr) {
      colors.set(colAttr.array, vertOffset * 3);
    } else {
      for (let i = 0; i < count * 3; i++) {
        colors[vertOffset * 3 + i] = 1;
      }
    }

    if (geo.index) {
      const srcIdx = geo.index.array;
      for (let i = 0; i < srcIdx.length; i++) {
        indices[idxOffset + i] = srcIdx[i] + vertOffset;
      }
      idxOffset += srcIdx.length;
    } else {
      for (let i = 0; i < count; i++) {
        indices[idxOffset + i] = vertOffset + i;
      }
      idxOffset += count;
    }

    vertOffset += count;
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.computeBoundingSphere();
  return merged;
}

function setConstantColor(geometry, colorHex) {
  const count = geometry.attributes.position.count;
  const colors = new Float32Array(count * 3);
  const c = new THREE.Color(colorHex);
  for (let i = 0; i < count; i++) {
    colors[i * 3] = c.r;
    colors[i * 3 + 1] = c.g;
    colors[i * 3 + 2] = c.b;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/**
 * Procedural displaced rock geometry (base skirt reaches y = -0.38 so steep slopes never show gaps).
 */
function buildRockGeometry(seedTag) {
  const noise = createNoise(seedTag);
  const geo = new THREE.IcosahedronGeometry(1, 3);
  const pos = geo.attributes.position;
  const count = pos.count;
  const colors = new Float32Array(count * 3);

  const darkSlate = new THREE.Color(0x2a2d32);
  const midBasalt = new THREE.Color(0x3f4349);
  const lichenTint = new THREE.Color(0x525748);
  const tmp = new THREE.Color();

  for (let i = 0; i < count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i);
    let z = pos.getZ(i);

    const len = Math.hypot(x, y, z) || 1;
    const nx = x / len;
    const ny = y / len;
    const nz = z / len;

    // Multi-frequency craggy displacement + subtle planar strata
    const broad = noise.fbm(nx * 1.85 + 3.1, nz * 1.85 - 2.7 + ny * 1.3, { octaves: 3 });
    const ridge = noise.ridged(nx * 2.9 - 5.4, nz * 2.9 + ny * 2.1, { octaves: 2, sharpness: 1.35 });
    const disp = 0.84 + broad * 0.24 + (ridge - 0.35) * 0.2;

    x = nx * disp;
    z = nz * disp;
    // Shift rock upward slightly while elongating bottom skirt below y=0
    y = ny < 0 ? ny * 0.42 - 0.14 : Math.pow(ny, 0.85) * disp * 1.05;

    // Slight faceted shear for natural outcrop character
    x += ny * 0.12;
    pos.setXYZ(i, x, y, z);

    const topMix = clamp(ny * 0.5 + 0.5, 0, 1);
    tmp.copy(darkSlate).lerp(midBasalt, clamp(0.35 + broad * 0.45 + topMix * 0.25, 0, 1));
    if (ny > 0.38 && broad > 0.05) {
      tmp.lerp(lichenTint, clamp((ny - 0.38) * 0.75, 0, 0.42));
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();
  geo.computeBoundingSphere();
  return geo;
}

/**
 * Procedural curved & tapered tree trunk with flared roots and limbs.
 * Normalized to height = 1.0 (from y = 0 to y = 1.0, plus roots extending to y = -0.06).
 */
function buildTreeTrunkGeometry(seedTag) {
  const noise = createNoise(seedTag);
  const parts = [];

  const barkDark = new THREE.Color(0x322a22);
  const barkMid = new THREE.Color(0x4a3f34);
  const tmp = new THREE.Color();

  function buildTaperedBranch(points, radii, radialSegs = 8) {
    const curve = new THREE.CatmullRomCurve3(points);
    const heightSegs = points.length * 4;
    const frames = curve.computeFrenetFrames(heightSegs, false);

    const ringCount = heightSegs + 1;
    const vertsPerRing = radialSegs + 1;
    const positions = new Float32Array(ringCount * vertsPerRing * 3);
    const colors = new Float32Array(ringCount * vertsPerRing * 3);
    const indices = [];

    for (let i = 0; i <= heightSegs; i++) {
      const t = i / heightSegs;
      const center = curve.getPointAt(t);
      const N = frames.normals[i];
      const B = frames.binormals[i];

      // Interpolate radius across key control radii
      const rPos = t * (radii.length - 1);
      const r0 = Math.floor(rPos);
      const r1 = Math.min(radii.length - 1, r0 + 1);
      const rt = rPos - r0;
      const baseR = radii[r0] + (radii[r1] - radii[r0]) * rt;

      for (let j = 0; j <= radialSegs; j++) {
        const theta = (j / radialSegs) * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);

        // Root flare corrugation near t = 0
        const flare = t < 0.2 ? (1 - t / 0.2) * (0.28 * Math.cos(theta * 3)) : 0;
        const barkVar = noise.fbm(cosT * 2.2 + t * 5.0, sinT * 2.2 - t * 3.0, { octaves: 2 }) * 0.1;
        const r = Math.max(0.015, baseR * (1 + flare + barkVar));

        const vx = center.x + (N.x * cosT + B.x * sinT) * r;
        const vy = center.y + (N.y * cosT + B.y * sinT) * r;
        const vz = center.z + (N.z * cosT + B.z * sinT) * r;

        const vIdx = i * vertsPerRing + j;
        positions[vIdx * 3] = vx;
        positions[vIdx * 3 + 1] = vy;
        positions[vIdx * 3 + 2] = vz;

        tmp.copy(barkDark).lerp(barkMid, clamp(0.35 + t * 0.45 + barkVar * 1.8, 0, 1));
        colors[vIdx * 3] = tmp.r;
        colors[vIdx * 3 + 1] = tmp.g;
        colors[vIdx * 3 + 2] = tmp.b;
      }
    }

    for (let i = 0; i < heightSegs; i++) {
      for (let j = 0; j < radialSegs; j++) {
        const a = i * vertsPerRing + j;
        const b = a + vertsPerRing;
        const c = a + 1;
        const d = b + 1;
        indices.push(a, b, c);
        indices.push(c, b, d);
      }
    }

    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    g.setIndex(indices);
    g.computeVertexNormals();
    return g;
  }

  // Main gently curved trunk (sinks below y=0 by -0.07 normalized units)
  parts.push(
    buildTaperedBranch(
      [
        new THREE.Vector3(0, -0.07, 0),
        new THREE.Vector3(0.012, 0.2, 0.008),
        new THREE.Vector3(0.036, 0.46, 0.016),
        new THREE.Vector3(0.018, 0.72, -0.01),
        new THREE.Vector3(0.025, 0.9, -0.006),
      ],
      [0.088, 0.056, 0.044, 0.03, 0.014],
      9
    )
  );

  // Two windswept side branches
  parts.push(
    buildTaperedBranch(
      [
        new THREE.Vector3(0.028, 0.56, 0.01),
        new THREE.Vector3(0.11, 0.66, 0.06),
        new THREE.Vector3(0.18, 0.72, 0.1),
      ],
      [0.028, 0.018, 0.009],
      6
    )
  );

  parts.push(
    buildTaperedBranch(
      [
        new THREE.Vector3(0.02, 0.64, -0.005),
        new THREE.Vector3(-0.08, 0.73, -0.07),
        new THREE.Vector3(-0.15, 0.78, -0.11),
      ],
      [0.024, 0.015, 0.008],
      6
    )
  );

  const merged = mergeGeometriesSimple(parts);
  parts.forEach((p) => p.dispose());
  merged.computeVertexNormals();
  return merged;
}

/**
 * Procedural organic foliage canopy clusters in normalized height [0..1] tree space.
 */
function buildTreeCanopyGeometry(seedTag) {
  const noise = createNoise(seedTag);
  const puffs = [
    { x: 0.02, y: 0.88, z: -0.01, rx: 0.22, ry: 0.16, rz: 0.21 },
    { x: 0.15, y: 0.73, z: 0.09, rx: 0.23, ry: 0.14, rz: 0.2 },
    { x: -0.13, y: 0.79, z: -0.09, rx: 0.21, ry: 0.13, rz: 0.21 },
    { x: -0.03, y: 0.69, z: 0.12, rx: 0.19, ry: 0.12, rz: 0.18 },
    { x: 0.04, y: 0.98, z: 0.01, rx: 0.14, ry: 0.11, rz: 0.14 },
  ];

  const pineDark = new THREE.Color(0x283223);
  const pineMid = new THREE.Color(0x3a4631);
  const oliveTip = new THREE.Color(0x4d583d);
  const tmp = new THREE.Color();

  const parts = puffs.map((p, idx) => {
    const g = new THREE.IcosahedronGeometry(1, 2);
    const pos = g.attributes.position;
    const count = pos.count;
    const colors = new Float32Array(count * 3);

    for (let i = 0; i < count; i++) {
      const vx = pos.getX(i);
      const vy = pos.getY(i);
      const vz = pos.getZ(i);
      const n = noise.fbm(vx * 1.9 + idx * 4.3, vz * 1.9 - vy * 1.5, { octaves: 2 });
      const disp = 0.88 + n * 0.26;
      const x = p.x + vx * p.rx * disp;
      const y = p.y + (vy < 0 ? vy * 0.78 : vy) * p.ry * disp;
      const z = p.z + vz * p.rz * disp;
      pos.setXYZ(i, x, y, z);

      const sunFace = clamp(vy * 0.45 + 0.5 + n * 0.25, 0, 1);
      tmp.copy(pineDark).lerp(pineMid, sunFace).lerp(oliveTip, clamp((vy + n) * 0.35, 0, 0.55));
      colors[i * 3] = tmp.r;
      colors[i * 3 + 1] = tmp.g;
      colors[i * 3 + 2] = tmp.b;
    }

    g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    g.computeVertexNormals();
    return g;
  });

  const merged = mergeGeometriesSimple(parts);
  parts.forEach((p) => p.dispose());
  return merged;
}

/**
 * Composite ~5x4 m weathered stone-and-timber watchpost / shelter with openings and grounded plinth.
 */
function buildStructureGroup(obj, terrain) {
  const group = new THREE.Group();
  group.name = 'IslandStructure';

  // Ensure foundation bottom reaches safely below lowest corner on the footprint slope
  const corners = [
    terrain.sampleHeight(obj.x + 2.6, obj.z + 2.2),
    terrain.sampleHeight(obj.x - 2.6, obj.z + 2.2),
    terrain.sampleHeight(obj.x + 2.6, obj.z - 2.2),
    terrain.sampleHeight(obj.x - 2.6, obj.z - 2.2),
  ];
  const minCornerH = Math.min(obj.y, ...corners);
  const sinkNeeded = Math.max(0.55, obj.y - minCornerH + 0.45);

  group.position.set(obj.x, obj.y, obj.z);
  group.rotation.y = obj.rotation;

  const stoneMat = new THREE.MeshStandardMaterial({
    color: 0x62605b,
    roughness: 0.93,
    metalness: 0.03,
    envMapIntensity: 0.16,
  });
  const wallPlasterMat = new THREE.MeshStandardMaterial({
    color: 0x766e62,
    roughness: 0.9,
    metalness: 0.02,
    envMapIntensity: 0.15,
  });
  const timberMat = new THREE.MeshStandardMaterial({
    color: 0x453b31,
    roughness: 0.91,
    metalness: 0.02,
    envMapIntensity: 0.14,
  });
  const roofMat = new THREE.MeshStandardMaterial({
    color: 0x363b42,
    roughness: 0.85,
    metalness: 0.06,
    envMapIntensity: 0.18,
  });
  const interiorMat = new THREE.MeshStandardMaterial({
    color: 0x15181d,
    roughness: 0.98,
    metalness: 0.0,
    envMapIntensity: 0.04,
  });

  const localGeos = [];
  const addPart = (geo, mat, px, py, pz, rx = 0, ry = 0, rz = 0) => {
    localGeos.push(geo);
    const m = new THREE.Mesh(geo, mat);
    m.position.set(px, py, pz);
    m.rotation.set(rx, ry, rz);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
    return m;
  };

  // 1. Stone foundation plinth (~5.1 x 4.1 m) embedded into terrain
  const plinthTop = 0.36;
  const plinthHeight = sinkNeeded + plinthTop;
  addPart(new THREE.BoxGeometry(5.15, plinthHeight, 4.15), stoneMat, 0, plinthTop - plinthHeight * 0.5, 0);

  // Threshold stone step in front of doorway (+Z)
  addPart(new THREE.BoxGeometry(1.55, 0.24, 0.72), stoneMat, 0, 0.14, 2.28);

  // Footprint of walls: width = 4.8 m (X: -2.4..2.4), depth = 3.8 m (Z: -1.9..1.9), wall height = 2.45 m
  const wallBase = plinthTop;
  const wallH = 2.45;
  const wallThick = 0.28;

  // Recessed interior dark volume so doorway & windows show shadow depth
  addPart(new THREE.BoxGeometry(4.2, 2.35, 3.2), interiorMat, 0, wallBase + 1.175, 0);

  // Back wall (-Z) solid masonry
  addPart(new THREE.BoxGeometry(4.8, wallH, wallThick), wallPlasterMat, 0, wallBase + wallH * 0.5, -1.9 + wallThick * 0.5);

  // Front wall (+Z) with 1.16 m wide x 2.02 m high doorway opening
  const doorHalfW = 0.58;
  const frontPierW = 2.4 - doorHalfW; // 1.82
  const frontZ = 1.9 - wallThick * 0.5;
  addPart(
    new THREE.BoxGeometry(frontPierW, wallH, wallThick),
    wallPlasterMat,
    -(doorHalfW + frontPierW * 0.5),
    wallBase + wallH * 0.5,
    frontZ
  );
  addPart(
    new THREE.BoxGeometry(frontPierW, wallH, wallThick),
    wallPlasterMat,
    doorHalfW + frontPierW * 0.5,
    wallBase + wallH * 0.5,
    frontZ
  );
  // Front lintel above door
  addPart(new THREE.BoxGeometry(doorHalfW * 2 + 0.08, 0.44, wallThick), wallPlasterMat, 0, wallBase + 2.02 + 0.22, frontZ);
  // Timber door posts and header lintel
  addPart(new THREE.BoxGeometry(0.12, 2.04, wallThick + 0.06), timberMat, -doorHalfW, wallBase + 1.02, frontZ);
  addPart(new THREE.BoxGeometry(0.12, 2.04, wallThick + 0.06), timberMat, doorHalfW, wallBase + 1.02, frontZ);
  addPart(new THREE.BoxGeometry(1.4, 0.14, wallThick + 0.08), timberMat, 0, wallBase + 2.05, frontZ);

  // Side walls (±X) each with a centered 1.04 x 0.86 m window opening
  for (const side of [-1, 1]) {
    const sx = side * (2.4 - wallThick * 0.5);
    // Lower sill
    addPart(new THREE.BoxGeometry(wallThick, 0.92, 3.8), wallPlasterMat, sx, wallBase + 0.46, 0);
    // Upper header
    addPart(new THREE.BoxGeometry(wallThick, 0.66, 3.8), wallPlasterMat, sx, wallBase + wallH - 0.33, 0);
    // Front & back window piers
    addPart(new THREE.BoxGeometry(wallThick, 0.87, 1.38), wallPlasterMat, sx, wallBase + 0.92 + 0.435, 1.9 - 0.69);
    addPart(new THREE.BoxGeometry(wallThick, 0.87, 1.38), wallPlasterMat, sx, wallBase + 0.92 + 0.435, -1.9 + 0.69);
    // Timber window sill + mullion
    addPart(new THREE.BoxGeometry(wallThick + 0.08, 0.09, 1.16), timberMat, sx, wallBase + 0.94, 0);
    addPart(new THREE.BoxGeometry(wallThick + 0.04, 0.86, 0.07), timberMat, sx, wallBase + 1.36, 0);
  }

  // Timber corner posts & top wall plate beams
  for (const cx of [-2.35, 2.35]) {
    for (const cz of [-1.85, 1.85]) {
      addPart(new THREE.BoxGeometry(0.22, wallH + 0.06, 0.22), timberMat, cx, wallBase + wallH * 0.5, cz);
    }
  }
  addPart(new THREE.BoxGeometry(5.0, 0.14, 0.2), timberMat, 0, wallBase + wallH, 1.86);
  addPart(new THREE.BoxGeometry(5.0, 0.14, 0.2), timberMat, 0, wallBase + wallH, -1.86);

  // Gable triangles on left & right walls
  const roofPeakH = 1.05;
  const gableShape = new THREE.Shape();
  gableShape.moveTo(-1.95, 0);
  gableShape.lineTo(1.95, 0);
  gableShape.lineTo(0, roofPeakH);
  gableShape.closePath();
  const gableGeo = new THREE.ExtrudeGeometry(gableShape, { depth: 0.24, bevelEnabled: false });
  gableGeo.rotateY(Math.PI / 2);
  addPart(gableGeo, timberMat, -2.38, wallBase + wallH, 0);
  addPart(gableGeo.clone(), timberMat, 2.14, wallBase + wallH, 0);

  // Pitched slate roof panels with generous overhang
  const slopeAngle = Math.atan2(roofPeakH, 1.95);
  const slopeRun = Math.hypot(1.95, roofPeakH) + 0.46;
  const panelMidY = wallBase + wallH + roofPeakH * 0.5 + 0.03;
  const panelOffZ = 1.95 * 0.5 + 0.08;

  addPart(new THREE.BoxGeometry(5.55, 0.12, slopeRun), roofMat, 0, panelMidY, panelOffZ, slopeAngle, 0, 0);
  addPart(new THREE.BoxGeometry(5.55, 0.12, slopeRun), roofMat, 0, panelMidY, -panelOffZ, -slopeAngle, 0, 0);
  // Ridge cap beam
  addPart(new THREE.BoxGeometry(5.65, 0.18, 0.24), timberMat, 0, wallBase + wallH + roofPeakH + 0.06, 0);

  const materials = [stoneMat, wallPlasterMat, timberMat, roofMat, interiorMat];
  return {
    group,
    dispose: () => {
      localGeos.forEach((g) => g.dispose());
      materials.forEach((m) => m.dispose());
    },
  };
}

/**
 * Composite standing-stone monolith landmark with grounded stone cairn collar.
 */
function buildLandmarkGroup(obj, terrain) {
  const group = new THREE.Group();
  group.name = 'IslandLandmark';

  const rng = createRng(hashSeed(`${terrain.seed}:landmark-geom`));
  const noise = createNoise(`${terrain.seed}:landmark-noise`);

  const minRimH = Math.min(
    obj.y,
    terrain.sampleHeight(obj.x + 1.1, obj.z),
    terrain.sampleHeight(obj.x - 1.1, obj.z),
    terrain.sampleHeight(obj.x, obj.z + 1.1),
    terrain.sampleHeight(obj.x, obj.z - 1.1)
  );
  const sinkOffset = Math.max(0.35, obj.y - minRimH + 0.25);

  group.position.set(obj.x, obj.y, obj.z);
  group.rotation.y = obj.rotation;

  const monolithMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.05,
    envMapIntensity: 0.16,
  });

  // Tall tapered standing stone (~4.8m tall above ground + sunk base)
  const totalH = obj.height + sinkOffset;
  const geo = new THREE.CylinderGeometry(0.38, 0.82, totalH, 10, 14, false);
  const pos = geo.attributes.position;
  const colors = new Float32Array(pos.count * 3);

  const baseStone = new THREE.Color(0x31343a);
  const midStone = new THREE.Color(0x4b5057);
  const mossColor = new THREE.Color(0x4a523e);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    let x = pos.getX(i);
    let y = pos.getY(i) + totalH * 0.5 - sinkOffset;
    let z = pos.getZ(i);

    const t = clamp(y / obj.height, 0, 1);
    const n = noise.fbm(x * 1.4 + t * 2.1, z * 1.4 - t * 1.7, { octaves: 3 });

    // Flatten slightly along Z to create an ancient carved slab silhouette
    z *= 0.64;
    // Slight weathered lean & chiseled shoulder notch near top
    const notch = t > 0.72 && t < 0.8 ? 0.84 : 1.0;
    x = x * (0.94 + n * 0.22) * notch + t * 0.18;
    z = z * (0.94 + n * 0.22) * notch;
    if (y > obj.height - 0.15) {
      y += x * 0.22; // angled weathered crown
    }

    pos.setXYZ(i, x, y, z);

    tmp.copy(baseStone).lerp(midStone, clamp(0.35 + t * 0.5 + n * 0.2, 0, 1));
    if (t < 0.35) {
      tmp.lerp(mossColor, clamp((0.35 - t) * 1.4, 0, 0.5));
    }
    colors[i * 3] = tmp.r;
    colors[i * 3 + 1] = tmp.g;
    colors[i * 3 + 2] = tmp.b;
  }

  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geo.computeVertexNormals();

  const monolithMesh = new THREE.Mesh(geo, monolithMat);
  monolithMesh.castShadow = true;
  monolithMesh.receiveShadow = true;
  group.add(monolithMesh);

  // Surrounding cairn stones sunk into terrain around the monolith base
  const cairnGeo = buildRockGeometry(`${terrain.seed}:cairn`);
  const cairnCount = 6;
  for (let i = 0; i < cairnCount; i++) {
    const a = (i / cairnCount) * Math.PI * 2 + (rng() - 0.5) * 0.35;
    const dist = 0.68 + rng() * 0.38;
    const sx = 0.36 + rng() * 0.22;
    const sy = 0.26 + rng() * 0.22;
    const sz = 0.34 + rng() * 0.2;
    const m = new THREE.Mesh(cairnGeo, monolithMat);
    m.position.set(Math.cos(a) * dist, -0.14 - sinkOffset * 0.25, Math.sin(a) * dist);
    m.rotation.set((rng() - 0.5) * 0.3, rng() * Math.PI * 2, (rng() - 0.5) * 0.3);
    m.scale.set(sx, sy, sz);
    m.castShadow = true;
    m.receiveShadow = true;
    group.add(m);
  }

  return {
    group,
    dispose: () => {
      geo.dispose();
      cairnGeo.dispose();
      monolithMat.dispose();
    },
  };
}

/**
 * Resample polyline densely (~0.5 m spacing) so the rendered path hugs terrain relief without clipping.
 */
function resamplePathPoints(waypoints, stepLen = 0.5) {
  if (!waypoints || waypoints.length < 2) return [];
  const out = [{ x: waypoints[0].x, z: waypoints[0].z }];
  for (let i = 0; i < waypoints.length - 1; i++) {
    const a = waypoints[i];
    const b = waypoints[i + 1];
    const segLen = Math.hypot(b.x - a.x, b.z - a.z);
    if (segLen < 1e-4) continue;
    const steps = Math.max(1, Math.ceil(segLen / stepLen));
    for (let k = 1; k <= steps; k++) {
      const t = k / steps;
      out.push({
        x: a.x + (b.x - a.x) * t,
        z: a.z + (b.z - a.z) * t,
      });
    }
  }
  return out;
}

/**
 * Terrain-conforming soft-edged dirt/gravel path ribbon with feathered vertex alpha.
 */
function buildPathRibbonMesh(waypoints, terrain) {
  const samples = resamplePathPoints(waypoints, 0.5);
  if (samples.length < 2) return null;

  const noise = createNoise(`${terrain.seed}:path-ribbon`);
  const colsPerRow = 4; // outer-left, core-left, core-right, outer-right
  const halfCore = 0.72; // ~1.44 m core path width (~1.5 m)
  const halfFeather = 1.18; // feathered soft outer edge

  const totalVerts = samples.length * colsPerRow;
  const positions = new Float32Array(totalVerts * 3);
  const normals = new Float32Array(totalVerts * 3);
  const colors = new Float32Array(totalVerts * 4); // RGBA for smooth edge fade
  const uvs = new Float32Array(totalVerts * 2);

  const gravelDark = new THREE.Color(0x5d5141);
  const gravelLight = new THREE.Color(0x7c6f5c);
  const edgeSoil = new THREE.Color(0x5a5143);
  const tmpColor = new THREE.Color();

  let cumDist = 0;
  for (let i = 0; i < samples.length; i++) {
    const p = samples[i];
    const prev = samples[Math.max(0, i - 1)];
    const next = samples[Math.min(samples.length - 1, i + 1)];
    if (i > 0) {
      cumDist += Math.hypot(p.x - samples[i - 1].x, p.z - samples[i - 1].z);
    }

    let tx = next.x - prev.x;
    let tz = next.z - prev.z;
    const tLen = Math.hypot(tx, tz) || 1;
    tx /= tLen;
    tz /= tLen;

    // Right perpendicular vector
    const rx = -tz;
    const rz = tx;

    // Slight organic edge wobble along path
    const edgeWobble = noise.fbm(p.x * 0.25, p.z * 0.25, { octaves: 2 }) * 0.14;
    const endFade = clamp(Math.min(cumDist / 1.4, (samples.length - 1 - i) * 0.5 / 1.4), 0, 1);

    const offsets = [
      -(halfFeather + edgeWobble),
      -(halfCore + edgeWobble * 0.5),
      halfCore + edgeWobble * 0.5,
      halfFeather + edgeWobble,
    ];
    const alphas = [0.0, 0.94 * endFade, 0.94 * endFade, 0.0];
    const lifts = [0.015, 0.048, 0.048, 0.015];
    const uCoords = [0.0, 0.24, 0.76, 1.0];

    for (let c = 0; c < colsPerRow; c++) {
      const vx = p.x + rx * offsets[c];
      const vz = p.z + rz * offsets[c];
      const vy = terrain.sampleHeight(vx, vz) + lifts[c];
      const vn = terrain.sampleNormal(vx, vz);

      const vIdx = i * colsPerRow + c;
      positions[vIdx * 3] = vx;
      positions[vIdx * 3 + 1] = vy;
      positions[vIdx * 3 + 2] = vz;

      normals[vIdx * 3] = vn.x;
      normals[vIdx * 3 + 1] = vn.y;
      normals[vIdx * 3 + 2] = vn.z;

      const grit = noise.fbm(vx * 0.55 + 7.1, vz * 0.55 - 3.9, { octaves: 2 }) * 0.5 + 0.5;
      tmpColor.copy(gravelDark).lerp(gravelLight, grit);
      if (c === 0 || c === 3) {
        tmpColor.lerp(edgeSoil, 0.75);
      }

      colors[vIdx * 4] = tmpColor.r;
      colors[vIdx * 4 + 1] = tmpColor.g;
      colors[vIdx * 4 + 2] = tmpColor.b;
      colors[vIdx * 4 + 3] = alphas[c];

      uvs[vIdx * 2] = uCoords[c];
      uvs[vIdx * 2 + 1] = cumDist * 0.4;
    }
  }

  const indices = [];
  for (let i = 0; i < samples.length - 1; i++) {
    for (let c = 0; c < colsPerRow - 1; c++) {
      const a = i * colsPerRow + c;
      const b = a + 1;
      const d = (i + 1) * colsPerRow + c;
      const e = d + 1;
      indices.push(a, b, d);
      indices.push(b, e, d);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 4));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeBoundingSphere();

  const material = new THREE.MeshStandardMaterial({
    vertexColors: true,
    transparent: true,
    depthWrite: false,
    roughness: 0.96,
    metalness: 0.0,
    envMapIntensity: 0.1,
    polygonOffset: true,
    polygonOffsetFactor: -2,
    polygonOffsetUnits: -2,
  });

  material.onBeforeCompile = (shader) => {
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vPathWorldPos;`
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vPathWorldPos = (modelMatrix * vec4(transformed, 1.0)).xyz;`
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vPathWorldPos;
        float pathHash(vec2 p) {
          return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
        }
        float pathNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          vec2 u = f * f * (3.0 - 2.0 * f);
          return mix(
            mix(pathHash(i), pathHash(i + vec2(1.0, 0.0)), u.x),
            mix(pathHash(i + vec2(0.0, 1.0)), pathHash(i + vec2(1.0, 1.0)), u.x),
            u.y
          );
        }`
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        float pebble = pathNoise(vPathWorldPos.xz * 2.8);
        float dust = pathNoise(vPathWorldPos.xz * 0.65 + 11.4);
        diffuseColor.rgb *= mix(0.84, 1.14, pebble * 0.65 + dust * 0.35);
        diffuseColor.a *= mix(0.76, 1.0, dust);`
      );
  };
  material.customProgramCacheKey = () => 'island-path-ribbon-v1';

  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = 'IslandPathRibbon';
  mesh.castShadow = false;
  mesh.receiveShadow = true;
  mesh.renderOrder = 1;

  return {
    mesh,
    dispose: () => {
      geometry.dispose();
      material.dispose();
    },
  };
}

export function createIslandObjects(terrain, placement) {
  const group = new THREE.Group();
  group.name = 'IslandObjects';

  let disposers = [];

  function populate(nextTerrain, nextPlacement) {
    // Clean up previous meshes & GPU buffers
    while (group.children.length > 0) {
      group.remove(group.children[0]);
    }
    disposers.forEach((fn) => fn());
    disposers = [];

    const objects = nextPlacement?.objects ?? [];
    const rng = createRng(hashSeed(`${nextTerrain.seed}:render-props`));
    const rocks = objects.filter((o) => o.type === 'rock');
    const trees = objects.filter((o) => o.type === 'tree');
    const structure = objects.find((o) => o.type === 'structure');
    const landmark = objects.find((o) => o.type === 'landmark');

    // 1. Instanced rocks (displaced subdivided icosahedra)
    if (rocks.length > 0) {
      const rockGeo = buildRockGeometry(`${nextTerrain.seed}:rock-geo`);
      const rockMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.9,
        metalness: 0.04,
        envMapIntensity: 0.14,
      });

      const rockInst = new THREE.InstancedMesh(rockGeo, rockMat, rocks.length);
      rockInst.name = 'IslandRocks';
      rockInst.castShadow = true;
      rockInst.receiveShadow = true;

      const dummy = new THREE.Object3D();
      const tint = new THREE.Color();

      for (let i = 0; i < rocks.length; i++) {
        const r = rocks[i];
        const rimMinH = Math.min(
          r.y,
          nextTerrain.sampleHeight(r.x + r.radius * 0.6, r.z),
          nextTerrain.sampleHeight(r.x - r.radius * 0.6, r.z),
          nextTerrain.sampleHeight(r.x, r.z + r.radius * 0.6),
          nextTerrain.sampleHeight(r.x, r.z - r.radius * 0.6)
        );
        const sinkY = rimMinH - 0.08 * r.radius;
        const heightSpan = Math.max(r.height, r.y - sinkY + r.height * 0.72);

        const sx = r.radius * (0.94 + rng() * 0.16);
        const sz = r.radius * (0.9 + rng() * 0.18);
        const sy = heightSpan;

        dummy.position.set(r.x, sinkY, r.z);
        dummy.rotation.set((rng() - 0.5) * 0.16, r.rotation, (rng() - 0.5) * 0.16);
        dummy.scale.set(sx, sy, sz);
        dummy.updateMatrix();
        rockInst.setMatrixAt(i, dummy.matrix);

        const shade = 0.88 + rng() * 0.24;
        tint.setRGB(shade, shade * (0.98 + rng() * 0.04), shade * (0.99 + rng() * 0.04));
        rockInst.setColorAt(i, tint);
      }

      rockInst.instanceMatrix.needsUpdate = true;
      if (rockInst.instanceColor) rockInst.instanceColor.needsUpdate = true;
      group.add(rockInst);

      disposers.push(() => {
        rockGeo.dispose();
        rockMat.dispose();
        rockInst.dispose();
      });
    }

    // 2. Instanced procedural trees (curved tapered trunks + organic canopy puffs)
    if (trees.length > 0) {
      const trunkGeo = buildTreeTrunkGeometry(`${nextTerrain.seed}:trunk-geo`);
      const canopyGeo = buildTreeCanopyGeometry(`${nextTerrain.seed}:canopy-geo`);

      const treeMat = new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.9,
        metalness: 0.01,
        envMapIntensity: 0.13,
      });

      const trunkInst = new THREE.InstancedMesh(trunkGeo, treeMat, trees.length);
      trunkInst.name = 'IslandTreeTrunks';
      trunkInst.castShadow = true;
      trunkInst.receiveShadow = true;

      const canopyInst = new THREE.InstancedMesh(canopyGeo, treeMat, trees.length);
      canopyInst.name = 'IslandTreeCanopies';
      canopyInst.castShadow = true;
      canopyInst.receiveShadow = true;

      const dummy = new THREE.Object3D();
      const tint = new THREE.Color();

      for (let i = 0; i < trees.length; i++) {
        const t = trees[i];
        const rimMinH = Math.min(
          t.y,
          nextTerrain.sampleHeight(t.x + t.radius * 0.85, t.z),
          nextTerrain.sampleHeight(t.x - t.radius * 0.85, t.z),
          nextTerrain.sampleHeight(t.x, t.z + t.radius * 0.85),
          nextTerrain.sampleHeight(t.x, t.z - t.radius * 0.85)
        );
        const groundedY = rimMinH - 0.12;
        const hScale = t.height;
        const wScale = hScale * (0.88 + rng() * 0.24);

        dummy.position.set(t.x, groundedY, t.z);
        dummy.rotation.set((rng() - 0.5) * 0.06, t.rotation, (rng() - 0.5) * 0.06);
        dummy.scale.set(wScale, hScale, wScale);
        dummy.updateMatrix();

        trunkInst.setMatrixAt(i, dummy.matrix);
        canopyInst.setMatrixAt(i, dummy.matrix);

        const warmShift = 0.92 + rng() * 0.16;
        trunkInst.setColorAt(i, tint.setRGB(warmShift, warmShift * 0.98, warmShift * 0.95));
        const folShift = 0.88 + rng() * 0.24;
        canopyInst.setColorAt(i, tint.setRGB(folShift * 0.96, folShift * 1.03, folShift * 0.92));
      }

      trunkInst.instanceMatrix.needsUpdate = true;
      canopyInst.instanceMatrix.needsUpdate = true;
      if (trunkInst.instanceColor) trunkInst.instanceColor.needsUpdate = true;
      if (canopyInst.instanceColor) canopyInst.instanceColor.needsUpdate = true;

      group.add(trunkInst);
      group.add(canopyInst);

      disposers.push(() => {
        trunkGeo.dispose();
        canopyGeo.dispose();
        treeMat.dispose();
        trunkInst.dispose();
        canopyInst.dispose();
      });
    }

    // 3. Composite ~5x4 m weathered shelter structure
    if (structure) {
      const structHandle = buildStructureGroup(structure, nextTerrain);
      group.add(structHandle.group);
      disposers.push(structHandle.dispose);
    }

    // 4. Composite weathered standing-stone landmark
    if (landmark) {
      const landmarkHandle = buildLandmarkGroup(landmark, nextTerrain);
      group.add(landmarkHandle.group);
      disposers.push(landmarkHandle.dispose);
    }

    // 5. Terrain-conforming soft-edged dirt/gravel path ribbon
    if (nextPlacement?.path && nextPlacement.path.length >= 2) {
      const ribbon = buildPathRibbonMesh(nextPlacement.path, nextTerrain);
      if (ribbon) {
        group.add(ribbon.mesh);
        disposers.push(ribbon.dispose);
      }
    }
  }

  populate(terrain, placement);

  return {
    group,
    update: populate,
    dispose: () => {
      while (group.children.length > 0) {
        group.remove(group.children[0]);
      }
      disposers.forEach((fn) => fn());
      disposers = [];
    },
  };
}
