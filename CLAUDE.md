# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
# Import new files from TracksGps/_TEMP_/ into the store (classifies, geocodes, skips duplicates)
node scripts/import-from-temp.js [--force]

# Tests: pure domain logic + repository and store contract tests (Postgres; S3 skipped if unreachable)
# (Postgres tests use a separate gpxlibrary_test database and are skipped if it is unreachable)
npm test

# Local PostgreSQL + PostGIS + S3 (Garage), all via Docker Desktop; credentials in .env
docker compose up -d

# Deploy this working copy to Docker Desktop: pg_dump → build → up → verify, automatic return to the previous image on failure
# Works in PowerShell 5.1 and 7: keep the UTF-8 BOM and no double quotes in native arguments.
# Never deletes volumes nor restores the database
powershell -ExecutionPolicy Bypass -File scripts/desplegar.ps1 [-Actualizar] [-Forzar] | -Comprobar | -Volver | -Primera

# Local S3 store (Garage): first-time setup (idempotent)
node scripts/storage-setup.js

# Sync S3 GPX files to a local mirror folder (LOCAL_SYNC_DIR in .env)
node scripts/sync-local.js [--dir <path>] [--clean]

# Backup: export Postgres → gzipped SQLite; restore: import SQLite → Postgres
node scripts/db-copy.js --to sqlite [--sqlite data/otra.db] [--replace]
node scripts/db-copy.js --to postgres [--replace]

