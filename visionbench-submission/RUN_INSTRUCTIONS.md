# Run Instructions — GOD-X VisionBench Pro

## Prerequisites

- Node.js 22+ and npm installed
- Dependencies installed via `npm install`
- Optional (for live Gemini Vision evaluation): `GEMINI_API_KEY` configured in environment or `.env`

## 1. Run Complete Automated Test Suite

Run all VisionBench Pro unit, oracle, ambiguity-rejection, scoring, and reproducibility tests:

```bash
npx --yes tsx --test src/visionbench/visionBench.test.ts src/visionbench/liveCamera.test.ts
```

Run the full GOD-X TypeScript & type-check suite:

```bash
npx tsc --noEmit
npx --yes tsx --test $(find src -name '*.test.ts' | sort)
```

## 2. Reproduce the Synthetic Dataset & Submission Package (Offline Deterministic Harness)

Reproduces identical PNG scenes, `SAMPLE_TASKS.jsonl`, `SAMPLE_RESULTS.json`, and all submission documentation bit-for-bit:

```bash
npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24
```

Custom seed, difficulty, and density examples:

```bash
# Hard-only dense warehouse stress test (12 scenes, custom seed)
npx --yes tsx src/visionbench/generateSubmission.ts --seed 991234 --scenes 12 --difficulty hard --density dense

# Easy sparse layout baseline
npx --yes tsx src/visionbench/generateSubmission.ts --seed 424242 --scenes 10 --difficulty easy --density sparse
```

## 3. Run Live Gemini Vision Model Evaluation

Requires `GEMINI_API_KEY` to be set in your environment (never hardcode API keys in source files):

```bash
export GEMINI_API_KEY="your-api-key-here"
npx --yes tsx src/visionbench/generateSubmission.ts --seed 20261206 --scenes 24 --live-gemini --model gemini-4-hydrogen
```

> If `GEMINI_API_KEY` is not set, `--live-gemini` refuses to fabricate live scores and exits with a clear unavailability error.

## 4. Launch Interactive GOD-X VisionBench Dashboard

```bash
npm run dev
```

Open `http://localhost:3000`, navigate to **VisionBench** (via **Tools → VisionBench**), select the **Scene Factory & Oracle** or **Model Evaluation** tab to configure seeds, difficulty modes, and densities, inspect oracle calculations and rejected candidates, run evaluations, and export artifacts.
