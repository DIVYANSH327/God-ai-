import type {
  BoundingBox,
  ObstacleLocationRecord,
  ObjectRelationship,
  Point2D,
  RobotTargetPathAnalysis,
  SceneDensity,
  SceneDifficulty,
  SceneDifficultyMode,
  SceneGenerationConfig,
  WarehouseObject,
  WarehouseObjectType,
  WarehouseSceneMetadata,
} from './types.ts';

export const DEFAULT_SCENE_WIDTH = 800;
export const DEFAULT_SCENE_HEIGHT = 600;
export const DEFAULT_PIXELS_PER_METER = 40;
export const DEFAULT_BASE_SEED = 20261206;
export const DEFAULT_DIFFICULTY_MODE: SceneDifficultyMode = 'mixed';
export const DEFAULT_DENSITY: SceneDensity = 'standard';

// Ambiguity thresholds shared with the independent oracle and validator
export const PATH_CLEARANCE_DEADZONE_LOW_OFFSET = 8;
export const PATH_CLEARANCE_DEADZONE_HIGH_OFFSET = 14;
export const SAFETY_ZONE_BOUNDARY_MARGIN_PX = 6;

/**
 * Deterministic Mulberry32 PRNG — guarantees identical scenes and metadata
 * across OS, Node.js versions, and browser runtimes for any fixed integer seed.
 */
