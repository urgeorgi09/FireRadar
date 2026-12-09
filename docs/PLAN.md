# FireRadar — Monorepo Migration Plan

## Stage 1a — Monorepo Structure Setup ✅

**Branch:** `feat/monorepo-v2`

### Changes
- `pnpm-workspace.yaml` — declares the app and package workspaces
- Root `package.json` — `name`, `private: true`, `packageManager`, root convenience scripts
- `docs/PLAN.md` — this file

### Root scripts
| Script | Action |
|---|---|
| `pnpm dev:api` | `pnpm --filter @fireradar/api dev` |
| `pnpm dev:web` | `pnpm --filter @fireradar/web dev` |
| `pnpm build` | build all packages |
| `pnpm test` | test all packages |
| `pnpm lint` | lint web package |

### Not changed
- `apps/api/` and `apps/web/` source code and package manifests
- Per-app npm lockfiles remain for npm compatibility
- CI workflow (continues using `npm ci` per workspace directory)
- Docker, `.env`, ML code

---

## Stage 1b — App Layout and Workspace Configuration ✅

- Moved the API and web applications to `apps/api/` and `apps/web/`.
- Added placeholder locations for `packages/shared/src/`, `services/hardware-bridge/`, and `firmware/tower-esp32/`.
- Updated Docker, Compose, CI, and documentation paths.
- Scoped the workspace packages as `@fireradar/api` and `@fireradar/web`.
- Added a shared root TypeScript configuration and generated `pnpm-lock.yaml` from the existing npm lockfiles.

## Stage 1c — Containerization and CI ✅

### Changes
- Updated the API and web Dockerfiles to build from the repository root, install the pnpm workspace dependencies, and build `@fireradar/shared` before their apps. The API image includes the ONNX assets; `.env` files remain excluded from build contexts.
- Added a root `.dockerignore` for local/runtime directories and an API-specific ignore file to include only the required model assets.
- Routed Caddy `/api/*` requests through nginx while preserving `CF-Connecting-IP`. Added nginx WebSocket upgrade proxy headers and the required `wss://` CSP connect sources.
- Updated Compose for the monorepo Dockerfiles and isolated project volumes. Added authenticated Mosquitto with anonymous access disabled, no host-published MQTT port, and a dedicated internal network; added the hardware-bridge placeholder. The Cloudflare Tunnel now requires the explicit `tunnel` profile. Default Caddy IP remains `172.30.0.2`, and `./data` remains mounted read-only.
- Reworked CI around Node 22 and pnpm with one `pnpm install --frozen-lockfile`; added shared/API tests, web lint, workspace build, API health check, Docker builds, and documented no-op mobile and bridge jobs.
- Updated README and project guide for the new workspace, local Compose ports, MQTT credentials, and tunnel profile. `migrate2.sql` was retained pending deployed-database state checks.

### Validation
- Node 22: frozen install, shared tests (9 passed), API tests (66 passed; 1 integration test skipped without a database URL), web lint, and `pnpm -r build` passed.
- With the migration database configured against an isolated test schema, all 67 API tests passed.
- `docker compose -p fireradar-dev build` and `up` passed. The web loaded through nginx; API `/health` returned HTTP 200 directly and through Caddy → nginx → API. Caddy and nginx configuration checks passed; MQTT was healthy and had no published host port.
- `pnpm -r why zod` reported a single version, `4.6.7`. `act` was unavailable, so the GitHub Actions workflow still needs a hosted run.
- Caddy supports WebSocket upgrades through `reverse_proxy`, and nginx forwards the upgrade headers. A successful WebSocket handshake was not tested because the API currently has no `/ws` handler.
- Local verification used Compose project `fireradar-dev`. The host already had `172.30.0.0/24` allocated, so that dev run used `172.31.0.0/24`; the default Compose Caddy address remains unchanged.

## Database migration file comparison

`migrate2.sql` is a one-off DDL file, not a replacement for `apps/api/src/db/migrate.ts`.
Its `users.active`, `audit_log`, and `sensor_api_keys` DDL overlaps with the base
`apps/api/src/db/schema.sql`; it is not called by the app and does not record a version.
The TypeScript runner assumes the base schema already exists and applies versioned,
transactional updates. Migration 001 handles legacy plaintext sensor keys, while 002–005
cover drone/alert relationships, the extinguished-alert status, and tower sensor measurements.
Do not delete `migrate2.sql` until deployed database states have been checked and any required
changes are represented in the versioned migration history.

## Stage 2a — Volunteer, alert, drone, and tower migrations ✅

- Added transactional, versioned migrations 006–010 to `apps/api/src/db/migrate.ts`; reruns skip recorded versions. Migration 006 widens the `users.role` CHECK without invalidating existing roles and adds volunteer profiles and drone operators.
- Migration 007 adds push subscriptions with spatial indexing and radius validation, plus alert photo, camera-heading, and idempotency fields. Migration 008 adds volunteer locations and missions. Migration 009 adds airspace zones, drone metadata, and drone missions with a partial index for active missions. Migration 010 adds tower telemetry and tower hardware/last-seen fields.
- Kept `schema.sql` unchanged: these are forward migrations applied after the base schema on both existing databases and fresh volumes.

### Validation
- The PostgreSQL integration test runs against an isolated schema and verifies double execution preserves migration-created data.
- Existing demo data survives: all 8 towers and 8 drones remain, with `is_simulated = true` for the drones.
- Verified the role CHECK accepts the expanded role set and that invalid camera heading, push radius, and mission statuses are rejected.
- API TypeScript build and the migration integration test passed.

## Stage 2d-2b — Operational authorization and verification

- Volunteer location and mission changes require an active, verified volunteer; mission ownership, country-boundary coordinates, rate limits, and allowed status transitions are enforced by the API. Volunteer locations are not published to the public WebSocket channel.
- Pilot manual drone commands require a verified operator profile and an unexpired license. Dispatcher/admin dispatch and abort behavior remain independent of operator records; abort remains available to dispatcher, admin, and pilot.
- Admin verification and revocation update the profile and audit log atomically.
- These are technical access controls only; they do not assert legal compliance. Manual legal review is required.

## Dependency versions after `pnpm import`

The six requested package versions match their app `package-lock.json` versions:

| Package | npm lock | pnpm lock | Change |
|---|---:|---:|---|
| `fastify` | 5.12.8 | 5.12.8 | none |
| `react` | 19.3.1 | 19.3.1 | none |
| `vite` | 8.3.6 | 8.3.6 | none |
| `zod` | 4.6.7 | 4.6.7 | none |
| `onnxruntime-node` | 1.31.1 | 1.31.1 | none |
| `maplibre-gl` | 6.16.0 | 6.16.0 | none |
