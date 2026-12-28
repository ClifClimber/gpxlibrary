#!/usr/bin/env node
'use strict';

// Servidor HTTP para GPX Library.
// Sirve archivos estáticos + API para la base de datos.
//   GET  /api/db/stats          → estadísticas de la BD
//   POST /api/db/import         → importar GPX (SSE stream)
//   POST /api/db/export         → exportar catalog-data.js (SSE stream)
//   POST /api/db/clean          → limpiar tracks (SSE stream, body JSON)

const http   = require('http');
const fs     = require('fs');
const path   = require('path');
const zlib   = require('zlib');
const { pipeline } = require('stream/promises');
const { spawn } = require('child_process');
const { applyGpxMetadata, buildGpx, metaFromTrack, parseGpx, computeTimes, sampleEvenly,
        DEFAULT_CONFIG: GAMI_DEFAULTS, mergeConfig, validateConfig, multiDayInfo, computeAchievements,
        privacyZones, inZones, searchText, computeMetrics,
        describeAnomalies } = require('./domain');
const crypto = require('crypto');
const { sendMail } = require('./mail/smtp');
const { parseSearchParams, runSearch, runMeta } = require('./repo/search');
const { enableCompression } = require('./http/compress');
const publicPages = require('./http/public-pages');
const { getRepo, createRepo } = require('./repo');
const { EDITABLE_FIELDS } = require('./repo/columns');
const { openSql } = require('./repo/sql');
const { authorPoints, routePoints } = require('./repo/points');
const { createToken, setCookie, clearCookie, authMiddleware, requireAuth, requireAdmin, hashPassword, checkPassword } = require('./auth');
// Engine-neutral SQL on the active engine (shares the repository's Postgres pool; never closed here).
const sqlDb = () => openSql({ pool: repo.pool });
let repo = getRepo();   // reassigned when the engine is switched from Admin
const { downloadName, readTrackFile, deleteTrackFile, gpxText } = require('./scripts/store');
const { createBlob } = require('./blob');
// Store of the original GPX files (local folder or S3), swappable like `repo`.
let blob = createBlob();

const PORT = parseInt(process.env.PORT || '8080');
const ROOT = __dirname;
const { PHOTOS_DIR, SMTP, PUBLIC_URL, TRUST_PROXY } = require('./config');   // PHOTOS_DIR: old disk copy of the photos (now in S3)

let _oauthState = null; // { state, ts } — CSRF token para el flujo OAuth

// ── Operations log ─────────────────────────────────────────────────
const { LOGS_DIR, logFilePath, appendLog, errorInfo } = require('./scripts/applog');

const J = { 'Content-Type': 'application/json' };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js':   'application/javascript',
  '.css':  'text/css',
  '.json': 'application/json',
  '.png':  'image/png',
  '.jpg':  'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg':  'image/svg+xml',
  '.ico':  'image/x-icon',
  '.gpx':  'application/gpx+xml',
  '.woff2':'font/woff2',
};

// ── Archivos estáticos ─────────────────────────────────────────────
// Public: the pages and styles at the root, the browser scripts listed here and assets/.
const PUBLIC_JS = new Set(['visor.js', 'theme.js', 'import-ui.js', 'shared.css', 'perfil.js', 'subir.js', 'icons.js', 'lista.js', 'lists-picker.js', 'gpx-drop.js', 'map-layers.js', 'track-weather.js', 'dir-arrows.js', 'grades.js']);
function isPublicFile(rel) {
  if (rel.split('/').some(s => s.startsWith('.'))) return false;
  if (rel.startsWith('assets/')) return true;
  if (rel.includes('/')) return false;
  const ext = path.extname(rel).toLowerCase();
  return ext === '.html' || ext === '.css' || PUBLIC_JS.has(rel);
}

// ── Estado vivo de la cuenta (rol / activo), con caché corta ───────
const _liveUsers = new Map();   // id → { at, row }
async function liveUser(id) {
  const hit = _liveUsers.get(id);
  if (hit && Date.now() - hit.at < 15000) return hit.row;
  let row;
  try { row = (await sqlDb().get('SELECT username, role, active FROM users WHERE id = ?', [id])) || null; }
  catch { return hit ? hit.row : null; }   // DB hiccup: keep the last known state
  _liveUsers.set(id, { at: Date.now(), row });
  return row;
}

// ── Límite de intentos (login, registro, recuperar contraseña) ─────
// In memory and per process: enough for one app instance; attempts reset on restart.
const _attempts = new Map();   // key → [timestamps]
function clientIp(req) {
  if (TRUST_PROXY && req.headers['x-forwarded-for']) return String(req.headers['x-forwarded-for']).split(',')[0].trim();
  return req.socket.remoteAddress || '?';
}
// True if `key` already used `max` attempts in the last `windowMs`; otherwise records one more.
function tooMany(key, max, windowMs) {
  const now = Date.now();
  const list = (_attempts.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) { _attempts.set(key, list); return true; }
  list.push(now); _attempts.set(key, list);
  if (_attempts.size > 5000) for (const [k, v] of _attempts) if (!v.some(t => now - t < 3600e3)) _attempts.delete(k);
  return false;
}
const forgetAttempts = key => _attempts.delete(key);

// What the visor map shows (users.prefs.map_mode): page = only the routes of the list page (default),
// mixed = those plus a dot at the start of the other routes in view, all = every route in view
const MAP_MODES = ['page', 'mixed', 'all'];

// Viewer for requests without a session: never the owner nor an admin, so privacy zones always apply
const ANON_VIEWER = Object.freeze({ sub: 0, role: 'anonymous' });

// ── Zonas de privacidad ────────────────────────────────────────────
// Radius (m) that hides the start/end of `ownerId`'s routes from `viewer`; 0 for the owner and admins.
async function privacyRadiusFor(ownerId, viewer) {
  if (!ownerId || !viewer || viewer.sub === ownerId || viewer.role === 'admin') return 0;
  const r = await sqlDb().get('SELECT privacy_radius FROM users WHERE id = ?', [ownerId]).catch(() => null);
  return r ? Number(r.privacy_radius) || 0 : 0;
}
// Points and waypoints of a track as another person may see them, plus recomputed bounds.
function applyPrivacy(track, points, radius) {
  if (!radius) return { points, zones: [] };
  const zones = privacyZones(points, radius, track.id);
  const kept = points.filter(p => !inZones(Array.isArray(p) ? p[0] : p.lat, Array.isArray(p) ? p[1] : p.lon, zones));
  return { points: kept, zones };
}
function boundsOf(points) {
  if (!points.length) return null;
  let s = 90, w = 180, n = -90, e = -180;
  for (const p of points) {
    const la = Array.isArray(p) ? p[0] : p.lat, lo = Array.isArray(p) ? p[1] : p.lon;
    if (la < s) s = la; if (la > n) n = la; if (lo < w) w = lo; if (lo > e) e = lo;
  }
  return [[s, w], [n, e]];
}

// ── Fotos (S3, prefijo photos/) ────────────────────────────────────
// Track photos, activity images and icons live in the S3 store under photos/<rel>; files still on the
// old disk volume (PHOTOS_DIR/<rel>, before `scripts/photos-to-s3.js`) are read from there.
async function photoPut(rel, buf) { await blob.put('photos/' + rel, buf); }
async function photoGet(rel) {
  const b = await blob.get('photos/' + rel).catch(() => null);
  if (b) return b;
  try { return fs.readFileSync(path.join(PHOTOS_DIR, rel)); } catch { return null; }
}
async function photoDel(rel) {
  await blob.del('photos/' + rel).catch(() => {});
  try { fs.unlinkSync(path.join(PHOTOS_DIR, rel)); } catch {}
}

// ── Correo ─────────────────────────────────────────────────────────
const smtpReady = () => !!(SMTP.host && SMTP.from);
// Absolute base URL for links in emails: PUBLIC_URL, else the address the request came in on.
function baseUrl(req) {
  if (PUBLIC_URL) return PUBLIC_URL;
  const proto = TRUST_PROXY && req.headers['x-forwarded-proto'] ? String(req.headers['x-forwarded-proto']).split(',')[0] : 'http';
  return `${proto}://${req.headers.host}`;
}

// ── Permisos por rol ───────────────────────────────────────────────
// Non-admin users: viewer + search, track detail, compare, route drawing and their own profile.
const ADMIN_PAGES = new Set(['/admin', '/config', '/admin.html']);
const USER_PAGES  = new Set(['/', '/visor2', '/track', '/trazar', '/compare', '/perfil', '/editor', '/editor.html', '/subir', '/subir.html', '/lista', '/actividad']);
const USER_API = [
  ['GET',    /^\/api\/(search|tags|geo|tracks)$/],
  ['GET',    /^\/api\/config\/(activities|sierras|provinces)$/],
  ['GET',    /^\/api\/tracks\/\d+(\/gpx|\/export-gpx|\/preview)?$/],
  ['POST',   /^\/api\/tracks\/export-gpx$/],
  ['POST',   /^\/api\/tracks\/bulk-delete$/],
  ['POST',   /^\/api\/tracks\/bulk-update$/],
  ['PATCH',  /^\/api\/tracks\/\d+$/],
  ['POST',   /^\/api\/tracks\/\d+\/move$/],
  ['DELETE', /^\/api\/tracks\/\d+$/],
  ['POST',   /^\/api\/import\/upload$/],
  ['POST',   /^\/api\/db\/import-temp$/],
  ['GET',    /^\/api\/tracks\/\d+\/photos$/],
  ['POST',   /^\/api\/tracks\/\d+\/photos$/],
  ['GET',    /^\/api\/photos\/\d+$/],
  ['DELETE', /^\/api\/photos\/\d+$/],
  ['PATCH',  /^\/api\/tracks\/\d+\/cover$/],
  ['POST',   /^\/api\/tracks\/\d+\/anomalies$/],
  ['GET',    /^\/api\/tracks\/\d+\/days$/],
  ['GET',    /^\/api\/activity-images\/[\w.-]+$/],
  ['GET',    /^\/api\/activity-icons\/[\w.-]+$/],
  ['GET',    /^\/api\/lists(\/shared)?$/],
  ['GET',    /^\/api\/lists\/\d+$/],
  ['GET',    /^\/api\/profile\/export$/],
  ['POST',   /^\/api\/lists$/],
  ['PATCH',  /^\/api\/lists\/\d+$/],
  ['DELETE', /^\/api\/lists\/\d+$/],
  ['GET',    /^\/api\/lists\/\d+\/tracks$/],
  ['POST',   /^\/api\/lists\/\d+\/tracks$/],
  ['DELETE', /^\/api\/lists\/\d+\/tracks\/\d+$/],
  ['GET',    /^\/api\/lists\/\d+\/shares$/],
  ['POST',   /^\/api\/lists\/\d+\/shares$/],
  ['DELETE', /^\/api\/lists\/\d+\/shares\/\d+$/],
  ['GET',    /^\/api\/profile\/follows$/],
  ['POST',   /^\/api\/users\/\d+\/follow$/],
  ['DELETE', /^\/api\/users\/\d+\/follow$/],
  ['GET',    /^\/api\/users\/\d+\/follow-status$/],
  ['GET',    /^\/api\/tracks\/\d+\/comments$/],
  ['POST',   /^\/api\/tracks\/\d+\/comments$/],
  ['DELETE', /^\/api\/tracks\/\d+\/comments\/\d+$/],
  ['POST',   /^\/api\/users\/\d+\/block$/],
  ['DELETE', /^\/api\/users\/\d+\/block$/],
  ['GET',    /^\/api\/profile\/blocks$/],
  ['POST',   /^\/api\/reports$/],
  ['PATCH',  /^\/api\/comments\/\d+$/],
  ['PUT',    /^\/api\/tracks\/\d+\/rating$/],
  ['DELETE', /^\/api\/tracks\/\d+\/rating$/],
  ['GET',    /^\/api\/tracks\/\d+\/rating$/],
  ['PUT',    /^\/api\/tracks\/\d+\/done$/],
  ['DELETE', /^\/api\/tracks\/\d+\/done$/],
  ['GET',    /^\/api\/tracks\/\d+\/done$/],
  ['GET',    /^\/api\/notifications$/],
  ['POST',   /^\/api\/notifications\/read$/],
  ['GET',    /^\/api\/feed$/],
];
function userMayAccess(pathname, method) {
  if (ADMIN_PAGES.has(pathname)) return false;
  if (USER_PAGES.has(pathname)) return true;
  if (pathname.startsWith('/api/') || pathname.startsWith('/auth/'))
    return USER_API.some(([m, re]) => (m === method || (m === 'GET' && method === 'HEAD')) && re.test(pathname));
  return true;   // static files: still filtered by isPublicFile() at the end
}

function serveStatic(res, filePath, req) {
  const ext  = path.extname(filePath).toLowerCase();
  const mime = MIME[ext] || 'application/octet-stream';
  // Pages are always revalidated (they decide about login); scripts and styles may be reused for a minute while moving
  // between pages; the images of assets/ almost never change
  const cache = ext === '.html' ? 'no-cache' : /[/\\]assets[/\\]/.test(filePath) ? 'public, max-age=604800' : (ext === '.js' || ext === '.css') ? 'public, max-age=60' : 'no-cache';
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); res.end('Not found'); return; }
    const etag = `"${st.size.toString(36)}-${Math.floor(st.mtimeMs).toString(36)}"`;
    if (req && req.headers['if-none-match'] === etag) {
      res.writeHead(304, { ETag: etag, 'Cache-Control': cache }); res.end(); return;
    }
    fs.readFile(filePath, (err2, data) => {
      if (err2) { res.writeHead(404); res.end('Not found'); return; }
      res.writeHead(200, { 'Content-Type': mime, 'Cache-Control': cache, ETag: etag });
      res.end(data);
    });
  });
}

// ── API /db/stats ──────────────────────────────────────────────────
// Summary, per-activity breakdown and storage size, identical on both engines.
async function dbSummary() {
  const db = sqlDb();
  const sums = `CAST(SUM(raw_count) AS INTEGER) AS rawPoints,
        CAST(SUM(CASE WHEN cleaned=1 THEN clean_count ELSE 0 END) AS INTEGER) AS cleanPoints`;
  const summary = await db.get(`
      SELECT CAST(COUNT(*) AS INTEGER) AS tracks, ${sums},
        CAST(SUM(cleaned) AS INTEGER) AS cleanedTracks,
        to_char(MAX(imported_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS') AS lastImport
      FROM tracks`);
  const cats = await db.all(`
      SELECT activity AS category, CAST(COUNT(*) AS INTEGER) AS count, ${sums},
        CAST(SUM(cleaned) AS INTEGER) AS cleaned
      FROM tracks
      GROUP BY activity ORDER BY count DESC, activity ${db.BIN}`);
  // Postgres folds unquoted aliases to lower case
  const fix = r => Object.fromEntries(Object.entries(r).map(([k, v]) => [{ rawpoints: 'rawPoints', cleanpoints: 'cleanPoints', cleanedtracks: 'cleanedTracks', lastimport: 'lastImport' }[k] || k, v]));
  const dbSize = Number((await db.get('SELECT pg_database_size(current_database()) AS n')).n);
  return { summary: fix(summary), cats: cats.map(fix), dbSize, walSize: 0 };
}

async function apiStats(res) {
  try {
    const { summary, cats, dbSize } = await dbSummary();
    const gpxCount = countGpx(path.join(ROOT, 'TracksGps'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...summary, cats, dbSize, gpxCount }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function countGpx(dir) {
  let n = 0;
  try {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) n += countGpx(full);
      else if (e.name.toLowerCase().endsWith('.gpx')) n++;
    }
  } catch {}
  return n;
}

// ── Trabajos en segundo plano (cola en la BD) ──────────────────────
// Long operations (imports, OSM, IBP…) are queued as jobs and run by a worker: embedded here for local
// use, or the separate `worker` service in docker-compose (EMBEDDED_WORKER=0). The pages still get the
// same SSE stream: apiRunScript queues the job and relays its output from the database, so a closed
// browser no longer stops an import.
const { createQueue, startBoss, TERMINAL } = require('./queue');
const { TRACK_SQL, cleanTrack, restoreTrack } = require('./scripts/anomaly-ops');
const { createWorker } = require('./queue/worker');
const { JOBS, IMPORT_TYPES, summarize, deriveArgsAfter } = require('./queue/jobs');
let boss = null;
const jobQueue = () => createQueue(sqlDb(), boss);

const worker = process.env.EMBEDDED_WORKER === '0' ? null : createWorker({
  getQueue: jobQueue,
  isPaused: () => false,
  onFinish: (job, code, lines) => {
    appendLog(code === 0 ? 'info' : 'error', job.type, `${job.type} ${code === 0 ? 'completado' : code === 130 ? 'cancelado' : 'fallido'}`,
      { job: job.id, ...summarize(lines, code) });
    if (code === 0) {
      dataChanged();
      if (IMPORT_TYPES.has(job.type)) jobQueue().enqueue('export-folders', {}).catch(() => {});
      const dArgs = deriveArgsAfter(job, lines);
      if (dArgs) jobQueue().enqueue('track-derive', { args: dArgs }).catch(() => {});
    }
  },
});

async function apiRunScript(res, scriptPath, args = [], user = null) {
  const type = path.basename(scriptPath, '.js');
  try {
    if (!JOBS[type]) throw new Error(`Tipo de trabajo desconocido: ${type}`);
    const payload = { args };
    if (user) payload.user = { id: user.sub, username: user.username };
    const job = await jobQueue().enqueue(type, payload, { maxAttempts: JOBS[type].maxAttempts || 1 });
    appendLog('info', type, `${type} en cola`, { job: job.id, args });
    return streamJob(res, job.id);
  } catch (e) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    res.write(`data: ${JSON.stringify({ type: 'error', text: '✗ ' + e.message })}\n\n`);
    res.write(`data: ${JSON.stringify({ type: 'done', code: 1 })}\n\n`);
    res.end();
  }
}

// SSE relay of a job: its output lines as they are stored, then `done` when it finishes.
// Leaving the page only stops the relay, never the job.
async function streamJob(res, id) {
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
  const send = obj => res.write(`data: ${JSON.stringify(obj)}\n\n`);
  let closed = false, seq = 0, lastImported = -1, announced = false;
  res.on('close', () => { closed = true; });
  const relay = lines => {
    for (const l of lines) {
      seq = l.seq;
      const m = l.text.match(/Importados:\s*(\d+)/);                // throttle "Importados: N" counters
      if (m) {
        const n = parseInt(m[1]);
        if (n - lastImported >= 10) { lastImported = n; send({ type: 'progress', text: l.text, n }); }
        continue;
      }
      send({ type: l.level, text: l.text });
    }
  };
  send({ type: 'start', job: id });
  try {
    while (!closed) {
      const q = jobQueue();
      relay(await q.logs(id, seq));
      const job = await q.get(id);
      if (!job) { send({ type: 'error', text: '✗ El trabajo ya no existe' }); send({ type: 'done', code: 1 }); break; }
      if (job.status === 'queued' && !job.startedAt && !announced) { announced = true; send({ type: 'log', text: `En cola (trabajo #${id})…` }); }
      if (TERMINAL.includes(job.status)) {
        relay(await q.logs(id, seq));                                  // lines written just before finishing
        send({ type: 'done', code: job.status === 'done' ? 0 : 1, status: job.status });
        break;
      }
      await new Promise(r => setTimeout(r, 400));
    }
  } catch (e) {
    send({ type: 'error', text: '✗ ' + e.message });
    send({ type: 'done', code: 1 });
  }
  res.end();
}

