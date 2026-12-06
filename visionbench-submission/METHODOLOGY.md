# GOD-X VisionBench Pro — Benchmark Methodology

**Question Generation Version:** `2.0.0` · **Oracle Version:** `2.0.0`

## 1. Warehouse Robotics Reasoning Capabilities

VisionBench Pro tests **12 structured question categories** covering all 10 warehouse robotics reasoning capabilities:

| # | Category ID | Competition Capability | Answer Type | Oracle Computation |
| --- | --- | --- | --- | --- |
| 1 | `object_counting` | Object counting | `number` | Exact count of objects matching `type` |
| 2 | `object_identification` | Robot, shelf & target identification | `label` | Argmax bounding-box area (ratio ≥ 1.12) or unique target ID |
| 3 | `left_right_relation` | Relative spatial relationships | `relation` | Sign of `subject.center.x - reference.center.x` (`|dx| ≥ 45px`) |
| 4 | `above_below_relation` | Relative spatial relationships | `relation` | Sign of `subject.center.y - reference.center.y` (`|dy| ≥ 45px`) |
| 5 | `nearest_object` | Multi-object spatial relationships | `label` | Argmin Euclidean distance from origin (margin ≥ 24px) |
| 6 | `distance_comparison` | Distance comparison & multi-object reasoning | `label` | Compare `d(origin, A)` vs `d(origin, B)` (`|dA - dB| ≥ 28px`) |
| 7 | `distance_estimation` | Metric distance estimation | `distance_meters` | `hypot(dx, dy) / pixelsPerMeter` (scored within `±0.75m`) |
| 8 | `safe_zone_identification` | Safe-zone identification | `label` / `boolean_yes_no` | Full AABB containment inside `SZ*` with ≥6px boundary margin |
| 9 | `obstacle_identification` | Obstacle detection | `label` | Unique corridor blocker via Liang-Barsky or nearest hazard |
| 10 | `path_blocked_or_clear` | Blocked-route reasoning | `boolean_path` | Minimum segment-to-AABB clearance vs `robotRadiusPx` |
| 11 | `target_object_location` | Target & shelf positioning | `quadrant` | Center vs canvas midpoints (axis margin ≥ 35px) |
| 12 | `multi_step_spatial_reasoning` | Warehouse navigation reasoning | `relation` | 2-step compositional chain (nearest object -> relative direction) |

## 2. Ambiguity & Invalid Task Rejection Rules

Every candidate task is audited by `validateBenchmarkQuestion(scene, question)`. A task is **rejected** and logged with a structured `rejectionCode` whenever any of the following occur:

- **`insufficient_evidence`**: Missing required fields, referenced object absent, or bounding box out-of-bounds / zero-area.
- **`overlapping_objects`**: Any two referenced solid objects overlap (`boxesOverlap(a, b, 0)`), objects are closer than 40px for distance estimation, or a solid object straddles a safety-zone boundary during occupant identification.
- **`multiple_answers`**: Tie or near-tie margins (nearest-object margin < 24px, distance comparison diff < 28px, largest-area ratio < 1.12, multiple corridor blockers, or multiple solid objects inside the same safety zone).
- **`ambiguous_geometry`**: Horizontal/vertical alignment separation < 45px, target within 35px of quadrant axes, corridor clearance inside the robot-radius deadzone (`[r - 8px, r + 14px]`), or object within 6px of a safety-zone perimeter.
- **`unsupported_scene`**: Scene lacks the object class or valid scale metadata required to answer the question.
- **`oracle_mismatch`**: Stored answer fails to match independent recomputation.

## 3. Scoring & Error Taxonomy

Responses from evaluated models are parsed by answer type (`number`, `distance_meters`, `boolean_yes_no`, `relation`, `quadrant`, `boolean_path`, `label`) and compared strictly against the oracle answer:

- **Distance Estimation Scoring**: Extracts decimal meters (e.g., `8.4`, `8.4m`, `~8.5 meters`) and marks correct when `|predicted - expected| <= 0.75m`.
- **Error Taxonomy (8 Failure Classes)**: `wrong_count`, `missed_object`, `incorrect_spatial_relation`, `distance_estimation_error`, `missed_obstacle`, `hallucinated_object`, `invalid_response`, and `other_mismatch`.
- **Honest Provenance**: Real Gemini Vision runs and offline deterministic test harness runs are strictly separated via `providerKind` and `isSimulated`. Missing `GEMINI_API_KEY` is reported transparently as unavailable and never masked as a live run.
