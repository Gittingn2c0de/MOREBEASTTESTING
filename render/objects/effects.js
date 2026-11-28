import * as THREE from 'three';

/**
 * Drop telegraph shimmers, materialize particles, impact dust puffs,
 * dampened camera shake, and optional synthesized WebAudio thud.
 */
export function createObjectEffects({ scene, camera, getHeightAt }) {
  const fxGroup = new THREE.Group();
  fxGroup.name = 'ObjectEffectsGroup';
  scene.add(fxGroup);

  const particles = [];
  const shimmers = new Map();
  let shakeAmp = 0;
  let audioEnabled = false;
  let cameraShakeEnabled = true;
  let audioCtx = null;

  const puffGeo = new THREE.SphereGeometry(0.14, 7, 5);
  const ringGeo = new THREE.RingGeometry(0.45, 0.72, 24);
  ringGeo.rotateX(-Math.PI * 0.5);
  const beamGeo = new THREE.CylinderGeometry(0.06, 0.22, 1.0, 12, 1, true);

  function spawnShimmer(id, x, y, z, mode = 'drop', radius = 0.6) {
    removeShimmer(id);
    const g = new THREE.Group();
    const gy = getHeightAt ? getHeightAt(x, z) : 0;

    const ringMat = new THREE.MeshBasicMaterial({
      color: mode === 'materialize' ? 0x38bdf8 : 0xfbbf24,
      transparent: true,
      opacity: 0.65,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const ring = new THREE.Mesh(ringGeo, ringMat);
    ring.position.set(x, gy + 0.08, z);
    ring.scale.setScalar(Math.max(0.7, radius * 1.4));
    g.add(ring);

    const beamMat = new THREE.MeshBasicMaterial({
      color: mode === 'materialize' ? 0x38bdf8 : 0xf59e0b,
      transparent: true,
      opacity: 0.22,
      side: THREE.DoubleSide,
      depthWrite: false,
    });
    const spanY = Math.max(1.2, y - gy);
    const beam = new THREE.Mesh(beamGeo, beamMat);
    beam.position.set(x, gy + spanY * 0.5, z);
    beam.scale.set(1, spanY, 1);
    g.add(beam);

    fxGroup.add(g);
    shimmers.set(id, { group: g, ringMat, beamMat, ring, t: 0 });
  }

  function removeShimmer(id) {
    const s = shimmers.get(id);
    if (!s) return;
    fxGroup.remove(s.group);
    s.ringMat.dispose();
    s.beamMat.dispose();
    shimmers.delete(id);
  }

  function spawnParticle(x, y, z, vx, vy, vz, colorHex, scale = 1.0, life = 0.7) {
    if (particles.length >= 90) {
      const old = particles.shift();
      fxGroup.remove(old.mesh);
      old.mat.dispose();
    }
    const mat = new THREE.MeshBasicMaterial({
      color: colorHex,
      transparent: true,
      opacity: 0.72,
      depthWrite: false,
    });
    const mesh = new THREE.Mesh(puffGeo, mat);
    mesh.position.set(x, y, z);
    mesh.scale.setScalar(scale);
    fxGroup.add(mesh);
    particles.push({ mesh, mat, vx, vy, vz, age: 0, life, baseScale: scale });
  }

  function spawnMaterializeBurst(x, y, z, radius = 0.6) {
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      const r = radius * (0.4 + Math.random() * 0.5);
      spawnParticle(
        x + Math.cos(a) * r,
        y + (Math.random() - 0.3) * 0.5,
        z + Math.sin(a) * r,
        Math.cos(a) * 0.4,
        0.9 + Math.random() * 1.1,
        Math.sin(a) * 0.4,
        0x7dd3fc,
        0.55,
        0.65
      );
    }
  }

  function playThudSound(energyJ) {
    if (!audioEnabled || typeof window === 'undefined') return;
    try {
      const Ctx = window.AudioContext || window.webkitAudioContext;
      if (!Ctx) return;
      if (!audioCtx) audioCtx = new Ctx();
      if (audioCtx.state === 'suspended') void audioCtx.resume();
      const t0 = audioCtx.currentTime;
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      const norm = Math.min(1, Math.log10(Math.max(10, energyJ)) / 5);
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(115 - norm * 45, t0);
      osc.frequency.exponentialRampToValueAtTime(34, t0 + 0.18 + norm * 0.14);
      gain.gain.setValueAtTime(0.08 + norm * 0.18, t0);
      gain.gain.exponentialRampToValueAtTime(0.001, t0 + 0.22 + norm * 0.16);
      osc.connect(gain);
      gain.connect(audioCtx.destination);
      osc.start(t0);
      osc.stop(t0 + 0.4);
    } catch {
      // ignore blocked audio
    }
  }

  function triggerDustBurst(pos, energyJ = 100) {
    const scaleNorm = Math.min(2.6, 0.6 + Math.pow(Math.max(1, energyJ) / 250, 0.33));
    const count = Math.min(14, Math.max(4, Math.round(4 + scaleNorm * 4)));
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.4;
      const spd = (0.7 + Math.random() * 1.4) * scaleNorm;
      spawnParticle(
        pos.x + Math.cos(a) * 0.2,
        pos.y + 0.12,
        pos.z + Math.sin(a) * 0.2,
        Math.cos(a) * spd,
        0.6 + Math.random() * 1.1 * scaleNorm,
        Math.sin(a) * spd,
        0xb8aa94,
        0.65 * scaleNorm,
        0.55 + Math.random() * 0.35
      );
    }

    if (cameraShakeEnabled && camera && energyJ > 120) {
      const dist = Math.hypot(
        camera.position.x - pos.x,
        camera.position.y - pos.y,
        camera.position.z - pos.z
      );
      if (dist < 28) {
        const amp = Math.min(0.24, (Math.sqrt(energyJ) / 900) * (1 - dist / 28));
        shakeAmp = Math.max(shakeAmp, amp);
      }
    }
    playThudSound(energyJ);
  }

  function update(dt) {
    for (const s of shimmers.values()) {
      s.t += dt;
      const pulse = 0.85 + Math.sin(s.t * 10) * 0.15;
      s.ringMat.opacity = 0.58 * pulse;
      s.beamMat.opacity = 0.2 * pulse;
    }

    for (let i = particles.length - 1; i >= 0; i--) {
      const p = particles[i];
      p.age += dt;
      if (p.age >= p.life) {
        fxGroup.remove(p.mesh);
        p.mat.dispose();
        particles.splice(i, 1);
        continue;
      }
      const f = p.age / p.life;
      p.mesh.position.x += p.vx * dt;
      p.mesh.position.y += p.vy * dt;
      p.mesh.position.z += p.vz * dt;
      p.vy -= 1.2 * dt;
      p.mesh.scale.setScalar(p.baseScale * (1 + f * 1.4));
      p.mat.opacity = 0.68 * (1 - f);
    }

    if (shakeAmp > 0.002 && camera) {
      camera.position.x += (Math.random() - 0.5) * shakeAmp;
      camera.position.y += (Math.random() - 0.5) * shakeAmp * 0.8;
      shakeAmp *= Math.exp(-12 * dt);
    } else {
      shakeAmp = 0;
    }
  }

  const soilMounds = [];
  const moundGeo = new THREE.SphereGeometry(0.32, 12, 8, 0, Math.PI * 2, 0, Math.PI * 0.55);
  const moundMat = new THREE.MeshStandardMaterial({
    color: 0x4b3d2b,
    roughness: 0.96,
    metalness: 0.02,
  });

  function spawnSoilMound(x, z, groundY = null, scale = 1.0) {
    const gy = Number.isFinite(groundY) ? groundY : (getHeightAt ? getHeightAt(x, z) : 0);
    if (soilMounds.length >= 24) {
      const oldest = soilMounds.shift();
      fxGroup.remove(oldest);
    }
    const mound = new THREE.Mesh(moundGeo, moundMat);
    mound.position.set(x, gy - 0.03, z);
    mound.scale.set(scale * 1.15, scale * 0.52, scale * 1.05);
    mound.rotation.y = ((Math.abs(x * 7.3 + z * 13.1)) % 1) * Math.PI * 2;
    mound.castShadow = true;
    mound.receiveShadow = true;
    fxGroup.add(mound);
    soilMounds.push(mound);
    return mound;
  }

  function clearSoilMounds() {
    for (const m of soilMounds) {
      fxGroup.remove(m);
    }
    soilMounds.length = 0;
  }

  function triggerDigBurst(pos, radius = 0.8) {
    const count = 10;
    for (let i = 0; i < count; i++) {
      const a = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.35;
      const spd = 0.65 + Math.random() * 1.25;
      spawnParticle(
        pos.x + Math.cos(a) * radius * 0.25,
        (pos.y ?? 0) + 0.1,
        pos.z + Math.sin(a) * radius * 0.25,
        Math.cos(a) * spd,
        1.1 + Math.random() * 1.1,
        Math.sin(a) * spd,
        0x5a4632,
        0.72,
        0.55 + Math.random() * 0.35
      );
    }
    playThudSound(45);
  }

  function clearAll() {
    for (const id of Array.from(shimmers.keys())) removeShimmer(id);
    for (const p of particles) {
      fxGroup.remove(p.mesh);
      p.mat.dispose();
    }
    particles.length = 0;
    clearSoilMounds();
    shakeAmp = 0;
  }

  function dispose() {
    clearAll();
    puffGeo.dispose();
    ringGeo.dispose();
    beamGeo.dispose();
    moundGeo.dispose();
    moundMat.dispose();
    if (audioCtx) {
      audioCtx.close().catch(() => {});
      audioCtx = null;
    }
    scene.remove(fxGroup);
  }

  return {
    spawnShimmer,
    removeShimmer,
    spawnMaterializeBurst,
    triggerDustBurst,
    spawnSoilMound,
    clearSoilMounds,
    triggerDigBurst,
    setAudioEnabled: (v) => { audioEnabled = Boolean(v); },
    isAudioEnabled: () => audioEnabled,
    setCameraShakeEnabled: (v) => { cameraShakeEnabled = Boolean(v); },
    isCameraShakeEnabled: () => cameraShakeEnabled,
    update,
    clearAll,
    dispose,
  };
}
