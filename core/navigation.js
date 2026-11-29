// Engine-agnostic walkability grid, A* pathfinding, string-pull smoothing,
// flood-fill reachability, and random reachable point sampling.
// No Three.js imports.

export const WALK_MAX_SLOPE = 30;
export const SCRAMBLE_MAX_SLOPE = 40;
export const MAX_WALKABLE_SLOPE_DEG = WALK_MAX_SLOPE;
export const MIN_HEIGHT_ABOVE_WATER = 0.4;
export const AGENT_RADIUS = 0.45;
export const SCRAMBLE_COST_MULT = 5.5;

export const CELL_WALKABLE = 0;
export const CELL_WATER = 1;
export const CELL_TOO_STEEP = 2;
export const CELL_OBSTACLE = 3;
export const CELL_SCRAMBLE = 4;

const SQRT2 = Math.SQRT2;
const NEIGHBORS_8 = [
  { dx: 1, dz: 0, cost: 1 },
  { dx: -1, dz: 0, cost: 1 },
  { dx: 0, dz: 1, cost: 1 },
  { dx: 0, dz: -1, cost: 1 },
  { dx: 1, dz: 1, cost: SQRT2 },
  { dx: 1, dz: -1, cost: SQRT2 },
  { dx: -1, dz: 1, cost: SQRT2 },
  { dx: -1, dz: -1, cost: SQRT2 },
];

class MinHeap {
  constructor(capacity) {
    this.indices = new Int32Array(capacity);
    this.priorities = new Float32Array(capacity);
    this.size = 0;
  }

  clear() {
    this.size = 0;
  }

  push(index, priority) {
    let i = this.size++;
    this.indices[i] = index;
    this.priorities[i] = priority;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.priorities[parent] <= this.priorities[i]) break;
      const ti = this.indices[parent];
      const tp = this.priorities[parent];
      this.indices[parent] = this.indices[i];
      this.priorities[parent] = this.priorities[i];
      this.indices[i] = ti;
      this.priorities[i] = tp;
      i = parent;
    }
  }

  pop() {
    const top = this.indices[0];
    const last = --this.size;
    if (last > 0) {
      this.indices[0] = this.indices[last];
      this.priorities[0] = this.priorities[last];
      let i = 0;
      while (true) {
        const left = (i << 1) + 1;
        const right = left + 1;
        let smallest = i;
        if (left < last && this.priorities[left] < this.priorities[smallest]) {
          smallest = left;
        }
        if (right < last && this.priorities[right] < this.priorities[smallest]) {
          smallest = right;
        }
        if (smallest === i) break;
        const ti = this.indices[smallest];
        const tp = this.priorities[smallest];
        this.indices[smallest] = this.indices[i];
        this.priorities[smallest] = this.priorities[i];
        this.indices[i] = ti;
        this.priorities[i] = tp;
        i = smallest;
      }
    }
    return top;
  }
}

