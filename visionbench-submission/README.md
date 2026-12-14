# GOD-X VisionBench Pro — Innodata Frontier AI Hackathon 2026

**Track:** Visual Task Factory — Synthetic Warehouse Robotics Visual Reasoning  
**Integrated Platform:** GOD-X AI Platform (`src/visionbench/`)  
**Dataset ID:** `godx-visionbench-s20261206-n24` · **Version:** `2.0.0-pro`

## Executive Summary

**GOD-X VisionBench Pro** is a deterministic, reusable visual benchmark factory built inside the existing GOD-X platform to test whether multimodal vision models genuinely understand warehouse robotics geometry, spatial layout, distances, safety zones, and blocked navigation corridors — rather than relying on text priors.

Every benchmark task is generated from a seeded structured warehouse scene representation, rendered to a crisp top-down PNG with a visible 1-meter floor grid and 2-meter header scale bar, and scored against an **independent geometric answer oracle** that never invokes any LLM or vision model to compute or verify reference answers.

## Verified Snapshot (Seed `20261206`)

| Artifact / Metric | Verified Value |
| --- | --- |
| Deterministic PNG Warehouse Scenes | 24 (`images/vb-scene-001.png` … `vb-scene-024.png`) |
| Total Candidate Tasks Evaluated by Oracle | 344 |
| Oracle-Verified Valid Tasks | 284 |
| Rejected Ambiguous / Invalid Candidates | 60 (17.4% rejection rate) |
| Reasoning Categories Covered | 12 / 12 |
| Evaluation Provenance | `real_ai` (Simulated: `false`; 24 live Gemini evaluations across 3 scenes: `vb-scene-001` [12], `vb-scene-002` [11], `vb-scene-003` [1]; 24/24 within tolerance, 23/24 exact match; full 284-task dataset not yet live-evaluated) |

> **Honesty & Provenance Disclosure:** REAL AI MODEL EVALUATION — Evaluated live via `gemini-4-hydrogen` on a 24-task subset (3 of 24 scenes) using PNG images and questions only (zero metadata leakage). The remaining 260 oracle-verified tasks have not yet undergone live model evaluation.

## Submission Package Contents

| File | Description |
| --- | --- |
| `README.md` | Overview, verified metrics, and package directory |
| `ARCHITECTURE.md` | End-to-end system architecture and strict scene/oracle/model separation |
| `METHODOLOGY.md` | Deterministic scene synthesis, independent geometric oracle math, ambiguity thresholds, and scoring rules |
| `VALIDATION_REPORT.md` | Full validation audit trail, rejection breakdown, category accuracy, and error taxonomy |
| `SAMPLE_TASKS.jsonl` | Line-delimited verified warehouse benchmark tasks (284 tasks) |
| `SAMPLE_RESULTS.json` | Full structured evaluation run with reproducibility metadata and every per-question record |
| `DATASET_CARD.md` | Formal dataset card covering schema, object ontology, reasoning capabilities, and limitations |
| `RUN_INSTRUCTIONS.md` | Exact commands to reproduce datasets, run automated tests, and execute live Gemini Vision evaluation |
| `images/*.png` | 24 deterministically rendered 800×600 warehouse robotics PNG scenes |
