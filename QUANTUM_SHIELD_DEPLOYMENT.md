# GOD Quantum Shield v1.0 — Deployment, Key Management & Rotation Guide

This guide documents how to deploy **AI GOD (GOD-X)** with **GOD Quantum Shield v1.0** to **Google Cloud Run**, backed by **Google Cloud KMS** and **Google Secret Manager**.

> **Security Realism Notice:** No software architecture is unhackable. Quantum Shield v1.0 implements defense-in-depth using NIST-standardized and Cure53-audited primitives (`AES-256-GCM`, `HKDF-SHA-384`, `Argon2id`, `ML-KEM-768` FIPS 203, `ML-DSA-65` FIPS 204), fail-closed production guards, replay protection, and audit logging. Operational security still depends on IAM least privilege, timely patching, and KMS key governance.

---

## 1. Cryptographic Architecture Summary

| Layer | Algorithm / Standard | Implementation | Scope |
|---|---|---|---|
| Data Encryption | **AES-256-GCM** (96-bit random IV, 128-bit tag, AAD-bound) | Node.js OpenSSL (`node:crypto`) | Application envelope encryption with per-record 256-bit DEKs |
| Envelope Key Wrapping | **Google Cloud KMS** (fail-closed in `NODE_ENV=production`) | `@google-cloud/kms` | Wraps/unwraps per-record DEKs; zero plaintext master keys in Firestore |
| Post-Quantum KEM | **ML-KEM-768** (NIST FIPS 203) | `@noble/post-quantum` (Cure53 audited) | Post-quantum session key establishment + HKDF-SHA-384 derivation |
| Post-Quantum Signatures | **ML-DSA-65** (NIST FIPS 204) | `@noble/post-quantum` (Cure53 audited) | Unique per-agent identities, signed agent outputs, signed software releases |
| Key Derivation | **HKDF-SHA-384** (RFC 5869) | Node.js OpenSSL (`crypto.hkdfSync`) | Domain-separated, version-bound subkeys |
| Password Hashing | **Argon2id** (RFC 9106, `m=65536 KiB`, `t=3`, `p=1`) | `@noble/hashes` (Cure53 audited) | PHC-encoded hashes with hard minimum security floor |
| Transport Security | **TLS 1.3** + HSTS (`max-age=31536000; includeSubDomains`) | Cloud Run / External Load Balancer | Honest runtime inspection; never claims PQ-TLS unless verified |

---

## 2. Prerequisites: Google Cloud KMS & Secret Manager Setup

Replace `<PROJECT_ID>`, `<REGION>` (e.g., `us-central1`), and `<RUNTIME_SA>` (your Cloud Run service account email).

### 2.1 Enable Required APIs

```bash
gcloud services enable \
  run.googleapis.com \
  cloudkms.googleapis.com \
  secretmanager.googleapis.com \
  --project="<PROJECT_ID>"
```

### 2.2 Create Cloud KMS Key Ring & Auto-Rotating Envelope Key

```bash
gcloud kms keyrings create god-quantum-shield-ring \
  --location="<REGION>" \
  --project="<PROJECT_ID>"

gcloud kms keys create god-envelope-kek \
  --location="<REGION>" \
  --keyring="god-quantum-shield-ring" \
  --purpose="encryption" \
  --protection-level="software" \
  --rotation-period="90d" \
  --next-rotation-time="$(date -u -d '+90 days' +%Y-%m-%dT%H:%M:%SZ)" \
  --project="<PROJECT_ID>"
```

The resulting KMS resource name to supply as `GOD_KMS_KEY_RESOURCE` is:
`projects/<PROJECT_ID>/locations/<REGION>/keyRings/god-quantum-shield-ring/cryptoKeys/god-envelope-kek`

### 2.3 Grant Least-Privilege KMS IAM to Cloud Run Runtime Service Account

```bash
gcloud kms keys add-iam-policy-binding god-envelope-kek \
  --location="<REGION>" \
  --keyring="god-quantum-shield-ring" \
  --member="serviceAccount:<RUNTIME_SA>" \
  --role="roles/cloudkms.cryptoKeyEncrypterDecrypter" \
  --project="<PROJECT_ID>"
```

### 2.4 Store Application Secrets in Google Secret Manager

Generate a high-entropy `GOD_INGEST_TOKEN` (minimum 32 random bytes):

```bash
openssl rand -base64 48 | tr -d '\n' | gcloud secrets create GOD_INGEST_TOKEN \
  --data-file=- \
  --replication-policy="automatic" \
  --project="<PROJECT_ID>"

printf '%s' "<YOUR_GEMINI_API_KEY>" | gcloud secrets create GEMINI_API_KEY \
  --data-file=- \
  --replication-policy="automatic" \
  --project="<PROJECT_ID>"
```

Grant secret access to the Cloud Run service account:

```bash
for SECRET in GOD_INGEST_TOKEN GEMINI_API_KEY; do
  gcloud secrets add-iam-policy-binding "$SECRET" \
    --member="serviceAccount:<RUNTIME_SA>" \
    --role="roles/secretmanager.secretAccessor" \
    --project="<PROJECT_ID>"
done
```

