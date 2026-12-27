# NamelessLiberty Full-Stack App Template

Copy-and-go template containing **Elysia** (API), **Next** (web UI), and **Lib** (shared types, i18n, and settings tabs) all driven from a single client-safe **`app.json`** in the app root.

> **No secrets in `app.json`:** `app.json` is imported by both backend and frontend code. Keep secrets in `Elysia/.env` (managed via Infisical). Both `Next/src/config/app.ts` and `Lib/src/config.ts` explicitly allow-list only public fields so future internal config sections (e.g. `infisical`, `database`) are never bundled to the browser.

## Layout

```text
template/
├── app.json            # Single source of truth (identity, ports, rate limit, UI, manifest)
├── Dockerfile          # Production multi-stage image reading app.json
├── Elysia/             # Elysia v2 API, Prisma 8 (MongoDB), Redis, discovery, assets, RBAC
├── Next/               # Next.js 16 + Hephaestus UI + dynamic manifest.ts
└── Lib/                # Shared Eden types, 52-locale i18n, Eleuthia settings tabs
```

## Create a New App

1. **Copy `template/`** into `MyApp/`:
   ```powershell
   Copy-Item -Recurse template MyApp
   ```
2. **Edit `MyApp/app.json`** — set `id`, `name`, `shortName`, `description`, `gradient`, `next.port`, `elysia.port`, `rateLimit`, and `ui` (`defaultTheme`, `defaultLocale`, `hiddenSidebarRoutes`, `manifest`).
3. **Update the few package/type identifiers** (which cannot be dynamic JSON imports):
   * `MyApp/Elysia/package.json` — rename `@namelessliberty/app-template-elysia` → `@namelessliberty/<id>-elysia`
   * `MyApp/Elysia/src/libs/config/defaults.ts` — update literal `id: "<id>" as const` (must match `app.json` for Eden Treaty route prefix inference)
   * `MyApp/Lib/package.json` — rename `@NamelessLiberty/app-template-lib` → `@NamelessLiberty/<id>-lib`
   * `MyApp/Lib/locales/*.json` — rename top-level `"my-app"` key to `"<id>"` (and update `enLocale["my-app"]` in `MyApp/Lib/src/i18n.ts`)
   * `MyApp/Next/package.json` — rename `@NamelessLiberty/app-template-next` and update `@NamelessLiberty/app-template-lib` dependency
   * `MyApp/Next/next.config.ts` — update `transpilePackages`
   * `MyApp/Next/src/components/app-providers.tsx` — update `@NamelessLiberty/app-template-lib/settings` import
   * `MyApp/Dockerfile` — update `EXPOSE <nextPort> <elysiaPort>`
4. **Configure env & install:**
   ```powershell
   Copy-Item MyApp/Elysia/.env.example MyApp/Elysia/.env
   bun install
   bun run --cwd MyApp/Elysia db:emit
   bun run --cwd MyApp/Elysia db:update
   ```
5. **Run:**
   ```powershell
   bun run --cwd MyApp/Elysia dev
   bun run --cwd MyApp/Next dev
   ```
