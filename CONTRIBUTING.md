# Contributing to GOD-X

Thank you for contributing to **GOD-X**. This project prioritizes verifiable engineering, defensive cybersecurity hygiene, and transparent scientific reporting.

---

## 1. Local Development Setup

### Prerequisites
* Node.js `v22+`
* `bun` `1.4+` (or `npm`)
* Python `3.11+` (for Sentinel agent tests)
* OpenJDK `21+` and Firebase CLI (for official Firestore Rules Emulator tests)

### Bootstrap
```bash
bun install --frozen-lockfile
cp .env.example .env
# Populate local non-production values in .env (never commit .env)
npm run dev
```

---

## 2. Mandatory Verification Before Opening a Pull Request

Every pull request must run and report results from the applicable verification commands:

```bash
# 1. TypeScript unit & security regression tests
npm test

# 2. Official Firebase Firestore Rules Emulator tests (all 22 entities)
npm run test:rules
npm run lint:rules

# 3. Python Sentinel agent tests
npm run test:python

# 4. TypeScript typecheck & production bundle build
npm run lint
npm run build

# 5. Dependency vulnerability audit
bun audit
```

---

## 3. Non-Negotiable Security Rules

Contributors **must not**:
1. **Commit secrets or credentials**: Never commit `.env`, API keys, private keys, service account JSON files, or real user data.
2. **Expose server secrets to browser bundles**: Never prefix private secrets with `VITE_` or import server credentials into client code.
3. **Weaken security controls**: Do not weaken `firestore.rules`, authentication middleware (`requireVerifiedFirebaseUser` / `requireVerifiedAdmin`), rate limits, PostgreSQL fail-closed TLS, Quantum Shield Cloud KMS fail-closed startup, CSP, explicit CORS allowlists, Kaggle raw-body HMAC/replay checks, or server-backed Emergency Stop enforcement to make tests pass.
4. **Trust client-supplied governance flags**: Tenant ownership, admin roles, and Emergency Stop states must always be resolved from trusted server-side state or cryptographically verified JWT claims.
5. **Add offensive exploit tooling**: Sentinel, GRI, and GOD-X LLM datasets are strictly defensive cybersecurity research and engineering modules.

---

## 4. Dataset, Benchmark & Model Honesty Standards

* **No fabricated provenance**: Clearly distinguish original-authored examples (`original_authored`) from externally referenced material, with accurate licence metadata.
* **No circular evaluation**: VisionBench ground-truth answers must remain computed solely by deterministic geometric code (`src/visionbench/questionOracle.ts`) with zero LLM involvement, and evaluated models must receive only PNG images + question text.
* **No overstated claims**:
  * Never describe prepared datasets or Colab notebooks as trained custom model weights.
  * Never generalize partial sample evaluation scores (e.g., 24/284 VisionBench tasks across 3 scenes) as full-dataset results.
  * Never claim live external cloud verification unless executed against the live cloud service.

---

## 5. Pull Request Checklist

- [ ] Code changes are scoped, modular, and strictly typed (`npm run lint` passes with 0 errors).
- [ ] All relevant tests pass (`npm test`, `npm run test:rules`, `npm run test:python`).
- [ ] `npm run build` succeeds cleanly.
- [ ] Any new environment variables are documented in `.env.example` (placeholders only, no secrets).
- [ ] Any new Firestore entities are added to `firebase-blueprint.json`, protected in `firestore.rules`, and covered in `firestore.rules.test.ts`.
- [ ] Documentation (`README.md`, `ARCHITECTURE.md`, `SECURITY.md`, `CHANGELOG.md`) is updated to match actual behavior.
