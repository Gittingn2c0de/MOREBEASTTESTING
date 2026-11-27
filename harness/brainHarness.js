import './brainHarness.css';
import { createBrainClient } from '../core/brain/brainClient.js';
import { SENSOR_CHANNELS } from '../core/brain/lif.js';

const PRESETS = {
  silence: {},
  obstacleL: { obstacleL: 0.9 },
  obstacleR: { obstacleR: 0.9 },
  goalBearingL: { goalBearingL: 0.85 },
  goalBearingR: { goalBearingR: 0.85 },
  symObstacles: { obstacleL: 0.85, obstacleR: 0.85 },
  forwardDrive: { goalBearingL: 0.45, goalBearingR: 0.45, fbSpeed: 0.4 },
  waterHazard: { waterNear: 0.9, slopeAhead: 0.5 },
};

async function startHarness() {
  const sourceLabelEl = document.getElementById('brain-source-label');
  const summaryEl = document.getElementById('control-state-summary');
  const sliderListEl = document.getElementById('sensor-sliders');
  const freezeBtn = document.getElementById('freeze-btn');
  const resetBtn = document.getElementById('reset-btn');
  const shuffledCheckbox = document.getElementById('toggle-shuffled');
  const noiseCheckbox = document.getElementById('toggle-noise');
  const lesionCheckboxes = Array.from(document.querySelectorAll('.lesion-toggle'));
  const creatureTabs = Array.from(document.querySelectorAll('.tab-btn'));

  const valSpeed = document.getElementById('val-speed');
  const barSpeed = document.getElementById('bar-speed');
  const valTurn = document.getElementById('val-turn');
  const barTurn = document.getElementById('bar-turn');
  const valStop = document.getElementById('val-stop');
  const valNetHz = document.getElementById('val-net-hz');
  const valLoad = document.getElementById('val-load');
  const valSimTime = document.getElementById('val-sim-time');
  const rasterMetaEl = document.getElementById('raster-meta');
  const rasterCanvas = document.getElementById('raster-canvas');
  const rasterCtx = rasterCanvas.getContext('2d');

  const rateEls = {
    forward: {
      bar: document.getElementById('bar-rate-forward'),
      val: document.getElementById('val-rate-forward'),
    },
    turnL: {
      bar: document.getElementById('bar-rate-turnL'),
      val: document.getElementById('val-rate-turnL'),
    },
    turnR: {
      bar: document.getElementById('bar-rate-turnR'),
      val: document.getElementById('val-rate-turnR'),
    },
    stop: {
      bar: document.getElementById('bar-rate-stop'),
      val: document.getElementById('val-rate-stop'),
    },
  };

  let activeCreature = 0;
  const creatureSensors = [
    Object.fromEntries(SENSOR_CHANNELS.map((c) => [c, 0])),
    Object.fromEntries(SENSOR_CHANNELS.map((c) => [c, 0])),
    Object.fromEntries(SENSOR_CHANNELS.map((c) => [c, 0])),
  ];

  // Build 11 sensor sliders
  const sliderRefs = {};
  for (const ch of SENSOR_CHANNELS) {
    const item = document.createElement('div');
    item.className = 'slider-item';

    const labelRow = document.createElement('div');
    labelRow.className = 'slider-label-row';
    const nameSpan = document.createElement('span');
    nameSpan.textContent = ch;
    const numSpan = document.createElement('span');
    numSpan.className = 'tabular-nums';
    numSpan.textContent = '0.00';
    labelRow.append(nameSpan, numSpan);

    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '1';
    input.step = '0.01';
    input.value = '0';
    input.dataset.channel = ch;
    input.addEventListener('input', () => {
      const val = Number(input.value);
      creatureSensors[activeCreature][ch] = val;
      numSpan.textContent = val.toFixed(2);
      client.setInputs(activeCreature, creatureSensors[activeCreature]);
    });

    item.append(labelRow, input);
    sliderListEl.appendChild(item);
    sliderRefs[ch] = { input, numSpan };
  }

  function syncSlidersFromState() {
    const s = creatureSensors[activeCreature];
    for (const ch of SENSOR_CHANNELS) {
      sliderRefs[ch].input.value = String(s[ch]);
      sliderRefs[ch].numSpan.textContent = s[ch].toFixed(2);
    }
  }

  function applyPreset(presetName) {
    const preset = PRESETS[presetName] || {};
    const target = creatureSensors[activeCreature];
    for (const ch of SENSOR_CHANNELS) {
      target[ch] = preset[ch] ?? 0;
    }
    syncSlidersFromState();
    client.setInputs(activeCreature, target);
  }

  document.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', () => applyPreset(btn.dataset.preset));
  });

  creatureTabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      activeCreature = Number(tab.dataset.creature);
      creatureTabs.forEach((t) => t.setAttribute('aria-selected', String(t === tab)));
      syncSlidersFromState();
    });
  });

  const client = createBrainClient({
    binUrl: '/assets/brain/brain.bin',
    metaUrl: '/assets/brain/brain.meta.json',
    shuffledUrl: '/assets/brain/brain_shuffled.bin',
    creatureCount: 3,
    seed: '41827',
  });

  const initInfo = await client.init();
  let latestSnapshot = initInfo.snapshot;
  let latestRaster = null;

  function updateSourceHeader(snap) {
    const isBanc = snap.source === 'banc-reduced';
    sourceLabelEl.dataset.source = snap.source;
    const baseLabel = isBanc ? 'BANC v888 reduced' : 'SYNTHETIC BRAIN';
    sourceLabelEl.textContent = snap.shuffled ? `${baseLabel} · SHUFFLED CONTROL` : baseLabel;
    summaryEl.textContent = `${snap.neuronCount.toLocaleString()} neurons · ${snap.edgeCount.toLocaleString()} edges`;
  }
  updateSourceHeader(latestSnapshot);

  let paused = false;
  let lastFrameTs = performance.now();
  let stepping = false;

  async function loop(now) {
    if (paused) return;
    const dt = Math.min(50, Math.max(0, now - lastFrameTs));
    lastFrameTs = now;
    if (!stepping) {
      stepping = true;
      try {
        const res = await client.stepFrame(dt, creatureSensors, activeCreature, 5000);
        latestSnapshot = res.snapshot;
        renderTelemetry(res.snapshot, res.raster);
      } finally {
        stepping = false;
      }
    }
    if (!paused) {
      requestAnimationFrame(loop);
    }
  }

  freezeBtn.addEventListener('click', async () => {
    paused = !paused;
    freezeBtn.setAttribute('aria-pressed', String(paused));
    freezeBtn.textContent = paused ? 'Resume' : 'Pause';
    latestSnapshot = await client.freeze(paused);
    if (!paused) {
      lastFrameTs = performance.now();
      requestAnimationFrame(loop);
    }
  });

  resetBtn.addEventListener('click', async () => {
    for (let i = 0; i < 3; i++) {
      for (const ch of SENSOR_CHANNELS) creatureSensors[i][ch] = 0;
    }
    syncSlidersFromState();
    latestSnapshot = await client.reset('41827');
  });

  shuffledCheckbox.disabled = !initInfo.hasShuffled;
  shuffledCheckbox.addEventListener('change', async () => {
    latestSnapshot = await client.useShuffled(shuffledCheckbox.checked);
    updateSourceHeader(latestSnapshot);
  });

  noiseCheckbox.addEventListener('change', async () => {
    latestSnapshot = await client.setNoise(noiseCheckbox.checked ? 1.0 : 0.0);
  });

  lesionCheckboxes.forEach((cb) => {
    cb.addEventListener('change', async () => {
      const res = await client.lesion(cb.value, cb.checked);
      latestSnapshot = res.snapshot;
    });
  });

  function renderTelemetry(snap, raster) {
    const c = snap.creatures[activeCreature] || snap.creatures[0];
    if (!c) return;

    valSpeed.textContent = c.speed.toFixed(2);
    barSpeed.style.width = `${Math.min(100, (c.speed / 1.6) * 100).toFixed(1)}%`;

    valTurn.textContent = `${c.turnRate >= 0 ? '+' : ''}${c.turnRate.toFixed(2)}`;
    const turnPct = Math.min(50, (Math.abs(c.turnRate) / 2.0) * 50);
    if (c.turnRate >= 0) {
      barTurn.style.left = `${50 - turnPct}%`;
      barTurn.style.width = `${turnPct}%`;
      barTurn.style.backgroundColor = '#10b981';
    } else {
      barTurn.style.left = '50%';
      barTurn.style.width = `${turnPct}%`;
      barTurn.style.backgroundColor = '#f59e0b';
    }

    valStop.textContent = c.stop ? 'STOP' : 'GO';
    valStop.style.color = c.stop ? '#fb7185' : '#34d399';
    valNetHz.textContent = `${c.rates.networkHz.toFixed(2)} Hz net`;
    valLoad.textContent = `${snap.brainLoadMs.toFixed(2)} ms${snap.degraded ? ' (degraded)' : ''}`;
    valSimTime.textContent = `${(snap.simTimeMs / 1000).toFixed(1)} s`;

    const maxRateScale = 220;
    for (const key of ['forward', 'turnL', 'turnR', 'stop']) {
      const hz = c.rates[key] || 0;
      rateEls[key].val.textContent = `${hz.toFixed(1)} Hz`;
      rateEls[key].bar.style.width = `${Math.min(100, (hz / maxRateScale) * 100).toFixed(1)}%`;
    }

    if (raster) {
      latestRaster = raster;
      drawRaster(raster, snap.neuronCount);
    }
  }

  function drawRaster(raster, nCount) {
    const w = rasterCanvas.width;
    const h = rasterCanvas.height;
    rasterCtx.fillStyle = '#080b10';
    rasterCtx.fillRect(0, 0, w, h);

    // Subtle time gridlines every 1 second
    rasterCtx.strokeStyle = '#182130';
    rasterCtx.lineWidth = 1;
    for (let i = 1; i < 5; i++) {
      const x = Math.round((i / 5) * w) + 0.5;
      rasterCtx.beginPath();
      rasterCtx.moveTo(x, 0);
      rasterCtx.lineTo(x, h);
      rasterCtx.stroke();
    }

    // Batch spike rects by band (4 canvas fills instead of tens of thousands of individual fillRect calls)
    const sensCut = Math.round(nCount * 0.09);
    const fbCut = Math.round(nCount * 0.115);
    const outCut = Math.round(nCount * 0.145);

    const span = Math.max(1, raster.endMs - raster.startMs);
    const times = raster.times;
    const neurons = raster.neurons;
    const yScale = (h - 8) / nCount;
    const xScale = w / span;
    const startMs = raster.startMs;

    const bands = [
      { color: '#64748b', min: outCut, max: nCount },
      { color: '#22d3ee', min: 0, max: sensCut },
      { color: '#38bdf8', min: sensCut, max: fbCut },
      { color: '#f59e0b', min: fbCut, max: outCut },
    ];

    for (const band of bands) {
      rasterCtx.fillStyle = band.color;
      rasterCtx.beginPath();
      for (let i = 0; i < times.length; i++) {
        const u = neurons[i];
        if (u >= band.min && u < band.max) {
          rasterCtx.rect((times[i] - startMs) * xScale, u * yScale + 4, 2, 2);
        }
      }
      rasterCtx.fill();
    }

    rasterMetaEl.textContent = `${times.length.toLocaleString()} spikes in 5.0 s`;
  }

  requestAnimationFrame(loop);

  window.__BRAIN_HARNESS__ = {
    getSnapshot: () => latestSnapshot,
    getRasterCount: () => (latestRaster ? latestRaster.times.length : 0),
    applyPreset: async (name) => {
      applyPreset(name);
      const res = await client.stepFrame(16, creatureSensors, activeCreature, 5000);
      latestSnapshot = res.snapshot;
      renderTelemetry(res.snapshot, res.raster);
      return res.snapshot;
    },
    stepTicks: async (nTicks = 20) => {
      let last = null;
      for (let i = 0; i < nTicks; i++) {
        last = await client.stepFrame(16, creatureSensors, activeCreature, 5000);
      }
      if (last) {
        latestSnapshot = last.snapshot;
        renderTelemetry(last.snapshot, last.raster);
      }
      return latestSnapshot;
    },
    setLesion: async (groupName, enabled) => {
      const cb = lesionCheckboxes.find((el) => el.value === groupName);
      if (cb) cb.checked = enabled;
      const res = await client.lesion(groupName, enabled);
      latestSnapshot = res.snapshot;
      return res.snapshot;
    },
    setShuffled: async (enabled) => {
      shuffledCheckbox.checked = enabled;
      latestSnapshot = await client.useShuffled(enabled);
      updateSourceHeader(latestSnapshot);
      return latestSnapshot;
    },
  };
}

startHarness();