# Phase 3 scale bench: synthetic routes in the separate DB gpxlibrary_bench (never touches gpxlibrary/S3), then measure
# paginated list, ST_AsMVT tiles, trigram search and simplification error → data/bench/bench-<date>-<n>rutas.json
node scripts/synth-tracks.js --count 10000 [--reset]
node scripts/bench.js [--db bench|real] [--runs 30]
# /api/search vs an independent JS implementation of the visor filters over the DB data (random boxes and filters, throwaway account)
node scripts/search-check.js [--base http://localhost:8081] [--runs 300]
# /api/search timings without the pill-count cache on gpxlibrary_bench (synth-tracks first; drop the DB afterwards)
node scripts/bench-search.js
# End-to-end privacy zone check against a running server (two throwaway accounts; exit 1 on any leak)
node scripts/privacy-check.js

# Clean/smooth raw GPS points
node scripts/clean-tracks.js [--ids 1,2,3] [--all]

# Enrich tracks with OSM road/surface data
node scripts/enrich-road-types.js [--ids 1,2,3] [--all] [--force]

# Start server at http://localhost:8080
npm start

# Start server + open browser
npm run dev
```

The viewer works only via HTTP server, not `file://`, because it uses fetch/SSE APIs.

## Architecture

### Domain — `domain/`
Pure functions with no database, filesystem or network access (phase 1 of the cloud plan): `gpx-parse` (GPX text → name/date/url/points/waypoints), `metrics` (distance, elevation with 8 m noise threshold, bounds, circular, moving/stopped time), `classify` (activity inference, sierra by bbox, Nominatim parsing), `ibp`, `simplify` (even sampling, GPS cleaning filters) `gpx-export` (build GPX, apply metadata) and `anomalies` (GPS noise: stops drawn as a star/tangle, isolated spikes and «phantom» excursions — out-and-backs made of interpolated points: ≥3 equal steps ≥30 m with the same bearing, returning to within 30 % of the distance;  purely geometric so it is deterministic with or without `time`). Scripts and `server.js` must import from `./domain` instead of re-implementing these; tests live in `domain/*.test.js`.

### Data access — `repo/` (PostgreSQL only)
`config.js` loads `.env` (no dependency) and exposes `DATABASE_URL`, `S3` config and `LOCAL_SYNC_DIR`. `repo/index.js#createRepo()` returns `repo/postgres.js` (requires `DATABASE_URL`). Async API: `listTracks`, `getTrack`, `getPoints`, `updateTrack`, `bulkUpdate`, `moveTrack`, `deleteTrack`, `tags`, `geo`, `recentIds`, config CRUD… Column lists in `repo/columns.js`; names sorted with `COLLATE "C"`, dates with `NULLS LAST`, every ordering ends with `id`. Postgres schema: `repo/pg/NNN_*.sql`, applied by `repo/pg-migrate.js` at startup; points are a PostGIS `LineString` (`geom`/`geom_clean`) plus `ele`/`ele_clean` arrays. Scripts and admin maintenance use `repo/sql.js#openSql()`: Postgres-only async `all/get/run/exec/tx` with `?` placeholders auto-converted to `$N`, `db.NOW`/`db.NOW_TEXT` for timestamps, `db.BIN` after text ORDER BY terms, `CAST(COUNT(*) AS INTEGER)` for counts, `getPoints`/`setPoints` for GPS points. Server gets one via `sqlDb()`. Backups: `db-copy.js --to sqlite` dumps Postgres → gzipped SQLite (for archiving), `--to postgres` restores. Only npm dependency: `pg`.

### Track photos — S3 `photos/` + `track_photos`
Photos, activity images and activity icons live in the S3 store under `photos/<rel>` (`photoPut`/`photoGet`/`photoDel` in `server.js`: `rel` is the filename, `activities/<f>` or `act-icons/<f>`). `photoGet` falls back to the old disk copy in `config.PHOTOS_DIR` (Docker volume `photodata`); `node scripts/photos-to-s3.js [--delete]` copies that folder to S3 (idempotent). Postgres table `track_photos` (migration `005`) references each file to its track/owner. API: `GET/POST /api/tracks/:id/photos` (upload base64 JSON, owner/admin only, ≤8 MB), `GET /api/photos/:id` (served by track visibility), `DELETE /api/photos/:id`. Track detail shows a photo strip (`#track-photos`).

### Upload Trail wizard — `/subir`
`subir.html` + `subir.js`: a 3-step wizard (chip "Upload Trail" added to the nav by `theme.js` for logged-in users). Step 1 import a local GPX (parsed client-side with DOMParser) or draw (→ `/trazar`); step 2 preview (Leaflet mini-map, distance, waypoints); step 3 upload+import on the server (reuses `/api/import/upload` + `/api/db/import-temp`, capturing `IMPORTED_IDS:`), then edit name/description/activity (select from `/api/config/activities`)/sierra (datalist)/community (select; the province is no longer editable); photos accept HEIC/HEIF (converted to JPEG in the browser with heic2any from cdnjs, lazy-loaded; the server only ever stores JPEG); the tag field (upload and edit) shows the user's 5 most used tags as one-click picks (`GET /api/profile/top-tags`), privacy (via `/api/profile/tracks/:id/visibility`) and photos, then PATCH and redirect to `/track?id=`. `/subir?edit=ID` is the single edit form for an existing route (the «Editar» button of `/track` links there; the old modal was removed): it opens step 3 directly (owner/admin only), also shows province, CCAA, source URL and tags (`.edit-only`), and saves `planned` both ways.

### Public pages (phase 4, `http/public-pages.js`)
Readable without a session and indexable: `/ruta/{id}-{slug}`, `/u/{usuario}`, `/lista/{id}-{slug}`, `/sitemap.xml` and `/robots.txt`; a wrong slug 301-redirects to the canonical URL. `/ruta/` serves **the app's own `track.html`** (same look, map layers, profile and tabs) with the metadata injected by `routeMeta`/`injectRoute` (title, description, canonical, Open Graph, JSON-LD, a `<noscript>` summary) and `window.GPX_TRACK_ID`; without a session also `window.GPX_ANON` and `body.anon`, which hide export, lists, tracing and tag editing (tags are editable only with `body.can-edit`). Profiles and lists use the server templates in `http/public-pages.js`. All of it is routed before the auth gate, together with what those pages read without a session: `GET /api/tracks/:id` and `/photos` of web-visible routes (with `ANON_VIEWER`, so the privacy zone applies), `/api/config/activities`, photos, avatars of public profiles and activity images. Without a session `/track?id=N` redirects to `/ruta/N`, and `theme.js` swaps the app links in the nav for «Entrar / Crear cuenta». A route is web-visible (`WEB_VISIBLE`) when it is public, its owner keeps `users.web_visible` on (default on, migration `021`; Perfil → Mi perfil → Privacidad) and its source web (`tracks.url`) is empty or confirmed with `tracks.source_confirmed` («Esta ruta es mía» in the edit form). `users.profile_public` controls `/u/`. Routes without owner are never web-visible. `theme.js` shows a one-time notice (`prefs.web_notice_seen`). `/api/*` still needs a session. `scripts/privacy-check.js` covers the public page too.

### Lists, sharing and achievements
«Guardar en lista» is one centred modal for the visor and the route page: `lists-picker.js` (`gpxListsPicker(trackId, {onChange})`, needs `icons.js`), backed by `GET /api/lists?track=N` (each list carries `has`). Lists have an owner-chosen `icon` (icons.js key, migration `027`, default `bookmark`; validated by `listIcon()`). Track detail returns `owner_avatar` and `author_points` (`repo/points.js#routePoints`, null unless public and not planned); the visor search items carry `owner_avatar`.
Lists (`user_lists`, `user_list_tracks`) have `visibility` ('private'|'public') and per-user shares in `user_list_shares (list_id, user_id, can_edit)` (migration `006`). `listAccess(listId, userId, isAdmin)` in `server.js` returns the role `owner|editor|viewer|null`; viewers can read `/api/lists/:id/tracks` (returns `{role, tracks}`), editors can add/remove tracks, only owners rename/delete/share (`/api/lists/:id/shares`). `/api/lists/shared` lists what others shared with me or made public. The list endpoints sit before the role gate, so they must not use the `isAdmin` const (TDZ) — use `req.user.role === 'admin'`.
Achievements: `GET /api/profile/achievements` computes badge families × 5 tiers and an XP level on the fly from the user's non-planned tracks, photos and lists (no table); shown in Perfil → Logros. Tracks with impossible data (`anomaly` limits in the gamification config: mean speed, ascent per km, km and ascent per day) don't count and come back in `excludedRoutes`.
Author points (separate from XP): `domain/gamification.js#computeAuthorPoints` + `repo/points.js#authorPoints(db, uid)`, computed on the fly (no table) from the owner's public non-planned routes: content (publish, description ≥ `descMinChars`, waypoints and photos with caps, cover, tags) plus what other users do (stars, «la he hecho», distinct visible commenters) and followers. Weights in the gamification config `points` (Admin → Gamificación). `GET /api/profile/points` returns the breakdown (Perfil → Puntos, plus `rules`); `/u/` shows only the total. Direct-link list page: `/lista?id=N` (`lista.html` + `lista.js`, `GET /api/lists/:id` for the header); shared lists never expose other people's private routes. Tracks marked `planned` can be set from /trazar and the Upload Trail wizard via `PATCH /api/profile/tracks/:id/planned`.

### GPX store — `blob/` (always S3)
`blob/s3.js` — minimal S3 client, AWS SigV4 on `node:http`, path-style, no dependencies; works with Garage, R2, AWS (`S3_*` vars). API: `put` (never overwrites), `get` (null if missing), `exists`, `del`, `list`, `ping`. Keys are flat: `{uid}.gpx`. `blob/index.js` exposes `getBlob()` (shared instance) and `createBlob({ s3 })` (for tests/scripts). Code must go through `scripts/store.js` (`putFile`, `readTrackFile`, `deleteTrackFile`, `gpxText`) — never `path.join(ROOT, track.file)` directly. Local Garage: `docker compose` service `storage` (`dxflrs/garage`, config `db/garage.toml`, secrets in `.env`); `node scripts/storage-setup.js` configures the layout and buckets (idempotent). Local mirror: `scripts/sync-local.js [--dir <path>] [--clean]` downloads S3 files missing locally; auto-triggered as a background job after each import. Status via `GET /api/admin/storage`. `blob/blob.test.js` (S3, skipped if unreachable). DB backups do not include the GPX files.

### Docker deployment
`Dockerfile` + compose service `app` (`docker compose up -d --build`, port `APP_PORT` default 8081) + `worker` service (same image, runs `node worker.js`). Compose sets `DATABASE_HOST=db:5432` (`config.js` rewrites the host of `DATABASE_URL`), `S3_ENDPOINT=http://storage:3900` and `LOCK_BACKENDS=1`. Everything else the app writes lives in the `appdata` volume at `/app/data`; `osm-settings.json`, `ibp.key` and `TracksGps/_TEMP_` are symlinks into it. `HOST` sets the listen address (default loopback). `scripts/docker.js` locates the docker CLI.

Roles: `admin` can use everything. Any other user only gets what `userMayAccess()` in `server.js` allow-lists (`USER_PAGES`, `USER_API`): viewer/search, `/track`, `/compare`, `/trazar`, `/perfil` and their APIs; `/admin` and `/editor` (catalog) redirect to `/`, other APIs return 403. Non-admins see public tracks plus their own private ones, and may PATCH/DELETE only their own tracks; `/api/db/import-temp` requires `files` (no `src`/`force`). Imports pass `--owner <userId>` to `import-from-temp.js`, which sets `owner_id` only on newly created tracks. Login is case-insensitive. `theme.js` hides only the Admin nav link for non-admins (the catalog is open to all). The catalog (`/editor`) is a `USER_PAGE`: non-admins fetch `/api/tracks?mine=1` (own tracks only) and the page hides `.admin-only` controls and the `.col-owner` column via `body:not(.is-admin)`; admins see every track plus the Dueño column, owner filter and «Cambiar dueño». Non-admin bulk-update/bulk-delete/move are restricted to owned tracks server-side (`ownedOnly`/`ownsTrack`). Track detail has an «Añadir a lista» dropdown (any logged-in user) backed by `/api/lists`. Jobs carry `payload.user` (set in `apiRunScript`) shown in Admin → Trabajos, which also has `POST /api/jobs/prune {days}`. Backups: `db-copy.js` uses `config.DATABASE_URL` (honors `DATABASE_HOST`) so the dump works in Docker. Every request re-reads the account's `role`/`active` (`liveUser()`, 15 s cache cleared on user changes), so deactivating or demoting a user takes effect at once although the JWT still carries the old role. User management: Admin → Usuarios (`GET/POST /api/admin/users`, `PATCH|DELETE /api/admin/users/:id`, delete takes `?reassign_to=`; you can't deactivate/demote/delete yourself or the last admin) and `POST /api/admin/tracks/owner` (`{ids|orphans, owner_id, visibility?}`), also used by the catalog's «Cambiar dueño».