---

## 3. Deploying to Google Cloud Run (TLS 1.3 Policy)

```bash
gcloud run deploy god-x-command-center \
  --source . \
  --region "<REGION>" \
  --project "<PROJECT_ID>" \
  --service-account "<RUNTIME_SA>" \
  --set-env-vars "NODE_ENV=production,GOD_INGEST_STRICT_REPLAY=true,GOD_KMS_KEY_RESOURCE=projects/<PROJECT_ID>/locations/<REGION>/keyRings/god-quantum-shield-ring/cryptoKeys/god-envelope-kek" \
  --set-secrets "GEMINI_API_KEY=GEMINI_API_KEY:latest,GOD_INGEST_TOKEN=GOD_INGEST_TOKEN:latest" \
  --allow-unauthenticated
```

### Transport & TLS 1.3 Notes
1. Cloud Run terminates HTTPS at Google Front End (GFE) and negotiates **TLS 1.3** with modern clients.
2. To enforce strict TLS 1.3 minimum policy (blocking TLS 1.2) and inspect negotiated cipher suites / post-quantum key exchange groups (e.g., X25519MLKEM768) at the edge, place Cloud Run behind a **Google Cloud External Application Load Balancer** with a **Modern / Restricted SSL Policy** configured for `min-tls-version=TLS_1_3`.
3. Quantum Shield's `GET /api/quantum-shield/health` reports `quantumResistantTransportVerified: false` whenever TLS terminates upstream of Node.js so the dashboard never makes an unverified PQ-TLS claim.

---

## 4. Key Rotation Instructions (Standard Operating Procedure)

### 4.1 Scheduled Envelope Key Rotation (Zero Downtime)
1. **Cloud KMS Primary Version:** Cloud KMS automatically rotates `god-envelope-kek` every 90 days (or manually trigger via `gcloud kms keys versions create --key=god-envelope-kek --keyring=god-quantum-shield-ring --location=<REGION>` and set primary).
2. **Application Logical Key Version:** Sign in to GOD-X → open **Quantum Shield** → enter a rotation reason → click **Rotate Active Key** (`POST /api/quantum-shield/keys/rotate`).
   - New envelopes immediately encrypt with the new active version (`vN+1`).
   - Prior versions transition to `decrypt_only` so existing encrypted records remain readable.
3. **Re-Wrap Historical Data:** Re-encrypt archived envelopes using `rewrapEnvelopeToActiveKey()` before retiring legacy versions.

### 4.2 Rotating `GOD_INGEST_TOKEN` (Kaggle Webhook Secret)
1. Add a new secret version in Secret Manager (`gcloud secrets versions add GOD_INGEST_TOKEN --data-file=-`).
2. Update Kaggle Notebook Secrets (`Add-ons → Secrets → GOD_INGEST_TOKEN`).
3. Deploy/roll the Cloud Run revision so `latest` is picked up, then disable the previous Secret Manager version.

---

## 5. Emergency Revocation & Recovery Playbook

### 5.1 Suspected Envelope Key Compromise
1. Open **Quantum Shield** → **Key Versions & Emergency Revocation** → click **Revoke** on the affected key version (`POST /api/quantum-shield/keys/revoke`).
   - Decryption under the revoked version is blocked immediately.
   - If the active version was revoked, Quantum Shield automatically provisions a clean replacement version (`vN+1`).
2. In Google Cloud KMS, disable or destroy the compromised CryptoKeyVersion:
   ```bash
   gcloud kms keys versions disable <VERSION_NUMBER> \
     --key="god-envelope-kek" \
     --keyring="god-quantum-shield-ring" \
     --location="<REGION>" \
     --project="<PROJECT_ID>"
   ```

### 5.2 Suspected Specialist Agent Credential Compromise
1. Open **Quantum Shield** → **ML-DSA-65 Agent Identity Verification Registry** → click **Revoke** for the affected agent (`POST /api/quantum-shield/agents/revoke`).
2. All subsequent message verifications or signing attempts for that agent immediately fail and log a critical audit alert.
3. After remediation, click **Re-Issue Key** (`POST /api/quantum-shield/agents/reissue`) to mint a fresh short-lived ML-DSA-65 keypair.

---

## 6. Hardened Kaggle Ingestion Request Headers

When `GOD_INGEST_STRICT_REPLAY=true` (default), `POST /api/integrations/kaggle/runs` requires:

- `Authorization: Bearer <GOD_INGEST_TOKEN>`
- `X-GOD-Request-Id`: unique 8–128 char identifier (e.g., `kgl-<uuid4>`) — reused IDs return `409 Conflict`
- `X-GOD-Timestamp`: Unix epoch seconds or ISO-8601 UTC timestamp within **±300 seconds** — stale timestamps return `401 Unauthorized`
- `X-GOD-Signature` *(recommended)*: `sha384=<hex>` HMAC-SHA-384 over `"{timestamp}.{requestId}.{canonicalJsonBody}"` keyed with `GOD_INGEST_TOKEN`

See the copy-ready Python snippet inside **Kaggle Research Lab** in the GOD-X dashboard.
