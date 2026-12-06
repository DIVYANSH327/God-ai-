# Dataset Card — GOD-X VisionBench Pro

## Dataset Summary

- **Dataset Name:** GOD-X VisionBench Pro (Warehouse Robotics Visual Task Factory)
- **Dataset ID:** `godx-visionbench-s20261206-n24`
- **Dataset Version:** `2.0.0`
- **Generator / Oracle Version:** `2.0.0` / `2.0.0`
- **Provenance:** `DETERMINISTIC_CODE_GENERATED_AND_ORACLE_VERIFIED`
- **License / Origin:** Original deterministic synthetic benchmark generated programmatically inside GOD-X (zero scraped web images, zero third-party copyrighted assets, zero PII).

## Configuration & Reproducibility

| Parameter | Value |
| --- | --- |
| `baseSeed` | `20261206` |
| `sceneCount` | `24` |
| `difficultyMode` | `mixed` |
| `density` | `standard` |
| `imageResolution` | `800x600` PNG (RGBA) |
| `pixelsPerMeter` | `40` (1 grid square = 1.0m) |
| `reproduceCommand` | `npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24` |

## Object Ontology (7 Warehouse Classes)

1. `mobile_robot` (`R*`, cyan circular chassis with heading marker)
2. `target_object` (`T*`, magenta bullseye beacon)
3. `box` (`B*`, amber crate)
4. `shelf` (`S*`, steel-blue rectangular storage rack)
5. `barrier` (`BR*`, yellow-and-black striped hazard barrier)
6. `obstacle` (`OB*`, red-orange crossed hazard obstacle)
7. `safety_zone` (`SZ*`, translucent emerald hatched floor zone)

## Split by Difficulty

| Difficulty | Scenes | Verified Tasks |
| --- | --- | --- |
| `easy` | 8 | 96 |
| `medium` | 8 | 93 |
| `hard` | 8 | 95 |

## Task Distribution Across Categories (284 Verified Tasks)

| Category ID | Display Label | Verified Tasks |
| --- | --- | --- |
| `object_counting` | Object Counting | 24 |
| `object_identification` | Object Identification | 24 |
| `left_right_relation` | Left / Right Spatial | 24 |
| `above_below_relation` | Above / Below Spatial | 24 |
| `nearest_object` | Nearest Object | 24 |
| `distance_comparison` | Distance Comparison | 24 |
| `distance_estimation` | Distance Estimation (m) | 24 |
| `safe_zone_identification` | Safe-Zone Identification | 24 |
| `obstacle_identification` | Obstacle Identification | 23 |
| `path_blocked_or_clear` | Path Blocked / Clear | 24 |
| `target_object_location` | Target Location | 24 |
| `multi_step_spatial_reasoning` | Multi-Step Navigation | 21 |

## Quality Assurance & Known Limitations

- **Verified Tasks:** 284 / 344 candidates (60 rejected, ambiguity rejection rate 17.4%).
- **2D Top-Down Synthetic Domain:** Scenes represent clean orthographic top-down warehouse floor plans designed to isolate pure visual-spatial reasoning without photographic noise; they complement rather than replace real-camera perception (which GOD-X provides separately in Live Camera Vision AI).
- **Sample Evaluation Provenance:** `SAMPLE_RESULTS.json` included in this package was generated with `real_ai` (`isSimulated=false`). Live Gemini Vision evaluation requires configuring `GEMINI_API_KEY`.
