import './src/index.css';
import * as THREE from 'three';
import { generateTerrain } from './core/terrain.js';
import { generatePlacement } from './core/placement.js';
import { createRng } from './core/noise.js';
import { createCreatureController } from './core/body/gait.js';
import { createTerrainMesh } from './render/terrainMesh.js';
import { createWater } from './render/water.js';
import { createSky } from './render/sky.js';
import { ATMOSPHERE_DEFAULTS, createLighting } from './render/lighting.js';
import { createCameraAndControls } from './render/camera.js';
import { createIslandObjects } from './render/objects.js';
import { createDebugOverlay } from './render/debugOverlay.js';
import { createCreatureView } from './render/creatures/creatureView.js';
import { createCreatureLabel } from './render/creatures/creatureLabel.js';
import { createThoughtLogPanel } from './render/ui/thoughtLog.js';
import { createSkillExecutor } from './core/body/skills/executor.js';
import { createCortex } from './core/cortex/cortex.js';
import {
  EXPLORE_DEFAULT_BIAS,
  createCuriosityGoalPlanner,
} from './core/navigation/goalSelector.js';
import { createBrainClient } from './core/brain/brainClient.js';
import { createNeuralWalker } from './core/brain/neuralWalker.js';
import { createPhysicsWorld } from './core/physics/world.js';
import { createObjectSpawner } from './core/objects/spawner.js';
import { createObjectMeshFactory } from './render/objects/builder.js';
import { createObjectEffects } from './render/objects/effects.js';
import { createDirector } from './core/director/director.js';
import { createSpeechController } from './render/voice/speechInput.js';
import { createMouseSource, createReplaySource } from './core/hands/sources.js';
import { createHandPhysicsController } from './core/hands/physicsHands.js';
import { createMediaPipeSource } from './render/hands/mediapipeSource.js';
import { createHandView } from './render/hands/handView.js';
import { createTerrainEditsManager } from './core/terrain/terrainEdits.js';
import { createReactionsController } from './core/body/reactions.js';

function detectSoftwareWebGL() {
  try {
    const probeCanvas = document.createElement('canvas');
    const gl = probeCanvas.getContext('webgl2') || probeCanvas.getContext('webgl');
    if (!gl) return true;
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const param = ext ? ext.UNMASKED_RENDERER_WEBGL : gl.RENDERER;
    const gpu = String(gl.getParameter(param) || '');
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return /SwiftShader|llvmpipe|softpipe|Software|Basic Render/i.test(gpu);
  } catch {
    return false;
  }
}

function readSeedFromUrl() {
  const params = new URLSearchParams(window.location.search);
  const raw = params.get('seed');
  if (raw !== null && raw.trim() !== '') {
    return raw.trim();
  }
  return '41827';
}

function writeSeedToUrl(seed) {
  const url = new URL(window.location.href);
  url.searchParams.set('seed', String(seed));
  window.history.replaceState({}, '', url.toString());
}

function createRandomSeed() {
  return String(Math.floor(10000 + Math.random() * 90000));
}

function wrapAngle(rad) {
  let a = rad % (Math.PI * 2);
  if (a > Math.PI) a -= Math.PI * 2;
  if (a < -Math.PI) a += Math.PI * 2;
  return a;
}

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

function findGentlestSpawn(terrain, placement) {
  const center = terrain.features?.meadowCenter ?? { x: 0, z: 0 };
  const nav = placement.navigation;
  let best = null;
  let bestScore = Infinity;

  for (let r = 0; r <= 24; r += 2) {
    const steps = r === 0 ? 1 : Math.max(8, Math.round((Math.PI * 2 * r) / 2.5));
    for (let i = 0; i < steps; i++) {
      const ang = (i / steps) * Math.PI * 2;
      const x = center.x + Math.cos(ang) * r;
      const z = center.z + Math.sin(ang) * r;
      if (!nav.isWalkable(x, z)) continue;
      let minObsGap = Infinity;
      for (let oi = 0; oi < placement.objects.length; oi++) {
        const o = placement.objects[oi];
        const gap = Math.hypot(x - o.x, z - o.z) - (o.radius ?? 0);
        if (gap < minObsGap) minObsGap = gap;
      }
      const slope = terrain.slopeDegreesAt(x, z);
      const obsPenalty = minObsGap < 6.0 ? (6.0 - minObsGap) * 4.0 : 0;
      const score = slope + r * 0.12 + obsPenalty;
      if (score < bestScore) {
        bestScore = score;
        best = { x, z };
      }
    }
  }

  if (best) return best;
  return nav.findNearestWalkable(center.x, center.z, 45) || nav.findNearestWalkable(0, 0, 60) || { x: 0, z: 0 };
}

function buildWorldAdapter(terrain, placement) {
  return {
    waterLevel: terrain.waterLevel,
    worldSize: terrain.worldSize,
    sampleHeight: terrain.sampleHeight,
    slopeDegreesAt: terrain.slopeDegreesAt,
    navigation: placement.navigation,
    obstacles: placement.objects,
    allowScramble: true,
  };
}