export function createNavigation(terrain, obstacles = [], options = {}) {
  const cellSize = options.cellSize ?? 0.5;
  const worldSize = terrain.worldSize;
  const halfWorld = worldSize * 0.5;
  const cols = Math.floor(worldSize / cellSize);
  const rows = Math.floor(worldSize / cellSize);
  const totalCells = cols * rows;

  const waterThreshold = terrain.waterLevel + MIN_HEIGHT_ABOVE_WATER;
  const maxSlopeDeg = options.maxSlopeDegrees ?? WALK_MAX_SLOPE;
  const maxScrambleSlopeDeg = options.maxScrambleSlopeDegrees ?? SCRAMBLE_MAX_SLOPE;
  const agentRadius = options.agentRadius ?? AGENT_RADIUS;

  const grid = new Uint8Array(totalCells);
  const cellHeights = new Float32Array(totalCells);
  const cellSlopes = new Float32Array(totalCells);

  let walkableCells = 0;
  let scrambleCells = 0;
  let waterCells = 0;
  let steepCells = 0;
  let obstacleCells = 0;

  // Step 1: classify terrain water / steep / walkable at every cell
  // Check center, 4 corners, and 4 edge midpoints of each cell so no point inside
  // a walkable cell exceeds the slope limit or drops below water clearance.
  const halfCell = cellSize * 0.5;
  function classifyTerrainCellType(cx, cz, idx) {
    const hC = terrain.sampleHeight(cx, cz);
    const sC = terrain.slopeDegreesAt(cx, cz);
    cellHeights[idx] = hC;
    cellSlopes[idx] = sC;

    const minSubH = Math.min(
      hC,
      terrain.sampleHeight(cx - halfCell, cz - halfCell),
      terrain.sampleHeight(cx + halfCell, cz - halfCell),
      terrain.sampleHeight(cx - halfCell, cz + halfCell),
      terrain.sampleHeight(cx + halfCell, cz + halfCell),
      terrain.sampleHeight(cx - halfCell, cz),
      terrain.sampleHeight(cx + halfCell, cz),
      terrain.sampleHeight(cx, cz - halfCell),
      terrain.sampleHeight(cx, cz + halfCell)
    );

    if (minSubH < waterThreshold) return CELL_WATER;

    let maxSubS = Math.max(
      sC,
      terrain.slopeDegreesAt(cx - halfCell, cz - halfCell),
      terrain.slopeDegreesAt(cx + halfCell, cz - halfCell),
      terrain.slopeDegreesAt(cx - halfCell, cz + halfCell),
      terrain.slopeDegreesAt(cx + halfCell, cz + halfCell),
      terrain.slopeDegreesAt(cx - halfCell, cz),
      terrain.slopeDegreesAt(cx + halfCell, cz),
      terrain.slopeDegreesAt(cx, cz - halfCell),
      terrain.slopeDegreesAt(cx, cz + halfCell)
    );

    if (maxSubS > maxSlopeDeg - 2.5) {
      const q = halfCell * 0.5;
      maxSubS = Math.max(
        maxSubS,
        terrain.slopeDegreesAt(cx - q, cz - q),
        terrain.slopeDegreesAt(cx + q, cz - q),
        terrain.slopeDegreesAt(cx - q, cz + q),
        terrain.slopeDegreesAt(cx + q, cz + q)
      );
    }

    if (maxSubS > maxScrambleSlopeDeg - 0.6) return CELL_TOO_STEEP;
    if (maxSubS > maxSlopeDeg - 0.6) return CELL_SCRAMBLE;
    return CELL_WALKABLE;
  }

  for (let iz = 0; iz < rows; iz++) {
    const cz = -halfWorld + (iz + 0.5) * cellSize;
    for (let ix = 0; ix < cols; ix++) {
      const cx = -halfWorld + (ix + 0.5) * cellSize;
      const idx = iz * cols + ix;
      const cell = classifyTerrainCellType(cx, cz, idx);
      grid[idx] = cell;
      if (cell === CELL_WATER) waterCells++;
      else if (cell === CELL_TOO_STEEP) steepCells++;
      else if (cell === CELL_SCRAMBLE) scrambleCells++;
      else walkableCells++;
    }
  }

  // Step 2: stamp obstacle + agent clearance circles onto walkable/scramble/steep land cells
  // Expand by half cell diagonal so points inside an adjacent walkable cell never violate clearance.
  const cellHalfDiag = cellSize * 0.5 * SQRT2;
  for (let oi = 0; oi < obstacles.length; oi++) {
    const obs = obstacles[oi];
    const clearRadius = (obs.radius ?? 0) + agentRadius;
    const gridClearRadius = clearRadius + cellHalfDiag * 0.6;
    const minIx = Math.max(0, Math.floor((obs.x - gridClearRadius + halfWorld) / cellSize));
    const maxIx = Math.min(cols - 1, Math.floor((obs.x + gridClearRadius + halfWorld) / cellSize));
    const minIz = Math.max(0, Math.floor((obs.z - gridClearRadius + halfWorld) / cellSize));
    const maxIz = Math.min(rows - 1, Math.floor((obs.z + gridClearRadius + halfWorld) / cellSize));

    const rSq = gridClearRadius * gridClearRadius;
    for (let iz = minIz; iz <= maxIz; iz++) {
      const cz = -halfWorld + (iz + 0.5) * cellSize;
      const dz = cz - obs.z;
      for (let ix = minIx; ix <= maxIx; ix++) {
        const cx = -halfWorld + (ix + 0.5) * cellSize;
        const dx = cx - obs.x;
        if (dx * dx + dz * dz <= rSq) {
          const idx = iz * cols + ix;
          const prev = grid[idx];
          if (prev === CELL_WALKABLE) {
            grid[idx] = CELL_OBSTACLE;
            walkableCells--;
            obstacleCells++;
          } else if (prev === CELL_SCRAMBLE) {
            grid[idx] = CELL_OBSTACLE;
            scrambleCells--;
            obstacleCells++;
          } else if (prev === CELL_TOO_STEEP) {
            grid[idx] = CELL_OBSTACLE;
            steepCells--;
            obstacleCells++;
          }
        }
      }
    }
  }

  const staticGrid = new Uint8Array(grid);
  const dynamicMask = new Uint8Array(totalCells);
  const staticCounts = {
    walkable: walkableCells,
    scramble: scrambleCells,
    steep: steepCells,
    obstacle: obstacleCells,
    water: waterCells,
  };
  let dynamicObstacles = [];

  function adjustStaticCount(type, delta) {
    if (type === CELL_WALKABLE) staticCounts.walkable += delta;
    else if (type === CELL_SCRAMBLE) staticCounts.scramble += delta;
    else if (type === CELL_TOO_STEEP) staticCounts.steep += delta;
    else if (type === CELL_OBSTACLE) staticCounts.obstacle += delta;
    else if (type === CELL_WATER) staticCounts.water += delta;
  }

  function updateTerrainRegion(bounds = null) {
    const savedDyn = dynamicObstacles.slice();
    clearDynamicObstacles();

    const minIx = bounds ? Math.max(0, Math.floor((bounds.minX + halfWorld) / cellSize) - 1) : 0;
    const maxIx = bounds ? Math.min(cols - 1, Math.ceil((bounds.maxX + halfWorld) / cellSize) + 1) : cols - 1;
    const minIz = bounds ? Math.max(0, Math.floor((bounds.minZ + halfWorld) / cellSize) - 1) : 0;
    const maxIz = bounds ? Math.min(rows - 1, Math.ceil((bounds.maxZ + halfWorld) / cellSize) + 1) : rows - 1;

    for (let iz = minIz; iz <= maxIz; iz++) {
      const cz = -halfWorld + (iz + 0.5) * cellSize;
      for (let ix = minIx; ix <= maxIx; ix++) {
        const cx = -halfWorld + (ix + 0.5) * cellSize;
        const idx = iz * cols + ix;
        const prevStatic = staticGrid[idx];
        const nextType = classifyTerrainCellType(cx, cz, idx);
        if (prevStatic !== nextType) {
          adjustStaticCount(prevStatic, -1);
          adjustStaticCount(nextType, +1);
          staticGrid[idx] = nextType;
          grid[idx] = nextType;
        }
      }
    }

    // Re-stamp static obstacles whose circles overlap the updated region
    const wMinX = -halfWorld + minIx * cellSize;
    const wMaxX = -halfWorld + (maxIx + 1) * cellSize;
    const wMinZ = -halfWorld + minIz * cellSize;
    const wMaxZ = -halfWorld + (maxIz + 1) * cellSize;

    for (let oi = 0; oi < obstacles.length; oi++) {
      const obs = obstacles[oi];
      const gridClearRadius = (obs.radius ?? 0) + agentRadius + cellHalfDiag * 0.6;
      if (
        obs.x + gridClearRadius < wMinX ||
        obs.x - gridClearRadius > wMaxX ||
        obs.z + gridClearRadius < wMinZ ||
        obs.z - gridClearRadius > wMaxZ
      ) {
        continue;
      }
      const oMinIx = Math.max(minIx, Math.floor((obs.x - gridClearRadius + halfWorld) / cellSize));
      const oMaxIx = Math.min(maxIx, Math.floor((obs.x + gridClearRadius + halfWorld) / cellSize));
      const oMinIz = Math.max(minIz, Math.floor((obs.z - gridClearRadius + halfWorld) / cellSize));
      const oMaxIz = Math.min(maxIz, Math.floor((obs.z + gridClearRadius + halfWorld) / cellSize));
      const rSq = gridClearRadius * gridClearRadius;
      for (let iz = oMinIz; iz <= oMaxIz; iz++) {
        const cz = -halfWorld + (iz + 0.5) * cellSize;
        const dz = cz - obs.z;
        for (let ix = oMinIx; ix <= oMaxIx; ix++) {
          const cx = -halfWorld + (ix + 0.5) * cellSize;
          const dx = cx - obs.x;
          if (dx * dx + dz * dz <= rSq) {
            const idx = iz * cols + ix;
            const prevStatic = staticGrid[idx];
            if (prevStatic === CELL_WALKABLE || prevStatic === CELL_SCRAMBLE || prevStatic === CELL_TOO_STEEP) {
              adjustStaticCount(prevStatic, -1);
              adjustStaticCount(CELL_OBSTACLE, +1);
              staticGrid[idx] = CELL_OBSTACLE;
              grid[idx] = CELL_OBSTACLE;
            }
          }
        }
      }
    }

    waterCells = staticCounts.water;
    walkableCells = staticCounts.walkable;
    scrambleCells = staticCounts.scramble;
    steepCells = staticCounts.steep;
    obstacleCells = staticCounts.obstacle;

    if (savedDyn.length > 0) {
      setDynamicObstacles(savedDyn);
    }
  }

  function pointInsideDynamicObstacle(x, z, obs, extraMargin = 0) {
    if (obs.halfX > 0 && obs.halfZ > 0) {
      const yaw = obs.rotY ?? 0;
      const c = Math.cos(yaw);
      const s = Math.sin(yaw);
      const dx = x - obs.x;
      const dz = z - obs.z;
      const lx = dx * c + dz * s;
      const lz = -dx * s + dz * c;
      const pad = agentRadius + extraMargin;
      return Math.abs(lx) < obs.halfX + pad && Math.abs(lz) < obs.halfZ + pad;
    }
    const clear = (obs.radius ?? 0.4) + agentRadius + extraMargin;
    const dx = x - obs.x;
    const dz = z - obs.z;
    return dx * dx + dz * dz < clear * clear;
  }

  function clearDynamicObstacles() {
    for (let idx = 0; idx < totalCells; idx++) {
      if (dynamicMask[idx]) {
        grid[idx] = staticGrid[idx];
        dynamicMask[idx] = 0;
      }
    }
    walkableCells = staticCounts.walkable;
    scrambleCells = staticCounts.scramble;
    steepCells = staticCounts.steep;
    obstacleCells = staticCounts.obstacle;
    dynamicObstacles = [];
  }

  function setDynamicObstacles(nextList = []) {
    clearDynamicObstacles();
    if (!Array.isArray(nextList) || nextList.length === 0) return;
    dynamicObstacles = nextList.map((o) => ({
      id: o.id,
      x: o.x,
      z: o.z,
      radius: o.radius ?? 0.5,
      halfX: o.halfX ?? 0,
      halfZ: o.halfZ ?? 0,
      rotY: o.rotY ?? 0,
    }));

    for (let oi = 0; oi < dynamicObstacles.length; oi++) {
      const obs = dynamicObstacles[oi];
      const boundR = Math.max(obs.radius, Math.hypot(obs.halfX, obs.halfZ)) + agentRadius + cellHalfDiag * 0.6;
      const minIx = Math.max(0, Math.floor((obs.x - boundR + halfWorld) / cellSize));
      const maxIx = Math.min(cols - 1, Math.floor((obs.x + boundR + halfWorld) / cellSize));
      const minIz = Math.max(0, Math.floor((obs.z - boundR + halfWorld) / cellSize));
      const maxIz = Math.min(rows - 1, Math.floor((obs.z + boundR + halfWorld) / cellSize));

      for (let iz = minIz; iz <= maxIz; iz++) {
        const cz = -halfWorld + (iz + 0.5) * cellSize;
        for (let ix = minIx; ix <= maxIx; ix++) {
          const cx = -halfWorld + (ix + 0.5) * cellSize;
          if (!pointInsideDynamicObstacle(cx, cz, obs, cellHalfDiag * 0.6)) continue;
          const idx = iz * cols + ix;
          const prev = grid[idx];
          if (prev === CELL_WALKABLE) {
            grid[idx] = CELL_OBSTACLE;
            dynamicMask[idx] = 1;
            walkableCells--;
            obstacleCells++;
          } else if (prev === CELL_SCRAMBLE) {
            grid[idx] = CELL_OBSTACLE;
            dynamicMask[idx] = 1;
            scrambleCells--;
            obstacleCells++;
          } else if (prev === CELL_TOO_STEEP) {
            grid[idx] = CELL_OBSTACLE;
            dynamicMask[idx] = 1;
            steepCells--;
            obstacleCells++;
          }
        }
      }
    }
  }

  function inBoundsWorld(x, z) {
    return x >= -halfWorld && x < halfWorld && z >= -halfWorld && z < halfWorld;
  }

  function worldToGrid(x, z) {
    const ix = Math.floor((x + halfWorld) / cellSize);
    const iz = Math.floor((z + halfWorld) / cellSize);
    if (ix < 0 || ix >= cols || iz < 0 || iz >= rows) {
      return null;
    }
    return { ix, iz, idx: iz * cols + ix };
  }

  function gridToWorld(ix, iz) {
    return {
      x: -halfWorld + (ix + 0.5) * cellSize,
      z: -halfWorld + (iz + 0.5) * cellSize,
    };
  }

  function isCellTraversable(cellType, allowScramble = false) {
    return cellType === CELL_WALKABLE || (allowScramble && cellType === CELL_SCRAMBLE);
  }

  function isPointStrictlyWalkable(x, z, allowScramble = false, opts = {}) {
    if (!inBoundsWorld(x, z)) return false;
    if (terrain.sampleHeight(x, z) < waterThreshold) return false;
    const limitDeg = allowScramble ? maxScrambleSlopeDeg : maxSlopeDeg;
    if (terrain.slopeDegreesAt(x, z) > limitDeg) return false;
    for (let i = 0; i < obstacles.length; i++) {
      const obs = obstacles[i];
      const clear = (obs.radius ?? 0) + agentRadius;
      const dx = x - obs.x;
      const dz = z - obs.z;
      if (dx * dx + dz * dz < clear * clear) {
        return false;
      }
    }
    if (!opts.ignoreDynamic) {
      for (let i = 0; i < dynamicObstacles.length; i++) {
        if (pointInsideDynamicObstacle(x, z, dynamicObstacles[i], 0)) {
          return false;
        }
      }
    }
    return true;
  }

  function isWalkable(x, z) {
    const cell = worldToGrid(x, z);
    if (!cell) return false;
    if (grid[cell.idx] !== CELL_WALKABLE) return false;
    return isPointStrictlyWalkable(x, z, false);
  }

  function isTraversable(x, z, opts = {}) {
    const allowScramble = Boolean(opts.allowScramble);
    const ignoreDynamic = Boolean(opts.ignoreDynamic);
    const cell = worldToGrid(x, z);
    if (!cell) return false;
    const activeGrid = ignoreDynamic ? staticGrid : grid;
    if (!isCellTraversable(activeGrid[cell.idx], allowScramble)) return false;
    return isPointStrictlyWalkable(x, z, allowScramble, { ignoreDynamic });
  }

  function getCellType(x, z) {
    const cell = worldToGrid(x, z);
    if (!cell) return CELL_WATER;
    return grid[cell.idx];
  }

  function getHeightAt(x, z) {
    const cell = worldToGrid(x, z);
    if (!cell) return terrain.sampleHeight(x, z);
    return cellHeights[cell.idx];
  }

  function hasLineOfWalk(a, b, opts = {}) {
    const allowScramble = Boolean(opts.allowScramble);
    const ignoreDynamic = Boolean(opts.ignoreDynamic);
    const activeGrid = ignoreDynamic ? staticGrid : grid;
    const dx = b.x - a.x;
    const dz = b.z - a.z;
    const dist = Math.hypot(dx, dz);
    if (dist < 1e-5) return isTraversable(a.x, a.z, { allowScramble, ignoreDynamic });

    // 1. Exact supercover grid traversal: every grid cell touched by segment a->b must be traversable
    const gx0 = (a.x + halfWorld) / cellSize;
    const gz0 = (a.z + halfWorld) / cellSize;
    const gx1 = (b.x + halfWorld) / cellSize;
    const gz1 = (b.z + halfWorld) / cellSize;

    let ix = Math.floor(gx0);
    let iz = Math.floor(gz0);
    const endIx = Math.floor(gx1);
    const endIz = Math.floor(gz1);

    if (ix < 0 || ix >= cols || iz < 0 || iz >= rows) return false;
    if (endIx < 0 || endIx >= cols || endIz < 0 || endIz >= rows) return false;
    if (!isCellTraversable(activeGrid[iz * cols + ix], allowScramble)) return false;

    const gdx = gx1 - gx0;
    const gdz = gz1 - gz0;
    const stepX = gdx > 0 ? 1 : gdx < 0 ? -1 : 0;
    const stepZ = gdz > 0 ? 1 : gdz < 0 ? -1 : 0;

    const tDeltaX = stepX !== 0 ? Math.abs(1 / gdx) : Infinity;
    const tDeltaZ = stepZ !== 0 ? Math.abs(1 / gdz) : Infinity;

    let tMaxX =
      stepX > 0
        ? (ix + 1 - gx0) * tDeltaX
        : stepX < 0
          ? (gx0 - ix) * tDeltaX
          : Infinity;
    let tMaxZ =
      stepZ > 0
        ? (iz + 1 - gz0) * tDeltaZ
        : stepZ < 0
          ? (gz0 - iz) * tDeltaZ
          : Infinity;

    const maxIter = Math.abs(endIx - ix) + Math.abs(endIz - iz) + 4;
    for (let iter = 0; iter < maxIter && (ix !== endIx || iz !== endIz); iter++) {
      if (Math.abs(tMaxX - tMaxZ) < 1e-6) {
        // Passes right through a grid corner: check both orthogonal neighbors (no corner cutting)
        const n1x = ix + stepX;
        const n1z = iz;
        const n2x = ix;
        const n2z = iz + stepZ;
        if (
          n1x < 0 || n1x >= cols || n1z < 0 || n1z >= rows ||
          n2x < 0 || n2x >= cols || n2z < 0 || n2z >= rows
        ) {
          return false;
        }
        if (
          !isCellTraversable(activeGrid[n1z * cols + n1x], allowScramble) ||
          !isCellTraversable(activeGrid[n2z * cols + n2x], allowScramble)
        ) {
          return false;
        }
        ix += stepX;
        iz += stepZ;
        tMaxX += tDeltaX;
        tMaxZ += tDeltaZ;
      } else if (tMaxX < tMaxZ) {
        ix += stepX;
        tMaxX += tDeltaX;
      } else {
        iz += stepZ;
        tMaxZ += tDeltaZ;
      }

      if (ix < 0 || ix >= cols || iz < 0 || iz >= rows) return false;
      if (!isCellTraversable(activeGrid[iz * cols + ix], allowScramble)) return false;
    }

    // 2. Dense continuous walkability check along segment
    const stepDist = 0.07;
    const steps = Math.max(2, Math.ceil(dist / stepDist));
    for (let s = 0; s <= steps; s++) {
      const t = s / steps;
      const px = a.x + dx * t;
      const pz = a.z + dz * t;
      if (!isTraversable(px, pz, { allowScramble, ignoreDynamic })) {
        return false;
      }
    }
    return true;
  }

  function smoothPath(rawPoints, opts = {}) {
    if (rawPoints.length <= 2) {
      return rawPoints;
    }
    const smoothed = [rawPoints[0]];
    let anchorIdx = 0;
    while (anchorIdx < rawPoints.length - 1) {
      let farthest = anchorIdx + 1;
      for (let candidate = rawPoints.length - 1; candidate > anchorIdx + 1; candidate--) {
        if (hasLineOfWalk(rawPoints[anchorIdx], rawPoints[candidate], opts)) {
          farthest = candidate;
          break;
        }
      }
      smoothed.push(rawPoints[farthest]);
      anchorIdx = farthest;
    }
    return smoothed;
  }

  // Reusable A* scratch buffers
  const gScore = new Float32Array(totalCells);
  const cameFrom = new Int32Array(totalCells);
  const closed = new Uint8Array(totalCells);
  const openSet = new MinHeap(totalCells);

  function findPath(start, goal, pathOptions = {}) {
    if (!start || !goal) return null;
    const allowScramble = Boolean(pathOptions.allowScramble);
    const ignoreDynamic = Boolean(pathOptions.ignoreDynamic);
    const activeGrid = ignoreDynamic ? staticGrid : grid;
    if (!isTraversable(start.x, start.z, { allowScramble, ignoreDynamic }) || !isTraversable(goal.x, goal.z, { allowScramble, ignoreDynamic })) {
      return null;
    }

    const sCell = worldToGrid(start.x, start.z);
    const gCell = worldToGrid(goal.x, goal.z);
    if (!sCell || !gCell) return null;

    if (sCell.idx === gCell.idx) {
      const direct = [
        { x: start.x, z: start.z },
        { x: goal.x, z: goal.z },
      ];
      return hasLineOfWalk(direct[0], direct[1], { allowScramble, ignoreDynamic }) ? direct : null;
    }

    const slopeWeight = pathOptions.slopeWeight ?? 2.6;
    const scramblePenalty = pathOptions.scramblePenalty ?? SCRAMBLE_COST_MULT;
    const smooth = pathOptions.smooth !== false;

    gScore.fill(Infinity);
    cameFrom.fill(-1);
    closed.fill(0);
    openSet.clear();

    gScore[sCell.idx] = 0;
    const startH = Math.hypot(gCell.ix - sCell.ix, gCell.iz - sCell.iz) * cellSize;
    openSet.push(sCell.idx, startH);

    let found = false;
    while (openSet.size > 0) {
      const currentIdx = openSet.pop();
      if (closed[currentIdx]) continue;
      if (currentIdx === gCell.idx) {
        found = true;
        break;
      }
      closed[currentIdx] = 1;

      const cx = currentIdx % cols;
      const cz = (currentIdx - cx) / cols;
      const baseG = gScore[currentIdx];

      for (let ni = 0; ni < 8; ni++) {
        const nb = NEIGHBORS_8[ni];
        const nx = cx + nb.dx;
        const nz = cz + nb.dz;
        if (nx < 0 || nx >= cols || nz < 0 || nz >= rows) continue;

        const nIdx = nz * cols + nx;
        if (closed[nIdx] || !isCellTraversable(activeGrid[nIdx], allowScramble)) continue;

        // Prevent diagonal corner cutting across unwalkable cardinal neighbours
        if (nb.dx !== 0 && nb.dz !== 0) {
          const adj1 = cz * cols + nx;
          const adj2 = nz * cols + cx;
          if (!isCellTraversable(activeGrid[adj1], allowScramble) || !isCellTraversable(activeGrid[adj2], allowScramble)) {
            continue;
          }
        }

        const isScrambleCell = activeGrid[nIdx] === CELL_SCRAMBLE;
        const slopeNorm = Math.min(1.4, cellSlopes[nIdx] / maxSlopeDeg);
        const slopePenalty = 1.0 + slopeWeight * slopeNorm * slopeNorm;
        const stepMult = isScrambleCell ? Math.max(slopePenalty, scramblePenalty) : slopePenalty;
        const stepCost = nb.cost * cellSize * stepMult;
        const tentativeG = baseG + stepCost;

        if (tentativeG < gScore[nIdx]) {
          gScore[nIdx] = tentativeG;
          cameFrom[nIdx] = currentIdx;
          const hCost = Math.hypot(gCell.ix - nx, gCell.iz - nz) * cellSize;
          openSet.push(nIdx, tentativeG + hCost);
        }
      }
    }

    if (!found) return null;

    const cellChain = [];
    let cur = gCell.idx;
    while (cur !== -1) {
      const ix = cur % cols;
      const iz = (cur - ix) / cols;
      cellChain.push(gridToWorld(ix, iz));
      if (cur === sCell.idx) break;
      cur = cameFrom[cur];
    }
    cellChain.reverse();

    const rawWaypoints = [{ x: start.x, z: start.z }];
    for (let i = 1; i < cellChain.length - 1; i++) {
      rawWaypoints.push(cellChain[i]);
    }
    rawWaypoints.push({ x: goal.x, z: goal.z });

    const finalPath = smooth ? smoothPath(rawWaypoints, { allowScramble, ignoreDynamic }) : rawWaypoints;

    // Guarantee exact endpoints and clean segments
    if (finalPath.length === 1) {
      finalPath.push({ x: goal.x, z: goal.z });
    }
    return finalPath;
  }

  function findNearestWalkable(x, z, maxRadiusMeters = 32, opts = {}) {
    const allowScramble = Boolean(opts.allowScramble);
    const ignoreDynamic = Boolean(opts.ignoreDynamic);
    const activeGrid = ignoreDynamic ? staticGrid : grid;
    if (isTraversable(x, z, { allowScramble, ignoreDynamic })) return { x, z };
    const origin = worldToGrid(x, z);
    const ox = origin ? origin.ix : Math.floor(cols / 2);
    const oz = origin ? origin.iz : Math.floor(rows / 2);
    const maxSteps = Math.ceil(maxRadiusMeters / cellSize);

    for (let r = 1; r <= maxSteps; r++) {
      let bestDistSq = Infinity;
      let bestPt = null;
      for (let dz = -r; dz <= r; dz++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.abs(dx) !== r && Math.abs(dz) !== r) continue;
          const ix = ox + dx;
          const iz = oz + dz;
          if (ix < 0 || ix >= cols || iz < 0 || iz >= rows) continue;
          const idx = iz * cols + ix;
          if (!isCellTraversable(activeGrid[idx], allowScramble)) continue;
          const pt = gridToWorld(ix, iz);
          if (!isPointStrictlyWalkable(pt.x, pt.z, allowScramble, { ignoreDynamic })) continue;
          const dSq = (pt.x - x) * (pt.x - x) + (pt.z - z) * (pt.z - z);
          if (dSq < bestDistSq) {
            bestDistSq = dSq;
            bestPt = pt;
          }
        }
      }
      if (bestPt) return bestPt;
    }
    return null;
  }

  function reachableRegion(from, opts = {}) {
    const allowScramble = Boolean(opts.allowScramble);
    const visited = new Uint8Array(totalCells);
    if (!from || !isTraversable(from.x, from.z, { allowScramble })) {
      return {
        count: 0,
        cells: visited,
        fractionOfWalkable: 0,
        fractionOfLand: 0,
      };
    }

    const startCell = worldToGrid(from.x, from.z);
    if (!startCell) {
      return {
        count: 0,
        cells: visited,
        fractionOfWalkable: 0,
        fractionOfLand: 0,
      };
    }

    const queue = new Int32Array(totalCells);
    let head = 0;
    let tail = 0;
    queue[tail++] = startCell.idx;
    visited[startCell.idx] = 1;
    let count = 1;

    while (head < tail) {
      const currentIdx = queue[head++];
      const cx = currentIdx % cols;
      const cz = (currentIdx - cx) / cols;

      for (let ni = 0; ni < 8; ni++) {
        const nb = NEIGHBORS_8[ni];
        const nx = cx + nb.dx;
        const nz = cz + nb.dz;
        if (nx < 0 || nx >= cols || nz < 0 || nz >= rows) continue;
        const nIdx = nz * cols + nx;
        if (visited[nIdx] || !isCellTraversable(grid[nIdx], allowScramble)) continue;

        if (nb.dx !== 0 && nb.dz !== 0) {
          const adj1 = cz * cols + nx;
          const adj2 = nz * cols + cx;
          if (!isCellTraversable(grid[adj1], allowScramble) || !isCellTraversable(grid[adj2], allowScramble)) {
            continue;
          }
        }

        visited[nIdx] = 1;
        queue[tail++] = nIdx;
        count++;
      }
    }

    const totalTraversable = allowScramble ? walkableCells + scrambleCells : walkableCells;
    const landCells = walkableCells + scrambleCells + steepCells + obstacleCells;
    return {
      count,
      cells: visited,
      fractionOfWalkable: totalTraversable > 0 ? count / totalTraversable : 0,
      fractionOfLand: landCells > 0 ? count / landCells : 0,
    };
  }

  function randomReachablePoint(rng, opts = {}) {
    const from = opts.from;
    const minDist = opts.minDist ?? 0;
    const maxDist = opts.maxDist ?? Infinity;
    const allowScramble = Boolean(opts.allowScramble);
    const region = opts.region ?? reachableRegion(from, { allowScramble });
    if (region.count === 0) return null;

    const minSq = minDist * minDist;
    const maxSq = Number.isFinite(maxDist) ? maxDist * maxDist : Infinity;

    const candidates = [];
    for (let idx = 0; idx < totalCells; idx++) {
      if (!region.cells[idx]) continue;
      const ix = idx % cols;
      const iz = (idx - ix) / cols;
      const pt = gridToWorld(ix, iz);
      const dx = pt.x - from.x;
      const dz = pt.z - from.z;
      const dSq = dx * dx + dz * dz;
      if (dSq >= minSq && dSq <= maxSq && isPointStrictlyWalkable(pt.x, pt.z, allowScramble)) {
        candidates.push(pt);
      }
    }

    if (candidates.length === 0) return null;
    const pick = Math.floor(rng() * candidates.length);
    return candidates[pick];
  }

  function findSummits(from, opts = {}) {
    const allowScramble = opts.allowScramble !== false;
    const minSeparation = opts.minSeparation ?? 25;
    const minHeight = opts.minHeight ?? 6.0;
    const maxSummits = opts.maxSummits ?? 12;
    const regionStd = reachableRegion(from, { allowScramble: false });
    const regionScramble = allowScramble ? reachableRegion(from, { allowScramble: true }) : regionStd;

    const neighborhood = Math.max(4, Math.round(3.0 / cellSize));
    const localMax = [];

    for (let iz = neighborhood; iz < rows - neighborhood; iz += 2) {
      for (let ix = neighborhood; ix < cols - neighborhood; ix += 2) {
        const idx = iz * cols + ix;
        if (!regionScramble.cells[idx]) continue;
        const h = cellHeights[idx];
        if (h < minHeight) continue;
        const pt = gridToWorld(ix, iz);
        if (!isPointStrictlyWalkable(pt.x, pt.z, allowScramble)) continue;

        let isPeak = true;
        for (let dz = -neighborhood; dz <= neighborhood && isPeak; dz += 2) {
          for (let dx = -neighborhood; dx <= neighborhood; dx += 2) {
            if (dx === 0 && dz === 0) continue;
            if (cellHeights[(iz + dz) * cols + (ix + dx)] > h + 0.02) {
              isPeak = false;
              break;
            }
          }
        }
        if (isPeak) {
          localMax.push({
            x: pt.x,
            z: pt.z,
            height: h,
            slope: cellSlopes[idx],
            requiresScramble: !regionStd.cells[idx],
          });
        }
      }
    }

    localMax.sort((a, b) => b.height - a.height);
    const chosen = [];
    const sepSq = minSeparation * minSeparation;
    for (const c of localMax) {
      let tooClose = false;
      for (const s of chosen) {
        const dSq = (c.x - s.x) * (c.x - s.x) + (c.z - s.z) * (c.z - s.z);
        if (dSq < sepSq) {
          tooClose = true;
          break;
        }
      }
      if (!tooClose) {
        chosen.push({
          id: `summit-${chosen.length}`,
          ...c,
        });
        if (chosen.length >= maxSummits) break;
      }
    }
    return chosen;
  }

  function getStats(centerRef = { x: 0, z: 0 }) {
    const landCells = walkableCells + scrambleCells + steepCells + obstacleCells;
    const startSeed = findNearestWalkable(centerRef.x, centerRef.z, 40);
    const region = startSeed ? reachableRegion(startSeed, { allowScramble: false }) : { count: 0, fractionOfWalkable: 0 };
    const regionScramble = startSeed
      ? reachableRegion(startSeed, { allowScramble: true })
      : { count: 0, fractionOfWalkable: 0 };
    const walkableWithScramble = walkableCells + scrambleCells;
    const expansionPct = walkableCells > 0 ? ((walkableWithScramble - walkableCells) / walkableCells) * 100 : 0;

    return {
      cellSize,
      cols,
      rows,
      totalCells,
      walkableCells,
      scrambleCells,
      walkableWithScramble,
      expansionPct: Number(expansionPct.toFixed(2)),
      waterCells,
      steepCells,
      obstacleCells,
      landCells,
      walkableFraction: totalCells > 0 ? walkableCells / totalCells : 0,
      walkableLandFraction: landCells > 0 ? walkableCells / landCells : 0,
      scrambleLandFraction: landCells > 0 ? walkableWithScramble / landCells : 0,
      reachableCells: region.count,
      reachableFractionFromCenter: region.fractionOfWalkable,
      scrambleReachableCells: regionScramble.count,
      scrambleReachableFractionFromCenter: regionScramble.fractionOfWalkable,
      maxSlopeDegrees: maxSlopeDeg,
      maxScrambleSlopeDegrees: maxScrambleSlopeDeg,
      minHeightAboveWater: MIN_HEIGHT_ABOVE_WATER,
      agentRadius,
    };
  }

  function doesPathIntersectDynamicObstacles(path, startIndex = 0, opts = {}) {
    if (!path || path.length < 2 || dynamicObstacles.length === 0) return false;
    const from = Math.max(0, Math.min(path.length - 2, startIndex));
    for (let i = from; i < path.length - 1; i++) {
      if (!hasLineOfWalk(path[i], path[i + 1], opts)) {
        return true;
      }
    }
    return false;
  }

  return {
    cellSize,
    cols,
    rows,
    totalCells,
    worldSize,
    grid,
    dynamicMask,
    cellHeights,
    cellSlopes,
    maxSlopeDegrees: maxSlopeDeg,
    maxScrambleSlopeDegrees: maxScrambleSlopeDeg,
    minHeightAboveWater: MIN_HEIGHT_ABOVE_WATER,
    agentRadius,
    worldToGrid,
    gridToWorld,
    isWalkable,
    isTraversable,
    isPointStrictlyWalkable,
    getCellType,
    getHeightAt,
    hasLineOfWalk,
    findPath,
    findNearestWalkable,
    reachableRegion,
    randomReachablePoint,
    findSummits,
    updateTerrainRegion,
    setDynamicObstacles,
    clearDynamicObstacles,
    getDynamicObstacles: () => dynamicObstacles.map((o) => ({ ...o })),
    doesPathIntersectDynamicObstacles,
    getStats,
  };
}
