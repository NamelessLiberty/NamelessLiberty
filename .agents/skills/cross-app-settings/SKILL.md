---
name: cross-app-settings
description: Build, migrate, expose, and debug NamelessLiberty app settings so every single settings tab is accessible and fully functional across ALL apps (Eleuthia, Akaromi, Amadeus, Apertune, Astra, and every other app), not only inside the app that owns them. Make sure to use this skill whenever the user adds or modifies app settings, mentions `SettingsSheet`, `settingsLoaders`, `mergedLoaders`, `Eleuthia/Lib/src/settings-*.tsx`, `x-target-app`, Eden Treaty proxying for settings, or complains that settings only show up in one app, are stripped down outside their app, or fail with context/401/404 errors in another app.
---

# Cross-App Settings

In NamelessLiberty, every app runs as its own isolated container/Next.js bundle, yet users expect **every app's settings to open and work identically from the Settings sheet no matter which app they are currently using**.

This skill documents the exact architecture, implementation steps, parity rules, and troubleshooting checklist to make that happen reliably.

---

## Why Settings Break Outside Their Owning App

1. **Docker & bundle isolation**: Each app's Dockerfile copies only `packages/shared`, `Eleuthia/Lib`, and `Hephaestus` (never sibling `<OtherApp>/Lib` packages). Therefore, code that runs in every app must live inside `@NamelessLiberty/eleuthia-lib` (`Eleuthia/Lib`).
2. **Missing app-specific React Context**: `<App>/Next` wraps its tree in app-specific providers (e.g. `AkaromiVaultProvider`), while other apps only mount `<AppProvider>` and `<EleuthiaProvider>` from `@NamelessLiberty/eleuthia-lib/react`. Any settings component that calls `use<App>Provider()` unconditionally crashes or degrades when loaded in another app.
3. **Wrong backend origin**: Calling `/elysia/foo` without the `x-target-app` header hits the *current* app's backend instead of the settings' owning app.
4. **Build-time bundling**: Each app installs/copies `@NamelessLiberty/eleuthia-lib` at build time. Changes in `Eleuthia/Lib` do **not** magically appear in running sibling apps until those apps are rebuilt/restarted.

---

## Core Architecture

```
Any App (Eleuthia, Amadeus, Akaromi, ...)
  └─ AppProvider (Eleuthia/Lib/src/react.tsx)
       ├─ mergedLoaders:
       │    ├─ eleuthia: () => import("./settings")
       │    ├─ <app>:    () => import("./settings-<app>")   <-- runs EVERYWHERE
       │    └─ ...settingsLoaders (optional owning-app override for live state)
       └─ SettingsSheet (Eleuthia/Lib/src/settings-sheet.tsx)
            └─ Loads tabs ONLY for apps registered in Eleuthia's app registry
                 └─ API calls go to /elysia/* with header `x-target-app: "<app>"`
                    and `credentials: "include"`
```

### The Parity Rule
Every tab, action, form, and control that exists in `<App>/Lib/src/settings.tsx` must also exist and be **100% functional** in `Eleuthia/Lib/src/settings-<app>.tsx` (no stripped-down read-only placeholders saying "Open `<App>` to configure this").

