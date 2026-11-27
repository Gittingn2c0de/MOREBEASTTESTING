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

  function removeDynamicVisual(id) {
    const entry = dynamicVisualMap.get(id);
    if (!entry) return;
    physicsBodiesGroup.remove(entry.mesh);
    entry.disposables.forEach((d) => d.dispose());
    dynamicVisualMap.delete(id);
  }

  function clearAllDynamicVisuals() {
    for (const id of Array.from(dynamicVisualMap.keys())) {
      removeDynamicVisual(id);
    }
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
  let skillExecutor = createSkillExecutor({
    controller,
    terrain,
    placement,
    summits: goalPlanner.summits,
    seed: currentSeed,
    visitTracker: goalPlanner.visitTracker,
    onEvent: (ev) => {
      if (cortex) cortex.handleExecutorEvent(ev);
      if (thoughtLog) thoughtLog.updateInspector();
    },
  });

  function getOverseerPos() {
    return { x: camRig.camera.position.x, z: camRig.camera.position.z };
  }

  const thoughtLogEl = document.getElementById('thought-log');
  const thoughtLog = createThoughtLogPanel(thoughtLogEl, {
    onSubmitUtterance: (text) => {
      if (cortex) {
        cortex.submitUtterance(text, getOverseerPos());
      }
    },
    onProviderChange: (mode) => {
      providerManuallySelected = true;
      if (cortex) cortex.setProviderMode(mode);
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
    onLog: (entry) => {
      thoughtLog.addEntry(entry);
      thoughtLog.updateInspector();
    },
  });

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
    clearAllDynamicVisuals();
    await physicsWorld.init({
      seed: currentSeed,
      terrain,
      heightAccess: terrain.heightAccess,
      objects: placement.objects,
      creatureSpawn,
    });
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
    skillExecutor = createSkillExecutor({
      controller,
      terrain,
      placement,
      summits: goalPlanner.summits,
      seed: currentSeed,
      visitTracker: goalPlanner.visitTracker,
      onEvent: (ev) => {
        if (cortex) cortex.handleExecutorEvent(ev);
        thoughtLog.updateInspector();
      },
    });
    cortex = createCortex({
      seed: currentSeed,
      controller,
      executor: skillExecutor,
      terrain,
      placement,
      physics: physicsWorld,
      summits: goalPlanner.summits,
      providerMode: prevMode,
      onLog: (entry) => {
        thoughtLog.addEntry(entry);
        thoughtLog.updateInspector();
      },
    });
    if (roamingMode === 'cortex') {
      void cortex.requestTrigger('startup', getOverseerPos());
    }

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
    skillExecutor.reset();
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
    const pRes = physicsWorld.step(dt);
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
      controller.step(dt);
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
        clearAllDynamicVisuals();
        const ct = controller.getTelemetry();
        physicsWorld.reset({ x: ct.position.x, z: ct.position.z });
        placement.navigation.clearDynamicObstacles();
        latestPhysicsSnapshot = physicsWorld.debugSnapshot(ct.position);
      },
      getDebugFlags: () => debugOverlay.getPhysicsDebugFlags(),
      setDebugFlags: (f) => debugOverlay.setPhysicsDebugFlags(f),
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
  };

  if (cameraModeBtn) {
    cameraModeBtn.addEventListener('click', () => {
      camRig.cycleMode();
      updateCameraModeButton();
    });
  }

  function onKeyDown(e) {
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (e.key === 'f' || e.key === 'F') {
      camRig.cycleMode();
      updateCameraModeButton();
    }
  }
  window.addEventListener('keydown', onKeyDown);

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
      controller.step(dt);
      stepPhysicsAndSync(dt);
      creatureView.sync();
      syncExposedCreatures();
    }

    camRig.update();
    water.update(elapsed);
    lighting.update(elapsed);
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
    brainClient.dispose();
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