async function apiJobs(res, searchParams) {
  try {
    const limit = Math.min(200, parseInt(searchParams.get('limit')) || 50);
    const jobs = (await jobQueue().list({ limit })).map(j => ({ ...j, label: JOBS[j.type]?.label || j.type }));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ jobs, worker: worker ? 'embedded' : 'external' }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiJobAction(res, id, action) {
  try {
    const q = jobQueue();
    const out = action === 'cancel' ? { status: await q.cancel(id) } : { job: await q.retry(id) };
    const fail = action === 'cancel' ? !out.status && 'El trabajo ya había terminado' : !out.job && 'Solo se puede reintentar un trabajo terminado';
    if (fail) { res.writeHead(409, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: fail })); }
    appendLog('info', 'jobs', `Trabajo ${id}: ${action === 'cancel' ? 'cancelación pedida' : `reintentado como ${out.job.id}`}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(out));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// Jobs waiting or running: the engine/store switches wait for them
async function busyJobs() {
  try { return (await jobQueue().activeCount()) > 0; } catch { return false; }
}

// ── Parsear cuerpo JSON ───────────────────────────────────────────
function parseBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', c => body += c);
    req.on('end', () => { try { resolve(JSON.parse(body || '{}')); } catch { resolve({}); } });
    req.on('error', reject);
  });
}

// ── GPX moving/stopped time ───────────────────────────────────────
async function computeGpxTimes(file) {
  try { const buf = await readTrackFile(file, blob); return buf ? computeTimes(parseGpx(gpxText(buf)).points) : null; } catch { return null; }
}

// ── API /tracks/:id ───────────────────────────────────────────────
async function apiGetTrackById(res, id, full = false, viewer = null) {
  try {
    const track = await repo.getTrack(id);
    if (!track) { res.writeHead(404); res.end('Not found'); return; }

    const MAX_PTS = 800;
    const radius = await privacyRadiusFor(track.owner_id, viewer);
    let allPts = await repo.getPoints(id, { clean: !!track.cleaned });
    let zones = [];
    if (radius) ({ points: allPts, zones } = applyPrivacy(track, allPts, radius));
    if (!full && allPts.length > MAX_PTS) {
      const step = Math.ceil(allPts.length / MAX_PTS);
      allPts = allPts.filter((_, i) => i % step === 0);
    }
    track.points = allPts.map(p => [p.lat, p.lon, p.ele]);
    track.bounds = radius ? boundsOf(allPts)
      : (track.sw_lat != null) ? [[track.sw_lat, track.sw_lon], [track.ne_lat, track.ne_lon]] : null;
    track.privacy_hidden = !!radius;

    // Compute moving/stopped time from GPX if not cached
    if (track.moving_time == null) {
      const times = await computeGpxTimes(track.file);
      if (times) {
        track.moving_time  = times.moving;
        track.stopped_time = times.stopped;
        await repo.setTimes(id, times.moving, times.stopped);
      }
    }

    track.tags      = track.tags      ? (() => { try { return JSON.parse(track.tags);      } catch { return [];   } })() : [];
    track.waypoints = track.waypoints_json ? (() => { try { return JSON.parse(track.waypoints_json); } catch { return []; } })() : [];
    if (zones.length) {
      track.waypoints = track.waypoints.filter(w => !inZones(w.lat, w.lon, zones));
      // Exact start/end coordinates would give the hidden place away
      for (const k of Object.keys(track)) if (/^(start|end|center)_(lat|lon)$/.test(k)) track[k] = null;
      if (allPts.length) { track.center_lat = allPts[Math.floor(allPts.length / 2)].lat; track.center_lon = allPts[Math.floor(allPts.length / 2)].lon; }
      if (track.bounds) { [[track.sw_lat, track.sw_lon], [track.ne_lat, track.ne_lon]] = track.bounds; }
    }
    delete track.waypoints_json;
    // The warning about anomalous points is for whoever can act on it
    const mayAct = viewer && (viewer.role === 'admin' || (viewer.sub && viewer.sub === track.owner_id));
    let anomalies = null;
    try { anomalies = mayAct && track.anomalies ? JSON.parse(track.anomalies) : null; } catch {}
    if (anomalies && anomalies.applied) { const { prev, ...ap } = anomalies.applied; anomalies = { ...anomalies, applied: ap }; }   // the backup of the previous geometry stays server-side
    track.anomalies = anomalies;
    track.owner_avatar = track.owner_avatar_key ? `/api/profile/avatar/${encodeURIComponent(track.owner_avatar_key)}` : null;
    delete track.owner_avatar_key;
    track.author_points = await routePoints(sqlDb(), track.id, await gamificationConfig()).catch(() => null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(track));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── ZIP builder (pure Node — zlib for deflate, no npm deps) ──────
const _crc32t = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xFFFFFFFF;
  for (let i = 0; i < buf.length; i++) c = _crc32t[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}

function buildZip(entries) {
  const locals = [];
  const cds    = [];
  let   offset = 0;

  for (const { name, data } of entries) {
    const nb   = Buffer.from(name, 'utf8');
    const crc  = crc32(data);
    const comp = zlib.deflateRawSync(data, { level: 6 });
    const pay  = comp.length < data.length ? comp : data;
    const meth = pay === comp ? 8 : 0;

    const lh = Buffer.alloc(30 + nb.length);
    lh.writeUInt32LE(0x04034b50,  0);
    lh.writeUInt16LE(20,          4);
    lh.writeUInt16LE(0x0800,      6);
    lh.writeUInt16LE(meth,        8);
    lh.writeUInt16LE(0,          10);
    lh.writeUInt16LE(0,          12);
    lh.writeUInt32LE(crc,        14);
    lh.writeUInt32LE(pay.length, 18);
    lh.writeUInt32LE(data.length,22);
    lh.writeUInt16LE(nb.length,  26);
    lh.writeUInt16LE(0,          28);
    nb.copy(lh, 30);

    const cd = Buffer.alloc(46 + nb.length);
    cd.writeUInt32LE(0x02014b50,   0);
    cd.writeUInt16LE(20,           4);
    cd.writeUInt16LE(20,           6);
    cd.writeUInt16LE(0x0800,       8);
    cd.writeUInt16LE(meth,        10);
    cd.writeUInt16LE(0,           12);
    cd.writeUInt16LE(0,           14);
    cd.writeUInt32LE(crc,         16);
    cd.writeUInt32LE(pay.length,  20);
    cd.writeUInt32LE(data.length, 24);
    cd.writeUInt16LE(nb.length,   28);
    cd.writeUInt16LE(0,           30);
    cd.writeUInt16LE(0,           32);
    cd.writeUInt16LE(0,           34);
    cd.writeUInt16LE(0,           36);
    cd.writeUInt32LE(0,           38);
    cd.writeUInt32LE(offset,      42);
    nb.copy(cd, 46);

    locals.push(lh, pay);
    cds.push(cd);
    offset += lh.length + pay.length;
  }

  const cdBuf = Buffer.concat(cds);
  const eocd  = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50,      0);
  eocd.writeUInt16LE(0,               4);
  eocd.writeUInt16LE(0,               6);
  eocd.writeUInt16LE(entries.length,  8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length,   12);
  eocd.writeUInt32LE(offset,         16);
  eocd.writeUInt16LE(0,              20);

  return Buffer.concat([...locals, cdBuf, eocd]);
}

// ── Export GPX ────────────────────────────────────────────────────
function exportGpxResponse(res, tracksData, filename) {
  const gpx = buildGpx(tracksData);
  const safe = filename.replace(/[^\w\s\-áéíóúñÁÉÍÓÚÑ.]/g, '_').trim();
  res.writeHead(200, {
    'Content-Type': 'application/gpx+xml; charset=utf-8',
    'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(safe)}`,
  });
  res.end(gpx);
}
// viewer: req.user — tracks it may not see are skipped and privacy zones apply (null = no checks).
async function getTracksForExport(ids, mode, maxPts, viewer = null) {
  const result = [];
  for (const id of ids) {
    const t = await repo.getTrack(id);
    if (!t) continue;
    if (viewer && viewer.role !== 'admin' && t.owner_id !== viewer.sub && t.visibility !== 'public') continue;
    let pts = await repo.getPoints(t.id, { clean: !!t.cleaned });
    let wpts = null;
    const radius = await privacyRadiusFor(t.owner_id, viewer);
    if (radius) {
      const r = applyPrivacy(t, pts, radius);
      pts = r.points;
      try { wpts = JSON.parse(t.waypoints_json || '[]').filter(w => !inZones(w.lat, w.lon, r.zones)); } catch { wpts = []; }
    }
    if (mode === 'simplified') pts = sampleEvenly(pts, maxPts);
    result.push({ id: t.id, name: t.name, date: t.date, file: t.file, activity: t.activity, sierra: t.sierra || t.zone, pts,
                  ...(wpts ? { waypoints: wpts } : {}), privacy: !!radius });
  }
  return result;
}
async function apiExportGpx(req, res) {
  try {
    const body   = await parseBody(req);
    const ids    = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
    const mode   = body.mode === 'simplified' ? 'simplified' : 'full';
    const maxPts = parseInt(body.pts) || 500;
    const format = body.format === 'zip' ? 'zip' : 'gpx';
    const layout = body.layout === 'flat' ? 'flat' : 'tree';
    if (!ids.length) { res.writeHead(400); return res.end('ids required'); }
    const data = await getTracksForExport(ids, mode, maxPts, req.user);
    if (!data.length) { res.writeHead(404); return res.end('No tracks found'); }

    if (format === 'zip') {
      const safeName = s => s.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim() || 'track';
      const usedNames = new Set();
      const entries = data.map(t => {
        const gpx = buildGpx([t]);
        let zipName;
        const dir = layout === 'tree' ? `${safeName(t.activity || 'Sin actividad')}/${safeName(t.sierra || 'General')}/` : '';
        let base = dir + safeName(t.name) + '.gpx';
        if (usedNames.has(base)) base = dir + safeName(t.name) + '_' + t.id + '.gpx';
        usedNames.add(base);
        zipName = base;
        return { name: zipName, data: Buffer.from(gpx, 'utf8') };
      });
      const zipBuf  = buildZip(entries);
      const zipFile = `gpx-export-${new Date().toISOString().slice(0,10)}.zip`;
      res.writeHead(200, {
        'Content-Type': 'application/zip',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(zipFile)}`,
        'Content-Length': zipBuf.length,
      });
      res.end(zipBuf);
    } else {
      const filename = data.length === 1
        ? data[0].name + '.gpx'
        : `gpx-export-${new Date().toISOString().slice(0,10)}.gpx`;
      exportGpxResponse(res, data, filename);
    }
  } catch(e) { res.writeHead(500); res.end(e.message); }
}
async function apiExportGpxSingle(res, id, searchParams, viewer) {
  try {
    const mode   = searchParams.get('mode') === 'simplified' ? 'simplified' : 'full';
    const maxPts = parseInt(searchParams.get('pts')) || 500;
    const data = await getTracksForExport([id], mode, maxPts, viewer);
    if (!data.length) { res.writeHead(404); return res.end('Not found'); }
    exportGpxResponse(res, data, data[0].name + '.gpx');
  } catch(e) { res.writeHead(500); res.end(e.message); }
}

// Original GPX with the current DB metadata applied (the stored file is never rewritten); null if missing.
async function originalGpxWithMeta(track) {
  const buf = await readTrackFile(track.file, blob);
  return buf ? applyGpxMetadata(gpxText(buf), metaFromTrack(track)) : null;
}

// GET /api/tracks/:id/gpx           → original GPX file from disk
// GET /api/tracks/:id/gpx?pts=300   → generated GPX with N simplified points
async function apiDownloadGpx(res, id, searchParams, viewer) {
  try {
    const track = await repo.getTrack(id);
    if (!track) { res.writeHead(404); res.end('Not found'); return; }

    const ptsParam = searchParams.get('pts');
    // Someone else's route with a privacy zone: the original would reveal it, so a trimmed GPX is built
    if (await privacyRadiusFor(track.owner_id, viewer)) {
      const data = await getTracksForExport([id], ptsParam && ptsParam !== 'all' ? 'simplified' : 'full', Math.max(2, parseInt(ptsParam) || 300), viewer);
      if (!data.length) { res.writeHead(404); res.end('Not found'); return; }
      return exportGpxResponse(res, data, downloadName(track.name));
    }
    if (!ptsParam || ptsParam === 'all') {
      const gpx = await originalGpxWithMeta(track);
      if (gpx == null) { res.writeHead(404); res.end('GPX file not found in the store'); return; }
      res.writeHead(200, {
        'Content-Type': 'application/gpx+xml; charset=utf-8',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(downloadName(track.name))}`,
      });
      res.end(gpx);
    } else {
      const maxPts = Math.max(2, parseInt(ptsParam) || 300);
      const data = await getTracksForExport([id], 'simplified', maxPts);
      if (!data.length) { res.writeHead(404); res.end('Not found'); return; }
      exportGpxResponse(res, data, data[0].name + '.gpx');
    }
  } catch(e) { res.writeHead(500); res.end(e.message); }
}

// ── API: list _TEMP_ files ────────────────────────────────────────
function apiTempFiles(res, srcDir) {
  try {
    const dir = srcDir ? path.normalize(path.resolve(srcDir)) : path.join(ROOT, 'TracksGps', '_TEMP_');
    function collect(d, base) {
      const out = [];
      try {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const rel = base ? base + '/' + e.name : e.name;
          if (e.isDirectory() && e.name !== '_REVIEW_') out.push(...collect(path.join(d, e.name), rel));
          else if (e.name.toLowerCase().endsWith('.gpx')) out.push({ rel, name: e.name });
        }
      } catch {}
      return out;
    }
    const files = fs.existsSync(dir) ? collect(dir, '') : [];
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(files));
  } catch(e) { res.writeHead(500); res.end(e.message); }
}

// ── Versión de los datos ──────────────────────────────────────────
// Caches of /api/search (pill counts, meta) are keyed by this version.
let _dataEpoch = 0;   // bumped on every in-process data change (edits don't go through the job queue)
function dataChanged() { _dataEpoch++; }
// Version of the visible data: job queue (imports and other jobs, also from the external worker) + local edits
async function dataVersionKey() { return `${await jobQueue().dataVersion().catch(() => 0)}:${_dataEpoch}`; }