If an app uses in-memory keys or special state (like Akaromi's zero-knowledge vault):
- Keep a **lightweight module-level singleton store** (via `useSyncExternalStore`) inside `Eleuthia/Lib/src/<app>-remote.ts` so unlocking/loading once in one tab immediately applies to every other tab in the Settings sheet.
- Render an inline unlock/auth card inside any tab that requires unlocked state, while leaving non-sensitive tabs (e.g. locking preferences, key metadata, notifications) immediately usable.
- Share `localStorage`/`sessionStorage` key formats (e.g. `akaromi.pin.v1.${userId}`) between `<App>/Lib` and `Eleuthia/Lib` so settings like local PINs work seamlessly across apps.

---

## Step-by-Step Implementation

### 1. Proxy All Requests With `x-target-app`

Every API call made by cross-app settings must target `/elysia/*` with `credentials: "include"` and the owning app's ID in `x-target-app`.

For typed Eden Treaty clients inside `<App>/Lib`, follow `template/Lib/src/treaty.ts`:

```ts
export const TARGET_APP_HEADER = "x-target-app"

export function createAppTreaty(baseUrl = "/elysia", options: CreateAppTreatyOptions = {}) {
  return treaty<App>(resolveTreatyBaseUrl(baseUrl), {
    headers: {
      [TARGET_APP_HEADER]: options.targetAppId ?? APP_ID,
      ...options.headers,
    },
    fetch: { credentials: "include" },
  })
}
```

Inside `Eleuthia/Lib/src/settings-<app>.tsx` (which does not import sibling backend `App` types), use a small fetch helper:

```ts
const APP_HEADERS = { "x-target-app": "<app-id>" }

async function appFetch<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`/elysia${path}`, {
    ...init,
    headers: {
      ...APP_HEADERS,
      ...(init?.body ? { "content-type": "application/json" } : {}),
      ...(init?.headers as Record<string, string> | undefined),
    },
    credentials: "include",
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(data.error ?? `Request failed (${res.status})`)
  return data as T
}
```

Why both `x-target-app` and `credentials: "include"`:
- `x-target-app` instructs the current app's discovery proxy middleware to forward the request to `<app-id>`'s Elysia server.
- `credentials: "include"` ensures the shared Eleuthia session cookie (`eleuthia_tk`) travels with the proxied request.

- **Keep every single setting and locale lazy-loaded.** Never eagerly import settings tabs or non-default locale files in app entrypoints or `settings.tsx` — users shouldn't pay bundle cost for settings tabs or languages they haven't opened.
  - **Settings modules**: Always register app loaders as `() => import("./settings-<app>")` in `mergedLoaders`, and inside `settings.tsx` wrap each tab's panel component in `React.lazy(() => import("./settings-<section>").then(...))` so each tab chunk only downloads when opened inside `SettingsSheet`'s `<React.Suspense>` boundary.
  - **Locales**: Use `createNamespaceI18n` with dynamic `() => import("../locales/<code>.json")` loaders for every locale (only the default `en.json` fallback is statically imported for `defaultMessages`).

### 2. Build `Eleuthia/Lib/src/settings-<app>.tsx`

Use `AppSettingsTab` from `Eleuthia/Lib/src/settings-types.ts`:

```ts
import * as React from "react"
import type { AppSettingsTab } from "./settings-types"

const LazyGeneral = React.lazy(() => import("./settings-<app>-general").then((m) => ({ default: m.MyAppGeneralRemote })))
const LazyNotifications = React.lazy(() =>
  import("./settings-notifications").then((m) => ({
    default: () => <m.AppNotificationsSettings appId="<app-id>" appName="<App Name>" />,
  })),
)

export const myAppSettingsTabs: AppSettingsTab[] = [
  {
    id: "general",
    label: "General",
    icon: <IconSettings className="size-4" />,
    component: LazyGeneral,
  },
  // ...every other functional tab...
  {
    id: "notifications",
    label: "Notifications",
    icon: <IconBell className="size-4" />,
    component: LazyNotifications,
  },
]

export default myAppSettingsTabs
```

Checklist for `settings-<app>.tsx`:
- Mark `"use client"` at the top.
- Lazy-load every tab component via `React.lazy(...)` (never static-import all section components into `settings.tsx` or `react.tsx`).
- Lazy-load every locale via `createNamespaceI18n` dynamic `() => import("../locales/<code>.json")` loaders (`en.json` only as `defaultMessages`).
- Use **only** `@NamelessLiberty/hephaestus`, `react`, `Eleuthia/Lib` internals, and packages declared in `Eleuthia/Lib/package.json` — never import from `<App>/Lib` or `<App>/Next`.
- Reuse shared `Eleuthia/Lib` helpers where relevant (e.g. `useEleuthia()` for user ID / roles, `evaluatePasswordStrength` from `./password-strength`, `AppNotificationsSettings` from `./settings-notifications`).
- Add accessible `<Tooltip>` labels to icon-only buttons and `aria-hidden="true"` to decorative icons.
- If a tab requires admin privileges, set `requiredRole: "admin"` on `AppSettingsTab`.
- Keep any new runtime dependency pure-JS/minimal and add it to `Eleuthia/Lib/package.json` so every app's Docker build installs it cleanly.

### 3. Register It in `Eleuthia/Lib/src/react.tsx`

Add the lazy loader to `mergedLoaders` inside `AppProvider`:

```ts
const mergedLoaders = React.useMemo<Record<string, AppSettingsLoader>>(
  () => ({
    eleuthia: () => import("./settings"),
    akaromi: () =>
      import("./settings-akaromi").then((m) => ({
        settingsTabs: m.akaromiSettingsTabs,
        default: m.akaromiSettingsTabs,
      })),
    "<app-id>": () =>
      import("./settings-<app>").then((m) => ({
        settingsTabs: m.<app>SettingsTabs,
        default: m.<app>SettingsTabs,
      })),
    ...settingsLoaders,
  }),
  [settingsLoaders],
)
```

Notice the spread order: `...settingsLoaders` comes **last**, which lets the owning app optionally override its own entry with a live-context module (e.g. `Akaromi/Next/src/components/app-providers.tsx` overrides `akaromi` with `@NamelessLiberty/akaromi-lib/settings` so creating a vault in Settings updates Akaromi's sidebar immediately without a reload).

### 4. Keep Owning-App Override in Sync (If You Have One)

If `<App>/Lib/src/settings.tsx` exists alongside `Eleuthia/Lib/src/settings-<app>.tsx`:
- Keep tab `id`s, `label`s, icons, order, and capabilities identical.
- Any time you add, rename, or remove a setting or tab in one file, update the other in the same change.
- For complex entity management (like Vaults & Folders), keep creation and management inside Settings rather than duplicating toolbar buttons/modals inside the main workspace.

### 5. Build & Roll Out Across Apps

1. Rebuild `Eleuthia/Lib`:
   ```bash
   bun run --cwd Eleuthia/Lib build
   ```
   Confirm the emitted chunk (e.g. `dist/settings-<app>-*.js`) appears and `tsc -p tsconfig.build.json` passes with 0 errors.
2. Verify any owning-app lib/Next build and tests (e.g. `bun test --cwd <App>/Lib` and `bun run --cwd <App>/Next build`).
3. **Rebuild and restart every app** that needs to display the updated settings (Docker containers or local dev/prod builds). Remember:
   - Each app's Docker image copies `Eleuthia/Lib` via `additional_contexts: { eleuthia-lib: ./Eleuthia/Lib }`.
   - Running apps that were built before your `Eleuthia/Lib` edit will continue serving the old settings bundle until rebuilt.

---

## Troubleshooting Checklist

| Symptom | Likely Cause | Fix |
|---|---|---|
| Settings show in `<App>` and Eleuthia, but **not** in other apps | Other apps are still running old builds of `@NamelessLiberty/eleuthia-lib` (or aren't running/updated) | Rebuild and restart those apps after `bun run --cwd Eleuthia/Lib build` |
| App doesn't appear in `SettingsSheet` at all | `SettingsSheet` filters `settingsLoaders` by Eleuthia's registered `apps` list (`registeredIds`) | Verify the app is registered and discoverable in Eleuthia (`/apps`) |
| Tabs appear, but clicking one crashes or says "Open `<App>`" | Component imports/requires `<App>`'s React Context, or `settings-<app>.tsx` is only a stub | Move state into a module-level store in `Eleuthia/Lib/src/<app>-remote.ts` with inline auth/unlock UI |
| `404` or wrong response from `/elysia/...` in another app | Missing `x-target-app: "<app-id>"` header | Pass `x-target-app` on every `fetch` / Treaty client |
| `401 Unauthorized` on every settings request | Missing `credentials: "include"`, or target app's `OIDC_ISSUER` doesn't match Eleuthia's issuer URL (e.g. `http://eleuthia:11000` in Docker) | Add `credentials: "include"` and verify `OIDC_ISSUER` matches Eleuthia |
| Docker build fails with missing package import | `Eleuthia/Lib` imported a sibling `<App>/Lib` package or an unlisted npm dependency | Never import sibling app packages in `Eleuthia/Lib`; declare needed deps in `Eleuthia/Lib/package.json` |
| Changes made in Settings inside `<App>` don't update `<App>`'s live sidebar/UI | Owning app didn't override `settingsLoaders[<app-id>]` with its live-context module (or override is out of sync) | Keep the override in `<App>/Next/src/components/app-providers.tsx` wired to `<App>`'s context |

---

## Reference Implementation

Look at Akaromi's working cross-app settings for a complete example:
- Cross-app remote store & crypto: `Eleuthia/Lib/src/akaromi-remote.ts`
- Cross-app 5-tab settings UI: `Eleuthia/Lib/src/settings-akaromi.tsx`
- Registration in `mergedLoaders`: `Eleuthia/Lib/src/react.tsx`
- Sheet loader & role filtering: `Eleuthia/Lib/src/settings-sheet.tsx`
- Shared settings types: `Eleuthia/Lib/src/settings-types.ts`
- Owning-app live-context override: `Akaromi/Lib/src/settings.tsx` + `Akaromi/Next/src/components/app-providers.tsx`
- Standard Treaty `x-target-app` helper: `template/Lib/src/treaty.ts`
