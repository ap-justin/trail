<!-- kru v0.346.0 · derived 2026-12-29 · `skills/setup/SKILL.md` to re-derive -->
## Team

Load **`skills/lead/SKILL.md`** before building, reviewing, or dispatching a seat — it carries how the
team works.

- **api** → `kru:hono-builder` — `src/server`, `src/shared` ← `hono` 4.13.17, `@hono/node-server` 2.1.6, `@hono/zod-openapi` 1.6.3, `@modelcontextprotocol/sdk` 1.32.2 (Streamable HTTP MCP, REST, web API, SSE, bot bearer keys, webhooks, Slack, GitHub PR state, mail, comment files in a private bucket)
- **data** → `kru:sqlite-architect` — `src/server/db`, `drizzle.config.ts` ← `better-sqlite3` 13.0.3, `drizzle-orm` 0.45.4, `drizzle-kit` 0.31.11
- **auth** → `kru:better-auth-specialist` — `src/server/auth` (human GitHub OAuth + magic-link sign-in and allowlist; bot bearer keys stay with the api seat) ← `better-auth` 1.7.19
- **cli** → `kru:node-developer` — `src/server/cli.ts`, `src/server/cli.test.ts`, `scripts/fake-s3.ts`, `scripts/soak.mjs`, `scripts/soak-probe.cjs`, `scripts/trail-wake.ts`, `src/server/trail-wake.test.ts` ← `package.json` `trail` script, `tsup.config.ts`, `parseArgs` operator CLI, in-memory bucket, load script and wake script
- **routes** → `kru:tanstack-start-builder` — `src/web/routes`, `src/web/app`, `src/web/lib`, `src/web/router.tsx`, `src/web/main.tsx`, `src/web/routeTree.gen.ts`, `src/web/test` ← `@tanstack/react-router` 1.170.46 (Start-less SPA), `@tanstack/react-query` 5.107.1
- **ui** → `kru:react-ui-builder` — `src/web/components`, `src/web/styles`, `src/web/public`, `src/web/assets`, `src/web/index.html` ← `react` 19.3.1, `components.json` (`base-nova`), `@base-ui/react` 1.9.0, `tailwindcss` 4.3.5
- **deploy** → `kru:fly-platform-engineer` — `fly.toml`, `Dockerfile`, `.dockerignore`, `litestream.yml`, `scripts/start.sh` ← Fly.io single-machine volume and Litestream Tigris backup
- **tooling** → `kru:toolchain-engineer` — `package.json`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`, `.gitignore`, `.github/workflows/ci.yml`, `biome.json`, `.biome`, `tsup.config.ts`, `vite.config.ts`, `vitest.config.ts`, `tsconfig.json`, `src/web/tsconfig.json`, `scripts/smoke.sh` ← pnpm 12.18.0, `@biomejs/biome` 2.6.6, `tsup` 9.0.0, `vite` 8.3.7, `typescript` 7.0.2
- **tests** → `kru:test-writer` — coverage sweeps and red suites; builders write their own red-green tests ← `vitest.config.ts`
- **project seats** — `.agents/skills/verify`; prefer this over a generic commit check
- **skills** → `drizzle`, `zod`, `vitest`, `testing-library`, `msw`, `tailwind`, `shadcn`, `base-ui`, `tigris`, `api-design` ← `drizzle-orm` 0.45.4, `zod` 4.6.7, `vitest` 5.1.0, `@testing-library/react` 16.3.3, `msw` 3.0.4, `tailwindcss` 4.3.5 (v4), `components.json`, `@base-ui/react` 1.9.0, `litestream.yml` backup bucket and the comment files bucket (`src/server/files`, signed by hand, no AWS SDK), REST `/api/v1` and outbound webhooks
- **screens** — `src/web` Vite SPA (dev: `pnpm dev` + `pnpm dev:web` on `:5173`) ← `vite.config.ts`, `package.json`
- **uncovered** — `brand` ← logo and icon artwork, no source that builds it
- **test** — `pnpm test` (`vitest run`): `server` tests open a fresh temp SQLite file per file (no service to start); `web` tests run jsdom with MSW ← `vitest.config.ts`, `src/server/test-app.ts`, `src/web/test/setup.ts`
- **verify** — run `.agents/skills/verify/SKILL.md` before a commit (`pnpm lint && pnpm typecheck` is the fast gate) ← `.agents/skills/verify/SKILL.md`, `.github/workflows/ci.yml`
- **mcp** — `better-auth` ← required by auth seat (`SOURCES.md`); wire per harness

A slice reaching a stack no seat above covers is a question for the user, naming the seat it would
need — never a nearby seat pressed into the gap.
