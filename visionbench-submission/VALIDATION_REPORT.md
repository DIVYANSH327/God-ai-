# GOD-X VisionBench Pro — Validation & Benchmark Report

**Tagline:** Can AI Really See?  
**Challenge Track:** Innodata Frontier AI Hackathon 2026 — Visual Task Factory (Warehouse Robotics)  
**Dataset ID:** `godx-visionbench-s20261206-n24`  
**Versions:** Dataset `2.0.0` · Generator `2.0.0` · Question Gen `2.0.0` · Oracle `2.0.0`  
**Base Seed:** `20261206` · **Difficulty Mode:** `mixed` · **Density:** `standard` · **Canvas:** `800x600` (`40px/m`)  
**Reproduce Command:** `npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24`  
**Dataset Provenance:** `DETERMINISTIC_CODE_GENERATED_AND_ORACLE_VERIFIED`

## 1. Synthetic Dataset & Independent Oracle Validation Summary

| Metric | Value |
| --- | --- |
| Generated Warehouse Scenes (PNG) | 24 |
| Total Candidate Tasks Generated | 344 |
| Oracle-Verified Valid Tasks | 284 |
| Rejected Ambiguous / Invalid Candidates | 60 |
| Ambiguity Rejection Rate | 17.4% |
| Invalid Question Rate | 0.9% |
| Task Categories Covered | 12 / 12 |
| Verified Tasks per Scene (min–max) | 11–12 |

### Rejection Code Breakdown

| Rejection Code | Meaning | Rejected Count |
| --- | --- | --- |
| `ambiguous_geometry` | Ambiguous Geometry (alignment / corridor / zone boundary) | 10 |
| `multiple_answers` | Multiple Valid Answers / Tie Margin | 34 |
| `overlapping_objects` | Overlapping / Straddling Objects | 13 |
| `unsupported_scene` | Question Unsupported by Scene Layout | 3 |
| `insufficient_evidence` | Insufficient Visual / Metadata Evidence | 0 |
| `oracle_mismatch` | Stored vs Recomputed Oracle Mismatch | 0 |

### Sample Rejected Candidates (Audit Trail)

| Scene | Category | Rejection Code | Reason |
| --- | --- | --- | --- |
| `vb-scene-001` | `object_identification` | `multiple_answers` | Ambiguous largest object: S1 (3720px²) and S2 (3572px²) differ by less than 12%. |
| `vb-scene-001` | `above_below_relation` | `ambiguous_geometry` | Ambiguous vertical alignment: /dy/=17px < 45px. |
| `vb-scene-001` | `safe_zone_identification` | `unsupported_scene` | Safety zone SZ1 contains zero solid objects for single-ID identification. |
| `vb-scene-002` | `object_identification` | `multiple_answers` | Ambiguous largest object: S1 (4601px²) and S2 (4140px²) differ by less than 12%. |
| `vb-scene-002` | `nearest_object` | `multiple_answers` | Ambiguous nearest object: distance margin 10.82px < 24px. |
| `vb-scene-002` | `multi_step_spatial_reasoning` | `multiple_answers` | Multi-step Step 1 ambiguous: nearest box margin 10.82px < 24px. |
| `vb-scene-002` | `multi_step_spatial_reasoning` | `ambiguous_geometry` | Multi-step fallback Step 2 ambiguous: /dy/=9px < 45px. |
| `vb-scene-003` | `object_identification` | `multiple_answers` | Ambiguous largest object: S2 (3914px²) and S1 (3900px²) differ by less than 12%. |
| `vb-scene-003` | `safe_zone_identification` | `overlapping_objects` | Object(s) OB1, S1 straddle safety zone SZ1 boundary; occupancy is visually ambiguous. |
| `vb-scene-004` | `safe_zone_identification` | `overlapping_objects` | Object(s) B2 straddle safety zone SZ1 boundary; occupancy is visually ambiguous. |
| `vb-scene-005` | `object_identification` | `multiple_answers` | Ambiguous largest object: S1 (4092px²) and S2 (3822px²) differ by less than 12%. |
| `vb-scene-005` | `safe_zone_identification` | `overlapping_objects` | Object(s) R2, T1 straddle safety zone SZ1 boundary; occupancy is visually ambiguous. |
| `vb-scene-006` | `object_identification` | `multiple_answers` | Ambiguous largest object: S1 (4576px²) and S2 (4428px²) differ by less than 12%. |
| `vb-scene-006` | `above_below_relation` | `ambiguous_geometry` | Ambiguous vertical alignment: /dy/=8px < 45px. |
| `vb-scene-007` | `object_identification` | `multiple_answers` | Ambiguous largest object: S2 (4687px²) and S1 (4400px²) differ by less than 12%. |

## 2. Evaluation Results

> **PROVENANCE DISCLOSURE:** REAL AI MODEL EVALUATION — Evaluated live via gemini-4-hydrogen using PNG images and questions only (zero metadata leakage).

| Metric | Value |
| --- | --- |
| Run ID | `vbrun-20261206-gemini-4-hydrogen-mxc6lfmw` |
| Timestamp | `2026-12-06T18:34:59.047Z` |
| Adapter / Model | Gemini Vision (Live AI Model) (`gemini-4-hydrogen`) |
| Provider Type | `real_ai` (Simulated: `false`) |
| Live AI Evaluations Completed | 24 (across 3 scenes: `vb-scene-001` [12], `vb-scene-002` [11], `vb-scene-003` [1]) |
| Evaluated Responses | 24 / 284 oracle-verified tasks (260 tasks remain un-evaluated by live AI) |
| Overall Accuracy (within tolerance) | **100%** (24/24 sample subset; 23/24 exact matches + 1 distance estimate within ±0.75m) |
| Spatial Reasoning Accuracy | 100% |
| Object Counting Accuracy | 100% |
| Distance Estimation Accuracy | 100% |
| Exact Match Count | 23 / 24 |
| Error Rate | 0% |
| Invalid Response Rate | 0% (0 responses) |
| Ambiguity Rejection Rate | 17.4% |
| Invalid Question Rate | 0.9% |
| Latency (avg / min / p95 / max) | 11806.5ms / 1467ms / 62658ms / 128181ms |

### Category-Wise Accuracy

| Category | Total | Correct | Errors | Accuracy |
| --- | --- | --- | --- | --- |
| Object Counting | 3 | 3 | 0 | 100% |
| Object Identification | 2 | 2 | 0 | 100% |
| Left / Right Spatial | 2 | 2 | 0 | 100% |
| Above / Below Spatial | 2 | 2 | 0 | 100% |
| Nearest Object | 2 | 2 | 0 | 100% |
| Distance Comparison | 2 | 2 | 0 | 100% |
| Distance Estimation (m) | 2 | 2 | 0 | 100% |
| Safe-Zone Identification | 2 | 2 | 0 | 100% |
| Obstacle Identification | 2 | 2 | 0 | 100% |
| Path Blocked / Clear | 2 | 2 | 0 | 100% |
| Target Location | 2 | 2 | 0 | 100% |
| Multi-Step Navigation | 1 | 1 | 0 | 100% |

### Error Analysis Breakdown

| Error Class | Count |
| --- | --- |
| Wrong Count | 0 |
| Missed Object | 0 |
| Incorrect Spatial Relation | 0 |
| Distance Estimation Error | 0 |
| Missed Obstacle / Blocked Path | 0 |
| Hallucinated Object ID | 0 |
| Invalid / Unparseable Response | 0 |
| Other Mismatch | 0 |
