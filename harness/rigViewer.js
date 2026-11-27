import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import './rigViewer.css';
import { createSkeletonSolver, DOF_GROUPS } from '../core/body/fk.js';
import { BONES_GLB_URL, createAnatomicalRig } from '../render/creatures/rig.js';
import {
  MUSCLES_JSON_URL,
  createMuscleLinesLayer,
  loadMusclesData,
} from '../render/creatures/muscleLines.js';

const params = new URLSearchParams(window.location.search);
const configuredBonesUrl = params.get('bonesUrl') || BONES_GLB_URL;
const configuredMusclesUrl = params.get('musclesUrl') || MUSCLES_JSON_URL;

// Software-WebGL guard strictly from GPU renderer string (never user-agent)
const isSoftwareGl = (() => {
  const probeCanvas = document.createElement('canvas');
  const gl = probeCanvas.getContext('webgl2');
  if (!gl) return true;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
  const gpu = String(gl.getParameter(param));
  gl.getExtension('WEBGL_lose_context')?.loseContext();
  return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
})();

function createRadialContactTexture() {
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  const grad = ctx.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
  grad.addColorStop(0.0, 'rgba(15, 23, 42, 0.34)');
  grad.addColorStop(0.55, 'rgba(15, 23, 42, 0.14)');
  grad.addColorStop(1.0, 'rgba(15, 23, 42, 0.0)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, size, size);
  const tex = new THREE.CanvasTexture(canvas);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

async function initViewer() {
  const viewportHost = document.getElementById('viewport');
  const webglFallback = document.getElementById('webgl-fallback');
  const statusEl = document.getElementById('rig-status-label');
  const metricsEl = document.getElementById('viewer-metrics');
  const hoverEl = document.getElementById('hover-readout');
  const selectedEl = document.getElementById('selected-readout');
  const bannerEl = document.getElementById('asset-banner');
  const bannerTextEl = document.getElementById('asset-banner-text');
  const talusEl = document.getElementById('talus-readout');
  const eqWarningEl = document.getElementById('equality-warning');
  const dofGroupsEl = document.getElementById('dof-groups');
  const inspectorPanel = document.getElementById('inspector-panel');

  const togglePanelBtn = document.getElementById('toggle-panel-btn');
  const resetPoseBtn = document.getElementById('reset-pose-btn');
  const toggleBonesCb = document.getElementById('toggle-bones');
  const toggleDebugRigCb = document.getElementById('toggle-debug-rig');
  const toggleCapsulesCb = document.getElementById('toggle-capsules');
  const toggleMusclesCb = document.getElementById('toggle-muscles');
  const toggleAxesCb = document.getElementById('toggle-axes');
  const glbFileInput = document.getElementById('glb-file-input');
  const musclesFileInput = document.getElementById('muscles-file-input');

  // 1. Load skeleton_core.json
  const skelResp = await fetch('/assets/body/skeleton_core.json');
  if (!skelResp.ok) {
    throw new Error(`Unable to fetch /assets/body/skeleton_core.json (${skelResp.status})`);
  }
  const skeletonData = await skelResp.json();
  const solver = createSkeletonSolver(skeletonData);
  const pose = solver.createZeroPose();

  // 2. Initialize Three.js Studio Scene
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0xdde3eb);
  scene.fog = new THREE.Fog(0xdde3eb, 6.0, 18.0);

  const width = viewportHost.clientWidth || 1096;
  const height = viewportHost.clientHeight || 840;
  const camera = new THREE.PerspectiveCamera(40, width / height, 0.05, 50);
  camera.position.set(2.05, 0.15, 2.05);

  const renderer = new THREE.WebGLRenderer({
    antialias: !isSoftwareGl,
    powerPreference: 'high-performance',
  });
  renderer.setSize(width, height);
  renderer.setPixelRatio(isSoftwareGl ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  viewportHost.appendChild(renderer.domElement);

  renderer.domElement.addEventListener('webglcontextlost', (e) => {
    e.preventDefault();
    webglFallback.hidden = false;
  });
  renderer.domElement.addEventListener('webglcontextrestored', () => {
    webglFallback.hidden = true;
    requestRender();
  });

  // Procedural studio PMREM environment
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  // Three-point studio lighting
  const hemiLight = new THREE.HemisphereLight(0xf8fafc, 0x94a3b8, 0.85);
  scene.add(hemiLight);

  const keyLight = new THREE.DirectionalLight(0xfff7ed, 1.8);
  keyLight.position.set(2.4, 3.6, 2.2);
  keyLight.castShadow = !isSoftwareGl;
  keyLight.shadow.mapSize.set(1024, 1024);
  keyLight.shadow.camera.near = 0.5;
  keyLight.shadow.camera.far = 10;
  keyLight.shadow.camera.left = -1.5;
  keyLight.shadow.camera.right = 1.5;
  keyLight.shadow.camera.top = 1.5;
  keyLight.shadow.camera.bottom = -1.5;
  keyLight.shadow.bias = -0.0005;
  keyLight.shadow.normalBias = 0.02;
  scene.add(keyLight);

  const rimLight = new THREE.DirectionalLight(0xdbeafe, 0.75);
  rimLight.position.set(-2.5, 1.8, -2.0);
  scene.add(rimLight);

  // Studio floor at y = -0.937 (exact sole level at zero pose)
  const SOLE_Y = -0.937;
  const floorGeo = new THREE.PlaneGeometry(24, 24);
  floorGeo.rotateX(-Math.PI / 2);
  const floorMat = new THREE.MeshStandardMaterial({
    color: 0xd0d7e2,
    roughness: 0.92,
    metalness: 0.0,
  });
  const floorMesh = new THREE.Mesh(floorGeo, floorMat);
  floorMesh.position.y = SOLE_Y;
  floorMesh.receiveShadow = true;
  scene.add(floorMesh);

  const grid = new THREE.GridHelper(6, 24, 0x94a3b8, 0xbcc6d4);
  grid.position.y = SOLE_Y + 0.002;
  scene.add(grid);

  const contactTex = createRadialContactTexture();
  const contactGeo = new THREE.PlaneGeometry(0.95, 0.95);
  contactGeo.rotateX(-Math.PI / 2);
  const contactMat = new THREE.MeshBasicMaterial({
    map: contactTex,
    transparent: true,
    depthWrite: false,
  });
  const contactShadow = new THREE.Mesh(contactGeo, contactMat);
  contactShadow.position.set(-0.04, SOLE_Y + 0.004, 0);
  scene.add(contactShadow);

  // World orientation marker near floor corner (+X forward red, +Y up green, +Z right blue)
  const worldAxes = new THREE.AxesHelper(0.35);
  worldAxes.position.set(0.45, SOLE_Y + 0.005, -0.45);
  scene.add(worldAxes);

  // 3. Build MS-Human-700 Articulated Rig
  const rig = createAnatomicalRig(skeletonData, solver, {
    bonesUrl: configuredBonesUrl,
    showCapsules: false,
    showJointAxes: true,
  });
  scene.add(rig.root);

  let selectedJointName = 'knee_angle_r';
  rig.setSelectedJoint(selectedJointName);

  // Optional Muscle Lines layer
  let muscleLayer = null;
  let muscleState = { loaded: false, error: null, url: configuredMusclesUrl };
  let bonesState = { loaded: false, error: null, url: configuredBonesUrl, triCount: 0, meshCount: 0 };

  function updateBanner() {
    const parts = [];
    if (bonesState.loaded) {
      statusEl.textContent = `BONES GLB (${bonesState.triCount.toLocaleString()} tris)`;
      statusEl.dataset.state = 'bones';
      parts.push(`Bones loaded (${bonesState.meshCount} meshes)`);
    } else {
      statusEl.textContent = 'SKELETON CORE · BONES GLB MISSING';
      statusEl.dataset.state = 'debug';
      parts.push(`Bones GLB missing (${bonesState.url}) — showing skeleton_core debug rig`);
    }

    if (muscleState.loaded && muscleLayer) {
      parts.push(`Muscles ready (${muscleLayer.muscleCount} tendons)`);
    } else if (muscleState.error) {
      parts.push(`Muscles unavailable: ${muscleState.error}`);
    } else {
      parts.push('Muscles lazy-load on toggle');
    }

    bannerTextEl.textContent = parts.join(' · ');
    bannerEl.dataset.level = bonesState.loaded ? 'ok' : 'warn';
  }

  // Controls
  const controls = new OrbitControls(camera, renderer.domElement);
  controls.target.set(0, -0.08, 0);
  controls.enableDamping = !isSoftwareGl;
  controls.dampingFactor = 0.08;
  controls.minDistance = 0.45;
  controls.maxDistance = 8.0;
  controls.maxPolarAngle = Math.PI * 0.52;
  controls.update();

  // Render-on-demand scheduler (with software WebGL afterDraw fenceSync gating)
  let frameId = 0;
  let renderBusy = false;
  let renderDirty = false;
  let lastRenderStamp = performance.now();
  let smoothedFps = 0;
  let renderCount = 0;

  function afterDraw(cb) {
    const gl = renderer.getContext();
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const poll = () => {
      const state = sync && gl.getSyncParameter(sync, gl.SYNC_STATUS);
      if (state === gl.UNSIGNALED) {
        frameId = window.setTimeout(poll, 5);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.setTimeout(cb, 80);
      }
    };
    frameId = window.setTimeout(poll, 5);
  }

  function updateMetrics() {
    const info = renderer.info.render;
    metricsEl.textContent = `${smoothedFps.toFixed(0)} FPS · ${info.calls} calls · ${info.triangles.toLocaleString()} tris`;
  }

  function requestRender() {
    if (renderBusy) {
      renderDirty = true;
      return;
    }
    renderBusy = true;
    frameId = requestAnimationFrame(() => {
      renderDirty = false;
      const now = performance.now();
      const dt = Math.max(1, now - lastRenderStamp);
      lastRenderStamp = now;
      const instFps = Math.min(120, 1000 / dt);
      smoothedFps = renderCount === 0 ? instFps : smoothedFps * 0.8 + instFps * 0.2;
      renderCount++;

      controls.update();
      renderer.render(scene, camera);
      updateMetrics();

      const done = () => {
        renderBusy = false;
        if (renderDirty) requestRender();
      };
      if (isSoftwareGl) afterDraw(done);
      else done();
    });
  }

  controls.addEventListener('change', requestRender);

  // Build 43 grouped DOF sliders
  const sliderByJoint = new Map();
  const valueLabelByJoint = new Map();
  const rowByJoint = new Map();

  function selectJoint(jointName) {
    if (selectedJointName && rowByJoint.has(selectedJointName)) {
      rowByJoint.get(selectedJointName).classList.remove('is-selected');
    }
    selectedJointName = jointName;
    if (jointName && rowByJoint.has(jointName)) {
      rowByJoint.get(jointName).classList.add('is-selected');
    }
    rig.setSelectedJoint(jointName);
    selectedEl.textContent = `Selected: ${jointName || 'none'}`;
    requestRender();
  }

  function refreshKinematics() {
    const res = solver.solvePose(pose, { clamp: 'safe' });
    rig.applyPose(res);
    if (muscleLayer && toggleMusclesCb.checked) {
      muscleLayer.update(res.worldMatrices, null);
    }

    const tPos = solver.getBodyPosition('talus_r');
    const bounds = rig.getWorldBounds();
    talusEl.textContent =
      `talus_r: (${tPos[0].toFixed(3)}, ${tPos[1].toFixed(3)}, ${tPos[2].toFixed(3)}) m · ` +
      `bounds [${bounds.minY.toFixed(3)}, ${bounds.maxY.toFixed(3)}] (${bounds.source})`;

    if (res.violations.length > 0) {
      const first = res.violations[0];
      eqWarningEl.hidden = false;
      eqWarningEl.textContent = `Equality range warning: ${first.joint1} = ${first.value.toFixed(3)} (bounds [${first.min.toFixed(3)}, ${first.max.toFixed(3)}])`;
    } else {
      eqWarningEl.hidden = true;
    }

    // Keep contact shadow centered under pelvis x/z
    const pPos = solver.getBodyPosition('pelvis');
    contactShadow.position.x = pPos[0] - 0.04;
    contactShadow.position.z = pPos[2];

    requestRender();
  }

  for (const grp of DOF_GROUPS) {
    const jointsInGroup = solver.independentJoints.filter((j) => j.group === grp.id);
    const details = document.createElement('details');
    details.className = 'dof-group';
    details.open = grp.id === 'leg_r' || grp.id === 'pelvis';

    const summary = document.createElement('summary');
    summary.className = 'dof-group-summary';
    const sumName = document.createElement('span');
    sumName.textContent = grp.label;
    const sumCount = document.createElement('span');
    sumCount.className = 'meta-muted tabular-nums';
    sumCount.textContent = `${jointsInGroup.length} DOFs`;
    summary.append(sumName, sumCount);
    details.appendChild(summary);

    const list = document.createElement('div');
    list.className = 'dof-group-list';

    for (const j of jointsInGroup) {
      const row = document.createElement('div');
      row.className = 'dof-row';
      if (j.name === selectedJointName) row.classList.add('is-selected');

      const head = document.createElement('div');
      head.className = 'dof-row-head';

      const label = document.createElement('label');
      label.className = 'dof-label';
      label.htmlFor = `dof-${j.name}`;
      label.textContent = j.name;
      label.title = `${j.name} (${j.bodyName}) [${j.safeRange[0].toFixed(2)}, ${j.safeRange[1].toFixed(2)}]`;
      label.addEventListener('click', () => selectJoint(j.name));

      const valSpan = document.createElement('span');
      valSpan.className = 'dof-val tabular-nums';
      valSpan.textContent = '0.000';

      head.append(label, valSpan);

      const input = document.createElement('input');
      input.id = `dof-${j.name}`;
      input.className = 'dof-slider';
      input.type = 'range';
      input.min = String(j.safeRange[0]);
      input.max = String(j.safeRange[1]);
      input.step = '0.01';
      input.value = '0';

      input.addEventListener('pointerdown', () => selectJoint(j.name));
      input.addEventListener('input', () => {
        pose[j.name] = parseFloat(input.value);
        valSpan.textContent = pose[j.name].toFixed(3);
        selectJoint(j.name);
        refreshKinematics();
      });

      row.append(head, input);
      list.appendChild(row);
      sliderByJoint.set(j.name, input);
      valueLabelByJoint.set(j.name, valSpan);
      rowByJoint.set(j.name, row);
    }

    details.appendChild(list);
    dofGroupsEl.appendChild(details);
  }

  function applyPosePreset(overrides) {
    for (const j of solver.independentJoints) {
      const v = overrides[j.name] ?? 0;
      const clamped = Math.max(j.safeRange[0], Math.min(j.safeRange[1], v));
      pose[j.name] = clamped;
      const inp = sliderByJoint.get(j.name);
      const lbl = valueLabelByJoint.get(j.name);
      if (inp) inp.value = String(clamped);
      if (lbl) lbl.textContent = clamped.toFixed(3);
    }
    refreshKinematics();
  }

  // Layer & UI event handlers
  resetPoseBtn.addEventListener('click', () => applyPosePreset({}));

  togglePanelBtn.addEventListener('click', () => {
    const nextHidden = !inspectorPanel.hidden;
    inspectorPanel.hidden = nextHidden;
    togglePanelBtn.textContent = nextHidden ? 'Show Inspector' : 'Hide Inspector';
    togglePanelBtn.setAttribute('aria-expanded', String(!nextHidden));
    handleResize();
  });

  toggleBonesCb.addEventListener('change', () => {
    rig.setShowBones(toggleBonesCb.checked);
    refreshKinematics();
  });
  toggleDebugRigCb.addEventListener('change', () => {
    rig.setShowDebugRig(toggleDebugRigCb.checked);
    requestRender();
  });
  toggleCapsulesCb.addEventListener('change', () => {
    rig.setShowCapsules(toggleCapsulesCb.checked);
    requestRender();
  });
  toggleAxesCb.addEventListener('change', () => {
    rig.setShowJointAxes(toggleAxesCb.checked);
    requestRender();
  });

  async function ensureMusclesLoaded(url = configuredMusclesUrl) {
    if (muscleLayer) return true;
    try {
      const data = await loadMusclesData(url);
      muscleLayer = createMuscleLinesLayer(solver, data);
      scene.add(muscleLayer.lineSegments);
      muscleState = { loaded: true, error: null, url };
      muscleLayer.update(solver.worldMatrices, null);
      updateBanner();
      return true;
    } catch (err) {
      muscleState = {
        loaded: false,
        error: err instanceof Error ? err.message : String(err),
        url,
      };
      updateBanner();
      return false;
    }
  }

  toggleMusclesCb.addEventListener('change', async () => {
    if (toggleMusclesCb.checked) {
      const ok = await ensureMusclesLoaded();
      if (!ok) {
        toggleMusclesCb.checked = false;
        return;
      }
      muscleLayer.lineSegments.visible = true;
      muscleLayer.update(solver.worldMatrices, null);
    } else if (muscleLayer) {
      muscleLayer.lineSegments.visible = false;
    }
    requestRender();
  });

  // Preset buttons
  for (const btn of document.querySelectorAll('.preset-btn')) {
    btn.addEventListener('click', () => {
      const pName = btn.dataset.pose;
      const camName = btn.dataset.cam;
      if (pName === 'zero') {
        applyPosePreset({});
      } else if (pName === 'knee1') {
        applyPosePreset({ knee_angle_r: 1.0 });
        selectJoint('knee_angle_r');
      } else if (pName === 'knee2') {
        applyPosePreset({ knee_angle_r: 2.0 });
        selectJoint('knee_angle_r');
      } else if (pName === 'hipflex') {
        applyPosePreset({ hip_flexion_r: 0.9, knee_angle_r: 0.5 });
        selectJoint('hip_flexion_r');
      } else if (pName === 'stride') {
        applyPosePreset({
          hip_flexion_r: 0.55,
          knee_angle_r: 0.25,
          ankle_angle_r: 0.1,
          hip_flexion_l: -0.32,
          knee_angle_l: 0.45,
          ankle_angle_l: -0.18,
          shoulder_elv_r: 0.35,
          shoulder_elv_l: 0.2,
          elbow_flexion_l: 0.45,
          elbow_flexion_r: 0.25,
        });
      }
      if (camName === 'front') {
        camera.position.set(2.45, -0.02, 0.0);
        controls.target.set(0, -0.08, 0);
        controls.update();
        requestRender();
      } else if (camName === 'side') {
        camera.position.set(0.0, -0.02, 2.55);
        controls.target.set(0, -0.08, 0);
        controls.update();
        requestRender();
      } else if (camName === 'quarter') {
        camera.position.set(2.05, 0.15, 2.05);
        controls.target.set(0, -0.08, 0);
        controls.update();
        requestRender();
      }
    });
  }

  // Runtime local file loading for optional bones_lite.glb & muscles.json
  glbFileInput.addEventListener('change', async () => {
    const file = glbFileInput.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    try {
      const res = await rig.loadBones(blobUrl);
      bonesState = res;
      toggleDebugRigCb.checked = !res.loaded;
      updateBanner();
      refreshKinematics();
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  });

  musclesFileInput.addEventListener('change', async () => {
    const file = musclesFileInput.files?.[0];
    if (!file) return;
    const blobUrl = URL.createObjectURL(file);
    try {
      if (muscleLayer) {
        scene.remove(muscleLayer.lineSegments);
        muscleLayer.dispose();
        muscleLayer = null;
      }
      const ok = await ensureMusclesLoaded(blobUrl);
      if (ok && muscleLayer) {
        toggleMusclesCb.checked = true;
        muscleLayer.lineSegments.visible = true;
        muscleLayer.update(solver.worldMatrices, null);
        requestRender();
      }
    } finally {
      URL.revokeObjectURL(blobUrl);
    }
  });

  // Throttled pointer hover raycasting + click to select body/joint axes
  const raycaster = new THREE.Raycaster();
  const pointerNdc = new THREE.Vector2();
  let lastHoverCheck = 0;

  function pickAtEvent(ev) {
    const rect = renderer.domElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    pointerNdc.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointerNdc.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointerNdc, camera);
    const hits = raycaster.intersectObjects(rig.pickables, false);
    for (const hit of hits) {
      if (hit.object.visible && hit.object.userData?.bodyName) {
        return hit.object.userData.bodyName;
      }
    }
    return null;
  }

  renderer.domElement.addEventListener('pointermove', (ev) => {
    const now = performance.now();
    if (now - lastHoverCheck < 50) return;
    lastHoverCheck = now;
    const bodyName = pickAtEvent(ev);
    hoverEl.textContent = `Hover: ${bodyName || 'none'}`;
    renderer.domElement.style.cursor = bodyName ? 'pointer' : 'grab';
    rig.setHoveredBody(bodyName);
  });

  renderer.domElement.addEventListener('click', (ev) => {
    const bodyName = pickAtEvent(ev);
    if (!bodyName) return;
    const b = solver.bodyByName.get(bodyName);
    const indep = b?.joints?.find((j) => !solver.jointByName.get(j.name)?.isCoupled);
    if (indep) {
      selectJoint(indep.name);
    } else {
      rig.setSelectedBody(bodyName);
      selectedEl.textContent = `Selected: ${bodyName}`;
      requestRender();
    }
  });

  // Responsive resize
  function handleResize() {
    const w = viewportHost.clientWidth || 100;
    const h = viewportHost.clientHeight || 100;
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    renderer.setSize(w, h);
    requestRender();
  }
  window.addEventListener('resize', handleResize);

  // Clean unmount hook for SPA navigation safety
  window.addEventListener('beforeunload', () => {
    cancelAnimationFrame(frameId);
    clearTimeout(frameId);
    controls.dispose();
    rig.dispose();
    if (muscleLayer) muscleLayer.dispose();
    floorGeo.dispose();
    floorMat.dispose();
    contactGeo.dispose();
    contactMat.dispose();
    contactTex.dispose();
    renderer.dispose();
  });

  // Expose lightweight viewer handle for deterministic verification
  window.__RIG_VIEWER__ = {
    solver,
    rig,
    applyPosePreset,
    selectJoint,
    getState: () => ({
      bonesLoaded: bonesState.loaded,
      bonesError: bonesState.error,
      musclesLoaded: muscleState.loaded,
      musclesError: muscleState.error,
      bodyCount: solver.bodyCount,
      jointCount: solver.jointCount,
      independentCount: solver.independentCount,
      bounds: rig.getWorldBounds(),
      talus_r: solver.getBodyPosition('talus_r'),
    }),
  };

  // Attempt loading optional GLB from BONES_GLB_URL (gracefully keeps debug rig on failure)
  refreshKinematics();
  updateBanner();
  bonesState = await rig.loadBones(configuredBonesUrl);
  toggleDebugRigCb.checked = !bonesState.loaded;
  updateBanner();
  refreshKinematics();
}

initViewer().catch((err) => {
  const banner = document.getElementById('asset-banner-text');
  if (banner) {
    banner.textContent = `Rig Viewer error: ${err instanceof Error ? err.message : String(err)}`;
  }
  console.error(err);
});