### Accounts and privacy (pre-launch, migration `015`)
- **Registration** `/registro` → `POST /api/auth/register` (open unless Admin → Usuarios closes it: `app_settings` key `auth`, `GET /api/auth/options`); requires accepting `/privacidad` (`users.terms_accepted_at`).
- **Password reset** `/restablecer`: `POST /api/auth/forgot {email}` (always 200) stores the SHA-256 of a 1-hour single-use token in `password_resets` and emails the link with `mail/smtp.js` (dependency-free SMTP: 465 TLS or STARTTLS; `SMTP_*` and `PUBLIC_URL` in `.env`). Without SMTP the link goes to Admin → Logs. `GET|POST /api/auth/reset`. Admin → Usuarios shows SMTP status and sends a test (`/api/admin/auth-settings`, `/api/admin/smtp-test`).
- **Attempt limits** (in memory, per process): `tooMany(key, max, windowMs)`; login 5 per account+IP / 30 per IP in 15 min (429), registration and reset requests per IP/email. `TRUST_PROXY=1` takes the IP from `X-Forwarded-For`.
- **Privacy zones**: `users.privacy_radius` (m, Perfil → Mi perfil); a zone always covers the whole disc of that radius around the real start/end (the random shift is bounded by the enlargement). Others never see points near the start/end of that user's routes: `domain/privacy.js` (`privacyZones` moves and enlarges the circle with the track id as seed) stored in `geom_view`/`geom_s1`/`geom_s2` (used by `/api/search` and `/preview`) and applied by `applyPrivacy()` in `GET /api/tracks/:id` (also waypoints, bounds; sets `privacy_hidden`), GPX download and export (a trimmed GPX is generated instead of the original). The owner and admins see everything. Export endpoints skip tracks the viewer may not see.
- **Own data**: `GET /api/profile/export` (ZIP: account, routes JSON + original GPX, lists, photos, avatar) and `DELETE /api/profile {password}` (deletes routes, files, photos, lists; not the last admin). App logs older than 30 days are deleted (`pruneLogs` in `scripts/applog.js`).

