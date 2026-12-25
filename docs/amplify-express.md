# GOD-X split hosting

The existing React build can continue to use same-origin /api paths. Alternatively, point the static Amplify frontend at a separately hosted GOD-X Express service. This branch does not deploy either service.

1. Verify the backend belongs to Osira Tech and runs the same revision as the UI. The Studio routes require the Studio revision. Use Node 22, frozen dependencies, npm run build and npm start with NODE_ENV=production. Keep the existing KMS, durable security state, Firebase and PostgreSQL requirements. Cloud Run supplies PORT. The app detects managed runtimes and binds to 0.0.0.0.
2. Add https://god-ai.amplify.app to GOD_CORS_ALLOWED_ORIGINS on Express, preserving any other approved origins in the comma-separated list. Include the exact staging frontend origin for preview tests. Keep Firebase's authorized domains configured separately. Confirm the frontend Content Security Policy permits the backend in connect-src if using custom Amplify headers.
3. Before sending user traffic, run the following command with your verified backend origin. Replace the example hostname. No credentials are sent.

       npm run check:api -- https://service.example.org https://god-ai.amplify.app

4. For the Amplify branch build, set VITE_GODX_API_ORIGIN to that same HTTPS backend origin. Do not include /api, query data, keys or credentials. This is a public build setting. A new frontend build is required. Changing only the Express environment does not change the frontend. Existing API paths, user authorization headers and streamed bodies are preserved. The frontend rejects redirects. Verify the origin before building because it receives authenticated requests.
5. Test a signed-in chat, cancellation, Studio model listing and emergency stop on staging. A health response does not prove model access. With direct split hosting the Amplify domain's own /api/health can still return 404. Check the browser's actual destination and JSON response.
6. For rollback restore the prior Amplify build and backend origin list. Unset VITE_GODX_API_ORIGIN and rebuild only if same-origin API routing is available. Never relax production startup checks to enable a preview.

Local test with two processes from the same checkout, run in separate shells:

    HOST=127.0.0.1 PORT=5315 GOD_CORS_ALLOWED_ORIGINS=http://127.0.0.1:5314 node --import tsx server.ts
    VITE_GODX_API_ORIGIN=http://127.0.0.1:5315 node node_modules/vite/bin/vite.js --host 127.0.0.1 --port 5314
    npm run check:api -- http://127.0.0.1:5315 http://127.0.0.1:5314

Development allows loopback HTTP. Production builds reject it. The command-line diagnostic also accepts loopback for local tests.