// ── API /tracks ───────────────────────────────────────────────────
async function apiGetTracks(res, viewerId = null, mineOnly = false) {
  try {
    let tracks = await repo.listTracks();
    if (viewerId != null) {
      // mineOnly (editor): just this user's tracks. Otherwise (compare, trazar): public + own private.
      const where = mineOnly ? 'owner_id = ?' : "visibility = 'public' OR owner_id = ?";
      const visible = new Set((await sqlDb().all(`SELECT id FROM tracks WHERE ${where}`, [viewerId])).map(r => r.id));
      tracks = tracks.filter(t => visible.has(t.id));
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(tracks));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}


async function deleteTrackById(id) {
  // Photo rows go away with the track (FK cascade); their files must be removed by hand
  const photos = await sqlDb().all('SELECT filename, thumb_filename FROM track_photos WHERE track_id = ?', [id]).catch(() => []);
  const file = await repo.deleteTrack(id);
  if (!file) return { ok: false, error: 'Not found' };
  for (const p of photos) for (const f of [p.filename, p.thumb_filename]) if (f) await photoDel(f);
  dataChanged();
  let fileDeleted = false;
  try { fileDeleted = await deleteTrackFile(file, blob); }
  catch (e) { console.error(`[store] no se pudo borrar ${file}: ${e.message}`); }   // the DB row is already gone
  return { ok: true, fileDeleted };
}

async function apiDeleteTrack(res, id) {
  try {
    const result = await deleteTrackById(id);
    if (!result.ok) { res.writeHead(404); res.end(result.error); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── Gamificación: configuración editable (app_settings 'gamification') + cálculo ──
async function getSetting(key) {
  const r = await sqlDb().get('SELECT value FROM app_settings WHERE key = ?', [key]).catch(() => null);
  try { return r ? JSON.parse(r.value) : null; } catch { return null; }
}
// Self-service registration: open unless the admin closed it (app_settings 'auth')
async function registrationOpen() { const a = await getSetting('auth'); return !(a && a.registration_open === false); }
async function gamificationConfig() { return mergeConfig(await getSetting('gamification')); }
// Completed (non-planned) tracks of a user, in the shape computeAchievements expects
async function userCompletedTracks(uid) {
  return sqlDb().all(
    `SELECT id, name, activity, distance, elevation_gain, moving_time, time_segments, days_declared, province, circular, date
     FROM tracks WHERE owner_id = ? AND NOT planned`, [uid]);
}
// Routes counted as multi-day with the given config (Admin → Varios días), most days first.
// `elapsedHours` only when the GPX times can be trusted: glued files give absurd spans (e.g. 195 989 h).
// Ids of the multi-day routes, for the visor filter; recomputed only when the data changes
let _multiDayIds = { v: null, ids: null };
async function multiDayIds(version) {
  if (_multiDayIds.v === version && _multiDayIds.ids) return _multiDayIds.ids;
  const { multiDay } = await multiDayList(await gamificationConfig());
  _multiDayIds = { v: version, ids: multiDay.map(r => r.id) };
  return _multiDayIds.ids;
}

async function multiDayList(cfg) {
  const tracks = await sqlDb().all(
    `SELECT t.id, t.name, t.activity, t.date, t.distance, t.elevation_gain, t.moving_time, t.time_segments, t.days_declared,
            u.username AS owner
     FROM tracks t LEFT JOIN users u ON u.id = t.owner_id WHERE NOT t.planned`);
  const multiDay = tracks.map(t => ({ t, i: multiDayInfo(t, cfg) })).filter(x => x.i.multiDay)
    .sort((a, b) => b.i.estDays - a.i.estDays || b.i.estHours - a.i.estHours)
    .map(({ t, i }) => ({ id: t.id, name: t.name, owner: t.owner, activity: t.activity, date: t.date,
      km: Math.round((Number(t.distance) || 0) * 10) / 10, gain: t.elevation_gain,
      estHours: i.estHours, movingHours: i.movingHours, elapsedHours: i.timesTrusted ? i.elapsedHours : null,
      timesTrusted: i.timesTrusted, reason: i.reason, estDays: i.estDays,
      declared: t.days_declared == null || t.days_declared === '' ? null : Number(t.days_declared) }));
  return { multiDay, totalTracks: tracks.length };
}

async function userAchievements(uid, cfg) {
  const db = sqlDb();
  const photos = (await db.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM track_photos WHERE owner_id = ?', [uid])).n;
  const lists  = (await db.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM user_lists WHERE owner_id = ?', [uid])).n;
  return computeAchievements(await userCompletedTracks(uid), { photos, lists }, cfg);
}

// Icon of a list: a key of icons.js (letters, digits and dashes) or null for the default
const listIcon = v => (typeof v === 'string' && /^[a-z0-9-]{1,40}$/.test(v) ? v : null);

// Access level of a user to a list: 'owner' | 'editor' | 'viewer' | null (+ exists flag).
async function listAccess(listId, userId, isAdmin = false) {
  const l = await sqlDb().get('SELECT owner_id, visibility FROM user_lists WHERE id = ?', [listId]);
  if (!l) return { role: null, exists: false };
  if (l.owner_id === userId) return { role: 'owner', exists: true, list: l };
  if (isAdmin) return { role: 'owner', exists: true, list: l };
  const share = await sqlDb().get('SELECT can_edit FROM user_list_shares WHERE list_id = ? AND user_id = ?', [listId, userId]);
  if (share) return { role: share.can_edit ? 'editor' : 'viewer', exists: true, list: l };
  if (l.visibility === 'public') return { role: 'viewer', exists: true, list: l };
  return { role: null, exists: true, list: l };
}

// Coerces and checks the numeric editable fields in place; returns an error message or null.
//   days_declared: NULL auto · 0 several (no number) · 1 one day · N days
//   difficulty:    NULL from IBP · 0 Muy fácil … 5 Extrema
function normalizeTrackFields(f) {
  const int = (k, min, max, msg) => {
    if (!(k in f)) return null;
    f[k] = f[k] === null || f[k] === '' ? null : Number(f[k]);
    return f[k] === null || (Number.isInteger(f[k]) && f[k] >= min && f[k] <= max) ? null : msg;
  };
  return int('days_declared', 0, 365, 'Días no válidos') || int('difficulty', 0, 5, 'Dificultad no válida');
}

// True if the track belongs to ownerId (used to gate non-admin edits).
async function ownsTrack(id, ownerId) {
  const t = await sqlDb().get('SELECT 1 FROM tracks WHERE id = ? AND owner_id = ?', [id, ownerId]);
  return !!t;
}
// For a non-admin (ownerId set), keep only the ids they own; admins (null) keep all.
async function ownedOnly(ids, ownerId) {
  if (ownerId == null || !ids.length) return ids;
  const rows = await sqlDb().all(`SELECT id FROM tracks WHERE owner_id = ? AND id IN (${ids.map(() => '?').join(',')})`, [ownerId, ...ids]);
  return rows.map(r => r.id);
}

async function apiBulkDelete(req, res, ownerId = null) {
  try {
    const body = await parseBody(req);
    let ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
    if (!ids.length) { res.writeHead(400); res.end('No ids'); return; }
    ids = await ownedOnly(ids, ownerId);
    if (!ids.length) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'No puedes borrar rutas que no son tuyas' })); }
    let deleted = 0, filesDeleted = 0;
    for (const id of ids) {
      const r = await deleteTrackById(id);
      if (r.ok) { deleted++; if (r.fileDeleted) filesDeleted++; }
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, deleted, filesDeleted }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// Files live in the immutable store, so "moving" a track only changes its metadata.
async function apiMoveTrack(req, res, id) {
  try {
    const { category: actParam, zone } = await parseBody(req);
    if (!actParam) { res.writeHead(400); res.end('category required'); return; }
    if (!(await repo.moveTrack(id, actParam, zone))) { res.writeHead(404); res.end('Not found'); return; }
    dataChanged();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// Keeps tracks.search_text in step with name/sierra/province/tags (synchronous; the rest of the derived data doesn't depend on them).
async function refreshSearchText(ids, changed) {
  if (!changed.some(k => ['name', 'sierra', 'zone', 'province', 'activity', 'tags'].includes(k))) return;
  try {
    const db = sqlDb();
    for (const t of await db.all('SELECT id, name, sierra, zone, province, activity, tags FROM tracks WHERE id = ANY(?::int[])', [ids]))
      await db.run('UPDATE tracks SET search_text = ? WHERE id = ?', [searchText(t), t.id]);
  } catch (e) { console.error('search_text:', e.message); }
}

async function apiPatchTrack(req, res, id) {
  try {
    const body   = await parseBody(req);
    const fields = Object.keys(body).filter(k => EDITABLE_FIELDS.has(k));
    if (!fields.length) { res.writeHead(400); res.end('No editable fields'); return; }
    const bad = normalizeTrackFields(body);
    if (bad) { res.writeHead(400, J); return res.end(JSON.stringify({ error: bad })); }
    // The GPX is immutable: metadata lives only in the DB (it is applied on download).
    await repo.updateTrack(id, body);
    await refreshSearchText([id], Object.keys(body));
    dataChanged();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiBulkUpdate(req, res, ownerId = null) {
  try {
    const body = await parseBody(req);
    const { fields, notesAppend } = body;
    let { ids } = body;
    if (!Array.isArray(ids) || !ids.length || !fields) {
      res.writeHead(400); res.end('Invalid body'); return;
    }
    const editFields = Object.keys(fields).filter(k => EDITABLE_FIELDS.has(k) && fields[k] !== undefined);
    if (!editFields.length) { res.writeHead(400); res.end('No fields'); return; }
    const bad = normalizeTrackFields(fields);
    if (bad) { res.writeHead(400, J); return res.end(JSON.stringify({ error: bad })); }
    ids = await ownedOnly(ids.map(Number).filter(Boolean), ownerId);
    if (!ids.length) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'No puedes editar rutas que no son tuyas' })); }
    await repo.bulkUpdate(ids, fields, !!notesAppend);
    await refreshSearchText(ids, Object.keys(fields));
    dataChanged();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, updated: ids.length }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── API: configuración (actividades, sierras) ─────────────────────
async function apiConfigList(res, table) {
  try {
    const rows = await repo.listConfig(table);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(rows));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiConfigCreate(req, res, table) {
  try {
    const row = await repo.createConfig(table, await parseBody(req));
    res.writeHead(201, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(row));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiConfigUpdate(req, res, table, id) {
  try {
    const body = await parseBody(req);
    // Callers that don't send the icon keep the current one
    if (table === 'config_activities' && body.icon === undefined)
      body.icon = (await sqlDb().get('SELECT icon FROM config_activities WHERE id = ?', [id]))?.icon ?? null;
    const row = await repo.updateConfig(table, id, body);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(row));
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiConfigDelete(res, table, id) {
  try {
    await repo.deleteConfig(table, id);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiConfigProvinces(res) {
  try {
    const geo = await repo.geo();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(geo));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── Admin API ─────────────────────────────────────────────────────
const BACKUPS_DIR        = path.join(ROOT, 'data', 'backups');
const BACKUP_CONFIG_PATH = path.join(ROOT, 'data', 'backup-config.json');

function readBackupConfig() {
  try { return JSON.parse(fs.readFileSync(BACKUP_CONFIG_PATH, 'utf8')); } catch { return { maxKeep: 10 }; }
}
function writeBackupConfig(cfg) {
  fs.writeFileSync(BACKUP_CONFIG_PATH, JSON.stringify(cfg), 'utf8');
}

function listBackupFiles() {
  try {
    return fs.readdirSync(BACKUPS_DIR)
      .filter(f => f.endsWith('.db.gz') || f.endsWith('.db'))
      .map(f => { const s = fs.statSync(path.join(BACKUPS_DIR, f)); return { name: f, size: s.size, mtime: s.mtime.toISOString() }; })
      .sort((a, b) => b.mtime.localeCompare(a.mtime));
  } catch { return []; }
}

function pruneBackups(maxKeep) {
  const files = listBackupFiles();
  for (const f of files.slice(maxKeep)) {
    try { fs.unlinkSync(path.join(BACKUPS_DIR, f.name)); } catch {}
  }
}

// Backups are always a gzipped SQLite file, so they restore into either engine.
// With Postgres the data is dumped to SQLite by db-copy (which verifies the copy).
async function createBackupFile() {
  fs.mkdirSync(BACKUPS_DIR, { recursive: true });
  const ts      = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const tmpPath = path.join(BACKUPS_DIR, `tracks-${ts}.db`);
  const gz      = tmpPath + '.gz';
  const out = [];
  const code = await runStreaming(process.execPath,
    [path.join(ROOT, 'scripts', 'db-copy.js'), '--to', 'sqlite', '--sqlite', tmpPath, '--replace'], l => out.push(l));
  if (code !== 0) {
    const err = new Error('Volcado de PostgreSQL fallido: ' + (out.filter(l => l.startsWith('✗')).slice(-1)[0] || out.slice(-1)[0] || `código ${code}`));
    err.output = out.slice(-30);   // shown in Admin → Logs → Ver detalle
    try { fs.unlinkSync(tmpPath); } catch {}
    throw err;
  }
  await pipeline(fs.createReadStream(tmpPath), zlib.createGzip({ level: 6 }), fs.createWriteStream(gz));
  fs.unlinkSync(tmpPath);
  return gz;
}

async function apiAdminStats(res) {
  try {
    const { summary, cats, dbSize, walSize } = await dbSummary();
    const backups = listBackupFiles();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ...summary, cats, dbSize, gpxCount: summary.tracks, backups, driver: 'postgres' }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiAdminBackup(res, user = null) {
  try {
    const gz   = await createBackupFile();
    const cfg  = readBackupConfig();
    pruneBackups(cfg.maxKeep || 10);
    const size = fs.statSync(gz).size;
    appendLog('info', 'backup', `Copia de seguridad creada: ${path.basename(gz)}`, { size });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, name: path.basename(gz), size }));
  } catch (e) {
    appendLog('error', 'backup', 'Copia de seguridad fallida', { error: e, user });
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function apiAdminBackups(res) {
  try {
    fs.mkdirSync(BACKUPS_DIR, { recursive: true });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(listBackupFiles()));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiAdminRestore(res, filename) {
  try {
    if (/[/\\]/.test(filename)) { res.writeHead(400); res.end('Invalid filename'); return; }
    const src = path.join(BACKUPS_DIR, filename);
    if (!src.startsWith(BACKUPS_DIR) || !fs.existsSync(src)) {
      res.writeHead(404); res.end('Backup not found'); return;
    }
    // Unpack the SQLite backup and load it into Postgres with db-copy
    const tmp = path.join(BACKUPS_DIR, `restore-${Date.now()}.tmp.db`);
    const rm = () => { for (const ext of ['', '-wal', '-shm']) { try { fs.unlinkSync(tmp + ext); } catch {} } };
    try {
      if (filename.endsWith('.gz')) await pipeline(fs.createReadStream(src), zlib.createGunzip(), fs.createWriteStream(tmp));
      else fs.copyFileSync(src, tmp);
      const out = [];
      const code = await runStreaming(process.execPath, [path.join(ROOT, 'scripts', 'db-copy.js'), '--to', 'postgres', '--replace'],
        l => out.push(l), { env: { ...process.env, SQLITE_PATH: tmp } });
      if (code !== 0) throw new Error('Carga en PostgreSQL fallida: ' + out.slice(-3).join(' · '));
    } finally { rm(); }
    dataChanged();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

function apiAdminDeleteBackup(res, filename) {
  try {
    if (/[/\\]/.test(filename)) { res.writeHead(400); res.end('Invalid filename'); return; }
    const target = path.join(BACKUPS_DIR, filename);
    if (!target.startsWith(BACKUPS_DIR) || !fs.existsSync(target)) {
      res.writeHead(404); res.end('Not found'); return;
    }
    fs.unlinkSync(target);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

async function apiAdminVacuum(res) {
  try {
    await repo.pool.query('VACUUM (ANALYZE) tracks, config_activities, config_sierras');
    const { dbSize } = await dbSummary();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, dbSize }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// Postgres has no integrity_check: verify geometries and that elevations and counts match the points.
async function pgIntegrity() {
  const r = (await repo.pool.query(`
    SELECT
      count(*) FILTER (WHERE geom IS NOT NULL AND NOT ST_IsValid(geom))::int                                    AS geom_invalid,
      count(*) FILTER (WHERE geom_clean IS NOT NULL AND NOT ST_IsValid(geom_clean))::int                        AS geom_clean_invalid,
      count(*) FILTER (WHERE ele IS NOT NULL AND cardinality(ele) <> COALESCE(ST_NPoints(geom), 0))::int         AS ele_mismatch,
      count(*) FILTER (WHERE ele_clean IS NOT NULL AND cardinality(ele_clean) <> COALESCE(ST_NPoints(geom_clean), 0))::int AS ele_clean_mismatch,
      count(*) FILTER (WHERE raw_count <> COALESCE(ST_NPoints(geom), 0))::int                                   AS raw_count_mismatch,
      count(*) FILTER (WHERE cleaned = 1 AND clean_count <> COALESCE(ST_NPoints(geom_clean), 0))::int           AS clean_count_mismatch
    FROM tracks`)).rows[0];
  const label = { geom_invalid: 'geometría no válida', geom_clean_invalid: 'geometría limpia no válida',
    ele_mismatch: 'altitudes ≠ puntos', ele_clean_mismatch: 'altitudes limpias ≠ puntos limpios',
    raw_count_mismatch: 'raw_count ≠ puntos', clean_count_mismatch: 'clean_count ≠ puntos limpios' };
  const bad = Object.entries(r).filter(([, n]) => n > 0).map(([k, n]) => `${label[k]}: ${n} rutas`);
  return bad.length ? bad : ['ok'];
}

async function apiAdminIntegrity(res) {
  try {
    const result = await pgIntegrity();
    const ok = result.length === 1 && result[0] === 'ok';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok, result }));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── Deployment lock (Admin cannot change engine/store in docker-compose) ───────
const BACKENDS_LOCKED = !!process.env.LOCK_BACKENDS;
const LOCKED_MSG = 'Fijado por el despliegue (docker-compose): cámbialo en su configuración';

// Runs a command and streams its output lines; resolves with the exit code.
function runStreaming(cmd, args, onLine, opts = {}) {
  return new Promise(resolve => {
    const child = spawn(cmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
    let buf = '';
    const feed = chunk => {
      buf += chunk.toString().replace(/\r(?!\n)/g, '\n');
      const lines = buf.split('\n'); buf = lines.pop();
      lines.map(l => l.trim()).filter(Boolean).forEach(onLine);
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('error', e => { onLine('✗ ' + e.message); resolve(-1); });
    child.on('close', code => { if (buf.trim()) onLine(buf.trim()); resolve(code); });
  });
}

const { dockerBin, dockerEnv } = require('./scripts/docker');

// Persists a setting in .env and in this process's environment (inherited by the scripts it runs).
function setEnvVar(name, value) {
  const file = path.join(ROOT, '.env');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  const re = new RegExp(`^${name}=.*$`, 'm');
  text = re.test(text) ? text.replace(re, `${name}=${value}`) : `${name}=${value}\n` + text;
  fs.writeFileSync(file, text);
  process.env[name] = value;
}


// ── GPX store status (Admin → Base de datos) ────────────────────────────────────

async function storeStatus() {
  if (!require('./config').S3.endpoint) return { configured: false, reachable: false };
  try {
    await blob.ping();
    return { configured: true, reachable: true, files: (await blob.list()).length, where: blob.where };
  } catch (e) {
    return { configured: true, reachable: false, where: blob.where, error: e.message };
  }
}

async function apiStorageStatus(res) {
  try {
    const body = { s3: await storeStatus(), busy: await busyJobs(), locked: BACKENDS_LOCKED };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: e.message }));
  }
}

// ── Sincronización local (Admin → Base de datos) ────────────────────────────────

// ── Enrutador ──────────────────────────────────────────────────────
async function handleRequest(req, res) {
  const { pathname, searchParams } = new URL(req.url, `http://localhost:${PORT}`);
  const method = req.method;
  const _t0 = Date.now();
  const _origEnd = res.end.bind(res);
  res.end = function(...a) { const ms = Date.now() - _t0; if (ms > 80 && !String(res.getHeader('Content-Type')).includes('event-stream')) console.log(`[slow] ${ms}ms  ${method} ${pathname}`); return _origEnd(...a); };
  enableCompression(req, res);   // brotli/gzip for JSON and text bodies

  // Same-origin only: no CORS headers, and changes requested by another site are refused
  // (a page on another origin could otherwise send POST/DELETE to this server from the browser).
  if (!['GET', 'HEAD'].includes(method) && req.headers.origin) {
    let sameOrigin = false;
    try { sameOrigin = new URL(req.headers.origin).host === req.headers.host; } catch {}
    if (!sameOrigin) { res.writeHead(403); return res.end('Cross-origin request refused'); }
  }
  if (method === 'OPTIONS') { res.writeHead(204); res.end(); return; }

  // ── Auth ──────────────────────────────────────────────────────────
  authMiddleware(req);
  // The token carries the role at login time: use the live account state so that deactivating a
  // user or changing their role from Admin takes effect at once.
  if (req.user) {
    const live = await liveUser(req.user.sub);
    if (!live || !live.active) { clearCookie(res); req.user = null; }
    else { req.user.role = live.role; req.user.username = live.username; }
  }

  // Login, registration, password reset and privacy policy pages + auth endpoints are public
  if (pathname === '/login') return serveStatic(res, path.join(ROOT, 'login.html'), req);
  if (pathname === '/registro') return serveStatic(res, path.join(ROOT, 'registro.html'), req);
  if (pathname === '/restablecer') return serveStatic(res, path.join(ROOT, 'restablecer.html'), req);
  if (pathname === '/privacidad') return serveStatic(res, path.join(ROOT, 'privacidad.html'), req);

  // ── Páginas públicas (sin sesión) e indexables: ruta, perfil, lista, sitemap, robots ──
  if (method === 'GET' || method === 'HEAD') {
    const pubRoute = pathname.match(/^\/ruta\/(\d+)(-[^/]*)?$/);
    const pubUser = pathname.match(/^\/u\/([A-Za-z0-9._-]{2,32})$/);
    const pubList = pathname.match(/^\/lista\/(\d+)(-[^/]*)?$/);
    if (pubRoute || pubUser || pubList) {
      const ctx = { base: baseUrl(req), viewer: req.user };
      try {
        const out = pubRoute ? await publicPages.routeMeta(sqlDb(), parseInt(pubRoute[1]), { ...ctx, slug: pubRoute[2] || '' })
          : pubUser ? await publicPages.renderProfile(sqlDb(), pubUser[1], { ...ctx, pageNo: Math.max(0, parseInt(searchParams.get('p')) || 0) })
          : await publicPages.renderList(sqlDb(), parseInt(pubList[1]), { ...ctx, slug: pubList[2] || '' });
        if (out.location) { res.writeHead(301, { Location: out.location }); return res.end(); }
        // A route is the app's own track page plus its metadata (same look, map layers and tabs)
        if (out.meta) out.html = publicPages.injectRoute(fs.readFileSync(path.join(ROOT, 'track.html'), 'utf8'), out.meta);
        // Anonymous pages are the same for everybody (CDN-cacheable); signed-in ones show the user's nav
        res.writeHead(out.status, { 'Content-Type': 'text/html; charset=utf-8', Vary: 'Cookie',
          'Cache-Control': req.user ? 'private, no-cache' : 'public, max-age=300' });
        return res.end(out.html);
      } catch (e) {
        console.error('public page:', e.message);
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Error');
      }
    }
    if (pathname === '/sitemap.xml') {
      const xml = await publicPages.renderSitemap(sqlDb(), { base: baseUrl(req) });
      res.writeHead(200, { 'Content-Type': 'application/xml; charset=utf-8', 'Cache-Control': 'public, max-age=3600' });
      return res.end(xml);
    }
    // Liveness for the Docker healthcheck: no session needed, says nothing beyond "the app and its database answer"
    if (pathname === '/api/health') {
      try { await sqlDb().get('SELECT 1 AS ok'); res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"ok":true}'); }
      catch { res.writeHead(503, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); return res.end('{"ok":false}'); }
    }
    if (pathname === '/robots.txt') {
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'public, max-age=86400' });
      return res.end(publicPages.renderRobots({ base: baseUrl(req) }));
    }
    if (!req.user && pathname === '/track' && /^\d+$/.test(searchParams.get('id') || '')) {
      res.writeHead(301, { Location: `/ruta/${searchParams.get('id')}` }); return res.end();
    }
    // What the public pages read without a session: web-visible routes (privacy zone applied), their photos,
    // the activity settings and images
    if (!req.user) {
      const anonTrack = pathname.match(/^\/api\/tracks\/(\d+)(\/photos)?$/);
      if (anonTrack) {
        const tid = parseInt(anonTrack[1]);
        const ok = await sqlDb().get(`SELECT 1 FROM tracks t JOIN users u ON u.id = t.owner_id WHERE t.id = ? AND ${publicPages.WEB_VISIBLE}`, [tid]);
        if (!ok) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
        if (!anonTrack[2]) return apiGetTrackById(res, tid, searchParams.get('full') === '1', ANON_VIEWER);
        const cover = (await sqlDb().get('SELECT cover_photo_id FROM tracks WHERE id = ?', [tid])).cover_photo_id;
        const rows = await sqlDb().all('SELECT id, caption, mime, position FROM track_photos WHERE track_id = ? ORDER BY position, id', [tid]);
        res.writeHead(200, { ...J, 'Cache-Control': 'public, max-age=300' });
        return res.end(JSON.stringify(rows.map(p => ({ id: p.id, caption: p.caption, mime: p.mime, position: p.position,
          url: `/api/photos/${p.id}`, thumb: `/api/photos/${p.id}?size=thumb`, is_cover: p.id === cover }))));
      }
      // Comentarios de una ruta pública (acceso anónimo)
      const anonComments = pathname.match(/^\/api\/tracks\/(\d+)\/comments$/);
      if (anonComments && method === 'GET') {
        const tid = parseInt(anonComments[1]);
        const ok = await sqlDb().get(`SELECT 1 FROM tracks t JOIN users u ON u.id = t.owner_id WHERE t.id = ? AND ${publicPages.WEB_VISIBLE}`, [tid]);
        if (!ok) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
        const rows = await sqlDb().all(
          `SELECT c.id, c.user_id, u.username, u.display_name, c.body, c.created_at
           FROM track_comments c JOIN users u ON u.id = c.user_id
           WHERE c.track_id = ? ORDER BY c.created_at`, [tid]);
        res.writeHead(200, { ...J, 'Cache-Control': 'public, max-age=60' });
        return res.end(JSON.stringify(rows));
      }
      if (pathname === '/api/config/activities') return apiConfigList(res, 'config_activities');
      const pubPhoto = pathname.match(/^\/api\/photos\/(\d+)$/);
      if (pubPhoto) {
        const p = await sqlDb().get(
          `SELECT tp.filename, tp.thumb_filename, tp.mime FROM track_photos tp JOIN tracks t ON t.id = tp.track_id
           JOIN users u ON u.id = t.owner_id WHERE tp.id = ? AND ${publicPages.WEB_VISIBLE}`, [parseInt(pubPhoto[1])]);
        if (!p) { res.writeHead(404); return res.end('Not found'); }
        const useThumb = searchParams.get('size') === 'thumb' && p.thumb_filename;
        const buf = await photoGet(useThumb ? p.thumb_filename : p.filename);
        if (!buf) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': useThumb ? 'image/jpeg' : (p.mime || 'image/jpeg'), 'Cache-Control': 'public, max-age=86400' });
        return res.end(buf);
      }
      const pubActImg = pathname.match(/^\/api\/(activity-images|activity-icons)\/([\w.-]+)$/);
      if (pubActImg) {
        const buf = await photoGet((pubActImg[1] === 'activity-images' ? 'activities/' : 'act-icons/') + pubActImg[2]);
        if (!buf) { res.writeHead(404); return res.end('Not found'); }
        res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
        return res.end(buf);
      }
    }
  }

  if (pathname === '/api/auth/login' && method === 'POST') {
    const body = await parseBody(req);
    const db = sqlDb();
    const login = String(body.username || '').trim().toLowerCase();
    // 5 failed attempts per account and IP, or 30 per IP, in 15 minutes → wait
    const ip = clientIp(req), kUser = `login:${ip}:${login}`, kIp = `login:${ip}`;
    const recent = k => (_attempts.get(k) || []).filter(t => Date.now() - t < 15 * 60e3).length;
    if (recent(kUser) >= 5 || recent(kIp) >= 30) {
      res.writeHead(429, J); return res.end(JSON.stringify({ error: 'Demasiados intentos. Espera 15 minutos y vuelve a probar.' }));
    }
    const user = await db.get('SELECT id, username, email, password_hash, role, active FROM users WHERE lower(username) = ? OR lower(email) = ?', [login, login]);
    if (!user || !user.active || !checkPassword(body.password || '', user.password_hash)) {
      tooMany(kUser, 5, 15 * 60e3); tooMany(kIp, 30, 15 * 60e3);
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'Usuario o contraseña incorrectos' }));
    }
    forgetAttempts(kUser);
    const token = createToken(user);
    setCookie(res, token);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: user.id, username: user.username, role: user.role }));
  }

  // Is self-service registration open? (login page shows the link; Admin → Usuarios switches it)
  if (pathname === '/api/auth/options' && method === 'GET') {
    res.writeHead(200, J);
    return res.end(JSON.stringify({ registration_open: await registrationOpen() }));
  }

  if (pathname === '/api/auth/register' && method === 'POST') {
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    if (!(await registrationOpen())) return fail(403, 'El registro está cerrado');
    if (tooMany(`register:${clientIp(req)}`, 5, 3600e3)) return fail(429, 'Demasiados registros desde esta conexión. Prueba más tarde.');
    const body = await parseBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const email    = String(body.email || '').trim().toLowerCase();
    const password = String(body.password || '');
    if (!/^[a-z0-9._-]{2,32}$/.test(username)) return fail(400, 'Usuario: 2–32 caracteres (letras, números, punto, guion)');
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) return fail(400, 'Email no válido');
    if (password.length < 8) return fail(400, 'La contraseña debe tener al menos 8 caracteres');
    if (body.accept !== true) return fail(400, 'Debes aceptar la política de privacidad');
    try {
      const user = await sqlDb().get(
        "INSERT INTO users (username, email, password_hash, role, display_name, terms_accepted_at) VALUES (?, ?, ?, 'user', ?, NOW()) RETURNING id, username, role",
        [username, email, hashPassword(password), String(body.display_name || '').trim().slice(0, 80) || null]);
      appendLog('info', 'users', `Registro: ${username}`, { ip: clientIp(req) });
      setCookie(res, createToken(user));
      res.writeHead(201, J); return res.end(JSON.stringify({ id: user.id, username: user.username, role: user.role }));
    } catch (e) {
      if (e.code === '23505') return fail(409, 'Ese usuario o email ya está registrado');
      throw e;
    }
  }

  // Asks for a reset link by email. Always answers the same, so it can't tell who has an account.
  if (pathname === '/api/auth/forgot' && method === 'POST') {
    const body = await parseBody(req);
    const email = String(body.email || '').trim().toLowerCase();
    const ok = () => { res.writeHead(200, J); res.end(JSON.stringify({ ok: true })); };
    if (!email || tooMany(`forgot:${clientIp(req)}`, 5, 3600e3) || tooMany(`forgot:${email}`, 3, 3600e3)) return ok();
    const user = await sqlDb().get('SELECT id, username, email, display_name, active FROM users WHERE lower(email) = ?', [email]);
    if (!user || !user.active) return ok();
    const token = crypto.randomBytes(32).toString('hex');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    await sqlDb().run("INSERT INTO password_resets (token_hash, user_id, expires_at) VALUES (?, ?, NOW() + INTERVAL '1 hour')", [hash, user.id]);
    const link = `${baseUrl(req)}/restablecer?token=${token}`;
    if (!smtpReady()) {
      appendLog('warn', 'auth', `SMTP sin configurar: enlace de restablecimiento para ${user.username}`, { link });
      return ok();
    }
    const name = user.display_name || user.username;
    sendMail(SMTP, {
      to: user.email,
      subject: 'GPX Library: restablecer tu contraseña',
      text: `Hola ${name}:\n\nPara elegir una contraseña nueva abre este enlace (caduca en 1 hora):\n\n${link}\n\nSi no lo has pedido tú, ignora este mensaje: tu contraseña no cambia.\n`,
    }).then(() => appendLog('info', 'auth', `Enlace de restablecimiento enviado a ${user.username}`))
      .catch(e => appendLog('error', 'auth', 'No se pudo enviar el email de restablecimiento', { user: user.username, error: e.message }));
    return ok();
  }

  // GET checks a reset link, POST sets the new password with it
  if (pathname === '/api/auth/reset' && (method === 'GET' || method === 'POST')) {
    const body = method === 'POST' ? await parseBody(req) : {};
    const token = String(body.token || searchParams.get('token') || '');
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    if (tooMany(`reset:${clientIp(req)}`, 20, 3600e3)) return fail(429, 'Demasiados intentos. Prueba más tarde.');
    const hash = crypto.createHash('sha256').update(token).digest('hex');
    const row = await sqlDb().get(
      `SELECT r.user_id, u.username FROM password_resets r JOIN users u ON u.id = r.user_id
       WHERE r.token_hash = ? AND r.used_at IS NULL AND r.expires_at > NOW() AND u.active`, [hash]);
    if (!row) return fail(400, 'El enlace no es válido o ha caducado. Pide uno nuevo.');
    if (method === 'GET') { res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, username: row.username })); }
    const password = String(body.password || '');
    if (password.length < 8) return fail(400, 'La contraseña debe tener al menos 8 caracteres');
    await sqlDb().tx(async t => {
      await t.run('UPDATE users SET password_hash = ?, updated_at = NOW() WHERE id = ?', [hashPassword(password), row.user_id]);
      await t.run('UPDATE password_resets SET used_at = NOW() WHERE user_id = ? AND used_at IS NULL', [row.user_id]);
    });
    appendLog('info', 'auth', `Contraseña restablecida: ${row.username}`, { ip: clientIp(req) });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/auth/logout' && method === 'POST') {
    clearCookie(res);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/auth/me' && method === 'GET') {
    if (!req.user) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'No autenticado' })); }
    const u = await sqlDb().get('SELECT display_name, avatar_key, prefs FROM users WHERE id = ?', [req.user.sub]).catch(() => null);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ id: req.user.sub, username: req.user.username, role: req.user.role,
      display_name: u?.display_name || null, prefs: u?.prefs || {},
      avatar_url: u?.avatar_key ? `/api/profile/avatar/${encodeURIComponent(u.avatar_key)}` : null }));
  }

  // ── Admin: registro abierto y correo ──────────────────────────────
  if (pathname === '/api/admin/auth-settings' && (method === 'GET' || method === 'PATCH')) {
    if (!requireAdmin(req, res)) return;
    if (method === 'PATCH') {
      const body = await parseBody(req);
      const cur = (await getSetting('auth')) || {};
      if (typeof body.registration_open === 'boolean') cur.registration_open = body.registration_open;
      await sqlDb().run(`INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('auth', ?, NOW(), ?)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW(), updated_by = EXCLUDED.updated_by`, [JSON.stringify(cur), req.user.username]);
      appendLog('info', 'users', `Registro ${cur.registration_open === false ? 'cerrado' : 'abierto'}`, { by: req.user.username });
    }
    res.writeHead(200, J);
    return res.end(JSON.stringify({ registration_open: await registrationOpen(), smtp: smtpReady() ? `${SMTP.host}:${SMTP.port}` : null,
      from: SMTP.from || null, public_url: PUBLIC_URL || null }));
  }
  if (pathname === '/api/admin/smtp-test' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    if (!smtpReady()) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'SMTP sin configurar (SMTP_HOST y SMTP_FROM en .env)' })); }
    const me = await sqlDb().get('SELECT email FROM users WHERE id = ?', [req.user.sub]);
    try {
      await sendMail(SMTP, { to: me.email, subject: 'GPX Library: prueba de correo', text: 'El correo de GPX Library funciona.\n' });
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, to: me.email }));
    } catch (e) {
      appendLog('error', 'auth', 'Prueba de SMTP fallida', { error: e.message });
      res.writeHead(502, J); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // ── Admin: gestión de usuarios ────────────────────────────────────
  if (pathname === '/api/admin/users' && method === 'GET') {
    if (!requireAdmin(req, res)) return;
    const db = sqlDb();
    const users = await db.all(`
      SELECT u.id, u.username, u.email, u.display_name, u.avatar_key, u.role, u.active,
             to_char(u.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
             CAST(COUNT(t.id) AS INTEGER) AS track_count,
             CAST(COUNT(t.id) FILTER (WHERE t.visibility = 'private') AS INTEGER) AS private_count,
             ROUND(CAST(COALESCE(SUM(t.distance), 0) AS NUMERIC), 1) AS total_km,
             CAST((SELECT COUNT(*) FROM user_lists l WHERE l.owner_id = u.id) AS INTEGER) AS list_count
      FROM users u LEFT JOIN tracks t ON t.owner_id = u.id
      GROUP BY u.id ORDER BY u.id`);
    const orphan = await db.get('SELECT CAST(COUNT(*) AS INTEGER) AS n FROM tracks WHERE owner_id IS NULL');
    for (const u of users) {
      u.avatar_url = u.avatar_key ? `/api/profile/avatar/${encodeURIComponent(u.avatar_key)}` : null;
      delete u.avatar_key;
    }
    res.writeHead(200, J);
    return res.end(JSON.stringify({ users, orphanTracks: orphan.n, me: req.user.sub }));
  }

  // Change the owner (and optionally the visibility) of several tracks at once
  if (pathname === '/api/admin/tracks/owner' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    const body = await parseBody(req);
    const ids = Array.isArray(body.ids) ? body.ids.map(Number).filter(Boolean) : [];
    const orphans = body.orphans === true;   // every track without owner
    if (!ids.length && !orphans) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Sin rutas' })); }
    const owner = body.owner_id == null || body.owner_id === '' ? null : parseInt(body.owner_id);
    const db = sqlDb();
    if (owner != null && !(await db.get('SELECT 1 FROM users WHERE id = ?', [owner]))) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Usuario no encontrado' })); }
    const sets = ['owner_id = ?']; const vals = [owner];
    if (body.visibility === 'public' || body.visibility === 'private') { sets.push('visibility = ?'); vals.push(body.visibility); }
    const where = orphans ? 'owner_id IS NULL' : `id IN (${ids.map(() => '?').join(',')})`;
    if (!orphans) vals.push(...ids);
    const r = await db.get(`WITH up AS (UPDATE tracks SET ${sets.join(', ')} WHERE ${where} RETURNING 1) SELECT CAST(COUNT(*) AS INTEGER) AS n FROM up`, vals);
    dataChanged();
    appendLog('info', 'users', `Dueño cambiado en ${r.n} ruta(s)`, { owner, by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, updated: r.n }));
  }

  if (pathname === '/api/admin/users' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    const body = await parseBody(req);
    const username = String(body.username || '').trim().toLowerCase();
    const email    = String(body.email || '').trim().toLowerCase();
    const { password, display_name } = body;
    const role = body.role === 'admin' ? 'admin' : 'user';
    if (!username || !email || !password) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Faltan campos obligatorios' })); }
    if (!/^[a-z0-9._-]{2,32}$/.test(username)) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Usuario: 2–32 caracteres (letras, números, punto, guion)' })); }
    if (password.length < 6) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La contraseña debe tener al menos 6 caracteres' })); }
    const db = sqlDb();
    try {
      const hash = hashPassword(password);
      const row = await db.get('INSERT INTO users (username, email, password_hash, role, display_name) VALUES (?, ?, ?, ?, ?) RETURNING id, username, email, role', [username, email, hash, role, (display_name || '').trim() || null]);
      appendLog('info', 'users', `Usuario creado: ${username}`, { role, by: req.user.username });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(row));
    } catch (e) {
      const dup = e.message.includes('unique') || e.message.includes('duplicate');
      res.writeHead(dup ? 409 : 500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: dup ? 'Nombre de usuario o email ya existe' : e.message }));
    }
  }

  const userMatch = pathname.match(/^\/api\/admin\/users\/(\d+)$/);
  if (userMatch && method === 'PATCH') {
    if (!requireAdmin(req, res)) return;
    const uid = parseInt(userMatch[1]);
    const body = await parseBody(req);
    const db = sqlDb();
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    const target = await db.get('SELECT id, role, active FROM users WHERE id = ?', [uid]);
    if (!target) return fail(404, 'Usuario no encontrado');
    const self = uid === req.user.sub;
    if (self && body.active === false) return fail(400, 'No puedes desactivar tu propia cuenta');
    if (self && body.role && body.role !== 'admin') return fail(400, 'No puedes quitarte el rol de administrador');
    if (target.role === 'admin' && ((body.role && body.role !== 'admin') || body.active === false)) {
      const { n } = await db.get("SELECT CAST(COUNT(*) AS INTEGER) AS n FROM users WHERE role = 'admin' AND active AND id <> ?", [uid]);
      if (!n) return fail(400, 'Debe quedar al menos un administrador activo');
    }
    const updates = [];
    const vals = [];
    if (body.active !== undefined) { updates.push('active = ?'); vals.push(body.active ? 1 : 0); }
    if (body.role) { updates.push('role = ?'); vals.push(body.role === 'admin' ? 'admin' : 'user'); }
    if (body.password) {
      if (String(body.password).length < 6) return fail(400, 'La contraseña debe tener al menos 6 caracteres');
      updates.push('password_hash = ?'); vals.push(hashPassword(body.password));
    }
    if (body.email !== undefined) {
      const email = String(body.email).trim().toLowerCase();
      if (!email) return fail(400, 'El email es obligatorio');
      updates.push('email = ?'); vals.push(email);
    }
    if (body.display_name !== undefined) { updates.push('display_name = ?'); vals.push(String(body.display_name).trim() || null); }
    if (!updates.length) return fail(400, 'Nada que actualizar');
    updates.push('updated_at = NOW()');
    vals.push(uid);
    try {
      await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, vals);
    } catch (e) {
      if (e.code === '23505') return fail(409, 'Ese email ya lo usa otro usuario');
      throw e;
    }
    _liveUsers.delete(uid);
    dataChanged();
    appendLog('info', 'users', `Usuario modificado: id=${uid}`, { fields: Object.keys(body).filter(k => k !== 'password').concat(body.password ? ['password'] : []), by: req.user.username });
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  // Delete a user: their tracks go to another user (reassign_to) or are left without owner
  if (userMatch && method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    const uid = parseInt(userMatch[1]);
    const db = sqlDb();
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    if (uid === req.user.sub) return fail(400, 'No puedes borrar tu propia cuenta');
    const target = await db.get('SELECT id, username, role, avatar_key FROM users WHERE id = ?', [uid]);
    if (!target) return fail(404, 'Usuario no encontrado');
    if (target.role === 'admin') {
      const { n } = await db.get("SELECT CAST(COUNT(*) AS INTEGER) AS n FROM users WHERE role = 'admin' AND active AND id <> ?", [uid]);
      if (!n) return fail(400, 'Debe quedar al menos un administrador activo');
    }
    const to = searchParams.get('reassign_to') ? parseInt(searchParams.get('reassign_to')) : null;
    if (to === uid) return fail(400, 'No puedes reasignar las rutas al mismo usuario');
    if (to != null && !(await db.get('SELECT 1 FROM users WHERE id = ?', [to]))) return fail(404, 'Usuario destino no encontrado');
    let moved = 0;
    await db.tx(async t => {
      moved = (await t.get('WITH up AS (UPDATE tracks SET owner_id = ? WHERE owner_id = ? RETURNING 1) SELECT CAST(COUNT(*) AS INTEGER) AS n FROM up', [to, uid])).n;
      await t.run('DELETE FROM users WHERE id = ?', [uid]);   // user_lists cascade
    });
    if (target.avatar_key) blob.del(target.avatar_key).catch(() => {});
    _liveUsers.delete(uid);
    dataChanged();
    appendLog('info', 'users', `Usuario borrado: ${target.username}`, { tracks: moved, reassign_to: to, by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, tracks: moved }));
  }

  // ── Perfil del usuario autenticado ───────────────────────────────
  if (pathname === '/perfil') return serveStatic(res, path.join(ROOT, 'perfil.html'), req);
  if (pathname === '/actividad') return serveStatic(res, path.join(ROOT, 'actividad.html'), req);
  if (pathname === '/lista') {
    if (!req.user) { res.writeHead(302, { Location: `/login?next=${encodeURIComponent('/lista' + (searchParams.toString() ? '?' + searchParams : ''))}` }); return res.end(); }
    return serveStatic(res, path.join(ROOT, 'lista.html'), req);
  }

  if (pathname === '/api/profile/me' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    const u = await db.get(
      'SELECT id, username, email, display_name, bio, avatar_key, role, privacy_radius, prefs, web_visible, profile_public, to_char(created_at AT TIME ZONE \'UTC\', \'YYYY-MM-DD\') AS created_at FROM users WHERE id = ?',
      [req.user.sub]);
    if (!u) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Usuario no encontrado' })); }
    const avatarUrl = u.avatar_key ? `/api/profile/avatar/${encodeURIComponent(u.avatar_key)}` : null;
    res.writeHead(200, J);
    return res.end(JSON.stringify({ ...u, avatar_url: avatarUrl }));
  }

  if (pathname === '/api/profile/me' && method === 'PATCH') {
    if (!requireAuth(req, res)) return;
    const body = await parseBody(req);
    const db = sqlDb();
    const updates = []; const vals = [];
    if (body.display_name !== undefined) { updates.push('display_name = ?'); vals.push(body.display_name || null); }
    if (body.bio !== undefined)          { updates.push('bio = ?');          vals.push(body.bio || null); }
    for (const k of ['web_visible', 'profile_public']) if (body[k] !== undefined) { updates.push(`${k} = ?`); vals.push(!!body[k]); }
    if (body.web_notice_seen === true) updates.push("prefs = prefs || '{\"web_notice_seen\": true}'::jsonb");
    if (body.map_mode !== undefined) {
      if (!MAP_MODES.includes(body.map_mode)) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Modo de mapa no válido' })); }
      updates.push("prefs = prefs || jsonb_build_object('map_mode', ?::text)"); vals.push(body.map_mode);
    }
    if (body.privacy_radius !== undefined) {
      const r = Number(body.privacy_radius);
      if (!Number.isInteger(r) || r < 0 || r > 5000) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Zona de privacidad no válida (0–5000 m)' })); }
      updates.push('privacy_radius = ?'); vals.push(r);
    }
    if (!updates.length) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Nada que actualizar' })); }
    // Before/after of the personal data for Admin → Logs (passwords are never logged; the bio only as «cambiada»)
    const before = await db.get('SELECT display_name, bio, web_visible, profile_public, privacy_radius, prefs FROM users WHERE id = ?', [req.user.sub]);
    updates.push('updated_at = NOW()'); vals.push(req.user.sub);
    await db.run(`UPDATE users SET ${updates.join(', ')} WHERE id = ?`, vals);
    const after = await db.get('SELECT display_name, bio, web_visible, profile_public, privacy_radius, prefs FROM users WHERE id = ?', [req.user.sub]);
    const changes = {};
    for (const k of ['display_name', 'web_visible', 'profile_public', 'privacy_radius']) {
      if (String(before[k]) !== String(after[k])) changes[k] = `${before[k] ?? '—'} → ${after[k] ?? '—'}`;
    }
    if (before.bio !== after.bio) changes.bio = 'cambiada';
    if ((before.prefs?.map_mode) !== (after.prefs?.map_mode)) changes.map_mode = `${before.prefs?.map_mode ?? '—'} → ${after.prefs?.map_mode ?? '—'}`;
    if (Object.keys(changes).length) appendLog('info', 'perfil', `Datos personales cambiados por ${req.user.username}`, { user: req.user.username, changes });
    if (body.web_visible !== undefined || body.profile_public !== undefined) dataChanged();
    if (body.privacy_radius !== undefined) {
      dataChanged();
      jobQueue().enqueue('track-derive', { args: ['--owner', String(req.user.sub)] }).catch(() => {});
    }
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/profile/password' && method === 'POST') {
    if (!requireAuth(req, res)) return;
    const body = await parseBody(req);
    const { current, next } = body;
    if (!current || !next || next.length < 6) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Contraseña inválida (mínimo 6 caracteres)' })); }
    const db = sqlDb();
    const u = await db.get('SELECT password_hash FROM users WHERE id = ?', [req.user.sub]);
    if (!u || !checkPassword(current, u.password_hash)) {
      appendLog('warn', 'perfil', `Cambio de contraseña rechazado (contraseña actual incorrecta): ${req.user.username}`, { user: req.user.username });
      res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Contraseña actual incorrecta' }));
    }
    await db.run('UPDATE users SET password_hash = ?, updated_at = NOW() WHERE id = ?', [hashPassword(next), req.user.sub]);
    appendLog('info', 'perfil', `Contraseña cambiada por ${req.user.username}`, { user: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // Everything the user has in the app, as a ZIP: account, routes (metadata + original GPX), lists, photos
  if (pathname === '/api/profile/export' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb(), uid = req.user.sub;
    const user = await db.get(`SELECT id, username, email, display_name, bio, role, privacy_radius, avatar_key,
      to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS created_at FROM users WHERE id = ?`, [uid]);
    const tracks = await db.all(`SELECT id, name, activity, sierra, province, ccaa, date, distance, elevation_gain, elevation_loss,
      notes, url, tags, visibility, planned, difficulty, days_declared, file,
      to_char(imported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS imported_at FROM tracks WHERE owner_id = ? ORDER BY id`, [uid]);
    const lists = await db.all('SELECT id, name, description, visibility FROM user_lists WHERE owner_id = ? ORDER BY id', [uid]);
    for (const l of lists) l.track_ids = (await db.all('SELECT track_id FROM user_list_tracks WHERE list_id = ? ORDER BY position, track_id', [l.id])).map(r => r.track_id);
    const photos = await db.all('SELECT id, track_id, filename, caption FROM track_photos WHERE owner_id = ? ORDER BY id', [uid]);
    const entries = [];
    const safe = s => String(s || 'ruta').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').trim().slice(0, 80) || 'ruta';
    for (const t of tracks) {
      const gpx = await originalGpxWithMeta(t).catch(() => null);
      if (gpx) entries.push({ name: `rutas/${t.id} - ${safe(t.name)}.gpx`, data: Buffer.from(gpx, 'utf8') });
      try { t.tags = JSON.parse(t.tags || '[]'); } catch { t.tags = []; }
      delete t.file;
    }
    for (const ph of photos) {
      const buf = await photoGet(ph.filename);
      if (buf) entries.push({ name: `fotos/${ph.track_id}/${ph.filename}`, data: buf });
      delete ph.filename;
    }
    if (user.avatar_key) { const a = await blob.get(user.avatar_key).catch(() => null); if (a) entries.push({ name: 'avatar' + path.extname(user.avatar_key), data: a }); }
    delete user.avatar_key;
    const json = (n, o) => entries.unshift({ name: n, data: Buffer.from(JSON.stringify(o, null, 2), 'utf8') });
    json('fotos.json', photos); json('listas.json', lists); json('rutas.json', tracks); json('cuenta.json', user);
    const zip = buildZip(entries);
    appendLog('info', 'users', `Exportación de datos: ${req.user.username}`, { tracks: tracks.length, photos: photos.length });
    res.writeHead(200, { 'Content-Type': 'application/zip', 'Content-Length': zip.length,
      'Content-Disposition': `attachment; filename="gpxlibrary-${user.username}-${new Date().toISOString().slice(0, 10)}.zip"` });
    return res.end(zip);
  }

  // Delete my own account: my routes (with their GPX and photos), lists and avatar go too
  if (pathname === '/api/profile' && method === 'DELETE') {
    if (!requireAuth(req, res)) return;
    const body = await parseBody(req);
    const db = sqlDb(), uid = req.user.sub;
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    const u = await db.get('SELECT username, role, password_hash, avatar_key FROM users WHERE id = ?', [uid]);
    if (!u) return fail(404, 'Usuario no encontrado');
    if (!checkPassword(String(body.password || ''), u.password_hash)) return fail(403, 'Contraseña incorrecta');
    if (u.role === 'admin') {
      const { n } = await db.get("SELECT CAST(COUNT(*) AS INTEGER) AS n FROM users WHERE role = 'admin' AND active AND id <> ?", [uid]);
      if (!n) return fail(400, 'Eres el único administrador: nombra otro antes de borrar tu cuenta');
    }
    const ids = (await db.all('SELECT id FROM tracks WHERE owner_id = ?', [uid])).map(r => r.id);
    for (const id of ids) await deleteTrackById(id);
    // Photos this user added to routes of other people
    for (const ph of await db.all('SELECT filename, thumb_filename FROM track_photos WHERE owner_id = ?', [uid]))
      for (const f of [ph.filename, ph.thumb_filename]) if (f) await photoDel(f);
    await db.run('DELETE FROM track_photos WHERE owner_id = ?', [uid]);
    await db.run('DELETE FROM users WHERE id = ?', [uid]);   // lists, shares and reset links cascade
    if (u.avatar_key) blob.del(u.avatar_key).catch(() => {});
    _liveUsers.delete(uid);
    dataChanged();
    appendLog('info', 'users', `Cuenta borrada por su usuario: ${u.username}`, { tracks: ids.length });
    clearCookie(res);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, tracks: ids.length }));
  }

  if (pathname === '/api/profile/avatar' && method === 'POST') {
    if (!requireAuth(req, res)) return;
    const body = await parseBody(req);
    const { data: b64, mime: mimeType } = body;
    if (!b64 || !mimeType) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Faltan datos de imagen' })); }
    const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 2 * 1024 * 1024) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La imagen no puede superar 2 MB' })); }
    const db = sqlDb();
    const u = await db.get('SELECT avatar_key FROM users WHERE id = ?', [req.user.sub]);
    if (u && u.avatar_key) { try { await blob.del(u.avatar_key); } catch {} }
    const newKey = `avatars/${req.user.sub}-${Date.now()}${ext}`;
    await blob.put(newKey, buf);
    await db.run('UPDATE users SET avatar_key = ?, updated_at = NOW() WHERE id = ?', [newKey, req.user.sub]);
    appendLog('info', 'perfil', `Foto de perfil cambiada por ${req.user.username}`, { user: req.user.username, size: buf.length });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, avatar_url: `/api/profile/avatar/${encodeURIComponent(newKey)}` }));
  }

  const avatarMatch = pathname.match(/^\/api\/profile\/avatar\/(.+)$/);
  if (avatarMatch && method === 'GET') {
    const key = decodeURIComponent(avatarMatch[1]);
    // Without a session only the avatars of public profiles (they appear on the public pages)
    if (!req.user && !(await sqlDb().get('SELECT 1 FROM users WHERE avatar_key = ? AND profile_public AND active', [key]))) {
      res.writeHead(401, J); return res.end(JSON.stringify({ error: 'No autenticado' }));
    }
    const buf = await blob.get(key).catch(() => null);
    if (!buf) { res.writeHead(404); return res.end('Not found'); }
    const ext = path.extname(key).toLowerCase();
    const ct = MIME[ext] || 'image/jpeg';
    res.writeHead(200, { 'Content-Type': ct, 'Cache-Control': 'max-age=86400' });
    return res.end(buf);
  }

  if (pathname === '/api/profile/tracks' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    const tracks = await db.all(
      `SELECT id, name, activity, sierra, date, distance, elevation_gain, tags, visibility, planned,
              to_char(imported_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS imported_at
       FROM tracks WHERE owner_id = ? ORDER BY date DESC NULLS LAST, name COLLATE "C" ASC, id`,
      [req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify(tracks));
  }

  const profileTrackMatch = pathname.match(/^\/api\/profile\/tracks\/(\d+)\/visibility$/);
  if (profileTrackMatch && method === 'PATCH') {
    if (!requireAuth(req, res)) return;
    const tid = parseInt(profileTrackMatch[1]);
    const body = await parseBody(req);
    const vis = body.visibility === 'private' ? 'private' : 'public';
    const db = sqlDb();
    const t = await db.get('SELECT owner_id FROM tracks WHERE id = ?', [tid]);
    if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (t.owner_id !== req.user.sub && req.user.role !== 'admin') { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    await db.run('UPDATE tracks SET visibility = ? WHERE id = ?', [vis, tid]);
    dataChanged();
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  const profileTrackPlanMatch = pathname.match(/^\/api\/profile\/tracks\/(\d+)\/planned$/);
  if (profileTrackPlanMatch && method === 'PATCH') {
    if (!requireAuth(req, res)) return;
    const tid = parseInt(profileTrackPlanMatch[1]);
    const body = await parseBody(req);
    const db = sqlDb();
    const t = await db.get('SELECT owner_id FROM tracks WHERE id = ?', [tid]);
    if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (t.owner_id !== req.user.sub && req.user.role !== 'admin') { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    await db.run('UPDATE tracks SET planned = ? WHERE id = ?', [body.planned ? 1 : 0, tid]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // Logros (gamificación): se calculan al vuelo a partir de las rutas hechas (no planeadas)
  if (pathname === '/api/profile/achievements' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    res.writeHead(200, J);
    return res.end(JSON.stringify(await userAchievements(req.user.sub, await gamificationConfig())));
  }
  // Puntos de autor con su desglose (el perfil público solo enseña el total)
  if (pathname === '/api/profile/points' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const cfg = await gamificationConfig();
    res.writeHead(200, J);
    return res.end(JSON.stringify({ ...await authorPoints(sqlDb(), req.user.sub, cfg), rules: cfg.points }));
  }

  // The tags this user has used most on their own routes (for the quick picks of the edit form)
  if (pathname === '/api/profile/top-tags' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const limit = Math.min(20, Math.max(1, parseInt(searchParams.get('limit')) || 5));
    const rows = await sqlDb().all("SELECT tags FROM tracks WHERE owner_id = ? AND tags IS NOT NULL AND tags != '[]'", [req.user.sub]);
    const count = new Map();
    for (const r of rows) {
      let list = []; try { list = JSON.parse(r.tags); } catch {}
      for (const t of new Set(Array.isArray(list) ? list : [])) if (t && t !== 'revisar') count.set(t, (count.get(t) || 0) + 1);   // «revisar» is the import's own flag
    }
    const top = [...count].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, limit).map(([tag, n]) => ({ tag, n }));
    res.writeHead(200, J); return res.end(JSON.stringify({ tags: top }));
  }

  if (pathname === '/api/profile/stats' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    // ?year=YYYY limits totals and the activity breakdown to that year; byYear always lists every year
    const year = /^\d{4}$/.test(searchParams.get('year') || '') ? searchParams.get('year') : null;
    const yearCond = year ? ' AND left(date, 4) = ?' : '';
    const args = year ? [req.user.sub, year] : [req.user.sub];
    const totals = await db.get(
      `SELECT CAST(COUNT(*) AS INTEGER) AS total_tracks,
              ROUND(CAST(SUM(distance) AS NUMERIC), 1) AS total_km,
              CAST(SUM(elevation_gain) AS INTEGER) AS total_gain,
              CAST(SUM(CASE WHEN circular=1 THEN 1 ELSE 0 END) AS INTEGER) AS circular,
              CAST(SUM(moving_time) AS BIGINT) AS total_moving,
              CAST(COUNT(DISTINCT activity) AS INTEGER) AS activities
       FROM tracks WHERE owner_id = ?${yearCond}`, args);
    const byActivity = await db.all(
      `SELECT activity, CAST(COUNT(*) AS INTEGER) AS count,
              ROUND(CAST(SUM(distance) AS NUMERIC), 1) AS km,
              CAST(SUM(elevation_gain) AS INTEGER) AS gain,
              CAST(SUM(moving_time) AS BIGINT) AS moving
       FROM tracks WHERE owner_id = ? AND activity IS NOT NULL${yearCond}
       GROUP BY activity ORDER BY count DESC`, args);
    const byYear = await db.all(
      `SELECT CAST(left(date, 4) AS INTEGER) AS year,
              CAST(COUNT(*) AS INTEGER) AS count,
              ROUND(CAST(SUM(distance) AS NUMERIC), 1) AS km
       FROM tracks WHERE owner_id = ? AND date IS NOT NULL AND length(date) >= 4
       GROUP BY year ORDER BY year DESC`, [req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify({ year, totals, byActivity, byYear }));
  }

  // ── Follows ──────────────────────────────────────────────────────
  // GET /api/profile/follows  → { following: [...], followers: [...] }
  if (pathname === '/api/profile/follows' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    const [following, followers] = await Promise.all([
      db.all(`SELECT u.id, u.username, u.display_name, u.avatar_key, u.profile_public
              FROM follows f JOIN users u ON u.id = f.followee_id
              WHERE f.follower_id = ? AND u.active ORDER BY f.created_at DESC`, [req.user.sub]),
      db.all(`SELECT u.id, u.username, u.display_name, u.avatar_key, u.profile_public
              FROM follows f JOIN users u ON u.id = f.follower_id
              WHERE f.followee_id = ? AND u.active ORDER BY f.created_at DESC`, [req.user.sub]),
    ]);
    const avatarUrl = key => key ? `/api/profile/avatar/${encodeURIComponent(key)}` : null;
    following.forEach(u => { u.avatar_url = avatarUrl(u.avatar_key); delete u.avatar_key; });
    followers.forEach(u => { u.avatar_url = avatarUrl(u.avatar_key); delete u.avatar_key; });
    res.writeHead(200, J); return res.end(JSON.stringify({ following, followers }));
  }

  // POST /api/users/:id/follow  DELETE /api/users/:id/follow
  const followMatch = pathname.match(/^\/api\/users\/(\d+)\/follow$/);
  if (followMatch) {
    if (!requireAuth(req, res)) return;
    const targetId = parseInt(followMatch[1]);
    if (targetId === req.user.sub) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'No puedes seguirte a ti mismo' })); }
    const db = sqlDb();
    const target = await db.get('SELECT id FROM users WHERE id = ? AND active', [targetId]);
    if (!target) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Usuario no encontrado' })); }
    if (method === 'POST') {
      const followInsert = await db.run('INSERT INTO follows (follower_id, followee_id) VALUES (?, ?) ON CONFLICT DO NOTHING', [req.user.sub, targetId]);
      if (followInsert.changes) db.run('INSERT INTO notifications(user_id,type,actor_id) VALUES(?,?,?)', [targetId, 'follow', req.user.sub]).catch(() => {});
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, following: true }));
    }
    if (method === 'DELETE') {
      await db.run('DELETE FROM follows WHERE follower_id = ? AND followee_id = ?', [req.user.sub, targetId]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, following: false }));
    }
  }

  // GET /api/users/:id/follow  → { following: bool }
  const followCheckMatch = pathname.match(/^\/api\/users\/(\d+)\/follow-status$/);
  if (followCheckMatch && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const targetId = parseInt(followCheckMatch[1]);
    const row = await sqlDb().get('SELECT 1 FROM follows WHERE follower_id = ? AND followee_id = ?', [req.user.sub, targetId]);
    res.writeHead(200, J); return res.end(JSON.stringify({ following: !!row }));
  }

  // ── Bloqueos ──────────────────────────────────────────────────────
  const blockMatch = pathname.match(/^\/api\/users\/(\d+)\/block$/);
  if (blockMatch) {
    if (!requireAuth(req, res)) return;
    const targetId = parseInt(blockMatch[1]);
    if (targetId === req.user.sub) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'No puedes bloquearte a ti mismo' })); }
    if (method === 'POST') {
      await sqlDb().run('INSERT INTO blocks(blocker_id, blocked_id) VALUES(?,?) ON CONFLICT DO NOTHING', [req.user.sub, targetId]);
      await sqlDb().run('DELETE FROM follows WHERE (follower_id=? AND followee_id=?) OR (follower_id=? AND followee_id=?)', [req.user.sub, targetId, targetId, req.user.sub]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, blocked: true }));
    }
    if (method === 'DELETE') {
      await sqlDb().run('DELETE FROM blocks WHERE blocker_id=? AND blocked_id=?', [req.user.sub, targetId]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, blocked: false }));
    }
  }

  // GET /api/profile/blocks → lista de usuarios bloqueados por mí
  if (pathname === '/api/profile/blocks' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const rows = await sqlDb().all(
      `SELECT u.id, u.username, u.display_name, u.avatar_key, b.created_at
       FROM blocks b JOIN users u ON u.id = b.blocked_id
       WHERE b.blocker_id = ? ORDER BY b.created_at DESC`, [req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify(rows));
  }

  // ── Denuncias ─────────────────────────────────────────────────────
  // POST /api/reports  { kind, target_id, reason }
  if (pathname === '/api/reports' && method === 'POST') {
    if (!requireAuth(req, res)) return;
    const { kind, target_id, reason } = await parseBody(req);
    const validKinds = ['track', 'photo', 'user', 'comment'];
    if (!validKinds.includes(kind) || !target_id || !reason?.trim()) {
      res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Datos incompletos' }));
    }
    await sqlDb().run(
      'INSERT INTO reports(reporter_id, kind, target_id, reason) VALUES(?,?,?,?)',
      [req.user.sub, kind, parseInt(target_id), reason.trim().slice(0, 500)]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // ── Listas de rutas del usuario ───────────────────────────────────
  // Mis listas (propias)
  if (pathname === '/api/lists' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    // ?track=N also says which lists already contain that route (the «Guardar en lista» modal)
    const trackId = parseInt(searchParams.get('track')) || 0;
    const lists = await db.all(
      `SELECT l.id, l.name, l.description, l.visibility, l.icon,
              to_char(l.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS created_at,
              CAST((SELECT COUNT(*) FROM user_list_tracks lt WHERE lt.list_id = l.id) AS INTEGER) AS track_count,
              CAST((SELECT COUNT(*) FROM user_list_shares s WHERE s.list_id = l.id) AS INTEGER) AS share_count,
              EXISTS (SELECT 1 FROM user_list_tracks lt WHERE lt.list_id = l.id AND lt.track_id = ?) AS has
       FROM user_lists l WHERE l.owner_id = ? ORDER BY l.created_at DESC`, [trackId, req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify(lists));
  }

  // Listas compartidas conmigo (o públicas de otros)
  if (pathname === '/api/lists/shared' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const db = sqlDb();
    const lists = await db.all(
      `SELECT l.id, l.name, l.description, l.visibility, l.icon,
              u.username AS owner_username,
              COALESCE(s.can_edit, false) AS can_edit,
              (s.user_id IS NOT NULL) AS shared_with_me,
              CAST((SELECT COUNT(*) FROM user_list_tracks lt WHERE lt.list_id = l.id) AS INTEGER) AS track_count
       FROM user_lists l
       JOIN users u ON u.id = l.owner_id
       LEFT JOIN user_list_shares s ON s.list_id = l.id AND s.user_id = ?
       WHERE l.owner_id <> ? AND (s.user_id IS NOT NULL OR l.visibility = 'public')
       ORDER BY l.created_at DESC`, [req.user.sub, req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify(lists));
  }

  if (pathname === '/api/lists' && method === 'POST') {
    if (!requireAuth(req, res)) return;
    const body = await parseBody(req);
    if (!body.name) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'El nombre es obligatorio' })); }
    const db = sqlDb();
    const row = await db.get(
      'INSERT INTO user_lists (owner_id, name, description, icon) VALUES (?, ?, ?, ?) RETURNING id, name, description, visibility, icon',
      [req.user.sub, body.name, body.description || null, listIcon(body.icon)]);
    res.writeHead(201, J); return res.end(JSON.stringify({ ...row, track_count: 0, share_count: 0 }));
  }

  const listMatch = pathname.match(/^\/api\/lists\/(\d+)$/);
  if (listMatch && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listMatch[1]);
    const acc = await listAccess(lid, req.user.sub, req.user.role === 'admin');
    if (!acc.role) { res.writeHead(acc.exists ? 403 : 404, J); return res.end(JSON.stringify({ error: acc.exists ? 'Esta lista es privada' : 'Lista no encontrada' })); }
    const l = await sqlDb().get(
      `SELECT l.id, l.name, l.description, l.visibility, l.icon, l.owner_id, u.username AS owner_username, u.display_name AS owner_name
       FROM user_lists l JOIN users u ON u.id = l.owner_id WHERE l.id = ?`, [lid]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ...l, role: acc.role }));
  }
  if (listMatch && (method === 'PATCH' || method === 'DELETE')) {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listMatch[1]);
    const db = sqlDb();
    const l = await db.get('SELECT owner_id FROM user_lists WHERE id = ?', [lid]);
    if (!l) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Lista no encontrada' })); }
    if (l.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    if (method === 'DELETE') { await db.run('DELETE FROM user_lists WHERE id = ?', [lid]); res.writeHead(200, J); return res.end(JSON.stringify({ ok: true })); }
    const body = await parseBody(req);
    const updates = []; const vals = [];
    if (body.name !== undefined)        { updates.push('name = ?');        vals.push(body.name); }
    if (body.description !== undefined) { updates.push('description = ?'); vals.push(body.description || null); }
    if (body.visibility === 'public' || body.visibility === 'private') { updates.push('visibility = ?'); vals.push(body.visibility); }
    if (body.icon !== undefined) { updates.push('icon = ?'); vals.push(listIcon(body.icon)); }
    if (!updates.length) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Nada que actualizar' })); }
    vals.push(lid);
    await db.run(`UPDATE user_lists SET ${updates.join(', ')} WHERE id = ?`, vals);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // Gestión de comparticiones (solo el dueño)
  const listSharesMatch = pathname.match(/^\/api\/lists\/(\d+)\/shares$/);
  if (listSharesMatch && (method === 'GET' || method === 'POST')) {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listSharesMatch[1]);
    const db = sqlDb();
    const l = await db.get('SELECT owner_id FROM user_lists WHERE id = ?', [lid]);
    if (!l) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Lista no encontrada' })); }
    if (l.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    if (method === 'GET') {
      const shares = await db.all(
        `SELECT s.user_id, u.username, u.display_name, s.can_edit
         FROM user_list_shares s JOIN users u ON u.id = s.user_id
         WHERE s.list_id = ? ORDER BY u.username`, [lid]);
      res.writeHead(200, J); return res.end(JSON.stringify(shares));
    }
    const body = await parseBody(req);
    const uname = String(body.username || '').trim().toLowerCase();
    const target = body.user_id ? await db.get('SELECT id FROM users WHERE id = ?', [parseInt(body.user_id)])
                                : await db.get('SELECT id FROM users WHERE lower(username) = ?', [uname]);
    if (!target) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Usuario no encontrado' })); }
    if (target.id === req.user.sub) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La lista ya es tuya' })); }
    const canEdit = body.can_edit === true;
    await db.run(
      `INSERT INTO user_list_shares (list_id, user_id, can_edit) VALUES (?, ?, ?)
       ON CONFLICT (list_id, user_id) DO UPDATE SET can_edit = excluded.can_edit`, [lid, target.id, canEdit ? 1 : 0]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  const listShareUserMatch = pathname.match(/^\/api\/lists\/(\d+)\/shares\/(\d+)$/);
  if (listShareUserMatch && method === 'DELETE') {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listShareUserMatch[1]);
    const db = sqlDb();
    const l = await db.get('SELECT owner_id FROM user_lists WHERE id = ?', [lid]);
    if (!l) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Lista no encontrada' })); }
    if (l.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    await db.run('DELETE FROM user_list_shares WHERE list_id = ? AND user_id = ?', [lid, parseInt(listShareUserMatch[2])]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  const listTracksMatch = pathname.match(/^\/api\/lists\/(\d+)\/tracks$/);
  if (listTracksMatch && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listTracksMatch[1]);
    const acc = await listAccess(lid, req.user.sub, req.user.role === "admin");
    if (!acc.role) { res.writeHead(acc.exists ? 403 : 404, J); return res.end(JSON.stringify({ error: acc.exists ? 'Sin permiso' : 'Lista no encontrada' })); }
    // Someone else's private routes in a shared list stay hidden
    const admin = req.user.role === 'admin';
    const tracks = await sqlDb().all(
      `SELECT t.id, t.name, t.activity, t.sierra, t.date, t.distance, t.elevation_gain, t.owner_id, t.visibility, lt.position
       FROM user_list_tracks lt JOIN tracks t ON t.id = lt.track_id
       WHERE lt.list_id = ? AND (? OR t.visibility = 'public' OR t.owner_id = ?)
       ORDER BY lt.position ASC, t.name COLLATE "C" ASC`, [lid, admin, req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify({ role: acc.role, tracks }));
  }

  if (listTracksMatch && method === 'POST') {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listTracksMatch[1]);
    const acc = await listAccess(lid, req.user.sub, req.user.role === "admin");
    if (acc.role !== 'owner' && acc.role !== 'editor') { res.writeHead(acc.exists ? 403 : 404, J); return res.end(JSON.stringify({ error: acc.exists ? 'No puedes editar esta lista' : 'Lista no encontrada' })); }
    const body = await parseBody(req);
    const trackId = parseInt(body.track_id);
    if (!trackId) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'track_id requerido' })); }
    const db = sqlDb();
    const maxPos = await db.get('SELECT COALESCE(MAX(position),0)+1 AS pos FROM user_list_tracks WHERE list_id = ?', [lid]);
    try {
      await db.run('INSERT INTO user_list_tracks (list_id, track_id, position) VALUES (?, ?, ?)', [lid, trackId, maxPos.pos]);
      res.writeHead(201, J); return res.end(JSON.stringify({ ok: true }));
    } catch (e) {
      if (e.message.includes('duplicate') || e.message.includes('unique')) { res.writeHead(409, J); return res.end(JSON.stringify({ error: 'La ruta ya está en la lista' })); }
      throw e;
    }
  }

  const listTrackMatch = pathname.match(/^\/api\/lists\/(\d+)\/tracks\/(\d+)$/);
  if (listTrackMatch && method === 'DELETE') {
    if (!requireAuth(req, res)) return;
    const lid = parseInt(listTrackMatch[1]);
    const acc = await listAccess(lid, req.user.sub, req.user.role === "admin");
    if (acc.role !== 'owner' && acc.role !== 'editor') { res.writeHead(acc.exists ? 403 : 404, J); return res.end(JSON.stringify({ error: acc.exists ? 'No puedes editar esta lista' : 'Lista no encontrada' })); }
    await sqlDb().run('DELETE FROM user_list_tracks WHERE list_id = ? AND track_id = ?', [lid, parseInt(listTrackMatch[2])]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // Protect all other routes — redirect browsers to /login, return 401 for API
  if (!req.user) {
    const isApi = pathname.startsWith('/api/');
    const isStatic = isPublicFile(pathname.replace(/^\//, ''));
    if (!isStatic) {
      if (isApi) { res.writeHead(401, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'No autenticado' })); }
      res.writeHead(302, { Location: `/login?next=${encodeURIComponent(pathname)}` }); return res.end();
    }
  }

  // Role gate: Admin and the catalog (editor) are admin-only; other users get the viewer, search,
  // track detail, compare, route drawing and their profile. Everything not allow-listed is refused.
  const isAdmin = req.user?.role === 'admin';
  if (!isAdmin && !userMayAccess(pathname, method)) {
    if (pathname.startsWith('/api/') || pathname.startsWith('/auth/')) {
      res.writeHead(req.user ? 403 : 401, J); return res.end(JSON.stringify({ error: 'Solo para administradores' }));
    }
    res.writeHead(302, { Location: '/' }); return res.end();
  }
  // Single-track access: private tracks only for their owner; editing/deleting only for owner or admin.
  const anyTrackMatch = pathname.match(/^\/api\/tracks\/(\d+)(?:\/(?:gpx|export-gpx|preview))?$/);
  if (anyTrackMatch && !isAdmin) {
    const t = await sqlDb().get('SELECT owner_id, visibility FROM tracks WHERE id = ?', [parseInt(anyTrackMatch[1])]);
    const own = t && t.owner_id === req.user.sub;
    if (!t || (!own && t.visibility !== 'public')) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if ((method === 'PATCH' || method === 'DELETE') && !own) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo el propietario puede modificar esta ruta' })); }
  }

  if (pathname === '/api/db/stats' && method === 'GET')
    return apiStats(res);


  if (pathname === '/api/db/clean' && method === 'POST') {
    const opts = await parseBody(req);
    const args = [];
    if (opts.minDist)  args.push('--min-dist', String(opts.minDist));
    if (opts.maxJump)  args.push('--max-jump', String(opts.maxJump));
    if (opts.rdp)      args.push('--rdp',      String(opts.rdp));
    if (!args.length)  { res.writeHead(400); res.end('No algorithms specified'); return; }
    if (opts.dry_run)  args.push('--dry-run');          // simulation: nothing is written
    return apiRunScript(res, path.join(ROOT,'scripts','clean-tracks.js'), args, req.user);
  }

  // Admin → Gestión de Tracks → Puntos GPS anómalos: analyse or clean the routes of one user or of everybody
  if (pathname === '/api/db/anomalies' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    const o = await parseBody(req);
    const owner = parseInt(o.owner_id);
    const args = owner ? ['--owner', String(owner)] : ['--all'];
    if (o.action === 'scan') return apiRunScript(res, path.join(ROOT, 'scripts', 'scan-anomalies.js'), args, req.user);
    if (o.action === 'clean') {
      if (o.include_dismissed) args.push('--include-dismissed');
      if (o.dry_run) args.push('--dry-run');
      return apiRunScript(res, path.join(ROOT, 'scripts', 'clean-anomalies.js'), args, req.user);
    }
    res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Acción no válida' }));
  }

  // Routes with anomalous points per owner (from the stored analysis), for the admin selector
  if (pathname === '/api/admin/anomaly-stats' && method === 'GET') {
    if (!requireAdmin(req, res)) return;
    const rows = await sqlDb().all(`
      SELECT t.owner_id, COALESCE(u.display_name, u.username, '(sin dueño)') AS name,
             CAST(COUNT(*) AS INTEGER) AS total,
             CAST(COUNT(t.anomalies) AS INTEGER) AS analysed,
             CAST(COUNT(*) FILTER (WHERE a.j IS NOT NULL AND COALESCE((a.j->>'removable')::int, 0) > 0 AND a.j->'applied' IS NULL
                                    AND a.j->'dismissed' IS NULL) AS INTEGER) AS pending,
             CAST(COUNT(*) FILTER (WHERE a.j->'applied' IS NOT NULL) AS INTEGER) AS applied,
             CAST(COUNT(*) FILTER (WHERE a.j->'dismissed' IS NOT NULL AND a.j->'applied' IS NULL AND COALESCE((a.j->>'removable')::int, 0) > 0) AS INTEGER) AS ignored,
             COALESCE(SUM(CASE WHEN a.j IS NOT NULL AND a.j->'applied' IS NULL AND a.j->'dismissed' IS NULL
                               THEN COALESCE((a.j->>'savedM')::numeric, 0) ELSE 0 END), 0) AS saved_m
        FROM tracks t
        LEFT JOIN users u ON u.id = t.owner_id
        LEFT JOIN LATERAL (SELECT CASE WHEN t.anomalies IS NULL THEN NULL ELSE t.anomalies::jsonb END AS j) a ON true
       GROUP BY t.owner_id, u.display_name, u.username
       ORDER BY pending DESC, name`);
    res.writeHead(200, J);
    return res.end(JSON.stringify({ owners: rows.map(r => ({ ...r, saved_km: Math.round(Number(r.saved_m) / 100) / 10 })) }));
  }

  // ── Export GPX ────────────────────────────────────────────────────
  if (pathname === '/api/tracks/export-gpx' && method === 'POST')
    return apiExportGpx(req, res);

  const exportMatch = pathname.match(/^\/api\/tracks\/(\d+)\/export-gpx$/);
  if (exportMatch && method === 'GET')
    return apiExportGpxSingle(res, parseInt(exportMatch[1]), searchParams, req.user);

  const gpxMatch = pathname.match(/^\/api\/tracks\/(\d+)\/gpx$/);
  if (gpxMatch && method === 'GET')
    return apiDownloadGpx(res, parseInt(gpxMatch[1]), searchParams, req.user);

  // ── Track CRUD ────────────────────────────────────────────────────
  if (pathname === '/api/tags' && method === 'GET') {
    try {
      const tags = await repo.tags();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(tags));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // Visor search (phase 3): one page of routes in the box + totals + cascading pill counts
  if (pathname === '/api/search' && method === 'GET') {
    try {
      const dataVersion = await dataVersionKey();
      let out;
      if (searchParams.get('meta') === '1') out = await runMeta(sqlDb(), req.user, { dataVersion });
      else {
        const p = parseSearchParams(searchParams);
        if (p.multi) p.multiIds = await multiDayIds(dataVersion);   // «Varios días»: the same rule as Admin → Varios días
        out = await runSearch(sqlDb(), p, req.user, { dataVersion });
      }
      res.writeHead(200, { ...J, 'Cache-Control': 'no-cache' });
      return res.end(JSON.stringify(out));
    } catch (e) {
      console.error('search:', e.message);
      res.writeHead(500, J); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  // Hover card / sheet of one route: the same item as /api/search (15 m line, privacy-trimmed for others)
  const previewMatch = pathname.match(/^\/api\/tracks\/(\d+)\/preview$/);
  if (previewMatch && method === 'GET') {
    try {
      const p = parseSearchParams(new URLSearchParams({ ids: previewMatch[1], size: '1', line: 's1' }));
      const { items } = await runSearch(sqlDb(), p, req.user, { lite: true });
      if (!items.length) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
      res.writeHead(200, { ...J, 'Cache-Control': 'private, max-age=60' });
      return res.end(JSON.stringify(items[0]));
    } catch (e) {
      res.writeHead(500, J); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/tracks/recent-ids' && method === 'GET') {
    try {
      const ids = await repo.recentIds();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(ids));
    } catch (e) { res.writeHead(500); res.end('[]'); }
    return;
  }

  if (pathname === '/api/tracks' && method === 'GET')
    return apiGetTracks(res, isAdmin ? null : req.user.sub, searchParams.get('mine') === '1');

  if (pathname === '/api/tracks/bulk-update' && method === 'POST')
    return apiBulkUpdate(req, res, isAdmin ? null : req.user.sub);

  const trackMoveMatch = pathname.match(/^\/api\/tracks\/(\d+)\/move$/);
  if (trackMoveMatch && method === 'POST') {
    if (!isAdmin && !(await ownsTrack(parseInt(trackMoveMatch[1]), req.user.sub))) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo el propietario puede modificar esta ruta' })); }
    return apiMoveTrack(req, res, parseInt(trackMoveMatch[1]));
  }

  // Anomalous GPS points of a route: remove them, bring the original back, or stop warning about them.
  // The original GPX is never touched: «quitar» writes the clean geometry (the one the detail page and the visor
  // use) and recomputes distance and elevation from it, «restaurar» undoes both.
  const anomMatch = pathname.match(/^\/api\/tracks\/(\d+)\/anomalies$/);
  if (anomMatch && method === 'POST') {
    const tid = parseInt(anomMatch[1]);
    if (!isAdmin && !(await ownsTrack(tid, req.user.sub))) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo el propietario puede modificar esta ruta' })); }
    const { action } = await parseBody(req);
    const db = sqlDb();
    const t = await db.get(`${TRACK_SQL} WHERE id = ?`, [tid]);
    const fail = (code, error) => { res.writeHead(code, J); res.end(JSON.stringify({ error })); };
    if (!t) return fail(404, 'Ruta no encontrada');
    let rec = null; try { rec = t.anomalies ? JSON.parse(t.anomalies) : null; } catch {}
    const save = r => db.run('UPDATE tracks SET anomalies = ? WHERE id = ?', [JSON.stringify(r), tid]);

    if (action === 'dismiss') {
      if (!rec) return fail(404, 'Esta ruta no tiene avisos');
      await save({ ...rec, dismissed: true });
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
    }

    if (action === 'clean') {
      const r = await cleanTrack(db, t);
      if (!r.ok) return fail(r.code, r.error);
      appendLog('info', 'anomalias', `Puntos anómalos quitados de «${t.name}»: ${describeAnomalies(r.found)}`,
        { track: tid, removed: r.removed, distance: `${r.before.distance} → ${r.after.distance} km`, by: req.user.username });
      dataChanged();
      jobQueue().enqueue('track-derive', { args: ['--ids', String(tid)] }).catch(() => {});
      res.writeHead(200, J);
      return res.end(JSON.stringify({ ok: true, removed: r.removed, before: r.before, after: r.after }));
    }

    if (action === 'restore') {
      const r = await restoreTrack(db, t);
      if (!r.ok) return fail(r.code, r.error);
      appendLog('info', 'anomalias', `Puntos originales restaurados en «${t.name}»`, { track: tid, by: req.user.username });
      dataChanged();
      jobQueue().enqueue('track-derive', { args: ['--ids', String(tid)] }).catch(() => {});
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
    }
    return fail(400, 'Acción no válida');
  }

  const trackMatch = pathname.match(/^\/api\/tracks\/(\d+)$/);
  if (trackMatch && method === 'GET')
    return apiGetTrackById(res, parseInt(trackMatch[1]), searchParams.get('full') === '1', req.user);
  if (trackMatch && method === 'PATCH')
    return apiPatchTrack(req, res, parseInt(trackMatch[1]));
  if (trackMatch && method === 'DELETE')
    return apiDeleteTrack(res, parseInt(trackMatch[1]));

  if (pathname === '/api/tracks/bulk-delete' && method === 'POST')
    return apiBulkDelete(req, res, isAdmin ? null : req.user.sub);

  // ── Fotos de un track ─────────────────────────────────────────────
  const trackPhotosMatch = pathname.match(/^\/api\/tracks\/(\d+)\/photos$/);
  if (trackPhotosMatch && method === 'GET') {
    const tid = parseInt(trackPhotosMatch[1]);
    const t = await sqlDb().get('SELECT owner_id, visibility FROM tracks WHERE id = ?', [tid]);
    if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (!isAdmin && t.visibility !== 'public' && t.owner_id !== req.user.sub) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    const cover = (await sqlDb().get('SELECT cover_photo_id FROM tracks WHERE id = ?', [tid])).cover_photo_id;
    const rows = await sqlDb().all('SELECT id, caption, mime, position, thumb_filename FROM track_photos WHERE track_id = ? ORDER BY position, id', [tid]);
    res.writeHead(200, J);
    return res.end(JSON.stringify(rows.map(p => ({ id: p.id, caption: p.caption, mime: p.mime, position: p.position,
      url: `/api/photos/${p.id}`, thumb: `/api/photos/${p.id}?size=thumb`, is_cover: p.id === cover }))));
  }
  if (trackPhotosMatch && method === 'POST') {
    const tid = parseInt(trackPhotosMatch[1]);
    const t = await sqlDb().get('SELECT owner_id, cover_photo_id FROM tracks WHERE id = ?', [tid]);
    if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (!isAdmin && t.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo el propietario puede añadir fotos' })); }
    const body = await parseBody(req);
    const { data: b64, mime: mimeType } = body;
    if (!b64 || !mimeType || !/^image\//.test(mimeType)) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Falta la imagen' })); }
    const buf = Buffer.from(b64, 'base64');
    if (buf.length > 8 * 1024 * 1024) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La foto no puede superar 8 MB' })); }
    // Optional small version made by the browser (JPEG), used by lists such as the viewer's
    const thumb = typeof body.thumb === 'string' && body.thumb ? Buffer.from(body.thumb, 'base64') : null;
    const ext = mimeType === 'image/png' ? '.png' : mimeType === 'image/webp' ? '.webp' : '.jpg';
    const base = `t${tid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const fname = base + ext, tname = thumb && thumb.length <= 1024 * 1024 ? base + '-thumb.jpg' : null;
    try {
      await photoPut(fname, buf);
      if (tname) await photoPut(tname, thumb);
    } catch (e) {
      appendLog('error', 'photos', 'No se pudo guardar la foto', { error: e.message });
      res.writeHead(500, J); return res.end(JSON.stringify({ error: 'No se pudo guardar la foto: ' + e.message }));
    }
    const pos = (await sqlDb().get('SELECT COALESCE(MAX(position),0)+1 AS p FROM track_photos WHERE track_id = ?', [tid])).p;
    const row = await sqlDb().get(
      'INSERT INTO track_photos (track_id, owner_id, filename, thumb_filename, mime, size, caption, position) VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id',
      [tid, t.owner_id, fname, tname, mimeType, buf.length, (body.caption || '').trim() || null, pos]);
    // The first photo of a route becomes its cover
    const isCover = !t.cover_photo_id || body.cover === true;
    if (isCover) { await sqlDb().run('UPDATE tracks SET cover_photo_id = ? WHERE id = ?', [row.id, tid]); dataChanged(); }
    res.writeHead(201, J);
    return res.end(JSON.stringify({ ok: true, id: row.id, url: `/api/photos/${row.id}`, thumb: `/api/photos/${row.id}?size=thumb`, is_cover: isCover }));
  }

  // Duration of a route: declared by the user or detected (same rules as achievements)
  const daysMatch = pathname.match(/^\/api\/tracks\/(\d+)\/days$/);
  if (daysMatch && method === 'GET') {
    const t = await sqlDb().get(
      `SELECT id, name, activity, distance, elevation_gain, moving_time, time_segments, days_declared, owner_id, visibility
       FROM tracks WHERE id = ?`, [parseInt(daysMatch[1])]);
    if (!t || (!isAdmin && t.visibility !== 'public' && t.owner_id !== req.user.sub)) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    const cfg = await gamificationConfig();
    const detected = multiDayInfo({ ...t, days_declared: null }, cfg);
    res.writeHead(200, J);
    return res.end(JSON.stringify({ declared: t.days_declared, detected: { multiDay: detected.multiDay, days: detected.estDays, reason: detected.reason } }));
  }

  // Choose the cover photo of a route (owner or admin)
  const coverMatch = pathname.match(/^\/api\/tracks\/(\d+)\/cover$/);
  if (coverMatch && method === 'PATCH') {
    const tid = parseInt(coverMatch[1]);
    const t = await sqlDb().get('SELECT owner_id FROM tracks WHERE id = ?', [tid]);
    if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (!isAdmin && t.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo el propietario puede cambiar la portada' })); }
    const body = await parseBody(req);
    const pid = body.photo_id == null ? null : parseInt(body.photo_id);
    if (pid != null && !(await sqlDb().get('SELECT 1 FROM track_photos WHERE id = ? AND track_id = ?', [pid, tid]))) {
      res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Esa foto no es de esta ruta' }));
    }
    await sqlDb().run('UPDATE tracks SET cover_photo_id = ? WHERE id = ?', [pid, tid]);
    dataChanged();
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, cover_photo_id: pid }));
  }

  const photoMatch = pathname.match(/^\/api\/photos\/(\d+)$/);
  if (photoMatch && method === 'GET') {
    const p = await sqlDb().get('SELECT tp.filename, tp.thumb_filename, tp.mime, t.owner_id, t.visibility FROM track_photos tp JOIN tracks t ON t.id = tp.track_id WHERE tp.id = ?', [parseInt(photoMatch[1])]);
    if (!p) { res.writeHead(404); return res.end('Not found'); }
    if (!isAdmin && p.visibility !== 'public' && p.owner_id !== req.user.sub) { res.writeHead(404); return res.end('Not found'); }
    const useThumb = searchParams.get('size') === 'thumb' && p.thumb_filename;
    const buf = await photoGet(useThumb ? p.thumb_filename : p.filename);
    if (!buf) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': useThumb ? 'image/jpeg' : (p.mime || 'image/jpeg'), 'Cache-Control': 'private, max-age=86400' });
    return res.end(buf);
  }
  if (photoMatch && method === 'DELETE') {
    const pid = parseInt(photoMatch[1]);
    const p = await sqlDb().get('SELECT tp.track_id, tp.filename, tp.thumb_filename, t.owner_id, t.cover_photo_id FROM track_photos tp JOIN tracks t ON t.id = tp.track_id WHERE tp.id = ?', [pid]);
    if (!p) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrada' })); }
    if (!isAdmin && p.owner_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    await sqlDb().run('DELETE FROM track_photos WHERE id = ?', [pid]);   // cover_photo_id → NULL (FK)
    for (const f of [p.filename, p.thumb_filename]) if (f) await photoDel(f);
    let newCover = null;
    if (p.cover_photo_id === pid) {   // the cover went away: the next photo takes its place
      const next = await sqlDb().get('SELECT id FROM track_photos WHERE track_id = ? ORDER BY position, id LIMIT 1', [p.track_id]);
      newCover = next ? next.id : null;
      await sqlDb().run('UPDATE tracks SET cover_photo_id = ? WHERE id = ?', [newCover, p.track_id]);
      dataChanged();
    }
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, cover_photo_id: newCover }));
  }


  // ── Comentarios de un track ───────────────────────────────────────
  // ── Comentarios ───────────────────────────────────────────────────
  const commentsMatch = pathname.match(/^\/api\/tracks\/(\d+)\/comments$/);
  if (commentsMatch) {
    const tid = parseInt(commentsMatch[1]);
    if (method === 'GET') {
      const t = await sqlDb().get('SELECT owner_id, visibility FROM tracks WHERE id = ?', [tid]);
      if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
      if (!isAdmin && t.visibility !== 'public' && t.owner_id !== req.user?.sub)
        { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
      const rows = await sqlDb().all(
        `SELECT c.id, c.user_id, u.username, u.display_name, c.body, c.parent_id,
                c.created_at, c.edited_at, c.hidden_at
         FROM track_comments c JOIN users u ON u.id = c.user_id
         WHERE c.track_id = ? AND c.hidden_at IS NULL ORDER BY c.created_at`, [tid]);
      res.writeHead(200, { ...J, 'Cache-Control': 'no-cache' });
      return res.end(JSON.stringify(rows));
    }
    if (method === 'POST') {
      if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
      const t = await sqlDb().get('SELECT owner_id, visibility, comments_enabled FROM tracks WHERE id = ?', [tid]);
      if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
      if (!isAdmin && t.visibility !== 'public' && t.owner_id !== req.user.sub)
        { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
      if (t.comments_enabled === false && !isAdmin && t.owner_id !== req.user.sub)
        { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Los comentarios están desactivados en esta ruta' })); }
      if (tooMany(`comment:${req.user.sub}`, 10, 60 * 60 * 1000))
        { res.writeHead(429, J); return res.end(JSON.stringify({ error: 'Demasiados comentarios. Inténtalo más tarde.' })); }
      const body = await parseBody(req);
      const text = (body.body || '').trim();
      if (!text || text.length > 2000) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Comentario inválido (1–2000 caracteres)' })); }
      const parentId = body.parent_id ? parseInt(body.parent_id) : null;
      const row = await sqlDb().get(
        'INSERT INTO track_comments (track_id, user_id, body, parent_id) VALUES (?, ?, ?, ?) RETURNING id, created_at',
        [tid, req.user.sub, text, parentId]);
      const me = await sqlDb().get('SELECT username, display_name FROM users WHERE id = ?', [req.user.sub]);
      // Notify track owner if not the commenter
      if (t.owner_id && t.owner_id !== req.user.sub) {
        await sqlDb().run(
          'INSERT INTO notifications(user_id, type, actor_id, track_id, comment_id) VALUES(?,?,?,?,?)',
          [t.owner_id, 'comment', req.user.sub, tid, row.id]).catch(() => {});
      }
      res.writeHead(201, J);
      return res.end(JSON.stringify({ id: row.id, user_id: req.user.sub, username: me.username, display_name: me.display_name, body: text, parent_id: parentId, created_at: row.created_at }));
    }
  }
  const commentDelMatch = pathname.match(/^\/api\/tracks\/(\d+)\/comments\/(\d+)$/);
  if (commentDelMatch && method === 'DELETE') {
    const tid = parseInt(commentDelMatch[1]), cid = parseInt(commentDelMatch[2]);
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    const c = await sqlDb().get('SELECT user_id FROM track_comments WHERE id = ? AND track_id = ?', [cid, tid]);
    if (!c) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    const track = await sqlDb().get('SELECT owner_id FROM tracks WHERE id = ?', [tid]);
    const isTrackOwner = track && track.owner_id === req.user.sub;
    if (!isAdmin && !isTrackOwner && c.user_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    await sqlDb().run('DELETE FROM track_comments WHERE id = ?', [cid]);
    res.writeHead(204); return res.end();
  }
  // PATCH /api/comments/:id — edit within 15 min (author only)
  const commentEditMatch = pathname.match(/^\/api\/comments\/(\d+)$/);
  if (commentEditMatch && method === 'PATCH') {
    const cid = parseInt(commentEditMatch[1]);
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    const c = await sqlDb().get('SELECT user_id, created_at FROM track_comments WHERE id = ?', [cid]);
    if (!c) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
    if (c.user_id !== req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Sin permiso' })); }
    const age = Date.now() - new Date(c.created_at).getTime();
    if (age > 15 * 60 * 1000) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo puedes editar durante los primeros 15 minutos' })); }
    const body = await parseBody(req);
    const text = (body.body || '').trim();
    if (!text || text.length > 2000) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Comentario inválido' })); }
    await sqlDb().run('UPDATE track_comments SET body=?, edited_at=NOW() WHERE id=?', [text, cid]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/db/temp-files' && method === 'GET') {
    const srcParam = searchParams.get('src');
    const srcDir = srcParam ? path.resolve(srcParam) : null;
    return apiTempFiles(res, srcDir);
  }

  if (pathname === '/api/import/upload' && method === 'POST') {
    const rawName = (req.headers['x-filename'] || 'track.gpx').replace(/[^\w\s\-.()\[\]áéíóúÁÉÍÓÚñÑüÜ]/g, '_');
    const filename = rawName.toLowerCase().endsWith('.gpx') ? rawName : rawName + '.gpx';
    const tempDir  = path.join(ROOT, 'TracksGps', '_TEMP_');
    fs.mkdirSync(tempDir, { recursive: true });
    const dest = path.join(tempDir, filename);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    fs.writeFileSync(dest, Buffer.concat(chunks));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, filename }));
  }

  if (pathname === '/api/import/wikiloc' && method === 'POST') {
    const body = await parseBody(req).catch(() => ({}));
    const url  = (body.url || '').trim();
    if (!url) { res.writeHead(400, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:'Missing url'})); }
    return apiRunScript(res, path.join(ROOT, 'scripts', 'wikiloc-import.js'), [url, '--owner', String(req.user.sub)], req.user);
  }

  if (pathname === '/api/import/komoot' && method === 'POST') {
    const body = await parseBody(req).catch(() => ({}));
    const url  = (body.url || '').trim();
    if (!url) { res.writeHead(400, {'Content-Type':'application/json'}); return res.end(JSON.stringify({error:'Missing url'})); }
    return apiRunScript(res, path.join(ROOT, 'scripts', 'komoot-import.js'), [url, '--owner', String(req.user.sub)], req.user);
  }

  if (pathname === '/api/db/import-temp' && method === 'POST') {
    const body  = await parseBody(req).catch(() => ({}));
    const force = body.force || searchParams.get('force') === '1';
    const files = Array.isArray(body.files) && body.files.length ? body.files : null;
    const src   = typeof body.src === 'string' && body.src.trim() ? body.src.trim() : null;
    const keep  = body.keep === true;
    // Non-admins (route drawing / compare → save) may only import the files they just uploaded.
    if (!isAdmin && (!files || src || force)) {
      res.writeHead(403, J); return res.end(JSON.stringify({ error: 'Solo puedes importar las rutas que acabas de subir' }));
    }
    // An admin may assign the imported tracks to any user; everyone else owns what they import.
    let ownerId = req.user.sub;
    if (isAdmin && body.owner_id != null && body.owner_id !== '') {
      const target = parseInt(body.owner_id);
      if (!(await sqlDb().get('SELECT 1 FROM users WHERE id = ?', [target]))) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Usuario destino no encontrado' })); }
      ownerId = target;
    }
    const args  = ['--owner', String(ownerId)];
    if (force) args.push('--force');
    if (files) args.push('--files', files.join('|'));
    if (src)   args.push('--src', src);
    if (keep)  args.push('--keep');
    if (body.allow_dup === true) args.push('--allow-dup');   // the user chose to keep a second copy of their own route
    return apiRunScript(res, path.join(ROOT,'scripts','import-from-temp.js'), args, req.user);
  }


  if (pathname === '/api/db/enrich' && method === 'POST') {
    const force = searchParams.get('force') === '1';
    const ids   = searchParams.get('ids');
    const args  = force ? ['--all'] : ids ? ['--ids', ids] : [];
    return apiRunScript(res, path.join(ROOT,'scripts','enrich-tracks.js'), args, req.user);
  }

  if (pathname === '/api/db/enrich-road-types' && (method === 'POST' || method === 'GET')) {
    const force = searchParams.get('force') === '1';
    const ids   = searchParams.get('ids');
    const args  = ids ? ['--ids', ids] : force ? ['--force'] : [];
    return apiRunScript(res, path.join(ROOT,'scripts','enrich-road-types.js'), args, req.user);
  }

  if (pathname === '/api/db/osm-download' && (method === 'GET' || method === 'POST')) {
    return apiRunScript(res, path.join(ROOT, 'scripts', 'osm-download.js'), [], req.user);
  }

  if (pathname === '/api/db/osm-precache' && (method === 'GET' || method === 'POST')) {
    const force       = searchParams.get('force') === '1';
    const cacheOnly   = searchParams.get('cache-only') === '1';
    const enrichOnly  = searchParams.get('enrich-only') === '1';
    const missingOnly = searchParams.get('missing-only') === '1';
    const sierra      = searchParams.get('sierra');
    const args        = [];
    if (force)       args.push('--force');
    if (cacheOnly)   args.push('--cache-only');
    if (enrichOnly)  args.push('--enrich-only');
    if (missingOnly) args.push('--missing-only');
    if (sierra)      { args.push('--sierra'); args.push(sierra); }
    return apiRunScript(res, path.join(ROOT, 'scripts', 'osm-precache.js'), args, req.user);
  }

  if (pathname === '/api/db/export-folders/sync' && method === 'POST') {
    return apiRunScript(res, path.join(ROOT, 'scripts', 'export-folders.js'), [], req.user);
  }

  // ── OSM settings ─────────────────────────────────────────────────
  const OSM_SETTINGS = path.join(ROOT, 'osm-settings.json');
  function readOsmSettings() {
    try { if (fs.existsSync(OSM_SETTINGS)) return JSON.parse(fs.readFileSync(OSM_SETTINGS, 'utf8')); } catch {}
    return { strategy: 'per-track', cacheTtlDays: 30 };
  }

  // ── OAuth Wikiloc ──────────────────────────────────────────────────
  if (pathname === '/auth/wikiloc' && method === 'GET') {
    const s = readOsmSettings();
    const clientId = s.wikiloc_client_id;
    if (!clientId) { res.writeHead(302, { Location: '/admin?wl-error=no-client-id#params' }); return res.end(); }
    const state = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    _oauthState = { state, ts: Date.now() };
    const qs = new URLSearchParams({
      client_id: clientId,
      response_type: 'code',
      redirect_uri: `http://localhost:${PORT}/auth/wikiloc/callback`,
      scope: 'trails',
      state,
    });
    res.writeHead(302, { Location: `https://www.wikiloc.com/oauth2/authorize?${qs}` });
    return res.end();
  }

  if (pathname === '/auth/wikiloc/callback' && method === 'GET') {
    const code  = searchParams.get('code');
    const state = searchParams.get('state');
    const error = searchParams.get('error');
    if (error) { res.writeHead(302, { Location: `/admin?wl-error=${encodeURIComponent(error)}#params` }); return res.end(); }
    if (!_oauthState || _oauthState.state !== state || Date.now() - _oauthState.ts > 300000) {
      res.writeHead(302, { Location: '/admin?wl-error=state-mismatch#params' }); return res.end();
    }
    _oauthState = null;
    const s = readOsmSettings();
    try {
      const tr = await fetch('https://www.wikiloc.com/oauth2/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'authorization_code', code,
          redirect_uri: `http://localhost:${PORT}/auth/wikiloc/callback`,
          client_id: s.wikiloc_client_id, client_secret: s.wikiloc_client_secret,
        }).toString(),
      });
      const data = await tr.json();
      if (data.access_token) {
        const next = { ...s, wikiloc_token: data.access_token };
        if (data.refresh_token) next.wikiloc_refresh_token = data.refresh_token;
        fs.writeFileSync(OSM_SETTINGS, JSON.stringify(next, null, 2));
        appendLog('info', 'oauth', 'Wikiloc OAuth: token obtenido');
        res.writeHead(302, { Location: '/admin?wl-ok=1#params' });
      } else {
        appendLog('warn', 'oauth', `Wikiloc OAuth sin token: ${JSON.stringify(data)}`);
        res.writeHead(302, { Location: `/admin?wl-error=${encodeURIComponent(data.error || 'no-token')}#params` });
      }
    } catch (e) {
      appendLog('error', 'oauth', `Wikiloc OAuth callback error: ${e.message}`);
      res.writeHead(302, { Location: `/admin?wl-error=${encodeURIComponent(e.message)}#params` });
    }
    return res.end();
  }

  if (pathname === '/auth/wikiloc/disconnect' && method === 'POST') {
    const s = readOsmSettings();
    const next = { ...s };
    delete next.wikiloc_token; delete next.wikiloc_refresh_token;
    fs.writeFileSync(OSM_SETTINGS, JSON.stringify(next, null, 2));
    appendLog('info', 'oauth', 'Wikiloc: sesión desconectada');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }

  if (pathname === '/api/config/settings' && method === 'GET') {
    const s = readOsmSettings();
    const safe = { ...s };
    if (safe.wikiloc_token)         safe.wikiloc_token = '(configured)';
    if (safe.wikiloc_client_secret) safe.wikiloc_client_secret = '(configured)';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(safe));
  }

  if (pathname === '/api/config/settings' && method === 'PATCH') {
    try {
      const body = await parseBody(req);
      const current = readOsmSettings();
      const ALLOWED = ['wikiloc_token', 'wikiloc_client_id', 'wikiloc_client_secret'];
      const updates = {};
      for (const k of ALLOWED) {
        if (k in body) updates[k] = body[k] === '' ? undefined : body[k];
      }
      const next = { ...current };
      for (const [k, v] of Object.entries(updates)) {
        if (v === undefined) delete next[k]; else next[k] = v;
      }
      fs.writeFileSync(OSM_SETTINGS, JSON.stringify(next, null, 2));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch(e) {
      res.writeHead(500); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/config/osm-strategy' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(readOsmSettings()));
  }

  if (pathname === '/api/config/osm-strategy' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const valid = ['per-track', 'batch-sierra', 'local-osm'];
      if (!valid.includes(body.strategy)) {
        res.writeHead(400); return res.end(JSON.stringify({ error: 'estrategia inválida' }));
      }
      const settings = { ...readOsmSettings(), ...body };
      fs.writeFileSync(OSM_SETTINGS, JSON.stringify(settings, null, 2));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true, ...settings }));
    } catch(e) {
      res.writeHead(500); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/admin/osm-cache' && method === 'GET') {
    const cacheDir = path.join(ROOT, 'data', 'osm-cache');
    const slugify = s => (s||'sin-zona').toLowerCase()
      .normalize('NFD').replace(/[̀-ͯ]/g,'')
      .replace(/[^a-z0-9]+/g,'-').replace(/^-+|-+$/g,'');
    try {
      // All groups from DB
      const db = sqlDb();
      const groups = await db.all(
        `SELECT COALESCE(sierra, province, 'sin-zona') AS group_key, CAST(COUNT(*) AS INTEGER) AS track_count
         FROM tracks WHERE sw_lat IS NOT NULL GROUP BY COALESCE(sierra, province, 'sin-zona') ORDER BY track_count DESC, COALESCE(sierra, province, 'sin-zona') ${db.BIN}`);
      const entries = groups.map(g => {
        const slug = slugify(g.group_key);
        const fp   = path.join(cacheDir, slug + '.json');
        if (!fs.existsSync(fp)) return { name: slug, label: g.group_key, trackCount: g.track_count, cached: false };
        const stat = fs.statSync(fp);
        const ts = stat.mtimeMs;
        return { name: slug, label: g.group_key, trackCount: g.track_count, cached: true,
                 size: stat.size, ts, ageHours: Math.round((Date.now() - ts) / 3600000) };
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(entries));
    } catch(e) {
      res.writeHead(500); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/admin/osm-cache' && method === 'DELETE') {
    const cacheDir = path.join(ROOT, 'data', 'osm-cache');
    try {
      if (fs.existsSync(cacheDir)) {
        fs.readdirSync(cacheDir).filter(f => f.endsWith('.json'))
          .forEach(f => fs.unlinkSync(path.join(cacheDir, f)));
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch(e) {
      res.writeHead(500); return res.end(JSON.stringify({ error: e.message }));
    }
  }

  if (pathname === '/api/admin/osm-local-status' && method === 'GET') {
    const pbfPath = path.join(ROOT, 'data', 'osm', 'spain-highways.osm.pbf');
    const exists  = fs.existsSync(pbfPath);
    const size    = exists ? fs.statSync(pbfPath).size : 0;
    const mtime   = exists ? fs.statSync(pbfPath).mtime : null;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ exists, size, mtime }));
  }

  // ── Config routes ────────────────────────────────────────────────
  if (pathname === '/api/config/activity-counts' && method === 'GET') {
    const db = sqlDb();
    const rows = await db.all(`SELECT activity, CAST(COUNT(*) AS INTEGER) AS cnt FROM tracks WHERE activity IS NOT NULL GROUP BY activity ORDER BY cnt DESC, activity ${db.BIN}`);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(Object.fromEntries(rows.map(r => [r.activity, r.cnt]))));
  }
  if (pathname === '/api/config/activities' && method === 'GET')
    return apiConfigList(res, 'config_activities');
  if (pathname === '/api/config/activities' && method === 'POST')
    return apiConfigCreate(req, res, 'config_activities');
  const actMatch = pathname.match(/^\/api\/config\/activities\/(\d+)$/);
  if (actMatch && method === 'PATCH')
    return apiConfigUpdate(req, res, 'config_activities', parseInt(actMatch[1]));
  if (actMatch && method === 'DELETE')
    return apiConfigDelete(res, 'config_activities', parseInt(actMatch[1]));

  // Default image of an activity (the viewer shows it when a route has no photos). Admin only.
  const actImgMatch = pathname.match(/^\/api\/config\/activities\/(\d+)\/image$/);
  if (actImgMatch && (method === 'POST' || method === 'DELETE')) {
    if (!requireAdmin(req, res)) return;
    const aid = parseInt(actImgMatch[1]);
    const a = await sqlDb().get('SELECT image FROM config_activities WHERE id = ?', [aid]);
    if (!a) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Actividad no encontrada' })); }
    const removeOld = async () => {   // only files we uploaded; the stock /assets images stay
      const m = /^\/api\/activity-images\/([\w.-]+)$/.exec(a.image || '');
      if (m) await photoDel('activities/' + m[1]);
    };
    let image = null;
    if (method === 'POST') {
      const body = await parseBody(req);
      if (!body.data) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Falta la imagen' })); }
      const buf = Buffer.from(body.data, 'base64');
      if (buf.length > 3 * 1024 * 1024) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La imagen no puede superar 3 MB' })); }
      const fname = `act-${aid}-${Date.now()}.jpg`;
      try { await photoPut('activities/' + fname, buf); }
      catch (e) { res.writeHead(500, J); return res.end(JSON.stringify({ error: 'No se pudo guardar la imagen: ' + e.message })); }
      image = `/api/activity-images/${fname}`;
    }
    await removeOld();
    await sqlDb().run('UPDATE config_activities SET image = ? WHERE id = ?', [image, aid]);
    dataChanged();
    appendLog('info', 'activities', image ? 'Imagen de actividad cambiada' : 'Imagen de actividad quitada', { id: aid, by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, image }));
  }
  const actImgFile = pathname.match(/^\/api\/activity-images\/([\w.-]+)$/);
  if (actImgFile && method === 'GET') {
    const buf = await photoGet('activities/' + actImgFile[1]);
    if (!buf) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400' });
    return res.end(buf);
  }

  // Illustrated PNG icon of an activity (shows as the small activity icon). Admin only.
  const actIconMatch = pathname.match(/^\/api\/config\/activities\/(\d+)\/icon-image$/);
  if (actIconMatch && (method === 'POST' || method === 'DELETE')) {
    if (!requireAdmin(req, res)) return;
    const aid = parseInt(actIconMatch[1]);
    const a = await sqlDb().get('SELECT icon_img FROM config_activities WHERE id = ?', [aid]);
    if (!a) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'Actividad no encontrada' })); }
    const removeOld = async () => {
      const m = /^\/api\/activity-icons\/([\w.-]+)$/.exec(a.icon_img || '');
      if (m) await photoDel('act-icons/' + m[1]);
    };
    let icon_img = null;
    if (method === 'POST') {
      const body = await parseBody(req);
      if (!body.data) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Falta la imagen' })); }
      const buf = Buffer.from(body.data, 'base64');
      if (buf.length > 3 * 1024 * 1024) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'La imagen no puede superar 3 MB' })); }
      const fname = `icon-${aid}-${Date.now()}.jpg`;
      try { await photoPut('act-icons/' + fname, buf); }
      catch (e) { res.writeHead(500, J); return res.end(JSON.stringify({ error: 'No se pudo guardar: ' + e.message })); }
      icon_img = `/api/activity-icons/${fname}`;
    }
    await removeOld();
    await sqlDb().run('UPDATE config_activities SET icon_img = ? WHERE id = ?', [icon_img, aid]);
    dataChanged();
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, icon_img }));
  }
  const actIconFile = pathname.match(/^\/api\/activity-icons\/([\w.-]+)$/);
  if (actIconFile && method === 'GET') {
    const buf = await photoGet('act-icons/' + actIconFile[1]);
    if (!buf) { res.writeHead(404); return res.end('Not found'); }
    res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Cache-Control': 'public, max-age=86400' });
    return res.end(buf);
  }

  if (pathname === '/api/config/sierras' && method === 'GET')
    return apiConfigList(res, 'config_sierras');
  if (pathname === '/api/config/sierras' && method === 'POST')
    return apiConfigCreate(req, res, 'config_sierras');
  const sieMatch = pathname.match(/^\/api\/config\/sierras\/(\d+)$/);
  if (sieMatch && method === 'PATCH')
    return apiConfigUpdate(req, res, 'config_sierras', parseInt(sieMatch[1]));
  if (sieMatch && method === 'DELETE')
    return apiConfigDelete(res, 'config_sierras', parseInt(sieMatch[1]));

  if (pathname === '/api/config/provinces' && method === 'GET')
    return apiConfigProvinces(res);

  // ── IBP Index ────────────────────────────────────────────────────
  const IBP_KEY_FILE = path.join(ROOT, 'ibp.key');
  if (pathname === '/api/config/ibp-key' && method === 'GET') {
    const hasKey = fs.existsSync(IBP_KEY_FILE) && fs.readFileSync(IBP_KEY_FILE,'utf8').trim().length > 0;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ hasKey }));
  }
  if (pathname === '/api/config/ibp-key' && method === 'POST') {
    try {
      const body = await parseBody(req);
      const key  = (body.key || '').trim();
      if (!key) { res.writeHead(400); return res.end(JSON.stringify({ error: 'key vacía' })); }
      fs.writeFileSync(IBP_KEY_FILE, key, 'utf8');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ ok: true }));
    } catch(e) {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: e.message }));
    }
  }
  if (pathname === '/api/db/calc-ibp' && method === 'POST') {
    const force = searchParams.get('force') === '1';
    const ids   = searchParams.get('ids');
    const args  = [];
    if (force) args.push('--force');
    if (ids)   { args.push('--ids'); args.push(ids); }
    return apiRunScript(res, path.join(ROOT,'scripts','calc-ibp.js'), args, req.user);
  }

  // ── Log routes ───────────────────────────────────────────────────
  if (pathname === '/api/admin/logs/list' && method === 'GET') {
    try {
      const files = fs.readdirSync(LOGS_DIR)
        .filter(f => /^\d{4}-\d{2}-\d{2}\.log$/.test(f))
        .sort().reverse()
        .map(f => f.replace(/\.log$/, ''));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(files));
    } catch { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end('[]'); }
    return;
  }

  if (pathname === '/api/admin/logs' && method === 'GET') {
    try {
      const date = searchParams.get('date') || new Date().toISOString().slice(0, 10);
      const file = logFilePath(date);
      const content = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
      const lines = content.trim().split('\n').filter(Boolean);
      const parsed = lines.map(l => { try { return JSON.parse(l); } catch { return { ts: null, level: 'raw', op: '', msg: l }; } });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(parsed));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  if (pathname === '/api/admin/logs/download' && method === 'GET') {
    try {
      const date = searchParams.get('date') || new Date().toISOString().slice(0, 10);
      const file = logFilePath(date);
      const content = fs.existsSync(file) ? fs.readFileSync(file) : Buffer.alloc(0);
      res.writeHead(200, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Content-Disposition': `attachment; filename="operations-${date}.log"`,
      });
      res.end(content);
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  if (pathname === '/api/admin/logs/clear' && method === 'POST') {
    try {
      const date = new Date().toISOString().slice(0, 10);
      fs.writeFileSync(logFilePath(date), '');
      appendLog('info', 'server', 'Log limpiado manualmente');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    } catch (e) { res.writeHead(500); res.end(JSON.stringify({ error: e.message })); }
    return;
  }

  // ── Admin routes ─────────────────────────────────────────────────
  if (pathname === '/admin' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'admin.html'), req);

  // The list of multi-day routes lives in Admin → Varios días
  if (pathname === '/multidia' && method === 'GET') {
    res.writeHead(302, { Location: '/admin#multidia' }); return res.end();
  }

  if (pathname === '/api/admin/storage' && method === 'GET') return apiStorageStatus(res);
  if (pathname === '/api/jobs' && method === 'GET') return apiJobs(res, searchParams);
  if (pathname === '/api/jobs/prune' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    const body = await parseBody(req);
    const days = Math.max(0, parseInt(body.days)); if (!Number.isFinite(days)) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'días inválido' })); }
    const removed = await jobQueue().prune(days);
    appendLog('info', 'jobs', `Purga de trabajos > ${days} día(s): ${removed} eliminados`, { by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, removed }));
  }
  const jobMatch = pathname.match(/^\/api\/jobs\/(\d+)(?:\/(stream|cancel|retry))?$/);
  if (jobMatch && jobMatch[2] === 'stream' && method === 'GET') return streamJob(res, parseInt(jobMatch[1]));
  if (jobMatch && ['cancel', 'retry'].includes(jobMatch[2]) && method === 'POST') return apiJobAction(res, parseInt(jobMatch[1]), jobMatch[2]);
  if (jobMatch && !jobMatch[2] && method === 'GET') {
    const job = await jobQueue().get(parseInt(jobMatch[1]));
    res.writeHead(job ? 200 : 404, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(job ? { ...job, label: JOBS[job.type]?.label || job.type } : { error: 'Not found' }));
  }
  // ── Admin: parámetros de gamificación ─────────────────────────────
  if (pathname === '/api/admin/gamification' && method === 'GET') {
    if (!requireAdmin(req, res)) return;
    const stored = await sqlDb().get("SELECT to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD HH24:MI') AS at, updated_by FROM app_settings WHERE key = 'gamification'").catch(() => null);
    res.writeHead(200, J);
    return res.end(JSON.stringify({ config: await gamificationConfig(), defaults: GAMI_DEFAULTS, customized: !!stored, updated: stored || null }));
  }
  if (pathname === '/api/admin/gamification' && method === 'PUT') {
    if (!requireAdmin(req, res)) return;
    let cfg;
    try { cfg = validateConfig(mergeConfig(await parseBody(req))); }
    catch (e) { res.writeHead(400, J); return res.end(JSON.stringify({ error: e.message })); }
    await sqlDb().run(
      `INSERT INTO app_settings (key, value, updated_at, updated_by) VALUES ('gamification', ?, NOW(), ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = NOW(), updated_by = excluded.updated_by`,
      [JSON.stringify(cfg), req.user.username]);
    appendLog('info', 'gamification', 'Parámetros de gamificación guardados', { by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, config: cfg }));
  }
  if (pathname === '/api/admin/gamification' && method === 'DELETE') {
    if (!requireAdmin(req, res)) return;
    await sqlDb().run("DELETE FROM app_settings WHERE key = 'gamification'");
    appendLog('info', 'gamification', 'Parámetros de gamificación restablecidos', { by: req.user.username });
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, config: mergeConfig(null) }));
  }
  if (pathname === '/api/db/backfill-elapsed' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    return apiRunScript(res, path.join(ROOT, 'scripts', 'backfill-elapsed.js'), searchParams.get('all') === '1' ? ['--all'] : [], req.user);
  }
  // Multi-day routes with the saved config
  if (pathname === '/api/admin/gamification/multiday' && method === 'GET') {
    if (!requireAdmin(req, res)) return;
    const { multiDay, totalTracks } = await multiDayList(await gamificationConfig());
    res.writeHead(200, J); return res.end(JSON.stringify({ multiDay, totalTracks }));
  }
  // Preview with an unsaved config: which routes count as multi-day and how each user ends up
  if (pathname === '/api/admin/gamification/preview' && method === 'POST') {
    if (!requireAdmin(req, res)) return;
    let cfg;
    try { cfg = validateConfig(mergeConfig(await parseBody(req))); }
    catch (e) { res.writeHead(400, J); return res.end(JSON.stringify({ error: e.message })); }
    const db = sqlDb();
    const { multiDay, totalTracks } = await multiDayList(cfg);
    const users = await db.all('SELECT id, username FROM users WHERE active ORDER BY username');
    const perUser = [];
    for (const u of users) {
      const a = await userAchievements(u.id, cfg);
      perUser.push({ username: u.username, level: a.level, xp: a.xp, unlocked: a.unlocked, total: a.total });
    }
    res.writeHead(200, J); return res.end(JSON.stringify({ multiDay, perUser, totalTracks }));
  }

  if (pathname === '/api/admin/version' && method === 'GET') {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ version: pkg.version, name: pkg.name, db: 'postgres' }));
    return;
  }

  // Read/write LOCAL_SYNC_DIR in the host .env (mounted as /app/.env.host)
  const ENV_HOST = path.join(ROOT, '.env.host');
  function readEnvHost() { try { return fs.readFileSync(ENV_HOST, 'utf8'); } catch { return ''; } }
  function getEnvHostVar(k) { const m = readEnvHost().match(new RegExp(`^${k}\\s*=\\s*(.*)$`, 'm')); return m ? m[1].trim().replace(/^(['"])(.*)\1$/, '$2') : null; }
  function setEnvHostVar(k, v) {
    let txt = readEnvHost();
    const re = new RegExp(`^${k}\\s*=.*$`, 'm');
    txt = re.test(txt) ? txt.replace(re, `${k}=${v}`) : (txt.trimEnd() + '\n' + `${k}=${v}\n`);
    fs.writeFileSync(ENV_HOST, txt, 'utf8');
  }
  if (pathname === '/api/admin/env-config' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ local_sync_dir: getEnvHostVar('LOCAL_SYNC_DIR'), env_writable: fs.existsSync(ENV_HOST) }));
    return;
  }
  if (pathname === '/api/admin/env-config' && method === 'PATCH') {
    const body = await readBody(req);
    if (!fs.existsSync(ENV_HOST)) { res.writeHead(503, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: '.env.host no montado' })); }
    if (typeof body.local_sync_dir === 'string' && body.local_sync_dir.trim()) setEnvHostVar('LOCAL_SYNC_DIR', body.local_sync_dir.trim());
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  if (pathname === '/api/admin/stats' && method === 'GET')
    return apiAdminStats(res);

  // Admin → Estadísticas: routes and users across the whole library
  if (pathname === '/api/admin/insights' && method === 'GET') {
    if (!requireAdmin(req, res)) return;
    const db = sqlDb();
    const n = sql => db.get(sql).then(r => Number(Object.values(r)[0]) || 0);
    const [totals, users, byActivity, byYear, imports, signups, sources] = await Promise.all([
      db.get(`SELECT CAST(COUNT(*) AS INTEGER) AS tracks, ROUND(CAST(COALESCE(SUM(distance),0) AS NUMERIC), 0) AS km,
                CAST(COALESCE(SUM(elevation_gain),0) AS BIGINT) AS gain,
                CAST(SUM(CASE WHEN visibility='public' THEN 1 ELSE 0 END) AS INTEGER) AS public,
                CAST(SUM(CASE WHEN planned THEN 1 ELSE 0 END) AS INTEGER) AS planned,
                CAST(SUM(CASE WHEN owner_id IS NULL THEN 1 ELSE 0 END) AS INTEGER) AS orphans
              FROM tracks`),
      db.all(`SELECT u.id, u.username, u.display_name, u.avatar_key, u.role, u.active,
                to_char(u.created_at, 'YYYY-MM-DD') AS created_at,
                CAST((SELECT COUNT(*) FROM tracks t WHERE t.owner_id=u.id) AS INTEGER) AS routes,
                CAST((SELECT COUNT(*) FROM tracks t WHERE t.owner_id=u.id AND t.visibility='public') AS INTEGER) AS public,
                ROUND(CAST((SELECT COALESCE(SUM(distance),0) FROM tracks t WHERE t.owner_id=u.id) AS NUMERIC), 0) AS km,
                CAST((SELECT COALESCE(SUM(elevation_gain),0) FROM tracks t WHERE t.owner_id=u.id) AS BIGINT) AS gain,
                to_char((SELECT MAX(imported_at) FROM tracks t WHERE t.owner_id=u.id), 'YYYY-MM-DD') AS last_upload,
                CAST((SELECT COUNT(*) FROM track_photos p WHERE p.owner_id=u.id) AS INTEGER) AS photos,
                CAST((SELECT COUNT(*) FROM user_lists l WHERE l.owner_id=u.id) AS INTEGER) AS lists,
                CAST((SELECT COUNT(*) FROM follows f WHERE f.followee_id=u.id) AS INTEGER) AS followers,
                CAST((SELECT COUNT(*) FROM follows f WHERE f.follower_id=u.id) AS INTEGER) AS following,
                CAST((SELECT COUNT(*) FROM track_comments c WHERE c.user_id=u.id AND c.hidden_at IS NULL) AS INTEGER) AS comments,
                CAST((SELECT COUNT(*) FROM track_ratings r WHERE r.user_id=u.id) AS INTEGER) AS ratings,
                CAST((SELECT COUNT(*) FROM track_done d WHERE d.user_id=u.id) AS INTEGER) AS done
              FROM users u ORDER BY routes DESC, u.username`),
      db.all(`SELECT COALESCE(activity, 'Sin actividad') AS label, CAST(COUNT(*) AS INTEGER) AS count,
                ROUND(CAST(COALESCE(SUM(distance),0) AS NUMERIC), 0) AS km
              FROM tracks GROUP BY 1 ORDER BY count DESC`),
      db.all(`SELECT left(date, 4) AS label, CAST(COUNT(*) AS INTEGER) AS count, ROUND(CAST(COALESCE(SUM(distance),0) AS NUMERIC), 0) AS km
              FROM tracks WHERE date ~ '^\\d{4}' GROUP BY 1 ORDER BY 1 DESC`),
      db.all(`SELECT to_char(date_trunc('month', imported_at), 'YYYY-MM') AS label, CAST(COUNT(*) AS INTEGER) AS count
              FROM tracks WHERE imported_at >= date_trunc('month', NOW()) - INTERVAL '11 months' GROUP BY 1 ORDER BY 1`),
      db.all(`SELECT to_char(date_trunc('month', created_at), 'YYYY-MM') AS label, CAST(COUNT(*) AS INTEGER) AS count
              FROM users WHERE created_at >= date_trunc('month', NOW()) - INTERVAL '11 months' GROUP BY 1 ORDER BY 1`),
      db.all(`SELECT CASE WHEN url ILIKE '%wikiloc%' THEN 'Wikiloc' WHEN url ILIKE '%garmin%' THEN 'Garmin'
                          WHEN url IS NOT NULL AND url <> '' THEN 'Otra web' ELSE 'Sin enlace' END AS label,
                CAST(COUNT(*) AS INTEGER) AS count FROM tracks GROUP BY 1 ORDER BY count DESC`),
    ]);
    const social = {
      photos: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM track_photos'),
      lists: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM user_lists'),
      comments: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM track_comments WHERE hidden_at IS NULL'),
      ratings: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM track_ratings'),
      done: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM track_done'),
      follows: await n('SELECT CAST(COUNT(*) AS INTEGER) FROM follows'),
    };
    const cfg = await gamificationConfig();
    for (const u of users) {
      u.avatar_url = u.avatar_key ? `/api/profile/avatar/${encodeURIComponent(u.avatar_key)}` : null;
      delete u.avatar_key;
      u.points = cfg.points.enabled ? (await authorPoints(db, u.id, cfg)).total : null;
    }
    // Last 12 months, with the empty ones too, so the bars read as a timeline
    const months = [];
    for (let i = 11; i >= 0; i--) { const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() - i); months.push(d.toISOString().slice(0, 7)); }
    const fill = rows => months.map(m => ({ label: m, count: (rows.find(r => r.label === m) || {}).count || 0 }));
    res.writeHead(200, J);
    return res.end(JSON.stringify({ totals: { ...totals, users: users.filter(u => u.active).length, ...social },
      users, byActivity, byYear, imports: fill(imports), signups: fill(signups), sources }));
  }
  if (pathname === '/api/admin/backup' && method === 'POST')
    return apiAdminBackup(res, req.user?.username);
  if (pathname === '/api/admin/backups' && method === 'GET')
    return apiAdminBackups(res);
  if (pathname === '/api/admin/backup-config' && method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify(readBackupConfig()));
  }
  if (pathname === '/api/admin/backup-config' && method === 'POST') {
    const body = await parseBody(req).catch(() => ({}));
    const cfg = { ...readBackupConfig(), ...body };
    writeBackupConfig(cfg);
    pruneBackups(cfg.maxKeep || 10);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (pathname === '/api/admin/vacuum' && method === 'POST')
    return apiAdminVacuum(res);
  if (pathname === '/api/admin/integrity' && method === 'GET')
    return apiAdminIntegrity(res);

  // ── Valoraciones y «la he hecho» ──────────────────────────────────
  const ratingMatch  = pathname.match(/^\/api\/tracks\/(\d+)\/rating$/);
  const doneMatch    = pathname.match(/^\/api\/tracks\/(\d+)\/done$/);

  if (ratingMatch) {
    const tid = parseInt(ratingMatch[1]);
    if (method === 'GET') {
      const agg = await sqlDb().get('SELECT rating_avg, rating_count FROM track_search WHERE id = ?', [tid]);
      const mine = req.user ? await sqlDb().get('SELECT stars FROM track_ratings WHERE track_id=? AND user_id=?', [tid, req.user.sub]) : null;
      res.writeHead(200, J); return res.end(JSON.stringify({ avg: agg?.rating_avg, count: agg?.rating_count || 0, mine: mine?.stars || null }));
    }
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    if (method === 'PUT') {
      const body = await parseBody(req);
      const stars = parseInt(body.stars);
      if (!stars || stars < 1 || stars > 5) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Puntuación 1–5' })); }
      const t = await sqlDb().get('SELECT owner_id FROM tracks WHERE id = ?', [tid]);
      if (!t) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }
      if (t.owner_id === req.user.sub) { res.writeHead(403, J); return res.end(JSON.stringify({ error: 'No puedes valorar tus propias rutas' })); }
      const isNew = !(await sqlDb().get('SELECT 1 FROM track_ratings WHERE track_id=? AND user_id=?', [tid, req.user.sub]));
      await sqlDb().run('INSERT INTO track_ratings(track_id,user_id,stars) VALUES(?,?,?) ON CONFLICT(track_id,user_id) DO UPDATE SET stars=EXCLUDED.stars', [tid, req.user.sub, stars]);
      if (isNew && t.owner_id) sqlDb().run('INSERT INTO notifications(user_id,type,actor_id,track_id) VALUES(?,?,?,?)', [t.owner_id, 'rating', req.user.sub, tid]).catch(() => {});
      const agg = await sqlDb().get('SELECT rating_avg, rating_count FROM track_search WHERE id = ?', [tid]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, avg: agg?.rating_avg, count: agg?.rating_count || 0, mine: stars }));
    }
    if (method === 'DELETE') {
      await sqlDb().run('DELETE FROM track_ratings WHERE track_id=? AND user_id=?', [tid, req.user.sub]);
      const agg = await sqlDb().get('SELECT rating_avg, rating_count FROM track_search WHERE id = ?', [tid]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, avg: agg?.rating_avg, count: agg?.rating_count || 0, mine: null }));
    }
  }

  if (doneMatch) {
    const tid = parseInt(doneMatch[1]);
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    if (method === 'GET') {
      const mine = await sqlDb().get('SELECT done_on FROM track_done WHERE track_id=? AND user_id=?', [tid, req.user.sub]);
      const agg  = await sqlDb().get('SELECT CAST(COUNT(*) AS INTEGER) AS cnt FROM track_done WHERE track_id=?', [tid]);
      res.writeHead(200, J); return res.end(JSON.stringify({ done_on: mine?.done_on || null, count: agg?.cnt || 0 }));
    }
    if (method === 'PUT') {
      const body = await parseBody(req);
      const doneOn = body.done_on || null;
      const wasNew = !(await sqlDb().get('SELECT 1 FROM track_done WHERE track_id=? AND user_id=?', [tid, req.user.sub]));
      await sqlDb().run('INSERT INTO track_done(track_id,user_id,done_on) VALUES(?,?,?) ON CONFLICT(track_id,user_id) DO UPDATE SET done_on=EXCLUDED.done_on', [tid, req.user.sub, doneOn]);
      if (wasNew) {
        const own = await sqlDb().get('SELECT owner_id FROM tracks WHERE id=?', [tid]);
        if (own?.owner_id && own.owner_id !== req.user.sub) sqlDb().run('INSERT INTO notifications(user_id,type,actor_id,track_id) VALUES(?,?,?,?)', [own.owner_id, 'done', req.user.sub, tid]).catch(() => {});
      }
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, done: true }));
    }
    if (method === 'DELETE') {
      await sqlDb().run('DELETE FROM track_done WHERE track_id=? AND user_id=?', [tid, req.user.sub]);
      res.writeHead(200, J); return res.end(JSON.stringify({ ok: true, done: false }));
    }
  }

  // ── Notificaciones ────────────────────────────────────────────────
  if (pathname === '/api/notifications') {
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    if (method === 'GET') {
      const rows = await sqlDb().all(
        `SELECT n.id, n.type, n.created_at, n.read_at, n.track_id, n.comment_id,
                u.username AS actor_username, u.display_name AS actor_display_name, u.avatar_key AS actor_avatar_key,
                t.name AS track_name
         FROM notifications n
         LEFT JOIN users u ON u.id = n.actor_id
         LEFT JOIN tracks t ON t.id = n.track_id
         WHERE n.user_id = ?
         ORDER BY n.created_at DESC LIMIT 40`, [req.user.sub]);
      const unread = rows.filter(r => !r.read_at).length;
      rows.forEach(r => { r.actor_avatar_url = r.actor_avatar_key ? `/api/profile/avatar/${encodeURIComponent(r.actor_avatar_key)}` : null; delete r.actor_avatar_key; });
      res.writeHead(200, J); return res.end(JSON.stringify({ unread, rows }));
    }
  }
  if (pathname === '/api/notifications/read' && method === 'POST') {
    if (!req.user) { res.writeHead(401, J); return res.end(JSON.stringify({ error: 'Requiere sesión' })); }
    const ndb = sqlDb();
    await ndb.run(`UPDATE notifications SET read_at = ${ndb.NOW} WHERE user_id = ? AND read_at IS NULL`, [req.user.sub]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  // ── Feed de actividad ──────────────────────────────────────────────
  // GET /api/feed?cursor=<iso-date>  → actividad de quienes sigo
  if (pathname === '/api/feed' && method === 'GET') {
    if (!requireAuth(req, res)) return;
    const cursor = searchParams.get('cursor');
    const limit = 30;
    const cursorClause = cursor ? 'AND n.created_at < ?' : '';
    const params = cursor ? [req.user.sub, cursor, limit] : [req.user.sub, limit];
    const rows = await sqlDb().all(
      `SELECT n.id, n.type, n.created_at, n.track_id, n.comment_id,
              actor.id AS actor_id, actor.username AS actor_username, actor.display_name AS actor_display_name,
              actor.avatar_key AS actor_avatar_key,
              t.name AS track_name
       FROM notifications n
       LEFT JOIN users actor ON actor.id = n.actor_id
       LEFT JOIN tracks t ON t.id = n.track_id
       WHERE n.user_id = ? ${cursorClause}
       ORDER BY n.created_at DESC LIMIT ?`, params);
    const nextCursor = rows.length === limit ? rows[rows.length - 1].created_at : null;
    rows.forEach(r => { r.actor_avatar_url = r.actor_avatar_key ? `/api/profile/avatar/${encodeURIComponent(r.actor_avatar_key)}` : null; delete r.actor_avatar_key; });
    res.writeHead(200, J); return res.end(JSON.stringify({ rows, nextCursor }));
  }

  // ── Moderación ────────────────────────────────────────────────────
  // GET /api/admin/reports?status=open&page=1
  if (pathname === '/api/admin/reports' && method === 'GET') {
    const sp = new URL(req.url, 'http://x').searchParams;
    const status = sp.get('status') || 'open';
    const page = Math.max(1, parseInt(sp.get('page') || '1'));
    const size = 50;
    const db = sqlDb();
    const where = status === 'all' ? '' : 'WHERE r.status = ?';
    const params = status === 'all' ? [] : [status];
    const total = (await db.get(`SELECT CAST(COUNT(*) AS INTEGER) AS n FROM reports r ${where}`, params)).n;
    const rows = await db.all(
      `SELECT r.*, reporter.username AS reporter_name, resolver.username AS resolved_by_name
       FROM reports r
       LEFT JOIN users reporter ON reporter.id = r.reporter_id
       LEFT JOIN users resolver ON resolver.id = r.resolved_by
       ${where} ORDER BY r.created_at DESC LIMIT ? OFFSET ?`,
      [...params, size, (page - 1) * size]);
    res.writeHead(200, J); return res.end(JSON.stringify({ total, page, size, rows }));
  }

  // POST /api/admin/reports/:id/resolve  { action, note? }
  const reportResolveMatch = pathname.match(/^\/api\/admin\/reports\/(\d+)\/resolve$/);
  if (reportResolveMatch && method === 'POST') {
    const rid = parseInt(reportResolveMatch[1]);
    const { action, note } = await parseBody(req);
    const validActions = ['hide', 'delete', 'warn', 'deactivate', 'none', 'dismiss'];
    if (!validActions.includes(action)) { res.writeHead(400, J); return res.end(JSON.stringify({ error: 'Acción no válida' })); }
    const db = sqlDb();
    const report = await db.get('SELECT * FROM reports WHERE id = ?', [rid]);
    if (!report) { res.writeHead(404, J); return res.end(JSON.stringify({ error: 'No encontrado' })); }

    if (action === 'hide' || action === 'delete') {
      if (report.kind === 'track') {
        if (action === 'hide') await db.run("UPDATE tracks SET visibility='private' WHERE id=?", [report.target_id]);
        else await db.run('DELETE FROM tracks WHERE id=?', [report.target_id]);
      } else if (report.kind === 'photo') {
        if (action === 'delete') await db.run('DELETE FROM track_photos WHERE id=?', [report.target_id]);
      } else if (report.kind === 'comment') {
        if (action === 'delete') await db.run('DELETE FROM track_comments WHERE id=?', [report.target_id]);
      }
    } else if (action === 'deactivate') {
      if (report.kind === 'user') await db.run("UPDATE users SET active=false WHERE id=?", [report.target_id]);
    }

    await db.run(
      `UPDATE reports SET status=?, action=?, note=?, resolved_by=?, resolved_at=NOW()
       WHERE id=?`,
      [action === 'dismiss' ? 'dismissed' : 'resolved', action, note || null, req.user.sub, rid]);
    res.writeHead(200, J); return res.end(JSON.stringify({ ok: true }));
  }

  const restoreMatch = pathname.match(/^\/api\/admin\/restore\/(.+)$/);
  if (restoreMatch && method === 'POST')
    return apiAdminRestore(res, decodeURIComponent(restoreMatch[1]));

  const delBackupMatch = pathname.match(/^\/api\/admin\/backups\/(.+)$/);
  if (delBackupMatch && method === 'DELETE')
    return apiAdminDeleteBackup(res, decodeURIComponent(delBackupMatch[1]));

  if (pathname === '/editor' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'editor.html'), req);

  if (pathname === '/config' && method === 'GET') {
    const qs = new URL(req.url, 'http://x').search;
    res.writeHead(302, { Location: `/admin${qs}#${/wl-/.test(qs) ? 'params' : 'activities'}` });
    return res.end();
  }

  if (pathname === '/track' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'track.html'), req);

  if (pathname === '/visor2' && method === 'GET') { res.writeHead(302, { Location: '/' }); return res.end(); }   // the server-fed visor is now the main one
  if (pathname === '/trazar' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'trazar.html'), req);
  if (pathname === '/compare' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'compare.html'), req);
  if (pathname === '/subir' && method === 'GET')
    return serveStatic(res, path.join(ROOT, 'subir.html'), req);

  if (pathname === '/api/export/folders' && method === 'POST') {
    const body = await parseBody(req).catch(() => ({}));
    const dest = typeof body.dest === 'string' ? body.dest.trim() : '';
    if (!dest) { res.writeHead(400, { 'Content-Type': 'application/json' }); return res.end(JSON.stringify({ error: 'Falta el destino' })); }
    const args = ['--dest', dest];
    if (Array.isArray(body.ids) && body.ids.length) args.push('--ids', body.ids.map(Number).filter(Boolean).join(','));
    return apiRunScript(res, path.join(ROOT, 'scripts', 'export-folders.js'), args, req.user);
  }

  if (pathname === '/api/db/extract-urls' && method === 'POST') {
    const force = searchParams.get('force') === '1';
    return apiRunScript(res, path.join(ROOT,'scripts','extract-urls.js'), force ? ['--force'] : [], req.user);
  }

  if (pathname === '/api/fs/dirs' && method === 'GET') {
    const reqPath = searchParams.get('path') || ROOT;
    try {
      const abs = path.resolve(reqPath);
      const entries = fs.readdirSync(abs, { withFileTypes: true });
      const dirs = entries
        .filter(e => e.isDirectory() && !e.name.startsWith('.'))
        .map(e => ({ name: e.name, path: path.join(abs, e.name) }))
        .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
      const files = entries
        .filter(e => e.isFile() && e.name.toLowerCase().endsWith('.gpx'))
        .map(e => ({ name: e.name }))
        .sort((a, b) => a.name.localeCompare(b.name, 'es', { sensitivity: 'base' }));
      const parentAbs = path.dirname(abs);
      const parent = parentAbs !== abs ? parentAbs : null;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ current: abs, parent, dirs, files }));
    } catch(e) {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: e.message }));
    }
    return;
  }

  if (pathname === '/api/open-folder' && method === 'GET') {
    const rel = searchParams.get('path') || '';
    const abs = path.normalize(path.join(ROOT, rel));
    const folder = path.dirname(abs);
    if (!folder.startsWith(path.join(ROOT, 'TracksGps'))) {
      res.writeHead(403); res.end('Forbidden'); return;
    }
    const { spawn } = require('child_process');
    spawn('explorer.exe', [folder], { detached: true, stdio: 'ignore' }).unref();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true }));
    return;
  }

  // Static files: only the front end (never .env, data/, settings or server code)
  let filePath = path.normalize(path.join(ROOT, pathname === '/' ? 'index.html' : decodeURIComponent(pathname)));
  if (!filePath.startsWith(ROOT + path.sep) || !isPublicFile(path.relative(ROOT, filePath).split(path.sep).join('/'))) {
    res.writeHead(404); res.end('Not found'); return;
  }
  serveStatic(res, filePath, req);
}