Derived data (migration `016`, `domain/derive.js`, job `track-derive`): `tracks.geom_view` is what other people see (clean-or-raw geometry minus the owner's privacy zones, track id as seed); from it `geom_s1` (15 m), `geom_s2` (150 m), `start_point`, plus `search_text` (accent-free) and `derived_at`. Tolerances live in `DERIVE_TOLERANCES` (real metres; scaled by latitude when simplifying in 3857). `scripts/track-derive.js [--ids|--all|--owner|--missing]` is enqueued after imports, after `clean-tracks` and when a user changes `privacy_radius`; `search_text` is refreshed in the track PATCH and bulk-update.

Every response goes through `enableCompression()` (`http/compress.js`): text bodies ≥ 1 KB with status 200 are sent with brotli/gzip (the status line is held until `end`; `res.write` streams such as SSE pass untouched; bodies with an ETag are cached compressed).

Static files are an allow-list (`isPublicFile()` in `server.js`): root `*.html`/`*.css`, the browser scripts in `PUBLIC_JS` and `assets/`. A new front-end script must be added to `PUBLIC_JS`. No CORS headers; non-GET requests with a foreign `Origin` get 403.

Node.js HTTP server (`server.js`); PostgreSQL via `repo/postgres.js`. Requires Node v22+ for `node:sqlite` (used only in `db-copy.js` backup/restore).

### DB tables
Key tables: `tracks`, `raw_points`, `clean_points`, `config_activities`, `config_sierras`, `jobs`, `job_logs`.

Important `tracks` columns: `activity`, `sierra`, `province`, `ccaa`, `tags` (JSON array), `road_types` (JSON obj), `surface_types` (JSON obj), `road_type_seq` (JSON array of `{t,f0,f1}` fraction segments), `waypoints_json` (JSON array of `{lat,lon,ele,name,sym,desc}`), `ibp_bicycle/hiking/running`, `circular`, `is_recent_import`.

**`track.file`** always includes the `TracksGps/` prefix. Use `path.join(ROOT, track.file)` — never `path.join(ROOT, 'TracksGps', track.file)`. Since the store migration it is `TracksGps/store/{uid}.gpx` (see `scripts/store.js`); `uid` and `sha256` columns identify the stored original.

### Server — `server.js`
Pure Node.js HTTP server. No framework. Routes:
- `GET /` → `index.html` (visor)
- `GET /track?id=N` → `track.html`
- `GET /trazar[?id=N]` → `trazar.html` (draw a new route or edit a copy of track N)
- `GET /editor`, `/admin` → static HTML pages (`/config` redirects to `/admin#activities`)
- `GET /api/search` — visor search (phase 3, `repo/search.js`): `bbox=w,s,e,n`, filters (`act`, `sierra`, `tag` repeatable; `dmin/dmax`, `emin/emax`, `gmin/gmax` grade, `year`, `q`, `near=lat,lon,km`, `rtype`, `mine`, `user`, `ids`), `sort`, `page`, `size`, `line=s1|s2`, `starts=1`. Returns one page with start point, bounds and simplified hover line, the box totals (counted up to `COUNT_CAP` = 1000, then `totalCapped` and no km/ascent) and the cascading pill counts (not limited to the box, cached per filters + data version). Same semantics as visor.js; `node scripts/search-check.js` compares both against a running server. Filters, totals, pill counts and the box/radius prefilter run on `track_search` (migration `020`): a narrow table kept in step with `tracks` by triggers (insert, update of the copied columns, delete, truncate), so no write path can leave it stale; only the page of ≤60 routes reads `tracks`. When `q` matches nothing anywhere, the search is repeated with `pg_trgm` `strict_word_similarity` (threshold 0.45) and the answer carries `fuzzy: true` (the visor shows «Resultados aproximados»)
- `GET /api/tracks` — full track list for the editor (no points)
- `GET /api/tracks/:id` — full track (parses `tags`/`waypoints_json`, attaches `points` array from DB, downsampled to 800 unless `?full=1`)
- `PATCH /api/tracks/:id` — update metadata in the DB only (files are never moved or rewritten)
- `DELETE /api/tracks/:id`
- `GET /api/geo` — returns `{provinces, ccaa, zones}` distinct values from DB
- `GET /api/config/activities` — activity list with colors
- `GET /api/admin/version` — `{version, name, db}` (`db` is always `'postgres'`)
- `GET /api/health` — `{ok}` (200, or 503 if the database does not answer); no session, used by the Docker healthcheck
- `POST /api/db/import-temp` (SSE) — enqueues `import-from-temp` job, streams output
- `POST /api/db/enrich-road-types?ids=1,2,3` (SSE) — enqueues `enrich-road-types` job
- `POST /api/db/clean?ids=…` (SSE) — enqueues `clean-tracks` job
- `POST /api/import/wikiloc` (SSE) — body `{ url }`, enqueues `wikiloc-import`; requires `wikiloc_token` in `osm-settings.json`
- `GET /api/jobs` — job list (`?limit=N`, includes `worker: 'embedded'|'external'`)
- `GET /api/jobs/:id` — single job
- `GET /api/jobs/:id/stream` (SSE) — live or historical output of a job
- `POST /api/jobs/:id/cancel|retry` — cancel (sets `cancelling`) or retry (new job id)
- `POST /api/db/sync-local` (SSE) — enqueues `sync-local` job (mirrors S3 → `LOCAL_SYNC_DIR`); auto-triggered after each successful import
- `GET /api/config/settings` — returns `osm-settings.json` (token values masked)
- `PATCH /api/config/settings` — updates allowed keys (`wikiloc_token`, `local_sync_dir`) in `osm-settings.json`
- `/api/admin/…` — stats, backup, restore, vacuum, integrity

All long-running operations go through the job queue (`queue/`). `apiRunScript(res, scriptPath, args)` enqueues the job and relays its SSE output from the DB, so closing the browser does not stop the work. The embedded worker (`EMBEDDED_WORKER !== '0'`) starts with the server; in Docker, `EMBEDDED_WORKER=0` on `app` and the standalone `worker` service runs `node worker.js`.

### Pages
- `/` → `index.html` + `visor.js` + `visor.css` — Leaflet map, track list, filters, elevation profile (data from `/api/search`)
- `/track?id=N` → `track.html` + `track.css` — detail view with tabs (Resumen, Puntos de paso, Tipos de camino, Subidas, Tiempo)
- `/editor` → `editor.html` — CRUD list, import from `_TEMP_`, tag editing. Filter chips: Actividad, Ubicación (CCAA, then sierra/zone: most used first, capped at ZONE_MAX = 16 with a search box when there are more; no province filter), Visibilidad, Revisar (multi: `FIX` tests), Anomalías, Dueño (admin), Más filtros (dificultad, recorrido); `listTracks` adds `planned`, `cover_photo_id`, `source_confirmed` and a summed-up `anomaly_state`. Its edit button opens `/subir?edit=ID`
- `/admin` → `admin.html` — tabs: Base de datos (backup/restore/vacuum, stats), Estadísticas (whole-library figures, per-user table, by activity/source/year, last 12 months; `GET /api/admin/insights`), Gestión de Tracks, Varios días (detected multi-day routes from `multiDayList()` with editable days → `days_declared`, collapsible detection settings with «Probar sin guardar» → `POST /api/admin/gamification/preview`; `/multidia` redirects here), Actividades, Sierras / Zonas, Provincias & CCAA, Parámetros (climb thresholds + Wikiloc token), **Trabajos** (job list/view/cancel/retry), Logs, Acerca de. Tabs are deep-linkable via `#tab` (e.g. `/admin#jobs`).
- `/perfil` → `perfil.html` + `perfil.js` — user profile. Header figures: routes, followers, following, blocked, author points (each links to its section). Tabs: Ajustes (avatar in S3 `avatars/{uid}-{ts}.ext`, name, bio, password, privacy), Mis rutas (visibility toggle), Mis listas (`user_lists`/`user_list_tracks`), Planeadas (`tracks.planned`), Estadísticas (year selector → `GET /api/profile/stats?year=YYYY`: totals + per-activity table; the year chart always lists every year), Logros y puntos, Comunidad (followers, following, blocked). Tabs deep-link with `#tab`; `#puntos`, `#bloqueados`, `#seguidores`, `#seguidos` open their section. APIs under `/api/profile/*` and `/api/lists*`.
- `/trazar` → `trazar.html` — route drawing/editing (draw, drag/insert/delete vertices, trim, waypoints, join other tracks, undo). `?join=1,2` opens several tracks joined in order (used by Comparar → Unir). «Ir a un lugar» (Nominatim) leaves a purple pin with the name on the place chosen (`markPlace`; not interactive, never saved, removed with ✕). Optional trail snapping via BRouter (brouter.de) and elevation via Open-Meteo. Saving builds a GPX client-side, uploads it with `/api/import/upload`, runs `/api/db/import-temp`, then PATCHes activity/notes. Editing an existing track always saves a new copy — source GPX files are never rewritten.

### Visor (`index.html` + `visor.js`)
- Fed by the server (phase 3): it never downloads the whole catalog. Moving the map or changing filters, sort or page asks `GET /api/search` for one page (250 ms debounce, `AbortController`, `line=s2` below zoom 11) and gets the totals, the pill counts (`facets`) and, when the map mode needs them, the start points (`starts=1`). Years, owners, slider maxima and the initial box (`core`, 5th–95th percentile) come from `/api/search?meta=1`.
- `known` (id → item) caches routes seen; a route's line appears only on hover (`item.line`, or `GET /api/tracks/:id/preview` for routes that only came as a start point). The active route and its elevation profile use `GET /api/tracks/:id`. URL: `?id=N` opens a route, `?ids=1,2` limits to those routes.
- Map markers follow the user preference `users.prefs.map_mode` (migration `017`, Perfil → Mi perfil → Visor, `PATCH /api/profile/me {map_mode}`, returned by `/api/auth/me`): `page` (default) only the routes of the list page — or all of them when the routes in view fit in 3 pages (`PAGE_MODE_ALL_PAGES`), `mixed` those plus a small dot at the start of the other routes in view, `all` every route in view.
- Per-route colours are stored in localStorage as `id:N` (colours from the old file-keyed visor are carried over when the route shows up, since search items include `file`).
- Dropping a `.gpx` on the page (overlay `#gpx-drop-ovl`) stashes it with `gpx-drop.js` (`gpxDrop.stash/take`, IndexedDB, single use, 5 min) and goes to `/subir?from=drop`, where `subir.js` takes it and jumps to step 2. `gpx-drop.js` is in `PUBLIC_JS`.
- Filters v2 (migration `029`: `track_search.moving_time`/`difficulty`): Duración (`tmin`/`tmax` minutes), distance/ascent presets (`.preset-pills` → `slider.set`), ferrata grades instead of the IBP slider when the only activity is a ferrata (`fgmin`/`fgmax` on `difficulty`), and in «Más filtros» `photos=1`, `multi=1` (ids from `multiDayIds()` in server.js, the Admin → Varios días rule, cached per data version), `rmin`, `my=saved|done|todo` (facets not cached). Zone and user pills are capped with `limitPills()` (16 most used + search). Sorts add `near` (auto with «Cerca de»), `rating`, `ele-asc`, `time-asc`; default `date`. The filters are mirrored in the URL (`writeUrlState`/`readUrlState`). Phones: `#chip-filters` toggles `#chips.expanded`.
- `geoFilter` — Nominatim place search sets a radius (`near=`). Owner filters: chip «Mis rutas» (`mine=1`) and «Usuarios» (`user=`). «Crear ruta» is the floating `#btn-crear-ruta`. Activity photos for list cards: `ACT_PHOTOS` → `assets/activities/*.jpg`.
- There is no whole-catalog endpoint any more (`/api/catalog` and `tracks.catalog_pts` were removed in phase 3, migration `019`). The route pickers of Comparar and Trazar also use `/api/search?q=` (every word must match name, sierra, zone, province, activity or tags). `/visor2` redirects to `/`.

### Track detail (`track.html`)
Vía ferratas (`gpxFerrata` in `grades.js`, public script): the author picks a ferrata grade F/PD/AD/D/TD/ED stored in `tracks.difficulty` (0–5); the IBP is not shown for them (wizard, route page, visor cards, public profiles). Base maps live in `map-layers.js` (`gpxBaseLayers()`, `gpxDefaultBase`): no Google layers; add new tile sources there only. Static files: `assets/` cached a week, js/css 60 s, html always revalidated.
Tabs built dynamically by `buildContent(t)`:
- **Resumen** — key stats, IBP gauge, tags, description
- **Puntos de paso** — start/end points + GPX waypoints (`t.waypoints[]`) with toggle button to show `L.divIcon` markers on the map (`toggleWptMarkers()`)
- **Tipos de camino** — OSM highway/surface breakdown; clicking a type highlights its segments on the map (`showRoadTypesOnMap()`, `highlightRoadType()`)
- **Subidas** — detected climbs shown automatically on map (colored polylines, no labels) and as colored bands in the elevation profile SVG when the tab is active. Toggle button to show/hide. Clicking a climb zooms the map and highlights a selection rect in the profile. `gSubidasActive` flag tracks whether the tab is active; `showClimbsOnMap()` / `showClimbsOnProfile()` / `clearClimbBands()` manage the overlays.
- **Tiempo** — forecast for a ride (`track-weather.js`, `gpxRideWeather.init`): the user picks the start day (7-day strip) and time; the duration comes from the recorded time or the effort estimate (same groups as `domain/gamification.js`) and is editable. Open-Meteo hourly forecast at 6–20 points along the route (one multi-location request, `timezone=GMT`), each read when the rider passes it at a constant pace: notices, gauges, hour strip, wind relative to the direction of travel, charts (temperature, rain/cloud, wind, humidity/dew point; from 2 h before the start at the first point to 4 h after the end at the last one, `withMargins`, outside part shaded; hover moves the map marker) and air quality (Open-Meteo air-quality API, European AQI with Spanish ICA bands, next ~5 days). «Ver viento en el mapa» toggles the overlay «Viento en la ruta» (also in the layers control, `gLayersCtl`): route coloured a favor/lateral/en contra/calma plus curved blue wind arrows with a fading tail set ~34 px beside the track (count follows the on-screen length) and a legend

Climb detection (`detectClimbs`): thresholds read from `localStorage['gpx-climb-params']` (minGain m, minGrad %, minDist km). A climb passes if `dist ≥ minDist AND (gain ≥ minGain OR grad ≥ minGrad)`. Defaults: 80 m / 4% / 0.2 km.

`gradColor(pct)`: green < 3%, yellow < 6%, orange < 9%, red < 12%, dark-red ≥ 12%. No purple.

Profile globals: `gEleDists` (cumulative distances for `gElePts`) and `gProfileParams` (`{l,t,CW,CH,totalDist}`) are set in `drawProfile` and used by climb/selection highlight functions.

Map overlay «Sentido de la ruta» (`addDirectionArrows`, pane `dirPane`): small white capsules with an arrow on the track every ~110 px on screen, redrawn on zoom; on by default, choice kept in `localStorage['track-dir-arrows']`.

Edit modal: `<datalist>` autocomplete for activity/sierra/province/ccaa; custom dropdown for tags.

### Import pipeline (`scripts/import-from-temp.js`)
1. Parse GPX (track points + `<wpt>` waypoints)
2. Nominatim reverse-geocode for province/CCAA
3. Infer activity from name keywords + metrics
4. Skip if the SHA-256 of the file already exists in the DB (byte-identical duplicate); otherwise store it as `TracksGps/store/{uid}.gpx`. Low-confidence tracks get the tag `revisar`
5. Upsert to DB; store `waypoints_json`, `uid`, `sha256`
6. Detect anomalous GPS points (`detectAnomalies`): only warns (import log + `tracks.anomalies` JSON, migration `028`); nothing is removed automatically. The route page (Resumen, owner/admin only) offers «Ver en el mapa», «Quitar puntos anómalos» (`POST /api/tracks/:id/anomalies {action: clean|restore|dismiss}`; writes the clean geometry with `setPoints(..., {clean:true})`, keeps first/last point of each stop, restorable) and «Ignorar». `scripts/scan-anomalies.js [--missing|--all|--ids|--owner|--dry-run]` analyses existing routes (keeps `dismissed`/`applied`). The remove/restore logic lives in `scripts/anomaly-ops.js` (`cleanTrack`/`restoreTrack`, shared by the endpoint and the admin job): distance and elevation are recomputed from the star-free raw points; a route already simplified by `clean-tracks` is re-simplified (min-dist 5, RDP 8) and its previous geometry is kept in `anomalies.applied.prev` (never sent to the browser) so «restaurar» puts it back. `clean-tracks.js` starts from the star-free points of routes whose anomalies were already removed (`applied`), so the stars never come back; Admin → «Limpiar tracks» has «Simular» (`POST /api/db/clean {dry_run:true}` → `--dry-run`, no derived-data recompute) and «Limpiar» (simulates, shows the summary, asks to confirm, then applies). Admin → Gestión de Tracks → «Puntos GPS anómalos» runs jobs `scan-anomalies` / `clean-anomalies [--owner N|--all] [--dry-run] [--include-dismissed]` through `POST /api/db/anomalies {action: scan|clean, owner_id?, dry_run?}` (admin); `GET /api/admin/anomaly-stats` gives the pending routes per owner. The Upload Trail wizard (`subir.js#showAnomalies`) asks in step 3 whether to remove them right after the import

### Wikiloc import (`scripts/wikiloc-import.js`)
Takes a Wikiloc URL or numeric trail ID. Reads `wikiloc_token` from `osm-settings.json`. Calls Wikiloc REST API v2 (`/api/v2/trails/{id}` and `/api/v2/trails/{id}/gpx`) with Bearer auth. Saves GPX to `TracksGps/_TEMP_/wikiloc-{id}.gpx`, then spawns `import-from-temp.js` to complete the import. Token configured in `Admin → Parámetros → Wikiloc`.

The visor has a globe icon button in `#panel-head` that opens an import modal. Currently lists Wikiloc; designed to add more sources (Komoot, Strava…) as new `.import-net-btn` cards.

### OSM enrichment (`scripts/enrich-road-types.js`)
Queries Overpass API for `highway` ways inside track bbox. Matches each GPS segment midpoint to nearest way. Stores compact fraction-based segments `{t, f0, f1}` in `road_type_seq` for the frontend to colorize.

### Job queue — `queue/`
All long-running operations run as jobs in the database so closing the browser doesn't abort them.

- **`queue/index.js`** — `createQueue(db)` returns `{ enqueue, claim, heartbeat, log, complete, fail, release, markCancelled, cancel, retry, get, list, logs, activeCount, dataVersion, recoverStale, prune }`. Claim uses `SELECT … FOR UPDATE SKIP LOCKED` on Postgres (no lock on SQLite). `fail` applies exponential backoff (30 s·2^n) up to `maxAttempts`. `dataVersion()` → epoch ms of last terminal job change, used (with the in-process edit counter) as the cache key of the `/api/search` pill counts and meta.
- **`queue/worker.js`** — `createWorker({ getQueue, onFinish, isPaused, … })` spawns `scripts/<type>.js`, flushes log lines every 300 ms, sends heartbeats every 5 s, kills child on `cancelling`. Housekeeping every 30 s: `recoverStale(90)` + `prune(30)`.
- **`queue/jobs.js`** — `JOBS` map of type → `{ label, maxAttempts? }` for all scriptable operations; `scriptOf(type)`, `levelOf(text)`, `summarize(lines, code)`.
- **`worker.js`** (root) — standalone worker for Docker (`EMBEDDED_WORKER=0`); migrates Postgres schema, opens the same `openSql()` instance as the server, same `onFinish` hooks. Handled by the `worker` service in `docker-compose.yml`.

New job types go in `queue/jobs.js` (add to `JOBS`) and must have a matching `scripts/<type>.js` that reads `process.argv` for `--ids`/`--all`/`--url` etc. (same CLI interface already used by the existing scripts). Tests: `queue/queue.test.js`.

## Design system — `shared.css` (MANDATORY for every page)

Every page must `<link rel="stylesheet" href="/shared.css">` followed by `<script src="/theme.js"></script>` (applies light/dark theme before paint and adds the nav toggle). Dark mode works by redefining the tokens, so never hard-code neutral colors — for surfaces that use the ink color as a background (primary buttons, active chips/tabs, toasts) use `--solid` / `--on-solid`, and for tinted backgrounds use `color-mix(in srgb, <hue> N%, transparent)` instead of light pastel hex. Use CSS variables (`--ink`, `--ink-2`, `--muted`, `--soft`, `--line`, `--surface`, `--bg`, `--accent`, `--accent-soft`, `--success`, `--warn`, `--danger`, `--radius`, `--shadow`, etc.).

Key component classes: `.btn` (+ modifiers), `.input`/`.select`, `.chip` (+ `.active`, `.open`), `.popover`, `.cat-pills`/`.cat-pill`, `.table`, `.stats-grid`/`.stat`, `.tag`, `.badge`, `.modal-overlay`/`.modal`, `.log-box`, `.floating`, `.card`.
Modern look (cards with shadow, no borders): `.page-hero` + `.page-hero-ico` (page title with accent icon tile), `.hero` (`.hero-cover.cover-bg`, `.hero-avatar`, `.hero-id`, `.hero-actions`, `.hero-stats`/`.hs`; used by `/perfil` and `/u/`), `.pill-tabs`/`.pill-tab` (sticky pill tabs), `.ico-head` (card header with icon), `input.switch`, `.empty-state`, `.bar-chart`, `body.auth` (login/registro/restablecer). `.cover-bg` uses the `--cover` token (deeper in dark mode, carries white text).

New pages start from `docs/page-template.html` and must be added to the `<nav>` in every page.

Icons: `icons.js` is a monochrome line-icon library (`currentColor`): `window.GPX_ICONS` (key → `{label, group, svg}`), `gpxIcon(key, {size, cls})` (unknown key → the text itself, so old emoji still render) and `gpxIconPicker(anchor, current, onPick)`. Activity icons (`config_activities.icon`) and badge icons (gamification `families[].icon`) store these keys. Each activity also has a default `image` (stock `/assets/activities/*.jpg` or uploaded via `POST/DELETE /api/config/activities/:id/image`, stored in `PHOTOS_DIR/activities`, served at `/api/activity-images/:file`), used by the visor when a route has no cover photo. Mark the current page's nav link with `class="active"` (the nav is light: `--nav-bg`). `theme.js` appends the theme toggle and then the user icon (`#nav-perfil`, avatar or initial, name on hover via `data-name`) at the right end; it creates the icon if the page lacks it and exposes `window.gpxSetNavUser(me)` to refresh it.

## GPX conventions
- Originals live in the immutable store (key `{uid}.gpx` in `blob/`: local `TracksGps/store/` or S3). Never rename, move or rewrite them; name/activity/zone/notes/url live only in the DB and are applied on the fly when downloading (`applyGpxMetadata()` in `domain/gpx-export.js`).
- A browsable `Actividad/Sierra/Nombre.gpx` copy is produced on demand: Admin → Gestión de Tracks → «Exportar en carpetas» (`scripts/export-folders.js`, refuses destinations inside `TracksGps`) or the ZIP «tree» layout.
- Files with `YYYY-MM-DD` filename prefix get that date if no `<time>` tag is present.
- Files with only `<wpt>` (no `<trkpt>`) are skipped by the import scripts.
- `<wpt>` waypoints are parsed (lat/lon/ele/name/sym/desc) and stored as `waypoints_json`.
