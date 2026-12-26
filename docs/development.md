# Development

How to run Kima from source and check a change before sending it. Read [CONTRIBUTING.md](../CONTRIBUTING.md) first for how contributions work.

## How it is built

Kima is two separate Node packages, with no workspace at the root, plus Python analyzers.

| Path | What it is |
| --- | --- |
| `backend/` | The API server: Express, TypeScript, Prisma, Postgres with pgvector, and Redis with BullMQ queues. Listens on port 3006 unless `PORT` says otherwise. |
| `frontend/` | The web app: Next.js (App Router), React, TanStack Query. Passes `/api`, `/rest` and `/health` to the backend. |
| `services/audio-analyzer/` | Python analyzer for audio features, valence and arousal (Essentia, MusiCNN on ONNX Runtime). Moods are scored by the backend from the sound vectors. |
| `services/audio-analyzer-clap/` | Python analyzer for the sound vectors (CLAP on ONNX Runtime), the optional GPU runtime, and the evaluation scripts used to measure matching. |
| `docs/` | These guides. |
| `scripts/` | Development and test helpers. |

Backend code is organised as `routes/` (one Express router per area), `services/` (the logic), `workers/` (background loops, including the enrichment scheduler `workers/unifiedEnrichment.ts`) and `utils/`. Matching is in `backend/src/services/matching/`. The database schema and migrations are in `backend/prisma/`.

## Run it locally

You need Docker (for Postgres and Redis), Node.js 24 with npm, and a folder with some music. Kima uses npm only: `backend/` and `frontend/` each have their own `package-lock.json`, and CI installs with `npm ci`.

1. Start Postgres and Redis. The ports are 5455 and 6390 so they can run beside other instances.

   ```bash
   docker compose -f docker-compose.dev.yml up -d postgres redis
   ```

2. Run the setup script. It creates `backend/.env` from `.env.example` and installs the backend packages.

   ```bash
   ./scripts/dev-setup.sh
   ```

3. Edit `backend/.env`:
   - `MUSIC_PATH`: your music folder.
   - `SETTINGS_ENCRYPTION_KEY` and `SESSION_SECRET`: each from `openssl rand -base64 32`.
   - `PORT=3111`: the frontend sends `/api` to `http://127.0.0.1:3111` when `NEXT_PUBLIC_BACKEND_URL` is not set. The example file's `PORT=3030` is the port of the web app, not of the backend.

4. Apply the database migrations and start the backend:

   ```bash
   cd backend
   npm run db:migrate
   npm run dev
   ```

5. In a second terminal, start the frontend and open <http://localhost:3030>:

   ```bash
   cd frontend
   npm install
   npm run dev
   ```

`docker-compose.dev.yml` also defines an `audio-analyzer` service. Start it with the same command without the service names to get audio analysis in development. The sound-vector analyzer is built by `docker-compose.yml`, which builds everything from source.

## Checks

Run these before sending a pull request. They are what CI runs on every pull request to `main`.

```bash
cd frontend
npm run lint
npm run typecheck
npm run test:unit

cd ../backend
npm run lint
npm run typecheck
npm test
```

CI also builds and starts the two split images (`backend/Dockerfile` and `frontend/Dockerfile`) against a throwaway Postgres and Redis. If you change either Dockerfile or `backend/docker-entrypoint.sh`, run `scripts/split-image-check.sh` first; it needs Docker.

The backend tests need Postgres with pgvector and Redis. The test setup creates its own database (SQL_ASCII, like real installs), applies the migrations to it, and clones one copy per worker. Without `DATABASE_URL` it uses the server in `backend/.env` with the database `kima_v1_test`, or `kima:kima@localhost:5455/kima_v1_test` without a `.env`. It refuses any database whose name does not end in `_test`, and a second run on the same database stops until the first is done. `backend/src/__mocks__/test-global-setup.cjs` and `test-db-defaults.cjs` hold the details. Both compose and CI build Postgres from `docker/postgres/Dockerfile`: the upstream `pgvector/pgvector:0.8.7-pg16` tag carries stale Debian packages and gosu's old Go stdlib.

The Python analyzers have tests that need no model files, run with `python -m pytest` inside each service folder. The list CI runs is in `.github/workflows/pr-checks.yml`.

## Browser tests

Playwright tests are in `frontend/tests/e2e/`. They run against a running Kima, with a user you create inside its container using `scripts/create-e2e-user.sh` (it reads `KIMA_CONTAINER`, default `kima-test`):

```bash
cd frontend
KIMA_UI_BASE_URL=http://127.0.0.1:3040 \
KIMA_TEST_USERNAME=<user> KIMA_TEST_PASSWORD=<password> \
npm run test:predeploy
```

`KIMA_UI_BASE_URL` has no default, and an address on port 3030 is refused: that is the port a real Kima listens on, and these tests sign in, change settings and follow podcasts. Run the test server on another port; for a dev server, `npx next dev -p 3040`.

Tests that delete or rebuild what a real server keeps (the stats journey's play-history buttons, the enrichment wipe, rebuilding the embeddings, the similarity re-run, re-filing albums, the GPU switches) also need a marked copy of an account: the target's `host:port` listed in `KIMA_STATS_ALLOWED_TARGETS` (comma-separated), `KIMA_STATS_DESTRUCTIVE_OK` set to that same `host:port`, and a playlist named `__kima-test-copy__` owned by the test user. The audit part writes play history in the form older versions stored it, so it also needs `KIMA_CONTAINER` naming the stack's all-in-one container on this machine. Without these those tests are recorded as not covered or skipped.

Most of the stats journeys need a listening history. On a throwaway test stack marked as above, `node scripts/seed-e2e-plays.mjs` (same `KIMA_UI_BASE_URL`, test user and `KIMA_STATS_ALLOWED_TARGETS`) sends the test user about 120 scrobbles spread over two years; it does nothing when the account already has more than 50 plays.

`npm run test:predeploy` covers sign-in, integrations, the library and playback. `npm run test:dogfood` runs the longer walkthrough. In CI the shorter set runs on a built image (with no music library) when a pull request carries the `run-e2e` label. The full suite needs a real library, so it runs before a release on full test stacks, one ARM and one amd64.

## Building the image

```bash
docker build -t kima .
```

The root `Dockerfile` builds the all-in-one image. `docker-compose.yml` builds the separate services instead. See [install.md](install.md) for how the setups differ.

## Releases

Releases are made by pushing a version tag, and publish to Docker Hub and GitHub Container Registry with release notes taken from that version's `CHANGELOG.md` section. A tag with a suffix, such as `v1.12.0-rc1`, is a release candidate: it is marked a pre-release on GitHub, moves `:prerelease` instead of `:latest`, and the app shows its version as `1.12.0-rc1`. A tag whose version has no changelog section fails before any image is pushed. A pre-release image between candidates is built on demand from the `prerelease` branch, or from the **Pre-release Image** workflow, and publishes to GitHub Container Registry only. See [install.md](install.md#release-channels).
