# GOD-X VisionBench — Setup & Reproducibility Guide

## 1. Prerequisites

- **Node.js**: v20+ (verified on Node.js `v22.23.5`)
- **Python 3**: Optional (only required to run existing GOD-X Sentinel Python unit tests)
- **No extra native dependencies**: PNG rendering uses built-in `node:zlib` (no Cairo, Canvas, or Sharp binaries required).

## 2. Install Dependencies

From the repository root:

```bash
npm install
```

## 3. Environment Configuration

VisionBench works out-of-the-box for deterministic dataset generation, PNG rendering, independent oracle verification, exports, and offline pipeline testing with **zero required API keys**.

To enable **live Gemini Vision model evaluations** (`gemini-4-hydrogen`), set:

```bash
GEMINI_API_KEY=your_google_ai_studio_api_key
```

> **Transparency Note:** When `GEMINI_API_KEY` is not configured, the live `GeminiVisionAdapter` reports `available: false` and refuses to run. The dashboard and CLI instead make the clearly labeled **Offline Pipeline Test Harness (`isSimulated: true`, NOT a real AI model)** available for reproducible scoring and error-analysis testing.

## 4. Run the Application Locally

Start the GOD-X + VisionBench full-stack dev server on port 3000:

```bash
npm run dev
```

1. Open `http://localhost:3000` in your browser.
2. Click **Inspect Preview Workspace** (or sign in with Google).
3. In the left navigation sidebar under **Global Research (GRI v0.5)**, click **GOD-X VisionBench**.
4. Click **Run 9-Step Demo** to execute the complete end-to-end visual benchmark flow.

## 5. Reproduce the Exact Submission Dataset via CLI

Regenerate all 24 PNG images, `SAMPLE_DATASET.json`, `SAMPLE_DATASET.jsonl`, `SAMPLE_DATASET.csv`, `SAMPLE_RESULTS.json`, and `VALIDATION_REPORT.md` bit-for-bit:

```bash
npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24
```

To evaluate using live Gemini Vision (requires `GEMINI_API_KEY` in environment):

```bash
npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24 --live-gemini
```

## 6. Run Automated Test Suites

Run the VisionBench unit & integration tests:

```bash
npx --yes tsx --test src/visionbench/visionBench.test.ts
```

Run the complete GOD-X regression test suite (151 TypeScript tests, 13 official Firebase Firestore Rules Emulator tests across 22 entities, and 7 Sentinel Python tests):

```bash
npm test
npm run test:rules
npm run test:python
```

Run production build & TypeScript check:

```bash
npm run lint
npm run build
```