// Any error a route lets through is logged with its context (Admin → Logs → Ver detalle) and answered with
// a 500, instead of crashing the process and leaving only a line in the container output
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch(e => {
    let pathname = req.url; try { pathname = new URL(req.url, 'http://x').pathname; } catch {}
    console.error(`[error] ${req.method} ${pathname}:`, e);
    appendLog('error', 'http', `${req.method} ${pathname}: ${e.message}`, { error: e, user: req.user?.username || null });
    if (!res.headersSent) { res.writeHead(500, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ error: 'Error interno del servidor' })); }
    else { try { res.end(); } catch {} }
  });
});

// HOST=0.0.0.0 in the container; locally only loopback.
const HOST = process.env.HOST || '127.0.0.1';
if (!process.env.HOST) {
  // Browsers resolve "localhost" to ::1 first; without an IPv6 listener every connection waits for the fallback.
  const server6 = http.createServer((req, res) => server.emit('request', req, res));
  server6.on('error', () => {});
  server6.listen(PORT, '::1');
}

// Last resort: errors outside any request (timers, fire-and-forget promises) also reach Admin → Logs
process.on('unhandledRejection', e => {
  console.error('[unhandledRejection]', e);
  appendLog('error', 'server', `Promesa rechazada sin capturar: ${e && e.message || e}`, { error: e instanceof Error ? e : new Error(String(e)) });
});
process.on('uncaughtException', e => {
  console.error('[uncaughtException]', e);
  appendLog('error', 'server', `Excepción no capturada, el servidor se reinicia: ${e.message}`, { error: e });
  process.exit(1);   // the process state can't be trusted any more; Docker restarts it
});

