// Pure curiosity-driven weighted goal selector, summit finder integration,
// vista estimator, and visit heatmap tracker (B2c). No Three.js imports.

import { createRng } from '../noise.js';

export const EXPLORE_DEFAULT_BIAS = 0.68;
export const GOAL_W_BASE = 0.35;
export const GOAL_W_ELEV = 1.65;
export const GOAL_W_NOVEL = 1.15;
export const GOAL_W_VISTA = 0.95;
export const SUMMIT_BONUS_MULT = 2.4;
export const SUMMIT_MIN_SEPARATION_M = 25;
export const SUMMIT_PAUSE_MIN_S = 4.0;
export const SUMMIT_PAUSE_MAX_S = 8.0;
export const VISIT_CELL_SIZE_M = 2.0;

function clamp(v, min, max) {
  return v < min ? min : v > max ? max : v;
}

export function computeVistaScore(terrain, x, z, radiusM = 20) {
  const centerH = terrain.sampleHeight(x, z);
  let gainSum = 0;
  const dirs = 8;
  for (let i = 0; i < dirs; i++) {
    const a = (i / dirs) * Math.PI * 2;
    const rx = x + Math.cos(a) * radiusM;
    const rz = z + Math.sin(a) * radiusM;
    const rh = terrain.sampleHeight(rx, rz);
    if (centerH > rh) {
      gainSum += centerH - rh;
    }
  }
  const meanDrop = gainSum / dirs;
  return clamp(meanDrop / 8.0, 0, 1);
}

export function createVisitTracker(worldSize = 260, cellSize = VISIT_CELL_SIZE_M) {
  const halfWorld = worldSize * 0.5;
  const cols = Math.floor(worldSize / cellSize);
  const rows = Math.floor(worldSize / cellSize);
  const counts = new Uint16Array(cols * rows);
  let uniqueCells = 0;
  let maxCount = 0;

  function toIdx(x, z) {
    const ix = Math.floor((x + halfWorld) / cellSize);
    const iz = Math.floor((z + halfWorld) / cellSize);
    if (ix < 0 || ix >= cols || iz < 0 || iz >= rows) return -1;
    return iz * cols + ix;
  }

  function recordVisit(x, z) {
    const idx = toIdx(x, z);
    if (idx < 0) return false;
    if (counts[idx] === 0) uniqueCells++;
    const next = Math.min(65535, counts[idx] + 1);
    counts[idx] = next;
    if (next > maxCount) maxCount = next;
    return true;
  }

  function getLocalVisitedFraction(x, z, radiusM = 8) {
    const cx = Math.floor((x + halfWorld) / cellSize);
    const cz = Math.floor((z + halfWorld) / cellSize);
    const radCells = Math.max(1, Math.round(radiusM / cellSize));
    let total = 0;
    let visited = 0;
    for (let dz = -radCells; dz <= radCells; dz++) {
      const iz = cz + dz;
      if (iz < 0 || iz >= rows) continue;
      for (let dx = -radCells; dx <= radCells; dx++) {
        if (dx * dx + dz * dz > radCells * radCells) continue;
        const ix = cx + dx;
        if (ix < 0 || ix >= cols) continue;
        total++;
        if (counts[iz * cols + ix] > 0) visited++;
      }
    }
    return total > 0 ? visited / total : 0;
  }

  function buildHeatmapRgba() {
    const rgba = new Uint8Array(cols * rows * 4);
    const denom = Math.max(4, Math.log1p(Math.max(1, maxCount)));
    for (let i = 0; i < counts.length; i++) {
      const c = counts[i];
      if (c === 0) continue;
      const t = clamp(Math.log1p(c) / denom, 0.18, 1.0);
      const p = i * 4;
      // Cool cyan -> amber -> bright gold heatmap gradient
      rgba[p] = Math.round(60 + 195 * Math.min(1, t * 1.4));
      rgba[p + 1] = Math.round(145 + 95 * Math.sin(t * Math.PI * 0.8));
      rgba[p + 2] = Math.round(235 * (1 - t));
      rgba[p + 3] = Math.round(115 + 125 * t);
    }
    return rgba;
  }

  return {
    cellSize,
    cols,
    rows,
    counts,
    recordVisit,
    getLocalVisitedFraction,
    buildHeatmapRgba,
    getUniqueVisitedCells: () => uniqueCells,
    getMaxCount: () => maxCount,
    clear: () => {
      counts.fill(0);
      uniqueCells = 0;
      maxCount = 0;
    },
  };
}

