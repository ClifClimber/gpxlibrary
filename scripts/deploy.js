'use strict';
// Deploys this working copy to the local Docker Desktop, keeping the data:
//   1. starts Docker Desktop if needed and checks .env
//   2. dumps the whole database to data/backups/deploy/ (pg_dump, custom format)
//   3. builds the image; the one in use is kept as gpxlibrary-app:previa
//   4. recreates the containers and checks health, version and number of routes
//   5. if something fails, goes back to the previous image (the database is never restored automatically)
//   node scripts/deploy.js [--pull] [--force]   deploy (--pull: fast-forward to origin/main first; --force: even with jobs running)
//   node scripts/deploy.js --check              only show what is running and what would be deployed
//   node scripts/deploy.js --rollback           go back to gpxlibrary-app:previa
//   node scripts/deploy.js --first              first installation (no data yet): also sets up the GPX store
const fs = require('fs');
const path = require('path');
const { spawnSync, spawn } = require('child_process');
const { dockerBin, dockerEnv } = require('./docker');

const ROOT = path.join(__dirname, '..');
const BACKUPS = path.join(ROOT, 'data', 'backups', 'deploy');
const KEEP_BACKUPS = 5;
const IMAGE = 'gpxlibrary-app:local', PREVIOUS = 'gpxlibrary-app:previa', CURRENT = 'gpxlibrary-app:en-uso';
const APP = 'gpxlibrary-app', DB = 'gpxlibrary-db';
const REQUIRED_ENV = ['PG_PASSWORD', 'DATABASE_URL'];
const STORE_ENV = ['GARAGE_RPC_SECRET', 'GARAGE_ADMIN_TOKEN', 'S3_BUCKET', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'];
const FLAGS = ['--pull', '--force', '--check', '--rollback', '--first'];

const args = process.argv.slice(2);
const has = f => args.includes(f);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const step = t => console.log(`\n── ${t}`);

function run(bin, a, { check = true, show = false, env } = {}) {
  const r = spawnSync(bin, a, { cwd: ROOT, encoding: 'utf8', env, stdio: show ? 'inherit' : 'pipe', maxBuffer: 64 * 1024 * 1024 });
  const out = (r.stdout || '').trim();
  if (check && (r.error || r.status !== 0))
    throw new Error(`${path.basename(bin)} ${a.slice(0, 3).join(' ')}: ${r.error ? r.error.message : (r.stderr || '').trim() || `código ${r.status}`}`);
  return { ok: !r.error && r.status === 0, out };
}
const docker = (a, o) => run(dockerBin(), a, { env: dockerEnv(), ...o });
const compose = (a, o) => docker(['compose', ...a], o);
const git = (a, o) => run('git', a, o);

// The container knows its own user and database, so nothing here depends on how .env is quoted
const psql = sql => docker(['exec', DB, 'sh', '-c', 'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atc "$1"', 'sh', sql]).out;
const hasTable = t => psql(`SELECT to_regclass('public.${t}') IS NOT NULL`) === 't';
const countRoutes = () => (hasTable('tracks') ? Number(psql('SELECT count(*) FROM tracks')) : null);
const imageId = ref => docker(['image', 'inspect', '-f', '{{.Id}}', ref], { check: false }).out || null;
const appVersion = () => docker(['exec', APP, 'node', '-p', "require('./package.json').version"], { check: false }).out || null;
const localVersion = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

async function ensureDocker() {
  if (docker(['info'], { check: false }).ok) return;
  const exe = process.platform === 'win32' && path.isAbsolute(dockerBin())
    ? path.join(path.dirname(dockerBin()), '..', '..', 'Docker Desktop.exe') : null;
  if (!exe || !fs.existsSync(exe)) throw new Error('Docker no responde. Arranca Docker Desktop y vuelve a intentarlo.');
  console.log('… arrancando Docker Desktop');
  spawn(exe, [], { detached: true, stdio: 'ignore' }).unref();
  for (let i = 0; i < 60; i++) {
    await sleep(3000);
    if (docker(['info'], { check: false }).ok) return;
  }
  throw new Error('Docker Desktop no ha respondido en 3 minutos.');
}

function checkEnv() {
  const file = path.join(ROOT, '.env');
  if (!fs.existsSync(file)) throw new Error('Falta .env. Copia .env.example a .env y ajusta PG_PASSWORD y DATABASE_URL.');
  const text = fs.readFileSync(file, 'utf8');
  // With --first, storage-setup.js writes the store keys
  const missing = [...REQUIRED_ENV, ...(has('--first') ? [] : STORE_ENV)].filter(k => !new RegExp(`^\\s*${k}\\s*=\\s*\\S`, 'm').test(text));
  if (missing.length) throw new Error(`Faltan valores en .env: ${missing.join(', ')}`);
}

function gitSummary() {
  if (!git(['rev-parse', '--git-dir'], { check: false }).ok) return;
  if (!git(['fetch', '-q', 'origin', 'main'], { check: false }).ok) console.log('⚠ No se ha podido consultar GitHub');
  if (has('--pull') && !has('--check')) git(['merge', '--ff-only', 'origin/main'], { show: true });
  console.log(`Código: v${localVersion()}, ${git(['log', '-1', '--format=%h %s']).out} (${git(['branch', '--show-current'], { check: false }).out || 'sin rama'})`);
  if (git(['status', '--porcelain']).out) console.log('⚠ Hay cambios sin commit: también se despliegan');
  const behind = Number(git(['rev-list', '--count', 'HEAD..origin/main'], { check: false }).out);
  if (behind) console.log(`⚠ Faltan ${behind} commits de origin/main (--pull los trae)`);
}

function backup() {
  fs.mkdirSync(BACKUPS, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
  const file = path.join(BACKUPS, `antes-de-desplegar-${stamp}.dump`), tmp = file + '.partial';
  const fd = fs.openSync(tmp, 'w');
  let r;
  try {
    r = spawnSync(dockerBin(), ['exec', DB, 'sh', '-c', 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc'], { cwd: ROOT, env: dockerEnv(), stdio: ['ignore', fd, 'pipe'] });
  } finally { fs.closeSync(fd); }
  const head = Buffer.alloc(5), rd = fs.openSync(tmp, 'r');
  fs.readSync(rd, head, 0, 5, 0); fs.closeSync(rd);
  if (r.error || r.status !== 0 || head.toString() !== 'PGDMP') {
    fs.unlinkSync(tmp);
    throw new Error(`La copia de la base de datos ha fallado: ${r.error ? r.error.message : String(r.stderr).trim()}`);
  }
  fs.renameSync(tmp, file);
  console.log(`✓ ${path.relative(ROOT, file)} (${(fs.statSync(file).size / 1048576).toFixed(1)} MB)`);
  // Only the dumps this script makes are pruned
  const old = fs.readdirSync(BACKUPS).filter(f => /^antes-de-desplegar-.*\.dump$/.test(f)).sort().slice(0, -KEEP_BACKUPS);
  for (const f of old) fs.unlinkSync(path.join(BACKUPS, f));
  return file;
}

const recreate = () => compose(['up', '-d', '--no-build'], { show: true });

// Healthy over HTTP, worker running and no routes lost
async function verify(routes) {
  const url = `http://${compose(['port', 'app', '8080']).out}`;
  // Restarts are compared with this first reading: a container that was not recreated may carry old ones
  const read = id => docker(['inspect', '-f', '{{.State.Status}} {{.RestartCount}}', id]).out.split(' ');
  const workers = compose(['ps', '-aq', 'worker']).out.split(/\s+/).filter(Boolean);
  if (!workers.length) throw new Error('El worker no está en marcha');
  const containers = [APP, ...workers].map(id => ({ id, restarts: Number(read(id)[1]) }));
  let ok = false;
  for (let i = 0; i < 60 && !ok; i++) {
    ok = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(4000) }).then(r => r.ok, () => false);
    if (!ok) await sleep(2000);
  }
  if (!ok) throw new Error('La aplicación no responde en /api/health');
  await sleep(8000);   // a worker that crashes at startup keeps restarting meanwhile
  for (const c of containers) {
    const [status, restarts] = read(c.id);
    if (status !== 'running' || Number(restarts) > c.restarts) throw new Error(`${c.id === APP ? 'La aplicación' : 'El worker'} se reinicia o está parado (${status})`);
  }
  const now = countRoutes();
  if (routes != null && !(now >= routes)) throw new Error(`Había ${routes} rutas y ahora hay ${now}`);
  console.log(`✓ v${appVersion()} en ${url.replace('127.0.0.1', 'localhost')} con ${now} rutas`);
}

async function goBack(image, routes) {
  docker(['tag', image, IMAGE]);
  recreate();
  await verify(routes);
}

async function rollback() {
  const prev = imageId(PREVIOUS);
  if (!prev) throw new Error(`No hay imagen anterior (${PREVIOUS})`);
  if (docker(['inspect', '-f', '{{.Image}}', APP], { check: false }).out === prev) return console.log('La imagen anterior ya es la que está en marcha.');
  step('Volviendo a la imagen anterior');
  compose(['up', '-d', '--no-recreate', '--wait', 'db']);
  await goBack(prev, countRoutes());
}

async function main() {
  const unknown = args.filter(a => !FLAGS.includes(a));
  if (unknown.length) throw new Error(`Opción desconocida: ${unknown.join(' ')}. Opciones: ${FLAGS.join(' ')}`);
  step('Comprobaciones');
  await ensureDocker();
  checkEnv();
  if (has('--check')) {
    gitSummary();
    console.log(`En marcha: ${appVersion() ? `v${appVersion()}` : 'la aplicación no está arrancada'}`);
    if (docker(['inspect', '-f', '{{.State.Status}}', DB], { check: false }).out === 'running') console.log(`Rutas en la base de datos: ${countRoutes() ?? 'ninguna (base vacía)'}`);
    console.log(`Imagen anterior para volver atrás: ${imageId(PREVIOUS) ? 'sí' : 'no'}`);
    return compose(['ps', '-a'], { show: true });
  }
  if (has('--rollback')) return rollback();
  gitSummary();

  compose(['up', '-d', '--no-recreate', '--wait', 'db']);
  const routes = countRoutes();
  if (routes == null && !has('--first'))
    throw new Error('La base de datos está vacía. Si es la primera instalación, usa --first; si no, revisa los volúmenes de Docker antes de seguir.');
  if (routes != null && !has('--force') && hasTable('jobs')) {
    const n = Number(psql("SELECT count(*) FROM jobs WHERE status IN ('running','cancelling')"));
    if (n) throw new Error(`Hay ${n} trabajos en marcha. Espera a que acaben (Admin → Trabajos) o usa --force.`);
  }

  let dump = null;
  if (routes != null) {
    step(`Copia de la base de datos (${routes} rutas)`);
    dump = backup();
  } else {
    step('Almacén de GPX');
    run(process.execPath, [path.join(__dirname, 'storage-setup.js')], { show: true });
  }

  step('Construyendo la imagen');
  // The image in use gets a tag before the build takes over `local`
  const before = docker(['inspect', '-f', '{{.Image}}', APP], { check: false }).out || null;
  if (before) docker(['tag', before, CURRENT]);
  // Without attestations the same code gives the same image id, so `previa` is only replaced by a real change
  compose(['build', 'app'], { show: true, env: { ...dockerEnv(), BUILDX_NO_DEFAULT_ATTESTATIONS: '1' } });
  const image = imageId(IMAGE);

  step('Arrancando');
  try {
    recreate();
    await verify(routes);
  } catch (e) {
    console.error(`✗ ${e.message}`);
    compose(['logs', '--tail', '40', 'app', 'worker'], { show: true, check: false });
    if (!before || before === image) throw new Error('El despliegue ha fallado y no hay otra imagen a la que volver.');
    step('Volviendo a la versión que había');
    await goBack(before, routes);
    throw new Error(`El despliegue ha fallado; sigue en marcha la versión que había.${dump ? ` Copia previa: ${path.relative(ROOT, dump)}` : ''}`);
  }
  if (before && before !== image) docker(['tag', before, PREVIOUS]);
  if (before) docker(['rmi', CURRENT], { check: false });
  console.log('\n✓ Despliegue terminado');
}

main().catch(e => { console.error(`\n✗ ${e.message}`); process.exit(1); });
