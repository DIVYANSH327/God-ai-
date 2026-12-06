import {
  boxesOverlap,
  boxFullyInsideBox,
  boxStraddlesZoneBoundary,
  computeRobotTargetPathAnalysis,
  DEFAULT_BASE_SEED,
  generateBenchmarkScenes,
  resolveSceneGenerationConfig,
  SAFETY_ZONE_BOUNDARY_MARGIN_PX,
} from './sceneGenerator.ts';
import {
  ALL_QUESTION_CATEGORIES,
  VISIONBENCH_DATASET_VERSION,
  VISIONBENCH_GENERATOR_VERSION,
  VISIONBENCH_ORACLE_VERSION,
  VISIONBENCH_QUESTION_GEN_VERSION,
  VISIONBENCH_VERSION,
  type BenchmarkQuestion,
  type GeneratedDatasetBundle,
  type QuestionCategory,
  type RejectedQuestionCandidate,
  type RejectionCode,
  type SceneGenerationConfig,
  type ValidationSummary,
  type WarehouseObject,
  type WarehouseObjectType,
  type WarehouseSceneMetadata,
} from './types.ts';

// Independent oracle ambiguity thresholds (strict to guarantee verifiable ground truth)
export const ORACLE_THRESHOLDS = {
  MIN_HORIZONTAL_DIFF_PX: 45,
  MIN_VERTICAL_DIFF_PX: 45,
  MIN_NEAREST_MARGIN_PX: 24,
  MIN_DISTANCE_COMPARISON_MARGIN_PX: 28,
  MIN_QUADRANT_AXIS_MARGIN_PX: 35,
  MIN_LARGEST_AREA_RATIO: 1.12,
  MIN_DISTANCE_ESTIMATION_PX: 40,
  DISTANCE_ESTIMATION_TOLERANCE_METERS: 0.75,
} as const;

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

function distPx(a: WarehouseObject, b: WarehouseObject): number {
  return round2(Math.hypot(a.center.x - b.center.x, a.center.y - b.center.y));
}

function bboxArea(obj: WarehouseObject): number {
  return obj.bbox.width * obj.bbox.height;
}

function getSolidObjects(scene: WarehouseSceneMetadata): WarehouseObject[] {
  return scene.objects.filter((o) => o.type !== 'safety_zone');
}

function getObjectById(scene: WarehouseSceneMetadata, id: string): WarehouseObject | undefined {
  return scene.objects.find((o) => o.id === id);
}

export function computeQuadrant(
  obj: WarehouseObject,
  width: number,
  height: number
): { quadrant: 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'; axisMarginPx: number } {
  const midX = width / 2;
  const midY = height / 2;
  const dx = Math.abs(obj.center.x - midX);
  const dy = Math.abs(obj.center.y - midY);
  const vertical = obj.center.y < midY ? 'top' : 'bottom';
  const horizontal = obj.center.x < midX ? 'left' : 'right';
  return {
    quadrant: `${vertical}-${horizontal}` as
      | 'top-left'
      | 'top-right'
      | 'bottom-left'
      | 'bottom-right',
    axisMarginPx: round1(Math.min(dx, dy)),
  };
}

const COUNT_TYPE_PLURALS: Record<WarehouseObjectType, string> = {
  mobile_robot: 'mobile robots',
  box: 'warehouse boxes',
  shelf: 'storage shelves',
  barrier: 'safety barriers',
  target_object: 'target beacons',
  safety_zone: 'safety zones',
  obstacle: 'hazard obstacles',
};

function makeQuestionId(sceneId: string, index: number): string {
  return `${sceneId}-q${String(index).padStart(2, '0')}`;
}

export interface OracleRecomputationResult {
  ok: boolean;
  expectedAnswer: string;
  ambiguityMarginPx: number | null;
  calculation: string;
  rejectionCode?: RejectionCode;
  rejectionReason?: string;
}

/**
 * Independent Answer Oracle:
 * Computes ground truth strictly from structured scene metadata (coordinates, bounding boxes,
 * object types, and exact geometric collision checks) — NEVER from any AI vision model.
 */
