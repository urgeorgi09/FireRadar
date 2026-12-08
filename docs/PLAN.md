# FireRadar — Monorepo Migration Plan

## Stage 1a — Monorepo Structure Setup ✅

**Branch:** `feat/monorepo-v2`

### Changes
- `pnpm-workspace.yaml` — declares `api/` and `web/` as workspace packages
- Root `package.json` — `name`, `private: true`, `packageManager`, root convenience scripts
- `docs/PLAN.md` — this file

### Root scripts
| Script | Action |
|---|---|
| `pnpm dev:api` | `pnpm --filter api dev` |
| `pnpm dev:web` | `pnpm --filter web dev` |
| `pnpm build` | build all packages |
| `pnpm test` | test all packages |
| `pnpm lint` | lint web package |

### Not changed
- `api/` and `web/` source code and `package.json` files
- `package-lock.json` files (npm still works per-package)
- CI workflow (continues using `npm ci` per workspace directory)
- Docker, `.env`, ML code

---

## Stage 1b — (next)
