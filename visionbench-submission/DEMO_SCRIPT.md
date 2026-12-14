# GOD-X VisionBench — Live Hackathon Demo Script (3–5 Minutes)

**Title:** GOD-X VisionBench — *Can AI Really See?*  
**Track:** Visual Task Factory (Warehouse Robotics Synthetic Visual Reasoning)

---

## Pre-Demo Checklist

1. Server running locally at `http://localhost:3000` (`npm run dev`).
2. Browser open to **GOD-X → GOD-X VisionBench** (accessible directly via Preview Workspace or Google Sign-In).
3. Optional: If `GEMINI_API_KEY` is set in Settings > Secrets, select **Gemini Vision (Live AI Model)**; otherwise keep **Offline Pipeline Test Harness (Simulated — NOT Real AI)** selected and explicitly note the transparent simulated provenance banner.

---

## 9-Step Live Walkthrough

### Step 1–2: Deterministic Warehouse Scene Generation (`Overview & Demo` → `Scene Factory & Oracle`)
- **Action:** Click **Run 9-Step Demo** at the top right of **GOD-X VisionBench**.
- **Talking Point:** *"Every time we pass seed `20261206`, VisionBench generates 24 warehouse robotics scenes (`800×600` PNGs) bit-for-bit deterministically with mobile robots (`R1`), boxes (`B*`), shelves (`S*`), barriers (`BR*`), hazard obstacles (`OB*`), safety zones (`SZ*`), and target beacons (`T1`)."*
- **Visual Proof:** Point to the live 9-step checklist (`[GENERATED]` tags) and click **Inspect Scene →** to view `vb-scene-001.png`. Toggle **Show BBox Overlay** to overlay the exact mathematical bounding boxes and Liang-Barsky robot-to-target corridor directly on top of the PNG.

### Step 3–4: Multi-Category Question Generation & Independent Answer Oracle (`Scene Factory & Oracle`)
- **Action:** Scroll down to the **Independent Oracle Tasks** table and **Automated Ambiguity Filter Log**.
- **Talking Point:** *"No AI model ever generates our ground truth. Our independent geometric oracle computes answers across all 12 reasoning categories directly from scene coordinates and bounding boxes — and automatically rejects ambiguous borderline cases. Across 24 scenes, 344 candidates were generated, 284 passed independent verification, and 60 borderline/invalid cases were rejected."*

### Step 5–7: Provider-Independent Evaluation & Category Metrics (`Model Evaluation`)
- **Action:** Switch to the **Model Evaluation** tab.
- **Talking Point:** *"VisionBench decouples model providers from benchmark logic. Live Gemini multimodal evaluations receive only the rendered PNG and question — zero metadata leakage. When no external API key is attached, our clearly labeled Offline Pipeline Test Harness lets us verify exact, normalized, numeric, spatial, and invalid-response scoring end-to-end without fabricating AI results."*
- **Visual Proof:** Highlight the **Category-Wise Benchmark Breakdown** table (12 categories), the **Evaluated Responses** table (noting that the bundled `SAMPLE_RESULTS.json` covers 24 live Gemini evaluations across 3 scenes out of 284 oracle-verified tasks), and **Experiment History**.

### Step 8: Visual Error Analysis Workbench (`Error Analysis`)
- **Action:** Switch to the **Error Analysis** tab and filter by **Hallucinated ID**, **Missed Obstacle**, and **Wrong Count**.
- **Talking Point:** *"An accuracy score alone doesn't help robotics engineers debug perception failures. VisionBench automatically classifies every failure — wrong counts, missed objects, spatial inversions, missed corridor obstacles, hallucinated non-existent object IDs, and invalid responses — displaying the exact PNG scene, oracle formula, ground truth, and model answer side-by-side."*
- **Action:** Click **Open with BBox Overlay** on any error card to jump directly back to the exact geometric proof.

### Step 9: One-Click Exports & Bit-for-Bit Reproducibility (`Export & Reproducibility`)
- **Action:** Switch to the **Export & Reproducibility** tab.
- **Talking Point:** *"Every artifact is exportable in JSON, ML-ready JSONL, evaluation CSV, PNG images, and Markdown Benchmark Reports — and anyone can reproduce our entire 24-scene submission dataset bit-for-bit with a single CLI command."*
- **Closing Command Shown:** `npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24`
