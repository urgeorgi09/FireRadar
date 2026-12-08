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

## Database migration file comparison

`migrate2.sql` is a one-off DDL file, not a replacement for `apps/api/src/db/migrate.ts`.
Its `users.active`, `audit_log`, and `sensor_api_keys` DDL overlaps with the base
`apps/api/src/db/schema.sql`; it is not called by the app and does not record a version.
The TypeScript runner assumes the base schema already exists and applies versioned,
transactional updates. Migration 001 handles legacy plaintext sensor keys, while 002–005
cover drone/alert relationships, the extinguished-alert status, and tower sensor measurements.
Do not delete `migrate2.sql` until deployed database states have been checked and any required
changes are represented in the versioned migration history.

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