async function init() {
  const container = document.getElementById('viewport');
  const cameraModeBtn = document.getElementById('camera-mode-btn');
  const roamingModeSelect = document.getElementById('roaming-mode-select');
  const creatureToggleBtn = document.getElementById('creature-toggle');
  const creaturePauseBtn = document.getElementById('creature-pause');
  const creatureResetBtn = document.getElementById('creature-reset');
  const wireframeBtn = document.getElementById('wireframe-toggle');
  const debugBtn = document.getElementById('debug-toggle');
  const regenerateBtn = document.getElementById('regenerate-btn');

  const debugPanelEl = document.getElementById('debug-panel');
  const debugPerfEl = document.getElementById('debug-perf');
  const debugNavEl = document.getElementById('debug-nav');
  const debugGoalEl = document.getElementById('debug-goal');
  const debugClickEl = document.getElementById('debug-click');
  const heatmapToggleBtn = document.getElementById('heatmap-toggle');
  const exploreBiasSlider = document.getElementById('explore-bias-slider');
  const exploreBiasValEl = document.getElementById('explore-bias-val');
  const debugBrainSourceEl = document.getElementById('debug-brain-source');
  const debugBrainPerfEl = document.getElementById('debug-brain-perf');
  const debugBrainRatesEl = document.getElementById('debug-brain-rates');
  const debugBrainRasterCanvas = document.getElementById('debug-brain-raster');
  const debugLesionCbs = Array.from(document.querySelectorAll('.debug-lesion-cb'));
  const debugShuffledCb = document.getElementById('debug-brain-shuffled');
  const debugNoiseCb = document.getElementById('debug-brain-noise');
  const debugPhysicsPerfEl = document.getElementById('debug-physics-perf');
  const debugPhysCbs = Array.from(document.querySelectorAll('.debug-phys-cb'));
  const physDropBoxBtn = document.getElementById('phys-drop-box');
  const physDropSphereBtn = document.getElementById('phys-drop-sphere');
  const physDropCylBtn = document.getElementById('phys-drop-cyl');
  const physClearBtn = document.getElementById('phys-clear-bodies');
  const objShakeCb = document.getElementById('obj-shake-cb');
  const objAudioCb = document.getElementById('obj-audio-cb');
  const objSpawnForm = document.getElementById('obj-spawn-form');
  const objSpawnInput = document.getElementById('obj-spawn-input');
  const debugLastSpecEl = document.getElementById('debug-last-spec');
  const persObedSlider = document.getElementById('pers-obedience');
  const persObedValEl = document.getElementById('pers-obedience-val');
  const persCurSlider = document.getElementById('pers-curiosity');
  const persCurValEl = document.getElementById('pers-curiosity-val');
  const persFearSlider = document.getElementById('pers-fearfulness');
  const persFearValEl = document.getElementById('pers-fearfulness-val');
  const persResetBtn = document.getElementById('pers-reset-btn');
  const handsModeSelect = document.getElementById('hands-mode-select');
  const handsSourceSelect = document.getElementById('hands-source-select');
  const handsDepthSelect = document.getElementById('hands-depth-select');
  const handsCalibBtn = document.getElementById('hands-calib-btn');
  const handsScaleSlider = document.getElementById('hands-scale-slider');
  const handsScaleValEl = document.getElementById('hands-scale-val');
  const handsSnapCb = document.getElementById('hands-snap-cb');
  const handsMirrorCb = document.getElementById('hands-mirror-cb');
  const handsPreviewCb = document.getElementById('hands-preview-cb');
  const debugHandsGestureEl = document.getElementById('debug-hands-gesture');
  const debugHandsPerfEl = document.getElementById('debug-hands-perf');
  const debugHandsNoteEl = document.getElementById('debug-hands-note');
  const handCamCardEl = document.getElementById('hand-cam-card');
  const handCamStatusEl = document.getElementById('hand-cam-status');
  const handCamHideBtn = document.getElementById('hand-cam-hide-btn');
  const handCamOffBtn = document.getElementById('hand-cam-off-btn');
  const handCamPreviewCanvas = document.getElementById('hand-cam-preview');
  const handCamNoteEl = document.getElementById('hand-cam-note');

  if (!container || !wireframeBtn || !debugBtn || !regenerateBtn) {
    return;
  }

  const skeletonResp = await fetch('/assets/body/skeleton_core.json');
  if (!skeletonResp.ok) {
    throw new Error(`Failed to load /assets/body/skeleton_core.json (${skeletonResp.status})`);
  }
  const skeletonData = await skeletonResp.json();

  const isSoftwareGl = detectSoftwareWebGL();
  const width = container.clientWidth || window.innerWidth;
  const height = container.clientHeight || window.innerHeight;

  const renderer = new THREE.WebGLRenderer({
    antialias: !isSoftwareGl,
    powerPreference: 'high-performance',
  });
  renderer.setSize(width, height);
  renderer.setPixelRatio(isSoftwareGl ? 0.5 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = !isSoftwareGl;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  container.appendChild(renderer.domElement);

  const scene = new THREE.Scene();

  let currentSeed = readSeedFromUrl();
  let terrain = generateTerrain({
    seed: currentSeed,
    segments: 288,
    worldSize: 260,
  });
  let placement = generatePlacement(terrain);

  const lighting = createLighting(scene, renderer, {
    isSoftwareGl,
    fogColor: ATMOSPHERE_DEFAULTS.fogColor,
    fogDensity: ATMOSPHERE_DEFAULTS.fogDensity,
    sunDirection: ATMOSPHERE_DEFAULTS.sunDirection,
  });

  const sky = createSky({
    fogColor: ATMOSPHERE_DEFAULTS.fogColor,
    sunDirection: ATMOSPHERE_DEFAULTS.sunDirection,
  });
  scene.add(sky.mesh);

  const terrainMesh = createTerrainMesh(terrain);
  scene.add(terrainMesh.mesh);

  const water = createWater({
    waterLevel: terrain.waterLevel,
    radius: 3200,
  });
  scene.add(water.mesh);

  const islandObjects = createIslandObjects(terrain, placement);
  scene.add(islandObjects.group);

  const camRig = createCameraAndControls({
    width,
    height,
    domElement: renderer.domElement,
    getTerrain: () => terrain,
    getObstacles: () => placement.objects,
    isSoftwareGl,
  });

  let exploreBias = EXPLORE_DEFAULT_BIAS;
  let creatureSpawn = findGentlestSpawn(terrain, placement);
  let goalPlanner = createCuriosityGoalPlanner({
    seed: currentSeed,
    terrain,
    navigation: placement.navigation,
    spawn: creatureSpawn,
    exploreBias,
  });
  goalPlanner.pickNextGoal(creatureSpawn);

  const firstPath = goalPlanner.getActivePath();
  const firstTarget = firstPath[1] ?? firstPath[0] ?? creatureSpawn;
  let initialHeading = Math.hypot(firstTarget.x - creatureSpawn.x, firstTarget.z - creatureSpawn.z) > 1e-4
    ? Math.atan2(-(firstTarget.z - creatureSpawn.z), firstTarget.x - creatureSpawn.x)
    : 0;

  const physicsBodiesGroup = new THREE.Group();
  physicsBodiesGroup.name = 'PhysicsDynamicBodiesGroup';
  scene.add(physicsBodiesGroup);
  const dynamicVisualMap = new Map();
  const pendingVisualMap = new Map();

  function removeDynamicVisual(id) {
    objectEffects?.removeShimmer(id);
    const pEntry = pendingVisualMap.get(id);
    if (pEntry) {
      physicsBodiesGroup.remove(pEntry.mesh);
      pEntry.dispose();
      pendingVisualMap.delete(id);
    }
    const entry = dynamicVisualMap.get(id);
    if (!entry) return;
    physicsBodiesGroup.remove(entry.mesh);
    if (typeof entry.dispose === 'function') {
      entry.dispose();
    } else if (entry.disposables) {
      entry.disposables.forEach((d) => d.dispose());
    }
    dynamicVisualMap.delete(id);
  }

  function clearAllDynamicVisuals() {
    for (const id of Array.from(pendingVisualMap.keys())) {
      removeDynamicVisual(id);
    }
    for (const id of Array.from(dynamicVisualMap.keys())) {
      removeDynamicVisual(id);
    }
    objectEffects?.clearAll();
  }

  function buildMaterialForDensity(density = 650, customColor = null) {
    let hex = 0x9b7b52;
    let rough = 0.72;
    let metal = 0.08;
    if (customColor !== null && customColor !== undefined) {
      hex = customColor;
    } else if (density < 950) {
      hex = 0x8f663c; // wood
      rough = 0.78;
    } else if (density > 1900) {
      hex = 0x5c636d; // rock / metal
      rough = 0.56;
      metal = 0.25;
    }
    return new THREE.MeshStandardMaterial({ color: hex, roughness: rough, metalness: metal });
  }

  function ensureDynamicVisual(id, spec = null) {
    if (dynamicVisualMap.has(id)) return dynamicVisualMap.get(id);
    const tr = physicsWorld.getTransform(id);
    if (!tr) return null;

    const snap = physicsWorld.debugSnapshot();
    const bInfo = snap.bodies.find((b) => b.id === id);
    const parts = bInfo?.parts?.length
      ? bInfo.parts
      : [{ shape: tr.shape || 'box', halfExtents: tr.halfExtents, pos: [0, 0, 0], rot: { x: 0, y: 0, z: 0, w: 1 } }];

    const group = new THREE.Group();
    group.name = `PhysBody_${id}`;
    const disposables = [];
    const density = spec?.density ?? (tr.mass / Math.max(1e-4, tr.volume));
    const mat = buildMaterialForDensity(density, spec?.color);
    disposables.push(mat);

    for (const part of parts) {
      let geo;
      if (part.shape === 'sphere') {
        geo = new THREE.SphereGeometry(Math.max(0.03, part.radius || tr.halfExtents.x), 16, 12);
      } else if (part.shape === 'cylinder') {
        const r = Math.max(0.03, part.radius || tr.halfExtents.x);
        const h = Math.max(0.05, part.height || tr.halfExtents.y * 2);
        geo = new THREE.CylinderGeometry(r, r, h, 14);
      } else if (part.shape === 'capsule') {
        const r = Math.max(0.03, part.radius || tr.halfExtents.x);
        const h = Math.max(0.05, (part.height || tr.halfExtents.y * 2) - 2 * r);
        geo = new THREE.CapsuleGeometry(r, h, 6, 12);
      } else if (part.shape === 'cone') {
        const r = Math.max(0.03, part.radius || tr.halfExtents.x);
        const h = Math.max(0.05, part.height || tr.halfExtents.y * 2);
        geo = new THREE.ConeGeometry(r, h, 12);
      } else {
        const hx = part.halfExtents?.x || tr.halfExtents.x;
        const hy = part.halfExtents?.y || tr.halfExtents.y;
        const hz = part.halfExtents?.z || tr.halfExtents.z;
        geo = new THREE.BoxGeometry(hx * 2, hy * 2, hz * 2);
      }
      disposables.push(geo);
      const subMesh = new THREE.Mesh(geo, mat);
      subMesh.castShadow = !isSoftwareGl;
      subMesh.receiveShadow = true;
      if (part.pos) subMesh.position.set(part.pos[0], part.pos[1], part.pos[2]);
      if (part.rot) subMesh.quaternion.set(part.rot.x || 0, part.rot.y || 0, part.rot.z || 0, part.rot.w ?? 1);
      group.add(subMesh);
    }

    group.position.set(tr.position.x, tr.position.y, tr.position.z);
    group.quaternion.set(tr.rotation.x, tr.rotation.y, tr.rotation.z, tr.rotation.w);
    physicsBodiesGroup.add(group);

    const entry = { mesh: group, disposables };
    dynamicVisualMap.set(id, entry);
    return entry;
  }

  function syncDynamicVisuals() {
    for (const [id, entry] of dynamicVisualMap.entries()) {
      const tr = physicsWorld.getTransform(id);
      if (!tr) {
        removeDynamicVisual(id);
      } else {
        entry.mesh.position.set(tr.position.x, tr.position.y, tr.position.z);
        entry.mesh.quaternion.set(tr.rotation.x, tr.rotation.y, tr.rotation.z, tr.rotation.w);
      }
    }
  }

  const objectMeshFactory = createObjectMeshFactory({ isSoftwareGl, renderer });
  const objectEffects = createObjectEffects({
    scene,
    camera: camRig.camera,
    getHeightAt: (x, z) => terrain.heightAccess.getHeight(x, z),
  });

  function updateLastSpecDebugPanel() {
    if (!debugLastSpecEl) return;
    const last = objectSpawner?.getLastSpecRecord();
    if (!last) {
      debugLastSpecEl.textContent = 'Last Spec: none';
      return;
    }
    if (!last.valid || !last.spec) {
      debugLastSpecEl.textContent = `Last Spec (${last.source || 'text'}): REJECTED - ${last.reason || 'invalid'}`;
      return;
    }
    const s = last.spec;
    const clampTxt = last.changes?.length ? `\nclamps: ${last.changes.join('; ')}` : '';
    debugLastSpecEl.textContent =
      `Last Spec [${last.source}]: ${s.name}${s.archetype ? ` (${s.archetype})` : ''}\n` +
      `parts=${s.parts.length} mass=${s.physics.mass_kg}kg bbox=[${last.stats?.bbox?.join('x')}]m spawn=${s.spawn.mode}\n` +
      `affordances=[${s.affordances.join(', ')}]${clampTxt}`;
  }

  const physicsWorld = createPhysicsWorld({
    seed: currentSeed,
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn,
    onBeforeRemove: (info) => removeDynamicVisual(info.id),
  });
  await physicsWorld.init({
    seed: currentSeed,
    terrain,
    heightAccess: terrain.heightAccess,
    objects: placement.objects,
    creatureSpawn,
  });
  let latestPhysicsSnapshot = physicsWorld.debugSnapshot(creatureSpawn);

  let controller = createCreatureController(skeletonData, buildWorldAdapter(terrain, placement), {
    seed: currentSeed,
    x: creatureSpawn.x,
    z: creatureSpawn.z,
    heading: initialHeading,
    allowScramble: true,
    physicsResolver: (req) => physicsWorld.resolveCreatureMovement(req),
  });
  let creatureView = createCreatureView(skeletonData, controller, () => terrain);
  scene.add(creatureView.group);

  const creatureLabel = createCreatureLabel(container);
  let cortex = null;
  let handsController = null;
  let reactionsController = null;
  let debugOverlayRef = null;

  const terrainEdits = createTerrainEditsManager({
    heightAccess: terrain.heightAccess,
    navigation: placement.navigation,
    physicsWorld,
    onTerrainEdited: ({ bounds, edit }) => {
      terrainMesh.updateRegion(terrain, bounds);
      debugOverlayRef?.updateWalkabilityRegion?.(bounds);
      if (edit?.kind === 'dig') {
        const cy = terrain.heightAccess.getHeight(edit.x, edit.z);
        objectEffects.triggerDigBurst({ x: edit.x, y: cy, z: edit.z }, edit.radius);
        objectEffects.spawnSoilMound(edit.x + edit.radius * 0.9, edit.z + edit.radius * 0.3, null, 0.95);
      } else if (edit?.kind === 'impact_crater') {
        const cy = terrain.heightAccess.getHeight(edit.x, edit.z);
        objectEffects.triggerDigBurst({ x: edit.x, y: cy, z: edit.z }, edit.radius);
      }
    },
  });

  const objectSpawner = createObjectSpawner({
    seed: currentSeed,
    physicsWorld,
    heightAccess: terrain.heightAccess,
    objectsList: placement.objects,
    getCreatureState: () => controller.getTelemetry(),
    getHandTarget: () => (handsController ? handsController.getActivePinchTarget() : null),
    fetchRemoteSpec: async (text) => {
      const resp = await fetch('/api/objects/spec', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text }),
      });
      if (!resp.ok) {
        const body = await resp.json().catch(() => ({}));
        throw new Error(body.error || `HTTP ${resp.status}`);
      }
      return resp.json();
    },
    onVisualSpawn: (id, spec, meta) => {
      objectEffects.removeShimmer(id);
      const pendingPrev = pendingVisualMap.get(id);
      if (pendingPrev) {
        physicsBodiesGroup.remove(pendingPrev.mesh);
        pendingPrev.dispose();
        pendingVisualMap.delete(id);
      }
      if (meta?.pending) {
        const halfY = spec.parts ? 0.5 : 0.4;
        if (meta.mode === 'drop' || meta.mode === 'throw') {
          objectEffects.spawnShimmer(id, meta.position.x, meta.position.y, meta.position.z, 'drop', halfY);
        } else {
          const built = objectMeshFactory.buildVisualForSpec(spec);
          built.group.position.set(meta.position.x, meta.position.y, meta.position.z);
          built.setDissolve(1.0, 0x38bdf8);
          physicsBodiesGroup.add(built.group);
          pendingVisualMap.set(id, { mesh: built.group, setDissolve: built.setDissolve, dispose: built.dispose });
          objectEffects.spawnMaterializeBurst(meta.position.x, meta.position.y, meta.position.z, 0.5);
        }
        return;
      }
      // Activated physical mesh
      removeDynamicVisual(id);
      const built = objectMeshFactory.buildVisualForSpec(spec);
      const tr = physicsWorld.getTransform(id);
      if (tr) {
        built.group.position.set(tr.position.x, tr.position.y, tr.position.z);
        built.group.quaternion.set(tr.rotation.x, tr.rotation.y, tr.rotation.z, tr.rotation.w);
      }
      built.setDissolve(0);
      physicsBodiesGroup.add(built.group);
      dynamicVisualMap.set(id, { mesh: built.group, setDissolve: built.setDissolve, dispose: built.dispose });
    },
    onVisualUpdate: (id, state) => {
      if (state.pending) {
        const p = pendingVisualMap.get(id);
        if (p) {
          p.setDissolve(Math.max(0, 1 - (state.materializeProgress ?? 1)), 0x38bdf8);
        }
      } else if (state.dissolve !== undefined) {
        const entry = dynamicVisualMap.get(id);
        if (entry?.setDissolve) {
          entry.setDissolve(state.dissolve, 0xfbbf24);
        }
      }
    },
    onVisualRemove: (id) => {
      removeDynamicVisual(id);
    },
    onDustBurst: (pos, energyJ) => {
      objectEffects.triggerDustBurst(pos, energyJ);
    },
    onEvent: (ev) => {
      if (ev.type === 'object_activated') {
        thoughtLog.addEntry({
          badge: 'WORLD',
          text: `Object active: ${ev.name} (${ev.mass_kg} kg) [${ev.affordances.join(', ')}]`,
          detail: ev,
        });
      } else if (ev.type === 'object_refused' || ev.type === 'object_rejected' || ev.type === 'object_error') {
        thoughtLog.addEntry({
          badge: 'RULE',
          text: `Object spawn skipped: ${ev.reason}`,
          detail: ev,
        });
      } else if (ev.type === 'object_impact') {
        thoughtLog.addEntry({
          badge: 'WORLD',
          text: `Impact: ${ev.name} @ ${ev.speedMps} m/s (${ev.energyJ} J)`,
          detail: ev,
        });
      }
      updateLastSpecDebugPanel();
    },
  });

  function buildSkillExecutorForWorld() {
    return createSkillExecutor({
      controller,
      terrain,
      placement,
      summits: goalPlanner.summits,
      seed: currentSeed,
      visitTracker: goalPlanner.visitTracker,
      physics: physicsWorld,
      objectSpawner,
      terrainEdits,
      onEvent: (ev) => {
        if (cortex) cortex.handleExecutorEvent(ev);
        if (thoughtLog) thoughtLog.updateInspector();
      },
    });
  }

  let skillExecutor = buildSkillExecutorForWorld();

  function getOverseerPos() {
    return { x: camRig.camera.position.x, z: camRig.camera.position.z };
  }

  let director = null;
  let speechController = null;

  const thoughtLogEl = document.getElementById('thought-log');
  const thoughtLog = createThoughtLogPanel(thoughtLogEl, {
    onSubmitUtterance: (text, meta = {}) => {
      if (director) {
        void director.processUtterance(text, {
          overseerPos: getOverseerPos(),
          source: meta?.source || 'typed',
        });
      } else if (cortex) {
        cortex.submitUtterance(text, getOverseerPos());
      }
    },
    onProviderChange: (mode) => {
      providerManuallySelected = true;
      if (cortex) cortex.setProviderMode(mode);
    },
    onDirectorToggle: (flag) => {
      if (director) director.setEnabled(flag);
      thoughtLog.addEntry({
        badge: 'RULE',
        text: flag
          ? 'Director enabled: utterances route to world + creature.'
          : 'Director disabled: utterances route directly to creature with zero world edits.',
      });
    },
    onMicDown: () => {
      speechController?.startPushToTalk();
    },
    onMicUp: () => {
      speechController?.stopPushToTalk();
    },
    onMicClick: () => {
      speechController?.toggleContinuousListening();
    },
    onLanguageChange: (lang) => {
      speechController?.setLanguage(lang);
    },
    onContinuousChange: (flag) => {
      speechController?.setContinuous(flag);
    },
    getInspectorState: () => (cortex ? cortex.getInspectorState() : null),
  });

  cortex = createCortex({
    seed: currentSeed,
    controller,
    executor: skillExecutor,
    terrain,
    placement,
    physics: physicsWorld,
    summits: goalPlanner.summits,
    providerMode: 'mock',
    getHandPerception: () => (handsController ? handsController.getPerceptionSummary() : null),
    onLog: (entry) => {
      thoughtLog.addEntry(entry);
      thoughtLog.updateInspector();
    },
  });

  function buildDirectorWorldSummary() {
    const ct = controller.getTelemetry();
    const activeIds = objectSpawner.getActiveIds();
    const nearbyObjects = [];
    for (const id of activeIds) {
      const rec = objectSpawner.getRecord(id);
      const tr = physicsWorld.getTransform(id);
      if (!rec || !tr) continue;
      const dist = Math.hypot(tr.position.x - ct.position.x, tr.position.z - ct.position.z);
      if (dist <= 28) {
        nearbyObjects.push({
          id,
          name: rec.spec?.name || 'object',
          archetype: rec.spec?.archetype || null,
          distance_m: Number(dist.toFixed(1)),
          affordances: rec.spec?.affordances || [],
        });
      }
    }
    return {
      creature: {
        position: [Number(ct.position.x.toFixed(1)), Number(ct.position.y.toFixed(1)), Number(ct.position.z.toFixed(1))],
        mood: ct.mood || 'calm',
        state: ct.state,
        water_distance_m: Number(terrain.sampleHeight(ct.position.x, ct.position.z).toFixed(1)),
      },
      objectCount: activeIds.length + objectSpawner.getPendingIds().length,
      maxObjects: 40,
      nearbyObjects: nearbyObjects.slice(0, 8),
    };
  }

  // H1 Overseer Hands: sources (mouse, replay, local webcam) + ghost renderer + physics hand controller
  const handView = createHandView(scene);
  const mouseHandSource = createMouseSource();
  const replayHandSource = createReplaySource();
  let webcamHandStats = { running: false, delegate: 'none', avgDetectMs: 0, error: null };
  const webcamHandSource = createMediaPipeSource({
    previewCanvas: handCamPreviewCanvas,
    onStatus: (st) => {
      webcamHandStats = st;
      if (handCamStatusEl) {
        handCamStatusEl.textContent = st.error
          ? 'Camera fallback'
          : (st.running ? `Camera on (local · ${st.delegate})` : (st.starting ? 'Starting camera...' : 'Camera off'));
      }
      if (st.error && debugHandsNoteEl) {
        debugHandsNoteEl.textContent = st.error;
      }
      if (st.error && handCamNoteEl) {
        handCamNoteEl.textContent = st.error;
      }
    },
  });

  let handSourceMode = 'off'; // 'off' | 'mouse' | 'webcam' | 'replay'
  let latestRawHandFrame = null;
  let lastHandStepResult = { hands: [], speedCapMps: 15, throwCapMps: 40 };
  let showCameraPreview = true;

  handsController = createHandPhysicsController({
    physicsWorld,
    heightAccess: terrain.heightAccess,
    getCreatureState: () => controller.getTelemetry(),
    onTerrainPoke: ({ x, z, mode }) => {
      terrainEdits.addHandPoke({ x, z, mode, forceRebuild: false });
    },
    onPerceptionEvent: (ev) => {
      if (cortex) {
        const summary = ev.objectId
          ? `${ev.hand} ${ev.type.replace('hand_', '')} ${ev.name || ev.objectId}${ev.speed_mps ? ` @ ${ev.speed_mps}m/s` : ''}`
          : `${ev.hand} ${ev.type.replace('hand_', '')}${ev.distance_m !== undefined ? ` (${ev.distance_m}m)` : ''}`;
        cortex.pushExternalEvent(ev.type, summary, ev, true);
      }
    },
    onHandLifecycle: (ev) => {
      if (ev.type === 'hand_grabbed' || ev.type === 'hand_threw' || ev.type === 'hand_grabbed_creature') {
        thoughtLog.addEntry({
          badge: 'WORLD',
          text: ev.type === 'hand_grabbed_creature'
            ? `Hand ${ev.hand} pinched & lifted creature`
            : `Hand ${ev.hand} ${ev.type === 'hand_grabbed' ? 'grabbed' : 'threw'} ${ev.objectId}${ev.speed ? ` (${ev.speed} m/s)` : ''}`,
        });
      }
    },
  });

  function buildReactionsForWorld() {
    return createReactionsController({
      controller,
      skillExecutor,
      physicsWorld,
      handController: handsController,
      navigation: placement.navigation,
      terrain,
      onEvent: (ev) => {
        if (cortex) {
          cortex.pushExternalEvent(ev.type, `${ev.type.replace('creature_', '')}${ev.reaction ? `: ${ev.reaction}` : ''}`, ev, true);
        }
        thoughtLog.addEntry({
          badge: 'RULE',
          text: `Reflex ${ev.type.replace('creature_', '')}${ev.severity ? ` (${ev.severity})` : ''}${ev.energyJ ? ` ${ev.energyJ}J` : ''}`,
          detail: ev,
        });
      },
    });
  }
  reactionsController = buildReactionsForWorld();

  mouseHandSource.onFrame((f) => { latestRawHandFrame = f; });
  replayHandSource.onFrame((f) => { latestRawHandFrame = f; });
  webcamHandSource.onFrame((f) => { latestRawHandFrame = f; });

  function getHandCameraDescriptor() {
    const cam = camRig.camera;
    const fwd = new THREE.Vector3();
    cam.getWorldDirection(fwd);
    const tgt = camRig.controls?.target || controller.getTelemetry().position;
    const focusDist = cam.position.distanceTo(new THREE.Vector3(tgt.x, tgt.y ?? 2, tgt.z));
    return {
      position: { x: cam.position.x, y: cam.position.y, z: cam.position.z },
      forward: { x: fwd.x, y: fwd.y, z: fwd.z },
      fovDeg: cam.fov || 46,
      aspect: cam.aspect || 16 / 9,
      focusDist: Math.max(4, Math.min(90, focusDist)),
    };
  }

  function updateHandUiSync() {
    if (handsModeSelect) handsModeSelect.value = handSourceMode;
    if (handsSourceSelect) handsSourceSelect.value = handSourceMode;
    if (handsDepthSelect) handsDepthSelect.value = handsController.getDepthMode();
    if (handsScaleSlider) handsScaleSlider.value = String(handsController.getHandScale());
    if (handsScaleValEl) handsScaleValEl.textContent = String(handsController.getHandScale());
    if (handsSnapCb) handsSnapCb.checked = handsController.getSnapAssist();
    if (handsMirrorCb) handsMirrorCb.checked = handsController.getSelfieMirror();
    if (handsPreviewCb) handsPreviewCb.checked = showCameraPreview;

    if (handCamCardEl) {
      handCamCardEl.hidden = !(handSourceMode === 'webcam' && showCameraPreview);
    }
    if (camRig.controls) {
      // Prevent orbit drag from fighting Mouse hand pinch/fist dragging
      camRig.controls.enabled = handSourceMode !== 'mouse';
    }
  }

  async function setHandSourceMode(nextMode) {
    const valid = ['off', 'mouse', 'webcam', 'replay'].includes(nextMode) ? nextMode : 'off';
    if (valid === handSourceMode) {
      updateHandUiSync();
      return handSourceMode;
    }
    mouseHandSource.stop();
    replayHandSource.stop();
    webcamHandSource.stop();
    handsController.clearAll(Date.now());
    handView.update([], handsController.getHandScale());
    latestRawHandFrame = null;
    lastHandStepResult = { hands: [], speedCapMps: handsController.getSpeedCapMps(), throwCapMps: 40 };

    handSourceMode = valid;
    handsController.setSourceUsesRawCamera(valid === 'webcam');

    if (valid === 'mouse') {
      mouseHandSource.start();
      if (debugHandsNoteEl) {
        debugHandsNoteEl.textContent = 'Mouse hand: move=aim, Left=pinch, Right=fist, Wheel=depth, Shift=spread.';
      }
    } else if (valid === 'replay') {
      replayHandSource.start();
      if (debugHandsNoteEl) {
        debugHandsNoteEl.textContent = 'Replay clip: reach -> open -> pinch -> lift -> throw -> push -> point.';
      }
    } else if (valid === 'webcam') {
      if (debugHandsNoteEl) {
        debugHandsNoteEl.textContent = 'Webcam local-only; single cam gives x/y/pose accurate, depth rough.';
      }
      const ok = await webcamHandSource.start();
      if (!ok) {
        thoughtLog.addEntry({
          badge: 'RULE',
          text: webcamHandStats.error || 'Webcam unavailable; use Mouse or Replay hand mode.',
        });
      }
    } else if (debugHandsNoteEl) {
      debugHandsNoteEl.textContent = 'Hands disabled.';
    }
    updateHandUiSync();
    return handSourceMode;
  }

  function stepHands(dt) {
    if (handSourceMode === 'off') {
      if (debugHandsGestureEl) debugHandsGestureEl.textContent = 'off';
      if (debugHandsPerfEl) {
        debugHandsPerfEl.textContent = `Hands off · speedCap=${handsController.getSpeedCapMps().toFixed(1)}m/s · throwCap=40m/s`;
      }
      return;
    }
    const nowMs = Date.now();
    if (handSourceMode === 'replay') {
      latestRawHandFrame = replayHandSource.step(dt);
    } else if (handSourceMode === 'mouse') {
      latestRawHandFrame = mouseHandSource.step(dt, nowMs);
    }
    if (latestRawHandFrame) {
      lastHandStepResult = handsController.stepFrame(latestRawHandFrame, getHandCameraDescriptor(), dt);
      handView.update(lastHandStepResult.hands, handsController.getHandScale());
    }
    const h0 = lastHandStepResult.hands[0];
    if (debugHandsGestureEl) {
      debugHandsGestureEl.textContent = h0
        ? `${h0.handedness}:${h0.gesture}${h0.heldBodyId ? ` (${h0.heldBodyId})` : ''}`
        : `${handSourceMode}:searching`;
    }
    if (debugHandsPerfEl) {
      const cal = handsController.getCalibrationState();
      const detStr = handSourceMode === 'webcam'
        ? `det=${webcamHandStats.avgDetectMs.toFixed(1)}ms(${webcamHandStats.delegate})`
        : handSourceMode;
      const depthStr = handsController.getDepthMode() === 'size'
        ? `size${cal.active ? '(cal...)' : '(rough!)'}`
        : handsController.getDepthMode();
      debugHandsPerfEl.textContent =
        `${detStr} · depth=${depthStr} · cap=${lastHandStepResult.speedCapMps.toFixed(1)}m/s · held=${h0?.heldBodyId || 'none'}`;
    }
  }

  // MouseSource pointer listeners on WebGL canvas
  const onHandPointerMove = (e) => {
    if (handSourceMode !== 'mouse') return;
    const rect = renderer.domElement.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
    mouseHandSource.setPointer({
      x: nx,
      y: ny,
      shiftKey: e.shiftKey,
    }, Date.now());
  };
  const onHandPointerDown = (e) => {
    if (handSourceMode !== 'mouse') return;
    if (e.button === 0) mouseHandSource.setPointer({ leftButton: true, shiftKey: e.shiftKey }, Date.now());
    if (e.button === 2) mouseHandSource.setPointer({ rightButton: true, shiftKey: e.shiftKey }, Date.now());
  };
  const onHandPointerUp = (e) => {
    if (handSourceMode !== 'mouse') return;
    if (e.button === 0) mouseHandSource.setPointer({ leftButton: false, shiftKey: e.shiftKey }, Date.now());
    if (e.button === 2) mouseHandSource.setPointer({ rightButton: false, shiftKey: e.shiftKey }, Date.now());
  };
  const onHandWheel = (e) => {
    if (handSourceMode !== 'mouse') return;
    e.preventDefault();
    mouseHandSource.setPointer({ wheelDeltaY: e.deltaY }, Date.now());
  };
  const onHandContextMenu = (e) => {
    if (handSourceMode === 'mouse') e.preventDefault();
  };
  renderer.domElement.addEventListener('pointermove', onHandPointerMove);
  renderer.domElement.addEventListener('pointerdown', onHandPointerDown);
  window.addEventListener('pointerup', onHandPointerUp);
  renderer.domElement.addEventListener('wheel', onHandWheel, { passive: false });
  renderer.domElement.addEventListener('contextmenu', onHandContextMenu);

  // Director wiring (replaces direct cortex route when enabled)
  director = createDirector({
    spawner: objectSpawner,
    cortex: {
      submitPreparedUtterance: (...args) => cortex.submitPreparedUtterance(...args),
      submitUtterance: (...args) => cortex.submitUtterance(...args),
    },
    getWorldSummary: buildDirectorWorldSummary,
    getProviderMode: () => cortex?.getProviderMode?.() || 'mock',
    fetchRemoteDirector: async ({ transcript, worldSummary, recentUtterances }) => {
      const resp = await fetch('/api/director', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ transcript, worldSummary, recentUtterances }),
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) {
        throw new Error(data?.error || `HTTP ${resp.status}`);
      }
      return data;
    },
    onLog: (entry) => {
      thoughtLog.addEntry(entry);
      thoughtLog.updateInspector();
    },
  });

  speechController = createSpeechController({
    language: 'en-US',
    continuous: false,
    onStateChange: (nextState, info) => {
      thoughtLog.setSpeechState(nextState, info);
    },
    onInterim: (txt) => {
      thoughtLog.setInterimText(txt);
    },
    onFinal: ({ transcript, confidence, path }) => {
      thoughtLog.setInterimText('');
      if (director) {
        void director.processUtterance(transcript, {
          overseerPos: getOverseerPos(),
          confidence,
          source: path || 'speech',
        });
      }
    },
    onError: (msg, code) => {
      thoughtLog.addEntry({
        badge: 'RULE',
        text: `Speech (${code || 'error'}): ${msg}`,
      });
    },
    onNotice: (msg) => {
      thoughtLog.showCloudNotice(msg);
      thoughtLog.addEntry({ badge: 'RULE', text: msg });
    },
  });

  function syncPersonalitySliders() {
    if (!cortex) return;
    const p = cortex.getPersonality();
    if (persObedSlider) persObedSlider.value = String(p.obedience);
    if (persObedValEl) persObedValEl.textContent = p.obedience.toFixed(2);
    if (persCurSlider) persCurSlider.value = String(p.curiosity);
    if (persCurValEl) persCurValEl.textContent = p.curiosity.toFixed(2);
    if (persFearSlider) persFearSlider.value = String(p.fearfulness);
    if (persFearValEl) persFearValEl.textContent = p.fearfulness.toFixed(2);
  }
  syncPersonalitySliders();

  let creatureVisible = true;
  let creaturePaused = false;
  let providerManuallySelected = false;
  let roamingMode = 'neural'; // 'neural' | 'rule-based' | 'cortex' | 'off'
  let commandOverride = null;
  let neuralLogTimer = 0;

  let brainReady = false;
  let brainStepping = false;
  let brainSnapshot = null;
  let brainLatestOutput = {
    speed: 0,
    turnRate: 0,
    stop: false,
    rates: { forward: 0, turnL: 0, turnR: 0, stop: 0, networkHz: 0 },
  };
  let brainLatestRasterMeta = { spikeCount: 0, startMs: 0, endMs: 0 };

  function handleReflexLog(reason, stats) {
    thoughtLog.addEntry({
      badge: 'RULE',
      text: `Safety reflex #${stats.reflexCount}: ${reason} (rate ${stats.reflexesPerMin}/min)`,
      detail: stats,
    });
  }

  let neuralWalker = createNeuralWalker({
    terrain,
    placement,
    goalPlanner,
    controller,
    physics: physicsWorld,
    onReflex: handleReflexLog,
  });

  const brainClient = createBrainClient({
    binUrl: '/assets/brain/brain.bin',
    metaUrl: '/assets/brain/brain.meta.json',
    shuffledUrl: '/assets/brain/brain_shuffled.bin',
    creatureCount: 1,
    seed: currentSeed,
  });

  function updateBrainHud(snap = brainSnapshot, raster = null) {
    const rStats = neuralWalker.getStats();
    if (snap) {
      const baseName = snap.source === 'banc-reduced' ? 'BANC v888 reduced' : 'SYNTHETIC BRAIN';
      const shufTag = snap.shuffled ? ' · SHUFFLED' : '';
      const lesTag = snap.lesionedGroups?.length ? ` · lesioned:[${snap.lesionedGroups.join(',')}]` : '';
      if (debugBrainSourceEl) {
        debugBrainSourceEl.textContent = `${baseName}${shufTag}${lesTag} (${snap.neuronCount.toLocaleString()}n)`;
      }
      if (debugBrainPerfEl) {
        debugBrainPerfEl.textContent = `brain ${snap.brainLoadMs.toFixed(2)} ms | reflex ${rStats.reflexCount} (${rStats.reflexesPerMin}/m)`;
      }
      const c = snap.creatures?.[0];
      if (c && debugBrainRatesEl) {
        debugBrainRatesEl.textContent =
          `fwd=${c.rates.forward.toFixed(1)}Hz L=${c.rates.turnL.toFixed(1)}Hz R=${c.rates.turnR.toFixed(1)}Hz stop=${c.rates.stop.toFixed(1)}Hz | cmd=(${c.speed.toFixed(2)}, ${c.turnRate >= 0 ? '+' : ''}${c.turnRate.toFixed(2)})`;
      }
      thoughtLog.setNeuralStatus({
        connected: brainReady,
        source: snap.source,
        shuffled: snap.shuffled,
        mode: roamingMode,
      });
    } else {
      thoughtLog.setNeuralStatus({ connected: false, mode: roamingMode });
    }

    if (raster && debugBrainRasterCanvas) {
      const ctx = debugBrainRasterCanvas.getContext('2d');
      if (ctx) {
        const w = debugBrainRasterCanvas.width;
        const h = debugBrainRasterCanvas.height;
        ctx.fillStyle = '#080b10';
        ctx.fillRect(0, 0, w, h);
        const nCount = raster.neuronCount || snap?.neuronCount || 6000;
        const sensCut = Math.round(nCount * 0.09);
        const fbCut = Math.round(nCount * 0.115);
        const outCut = Math.round(nCount * 0.145);
        const span = Math.max(1, raster.endMs - raster.startMs);
        const xScale = w / span;
        const yScale = (h - 4) / nCount;
        const times = raster.times;
        const neurons = raster.neurons;
        const bands = [
          { color: '#64748b', min: outCut, max: nCount },
          { color: '#22d3ee', min: 0, max: sensCut },
          { color: '#38bdf8', min: sensCut, max: fbCut },
          { color: '#f59e0b', min: fbCut, max: outCut },
        ];
        for (const band of bands) {
          ctx.fillStyle = band.color;
          ctx.beginPath();
          for (let i = 0; i < times.length; i++) {
            const u = neurons[i];
            if (u >= band.min && u < band.max) {
              ctx.rect((times[i] - raster.startMs) * xScale, u * yScale + 2, 1.8, 1.8);
            }
          }
          ctx.fill();
        }
        brainLatestRasterMeta = {
          spikeCount: times.length,
          startMs: raster.startMs,
          endMs: raster.endMs,
        };
      }
    }
  }

  brainClient
    .init()
    .then((info) => {
      brainReady = true;
      brainSnapshot = info.snapshot;
      if (debugShuffledCb) debugShuffledCb.disabled = !info.hasShuffled;
      updateBrainHud(brainSnapshot);
      const srcLabel = brainSnapshot.source === 'banc-reduced' ? 'BANC v888 reduced' : 'SYNTHETIC BRAIN';
      thoughtLog.addEntry({
        badge: 'NEURAL',
        text: `Connected ${srcLabel} worker (${brainSnapshot.neuronCount.toLocaleString()} neurons, ${brainSnapshot.edgeCount.toLocaleString()} edges)`,
      });
    })
    .catch((err) => {
      brainReady = false;
      updateBrainHud(null);
      thoughtLog.addEntry({
        badge: 'RULE',
        text: `Neural worker fallback to rule-based: ${err?.message || err}`,
      });
      if (roamingMode === 'neural') setRoamingMode('rule-based');
    });

  const debugOverlay = createDebugOverlay({
    scene,
    renderer,
    camera: camRig.camera,
    domElement: renderer.domElement,
    terrainMesh,
    water,
    getContextData: () => ({
      terrain,
      placement,
      goalPlanner,
      getCreatureTelemetry: () => controller.getTelemetry(),
      getPhysicsSnapshot: () => latestPhysicsSnapshot,
    }),
    hudElements: {
      panelEl: debugPanelEl,
      perfEl: debugPerfEl,
      navEl: debugNavEl,
      goalEl: debugGoalEl,
      clickEl: debugClickEl,
      physicsPerfEl: debugPhysicsPerfEl,
    },
  });
  debugOverlayRef = debugOverlay;

  camRig.setFollowTarget(() => controller.getTelemetry());

  function updateCameraModeButton() {
    if (!cameraModeBtn) return;
    const mode = camRig.getMode();
    const label = mode === 'follow' ? 'Follow' : mode === 'overview' ? 'Overview' : 'Free';
    cameraModeBtn.textContent = `Camera: ${label}`;
    cameraModeBtn.setAttribute('aria-pressed', String(mode === 'follow'));
  }

  async function rebuildCreatureForTerrain() {
    creatureSpawn = findGentlestSpawn(terrain, placement);
    objectSpawner?.reset();
    clearAllDynamicVisuals();
    await physicsWorld.init({
      seed: currentSeed,
      terrain,
      heightAccess: terrain.heightAccess,
      objects: placement.objects,
      creatureSpawn,
    });
    terrainEdits.setWorldRefs({
      heightAccess: terrain.heightAccess,
      navigation: placement.navigation,
      physicsWorld,
    });
    objectEffects?.clearSoilMounds?.();
    placement.navigation.clearDynamicObstacles();
    latestPhysicsSnapshot = physicsWorld.debugSnapshot(creatureSpawn);

    goalPlanner = createCuriosityGoalPlanner({
      seed: currentSeed,
      terrain,
      navigation: placement.navigation,
      spawn: creatureSpawn,
      exploreBias,
    });
    goalPlanner.pickNextGoal(creatureSpawn);

    const p0 = goalPlanner.getActivePath();
    const t0 = p0[1] ?? p0[0] ?? creatureSpawn;
    initialHeading = Math.hypot(t0.x - creatureSpawn.x, t0.z - creatureSpawn.z) > 1e-4
      ? Math.atan2(-(t0.z - creatureSpawn.z), t0.x - creatureSpawn.x)
      : 0;

    scene.remove(creatureView.group);
    creatureView.dispose();

    controller = createCreatureController(skeletonData, buildWorldAdapter(terrain, placement), {
      seed: currentSeed,
      x: creatureSpawn.x,
      z: creatureSpawn.z,
      heading: initialHeading,
      allowScramble: true,
      physicsResolver: (req) => physicsWorld.resolveCreatureMovement(req),
    });
    creatureView = createCreatureView(skeletonData, controller, () => terrain);
    creatureView.setVisible(creatureVisible);
    scene.add(creatureView.group);

    neuralWalker = createNeuralWalker({
      terrain,
      placement,
      goalPlanner,
      controller,
      physics: physicsWorld,
      onReflex: handleReflexLog,
    });
    if (brainReady) {
      brainClient.reset(currentSeed).then((snap) => {
        brainSnapshot = snap;
        updateBrainHud(snap);
      }).catch(() => {});
    }

    const prevMode = cortex ? cortex.getProviderMode() : 'mock';
    skillExecutor = buildSkillExecutorForWorld();
    reactionsController = buildReactionsForWorld();
    cortex = createCortex({
      seed: currentSeed,
      controller,
      executor: skillExecutor,
      terrain,
      placement,
      physics: physicsWorld,
      summits: goalPlanner.summits,
      providerMode: prevMode,
      getHandPerception: () => (handsController ? handsController.getPerceptionSummary() : null),
      onLog: (entry) => {
        thoughtLog.addEntry(entry);
        thoughtLog.updateInspector();
      },
    });
    if (roamingMode === 'cortex') {
      void cortex.requestTrigger('startup', getOverseerPos());
    }
    syncPersonalitySliders();

    debugOverlay.rebuildData();
    if (camRig.getMode() === 'follow') {
      camRig.reframeFollow();
    }
    syncExposedCreatures();
  }

  function resetCreaturePose(custom) {
    commandOverride = null;
    const x = custom?.x ?? creatureSpawn.x;
    const z = custom?.z ?? creatureSpawn.z;
    skillExecutor.reset();
    reactionsController?.reset();
    terrainEdits.clearAll();
    objectSpawner?.reset();
    clearAllDynamicVisuals();
    physicsWorld.reset({ x, z });
    placement.navigation.clearDynamicObstacles();
    goalPlanner.reset();
    goalPlanner.pickNextGoal({ x, z });
    const p0 = goalPlanner.getActivePath();
    const t0 = p0[1] ?? p0[0] ?? { x, z };
    const defaultH = Math.hypot(t0.x - x, t0.z - z) > 1e-4
      ? Math.atan2(-(t0.z - z), t0.x - x)
      : initialHeading;
    const heading = custom?.heading ?? defaultH;
    cortex.reset();
    controller.reset({ x, z, heading, speed: custom?.speed ?? 0 });
    physicsWorld.syncCreatureTransform(x, controller.getTelemetry().groundY, z);
    latestPhysicsSnapshot = physicsWorld.debugSnapshot({ x, z });
    neuralWalker.reset();
    if (brainReady) {
      brainClient.reset(currentSeed).then((snap) => {
        brainSnapshot = snap;
        updateBrainHud(snap);
      }).catch(() => {});
    }
    creatureView.sync();
    debugOverlay.updateHeatmapTexture(goalPlanner.visitTracker);
    if (camRig.getMode() === 'follow') {
      camRig.reframeFollow();
    }
    syncExposedCreatures();
  }

  function stepPhysicsAndSync(dt) {
    const ct = controller.getTelemetry();
    if ((ct.speed ?? 0) < 1e-4 && !reactionsController?.isLocked?.()) {
      physicsWorld.syncCreatureTransform(ct.position.x, ct.groundY, ct.position.z);
    }
    const pRes = physicsWorld.step(dt);
    terrainEdits.flushPendingPhysicsRebuild();
    const impacts = physicsWorld.consumeImpactEvents();
    for (const imp of impacts) {
      if (imp.energyJ > 20000) {
        terrainEdits.addImpactCrater({
          x: imp.x,
          z: imp.z,
          energyKJ: imp.energyJ / 1000,
          forceRebuild: true,
        });
        objectEffects.triggerDustBurst({ x: imp.x, y: imp.y, z: imp.z }, imp.energyJ);
      } else if (imp.energyJ >= 450) {
        objectEffects.triggerDustBurst({ x: imp.x, y: imp.y, z: imp.z }, imp.energyJ);
      }
    }
    objectSpawner.step(dt);
    objectEffects.update(dt);
    if (pRes.sleepingObstaclesChanged) {
      placement.navigation.setDynamicObstacles(pRes.sleepingObstacles);
      if (
        placement.navigation.doesPathIntersectDynamicObstacles(
          goalPlanner.getActivePath(),
          goalPlanner.getActiveWaypointIndex()
        )
      ) {
        goalPlanner.replanActivePath(ct.position);
      }
    }
    syncDynamicVisuals();
    latestPhysicsSnapshot = physicsWorld.debugSnapshot(controller.getTelemetry().position);
    return pRes;
  }

  function setRoamingMode(nextMode) {
    const valid = ['neural', 'rule-based', 'cortex', 'off'].includes(nextMode) ? nextMode : 'neural';
    roamingMode = valid;
    if (roamingModeSelect) roamingModeSelect.value = valid;
    if (valid !== 'cortex') {
      skillExecutor.interruptActive('mode_change');
    }
    updateBrainHud(brainSnapshot);
    thoughtLog.addEntry({
      badge: valid === 'neural' ? 'NEURAL' : 'RULE',
      text: `Roaming mode switched to ${valid}`,
    });
    return roamingMode;
  }

  if (!isSoftwareGl) {
    renderer.compile(scene, camRig.camera);
  }

  const exposedCreatures = [controller.getTelemetry()];
  function syncExposedCreatures() {
    exposedCreatures[0] = controller.getTelemetry();
  }

  // Expose read-only debug/verification handle on window for automated checks
  window.__ISLAND_STATE__ = {
    getSeed: () => currentSeed,
    getTerrainStats: () => ({
      seed: terrain.seed,
      gridSize: terrain.gridSize,
      segments: terrain.segments,
      worldSize: terrain.worldSize,
      minHeight: Number(terrain.minHeight.toFixed(2)),
      maxHeight: Number(terrain.maxHeight.toFixed(2)),
      sampleCenter: Number(terrain.sampleHeight(0, 0).toFixed(2)),
      sampleCorner: Number(terrain.sampleHeight(-128, -128).toFixed(2)),
      slopeCenter: Number(terrain.slopeAt(0, 0).toFixed(3)),
      slopeCenterDeg: Number(terrain.slopeDegreesAt(0, 0).toFixed(2)),
    }),
    isWireframe: () => terrainMesh.mesh.material.wireframe,
    isDebug: () => debugOverlay.isEnabled(),
    getObjects: () => placement.objects.map((o) => ({ ...o })),
    getPath: () => placement.path.map((p) => ({ ...p })),
    getNavStats: () => placement.navigation.getStats(),
    isWalkable: (x, z) => placement.navigation.isWalkable(x, z),
    findPath: (start, goal) => placement.navigation.findPath(start, goal),
    getDebugTestState: () => debugOverlay.getTestState(),
    getFrameCount: () => frameCount,
    creatures: exposedCreatures,
    getCameraMode: () => camRig.getMode(),
    getCameraState: () => ({
      mode: camRig.getMode(),
      position: camRig.camera.position.toArray(),
      target: camRig.controls.target.toArray(),
      minDistance: camRig.controls.minDistance,
    }),
    setCameraMode: (m) => {
      const res = camRig.setMode(m);
      updateCameraModeButton();
      return res;
    },
    setCameraPose: (pos, target) => {
      camRig.setMode('free');
      updateCameraModeButton();
      if (target) camRig.controls.target.set(target[0], target[1], target[2]);
      if (pos) camRig.camera.position.set(pos[0], pos[1], pos[2]);
      const dist = camRig.camera.position.distanceTo(camRig.controls.target);
      if (dist < camRig.controls.minDistance) {
        camRig.controls.minDistance = Math.max(1.5, dist * 0.8);
      }
      camRig.update();
    },
    getWaypoints: () => goalPlanner.getActivePath().map((p) => ({ ...p })),
    getSummits: () => goalPlanner.summits.map((s) => ({ ...s })),
    getExploreStats: () => ({
      ...goalPlanner.getStats(),
      summitPauseRemaining: neuralWalker.getStats().summitPauseRemaining,
    }),
    setExploreBias: (v) => {
      exploreBias = clamp(Number(v) || 0, 0, 1);
      goalPlanner.setExploreBias(exploreBias);
      if (exploreBiasSlider) exploreBiasSlider.value = String(exploreBias);
      if (exploreBiasValEl) exploreBiasValEl.textContent = exploreBias.toFixed(2);
    },
    setHeatmapVisible: (vis) => {
      debugOverlay.setHeatmapEnabled(vis);
      if (heatmapToggleBtn) heatmapToggleBtn.setAttribute('aria-pressed', String(Boolean(vis)));
    },
    getSpawn: () => ({ ...creatureSpawn }),
    resetCreature: (opts) => resetCreaturePose(opts),
    setCreatureCommand: (cmd) => {
      commandOverride = cmd ? { ...cmd } : null;
      if (commandOverride) controller.setCommand(commandOverride);
    },
    stepCreature: (dt = 1 / 60) => {
      reactionsController?.step(dt);
      const reactionLocked = reactionsController?.isLocked?.() || false;
      if (!reactionLocked) {
        if (commandOverride) {
          controller.setCommand(commandOverride);
        } else if (roamingMode === 'cortex' || !skillExecutor.isIdle() || cortex.isAttentionCueVisible()) {
          cortex.step(dt, getOverseerPos(), { allowHeartbeat: roamingMode === 'cortex' });
          skillExecutor.step(dt);
        } else {
          neuralWalker.applyStep(dt, {
            mode: roamingMode === 'off' ? 'off' : roamingMode,
            neuralOutput: brainLatestOutput,
            lesionedForward: Boolean(brainSnapshot?.lesionedGroups?.includes('forward')),
          });
        }
      }
      controller.step(dt);
      skillExecutor.syncCarriedBody(dt);
      stepPhysicsAndSync(dt);
      creatureView.sync();
      syncExposedCreatures();
      return exposedCreatures[0];
    },
    getCreaturePose: () => controller.getPose(),
    isBonesLoaded: () => creatureView.rig.isBonesLoaded(),
    physics: {
      isReady: () => Boolean(latestPhysicsSnapshot?.ready),
      getStats: () => ({
        bodyCount: latestPhysicsSnapshot.bodyCount,
        awakeCount: latestPhysicsSnapshot.awakeCount,
        sleepCount: latestPhysicsSnapshot.sleepCount,
        staticCount: latestPhysicsSnapshot.staticCount,
        maxDynamicBodies: latestPhysicsSnapshot.maxDynamicBodies,
        lastStepMs: latestPhysicsSnapshot.lastStepMs,
        contactsPerStep: latestPhysicsSnapshot.contactsPerStep,
        nearestThreat: latestPhysicsSnapshot.nearestThreat,
      }),
      getSnapshot: () => physicsWorld.debugSnapshot(controller.getTelemetry().position),
      addDynamic: (spec) => {
        const id = physicsWorld.addDynamic(spec);
        ensureDynamicVisual(id, spec);
        latestPhysicsSnapshot = physicsWorld.debugSnapshot(controller.getTelemetry().position);
        return id;
      },
      remove: (id) => {
        removeDynamicVisual(id);
        const ok = physicsWorld.remove(id);
        placement.navigation.setDynamicObstacles(physicsWorld.getSleepingObstacles());
        latestPhysicsSnapshot = physicsWorld.debugSnapshot(controller.getTelemetry().position);
        return ok;
      },
      applyImpulse: (id, imp) => physicsWorld.applyImpulse(id, imp),
      setVelocity: (id, lv, av) => physicsWorld.setVelocity(id, lv, av),
      raycast: (o, d, maxD, opts) => physicsWorld.raycast(o, d, maxD, opts),
      overlapSphere: (c, r, opts) => physicsWorld.overlapSphere(c, r, opts),
      getTransform: (id) => physicsWorld.getTransform(id),
      getNearestThreat: () => latestPhysicsSnapshot?.nearestThreat || null,
      getColliderMismatchReport: () => physicsWorld.getColliderMismatchReport(),
      reset: () => {
        objectSpawner.reset();
        clearAllDynamicVisuals();
        const ct = controller.getTelemetry();
        physicsWorld.reset({ x: ct.position.x, z: ct.position.z });
        placement.navigation.clearDynamicObstacles();
        latestPhysicsSnapshot = physicsWorld.debugSnapshot(ct.position);
      },
      getDebugFlags: () => debugOverlay.getPhysicsDebugFlags(),
      setDebugFlags: (f) => debugOverlay.setPhysicsDebugFlags(f),
    },
    objects: {
      spawnFromSpec: (spec, opts = {}) => {
        const res = objectSpawner.spawnFromSpec(spec, opts);
        updateLastSpecDebugPanel();
        return res;
      },
      spawnFromText: async (text, opts = {}) => {
        const useGemini = opts.useGemini !== undefined
          ? opts.useGemini
          : (cortex?.getProviderMode?.() === 'gemini');
        const res = await objectSpawner.spawnFromText(text, { ...opts, useGemini });
        updateLastSpecDebugPanel();
        return res;
      },
      despawn: (id) => objectSpawner.despawn(id),
      getActiveIds: () => objectSpawner.getActiveIds(),
      getPendingIds: () => objectSpawner.getPendingIds(),
      getRecord: (id) => objectSpawner.getRecord(id),
      getLastSpec: () => objectSpawner.getLastSpecRecord(),
      getActiveLightCount: () => objectMeshFactory.getActiveLightCount(),
      getArchetypes: () => objectSpawner.getArchetypes(),
      clear: () => window.__ISLAND_STATE__.physics.reset(),
    },
    brain: {
      getMode: () => roamingMode,
      setMode: (m) => setRoamingMode(m),
      isReady: () => brainReady,
      getSnapshot: () => brainSnapshot,
      getLastSensors: () => neuralWalker.getLastSensors(),
      getLastCommand: () => ({ ...brainLatestOutput }),
      getStats: () => neuralWalker.getStats(),
      getRasterMeta: () => ({ ...brainLatestRasterMeta }),
      lesion: async (groupName, enabled) => {
        if (!brainReady) return null;
        const res = await brainClient.lesion(groupName, enabled);
        brainSnapshot = res.snapshot;
        const cb = debugLesionCbs.find((el) => el.value === groupName);
        if (cb) cb.checked = Boolean(enabled);
        updateBrainHud(brainSnapshot);
        return res;
      },
      clearLesions: async () => {
        if (!brainReady) return null;
        brainSnapshot = await brainClient.clearLesions();
        debugLesionCbs.forEach((cb) => { cb.checked = false; });
        updateBrainHud(brainSnapshot);
        return brainSnapshot;
      },
      useShuffled: async (enabled) => {
        if (!brainReady) return null;
        brainSnapshot = await brainClient.useShuffled(enabled);
        if (debugShuffledCb) debugShuffledCb.checked = Boolean(enabled);
        updateBrainHud(brainSnapshot);
        return brainSnapshot;
      },
      setNoise: async (scale) => {
        if (!brainReady) return null;
        brainSnapshot = await brainClient.setNoise(scale);
        if (debugNoiseCb) debugNoiseCb.checked = scale > 0;
        updateBrainHud(brainSnapshot);
        return brainSnapshot;
      },
    },
    cortex: {
      submitUtterance: (text) => cortex.submitUtterance(text, getOverseerPos()),
      requestTrigger: (t = 'heartbeat') => cortex.requestTrigger(t, getOverseerPos()),
      setProviderMode: (m) => {
        providerManuallySelected = true;
        cortex.setProviderMode(m);
        thoughtLog.setProviderMode(m);
      },
      getProviderMode: () => cortex.getProviderMode(),
      getInspectorState: () => cortex.getInspectorState(),
      getDiversityReport: () => cortex.getDiversityReport(),
      getDrives: () => cortex.getDrives(),
      getPersonality: () => cortex.getPersonality(),
      getActiveSkill: () => skillExecutor.getActiveSkill(),
      getLastOutcomes: () => skillExecutor.getLastOutcomes(),
      startSkill: (name, args) => skillExecutor.startSkill(name, args, { overseerPos: getOverseerPos() }),
      getLogEntries: () => thoughtLog.getEntries(),
    },
    director: {
      processUtterance: (text, opts = {}) => director.processUtterance(text, { overseerPos: getOverseerPos(), ...opts }),
      injectTranscript: (text, opts = {}) =>
        director.processUtterance(text, { overseerPos: getOverseerPos(), source: 'injected', ...opts }),
      isEnabled: () => director.isEnabled(),
      setEnabled: (flag) => {
        const res = director.setEnabled(flag);
        thoughtLog.setDirectorEnabled(res);
        return res;
      },
      getCounters: () => director.getCounters(),
      getLastUtterances: () => director.getLastUtterances(),
      getLastRecord: () => director.getLastRecord(),
      getSpeechStatus: () => ({
        state: speechController.getState(),
        path: speechController.getPathKind(),
        language: speechController.getLanguage(),
        continuous: speechController.isContinuous(),
        lastError: speechController.getLastError(),
      }),
      setPersonality: (partial) => {
        const res = cortex.setPersonality(partial);
        syncPersonalitySliders();
        return res;
      },
      resetPersonality: () => {
        const res = cortex.resetPersonality();
        syncPersonalitySliders();
        return res;
      },
    },
    hands: {
      setSource: (m) => setHandSourceMode(m),
      getSource: () => handSourceMode,
      setDepthMode: (m) => {
        const res = handsController.setDepthMode(m);
        updateHandUiSync();
        return res;
      },
      getDepthMode: () => handsController.getDepthMode(),
      setHandScale: (s) => {
        const res = handsController.setHandScale(s);
        updateHandUiSync();
        return res;
      },
      getHandScale: () => handsController.getHandScale(),
      setSnapAssist: (flag) => {
        const res = handsController.setSnapAssist(flag);
        updateHandUiSync();
        return res;
      },
      setSelfieMirror: (flag) => {
        const res = handsController.setSelfieMirror(flag);
        webcamHandSource.setSelfieMirror(res);
        updateHandUiSync();
        return res;
      },
      startCalibration: () => {
        handsController.startCalibration(Date.now());
        return handsController.getCalibrationState();
      },
      setMousePointer: (opts) => mouseHandSource.setPointer(opts, Date.now()),
      setReplayFrame: (idx) => {
        const f = replayHandSource.setFrameIndex(idx);
        if (f) {
          latestRawHandFrame = f;
          lastHandStepResult = handsController.stepFrame(f, getHandCameraDescriptor(), 1 / 30);
          handView.update(lastHandStepResult.hands, handsController.getHandScale());
        }
        return lastHandStepResult;
      },
      getTelemetry: () => ({
        source: handSourceMode,
        depthMode: handsController.getDepthMode(),
        handScale: handsController.getHandScale(),
        snapAssist: handsController.getSnapAssist(),
        selfieMirror: handsController.getSelfieMirror(),
        webcamStats: webcamHandStats,
        calibration: handsController.getCalibrationState(),
        hands: lastHandStepResult.hands.map((h) => ({
          handedness: h.handedness,
          gesture: h.gesture,
          heldBodyId: h.heldBodyId,
          palmWorld: h.palmWorld,
          pinchWorld: h.pinchWorld,
          shadowRing: h.shadowRing,
          snappedTargetId: h.snappedTargetId,
        })),
        speedCapMps: handsController.getSpeedCapMps(),
        throwCapMps: handsController.getThrowCapMps(),
      }),
    },
    terrainEdits: {
      addDig: (opts) => terrainEdits.addDig(opts),
      addImpactCrater: (opts) => terrainEdits.addImpactCrater(opts),
      addHandPoke: (opts) => terrainEdits.addHandPoke(opts),
      clearAll: () => terrainEdits.clearAll(),
      getEdits: () => terrainEdits.getEdits(),
      getStats: () => terrainEdits.getStats(),
      sampleRawHeight: (x, z) => terrain.heightAccess.sampleRawHeight(x, z),
      sampleEffectiveHeight: (x, z) => terrain.heightAccess.getHeight(x, z),
    },
    interactions: {
      getCarriedObject: () => skillExecutor.getCarriedObject(),
      getPostureState: () => skillExecutor.getPostureState(),
      getActiveSkill: () => skillExecutor.getActiveSkill(),
      getLastOutcomes: () => skillExecutor.getLastOutcomes(),
      getActiveReaction: () => reactionsController?.getActiveReaction?.() || null,
      getReactionStats: () => reactionsController?.getStats?.() || null,
      listDynamicObjects: () => skillExecutor.listDynamicObjects(),
    },
  };

  if (handsModeSelect) {
    handsModeSelect.addEventListener('change', () => void setHandSourceMode(handsModeSelect.value));
  }
  if (handsSourceSelect) {
    handsSourceSelect.addEventListener('change', () => void setHandSourceMode(handsSourceSelect.value));
  }
  if (handsDepthSelect) {
    handsDepthSelect.addEventListener('change', () => {
      handsController.setDepthMode(handsDepthSelect.value);
      updateHandUiSync();
    });
  }
  if (handsCalibBtn) {
    handsCalibBtn.addEventListener('click', () => {
      handsController.startCalibration(Date.now());
      thoughtLog.addEntry({ badge: 'RULE', text: 'Hand size calibration started (hold hand steady for 3s).' });
    });
  }
  if (handsScaleSlider) {
    handsScaleSlider.addEventListener('input', () => {
      handsController.setHandScale(Number(handsScaleSlider.value));
      updateHandUiSync();
    });
  }
  if (handsSnapCb) {
    handsSnapCb.addEventListener('change', () => {
      handsController.setSnapAssist(handsSnapCb.checked);
    });
  }
  if (handsMirrorCb) {
    handsMirrorCb.addEventListener('change', () => {
      handsController.setSelfieMirror(handsMirrorCb.checked);
      webcamHandSource.setSelfieMirror(handsMirrorCb.checked);
    });
  }
  if (handsPreviewCb) {
    handsPreviewCb.addEventListener('change', () => {
      showCameraPreview = handsPreviewCb.checked;
      webcamHandSource.setShowPreview(showCameraPreview);
      updateHandUiSync();
    });
  }
  if (handCamHideBtn) {
    handCamHideBtn.addEventListener('click', () => {
      showCameraPreview = false;
      webcamHandSource.setShowPreview(false);
      updateHandUiSync();
    });
  }
  if (handCamOffBtn) {
    handCamOffBtn.addEventListener('click', () => {
      void setHandSourceMode('off');
    });
  }
  updateHandUiSync();

  if (persObedSlider) {
    persObedSlider.addEventListener('input', () => {
      cortex.setPersonality({ obedience: Number(persObedSlider.value) });
      syncPersonalitySliders();
    });
  }
  if (persCurSlider) {
    persCurSlider.addEventListener('input', () => {
      cortex.setPersonality({ curiosity: Number(persCurSlider.value) });
      syncPersonalitySliders();
    });
  }
  if (persFearSlider) {
    persFearSlider.addEventListener('input', () => {
      cortex.setPersonality({ fearfulness: Number(persFearSlider.value) });
      syncPersonalitySliders();
    });
  }
  if (persResetBtn) {
    persResetBtn.addEventListener('click', () => {
      cortex.resetPersonality();
      syncPersonalitySliders();
    });
  }

  if (cameraModeBtn) {
    cameraModeBtn.addEventListener('click', () => {
      camRig.cycleMode();
      updateCameraModeButton();
    });
  }

  function onKeyDown(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) return;
    if (e.key === 'f' || e.key === 'F') {
      camRig.cycleMode();
      updateCameraModeButton();
    } else if ((e.key === 'v' || e.key === 'V') && !e.repeat) {
      if (speechController.isContinuous()) {
        speechController.toggleContinuousListening();
      } else {
        speechController.startPushToTalk();
      }
    }
  }
  function onKeyUp(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA' || e.target.tagName === 'SELECT')) return;
    if ((e.key === 'v' || e.key === 'V') && !speechController.isContinuous()) {
      speechController.stopPushToTalk();
    }
  }
  window.addEventListener('keydown', onKeyDown);
  window.addEventListener('keyup', onKeyUp);

  if (creatureToggleBtn) {
    creatureToggleBtn.addEventListener('click', () => {
      creatureVisible = !creatureVisible;
      creatureToggleBtn.setAttribute('aria-pressed', String(creatureVisible));
      creatureView.setVisible(creatureVisible);
    });
  }

  if (creaturePauseBtn) {
    creaturePauseBtn.addEventListener('click', () => {
      creaturePaused = !creaturePaused;
      creaturePauseBtn.setAttribute('aria-pressed', String(creaturePaused));
      creaturePauseBtn.textContent = creaturePaused ? 'Resume' : 'Pause';
    });
  }

  if (creatureResetBtn) {
    creatureResetBtn.addEventListener('click', () => {
      resetCreaturePose();
    });
  }

  if (heatmapToggleBtn) {
    heatmapToggleBtn.addEventListener('click', () => {
      const next = !debugOverlay.isHeatmapEnabled();
      debugOverlay.setHeatmapEnabled(next);
      heatmapToggleBtn.setAttribute('aria-pressed', String(next));
    });
  }

  if (exploreBiasSlider) {
    exploreBiasSlider.addEventListener('input', () => {
      exploreBias = clamp(Number(exploreBiasSlider.value) || 0, 0, 1);
      goalPlanner.setExploreBias(exploreBias);
      if (exploreBiasValEl) exploreBiasValEl.textContent = exploreBias.toFixed(2);
    });
  }

  let wireframeEnabled = false;
  wireframeBtn.addEventListener('click', () => {
    wireframeEnabled = !wireframeEnabled;
    wireframeBtn.setAttribute('aria-pressed', String(wireframeEnabled));
    terrainMesh.setWireframe(wireframeEnabled);
  });

  if (roamingModeSelect) {
    roamingModeSelect.value = roamingMode;
    roamingModeSelect.addEventListener('change', () => {
      setRoamingMode(roamingModeSelect.value);
    });
  }

  debugLesionCbs.forEach((cb) => {
    cb.addEventListener('change', async () => {
      if (!brainReady) return;
      const res = await brainClient.lesion(cb.value, cb.checked);
      brainSnapshot = res.snapshot;
      updateBrainHud(brainSnapshot);
      thoughtLog.addEntry({
        badge: 'NEURAL',
        text: `${cb.checked ? 'Lesioned' : 'Restored'} neural group "${cb.value}"`,
      });
    });
  });

  if (debugShuffledCb) {
    debugShuffledCb.addEventListener('change', async () => {
      if (!brainReady) return;
      brainSnapshot = await brainClient.useShuffled(debugShuffledCb.checked);
      updateBrainHud(brainSnapshot);
      thoughtLog.addEntry({
        badge: 'NEURAL',
        text: debugShuffledCb.checked ? 'Switched to SHUFFLED control connectome' : 'Restored INTACT connectome',
      });
    });
  }

  if (debugNoiseCb) {
    debugNoiseCb.addEventListener('change', async () => {
      if (!brainReady) return;
      brainSnapshot = await brainClient.setNoise(debugNoiseCb.checked ? 1.0 : 0.0);
      updateBrainHud(brainSnapshot);
    });
  }

  debugPhysCbs.forEach((cb) => {
    cb.addEventListener('change', () => {
      debugOverlay.setPhysicsDebugFlags({ [cb.value]: cb.checked });
    });
  });

  function dropTestBodyNearCreature(kind) {
    const ct = controller.getTelemetry();
    const fwdX = Math.cos(ct.heading);
    const fwdZ = -Math.sin(ct.heading);
    const jx = (physicsWorld.getRngNext() - 0.5) * 0.8;
    const jz = (physicsWorld.getRngNext() - 0.5) * 0.8;
    const x = ct.position.x + fwdX * 2.2 + jx;
    const z = ct.position.z + fwdZ * 2.2 + jz;
    const y = terrain.heightAccess.getHeight(x, z) + 3.5;
    if (kind === 'sphere') {
      const id = physicsWorld.addDynamic({ shape: 'sphere', radius: 0.36, density: 2200, x, y, z, color: 0x5c636d });
      ensureDynamicVisual(id, { density: 2200, color: 0x5c636d });
    } else if (kind === 'cylinder') {
      const id = physicsWorld.addDynamic({ shape: 'cylinder', radius: 0.28, height: 0.85, density: 750, x, y, z, color: 0x8f663c });
      ensureDynamicVisual(id, { density: 750, color: 0x8f663c });
    } else {
      const id = physicsWorld.addDynamic({ shape: 'box', size: [0.68, 0.68, 0.68], density: 620, x, y, z, color: 0x9b7b52 });
      ensureDynamicVisual(id, { density: 620, color: 0x9b7b52 });
    }
    latestPhysicsSnapshot = physicsWorld.debugSnapshot(ct.position);
  }

  if (physDropBoxBtn) physDropBoxBtn.addEventListener('click', () => dropTestBodyNearCreature('box'));
  if (physDropSphereBtn) physDropSphereBtn.addEventListener('click', () => dropTestBodyNearCreature('sphere'));
  if (physDropCylBtn) physDropCylBtn.addEventListener('click', () => dropTestBodyNearCreature('cylinder'));
  if (physClearBtn) {
    physClearBtn.addEventListener('click', () => {
      window.__ISLAND_STATE__.physics.reset();
    });
  }

  if (objShakeCb) {
    objShakeCb.addEventListener('change', () => {
      objectEffects.setCameraShakeEnabled(objShakeCb.checked);
    });
  }
  if (objAudioCb) {
    objAudioCb.addEventListener('change', () => {
      objectEffects.setAudioEnabled(objAudioCb.checked);
    });
  }
  if (objSpawnForm && objSpawnInput) {
    objSpawnForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const text = objSpawnInput.value.trim();
      if (!text) return;
      objSpawnInput.value = '';
      await window.__ISLAND_STATE__.objects.spawnFromText(text);
    });
  }

  let debugEnabled = false;
  debugBtn.addEventListener('click', () => {
    debugEnabled = !debugEnabled;
    debugBtn.setAttribute('aria-pressed', String(debugEnabled));
    debugOverlay.setEnabled(debugEnabled);
    if (debugEnabled && brainSnapshot) {
      updateBrainHud(brainSnapshot);
    }
  });

  regenerateBtn.addEventListener('click', async () => {
    currentSeed = createRandomSeed();
    writeSeedToUrl(currentSeed);
    terrain = generateTerrain({
      seed: currentSeed,
      segments: 288,
      worldSize: 260,
    });
    placement = generatePlacement(terrain);
    terrainMesh.update(terrain);
    islandObjects.update(terrain, placement);
    await rebuildCreatureForTerrain();
    camRig.update();
  });

  function onResize() {
    const w = container.clientWidth || window.innerWidth;
    const h = container.clientHeight || window.innerHeight;
    camRig.resize(w, h);
    renderer.setSize(w, h);
    renderer.setPixelRatio(isSoftwareGl ? 0.5 : Math.min(window.devicePixelRatio || 1, 2));
  }
  window.addEventListener('resize', onResize);

  const clock = new THREE.Clock();
  let frameId = 0;
  let pollTimerId = 0;
  let frameCount = 0;
  let paused = false;

  function afterDraw(cb) {
    const gl = renderer.getContext();
    if (!gl || typeof gl.fenceSync !== 'function') {
      frameId = window.requestAnimationFrame(cb);
      return;
    }
    const sync = gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    gl.flush();
    const startMs = performance.now();
    const poll = () => {
      if (paused) {
        if (sync) gl.deleteSync(sync);
        return;
      }
      const state = sync ? gl.getSyncParameter(sync, gl.SYNC_STATUS) : gl.SIGNALED;
      if (state === gl.UNSIGNALED && performance.now() - startMs < 60) {
        pollTimerId = window.setTimeout(poll, 4);
      } else {
        if (sync) gl.deleteSync(sync);
        frameId = window.requestAnimationFrame(cb);
      }
    };
    pollTimerId = window.setTimeout(poll, 4);
  }

  function tick() {
    if (paused) return;
    const dt = Math.min(clock.getDelta(), 0.05);
    const elapsed = clock.elapsedTime;

    if (!creaturePaused) {
      reactionsController?.step(dt);
      const reactionLocked = reactionsController?.isLocked?.() || false;
      if (!reactionLocked) {
        if (commandOverride) {
          controller.setCommand(commandOverride);
        } else if (roamingMode === 'cortex' || !skillExecutor.isIdle() || cortex.isAttentionCueVisible()) {
          cortex.step(dt, getOverseerPos(), { allowHeartbeat: roamingMode === 'cortex' });
          skillExecutor.step(dt);
        } else {
          const walkerOut = neuralWalker.applyStep(dt, {
            mode: roamingMode === 'off' ? 'off' : roamingMode,
            neuralOutput: brainLatestOutput,
            lesionedForward: Boolean(brainSnapshot?.lesionedGroups?.includes('forward')),
          });
          if (brainReady && !brainStepping && (roamingMode === 'neural' || debugEnabled)) {
            brainStepping = true;
            const stepSensors = walkerOut.sensors;
            const wantRaster = debugEnabled ? 0 : null;
            brainClient
              .stepFrame(dt * 1000, [stepSensors], wantRaster, 5000)
              .then(({ snapshot, raster }) => {
                brainSnapshot = snapshot;
                const c0 = snapshot.creatures?.[0];
                if (c0) {
                  brainLatestOutput = {
                    speed: c0.speed,
                    turnRate: c0.turnRate,
                    stop: c0.stop,
                    rates: { ...c0.rates },
                  };
                }
                if (debugEnabled || raster) {
                  updateBrainHud(snapshot, raster);
                }
              })
              .catch(() => {})
              .finally(() => {
                brainStepping = false;
              });
          }
          if (roamingMode === 'neural' && brainReady) {
            neuralLogTimer += dt;
            if (neuralLogTimer >= 8.0) {
              neuralLogTimer = 0;
              const r = brainLatestOutput.rates;
              thoughtLog.addEntry({
                badge: 'NEURAL',
                text: `${brainSnapshot?.source === 'banc-reduced' ? 'BANC' : 'SYNTHETIC'} fwd=${r.forward.toFixed(0)}Hz L=${r.turnL.toFixed(0)}Hz R=${r.turnR.toFixed(0)}Hz stop=${r.stop.toFixed(0)}Hz -> v=${brainLatestOutput.speed.toFixed(2)}m/s w=${brainLatestOutput.turnRate >= 0 ? '+' : ''}${brainLatestOutput.turnRate.toFixed(2)}`,
              });
            }
          }
        }
      }
      controller.step(dt);
      skillExecutor.syncCarriedBody(dt);
      stepHands(dt);
      stepPhysicsAndSync(dt);
      creatureView.sync();
      syncExposedCreatures();
    } else {
      stepHands(dt);
    }

    camRig.update();
    water.update(elapsed);
    lighting.update(elapsed);
    objectMeshFactory.updateLights(elapsed);
    debugOverlay.refreshVisuals();
    renderer.render(scene, camRig.camera);

    const activeSk = skillExecutor.getActiveSkill();
    const curState = exposedCreatures[0];
    creatureLabel.update({
      visible: creatureVisible,
      position: curState.position,
      mood: curState.mood,
      activeSkill: activeSk ? activeSk.name : curState.state,
      sayText: cortex.getSayText(),
      attentionCue: cortex.isAttentionCueVisible(),
      camera: camRig.camera,
      width: container.clientWidth || window.innerWidth,
      height: container.clientHeight || window.innerHeight,
    });

    frameCount++;
    debugOverlay.tickPerf();

    if (isSoftwareGl) {
      afterDraw(tick);
    } else {
      frameId = window.requestAnimationFrame(tick);
    }
  }

  renderer.domElement.addEventListener('webglcontextlost', (event) => {
    event.preventDefault();
    paused = true;
    window.cancelAnimationFrame(frameId);
    window.clearTimeout(pollTimerId);
  });

  renderer.domElement.addEventListener('webglcontextrestored', () => {
    paused = false;
    tick();
  });

  updateCameraModeButton();
  tick();

  // Probe server for live Gemini API key cleanly; stay in mock offline mode if not configured
  fetch('/api/cortex/status')
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      const configured = Boolean(info?.geminiConfigured);
      thoughtLog.setGeminiAvailable(configured);
      if (!providerManuallySelected) {
        if (configured) {
          cortex.setProviderMode('gemini');
          thoughtLog.setProviderMode('gemini');
        } else {
          thoughtLog.setProviderMode('mock');
        }
        thoughtLog.updateInspector();
        if (roamingMode === 'cortex') {
          void cortex.requestTrigger('startup', getOverseerPos());
        }
      } else {
        thoughtLog.updateInspector();
      }
    })
    .catch(() => {
      thoughtLog.setGeminiAvailable(false);
      if (!providerManuallySelected) {
        thoughtLog.setProviderMode('mock');
        thoughtLog.updateInspector();
        if (roamingMode === 'cortex') {
          void cortex.requestTrigger('startup', getOverseerPos());
        }
      }
    });

  window.addEventListener('beforeunload', () => {
    paused = true;
    window.cancelAnimationFrame(frameId);
    window.clearTimeout(pollTimerId);
    window.removeEventListener('resize', onResize);
    window.removeEventListener('keydown', onKeyDown);
    window.removeEventListener('keyup', onKeyUp);
    window.removeEventListener('pointerup', onHandPointerUp);
    renderer.domElement.removeEventListener('pointermove', onHandPointerMove);
    renderer.domElement.removeEventListener('pointerdown', onHandPointerDown);
    renderer.domElement.removeEventListener('wheel', onHandWheel);
    renderer.domElement.removeEventListener('contextmenu', onHandContextMenu);
    webcamHandSource.dispose();
    handView.dispose();
    speechController.dispose();
    brainClient.dispose();
    objectSpawner.reset();
    objectEffects.dispose();
    objectMeshFactory.disposeAllLights();
    clearAllDynamicVisuals();
    physicsWorld.dispose();
    thoughtLog.dispose();
    creatureLabel.dispose();
    creatureView.dispose();
    debugOverlay.dispose();
    islandObjects.dispose();
    camRig.dispose();
    terrainMesh.dispose();
    water.dispose();
    sky.dispose();
    lighting.dispose();
    renderer.dispose();
  });
}

init();
