# Architecture

This document explains the source layout. It is intentionally short: the goal is that you can find the right file without reading every module.

## Layout

```
.
├── src/
│   ├── index.ts          # Hono app: routes, middleware, startup/shutdown wiring
│   ├── core/             # Process-level infrastructure (no TorrentBD knowledge)
│   │   ├── auth.ts       # API key / dashboard key checks
│   │   ├── cache.ts      # SQLite TTL cache (stale-if-error support)
│   │   ├── config.ts     # All environment variables + startup validation
│   │   ├── inflight.ts   # singleFlight() request coalescing
│   │   ├── logger.ts     # Leveled logging + secret redaction
│   │   ├── metrics.ts    # Counters + Prometheus renderer
│   │   ├── notify.ts     # Best-effort webhook notifications
│   │   ├── rate-limit.ts # Sliding-window limiter
│   │   └── status.ts     # Runtime status/health snapshot
│   ├── domain/           # TorrentBD and Torznab business logic
│   │   ├── categories.ts   # TorrentBD → Torznab category mapping
│   │   ├── health-check.ts # Feature probes, threshold alerts
│   │   ├── parser.ts       # HTML → TorrentItem
│   │   ├── search.ts       # Search pipeline: paging, cache, sorting
│   │   ├── session.ts      # CloakBrowser login, cookies, TOTP
│   │   ├── tbd-client.ts   # Authenticated HTTP calls to TorrentBD
│   │   ├── torrent.ts      # Bencode/magnet helpers
│   │   └── torznab.ts      # XML/caps/error builders
│   ├── reseed/           # Reseed request feature (SQLite snapshot + sync)
│   │   ├── reseed-dashboard.ts
│   │   ├── reseed-parser.ts
│   │   ├── reseed-store.ts
│   │   ├── reseed-sync.ts
│   │   └── watch-rules.ts
│   ├── webui/dashboard.ts  # Legacy server-rendered dashboard HTML
│   └── test/               # Bun tests (imports reference the grouped paths)
└── web/                    # Browser assets, served directly — no build step
    ├── index.html          # SPA shell
    ├── app.js              # SPA application
    ├── styles.css
    ├── reseed-ui.js        # Legacy /reseed browser module (ESM)
    └── reseed-ui.d.ts      # Type declarations for tests/type checking
```

## Why was there a `.js` file in `src/`?

The browser assets are plain HTML/CSS/JavaScript with **no bundler or build step**. They are served directly over HTTP:

- `GET /ui/*` → `web/index.html`, `web/app.js`, `web/styles.css`
- `GET /reseed-ui.js` → `web/reseed-ui.js`

They used to live next to the server code (`src/ui/` and `src/reseed-ui.js`), which made the server directory confusing. They now live in the top-level `web/` directory. The **URLs did not change**, so bookmarks and Prowlarr/Sonarr clients are unaffected.

`web/reseed-ui.d.ts` exists only for TypeScript: tests import `web/reseed-ui.js`, and the declaration file describes its exported helpers.

## Two dashboard generations

Both are intentionally still served:

1. **SPA** (`web/index.html` + `web/app.js`) at `/` — the modern dashboard.
2. **Legacy server-rendered pages** (`src/webui/dashboard.ts`, `src/reseed/reseed-dashboard.ts`) at `/status` and `/reseed`, with `web/reseed-ui.js` as their client script.

They share the same JSON APIs. Do not delete the legacy pages: README documents them, tests assert their markup, and they remain useful for simple deployments.

## Request flow

```
Browser / *arr client
        │
        ▼
src/index.ts ── auth/rate limits ──▶ domain/search.ts ──▶ domain/tbd-client.ts
        │                                │                      │
        │                                ▼                      ▼
        │                           core/cache.ts          TorrentBD site
        │
        ├── domain/reseed/*  (reseed requests, sync, watch rules)
        └── domain/health-check.ts → core/status.ts → /ready, /metrics
```

## Adding code

- New environment variable → `src/core/config.ts` (and `.env.example` / README).
- New TorrentBD parsing or endpoint → `src/domain/parser.ts` and `src/domain/tbd-client.ts`.
- New Torznab behavior → `src/domain/torznab.ts`; if it affects search, change `src/domain/search.ts`.
- New API route → `src/index.ts`, reusing `requireApiKey` / `requireDashboardAuth` from `src/core/auth.ts`.
- New browser UI work → `web/`. Keep legacy/SPA URLs stable.
- Tests go in `src/test/`; import from the grouped paths (e.g. `../core/cache`, `../domain/parser`, `../../web/reseed-ui.js`).

## Verification

```bash
bunx tsc --noEmit
bun test
docker compose up -d --build
```
