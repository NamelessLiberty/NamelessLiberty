# Elysia v2 Service Template

Copy-and-go backend template for NamelessLiberty services built with **Elysia v2**, **Prisma 8 (MongoDB)**, **Redis**, **P2P Discovery**, **OpenAPI (Scalar)**, **OpenTelemetry**, **LogTape**, and **`eleuthiaSession` auth** (default `auth: true`, local JWKS verification, app-scoped RBAC).

## Create a New App

1. **Copy this folder** into your new app directory:
   ```powershell
   Copy-Item -Recurse template/Elysia MyApp/Elysia
   ```
2. **Update app identity & config:**
   * [package.json](package.json) — rename `@namelessliberty/app-template-elysia` to `@namelessliberty/<app>-elysia`.
   * [src/libs/config/defaults.ts](src/libs/config/defaults.ts) — set `id`, `name`, `description`, `gradient`, and `rateLimit`.
   * [src/libs/rbac.ts](src/libs/rbac.ts) — define this app's permissions & roles (auto-synced to Eleuthia on startup via `PUT /roles/apps/:appId` and exposed in OpenAPI).
   * [src/libs/prisma/contract.prisma](src/libs/prisma/contract.prisma) — replace the starter `Items` model with your app's models.
3. **Create `.env` from `.env.example`:**
   ```powershell
   Set-Location MyApp/Elysia
   Copy-Item .env.example .env
   ```
   Set `ELYSIA_PORT`, `NEXT_URL`, `DATABASE_URL`, `REDIS_URL`, `OIDC_ISSUER`, and `INTERNAL_SERVICE_SECRET` (must match Eleuthia and peer apps).
4. **Install, emit Prisma contract, and start:**
   ```powershell
   bun install
   bun run db:emit
   bun run db:update
   bun dev
   ```

## Scripts

* `bun dev` — hot-reload dev server
* `bun test` — run test suite
* `bun run typecheck` — TypeScript check
* `bun run build` — compile standalone AOT binary (`./server`)
* `bun run discovery:types` — generate Eden Treaty types from live peer `/openapi/json` endpoints
* `bun run db:emit` / `db:update` / `db:verify` — Prisma 8 MongoDB contract commands

## Auth Macros

`eleuthiaSession` protects all routes by default (`auth: true`). Use declarative macros on any route:

```ts
app
    .get("/items", () => ...)                                       // requires valid user/API key
    .get("/public", { public: true }, () => ...)                    // public opt-out
    .get("/me-only", { interactive: true }, () => ...)              // blocks API keys
    .post("/items", { permissions: ["my-app.items.write"] }, () => ...)
    .delete("/items/:id", { roles: ["editor"] }, () => ...)
    .post("/internal/sync", { public: true, internalOnly: true }, () => ...)
```

For local dev overrides, toggle flags in `setGlobalAuthOverrides(...)` inside `src/app.ts`.

## Unit Testing

Tests follow Elysia v2's in-memory testing patterns (`https://next.elysiajs.com/patterns/unit-test/`), using **`treaty(app)`** for type-safe end-to-end assertions and **`app.handle(new Request(...))`** for raw HTTP checks — no open port required.

* [test/helpers/harness.ts](test/helpers/harness.ts) — shared in-memory Prisma/Mongo `MemoryCollection`, mock Redis store, Elysia v2 `.derive("global", ...)` mock `sessionPlugin`, `createTreatyClient(app)`, `authHeaders(token)`, and `handleRequest(app, path, init)`.
* [test/app.test.ts](test/app.test.ts) — starter route test demonstrating both `treaty(app)` and `app.handle()`.

Run tests with:
```powershell
bun test
```

## Standalone Auth / OIDC Provider (Optional)

By default this template consumes auth from Eleuthia via `@namelessliberty/shared/session`. To turn a standalone app into its own auth or OIDC provider, mount `createEleuthiaAuth` from `@namelessliberty/shared/auth` and `eleuthiaOidc` from `@namelessliberty/shared/oidc` (see `Eleuthia/Elysia2/src/libs/auth/index.ts` for a full reference).
