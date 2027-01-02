# Sakura Toshokan (桜図書館)

A small library system: people log in, browse books, borrow and return them, and an admin manages the catalogue. It is my project for **Cloud Computing & Security (25541), fall 2026**, built only on free cloud tiers (cost: $0).

- **Live site:** https://sakura-toshokan.web.app
- **Gateway health check:** https://gateway.sakura-toshokan.workers.dev/health
- **Repository:** https://github.com/Halaalzaben1/sakura-toshokan

Student: Hala Al Zaben (20221066). Supervisor: Eng. Farah Abudabaseh.

## What it does

- Sign up and log in (Firebase Authentication).
- Browse and filter the catalogue, borrow and return books.
- Admin page (admin users only): add books and see the gateway activity log.
- Borrowing goes through a security gateway that checks the login, validates the request and limits how fast one user can call it.

## Architecture

| Part | Service | Provider | Job |
| --- | --- | --- | --- |
| Web app | Firebase Hosting | Google | Serves the HTML, CSS and JavaScript over HTTPS |
| Login | Firebase Authentication | Google | Accounts, ID tokens, the `admin` custom claim |
| Data | Cloud Firestore | Google | Books and loans, protected by security rules |
| Gateway | Cloudflare Worker | Cloudflare | Verifies the token, validates input, rate limits, writes the activity log |
| Rate limit and log store | Workers KV | Cloudflare | Counters and recent activity |
| Monitoring | Firebase Performance Monitoring, Cloudflare observability | Google, Cloudflare | Response times and request logs |
| CI/CD | GitHub Actions | GitHub | Runs the tests, then deploys to Firebase Hosting |

The full diagram, the threat model and the reasons for each choice are in the project report.

## Project files

```
public/                 the web app (index.html, app.js, admin.html, admin.js, gateway-config.js, CSS)
firestore.rules         Firestore security rules
firebase.json           Firebase Hosting and Firestore configuration
gateway/                Cloudflare Worker (src/index.js, wrangler.jsonc)
test/                   45 automated tests (security rules and gateway)
tools/                  set-admin.js (give a user the admin claim), benchmark.mjs (speed test)
.github/workflows/      test.yml, the CI/CD pipeline
docs/                   benchmark-results.txt (raw output of the speed test)
```

## Run the tests

You need Node.js 22 and Java 21 or newer (the Firestore emulator needs Java).

```bash
npm ci
npx --yes firebase-tools@13 emulators:exec --only firestore --project demo-sakura-test "npm test"
```

Expected result: 45 tests, 45 passed (28 security rules tests and 17 gateway tests). The tests run against the local emulator only. They never touch the live project.

## Deploy

1. Sign in to Firebase and pick the project:
   ```bash
   npx firebase-tools login
   npx firebase-tools use sakura-toshokan
   ```
2. Deploy the site and the security rules:
   ```bash
   npx firebase-tools deploy --only hosting,firestore:rules
   ```
3. Deploy the gateway (needs a Cloudflare account and a KV namespace; put your own KV namespace id in `gateway/wrangler.jsonc`):
   ```bash
   cd gateway
   npx wrangler deploy
   ```

Every push to `main` is also tested and, if the tests pass, deployed to Firebase Hosting automatically by `.github/workflows/test.yml`.

## Security summary

- **Firestore rules:** borrow and return must match a loan record, loans are private to their owner, nothing can be deleted by users, and unknown collections are closed.
- **Admin role:** a Firebase custom claim (`admin: true`), checked both in the rules and in the gateway.
- **Gateway:** verifies the Firebase ID token (RS256 against Google's public keys), accepts only `{"bookId":"..."}` with a strict pattern, allows 10 requests per user per 60 seconds, and only answers allowed origins (CORS).
- **Transport:** HTTPS everywhere. Data at rest is encrypted by the providers' default encryption.
- **Secrets:** no service account key or token is stored in this repository. The deploy key lives in the GitHub secret `FIREBASE_SERVICE_ACCOUNT`.

## Test accounts

The live site has two test accounts for the demo. Their details are in the appendix of the report, not here.

## Limits of the free plans

Firestore allows 50,000 reads and 20,000 writes per day on the Spark plan. With about 4 writes per borrow and return round, writes run out first, at roughly 5,000 rounds a day. The gateway adds about one second per round. Details and measurements are in the report (section 6).