export function recomputeOracleAnswer(
  scene: WarehouseSceneMetadata,
  question: BenchmarkQuestion
): OracleRecomputationResult {
  const params = question.oracleParams;
  const solid = getSolidObjects(scene);

  switch (question.category) {
    case 'object_counting': {
      const targetType = String(params.countType ?? 'box') as WarehouseObjectType;
      const matches = scene.objects.filter((o) => o.type === targetType);
      return {
        ok: true,
        expectedAnswer: String(matches.length),
        ambiguityMarginPx: null,
        calculation: `count(objects where type === '${targetType}') = ${matches.length} [${matches.map((m) => m.id).join(', ') || 'none'}]`,
      };
    }

    case 'object_identification': {
      const mode = String(params.mode ?? 'largest_solid');
      if (mode === 'largest_solid') {
        const ranked = [...solid].sort((a, b) => bboxArea(b) - bboxArea(a));
        if (ranked.length < 2) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: 0,
            calculation: 'Insufficient solid objects to determine largest object.',
            rejectionCode: 'unsupported_scene',
            rejectionReason: 'Fewer than 2 solid objects in scene.',
          };
        }
        const first = ranked[0];
        const second = ranked[1];
        const area1 = bboxArea(first);
        const area2 = bboxArea(second);
        const ratio = area2 > 0 ? area1 / area2 : 99;
        if (ratio < ORACLE_THRESHOLDS.MIN_LARGEST_AREA_RATIO) {
          return {
            ok: false,
            expectedAnswer: first.id,
            ambiguityMarginPx: round1(Math.sqrt(Math.max(0, area1 - area2))),
            calculation: `area(${first.id})=${area1}px² vs area(${second.id})=${area2}px² (ratio=${round2(ratio)} < ${ORACLE_THRESHOLDS.MIN_LARGEST_AREA_RATIO})`,
            rejectionCode: 'multiple_answers',
            rejectionReason: `Ambiguous largest object: ${first.id} (${area1}px²) and ${second.id} (${area2}px²) differ by less than ${Math.round((ORACLE_THRESHOLDS.MIN_LARGEST_AREA_RATIO - 1) * 100)}%.`,
          };
        }
        return {
          ok: true,
          expectedAnswer: first.id,
          ambiguityMarginPx: round1(Math.sqrt(area1 - area2)),
          calculation: `argmax(bbox.width * bbox.height) = ${first.id} (${area1}px² vs 2nd ${second.id}=${area2}px², ratio=${round2(ratio)})`,
        };
      }
      const targetId = String(params.targetId ?? '');
      const obj = getObjectById(scene, targetId);
      if (!obj) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: `Object ${targetId} not found`,
          rejectionCode: 'insufficient_evidence',
          rejectionReason: `Referenced object ${targetId} does not exist in scene.`,
        };
      }
      return {
        ok: true,
        expectedAnswer: obj.id,
        ambiguityMarginPx: null,
        calculation: `unique object of type '${obj.type}' with color '${obj.colorName}' at (${obj.center.x}, ${obj.center.y}) = ${obj.id}`,
      };
    }

    case 'left_right_relation': {
      const subject = getObjectById(scene, String(params.subjectId ?? ''));
      const reference = getObjectById(scene, String(params.referenceId ?? ''));
      if (!subject || !reference) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing subject or reference object.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Referenced object ID not found in scene metadata.',
        };
      }
      const dx = round1(subject.center.x - reference.center.x);
      const absDx = Math.abs(dx);
      if (absDx < ORACLE_THRESHOLDS.MIN_HORIZONTAL_DIFF_PX) {
        return {
          ok: false,
          expectedAnswer: dx < 0 ? 'left' : 'right',
          ambiguityMarginPx: absDx,
          calculation: `dx = ${subject.id}.x(${subject.center.x}) - ${reference.id}.x(${reference.center.x}) = ${dx}px (|dx| < ${ORACLE_THRESHOLDS.MIN_HORIZONTAL_DIFF_PX}px)`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Ambiguous horizontal alignment: |dx|=${absDx}px < ${ORACLE_THRESHOLDS.MIN_HORIZONTAL_DIFF_PX}px.`,
        };
      }
      const answer = dx < 0 ? 'left' : 'right';
      return {
        ok: true,
        expectedAnswer: answer,
        ambiguityMarginPx: absDx,
        calculation: `${subject.id}.x=${subject.center.x} vs ${reference.id}.x=${reference.center.x} -> dx=${dx}px -> ${answer}`,
      };
    }

    case 'above_below_relation': {
      const subject = getObjectById(scene, String(params.subjectId ?? ''));
      const reference = getObjectById(scene, String(params.referenceId ?? ''));
      if (!subject || !reference) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing subject or reference object.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Referenced object ID not found in scene metadata.',
        };
      }
      const dy = round1(subject.center.y - reference.center.y);
      const absDy = Math.abs(dy);
      if (absDy < ORACLE_THRESHOLDS.MIN_VERTICAL_DIFF_PX) {
        return {
          ok: false,
          expectedAnswer: dy < 0 ? 'above' : 'below',
          ambiguityMarginPx: absDy,
          calculation: `dy = ${subject.id}.y(${subject.center.y}) - ${reference.id}.y(${reference.center.y}) = ${dy}px (|dy| < ${ORACLE_THRESHOLDS.MIN_VERTICAL_DIFF_PX}px)`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Ambiguous vertical alignment: |dy|=${absDy}px < ${ORACLE_THRESHOLDS.MIN_VERTICAL_DIFF_PX}px.`,
        };
      }
      const answer = dy < 0 ? 'above' : 'below';
      return {
        ok: true,
        expectedAnswer: answer,
        ambiguityMarginPx: absDy,
        calculation: `${subject.id}.y=${subject.center.y} vs ${reference.id}.y=${reference.center.y} -> dy=${dy}px -> ${answer}`,
      };
    }

    case 'nearest_object': {
      const origin = getObjectById(scene, String(params.originId ?? ''));
      const candidateTypes = Array.isArray(params.candidateTypes)
        ? (params.candidateTypes as string[])
        : ['box'];
      if (!origin) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing origin object.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Origin object ID not found.',
        };
      }
      const candidates = solid
        .filter((o) => o.id !== origin.id && candidateTypes.includes(o.type))
        .map((o) => ({ obj: o, d: distPx(origin, o) }))
        .sort((a, b) => a.d - b.d);

      if (candidates.length === 0) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'No candidates found.',
          rejectionCode: 'unsupported_scene',
          rejectionReason: 'No candidate objects exist for nearest_object query.',
        };
      }
      const best = candidates[0];
      const second = candidates[1];
      const margin = second ? round2(second.d - best.d) : 999;
      if (second && margin < ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX) {
        return {
          ok: false,
          expectedAnswer: best.obj.id,
          ambiguityMarginPx: margin,
          calculation: `d(${origin.id},${best.obj.id})=${best.d}px vs d(${origin.id},${second.obj.id})=${second.d}px (margin=${margin}px)`,
          rejectionCode: 'multiple_answers',
          rejectionReason: `Ambiguous nearest object: distance margin ${margin}px < ${ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX}px.`,
        };
      }
      return {
        ok: true,
        expectedAnswer: best.obj.id,
        ambiguityMarginPx: second ? margin : null,
        calculation: `argmin Euclidean distance from ${origin.id} = ${best.obj.id} (${best.d}px${second ? ` vs 2nd ${second.obj.id}=${second.d}px, margin=${margin}px` : ''})`,
      };
    }

    case 'distance_comparison': {
      const origin = getObjectById(scene, String(params.originId ?? ''));
      const objA = getObjectById(scene, String(params.objectAId ?? ''));
      const objB = getObjectById(scene, String(params.objectBId ?? ''));
      if (!origin || !objA || !objB) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing origin or compared objects.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'One or more referenced objects do not exist.',
        };
      }
      const dA = distPx(origin, objA);
      const dB = distPx(origin, objB);
      const diff = round2(Math.abs(dA - dB));
      if (diff < ORACLE_THRESHOLDS.MIN_DISTANCE_COMPARISON_MARGIN_PX) {
        return {
          ok: false,
          expectedAnswer: dA < dB ? objA.id : objB.id,
          ambiguityMarginPx: diff,
          calculation: `d(${origin.id},${objA.id})=${dA}px vs d(${origin.id},${objB.id})=${dB}px (diff=${diff}px)`,
          rejectionCode: 'multiple_answers',
          rejectionReason: `Ambiguous distance comparison: |dA - dB|=${diff}px < ${ORACLE_THRESHOLDS.MIN_DISTANCE_COMPARISON_MARGIN_PX}px.`,
        };
      }
      const closer = dA < dB ? objA.id : objB.id;
      return {
        ok: true,
        expectedAnswer: closer,
        ambiguityMarginPx: diff,
        calculation: `d(${origin.id},${objA.id})=${dA}px vs d(${origin.id},${objB.id})=${dB}px -> closer=${closer} (margin=${diff}px)`,
      };
    }

    case 'distance_estimation': {
      const origin = getObjectById(scene, String(params.originId ?? 'R1'));
      const target = getObjectById(scene, String(params.targetId ?? 'T1'));
      if (!origin || !target) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing origin or target object for distance estimation.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Origin or target object missing from scene.',
        };
      }
      if (!Number.isFinite(scene.pixelsPerMeter) || scene.pixelsPerMeter <= 0) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Invalid pixelsPerMeter scale.',
          rejectionCode: 'unsupported_scene',
          rejectionReason: 'Scene lacks valid meter-to-pixel scale metadata.',
        };
      }
      const px = distPx(origin, target);
      if (px < ORACLE_THRESHOLDS.MIN_DISTANCE_ESTIMATION_PX) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: px,
          calculation: `d(${origin.id},${target.id})=${px}px < ${ORACLE_THRESHOLDS.MIN_DISTANCE_ESTIMATION_PX}px`,
          rejectionCode: 'overlapping_objects',
          rejectionReason: `Objects ${origin.id} and ${target.id} are too close (${px}px) for unambiguous visual distance estimation.`,
        };
      }
      const meters = round1(px / scene.pixelsPerMeter);
      const tol =
        typeof params.toleranceMeters === 'number' && params.toleranceMeters > 0
          ? params.toleranceMeters
          : ORACLE_THRESHOLDS.DISTANCE_ESTIMATION_TOLERANCE_METERS;
      return {
        ok: true,
        expectedAnswer: meters.toFixed(1),
        ambiguityMarginPx: round1(tol * scene.pixelsPerMeter),
        calculation: `hypot(${target.center.x}-${origin.center.x}, ${target.center.y}-${origin.center.y}) = ${px}px / ${scene.pixelsPerMeter}px/m = ${meters.toFixed(1)}m (scoring tolerance ±${tol}m)`,
      };
    }

    case 'safe_zone_identification': {
      const mode = String(params.mode ?? 'inside_zone_check');
      const zone = getObjectById(scene, String(params.zoneId ?? 'SZ1'));
      if (!zone || zone.type !== 'safety_zone') {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Safety zone missing from scene.',
          rejectionCode: 'unsupported_scene',
          rejectionReason: 'No valid safety_zone object matches zoneId.',
        };
      }

      if (mode === 'identify_object_in_zone') {
        const straddling = solid.filter((o) =>
          boxStraddlesZoneBoundary(o.bbox, zone.bbox, SAFETY_ZONE_BOUNDARY_MARGIN_PX)
        );
        if (straddling.length > 0) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: 0,
            calculation: `Straddling objects on ${zone.id} boundary: [${straddling.map((s) => s.id).join(', ')}]`,
            rejectionCode: 'overlapping_objects',
            rejectionReason: `Object(s) ${straddling.map((s) => s.id).join(', ')} straddle safety zone ${zone.id} boundary; occupancy is visually ambiguous.`,
          };
        }
        const inside = solid.filter((o) =>
          boxFullyInsideBox(o.bbox, zone.bbox, SAFETY_ZONE_BOUNDARY_MARGIN_PX)
        );
        if (inside.length === 0) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: null,
            calculation: `No solid object completely inside ${zone.id}.`,
            rejectionCode: 'unsupported_scene',
            rejectionReason: `Safety zone ${zone.id} contains zero solid objects for single-ID identification.`,
          };
        }
        if (inside.length > 1) {
          return {
            ok: false,
            expectedAnswer: inside[0].id,
            ambiguityMarginPx: 0,
            calculation: `Multiple objects completely inside ${zone.id}: [${inside.map((o) => o.id).join(', ')}]`,
            rejectionCode: 'multiple_answers',
            rejectionReason: `Multiple objects (${inside.map((o) => o.id).join(', ')}) lie inside ${zone.id}; single-ID question would have multiple valid answers.`,
          };
        }
        const occupant = inside[0];
        const minInset = Math.min(
          occupant.bbox.xMin - zone.bbox.xMin,
          zone.bbox.xMax - occupant.bbox.xMax,
          occupant.bbox.yMin - zone.bbox.yMin,
          zone.bbox.yMax - occupant.bbox.yMax
        );
        return {
          ok: true,
          expectedAnswer: occupant.id,
          ambiguityMarginPx: round1(minInset),
          calculation: `unique solid object bbox fully inside ${zone.id} [${zone.bbox.xMin},${zone.bbox.yMin},${zone.bbox.xMax},${zone.bbox.yMax}] = ${occupant.id} (min inset=${round1(minInset)}px)`,
        };
      }

      // Mode: inside_zone_check (yes/no whether subject is completely inside safety zone)
      const subject = getObjectById(scene, String(params.subjectId ?? 'R1'));
      if (!subject) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Subject object missing for safe-zone check.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Referenced subject object missing from scene.',
        };
      }
      if (boxStraddlesZoneBoundary(subject.bbox, zone.bbox, SAFETY_ZONE_BOUNDARY_MARGIN_PX)) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: `${subject.id} bbox straddles ${zone.id} boundary.`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Object ${subject.id} straddles or grazes safety zone ${zone.id} boundary (within ${SAFETY_ZONE_BOUNDARY_MARGIN_PX}px).`,
        };
      }
      const isInside = boxFullyInsideBox(subject.bbox, zone.bbox, SAFETY_ZONE_BOUNDARY_MARGIN_PX);
      const margin = isInside
        ? Math.min(
            subject.bbox.xMin - zone.bbox.xMin,
            zone.bbox.xMax - subject.bbox.xMax,
            subject.bbox.yMin - zone.bbox.yMin,
            zone.bbox.yMax - subject.bbox.yMax
          )
        : Math.max(
            zone.bbox.xMin - subject.bbox.xMax,
            subject.bbox.xMin - zone.bbox.xMax,
            zone.bbox.yMin - subject.bbox.yMax,
            subject.bbox.yMin - zone.bbox.yMax,
            0
          );
      return {
        ok: true,
        expectedAnswer: isInside ? 'yes' : 'no',
        ambiguityMarginPx: round1(margin),
        calculation: `bbox(${subject.id}) ${isInside ? 'fully contained inside' : 'disjoint from'} ${zone.id} (boundary clearance=${round1(margin)}px) -> ${isInside ? 'yes' : 'no'}`,
      };
    }

    case 'obstacle_identification': {
      const mode = String(params.mode ?? 'blocking_corridor');
      if (mode === 'blocking_corridor') {
        const robot = getObjectById(scene, String(params.robotId ?? 'R1'));
        const target = getObjectById(scene, String(params.targetId ?? 'T1'));
        if (!robot || !target) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: 0,
            calculation: 'Missing robot or target.',
            rejectionCode: 'insufficient_evidence',
            rejectionReason: 'Robot or target object missing.',
          };
        }
        const path = computeRobotTargetPathAnalysis(robot, target, solid, scene.pixelsPerMeter);
        if (path.ambiguousBorderline) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: path.minClearancePx,
            calculation: `Borderline path clearance ${path.minClearancePx}px near robotRadius=${path.robotRadiusPx}px`,
            rejectionCode: 'ambiguous_geometry',
            rejectionReason: 'Ambiguous grazing obstacle on robot-to-target corridor.',
          };
        }
        const obstacleBlockers = path.blockingObstacleIds.filter((id) => {
          const o = getObjectById(scene, id);
          return o && (o.type === 'obstacle' || o.type === 'barrier');
        });
        if (obstacleBlockers.length !== 1) {
          return {
            ok: false,
            expectedAnswer: obstacleBlockers[0] ?? 'none',
            ambiguityMarginPx: path.minClearancePx,
            calculation: `Corridor obstacle blockers: [${obstacleBlockers.join(', ')}]`,
            rejectionCode: obstacleBlockers.length === 0 ? 'unsupported_scene' : 'multiple_answers',
            rejectionReason:
              obstacleBlockers.length === 0
                ? 'No obstacle/barrier blocks the direct corridor.'
                : `Multiple obstacles block corridor (${obstacleBlockers.join(', ')}); single-ID prompt would be ambiguous.`,
          };
        }
        return {
          ok: true,
          expectedAnswer: obstacleBlockers[0],
          ambiguityMarginPx: round2(Math.max(0, path.robotRadiusPx - path.minClearancePx)),
          calculation: `Liang-Barsky corridor(${robot.id}->${target.id}, r=${path.robotRadiusPx}px) uniquely blocked by ${obstacleBlockers[0]} (clearance=${path.minClearancePx}px)`,
        };
      }

      const anchor = getObjectById(scene, String(params.anchorId ?? 'T1'));
      if (!anchor) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Anchor missing.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Anchor object missing.',
        };
      }
      const hazards = solid
        .filter((o) => o.type === 'obstacle' || o.type === 'barrier')
        .map((o) => ({ obj: o, d: distPx(anchor, o) }))
        .sort((a, b) => a.d - b.d);
      if (hazards.length === 0) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'No hazards in scene.',
          rejectionCode: 'unsupported_scene',
          rejectionReason: 'No obstacle or barrier objects in scene.',
        };
      }
      const best = hazards[0];
      const second = hazards[1];
      const margin = second ? round2(second.d - best.d) : 999;
      if (second && margin < ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX) {
        return {
          ok: false,
          expectedAnswer: best.obj.id,
          ambiguityMarginPx: margin,
          calculation: `d(${anchor.id},${best.obj.id})=${best.d}px vs d(${anchor.id},${second.obj.id})=${second.d}px`,
          rejectionCode: 'multiple_answers',
          rejectionReason: `Ambiguous nearest obstacle/barrier to ${anchor.id}: margin ${margin}px < ${ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX}px.`,
        };
      }
      return {
        ok: true,
        expectedAnswer: best.obj.id,
        ambiguityMarginPx: second ? margin : null,
        calculation: `argmin Euclidean distance among obstacles/barriers to ${anchor.id} = ${best.obj.id} (${best.d}px${second ? `, margin=${margin}px` : ''})`,
      };
    }

    case 'path_blocked_or_clear': {
      const robot = getObjectById(scene, String(params.robotId ?? 'R1'));
      const target = getObjectById(scene, String(params.targetId ?? 'T1'));
      if (!robot || !target) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing robot or target.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Robot or target object missing.',
        };
      }
      const path = computeRobotTargetPathAnalysis(robot, target, solid, scene.pixelsPerMeter);
      if (path.ambiguousBorderline) {
        return {
          ok: false,
          expectedAnswer: path.status,
          ambiguityMarginPx: round2(Math.abs(path.minClearancePx - path.robotRadiusPx)),
          calculation: `minClearance=${path.minClearancePx}px vs robotRadius=${path.robotRadiusPx}px (inside deadzone)`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Ambiguous borderline path clearance (${path.minClearancePx}px vs robot radius ${path.robotRadiusPx}px).`,
        };
      }
      return {
        ok: true,
        expectedAnswer: path.status,
        ambiguityMarginPx: round2(Math.abs(path.minClearancePx - path.robotRadiusPx)),
        calculation: `segment(${robot.id}->${target.id}) minClearance=${path.minClearancePx}px vs robotRadius=${path.robotRadiusPx}px -> ${path.status}${path.blockingObstacleIds.length ? ` (blockers: ${path.blockingObstacleIds.join(', ')})` : ''}`,
      };
    }

    case 'target_object_location': {
      const target = getObjectById(scene, String(params.targetId ?? 'T1'));
      if (!target) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing target object.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Target object missing from scene.',
        };
      }
      const { quadrant, axisMarginPx } = computeQuadrant(target, scene.width, scene.height);
      if (axisMarginPx < ORACLE_THRESHOLDS.MIN_QUADRANT_AXIS_MARGIN_PX) {
        return {
          ok: false,
          expectedAnswer: quadrant,
          ambiguityMarginPx: axisMarginPx,
          calculation: `${target.id} at (${target.center.x},${target.center.y}), min axis margin=${axisMarginPx}px`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Ambiguous quadrant: ${target.id} lies within ${axisMarginPx}px of center axis (< ${ORACLE_THRESHOLDS.MIN_QUADRANT_AXIS_MARGIN_PX}px).`,
        };
      }
      return {
        ok: true,
        expectedAnswer: quadrant,
        ambiguityMarginPx: axisMarginPx,
        calculation: `${target.id} center=(${target.center.x}, ${target.center.y}) vs image mid=(${scene.width / 2}, ${scene.height / 2}) -> ${quadrant} (axis margin=${axisMarginPx}px)`,
      };
    }

    case 'multi_step_spatial_reasoning': {
      const mode = String(params.mode ?? 'nearest_box_lr_of_target');
      const robot = getObjectById(scene, String(params.robotId ?? 'R1'));
      const target = getObjectById(scene, String(params.targetId ?? 'T1'));
      if (!robot || !target) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'Missing robot or target.',
          rejectionCode: 'insufficient_evidence',
          rejectionReason: 'Robot or target object missing.',
        };
      }

      if (mode === 'nearest_box_lr_of_target') {
        const boxes = solid
          .filter((o) => o.type === 'box')
          .map((o) => ({ obj: o, d: distPx(robot, o) }))
          .sort((a, b) => a.d - b.d);
        if (boxes.length === 0) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: 0,
            calculation: 'No boxes in scene.',
            rejectionCode: 'unsupported_scene',
            rejectionReason: 'No warehouse boxes present for multi-step task.',
          };
        }
        const nearest = boxes[0];
        const second = boxes[1];
        const distMargin = second ? round2(second.d - nearest.d) : 999;
        if (second && distMargin < ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: distMargin,
            calculation: `Step 1 ambiguous: ${nearest.obj.id}(${nearest.d}px) vs ${second.obj.id}(${second.d}px)`,
            rejectionCode: 'multiple_answers',
            rejectionReason: `Multi-step Step 1 ambiguous: nearest box margin ${distMargin}px < ${ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX}px.`,
          };
        }
        const dx = round1(nearest.obj.center.x - target.center.x);
        const absDx = Math.abs(dx);
        if (absDx < ORACLE_THRESHOLDS.MIN_HORIZONTAL_DIFF_PX) {
          return {
            ok: false,
            expectedAnswer: '',
            ambiguityMarginPx: absDx,
            calculation: `Step 2 ambiguous: ${nearest.obj.id}.x(${nearest.obj.center.x}) vs ${target.id}.x(${target.center.x})`,
            rejectionCode: 'ambiguous_geometry',
            rejectionReason: `Multi-step Step 2 ambiguous: |dx|=${absDx}px < ${ORACLE_THRESHOLDS.MIN_HORIZONTAL_DIFF_PX}px.`,
          };
        }
        const relation = dx < 0 ? 'left' : 'right';
        return {
          ok: true,
          expectedAnswer: relation,
          ambiguityMarginPx: round1(Math.min(distMargin, absDx)),
          calculation: `Step 1: nearest box to ${robot.id} is ${nearest.obj.id} (${nearest.d}px${second ? `, margin=${distMargin}px` : ''}). Step 2: ${nearest.obj.id}.x(${nearest.obj.center.x}) vs ${target.id}.x(${target.center.x}) -> dx=${dx}px -> ${relation}`,
        };
      }

      const hazards = solid
        .filter((o) => o.type === 'obstacle' || o.type === 'barrier')
        .map((o) => ({ obj: o, d: distPx(target, o) }))
        .sort((a, b) => a.d - b.d);
      if (hazards.length === 0) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: 0,
          calculation: 'No hazards in scene.',
          rejectionCode: 'unsupported_scene',
          rejectionReason: 'No hazards present for fallback multi-step task.',
        };
      }
      const nearest = hazards[0];
      const second = hazards[1];
      const distMargin = second ? round2(second.d - nearest.d) : 999;
      if (second && distMargin < ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: distMargin,
          calculation: `Step 1 ambiguous: ${nearest.obj.id}(${nearest.d}px) vs ${second.obj.id}(${second.d}px)`,
          rejectionCode: 'multiple_answers',
          rejectionReason: `Multi-step fallback Step 1 ambiguous: margin ${distMargin}px < ${ORACLE_THRESHOLDS.MIN_NEAREST_MARGIN_PX}px.`,
        };
      }
      const dy = round1(nearest.obj.center.y - robot.center.y);
      const absDy = Math.abs(dy);
      if (absDy < ORACLE_THRESHOLDS.MIN_VERTICAL_DIFF_PX) {
        return {
          ok: false,
          expectedAnswer: '',
          ambiguityMarginPx: absDy,
          calculation: `Step 2 ambiguous: ${nearest.obj.id}.y(${nearest.obj.center.y}) vs ${robot.id}.y(${robot.center.y})`,
          rejectionCode: 'ambiguous_geometry',
          rejectionReason: `Multi-step fallback Step 2 ambiguous: |dy|=${absDy}px < ${ORACLE_THRESHOLDS.MIN_VERTICAL_DIFF_PX}px.`,
        };
      }
      const relation = dy < 0 ? 'above' : 'below';
      return {
        ok: true,
        expectedAnswer: relation,
        ambiguityMarginPx: round1(Math.min(distMargin, absDy)),
        calculation: `Step 1: nearest hazard to ${target.id} is ${nearest.obj.id} (${nearest.d}px). Step 2: ${nearest.obj.id}.y(${nearest.obj.center.y}) vs ${robot.id}.y(${robot.center.y}) -> dy=${dy}px -> ${relation}`,
      };
    }
  }
}

export interface QuestionValidationResult {
  valid: boolean;
  rejectionCode?: RejectionCode;
  reason?: string;
  recomputedAnswer?: string;
}

/**
 * Automated validator enforcing:
 * 1. Required schema fields non-empty
 * 2. Referenced object IDs exist and have valid positive in-bounds bounding boxes
 * 3. Referenced solid objects do not overlap ambiguously
 * 4. Independent oracle recomputation succeeds without ambiguity or multiple answers
 * 5. Expected answer matches independent oracle recomputation exactly
 */
export function validateBenchmarkQuestion(
  scene: WarehouseSceneMetadata,
  question: BenchmarkQuestion
): QuestionValidationResult {
  if (!question.questionId || !question.imageId || !question.questionText.trim()) {
    return {
      valid: false,
      rejectionCode: 'insufficient_evidence',
      reason: 'Missing required question metadata fields.',
    };
  }
  if (!question.expectedAnswer.trim()) {
    return {
      valid: false,
      rejectionCode: 'insufficient_evidence',
      reason: 'Expected answer is empty.',
    };
  }
  if (question.sceneId !== scene.sceneId) {
    return {
      valid: false,
      rejectionCode: 'unsupported_scene',
      reason: `Scene ID mismatch: question references ${question.sceneId}, scene is ${scene.sceneId}.`,
    };
  }

  const referencedSolid: WarehouseObject[] = [];
  for (const refId of question.referencedObjectIds) {
    const obj = getObjectById(scene, refId);
    if (!obj) {
      return {
        valid: false,
        rejectionCode: 'insufficient_evidence',
        reason: `Referenced object '${refId}' does not exist in scene.`,
      };
    }
    const { xMin, yMin, xMax, yMax } = obj.bbox;
    if (
      xMin < 0 ||
      yMin < 0 ||
      xMax > scene.width ||
      yMax > scene.height ||
      xMax <= xMin ||
      yMax <= yMin
    ) {
      return {
        valid: false,
        rejectionCode: 'insufficient_evidence',
        reason: `Object '${refId}' has invalid or out-of-bounds bounding box.`,
      };
    }
    if (obj.type !== 'safety_zone') {
      referencedSolid.push(obj);
    }
  }

  // Reject if any two referenced solid objects overlap ambiguously
  for (let i = 0; i < referencedSolid.length; i++) {
    for (let j = i + 1; j < referencedSolid.length; j++) {
      if (boxesOverlap(referencedSolid[i].bbox, referencedSolid[j].bbox, 0)) {
        return {
          valid: false,
          rejectionCode: 'overlapping_objects',
          reason: `Referenced solid objects '${referencedSolid[i].id}' and '${referencedSolid[j].id}' overlap ambiguously.`,
        };
      }
    }
  }

  const recomputed = recomputeOracleAnswer(scene, question);
  if (!recomputed.ok) {
    return {
      valid: false,
      rejectionCode: recomputed.rejectionCode ?? 'ambiguous_geometry',
      reason: recomputed.rejectionReason ?? 'Independent oracle rejected question as ambiguous.',
      recomputedAnswer: recomputed.expectedAnswer,
    };
  }

  if (recomputed.expectedAnswer.trim().toLowerCase() !== question.expectedAnswer.trim().toLowerCase()) {
    return {
      valid: false,
      rejectionCode: 'oracle_mismatch',
      reason: `Oracle verification mismatch: stored '${question.expectedAnswer}' vs recomputed '${recomputed.expectedAnswer}'.`,
      recomputedAnswer: recomputed.expectedAnswer,
    };
  }

  return {
    valid: true,
    recomputedAnswer: recomputed.expectedAnswer,
  };
}

export interface SceneQuestionGenerationResult {
  verifiedQuestions: BenchmarkQuestion[];
  rejectedCandidates: RejectedQuestionCandidate[];
}

/**
 * Generates and independently validates tasks across all 12 benchmark categories for a single scene.
 * Ambiguous candidates are explicitly rejected with structured RejectionCodes and logged.
 */
export function generateValidatedQuestionsForScene(
  scene: WarehouseSceneMetadata
): SceneQuestionGenerationResult {
  const solid = getSolidObjects(scene);
  const robot = solid.find((o) => o.type === 'mobile_robot') ?? solid[0];
  const target = solid.find((o) => o.type === 'target_object') ?? solid[solid.length - 1];
  const boxes = solid.filter((o) => o.type === 'box');
  const shelves = solid.filter((o) => o.type === 'shelf');
  const hazards = solid.filter((o) => o.type === 'obstacle' || o.type === 'barrier');
  const safetyZones = scene.objects.filter((o) => o.type === 'safety_zone');

  const verifiedQuestions: BenchmarkQuestion[] = [];
  const rejectedCandidates: RejectedQuestionCandidate[] = [];
  let qSeq = 0;

  const tryAcceptCandidate = (
    draft: Omit<
      BenchmarkQuestion,
      'questionId' | 'expectedAnswer' | 'oracleCalculation' | 'verificationStatus' | 'ambiguityMarginPx' | 'validationNotes'
    >
  ): boolean => {
    const tempQuestion: BenchmarkQuestion = {
      ...draft,
      questionId: makeQuestionId(scene.sceneId, qSeq + 1),
      expectedAnswer: '__PENDING__',
      oracleCalculation: '',
      verificationStatus: 'rejected',
      ambiguityMarginPx: null,
      validationNotes: [],
    };
    const oracle = recomputeOracleAnswer(scene, tempQuestion);
    if (!oracle.ok) {
      rejectedCandidates.push({
        sceneId: scene.sceneId,
        category: draft.category,
        questionText: draft.questionText,
        rejectionCode: oracle.rejectionCode ?? 'ambiguous_geometry',
        reason: oracle.rejectionReason ?? 'Rejected by independent oracle.',
      });
      return false;
    }

    tempQuestion.expectedAnswer = oracle.expectedAnswer;
    tempQuestion.oracleCalculation = oracle.calculation;
    tempQuestion.ambiguityMarginPx = oracle.ambiguityMarginPx;

    const validation = validateBenchmarkQuestion(scene, tempQuestion);
    if (!validation.valid) {
      rejectedCandidates.push({
        sceneId: scene.sceneId,
        category: draft.category,
        questionText: draft.questionText,
        rejectionCode: validation.rejectionCode ?? 'ambiguous_geometry',
        reason: validation.reason ?? 'Failed automated validation.',
      });
      return false;
    }

    qSeq += 1;
    tempQuestion.questionId = makeQuestionId(scene.sceneId, qSeq);
    tempQuestion.verificationStatus = 'verified';
    tempQuestion.validationNotes = [
      'Verified independently from scene geometry metadata.',
      oracle.ambiguityMarginPx !== null
        ? `Unambiguous geometric margin: ${oracle.ambiguityMarginPx}px.`
        : 'Exact discrete metadata count/label.',
    ];
    verifiedQuestions.push(tempQuestion);
    return true;
  };

  // 1. Object Counting
  const countTypes: WarehouseObjectType[] = ['box', 'obstacle', 'shelf', 'barrier'];
  const chosenCountType = countTypes[(scene.sceneIndex - 1) % countTypes.length];
  tryAcceptCandidate({
    imageId: scene.imageFilename,
    sceneId: scene.sceneId,
    category: 'object_counting',
    difficulty: scene.difficulty,
    questionText: `How many ${COUNT_TYPE_PLURALS[chosenCountType]} are present in this warehouse scene? Reply with a single integer.`,
    answerType: 'number',
    referencedObjectIds: scene.objects.filter((o) => o.type === chosenCountType).map((o) => o.id),
    oracleParams: { countType: chosenCountType },
  });

  // 2. Object Identification (largest solid object by area; fallback to unique target beacon ID if ambiguous)
  const acceptedLargest = tryAcceptCandidate({
    imageId: scene.imageFilename,
    sceneId: scene.sceneId,
    category: 'object_identification',
    difficulty: scene.difficulty,
    questionText:
      'Which labeled solid object (excluding emerald floor safety zones) occupies the largest bounding-box area in the scene? Reply with its object ID (e.g., S1).',
    answerType: 'label',
    referencedObjectIds: solid.map((o) => o.id),
    oracleParams: { mode: 'largest_solid' },
  });
  if (!acceptedLargest && target) {
    tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'object_identification',
      difficulty: scene.difficulty,
      questionText:
        'Identify the object ID of the primary magenta target beacon in this warehouse scene. Reply with its label (e.g., T1).',
      answerType: 'label',
      referencedObjectIds: [target.id],
      oracleParams: { mode: 'unique_target', targetId: target.id },
    });
  }

  // 3. Left / Right Spatial Relationship
  const lrPairs: Array<[WarehouseObject, WarehouseObject]> = [];
  if (robot && target && robot.id !== target.id) lrPairs.push([robot, target]);
  if (boxes[0] && target) lrPairs.push([boxes[0], target]);
  if (boxes[0] && robot) lrPairs.push([boxes[0], robot]);
  if (shelves[0] && robot) lrPairs.push([shelves[0], robot]);
  for (const [subj, ref] of lrPairs) {
    const ok = tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'left_right_relation',
      difficulty: scene.difficulty,
      questionText: `Is ${subj.id} (${subj.label}) to the left or to the right of ${ref.id} (${ref.label})? Reply with "left" or "right".`,
      answerType: 'relation',
      allowedAnswers: ['left', 'right'],
      referencedObjectIds: [subj.id, ref.id],
      oracleParams: { subjectId: subj.id, referenceId: ref.id },
    });
    if (ok) break;
  }

  // 4. Above / Below Spatial Relationship
  const abPairs: Array<[WarehouseObject, WarehouseObject]> = [];
  if (target && robot && target.id !== robot.id) abPairs.push([target, robot]);
  if (boxes[0] && robot) abPairs.push([boxes[0], robot]);
  if (hazards[0] && target) abPairs.push([hazards[0], target]);
  if (shelves[0] && target) abPairs.push([shelves[0], target]);
  for (const [subj, ref] of abPairs) {
    const ok = tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'above_below_relation',
      difficulty: scene.difficulty,
      questionText: `Is ${subj.id} (${subj.label}) above or below ${ref.id} (${ref.label}) in the top-down view? Reply with "above" or "below".`,
      answerType: 'relation',
      allowedAnswers: ['above', 'below'],
      referencedObjectIds: [subj.id, ref.id],
      oracleParams: { subjectId: subj.id, referenceId: ref.id },
    });
    if (ok) break;
  }

  // 5. Nearest Object to Robot R1
  if (robot && boxes.length >= 2) {
    const okBox = tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'nearest_object',
      difficulty: scene.difficulty,
      questionText: `Which warehouse box (B1, B2, ...) is nearest to mobile robot ${robot.id}? Reply with the box ID.`,
      answerType: 'label',
      referencedObjectIds: [robot.id, ...boxes.map((b) => b.id)],
      oracleParams: { originId: robot.id, candidateTypes: ['box'] },
    });
    if (!okBox && hazards.length >= 1) {
      tryAcceptCandidate({
        imageId: scene.imageFilename,
        sceneId: scene.sceneId,
        category: 'nearest_object',
        difficulty: scene.difficulty,
        questionText: `Which hazard obstacle or barrier is nearest to mobile robot ${robot.id}? Reply with its ID.`,
        answerType: 'label',
        referencedObjectIds: [robot.id, ...hazards.map((h) => h.id)],
        oracleParams: { originId: robot.id, candidateTypes: ['obstacle', 'barrier'] },
      });
    }
  }

  // 6. Distance Comparison
  if (robot) {
    const compCandidates = solid.filter((o) => o.id !== robot.id && o.id !== target?.id);
    let acceptedDist = false;
    for (let i = 0; i < compCandidates.length && !acceptedDist; i++) {
      for (let j = i + 1; j < compCandidates.length && !acceptedDist; j++) {
        const a = compCandidates[i];
        const b = compCandidates[j];
        if (Math.abs(distPx(robot, a) - distPx(robot, b)) < ORACLE_THRESHOLDS.MIN_DISTANCE_COMPARISON_MARGIN_PX) {
          continue;
        }
        acceptedDist = tryAcceptCandidate({
          imageId: scene.imageFilename,
          sceneId: scene.sceneId,
          category: 'distance_comparison',
          difficulty: scene.difficulty,
          questionText: `Which object is closer to mobile robot ${robot.id}: ${a.id} (${a.label}) or ${b.id} (${b.label})? Reply with the closer object ID.`,
          answerType: 'label',
          allowedAnswers: [a.id, b.id],
          referencedObjectIds: [robot.id, a.id, b.id],
          oracleParams: { originId: robot.id, objectAId: a.id, objectBId: b.id },
        });
      }
    }
  }

  // 7. Distance Estimation in Meters (using visible 1m floor grid and 2m scale bar)
  if (robot && target && robot.id !== target.id) {
    tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'distance_estimation',
      difficulty: scene.difficulty,
      questionText: `Using the 1-meter floor grid (1 grid cell = 1.0m, 2M scale bar shown in header), estimate the center-to-center straight-line distance in meters between mobile robot ${robot.id} and target beacon ${target.id}. Reply with a decimal number in meters (e.g., 8.4).`,
      answerType: 'distance_meters',
      referencedObjectIds: [robot.id, target.id],
      oracleParams: {
        originId: robot.id,
        targetId: target.id,
        toleranceMeters: ORACLE_THRESHOLDS.DISTANCE_ESTIMATION_TOLERANCE_METERS,
      },
    });
  }

  // 8. Safe-Zone Identification (identify sole occupant in SZ1 or verify whether R1 is inside SZ1)
  if (safetyZones.length > 0 && robot) {
    const primaryZone = safetyZones[0];
    const acceptedUniqueOccupant = tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'safe_zone_identification',
      difficulty: scene.difficulty,
      questionText: `Which labeled solid object is positioned completely inside emerald safety zone ${primaryZone.id}? Reply with its object ID (e.g., R1).`,
      answerType: 'label',
      referencedObjectIds: [primaryZone.id, ...solid.map((o) => o.id)],
      oracleParams: { mode: 'identify_object_in_zone', zoneId: primaryZone.id },
    });
    if (!acceptedUniqueOccupant) {
      tryAcceptCandidate({
        imageId: scene.imageFilename,
        sceneId: scene.sceneId,
        category: 'safe_zone_identification',
        difficulty: scene.difficulty,
        questionText: `Is mobile robot ${robot.id} completely inside emerald safety zone ${primaryZone.id}? Reply with "yes" or "no".`,
        answerType: 'boolean_yes_no',
        allowedAnswers: ['yes', 'no'],
        referencedObjectIds: [robot.id, primaryZone.id],
        oracleParams: { mode: 'inside_zone_check', subjectId: robot.id, zoneId: primaryZone.id },
      });
    }
  }

  // 9. Obstacle Identification
  if (robot && target) {
    const path = computeRobotTargetPathAnalysis(robot, target, solid, scene.pixelsPerMeter);
    const corridorHazards = path.blockingObstacleIds.filter((id) => {
      const obj = getObjectById(scene, id);
      return obj && (obj.type === 'obstacle' || obj.type === 'barrier');
    });
    let acceptedObs = false;
    if (!path.ambiguousBorderline && corridorHazards.length === 1) {
      acceptedObs = tryAcceptCandidate({
        imageId: scene.imageFilename,
        sceneId: scene.sceneId,
        category: 'obstacle_identification',
        difficulty: scene.difficulty,
        questionText: `Which hazard obstacle or barrier directly blocks the straight-line path from ${robot.id} to ${target.id}? Reply with its object ID (e.g., OB1 or BR1).`,
        answerType: 'label',
        referencedObjectIds: [robot.id, target.id, ...hazards.map((h) => h.id)],
        oracleParams: { mode: 'blocking_corridor', robotId: robot.id, targetId: target.id },
      });
    }
    if (!acceptedObs && hazards.length > 0) {
      tryAcceptCandidate({
        imageId: scene.imageFilename,
        sceneId: scene.sceneId,
        category: 'obstacle_identification',
        difficulty: scene.difficulty,
        questionText: `Which hazard obstacle (OB*) or safety barrier (BR*) is closest to target beacon ${target.id}? Reply with its object ID.`,
        answerType: 'label',
        referencedObjectIds: [target.id, ...hazards.map((h) => h.id)],
        oracleParams: { mode: 'nearest_hazard_to_anchor', anchorId: target.id },
      });
    }
  }

  // 10. Path Blocked or Clear
  if (robot && target) {
    tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'path_blocked_or_clear',
      difficulty: scene.difficulty,
      questionText: `Is the direct straight-line navigation path from mobile robot ${robot.id} to target beacon ${target.id} blocked or clear? Reply with "blocked" or "clear".`,
      answerType: 'boolean_path',
      allowedAnswers: ['blocked', 'clear'],
      referencedObjectIds: [robot.id, target.id],
      oracleParams: { robotId: robot.id, targetId: target.id },
    });
  }

  // 11. Target Object Location
  if (target) {
    tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'target_object_location',
      difficulty: scene.difficulty,
      questionText: `In which quadrant of the warehouse floor is target beacon ${target.id} located? Reply with one of: "top-left", "top-right", "bottom-left", "bottom-right".`,
      answerType: 'quadrant',
      allowedAnswers: ['top-left', 'top-right', 'bottom-left', 'bottom-right'],
      referencedObjectIds: [target.id],
      oracleParams: { targetId: target.id },
    });
  }

  // 12. Multi-Step Spatial & Warehouse Navigation Reasoning
  if (robot && target) {
    const acceptedStep1 = tryAcceptCandidate({
      imageId: scene.imageFilename,
      sceneId: scene.sceneId,
      category: 'multi_step_spatial_reasoning',
      difficulty: scene.difficulty,
      questionText: `First find the warehouse box (B*) nearest to mobile robot ${robot.id}. Is that box to the left or to the right of target beacon ${target.id}? Reply with "left" or "right".`,
      answerType: 'relation',
      allowedAnswers: ['left', 'right'],
      referencedObjectIds: [robot.id, target.id, ...boxes.map((b) => b.id)],
      oracleParams: { mode: 'nearest_box_lr_of_target', robotId: robot.id, targetId: target.id },
    });

    if (!acceptedStep1 && hazards.length > 0) {
      tryAcceptCandidate({
        imageId: scene.imageFilename,
        sceneId: scene.sceneId,
        category: 'multi_step_spatial_reasoning',
        difficulty: scene.difficulty,
        questionText: `First find the hazard obstacle or barrier (OB* or BR*) closest to target beacon ${target.id}. Is that hazard above or below mobile robot ${robot.id}? Reply with "above" or "below".`,
        answerType: 'relation',
        allowedAnswers: ['above', 'below'],
        referencedObjectIds: [robot.id, target.id, ...hazards.map((h) => h.id)],
        oracleParams: { mode: 'nearest_hazard_ab_of_robot', robotId: robot.id, targetId: target.id },
      });
    }
  }

  return { verifiedQuestions, rejectedCandidates };
}

export type GenerateDatasetBundleOptions = Partial<SceneGenerationConfig>;

export function generateDatasetBundle(
  options: GenerateDatasetBundleOptions = {}
): GeneratedDatasetBundle {
  const sceneConfig = resolveSceneGenerationConfig({
    ...options,
    baseSeed: options.baseSeed ?? DEFAULT_BASE_SEED,
    sceneCount: options.sceneCount ?? 24,
  });

  const scenes = generateBenchmarkScenes(sceneConfig.sceneCount, sceneConfig.baseSeed, sceneConfig);

  const questions: BenchmarkQuestion[] = [];
  const rejectedCandidates: RejectedQuestionCandidate[] = [];
  const tasksPerScene: number[] = [];

  for (const scene of scenes) {
    const result = generateValidatedQuestionsForScene(scene);
    questions.push(...result.verifiedQuestions);
    rejectedCandidates.push(...result.rejectedCandidates);
    tasksPerScene.push(result.verifiedQuestions.length);
  }

  const coveredSet = new Set<QuestionCategory>(questions.map((q) => q.category));
  const categoriesCovered = ALL_QUESTION_CATEGORIES.filter((c) => coveredSet.has(c));

  const rejectionBreakdown: Record<RejectionCode, number> = {
    insufficient_evidence: 0,
    multiple_answers: 0,
    overlapping_objects: 0,
    unsupported_scene: 0,
    ambiguous_geometry: 0,
    oracle_mismatch: 0,
  };
  for (const rc of rejectedCandidates) {
    rejectionBreakdown[rc.rejectionCode] += 1;
  }

  const totalCandidates = questions.length + rejectedCandidates.length;
  const ambiguityRejectionRate =
    totalCandidates > 0 ? round1((rejectedCandidates.length / totalCandidates) * 100) : 0;
  const invalidQuestionCount =
    rejectionBreakdown.insufficient_evidence +
    rejectionBreakdown.unsupported_scene +
    rejectionBreakdown.oracle_mismatch;
  const invalidQuestionRate =
    totalCandidates > 0 ? round1((invalidQuestionCount / totalCandidates) * 100) : 0;

  const validationSummary: ValidationSummary = {
    totalGeneratedCandidates: totalCandidates,
    verifiedCount: questions.length,
    rejectedCount: rejectedCandidates.length,
    ambiguityRejectionRate,
    invalidQuestionRate,
    rejectionBreakdown,
    rejectionReasons: rejectedCandidates.map((r) => ({
      sceneId: r.sceneId,
      category: r.category,
      rejectionCode: r.rejectionCode,
      reason: r.reason,
    })),
    categoriesCovered,
    minTasksPerScene: tasksPerScene.length ? Math.min(...tasksPerScene) : 0,
    maxTasksPerScene: tasksPerScene.length ? Math.max(...tasksPerScene) : 0,
  };

  const cmdParts = [
    'npx --yes tsx src/visionbench/generateSubmission.ts',
    `--seed ${sceneConfig.baseSeed}`,
    `--scenes ${sceneConfig.sceneCount}`,
  ];
  if (sceneConfig.difficultyMode !== 'mixed') {
    cmdParts.push(`--difficulty ${sceneConfig.difficultyMode}`);
  }
  if (sceneConfig.density !== 'standard') {
    cmdParts.push(`--density ${sceneConfig.density}`);
  }

  const configSuffix =
    sceneConfig.difficultyMode === 'mixed' && sceneConfig.density === 'standard'
      ? ''
      : `-${sceneConfig.difficultyMode}-${sceneConfig.density}`;

  return {
    datasetId: `godx-visionbench-s${sceneConfig.baseSeed}-n${sceneConfig.sceneCount}${configSuffix}`,
    name: 'GOD-X VisionBench Pro',
    tagline: 'Can AI Really See?',
    version: VISIONBENCH_VERSION,
    datasetVersion: VISIONBENCH_DATASET_VERSION,
    generatorVersion: VISIONBENCH_GENERATOR_VERSION,
    questionGenerationVersion: VISIONBENCH_QUESTION_GEN_VERSION,
    oracleVersion: VISIONBENCH_ORACLE_VERSION,
    baseSeed: sceneConfig.baseSeed,
    sceneCount: sceneConfig.sceneCount,
    sceneConfig,
    reproduceCommand: cmdParts.join(' '),
    provenance: 'DETERMINISTIC_CODE_GENERATED_AND_ORACLE_VERIFIED',
    scenes,
    questions,
    rejectedCandidates,
    validationSummary,
  };
}
