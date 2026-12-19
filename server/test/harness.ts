// Starts the real server on a throw-away database / uploads folder and hands
// out a signed-in admin session — the tests talk to it over HTTP like the app.
import { spawn, ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import jwt from 'jsonwebtoken';

const require = createRequire(import.meta.url);
const serverDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SECRET = 'test-secret';

export interface TestServer {
  url: string;
  dir: string;
  dbFile: string;
  engine: string;
  get(p: string): Promise<Response>;
  json(p: string): Promise<any>;
  send(method: string, p: string, body?: any, headers?: Record<string, string>): Promise<Response>;
  kill(signal?: NodeJS.Signals): Promise<void>;
  start(): Promise<void>;
  /** Stops the server, runs these statements on its database file, starts it again */
  sql(statements: Array<[string, any[]?]>): Promise<void>;
}

/** Runs statements straight on the database file (server stopped). */
async function runSql(dbFile: string, statements: Array<[string, any[]?]>): Promise<void> {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();
  const buf = fs.readFileSync(dbFile);
  if (buf[18] === 2) { buf[18] = 1; buf[19] = 1; }
  const d = new SQL.Database(buf);
  for (const [q, params] of statements) d.run(q, params || []);
  fs.writeFileSync(dbFile, Buffer.from(d.export()));
  for (const f of [dbFile + '-wal', dbFile + '-shm']) { try { fs.unlinkSync(f); } catch {} }
}

// Exchange rates the tests rely on (saved rates are used before any service is asked)
const TEST_RATES: Array<[string, string, number]> = [
  ['USD', '2026-01-10', 0.9], ['USD', '2026-02-01', 0.92], ['USD', '2026-02-03', 0.92], ['USD', '2026-03-01', 0.95],
];

/** Inserts a session row for user 1 straight into the database file (server stopped). */
async function addSession(dbFile: string): Promise<string> {
  const initSqlJs = require('sql.js');
  const SQL = await initSqlJs();
  const buf = fs.readFileSync(dbFile);
  if (buf[18] === 2) { buf[18] = 1; buf[19] = 1; }
  const d = new SQL.Database(buf);
  const now = Date.now();
  const iso = (t: number) => new Date(t).toISOString();
  d.run(`INSERT OR REPLACE INTO user_sessions (id, user_id, created_at, last_seen_at, idle_expires_at, expires_at)
         VALUES ('test-sid', 1, ?, ?, ?, ?)`, [iso(now), iso(now), iso(now + 864e5), iso(now + 864e5)]);
  fs.writeFileSync(dbFile, Buffer.from(d.export()));
  for (const f of [dbFile + '-wal', dbFile + '-shm']) { try { fs.unlinkSync(f); } catch {} }
  const user = d.exec('SELECT username, role FROM users WHERE id = 1')[0]?.values[0] || ['admin', 'admin'];
  return jwt.sign({ userId: 1, username: user[0], role: user[1], sid: 'test-sid' }, SECRET, { algorithm: 'HS256' });
}

let nextPort = 4100 + Math.floor(Math.random() * 500);

export async function startServer(engine: 'native' | 'sqljs' = 'native'): Promise<TestServer> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-test-'));
  const dbFile = path.join(dir, 'data', 'erp.db');
  const port = nextPort++;
  let child: ChildProcess | null = null;
  let token = '';
  let log = '';

  const env = {
    ...process.env,
    DB_PATH: dbFile, UPLOADS_PATH: path.join(dir, 'uploads'), BACKUPS_PATH: path.join(dir, 'backups'),
    JWT_SECRET: SECRET, PORT: String(port), NODE_ENV: 'test',
    DB_ENGINE: engine === 'sqljs' ? 'sqljs' : '',
    ANTHROPIC_API_KEY: '', RESEND_API_KEY: '', IMAP_HOST: '', SERVICE_API_KEY: 'test-service-key',
  };

  const s: TestServer = {
    url: `http://127.0.0.1:${port}`, dir, dbFile, engine,
    async start() {
      log = '';
      child = spawn(process.execPath, ['--import', 'tsx', 'src/index.ts'], { cwd: serverDir, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
      child.stdout!.on('data', d => { log += d; });
      child.stderr!.on('data', d => { log += d; });
      const until = Date.now() + 60_000;
      while (Date.now() < until) {
        if (child.exitCode !== null) throw new Error('server exited:\n' + log.slice(-3000));
        try { if ((await fetch(s.url + '/api/ping')).ok) return; } catch { /* not up yet */ }
        await new Promise(r => setTimeout(r, 250));
      }
      throw new Error('server did not start:\n' + log.slice(-3000));
    },
    async kill(signal = 'SIGTERM') {
      if (!child || child.exitCode !== null) return;
      const c = child;
      const exited = new Promise<void>(r => c.once('exit', () => r()));
      try { process.kill(-c.pid!, signal); } catch { c.kill(signal); }
      await exited;
    },
    async sql(statements) {
      await s.kill();
      await runSql(dbFile, statements);
      await s.start();
    },
    get: (p) => fetch(s.url + p, { headers: { Cookie: `erp_session=${token}` } }),
    async json(p) {
      const r = await s.get(p);
      if (!r.ok) throw new Error(`GET ${p} → ${r.status} ${await r.text()}`);
      return r.json();
    },
    send: (method, p, body, headers = {}) => fetch(s.url + p, {
      method,
      headers: { Cookie: `erp_session=${token}`, 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json', ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
  };

  // First start creates the schema and the first admin; then a session is added
  await s.start();
  await s.kill();
  token = await addSession(dbFile);
  await runSql(dbFile, TEST_RATES.map(([c, d, r]) => [`INSERT OR REPLACE INTO fx_rates (currency, date, rate) VALUES (?, ?, ?)`, [c, d, r]]));
  await s.start();
  return s;
}

export async function stopServer(s: TestServer) {
  await s.kill();
  fs.rmSync(s.dir, { recursive: true, force: true });
}