export function createSeededRng(seed: number): () => number {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  const safeMax = Math.max(min, max);
  return min + Math.floor(rng() * (safeMax - min + 1));
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function makeBBoxFromCenter(
  centerX: number,
  centerY: number,
  width: number,
  height: number
): BoundingBox {
  const xMin = Math.round(centerX - width / 2);
  const yMin = Math.round(centerY - height / 2);
  const xMax = xMin + Math.round(width);
  const yMax = yMin + Math.round(height);
  return {
    x: xMin,
    y: yMin,
    width: xMax - xMin,
    height: yMax - yMin,
    xMin,
    yMin,
    xMax,
    yMax,
  };
}

export function boxesOverlap(a: BoundingBox, b: BoundingBox, padding = 0): boolean {
  return !(
    a.xMax + padding <= b.xMin ||
    b.xMax + padding <= a.xMin ||
    a.yMax + padding <= b.yMin ||
    b.yMax + padding <= a.yMin
  );
}

export function pointInsideBox(p: Point2D, box: BoundingBox): boolean {
  return p.x >= box.xMin && p.x <= box.xMax && p.y >= box.yMin && p.y <= box.yMax;
}

/**
 * Returns true when `inner` is completely contained inside `outer` with at least `insetPx` margin.
 */
export function boxFullyInsideBox(inner: BoundingBox, outer: BoundingBox, insetPx = 0): boolean {
  return (
    inner.xMin >= outer.xMin + insetPx &&
    inner.xMax <= outer.xMax - insetPx &&
    inner.yMin >= outer.yMin + insetPx &&
    inner.yMax <= outer.yMax - insetPx
  );
}

/**
 * Returns true when `inner` straddles or grazes `zone` boundary (neither clearly inside nor clearly outside).
 */
export function boxStraddlesZoneBoundary(
  inner: BoundingBox,
  zone: BoundingBox,
  marginPx = SAFETY_ZONE_BOUNDARY_MARGIN_PX
): boolean {
  const clearlyInside = boxFullyInsideBox(inner, zone, marginPx);
  const clearlyOutside = !boxesOverlap(inner, zone, marginPx);
  return !clearlyInside && !clearlyOutside;
}

/**
 * Exact minimum Euclidean distance from line segment AB to an axis-aligned bounding box.
 * Returns 0 if the segment intersects or lies inside the box.
 */
export function segmentToBoxDistance(a: Point2D, b: Point2D, box: BoundingBox): number {
  if (segmentIntersectsBox(a, b, box)) {
    return 0;
  }

  const distPointToBox = (p: Point2D): number => {
    const dx = Math.max(box.xMin - p.x, 0, p.x - box.xMax);
    const dy = Math.max(box.yMin - p.y, 0, p.y - box.yMax);
    return Math.hypot(dx, dy);
  };

  const distPointToSegment = (p: Point2D): number => {
    const abx = b.x - a.x;
    const aby = b.y - a.y;
    const lenSq = abx * abx + aby * aby;
    if (lenSq === 0) return Math.hypot(p.x - a.x, p.y - a.y);
    const t = Math.max(0, Math.min(1, ((p.x - a.x) * abx + (p.y - a.y) * aby) / lenSq));
    const projX = a.x + t * abx;
    const projY = a.y + t * aby;
    return Math.hypot(p.x - projX, p.y - projY);
  };

  const corners: Point2D[] = [
    { x: box.xMin, y: box.yMin },
    { x: box.xMax, y: box.yMin },
    { x: box.xMin, y: box.yMax },
    { x: box.xMax, y: box.yMax },
  ];

  let minDist = Math.min(distPointToBox(a), distPointToBox(b));
  for (const c of corners) {
    minDist = Math.min(minDist, distPointToSegment(c));
  }
  return round2(minDist);
}

/**
 * Exact Liang-Barsky line-segment vs AABB intersection test.
 */
export function segmentIntersectsBox(a: Point2D, b: Point2D, box: BoundingBox): boolean {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x - box.xMin, box.xMax - a.x, a.y - box.yMin, box.yMax - a.y];

  let t0 = 0;
  let t1 = 1;

  for (let i = 0; i < 4; i++) {
    if (p[i] === 0) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

export function computeRobotTargetPathAnalysis(
  robot: WarehouseObject,
  target: WarehouseObject,
  solidObjects: WarehouseObject[],
  pixelsPerMeter = DEFAULT_PIXELS_PER_METER
): RobotTargetPathAnalysis {
  const directDistancePx = round2(
    Math.hypot(target.center.x - robot.center.x, target.center.y - robot.center.y)
  );
  const directDistanceMeters = round2(directDistancePx / pixelsPerMeter);
  const robotRadiusPx = round1(Math.max(robot.size.width, robot.size.height) / 2);

  const blockers: string[] = [];
  let minClearancePx = Number.POSITIVE_INFINITY;

  for (const obj of solidObjects) {
    if (obj.id === robot.id || obj.id === target.id) continue;
    if (obj.type === 'safety_zone') continue;
    const dist = segmentToBoxDistance(robot.center, target.center, obj.bbox);
    if (dist < minClearancePx) {
      minClearancePx = dist;
    }
    if (dist < robotRadiusPx) {
      blockers.push(obj.id);
    }
  }

  if (!Number.isFinite(minClearancePx)) {
    minClearancePx = 999;
  }

  const ambiguousBorderline =
    minClearancePx >= robotRadiusPx - PATH_CLEARANCE_DEADZONE_LOW_OFFSET &&
    minClearancePx <= robotRadiusPx + PATH_CLEARANCE_DEADZONE_HIGH_OFFSET;

  return {
    robotId: robot.id,
    targetId: target.id,
    directDistancePx,
    directDistanceMeters,
    robotRadiusPx,
    status: blockers.length > 0 ? 'blocked' : 'clear',
    blockingObstacleIds: blockers.sort(),
    minClearancePx: round2(minClearancePx),
    ambiguousBorderline,
  };
}

interface DifficultySpec {
  robots: [number, number];
  targets: [number, number];
  boxes: [number, number];
  shelves: [number, number];
  barriers: [number, number];
  obstacles: [number, number];
  safetyZones: [number, number];
  minPaddingPx: number;
}

const DIFFICULTY_SPECS: Record<SceneDifficulty, DifficultySpec> = {
  easy: {
    robots: [1, 1],
    targets: [1, 1],
    boxes: [2, 3],
    shelves: [1, 2],
    barriers: [1, 1],
    obstacles: [1, 2],
    safetyZones: [1, 1],
    minPaddingPx: 26,
  },
  medium: {
    robots: [1, 2],
    targets: [1, 1],
    boxes: [3, 4],
    shelves: [2, 2],
    barriers: [1, 2],
    obstacles: [2, 3],
    safetyZones: [1, 2],
    minPaddingPx: 20,
  },
  hard: {
    robots: [2, 2],
    targets: [1, 2],
    boxes: [4, 5],
    shelves: [2, 3],
    barriers: [2, 2],
    obstacles: [2, 4],
    safetyZones: [2, 2],
    minPaddingPx: 16,
  },
};

function applyDensityToSpec(base: DifficultySpec, density: SceneDensity): DifficultySpec {
  if (density === 'standard') return base;
  if (density === 'sparse') {
    return {
      robots: base.robots,
      targets: base.targets,
      boxes: [Math.max(2, base.boxes[0] - 1), Math.max(2, base.boxes[1] - 1)],
      shelves: [1, Math.max(1, base.shelves[1] - 1)],
      barriers: [1, 1],
      obstacles: [1, Math.max(1, base.obstacles[1] - 1)],
      safetyZones: [1, 1],
      minPaddingPx: base.minPaddingPx + 6,
    };
  }
  // dense
  return {
    robots: base.robots,
    targets: base.targets,
    boxes: [base.boxes[0] + 1, base.boxes[1] + 2],
    shelves: [base.shelves[0], base.shelves[1] + 1],
    barriers: [base.barriers[0], base.barriers[1] + 1],
    obstacles: [base.obstacles[0] + 1, base.obstacles[1] + 1],
    safetyZones: base.safetyZones,
    minPaddingPx: Math.max(12, base.minPaddingPx - 4),
  };
}

const OBJECT_COLOR_NAMES: Record<WarehouseObjectType, string> = {
  mobile_robot: 'cyan',
  box: 'amber',
  shelf: 'steel-blue',
  barrier: 'yellow-black',
  target_object: 'magenta',
  safety_zone: 'emerald',
  obstacle: 'red-orange',
};

const OBJECT_PREFIX: Record<WarehouseObjectType, string> = {
  mobile_robot: 'R',
  box: 'B',
  shelf: 'S',
  barrier: 'BR',
  target_object: 'T',
  safety_zone: 'SZ',
  obstacle: 'OB',
};

const OBJECT_DISPLAY_LABEL: Record<WarehouseObjectType, string> = {
  mobile_robot: 'Mobile Robot',
  box: 'Warehouse Box',
  shelf: 'Storage Shelf',
  barrier: 'Safety Barrier',
  target_object: 'Target Beacon',
  safety_zone: 'Safety Zone',
  obstacle: 'Hazard Obstacle',
};

export interface GenerateSceneOptions {
  seed: number;
  sceneIndex?: number;
  difficulty?: SceneDifficulty;
  density?: SceneDensity;
  width?: number;
  height?: number;
  pixelsPerMeter?: number;
}

export function resolveSceneGenerationConfig(
  partial: Partial<SceneGenerationConfig> = {}
): SceneGenerationConfig {
  const baseSeed =
    typeof partial.baseSeed === 'number' && Number.isFinite(partial.baseSeed) && partial.baseSeed > 0
      ? Math.floor(partial.baseSeed) >>> 0
      : DEFAULT_BASE_SEED;
  const sceneCount = Math.max(1, Math.min(40, Math.floor(partial.sceneCount ?? 24)));
  const difficultyMode: SceneDifficultyMode =
    partial.difficultyMode === 'easy' ||
    partial.difficultyMode === 'medium' ||
    partial.difficultyMode === 'hard' ||
    partial.difficultyMode === 'mixed'
      ? partial.difficultyMode
      : DEFAULT_DIFFICULTY_MODE;
  const density: SceneDensity =
    partial.density === 'sparse' || partial.density === 'standard' || partial.density === 'dense'
      ? partial.density
      : DEFAULT_DENSITY;
  const width = Math.max(640, Math.min(1280, Math.floor(partial.width ?? DEFAULT_SCENE_WIDTH)));
  const height = Math.max(480, Math.min(960, Math.floor(partial.height ?? DEFAULT_SCENE_HEIGHT)));
  const pixelsPerMeter = Math.max(
    20,
    Math.min(80, Math.floor(partial.pixelsPerMeter ?? DEFAULT_PIXELS_PER_METER))
  );

  return {
    baseSeed,
    sceneCount,
    difficultyMode,
    density,
    width,
    height,
    pixelsPerMeter,
  };
}

export function generateWarehouseScene(options: GenerateSceneOptions): WarehouseSceneMetadata {
  const width = options.width ?? DEFAULT_SCENE_WIDTH;
  const height = options.height ?? DEFAULT_SCENE_HEIGHT;
  const pixelsPerMeter = options.pixelsPerMeter ?? DEFAULT_PIXELS_PER_METER;
  const sceneIndex = options.sceneIndex ?? 1;
  const difficulty: SceneDifficulty =
    options.difficulty ??
    (sceneIndex % 3 === 1 ? 'easy' : sceneIndex % 3 === 2 ? 'medium' : 'hard');
  const density: SceneDensity = options.density ?? DEFAULT_DENSITY;

  const rng = createSeededRng(options.seed);
  const spec = applyDensityToSpec(DIFFICULTY_SPECS[difficulty], density);

  const marginLeft = 56;
  const marginRight = 56;
  const marginTop = 64;
  const marginBottom = 72;

  const objects: WarehouseObject[] = [];
  const solidObjects: WarehouseObject[] = [];
  const safetyZones: WarehouseObject[] = [];

  const typeCounts: Record<WarehouseObjectType, number> = {
    mobile_robot: 0,
    box: 0,
    shelf: 0,
    barrier: 0,
    target_object: 0,
    safety_zone: 0,
    obstacle: 0,
  };

  const nextId = (type: WarehouseObjectType): string => {
    typeCounts[type] += 1;
    return `${OBJECT_PREFIX[type]}${typeCounts[type]}`;
  };

  // 1. Place Safety Zones first (non-blocking floor areas)
  const safetyZoneCount = randInt(rng, spec.safetyZones[0], spec.safetyZones[1]);
  for (let i = 0; i < safetyZoneCount; i++) {
    const zw = randInt(rng, 145, 200);
    const zh = randInt(rng, 115, 155);
    for (let attempt = 0; attempt < 80; attempt++) {
      const cx = randInt(rng, marginLeft + Math.ceil(zw / 2), width - marginRight - Math.ceil(zw / 2));
      const cy = randInt(rng, marginTop + Math.ceil(zh / 2), height - marginBottom - Math.ceil(zh / 2));
      const bbox = makeBBoxFromCenter(cx, cy, zw, zh);
      if (safetyZones.some((z) => boxesOverlap(z.bbox, bbox, 24))) continue;
      const obj: WarehouseObject = {
        id: nextId('safety_zone'),
        type: 'safety_zone',
        label: OBJECT_DISPLAY_LABEL.safety_zone,
        colorName: OBJECT_COLOR_NAMES.safety_zone,
        center: { x: Math.round((bbox.xMin + bbox.xMax) / 2), y: Math.round((bbox.yMin + bbox.yMax) / 2) },
        size: { width: bbox.width, height: bbox.height },
        bbox,
        inSafetyZoneIds: [],
      };
      safetyZones.push(obj);
      objects.push(obj);
      break;
    }
  }

  const tryPlaceSolid = (
    type: Exclude<WarehouseObjectType, 'safety_zone'>,
    w: number,
    h: number,
    customCandidates?: Point2D[],
    extraFilter?: (bbox: BoundingBox) => boolean
  ): WarehouseObject | null => {
    const halfW = Math.ceil(w / 2);
    const halfH = Math.ceil(h / 2);

    const checkAndCreate = (cx: number, cy: number): WarehouseObject | null => {
      if (
        cx - halfW < marginLeft ||
        cx + halfW > width - marginRight ||
        cy - halfH < marginTop ||
        cy + halfH > height - marginBottom
      ) {
        return null;
      }
      const bbox = makeBBoxFromCenter(cx, cy, w, h);
      if (solidObjects.some((other) => boxesOverlap(other.bbox, bbox, spec.minPaddingPx))) {
        return null;
      }
      if (extraFilter && !extraFilter(bbox)) {
        return null;
      }
      const center = {
        x: Math.round((bbox.xMin + bbox.xMax) / 2),
        y: Math.round((bbox.yMin + bbox.yMax) / 2),
      };
      const obj: WarehouseObject = {
        id: nextId(type),
        type,
        label: OBJECT_DISPLAY_LABEL[type],
        colorName: OBJECT_COLOR_NAMES[type],
        center,
        size: { width: bbox.width, height: bbox.height },
        bbox,
        ...(type === 'mobile_robot' ? { headingDeg: randInt(rng, 0, 359) } : {}),
        inSafetyZoneIds: safetyZones
          .filter((z) => boxFullyInsideBox(bbox, z.bbox, 0))
          .map((z) => z.id),
      };
      solidObjects.push(obj);
      objects.push(obj);
      return obj;
    };

    if (customCandidates) {
      for (const pt of customCandidates) {
        const placed = checkAndCreate(pt.x, pt.y);
        if (placed) return placed;
      }
    }

    for (let attempt = 0; attempt < 180; attempt++) {
      const cx = randInt(rng, marginLeft + halfW, width - marginRight - halfW);
      const cy = randInt(rng, marginTop + halfH, height - marginBottom - halfH);
      const placed = checkAndCreate(cx, cy);
      if (placed) return placed;
    }
    return null;
  };

  // 2. Place Mobile Robots (alternate R1 cleanly inside SZ1 on ~45% of scenes for balanced safe-zone reasoning)
  const robotCount = randInt(rng, spec.robots[0], spec.robots[1]);
  const primaryZone = safetyZones[0];
  const placePrimaryRobotInZone = Boolean(primaryZone) && sceneIndex % 2 === 0;

  for (let i = 0; i < robotCount; i++) {
    const rSize = randInt(rng, 40, 46);
    const customPts =
      i === 0 && placePrimaryRobotInZone && primaryZone
        ? [{ x: primaryZone.center.x, y: primaryZone.center.y }]
        : undefined;
    tryPlaceSolid('mobile_robot', rSize, rSize, customPts, (bbox) => {
      if (i === 0 && !placePrimaryRobotInZone && primaryZone) {
        // Keep R1 unambiguously outside SZ1 when it is not intentionally stationed inside SZ1
        if (boxesOverlap(bbox, primaryZone.bbox, SAFETY_ZONE_BOUNDARY_MARGIN_PX + 4)) {
          return false;
        }
        const cx = (bbox.xMin + bbox.xMax) / 2;
        return cx < width * 0.48 || cx > width * 0.56;
      }
      return true;
    });
  }

  // 3. Place Target Objects (ensure T1 is far enough from R1 >= 210px and off center axes >= 48px for clear quadrants)
  const primaryRobot = solidObjects.find((o) => o.type === 'mobile_robot');
  const targetCount = randInt(rng, spec.targets[0], spec.targets[1]);
  for (let i = 0; i < targetCount; i++) {
    const tSize = randInt(rng, 38, 44);
    tryPlaceSolid('target_object', tSize, tSize, undefined, (bbox) => {
      const cx = (bbox.xMin + bbox.xMax) / 2;
      const cy = (bbox.yMin + bbox.yMax) / 2;
      if (Math.abs(cx - width / 2) < 48 || Math.abs(cy - height / 2) < 48) {
        return false;
      }
      if (primaryRobot && i === 0) {
        const dist = Math.hypot(cx - primaryRobot.center.x, cy - primaryRobot.center.y);
        return dist >= 220;
      }
      return true;
    });
  }

  const primaryTarget = solidObjects.find((o) => o.type === 'target_object');
  const wantsBlockedPath = sceneIndex % 2 === 1;

  // 4. Deliberately control primary R1 -> T1 corridor so scenes have an unambiguous balanced mix of blocked & clear paths
  if (primaryRobot && primaryTarget && wantsBlockedPath) {
    const tFrac = 0.38 + rng() * 0.24;
    const bx = Math.round(primaryRobot.center.x + (primaryTarget.center.x - primaryRobot.center.x) * tFrac);
    const by = Math.round(primaryRobot.center.y + (primaryTarget.center.y - primaryRobot.center.y) * tFrac);
    const useBarrier = rng() > 0.55;
    if (useBarrier) {
      tryPlaceSolid('barrier', 74, 24, [{ x: bx, y: by }]);
    } else {
      tryPlaceSolid('obstacle', 38, 38, [{ x: bx, y: by }]);
    }
  }

  // Helper ensuring clear-path scenes keep a wide unambiguous corridor around R1 -> T1
  const corridorSafeFilter = (bbox: BoundingBox): boolean => {
    if (!primaryRobot || !primaryTarget) return true;
    const rRad = Math.max(primaryRobot.size.width, primaryRobot.size.height) / 2;
    const dist = segmentToBoxDistance(primaryRobot.center, primaryTarget.center, bbox);
    if (!wantsBlockedPath) {
      return dist >= rRad + 24;
    }
    const inDeadzone =
      dist >= rRad - PATH_CLEARANCE_DEADZONE_LOW_OFFSET &&
      dist <= rRad + PATH_CLEARANCE_DEADZONE_HIGH_OFFSET;
    return !inDeadzone;
  };

  // 5. Place remaining Barriers
  const barrierTargetCount = randInt(rng, spec.barriers[0], spec.barriers[1]);
  while (typeCounts.barrier < barrierTargetCount) {
    const horizontal = rng() > 0.4;
    const bw = horizontal ? randInt(rng, 68, 92) : randInt(rng, 22, 26);
    const bh = horizontal ? randInt(rng, 22, 26) : randInt(rng, 64, 86);
    if (!tryPlaceSolid('barrier', bw, bh, undefined, corridorSafeFilter)) break;
  }

  // 6. Place remaining Obstacles
  const obstacleTargetCount = randInt(rng, spec.obstacles[0], spec.obstacles[1]);
  while (typeCounts.obstacle < obstacleTargetCount) {
    const ow = randInt(rng, 34, 42);
    const oh = randInt(rng, 34, 42);
    if (!tryPlaceSolid('obstacle', ow, oh, undefined, corridorSafeFilter)) break;
  }

  // 7. Place Shelves (larger rectangular storage racks)
  const shelfTargetCount = randInt(rng, spec.shelves[0], spec.shelves[1]);
  while (typeCounts.shelf < shelfTargetCount) {
    const horizontal = rng() > 0.35;
    const sw = horizontal ? randInt(rng, 88, 118) : randInt(rng, 38, 46);
    const sh = horizontal ? randInt(rng, 38, 46) : randInt(rng, 84, 112);
    if (!tryPlaceSolid('shelf', sw, sh, undefined, corridorSafeFilter)) break;
  }

  // 8. Place Boxes (varied crate sizes)
  const boxTargetCount = randInt(rng, spec.boxes[0], spec.boxes[1]);
  while (typeCounts.box < boxTargetCount) {
    const bw = randInt(rng, 32, 48);
    const bh = randInt(rng, 30, 44);
    if (!tryPlaceSolid('box', bw, bh, undefined, corridorSafeFilter)) break;
  }

  // 9. Compute pairwise spatial relationships for all solid objects
  const relationships: ObjectRelationship[] = [];
  for (let i = 0; i < solidObjects.length; i++) {
    for (let j = i + 1; j < solidObjects.length; j++) {
      const a = solidObjects[i];
      const b = solidObjects[j];
      const dx = round1(a.center.x - b.center.x);
      const dy = round1(a.center.y - b.center.y);
      const distancePx = round2(Math.hypot(dx, dy));
      relationships.push({
        fromId: a.id,
        toId: b.id,
        horizontal: Math.abs(dx) < 20 ? 'aligned' : dx < 0 ? 'left_of' : 'right_of',
        vertical: Math.abs(dy) < 20 ? 'aligned' : dy < 0 ? 'above' : 'below',
        dx,
        dy,
        distancePx,
        distanceMeters: round2(distancePx / pixelsPerMeter),
      });
    }
  }

  // 10. Collect explicit obstacle & barrier locations
  const obstacleLocations: ObstacleLocationRecord[] = solidObjects
    .filter((o): o is WarehouseObject & { type: 'obstacle' | 'barrier' } =>
      o.type === 'obstacle' || o.type === 'barrier'
    )
    .map((o) => ({
      id: o.id,
      type: o.type,
      label: o.label,
      center: o.center,
      bbox: o.bbox,
    }));

  // 11. Compute exact robot-to-target path analyses
  const robots = solidObjects.filter((o) => o.type === 'mobile_robot');
  const targets = solidObjects.filter((o) => o.type === 'target_object');
  const pathAnalyses: RobotTargetPathAnalysis[] = [];
  for (const r of robots) {
    for (const t of targets) {
      pathAnalyses.push(computeRobotTargetPathAnalysis(r, t, solidObjects, pixelsPerMeter));
    }
  }

  const padded = String(sceneIndex).padStart(3, '0');
  const sceneId = `vb-scene-${padded}`;

  return {
    sceneId,
    sceneIndex,
    seed: options.seed,
    difficulty,
    density,
    width,
    height,
    pixelsPerMeter,
    imageFilename: `${sceneId}.png`,
    objects,
    relationships,
    obstacleLocations,
    pathAnalyses,
    provenance: 'DETERMINISTIC_CODE_GENERATED',
  };
}

export function generateBenchmarkScenes(
  count = 24,
  baseSeed = DEFAULT_BASE_SEED,
  config?: Partial<SceneGenerationConfig>
): WarehouseSceneMetadata[] {
  const resolved = resolveSceneGenerationConfig({
    ...config,
    sceneCount: config?.sceneCount ?? count,
    baseSeed: config?.baseSeed ?? baseSeed,
  });

  const scenes: WarehouseSceneMetadata[] = [];
  const difficulties: SceneDifficulty[] = ['easy', 'medium', 'hard'];

  for (let i = 1; i <= resolved.sceneCount; i++) {
    const difficulty =
      resolved.difficultyMode === 'mixed'
        ? difficulties[(i - 1) % difficulties.length]
        : resolved.difficultyMode;
    // Deterministic per-scene seed derived from baseSeed + scene index + density/mode hash
    const configOffset =
      resolved.density === 'sparse' ? 101 : resolved.density === 'dense' ? 211 : 0;
    const sceneSeed = (resolved.baseSeed + i * 7919 + configOffset) >>> 0;
    scenes.push(
      generateWarehouseScene({
        seed: sceneSeed,
        sceneIndex: i,
        difficulty,
        density: resolved.density,
        width: resolved.width,
        height: resolved.height,
        pixelsPerMeter: resolved.pixelsPerMeter,
      })
    );
  }
  return scenes;
}