// docker stop sends SIGTERM: close the database pool and the store cleanly
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.once(sig, () => {
    server.close();
    Promise.allSettled([worker ? worker.stop() : null, boss ? boss.stop() : null]).then(() => Promise.allSettled([repo.close(), blob.close()])).finally(() => process.exit(0));
    setTimeout(() => process.exit(0), 3000).unref();
  });
}

// Run schema migrations then start pg-boss before serving
const ready = (async () => {
  await require('./repo/pg-migrate').migrate(repo.pool, console.log);
  boss = await startBoss();
})();
ready.catch(e => { console.error('✗ Arranque: ' + e.message); process.exit(1); });

ready.then(() => server.listen(PORT, HOST, () => {
  if (worker) { worker.start(); console.log(`  Worker integrado: ${worker.id}`); }
  const url = `http://localhost:${PORT}`;
  console.log(`\n  GPX Library  →  ${url}\n`);
  appendLog('info', 'server', `Servidor iniciado en puerto ${PORT}`);
  const { exec } = require('child_process');
  const open = process.platform === 'win32' ? `start ${url}` : `open ${url}`;
  if (!process.env.NO_OPEN) exec(open);
  // Daily auto-backup on startup if none exists for today
  setImmediate(async () => {
    try {
      const today = new Date().toISOString().slice(0, 10);
      fs.mkdirSync(BACKUPS_DIR, { recursive: true });
      const hasTodayBackup = listBackupFiles().some(f => f.name.includes(today));
      if (!hasTodayBackup) {
        console.log('  Auto-backup diario...');
        const gz  = await createBackupFile();
        const cfg = readBackupConfig();
        pruneBackups(cfg.maxKeep || 10);
        console.log(`  ✓ Auto-backup: ${path.basename(gz)}`);
        appendLog('info', 'backup', `Copia automática creada: ${path.basename(gz)}`, { size: fs.statSync(gz).size });
      }
    } catch (e) {
      console.error('  ✗ Auto-backup:', e.message);
      appendLog('error', 'backup', 'Copia automática fallida', { error: e });
    }
  });
  // Used or expired password reset links are of no use after a day
  const pruneResets = () => sqlDb().run("DELETE FROM password_resets WHERE expires_at < NOW() - INTERVAL '1 day'").catch(() => {});
  setTimeout(pruneResets, 60e3);
  setInterval(pruneResets, 24 * 3600e3).unref();
}));
