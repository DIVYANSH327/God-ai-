# API keys and public endpoint security

## Secret handling

The following values are server-side secrets and must be stored in a deployment secret manager or private environment variables only:

- `GEMINI_API_KEY` for the Gemini Developer API.
- `GOD_INGEST_TOKEN` and any webhook signing credentials.
- PostgreSQL passwords and connection strings.
- Cloud service-account credentials and private keys.
- Any non-Firebase Google API keys.

Never prefix server secrets with `VITE_`, put them in React components, or return them from an API response. The repository's `.gitignore` excludes `.env*` while explicitly allowing the safe `.env.example` template.

If a real server credential was ever committed to a public repository, rotate/revoke it at its provider. Removing it in a later commit does not invalidate a credential in Git history.

## Firebase web configuration

The `apiKey` in `firebase-applet-config.json` is a Firebase web-app configuration key. Firebase documents these keys as public identifiers, not authorization secrets. The browser needs this configuration to initialize Firebase.

Protect Firebase data with Firebase Security Rules and App Check. In Google Cloud Console, confirm that this Firebase-provisioned key is restricted to Firebase-related APIs only. Do not add the Generative Language API / Gemini Developer API to a publicly accessible Firebase key. Use a separate server-side Gemini API key stored in Secret Manager. App Check client-token integration and server-side verification are not implemented in this branch yet; treat App Check enforcement as pending until both sides are integrated and monitored.

## API endpoint visibility

Browser-facing API paths cannot be made secret: users can inspect network requests and bundled JavaScript. Security must come from server-side authentication, authorization, rate limits, input validation, tenant ownership checks, and least-privilege responses.

The public `GET /api/health` endpoint is intentionally limited to a generic liveness response. Detailed runtime, model, voice, agent registry, and Kaggle integration metadata require a verified Firebase user or administrator.

## Operational checklist

1. Store `GEMINI_API_KEY`, database passwords, KMS credentials, and webhook tokens in Google Cloud Secret Manager or an equivalent secret store.
2. Check Google Cloud APIs & Services > Credentials to confirm the Firebase web key has Firebase-only API restrictions.
3. Keep Firebase Security Rules tests passing and enable Firebase App Check for supported production services.
4. Rotate any non-Firebase key or password that has appeared in public Git history, logs, screenshots, or browser bundles.
5. Run a repository-history secret scanner (for example, Gitleaks) before production release; review alerts and false positives rather than blindly suppressing them.
6. Keep production CORS origins explicit. CORS is not authentication and does not prevent direct server-to-server requests.