export function createCuriosityGoalPlanner({
  seed,
  terrain,
  navigation,
  spawn,
  exploreBias = EXPLORE_DEFAULT_BIAS,
}) {
  const rng = createRng(`${seed}:b2c_curiosity`);
  const visitTracker = createVisitTracker(terrain.worldSize, VISIT_CELL_SIZE_M);
  const startRef = navigation.findNearestWalkable(spawn.x, spawn.z, 20, { allowScramble: true }) ?? spawn;
  const reachScramble = navigation.reachableRegion(startRef, { allowScramble: true });
  const summits = navigation.findSummits(startRef, {
    allowScramble: true,
    minSeparation: SUMMIT_MIN_SEPARATION_M,
    minHeight: 6.0,
    maxSummits: 12,
  });

  // Collect reachable cells by elevation bucket so sampling isn't starved by flat meadows
  const reachableList = [];
  for (let idx = 0; idx < navigation.totalCells; idx++) {
    if (!reachScramble.cells[idx]) continue;
    const ix = idx % navigation.cols;
    const iz = (idx - ix) / navigation.cols;
    const pt = navigation.gridToWorld(ix, iz);
    reachableList.push({
      x: pt.x,
      z: pt.z,
      h: navigation.cellHeights[idx],
      slope: navigation.cellSlopes[idx],
    });
  }

  let currentBias = clamp(exploreBias, 0, 1);
  let goalCount = 0;
  let summitGoalCount = 0;
  let activeGoal = null;
  let activePath = [];
  let activePathIdx = 0;
  let lastDecision = null;
  const recentSummitTick = new Map();
  const visitedSummits = new Set();

  function scoreCandidate(cand, isSummit, tick) {
    const h = cand.height ?? cand.h ?? terrain.sampleHeight(cand.x, cand.z);
    const normHeight = clamp((h - 1.0) / Math.max(8.0, (terrain.maxHeight || 25) - 1.0), 0, 1);
    const localVisitedFrac = visitTracker.getLocalVisitedFraction(cand.x, cand.z, 8.0);
    const novelty = 1.0 - localVisitedFrac;
    const vista = computeVistaScore(terrain, cand.x, cand.z, 20);

    let recencyPenalty = 1.0;
    if (isSummit && cand.id) {
      const lastTick = recentSummitTick.get(cand.id);
      if (lastTick !== undefined && tick - lastTick <= 2) {
        recencyPenalty = 0.15;
      } else if (!visitedSummits.has(cand.id)) {
        recencyPenalty = 1.35;
      }
    }

    const summitMult = isSummit ? 1.0 + currentBias * SUMMIT_BONUS_MULT : 1.0;
    const rawWeight =
      GOAL_W_BASE +
      currentBias * (GOAL_W_ELEV * normHeight + GOAL_W_NOVEL * novelty + GOAL_W_VISTA * vista);
    const totalWeight = Math.max(0.01, rawWeight * summitMult * recencyPenalty);

    return {
      x: cand.x,
      z: cand.z,
      height: Number(h.toFixed(2)),
      slope: Number((cand.slope ?? terrain.slopeDegreesAt(cand.x, cand.z)).toFixed(1)),
      isSummit,
      id: cand.id ?? null,
      requiresScramble: Boolean(cand.requiresScramble),
      base: GOAL_W_BASE,
      normHeight: Number(normHeight.toFixed(3)),
      novelty: Number(novelty.toFixed(3)),
      vista: Number(vista.toFixed(3)),
      summitMult: Number(summitMult.toFixed(2)),
      totalWeight: Number(totalWeight.toFixed(3)),
    };
  }

  function pickNextGoal(currentPos) {
    goalCount++;
    const pool = [];

    // 1. Add summit candidates (away from current standing spot unless forced)
    for (const s of summits) {
      const d = Math.hypot(s.x - currentPos.x, s.z - currentPos.z);
      if (d >= 7.0) {
        pool.push(scoreCandidate(s, true, goalCount));
      }
    }

    // 2. Sample diverse reachable candidates across the island (weighted by curiosity if bias > 0)
    const sampleCount = 24;
    if (reachableList.length > 0) {
      for (let i = 0; i < sampleCount; i++) {
        let picked = null;
        for (let tries = 0; tries < 6; tries++) {
          const cand = reachableList[Math.floor(rng() * reachableList.length)];
          const d = Math.hypot(cand.x - currentPos.x, cand.z - currentPos.z);
          if (d >= 12.0 && d <= 105.0) {
            picked = cand;
            break;
          }
        }
        if (!picked) {
          picked = reachableList[Math.floor(rng() * reachableList.length)];
        }
        pool.push(scoreCandidate(picked, false, goalCount));
      }
    }

    // Weighted selection, trying highest fallback if path fails
    const ordered = [];
    const remaining = pool.slice();
    while (remaining.length > 0 && ordered.length < 8) {
      let sumW = 0;
      for (const item of remaining) sumW += item.totalWeight;
      let roll = rng() * Math.max(1e-6, sumW);
      let pickIdx = remaining.length - 1;
      for (let i = 0; i < remaining.length; i++) {
        roll -= remaining[i].totalWeight;
        if (roll <= 0) {
          pickIdx = i;
          break;
        }
      }
      ordered.push(remaining.splice(pickIdx, 1)[0]);
    }

    const startPt = navigation.isTraversable(currentPos.x, currentPos.z, { allowScramble: true })
      ? { x: currentPos.x, z: currentPos.z }
      : navigation.findNearestWalkable(currentPos.x, currentPos.z, 12, { allowScramble: true }) ?? startRef;

    let chosen = null;
    let path = null;
    for (const cand of ordered) {
      const p = navigation.findPath(startPt, { x: cand.x, z: cand.z }, {
        allowScramble: true,
        slopeWeight: 2.6,
        scramblePenalty: 5.5,
      });
      if (p && p.length >= 2) {
        chosen = cand;
        path = p;
        break;
      }
    }

    if (!chosen || !path) {
      const fallback = navigation.randomReachablePoint(rng, {
        from: startPt,
        minDist: 8,
        maxDist: 45,
        allowScramble: true,
      }) ?? startRef;
      chosen = scoreCandidate(fallback, false, goalCount);
      path = navigation.findPath(startPt, fallback, { allowScramble: true }) ?? [startPt, fallback];
    }

    if (chosen.isSummit) {
      summitGoalCount++;
      if (chosen.id) {
        recentSummitTick.set(chosen.id, goalCount);
      }
    }

    activeGoal = {
      ...chosen,
      pauseOnArriveSec: chosen.isSummit
        ? SUMMIT_PAUSE_MIN_S + rng() * (SUMMIT_PAUSE_MAX_S - SUMMIT_PAUSE_MIN_S)
        : 0,
    };
    activePath = path;
    activePathIdx = path.length > 1 ? 1 : 0;

    const topSorted = pool.slice().sort((a, b) => b.totalWeight - a.totalWeight).slice(0, 4);
    lastDecision = {
      goalNumber: goalCount,
      exploreBias: currentBias,
      chosen: activeGoal,
      topCandidates: topSorted,
      pathPoints: path.length,
    };

    return activeGoal;
  }

  function markGoalArrived(goal) {
    if (goal?.isSummit && goal.id) {
      visitedSummits.add(goal.id);
    }
  }

  function replanActivePath(currentPos) {
    if (!activeGoal) {
      return pickNextGoal(currentPos);
    }
    const startPt = navigation.isTraversable(currentPos.x, currentPos.z, { allowScramble: true })
      ? { x: currentPos.x, z: currentPos.z }
      : navigation.findNearestWalkable(currentPos.x, currentPos.z, 12, { allowScramble: true }) ?? startRef;
    const goalPt = navigation.isTraversable(activeGoal.x, activeGoal.z, { allowScramble: true })
      ? { x: activeGoal.x, z: activeGoal.z }
      : navigation.findNearestWalkable(activeGoal.x, activeGoal.z, 10, { allowScramble: true });
    const newPath = goalPt
      ? navigation.findPath(startPt, goalPt, {
          allowScramble: true,
          slopeWeight: 2.6,
          scramblePenalty: 5.5,
        })
      : null;
    if (newPath && newPath.length >= 2) {
      activePath = newPath;
      activePathIdx = 1;
      if (lastDecision) {
        lastDecision = { ...lastDecision, pathPoints: newPath.length, replanned: true };
      }
      return { replanned: true, pickedNewGoal: false, path: activePath };
    }
    pickNextGoal(currentPos);
    return { replanned: true, pickedNewGoal: true, path: activePath };
  }

  return {
    visitTracker,
    summits,
    reachScrambleCount: reachScramble.count,
    getExploreBias: () => currentBias,
    setExploreBias: (b) => {
      currentBias = clamp(Number(b) || 0, 0, 1);
    },
    pickNextGoal,
    replanActivePath,
    markGoalArrived,
    getActiveGoal: () => activeGoal,
    getActivePath: () => activePath,
    getActiveWaypointIndex: () => activePathIdx,
    setActiveWaypointIndex: (idx) => {
      activePathIdx = idx;
    },
    getStats: () => ({
      goalCount,
      summitGoalCount,
      visitedSummits: Array.from(visitedSummits),
      summitCount: summits.length,
      exploreBias: currentBias,
      uniqueVisitedCells: visitTracker.getUniqueVisitedCells(),
      reachableScrambleCells: reachScramble.count,
      visitedReachFrac:
        reachScramble.count > 0
          ? Number(((visitTracker.getUniqueVisitedCells() * (VISIT_CELL_SIZE_M / navigation.cellSize) ** 2) / reachScramble.count).toFixed(4))
          : 0,
      lastDecision,
    }),
    reset: () => {
      visitTracker.clear();
      goalCount = 0;
      summitGoalCount = 0;
      activeGoal = null;
      activePath = [];
      activePathIdx = 0;
      lastDecision = null;
      recentSummitTick.clear();
      visitedSummits.clear();
    },
  };
}
