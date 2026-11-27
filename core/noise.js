// Engine-agnostic seeded 2D Simplex noise, fBm, ridged noise, and domain warping.
// No Three.js imports.

const F2 = 0.5 * (Math.sqrt(3) - 1);
const G2 = (3 - Math.sqrt(3)) / 6;

const GRAD2 = [
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
  [1, 0],
  [-1, 0],
  [0, 1],
  [0, -1],
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
];

export function hashSeed(seed) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (seed >>> 0) || 1;
  }
  const str = String(seed ?? '41827');
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0 || 1;
}

export function createRng(seed) {
  let state = hashSeed(seed);
  return function nextRandom() {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function createNoise(seed) {
  const rng = createRng(seed);
  const p = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    p[i] = i;
  }
  for (let i = 255; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = p[i];
    p[i] = p[j];
    p[j] = tmp;
  }

  const perm = new Uint8Array(512);
  const permMod12 = new Uint8Array(512);
  for (let i = 0; i < 512; i++) {
    perm[i] = p[i & 255];
    permMod12[i] = perm[i] % 12;
  }

  function noise2D(xin, yin) {
    let n0 = 0;
    let n1 = 0;
    let n2 = 0;

    const s = (xin + yin) * F2;
    const i = Math.floor(xin + s);
    const j = Math.floor(yin + s);
    const t = (i + j) * G2;
    const X0 = i - t;
    const Y0 = j - t;
    const x0 = xin - X0;
    const y0 = yin - Y0;

    const i1 = x0 > y0 ? 1 : 0;
    const j1 = x0 > y0 ? 0 : 1;

    const x1 = x0 - i1 + G2;
    const y1 = y0 - j1 + G2;
    const x2 = x0 - 1 + 2 * G2;
    const y2 = y0 - 1 + 2 * G2;

    const ii = i & 255;
    const jj = j & 255;

    let t0 = 0.5 - x0 * x0 - y0 * y0;
    if (t0 >= 0) {
      const gi0 = permMod12[ii + perm[jj]];
      t0 *= t0;
      n0 = t0 * t0 * (GRAD2[gi0][0] * x0 + GRAD2[gi0][1] * y0);
    }

    let t1 = 0.5 - x1 * x1 - y1 * y1;
    if (t1 >= 0) {
      const gi1 = permMod12[ii + i1 + perm[jj + j1]];
      t1 *= t1;
      n1 = t1 * t1 * (GRAD2[gi1][0] * x1 + GRAD2[gi1][1] * y1);
    }

    let t2 = 0.5 - x2 * x2 - y2 * y2;
    if (t2 >= 0) {
      const gi2 = permMod12[ii + 1 + perm[jj + 1]];
      t2 *= t2;
      n2 = t2 * t2 * (GRAD2[gi2][0] * x2 + GRAD2[gi2][1] * y2);
    }

    return 70 * (n0 + n1 + n2);
  }

  function fbm(x, y, options = {}) {
    const octaves = options.octaves ?? 5;
    const lacunarity = options.lacunarity ?? 2.0;
    const gain = options.gain ?? 0.5;
    const frequency = options.frequency ?? 1.0;

    let sum = 0;
    let amp = 1;
    let freq = frequency;
    let norm = 0;

    for (let o = 0; o < octaves; o++) {
      sum += noise2D(x * freq, y * freq) * amp;
      norm += amp;
      freq *= lacunarity;
      amp *= gain;
    }

    return norm > 0 ? sum / norm : 0;
  }

  function ridged(x, y, options = {}) {
    const octaves = options.octaves ?? 5;
    const lacunarity = options.lacunarity ?? 2.05;
    const gain = options.gain ?? 0.5;
    const frequency = options.frequency ?? 1.0;
    const sharpness = options.sharpness ?? 1.65;

    let sum = 0;
    let amp = 0.5;
    let freq = frequency;
    let weight = 1.0;
    let norm = 0;

    for (let o = 0; o < octaves; o++) {
      let signal = 1.0 - Math.abs(noise2D(x * freq, y * freq));
      signal = Math.pow(Math.max(0, signal), sharpness) * weight;
      weight = Math.min(1, Math.max(0, signal * 1.9));
      sum += signal * amp;
      norm += amp;
      freq *= lacunarity;
      amp *= gain;
    }

    return norm > 0 ? sum / norm : 0;
  }

  function domainWarp(x, y, options = {}) {
    const warpStrength = options.warpStrength ?? 16;
    const warpScale = options.warpScale ?? 0.015;
    const octaves = options.octaves ?? 3;
    const offsetX = options.offsetX ?? 31.7;
    const offsetY = options.offsetY ?? 79.3;

    const qx = fbm(x * warpScale, y * warpScale, { octaves });
    const qy = fbm(x * warpScale + offsetX, y * warpScale + offsetY, { octaves });

    if (options.doubleWarp) {
      const rx = fbm(
        (x + qx * warpStrength) * warpScale * 1.35 + 12.4,
        (y + qy * warpStrength) * warpScale * 1.35 - 19.8,
        { octaves: Math.max(2, octaves - 1) }
      );
      const ry = fbm(
        (x + qx * warpStrength) * warpScale * 1.35 - 44.1,
        (y + qy * warpStrength) * warpScale * 1.35 + 27.9,
        { octaves: Math.max(2, octaves - 1) }
      );
      return {
        x: x + (qx * 0.65 + rx * 0.35) * warpStrength,
        y: y + (qy * 0.65 + ry * 0.35) * warpStrength,
      };
    }

    return {
      x: x + qx * warpStrength,
      y: y + qy * warpStrength,
    };
  }

  return {
    noise2D,
    fbm,
    ridged,
    domainWarp,
  };
}
