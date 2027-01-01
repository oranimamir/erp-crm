import initSqlJs from 'sql.js';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { createRequire } from 'module';
import { normalizeLayout } from './lib/invoiceLayout.js';
import { layoutSeedFor } from './lib/invoiceLayoutSeeds.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dbPath = process.env.DB_PATH || path.join(__dirname, '..', 'data', 'erp.db');
const uploadsPathResolved = process.env.UPLOADS_PATH || path.join(__dirname, '..', 'uploads');
const backupsPathResolved  = process.env.BACKUPS_PATH || path.join(__dirname, '..', 'backups');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });

// Heuristic: a Railway/Fly/Render persistent volume is mounted at an absolute path
// like /data, /mnt/data, /var/lib/data — i.e. NOT inside the app source tree. If
// DB_PATH wasn't set, our fallback writes to server/data which is inside the
// container's app dir and therefore wiped on every redeploy.
function looksEphemeral(p: string): boolean {
  if (process.env.DB_PATH) return false; // user explicitly chose this path
  // Default fallback (server/data) — almost certainly inside the app build dir
  return true;
}

export function logStorageBanner(): void {
  const ephemeral = looksEphemeral(dbPath);
  const lines: string[] = [];
  lines.push('═══════════════════════════════════════════════════════════════════');
  lines.push('[storage] Persistence paths:');
  lines.push(`[storage]   DB_PATH      = ${dbPath}${process.env.DB_PATH ? '' : ' (default, no env override)'}`);
  lines.push(`[storage]   UPLOADS_PATH = ${uploadsPathResolved}${process.env.UPLOADS_PATH ? '' : ' (default, no env override)'}`);
  lines.push(`[storage]   BACKUPS_PATH = ${backupsPathResolved}${process.env.BACKUPS_PATH ? '' : ' (default, no env override)'}`);
  try {
    if (fs.existsSync(dbPath)) {
      const stat = fs.statSync(dbPath);
      lines.push(`[storage]   DB file size = ${stat.size} bytes, last modified ${stat.mtime.toISOString()}`);
    } else {
      lines.push(`[storage]   DB file does NOT exist yet at ${dbPath}`);
    }
  } catch {}
  if (ephemeral) {
    lines.push('[storage] ⚠️  WARNING: DB_PATH is not set. Falling back to a path inside the app');
    lines.push('[storage]    directory, which is EPHEMERAL on Railway/Fly/Render and will be wiped');
    lines.push('[storage]    on every redeploy. Attach a persistent volume and set:');
    lines.push('[storage]       DB_PATH=/data/erp.db');
    lines.push('[storage]       UPLOADS_PATH=/data/uploads');
    lines.push('[storage]       BACKUPS_PATH=/data/backups');
  }
  lines.push('═══════════════════════════════════════════════════════════════════');
  for (const l of lines) console.log(l);
}

export function getStorageInfo() {
  const dbExists = fs.existsSync(dbPath);
  const dbStat = dbExists ? fs.statSync(dbPath) : null;
  return {
    db_path: dbPath,
    db_path_from_env: !!process.env.DB_PATH,
    db_file_exists: dbExists,
    db_file_size: dbStat?.size ?? 0,
    db_file_modified: dbStat?.mtime?.toISOString() ?? null,
    db_engine: db.engine,
    continuous_backup: process.env.LITESTREAM_ACTIVE ? { bucket: process.env.LITESTREAM_BUCKET || '', path: process.env.LITESTREAM_PATH || '' } : null,
    uploads_path: uploadsPathResolved,
    uploads_path_from_env: !!process.env.UPLOADS_PATH,
    backups_path: backupsPathResolved,
    backups_path_from_env: !!process.env.BACKUPS_PATH,
    looks_ephemeral: looksEphemeral(dbPath),
  };
}

// ── Database engine ─────────────────────────────────────────────────────────
// better-sqlite3 (a real SQLite file, WAL journal): every write is on disk the
// moment it is committed — nothing waits for a save, a crash loses nothing.
// sql.js (the whole database in memory, written out as one file ~100 ms after a
// change) is the fallback, used only when the native module can't be loaded
// (it is an optional dependency, so a failed native install never breaks the build).
// Both sit behind the same better-sqlite3-like API: db.prepare(sql).run/get/all,
// db.exec, db.transaction. `DB_ENGINE=sqljs` forces the fallback.

const require = createRequire(import.meta.url);

/** sql.js's message for a value SQLite can't store — index.ts turns it into a 400. */
const UNBINDABLE = 'tried to bind a value of an unknown type';

/** What sql.js accepted, made acceptable to better-sqlite3 (true → 1, undefined → NULL…). */
function bindable(v: any): any {
  if (v === undefined || v === null) return null;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'bigint') return v;
  if (t === 'boolean') return v ? 1 : 0;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof Uint8Array) return Buffer.from(v.buffer, v.byteOffset, v.byteLength);
  throw new Error(UNBINDABLE);
}

function quarantine(file: string) {
  const stamp = Date.now();
  for (const f of [file, file + '-wal', file + '-shm']) {
    try { if (fs.existsSync(f)) fs.renameSync(f, f + '.unreadable.' + stamp); } catch { /* left in place */ }
  }
  return file + '.unreadable.' + stamp;
}

class DatabaseWrapper {
  private sqlDb!: any;            // sql.js handle (fallback engine)
  private native: any = null;     // better-sqlite3 handle
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private stmts = new Map<string, any>();
  private paddedWarned = new Set<string>();

  /** 'better-sqlite3' | 'sql.js' */
  get engine(): string { return this.native ? 'better-sqlite3' : 'sql.js'; }

  async init() {
    if (process.env.DB_ENGINE !== 'sqljs') {
      let Better: any = null;
      try { Better = require('better-sqlite3'); }
      catch (err: any) { console.warn(`[db] better-sqlite3 not available (${err?.message || err}) — using sql.js`); }
      if (Better && this.openNative(Better)) return;
    }
    await this.initSqlJs();
  }

  /** The backup files next to the database, newest first. */
  private backupFiles(): string[] {
    try {
      const dir = path.dirname(dbPath);
      const base = path.basename(dbPath, '.db');
      return fs.readdirSync(dir)
        .filter((f: string) => f.startsWith(base + '_backup_') && f.endsWith('.db'))
        .sort().reverse().map(f => path.join(dir, f));
    } catch { return []; }
  }

  private openNative(Better: any): boolean {
    const tryOpen = (file: string): any => {
      const h = new Better(file);
      try {
        const status = h.pragma('integrity_check', { simple: true });
        if (status !== 'ok') throw new Error(`integrity check: ${status}`);
        return h;
      } catch (e) { try { h.close(); } catch {} throw e; }
    };
    try {
      if (fs.existsSync(dbPath)) {
        try {
          this.native = tryOpen(dbPath);
          console.log(`[db] Loaded database from ${dbPath} (better-sqlite3)`);
        } catch (err: any) {
          console.error(`[db] Failed to load ${dbPath}: ${err?.message || err}`);
          for (const b of this.backupFiles()) {
            try { tryOpen(b).close(); } catch (e: any) { console.error(`[db] Failed to load ${b}: ${e?.message || e}`); continue; }
            console.warn('═══════════════════════════════════════════════════════════════════');
            console.warn(`[db] ⚠️  MAIN DB UNREADABLE — restored from backup: ${b}`);
            console.warn(`[db] ⚠️  Any data added since that backup was taken is NOT in the restored DB.`);
            console.warn(`[db] ⚠️  Preserved the unreadable file at ${quarantine(dbPath)} for inspection.`);
            console.warn('═══════════════════════════════════════════════════════════════════');
            fs.copyFileSync(b, dbPath);
            this.native = tryOpen(dbPath);
            break;
          }
          if (!this.native) {
            console.warn('[db] No valid database found — starting with empty database');
            quarantine(dbPath);
          }
        }
      }
      if (!this.native) this.native = new Better(dbPath);
      this.native.pragma('journal_mode = WAL');
      this.native.pragma('synchronous = FULL');
      this.native.pragma('busy_timeout = 5000');
      this.native.pragma('foreign_keys = ON');
      return true;
    } catch (err: any) {
      console.error(`[db] better-sqlite3 could not open the database (${err?.message || err}) — using sql.js`);
      try { this.native?.close(); } catch {}
      this.native = null;
      return false;
    }
  }

  private sqlModule: any = null;
  private readOnly: any = null;   // better-sqlite3 read-only connection (Ask AI)

  /**
   * A query that can only READ (Ask AI): a second connection opened read-only, so SQLite
   * itself refuses any write (sql.js: the query runs on a throw-away copy). One statement only.
   */
  readOnlyQuery(sql: string, maxRows = 500): { columns: string[]; rows: Record<string, any>[]; truncated: boolean } {
    if (this.native) {
      if (!this.readOnly) {
        const Better = require('better-sqlite3');
        this.readOnly = new Better(dbPath, { readonly: true, fileMustExist: true });
        this.readOnly.pragma('query_only = ON');
        this.readOnly.pragma('busy_timeout = 5000');
      }
      const stmt = this.readOnly.prepare(sql);
      if (!stmt.reader) throw new Error('Only queries that read data are allowed');
      const rows: Record<string, any>[] = [];
      let truncated = false;
      for (const r of stmt.iterate()) {
        if (rows.length >= maxRows) { truncated = true; break; }
        rows.push(r);
      }
      return { columns: stmt.columns().map((c: any) => c.name), rows, truncated };
    }
    const copy = new this.sqlModule.Database(this.sqlDb.export());
    this.enableForeignKeys();
    try {
      const stmt = copy.prepare(sql);
      const columns: string[] = stmt.getColumnNames();
      if (!columns.length) { stmt.free(); throw new Error('Only queries that read data are allowed'); }
      const rows: Record<string, any>[] = [];
      let truncated = false;
      while (stmt.step()) {
        if (rows.length >= maxRows) { truncated = true; break; }
        rows.push(stmt.getAsObject());
      }
      stmt.free();
      return { columns, rows, truncated };
    } finally { copy.close(); }
  }

  private async initSqlJs() {
    const SQL = await initSqlJs();
    this.sqlModule = SQL;

    // Try loading main DB, then backups, then start fresh
    const candidates: string[] = [];
    if (fs.existsSync(dbPath)) candidates.push(dbPath);
    candidates.push(...this.backupFiles());

    // A WAL left by better-sqlite3 can't be read by sql.js — and a WAL left
    // next to a file sql.js rewrote would be replayed onto it later. Its
    // content is kept aside (it is normally empty: the WAL is checkpointed
    // every minute and on shutdown), and the file is switched back to the
    // classic journal so either engine can open it.
    const wal = dbPath + '-wal';
    if (fs.existsSync(wal)) {
      const size = fs.statSync(wal).size;
      if (size > 0) console.warn(`[db] ⚠️  ${size} bytes of recent changes in ${wal} can't be read by sql.js — kept at ${quarantine(wal)}`);
      for (const f of [wal, dbPath + '-shm']) { try { fs.unlinkSync(f); } catch {} }
    }

    let loaded = false;
    for (const candidate of candidates) {
      try {
        const buffer = fs.readFileSync(candidate);
        if (buffer.length > 19 && buffer[18] === 2) { buffer[18] = 1; buffer[19] = 1; } // WAL → rollback journal
        const testDb = new SQL.Database(buffer);
        // Integrity check — will throw if corrupted
        const result = testDb.exec('PRAGMA integrity_check');
        const status = result[0]?.values[0]?.[0];
        if (status !== 'ok') {
          console.error(`[db] Integrity check failed for ${candidate}: ${status}`);
          testDb.close();
          continue;
        }
        this.sqlDb = testDb;
        loaded = true;
        if (candidate !== dbPath) {
          console.warn('═══════════════════════════════════════════════════════════════════');
          console.warn(`[db] ⚠️  MAIN DB UNREADABLE — restored from backup: ${candidate}`);
          console.warn(`[db] ⚠️  Any data added since that backup was taken is NOT in the restored DB.`);
          if (fs.existsSync(dbPath)) console.warn(`[db] ⚠️  Preserved the unreadable file at ${quarantine(dbPath)} for inspection.`);
          console.warn('═══════════════════════════════════════════════════════════════════');
          this.saveToDisk();
        }
        console.log(`[db] Loaded database from ${candidate} (sql.js)`);
        break;
      } catch (err: any) {
        console.error(`[db] Failed to load ${candidate}: ${err.message}`);
      }
    }

    if (!loaded) {
      console.warn('[db] No valid database found — starting with empty database');
      this.sqlDb = new SQL.Database();
    }

    this.enableForeignKeys();
  }

  /**
   * sql.js only: `foreign_keys` is a per-connection setting, and `export()`
   * closes and reopens the handle — which resets it to OFF — so it is
   * re-asserted after each export.
   */
  private enableForeignKeys() {
    if (this.native) return;
    try { this.sqlDb.run('PRAGMA foreign_keys = ON;'); } catch { /* handle not ready */ }
  }

  private scheduleSave() {
    if (this.native || this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveToDisk();
      this.saveTimer = null;
    }, 100);
  }

  /** sql.js: a periodic forced save as a backstop to the 100 ms debounce. better-sqlite3: nothing to do. */
  startPeriodicSave(intervalMs = 30_000) {
    if (this.native) {
      // Keep the main file complete on its own (the WAL folded in every minute;
      // under Litestream it checkpoints itself)
      if (process.env.LITESTREAM_ACTIVE) return;
      setInterval(() => { try { this.native.pragma('wal_checkpoint(PASSIVE)'); } catch {} }, 60_000).unref();
      return;
    }
    setInterval(() => {
      try { this.saveToDisk(); } catch { /* errors already logged by saveToDisk */ }
    }, intervalMs).unref();
  }

  /** Shutdown only: sql.js writes the file; better-sqlite3 folds the WAL into the main file. */
  flushSync(): boolean {
    // The read-only reader would keep the WAL from being folded in
    if (this.readOnly) { try { this.readOnly.close(); } catch {} this.readOnly = null; }
    if (this.native) {
      // Fold the WAL in and drop it: the file left behind is complete on its
      // own, so any engine (or an older deploy on sql.js) reads it whole
      // — except under Litestream, which owns the WAL (it must stay in WAL
      // mode and decides when to checkpoint): then only a gentle checkpoint
      if (process.env.LITESTREAM_ACTIVE) {
        try { this.native.pragma('wal_checkpoint(PASSIVE)'); } catch {}
        return true;
      }
      try { this.native.pragma('wal_checkpoint(TRUNCATE)'); this.native.pragma('journal_mode = DELETE'); return true; } catch { return false; }
    }
    if (this.saveTimer) { clearTimeout(this.saveTimer); this.saveTimer = null; }
    return this.saveToDisk();
  }

  /** A consistent copy of the whole database as one SQLite file (backups / downloads). */
  exportBuffer(): Buffer {
    if (this.native) return this.native.serialize();
    const data = this.sqlDb.export();
    this.enableForeignKeys();
    return Buffer.from(data);
  }

  /** Clean up old backups and temp files to free disk space.
   *  Retention is intentionally aggressive: a 128 MB DB plus N backups plus a
   *  128 MB temp file during atomic save can easily blow a 1 GB Railway volume,
   *  and an over-quota volume returns ENOSPC on every save — silently losing
   *  every write until manual cleanup. Default to keeping just 1 backup. */
  cleanupDiskSpace() {
    try {
      const dir = path.dirname(dbPath);
      // Remove temp files from interrupted saves
      try { fs.unlinkSync(dbPath + '.tmp'); } catch {}
      // Remove any quarantined-corrupt files older than 1 day
      try {
        for (const f of fs.readdirSync(dir)) {
          if (f.includes('.unreadable.')) {
            const full = path.join(dir, f);
            const age = Date.now() - fs.statSync(full).mtimeMs;
            if (age > 24 * 3600 * 1000) {
              try { fs.unlinkSync(full); console.log(`[db] Deleted old quarantined file: ${f}`); } catch {}
            }
          }
        }
      } catch {}
      // Keep only the most recent backup. Even one backup doubles the DB
      // footprint on disk; if the volume is small, more is hostile.
      const KEEP = Number(process.env.DB_BACKUP_RETENTION) > 0 ? Number(process.env.DB_BACKUP_RETENTION) : 1;
      for (const old of this.backupFiles().slice(KEEP)) {
        try { fs.unlinkSync(old); console.log(`[db] Deleted old backup: ${path.basename(old)}`); } catch {}
      }
    } catch {}
  }

  /** Nuke every backup and temp file in the data dir. Last-resort space recovery. */
  private purgeAllBackups(): number {
    let removed = 0;
    try {
      const dir = path.dirname(dbPath);
      const base = path.basename(dbPath, '.db');
      for (const f of fs.readdirSync(dir)) {
        if (f === path.basename(dbPath)) continue; // never delete the live DB
        if (
          (f.startsWith(base + '_backup_') && f.endsWith('.db')) ||
          f.endsWith('.tmp') ||
          f.includes('.unreadable.')
        ) {
          try { fs.unlinkSync(path.join(dir, f)); removed++; } catch {}
        }
      }
    } catch {}
    return removed;
  }

  /**
   * sql.js: writes the in-memory database to the file (atomic rename).
   * better-sqlite3: every commit is already on disk; this only folds the WAL
   * into the main file (cheap, never blocks writers).
   */
  saveToDisk(): boolean {
    if (this.native) {
      try { this.native.pragma('wal_checkpoint(PASSIVE)'); } catch { /* busy — the WAL holds it, safely */ }
      return true;
    }
    try {
      const buffer = this.exportBuffer();
      // Write to temp file first, then rename — atomic swap prevents corruption on ENOSPC
      const tmpPath = dbPath + '.tmp';
      fs.writeFileSync(tmpPath, buffer);
      fs.renameSync(tmpPath, dbPath);
      return true;
    } catch (err: any) {
      console.error(`[db] Save to disk failed (${err.code || err.message})`);
      try { fs.unlinkSync(dbPath + '.tmp'); } catch {}
      if (err.code === 'ENOSPC') {
        // Aggressive: nuke ALL backups + tmp files + quarantined files, then retry.
        const removed = this.purgeAllBackups();
        console.warn(`[db] Disk full — purged ${removed} backup/temp file(s) and retrying save...`);
        try {
          const buffer = this.exportBuffer();
          const tmpPath = dbPath + '.tmp';
          fs.writeFileSync(tmpPath, buffer);
          fs.renameSync(tmpPath, dbPath);
          console.log('[db] Save succeeded after purging backups');
          return true;
        } catch (retryErr: any) {
          console.error(`[db] Save STILL failed after purge (${retryErr.code || retryErr.message}) — volume is too small. RESIZE THE RAILWAY VOLUME.`);
          try { fs.unlinkSync(dbPath + '.tmp'); } catch {}
        }
      }
      return false;
    }
  }

  /** Create a timestamped backup of the database file before risky operations.
   *  Skipped if the volume doesn't have at least 2x the DB size free, since a
   *  backup attempt that ENOSPCs would just leak a partial file. */
  backupToDisk() {
    try {
      if (!fs.existsSync(dbPath)) return;

      // Clean up old backup files first — keep only the most recent
      this.cleanupDiskSpace();

      const dbSize = fs.statSync(dbPath).size + (fs.existsSync(dbPath + '-wal') ? fs.statSync(dbPath + '-wal').size : 0);
      try {
        const statfs = (fs as any).statfsSync?.(path.dirname(dbPath));
        if (statfs) {
          const freeBytes = statfs.bavail * statfs.bsize;
          if (freeBytes < dbSize * 2) {
            console.warn(`[db] Skipping startup backup — only ${freeBytes} bytes free, need at least ${dbSize * 2} (DB is ${dbSize}). Resize the volume.`);
            return;
          }
        }
      } catch { /* statfs not available; proceed */ }

      const backupPath = dbPath.replace(/\.db$/, '') + '_backup_' + Date.now() + '.db';
      if (this.native) {
        // A consistent copy that includes what is still in the WAL
        this.native.prepare('VACUUM INTO ?').run(backupPath);
      } else {
        fs.copyFileSync(dbPath, backupPath);
      }
      console.log(`[db] Backup created: ${backupPath}`);
    } catch (err: any) {
      console.error(`[db] Backup failed (${err.code || err.message}) — continuing without backup`);
      for (const f of this.backupFiles()) {
        try { if (fs.statSync(f).size < 1024) { fs.unlinkSync(f); console.log(`[db] Removed partial backup file: ${path.basename(f)}`); } } catch {}
      }
    }
  }

  /** Run raw SQL (several statements allowed). skipSave only matters for sql.js. */
  exec(sql: string, skipSave = false) {
    if (this.native) { this.native.exec(sql); return; }
    this.sqlDb.run(sql);
    if (!skipSave) this.scheduleSave();
  }

  /** A cached better-sqlite3 statement for this SQL. */
  private stmt(sql: string): any {
    let s = this.stmts.get(sql);
    if (!s) {
      s = this.native.prepare(sql);
      if (this.stmts.size > 1000) this.stmts.clear();
      this.stmts.set(sql, s);
    }
    return s;
  }

  /**
   * Calls a better-sqlite3 statement the way sql.js would have taken it: the
   * values made bindable, and placeholders left without a value bound as NULL
   * (sql.js did that silently; better-sqlite3 refuses — logged once per query
   * so the caller can be fixed).
   */
  private call(sql: string, method: 'run' | 'get' | 'all', params: any[]): any {
    let s: any;
    try { s = this.stmt(sql); }
    catch (err: any) {
      // sql.js ran only the first of several statements in one prepare; run them all
      if (/more than one statement/.test(err?.message || '') && method === 'run' && !params.length) {
        this.native.exec(sql);
        return { lastInsertRowid: 0, changes: 0 };
      }
      throw err;
    }
    let values = params.map(bindable);
    // get / all on a statement that returns nothing (INSERT …): sql.js ran it and returned nothing
    if (method !== 'run' && !s.reader) { s.run(...values); return method === 'get' ? undefined : []; }
    for (let pad = 0; ; pad++) {
      try {
        const r = s[method](...values);
        if (method === 'run') return { lastInsertRowid: Number(r.lastInsertRowid), changes: r.changes };
        return r;
      } catch (err: any) {
        if (pad < 100 && /Too few parameter values/.test(err?.message || '')) {
          if (!this.paddedWarned.has(sql)) { this.paddedWarned.add(sql); console.warn(`[db] Query given fewer values than placeholders (missing = NULL): ${sql.replace(/\s+/g, ' ').slice(0, 160)}`); }
          values = [...values, null];
          continue;
        }
        throw err;
      }
    }
  }

  prepare(sql: string) {
    const self = this;
    if (this.native) {
      return {
        run: (...params: any[]) => self.call(sql, 'run', params),
        get: (...params: any[]) => self.call(sql, 'get', params),
        all: (...params: any[]) => self.call(sql, 'all', params) as any[],
      };
    }
    const sqlDb = this.sqlDb;
    return {
      run(...params: any[]) {
        sqlDb.run(sql, params);
        self.scheduleSave();
        // Emulate better-sqlite3 RunResult
        const lastId = sqlDb.exec('SELECT last_insert_rowid() as id');
        const changes = sqlDb.exec('SELECT changes() as c');
        return {
          lastInsertRowid: lastId[0]?.values[0]?.[0] ?? 0,
          changes: changes[0]?.values[0]?.[0] ?? 0,
        };
      },
      get(...params: any[]) {
        const stmt = sqlDb.prepare(sql);
        stmt.bind(params);
        let result: any = undefined;
        if (stmt.step()) {
          result = stmt.getAsObject();
        }
        stmt.free();
        return result;
      },
      all(...params: any[]) {
        const stmt = sqlDb.prepare(sql);
        stmt.bind(params);
        const results: any[] = [];
        while (stmt.step()) {
          results.push(stmt.getAsObject());
        }
        stmt.free();
        return results;
      },
    };
  }

  pragma(directive: string) {
    if (this.native) { this.native.exec(`PRAGMA ${directive};`); return; }
    this.sqlDb.run(`PRAGMA ${directive};`);
  }

  transaction<T>(fn: () => T): () => T {
    const self = this;
    if (this.native) {
      // better-sqlite3's own: commit on return, roll back on throw, nested = savepoint
      return () => self.native.transaction(fn)();
    }
    return () => {
      self.sqlDb.run('BEGIN TRANSACTION');
      try {
        const result = fn();
        self.sqlDb.run('COMMIT');
        self.scheduleSave();
        return result;
      } catch (e) {
        self.sqlDb.run('ROLLBACK');
        throw e;
      }
    };
  }
}

const db = new DatabaseWrapper();

/**
 * The schema upgrades below are "add this column / index if missing": an error saying it is
 * already there is the normal case; anything else (a typo, a locked or full database) used to
 * be swallowed too, leaving a column missing without a word — now it is logged.
 */
function migrationNote(e: unknown): void {
  const msg = String((e as any)?.message ?? e);
  if (/duplicate column name|already exists/i.test(msg)) return;
  console.warn('[migration] schema change not applied:', msg);
}

export async function initializeDatabase() {
  logStorageBanner();
  await db.init();

  // Free disk space before doing anything else
  db.cleanupDiskSpace();

  // Create a backup before running any migrations (protects against data loss)
  db.backupToDisk();

  // Log key row counts so a missing-volume regression is visible in logs immediately
  try {
    const counts = ['operations', 'invoices', 'orders', 'customers', 'suppliers', 'operation_documents', 'wire_transfers', 'payments']
      .map(t => {
        try {
          const r = db.prepare(`SELECT COUNT(*) as c FROM ${t}`).get() as any;
          return `${t}=${r?.c ?? 0}`;
        } catch { return `${t}=?`; }
      });
    console.log(`[storage] Row counts on load: ${counts.join(', ')}`);
  } catch { /* tables may not exist yet on first boot */ }

  // Periodic forced save (defense in depth alongside the 100ms write debounce)
  db.startPeriodicSave(30_000);

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE NOT NULL,
      password_hash TEXT NOT NULL,
      display_name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS customers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      address TEXT,
      company TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS suppliers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      email TEXT,
      phone TEXT,
      address TEXT,
      category TEXT NOT NULL CHECK (category IN ('logistics', 'blenders', 'raw_materials', 'shipping')),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER,
      supplier_id INTEGER,
      type TEXT NOT NULL CHECK (type IN ('customer', 'supplier')),
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'USD',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'overdue', 'cancelled')),
      due_date TEXT,
      notes TEXT,
      file_path TEXT,
      file_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL,
      CHECK (
        (type = 'customer' AND customer_id IS NOT NULL AND supplier_id IS NULL) OR
        (type = 'supplier' AND supplier_id IS NOT NULL AND customer_id IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS payments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      payment_date TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      reference TEXT,
      notes TEXT,
      file_path TEXT,
      file_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT
    );

    CREATE TABLE IF NOT EXISTS orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_number TEXT UNIQUE NOT NULL,
      customer_id INTEGER,
      supplier_id INTEGER,
      type TEXT NOT NULL CHECK (type IN ('customer', 'supplier')),
      status TEXT NOT NULL DEFAULT 'order_placed' CHECK (status IN ('order_placed', 'confirmed', 'processing', 'shipped', 'delivered', 'completed', 'cancelled')),
      total_amount REAL NOT NULL DEFAULT 0,
      description TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL,
      CHECK (
        (type = 'customer' AND customer_id IS NOT NULL AND supplier_id IS NULL) OR
        (type = 'supplier' AND supplier_id IS NOT NULL AND customer_id IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS order_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER NOT NULL,
      description TEXT NOT NULL,
      quantity REAL NOT NULL,
      unit_price REAL NOT NULL,
      total REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS shipments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      order_id INTEGER,
      customer_id INTEGER,
      supplier_id INTEGER,
      type TEXT NOT NULL CHECK (type IN ('customer', 'supplier')),
      tracking_number TEXT,
      carrier TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'picked_up', 'in_transit', 'out_for_delivery', 'delivered', 'returned', 'failed')),
      estimated_delivery TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL,
      CHECK (
        (type = 'customer' AND customer_id IS NOT NULL AND supplier_id IS NULL) OR
        (type = 'supplier' AND supplier_id IS NOT NULL AND customer_id IS NULL)
      )
    );

    CREATE TABLE IF NOT EXISTS status_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL CHECK (entity_type IN ('invoice', 'order', 'shipment', 'production')),
      entity_id INTEGER NOT NULL,
      old_status TEXT,
      new_status TEXT NOT NULL,
      changed_by INTEGER,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS inventory_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sku TEXT UNIQUE NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('raw_material', 'packaging', 'finished_product')),
      quantity REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'pcs',
      min_stock_level REAL NOT NULL DEFAULT 0,
      supplier_id INTEGER,
      unit_cost REAL NOT NULL DEFAULT 0,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS production_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      lot_number TEXT UNIQUE NOT NULL,
      order_id INTEGER,
      customer_id INTEGER,
      product_name TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'new_order' CHECK (status IN ('new_order', 'stock_check', 'sufficient_stock', 'lot_issued', 'discussing_with_toller', 'supplying_toller', 'in_production', 'production_complete', 'sample_testing', 'to_warehousing', 'coa_received', 'delivered', 'cancelled')),
      toller_supplier_id INTEGER,
      ingredients_at_toller INTEGER NOT NULL DEFAULT 0,
      quantity REAL NOT NULL DEFAULT 0,
      unit TEXT NOT NULL DEFAULT 'kg',
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (toller_supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS user_invitations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      email TEXT NOT NULL,
      display_name TEXT,
      role TEXT NOT NULL DEFAULT 'user',
      token TEXT UNIQUE NOT NULL,
      invited_by INTEGER,
      expires_at TEXT NOT NULL,
      accepted_at TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      sku TEXT UNIQUE,
      category TEXT NOT NULL DEFAULT 'raw_material',
      unit TEXT NOT NULL DEFAULT 'tons',
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS wire_transfers (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      transfer_date TEXT NOT NULL,
      bank_reference TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      approved_by INTEGER,
      approved_at TEXT,
      rejection_reason TEXT,
      file_path TEXT,
      file_name TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT,
      FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_number TEXT UNIQUE NOT NULL,
      order_id INTEGER,
      customer_id INTEGER,
      supplier_id INTEGER,
      status TEXT NOT NULL DEFAULT 'ordered',
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE SET NULL,
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    );

    CREATE TABLE IF NOT EXISTS document_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT UNIQUE NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS operation_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id INTEGER NOT NULL,
      category_id INTEGER,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (operation_id) REFERENCES operations(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES document_categories(id) ON DELETE SET NULL
    );
  `);

  // Migrate status_history table to support 'production' entity_type
  try {
    const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='status_history'").get() as any;
    if (tableInfo?.sql && !tableInfo.sql.includes('production')) {
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        ALTER TABLE status_history RENAME TO status_history_old;
        CREATE TABLE status_history (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          entity_type TEXT NOT NULL CHECK (entity_type IN ('invoice', 'order', 'shipment', 'production')),
          entity_id INTEGER NOT NULL,
          old_status TEXT,
          new_status TEXT NOT NULL,
          changed_by INTEGER,
          notes TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (changed_by) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT INTO status_history SELECT * FROM status_history_old;
        DROP TABLE status_history_old;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      db.saveToDisk();
    }
  } catch (_) {
    try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch (_) {}
  }

  // Add email column to users
  try { db.exec(`ALTER TABLE users ADD COLUMN email TEXT`); } catch (e) { migrationNote(e); }

  // Add invoice_date and payment_date columns to invoices
  try { db.exec(`ALTER TABLE invoices ADD COLUMN invoice_date TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN payment_date TEXT`); } catch (e) { migrationNote(e); }

  // Add unit column to order_items
  try { db.exec(`ALTER TABLE order_items ADD COLUMN unit TEXT NOT NULL DEFAULT 'tons'`); } catch (e) { migrationNote(e); }
  // Add packaging and currency columns to order_items
  try { db.exec(`ALTER TABLE order_items ADD COLUMN packaging TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE order_items ADD COLUMN currency TEXT NOT NULL DEFAULT 'USD'`); } catch (e) { migrationNote(e); }
  // Add client_product_name to order_items
  try { db.exec(`ALTER TABLE order_items ADD COLUMN client_product_name TEXT`); } catch (e) { migrationNote(e); }

  // Add new order-level fields
  try { db.exec(`ALTER TABLE orders ADD COLUMN order_date TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN inco_terms TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN destination TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN transport TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN delivery_date TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN payment_terms TEXT`); } catch (e) { migrationNote(e); }
  // Add file attachment columns to orders
  try { db.exec(`ALTER TABLE orders ADD COLUMN file_path TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN file_name TEXT`); } catch (e) { migrationNote(e); }
  // Add our_ref and po_number to invoices
  try { db.exec(`ALTER TABLE invoices ADD COLUMN our_ref TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN po_number TEXT`); } catch (e) { migrationNote(e); }
  // Add operation_number to orders
  try { db.exec(`ALTER TABLE orders ADD COLUMN operation_number TEXT`); } catch (e) { migrationNote(e); }
  // Add email to users (for admin notifications)
  try { db.exec(`ALTER TABLE users ADD COLUMN email TEXT`); } catch (e) { migrationNote(e); }
  // Add notify_on_changes flag to users
  try { db.exec(`ALTER TABLE users ADD COLUMN notify_on_changes INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }
  // Add operation_id to invoices
  try { db.exec(`ALTER TABLE invoices ADD COLUMN operation_id INTEGER`); } catch (e) { migrationNote(e); }
  // One-time fix: wire transfers uploaded in 2026-02 for invoices dated in 2025
  // (historical bookkeeping uploads that got today's date instead of the actual payment date)
  try {
    db.exec(`
      UPDATE wire_transfers
      SET transfer_date = (
        SELECT invoice_date FROM invoices
        WHERE id = wire_transfers.invoice_id AND invoice_date IS NOT NULL
      )
      WHERE strftime('%Y-%m', transfer_date) = '2026-02'
        AND (
          SELECT invoice_date FROM invoices WHERE id = wire_transfers.invoice_id
        ) LIKE '2025-%'
    `);
  } catch (_) { /* safe to ignore */ }

  // Add EUR FX columns to invoices and wire_transfers
  try { db.exec(`ALTER TABLE invoices ADD COLUMN fx_rate REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN eur_amount REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN fx_rate REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN eur_amount REAL`); } catch (e) { migrationNote(e); }
  // The currency the wire was paid in (blank on older rows = the invoice's)
  try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN currency TEXT`); } catch (e) { migrationNote(e); }
  // One payment split over several invoices: one row per invoice, same group, the whole payment in split_total
  try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN split_group TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN split_total REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wire_transfers_split ON wire_transfers(split_group)`); } catch (e) { migrationNote(e); }

  // Tonnage recorded on the invoice itself, in metric tons. An invoice is the
  // billing document for a quantity actually shipped, so it carries its own
  // figure rather than borrowing one from the order behind its operation —
  // orders get split, revised and part-shipped, and invoices with no operation
  // link had no tonnage at all. NULL means "not recorded", never zero.
  try { db.exec(`ALTER TABLE invoices ADD COLUMN quantity_mt REAL`); } catch (e) { migrationNote(e); }

  // Migrate operations statuses: old values → new (only legacy statuses, never touch 'completed')
  try {
    db.exec(`UPDATE operations SET status = 'ordered' WHERE status IN ('active', 'on_hold', 'cancelled')`);
  } catch (_) { /* safe to ignore */ }

  // Seed default document categories
  const defaultCategories = [
    'Quality Statement', 'COA', 'Insurance', 'MSDS', 'PDS',
    'Packing list', 'Halal certificate', 'Kosher certificate',
    // Shipping documents every operation needs (client lib/operationDocs.ts)
    'Quality certificate', 'Origin certificate', 'Insurance certificate', 'Sanitary certificate',
    'Phytosanitary certificate', 'EUR1', 'Label', 'Product Specification Sheet', 'Invoice', 'Declaration', 'Health certificate',
  ];
  for (const name of defaultCategories) {
    try {
      db.prepare('INSERT OR IGNORE INTO document_categories (name) VALUES (?)').run(name);
    } catch (_) { /* ignore */ }
  }

  // Add payment_due_date to orders (set when status → shipped, from the operation's estimated payment date)
  try { db.exec(`ALTER TABLE orders ADD COLUMN payment_due_date TEXT`); } catch (e) { migrationNote(e); }
  // Backfill payment_date on paid invoices that are missing it (so they appear in cash flow)
  try {
    db.exec(`
      UPDATE invoices
      SET payment_date = COALESCE(invoice_date, date(created_at))
      WHERE status = 'paid'
        AND payment_date IS NULL
        AND NOT EXISTS (SELECT 1 FROM wire_transfers wt WHERE wt.invoice_id = invoices.id)
    `);
  } catch (_) { /* ignore */ }
  // Packaging table (an older one gets the product column right after)
  db.exec(`
    CREATE TABLE IF NOT EXISTS packaging (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      type TEXT NOT NULL,
      code TEXT NOT NULL,
      product TEXT,
      product_mass REAL,
      units_per_pallet INTEGER,
      pallet_label_code TEXT,
      weight_per_pallet REAL,
      weight_packaging REAL,
      weight_pallet REAL,
      gross_weight REAL,
      compatible TEXT DEFAULT 'Food',
      notes TEXT,
      created_at TEXT DEFAULT (datetime('now')),
      updated_at TEXT DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`ALTER TABLE packaging ADD COLUMN product TEXT`); } catch (e) { migrationNote(e); }
  // Remove UNIQUE constraint from packaging.code if it still exists
  try {
    const schema = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='packaging'").get() as any)?.sql || '';
    if (schema.includes('UNIQUE')) {
      db.exec(`
        CREATE TABLE packaging_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          type TEXT NOT NULL,
          code TEXT NOT NULL,
          product TEXT,
          product_mass REAL,
          units_per_pallet INTEGER,
          pallet_label_code TEXT,
          weight_per_pallet REAL,
          weight_packaging REAL,
          weight_pallet REAL,
          gross_weight REAL,
          compatible TEXT DEFAULT 'Food',
          notes TEXT,
          created_at TEXT DEFAULT (datetime('now')),
          updated_at TEXT DEFAULT (datetime('now'))
        );
        INSERT INTO packaging_new (id, type, code, product, product_mass, units_per_pallet, pallet_label_code, weight_per_pallet, weight_packaging, weight_pallet, gross_weight, compatible, notes, created_at, updated_at)
          SELECT id, type, code, product, product_mass, units_per_pallet, pallet_label_code, weight_per_pallet, weight_packaging, weight_pallet, gross_weight, compatible, notes, created_at, updated_at FROM packaging;
        DROP TABLE packaging;
        ALTER TABLE packaging_new RENAME TO packaging;
      `);
    }
  } catch (_) { /* already migrated */ }

  // Seed packaging data from official Packaging List (only if table is empty)
  const packagingCount = (db.prepare('SELECT COUNT(*) as c FROM packaging').get() as any).c;
  if (packagingCount === 0) {
    const insertPkg = db.prepare(`
      INSERT INTO packaging (type, code, product, product_mass, units_per_pallet, pallet_label_code, weight_per_pallet, weight_packaging, weight_pallet, gross_weight, compatible)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const pkgData: [string, string, string|null, number|null, number|null, string|null, number|null, number|null, number|null, number|null, string][] = [
      ['0.125l sample bottle',  'SU04', 'ALL',                                      0.125, 8,    'S004',    1,    0.1,  0.4,  2.2,    'Food'],
      ['0.25l sample bottle',   'SU03', 'ALL',                                      0.25,  4,    'S003',    1,    0.2,  0.4,  2.2,    'Food'],
      ['0.5l sample bottle',    'SU02', 'ALL',                                      0.5,   2,    'S002',    1,    0.3,  0.4,  2,      'Food'],
      ['1l sample bottle',      'SU01', 'ALL',                                      1,     1,    'S001',    1,    0.4,  0.4,  1.8,    'Food'],
      ['5l sample bottle',      'SU05', 'ALL',                                      5,     1,    'S005',    5,    1,    1,    7,      'Food'],
      ['15l short blue pails',  'PU18', 'Midas Circulac',                           18,    32,   'PU18032', 576,  2.5,  20,   676,    'Food'],
      ['15l short blue pails',  'PU18', 'Potassium Circulac',                       18,    32,   'PU18032', 576,  2.5,  20,   676,    'Food'],
      ['15l short blue pails',  'PU18', 'Sodium Circulac',                          18,    32,   'PU18032', 576,  2.5,  20,   676,    'Food'],
      ['20kg paper bags',       'BU20', 'Midas Circulac Powder',                    20,    50,   'BU20050', 1000, 0.1,  20,   1025,   'Food'],
      ['20kg paper bags',       'BU20', 'Midas Circulac Powder',                    20,    40,   'BU20040', 800,  0.1,  20,   824,    'Food'],
      ['20kg paper bags',       'BU20', 'Sodium Circulac S100',                     20,    28,   'BU20028', 560,  0.1,  20,   582.8,  'Food'],
      ['25kg cardboard drums',  'CD25', 'Naturlac LF60, Ferrous Naturlac FL2H',     25,    18,   'CD25018', 450,  2,    20,   506,    'Food'],
      ['25kg paper bags',       'BU25', 'Calcium Naturlac CL5H',                    25,    32,   'BU25032', 800,  0.1,  18,   821.2,  'Food'],
      ['25kg paper bags',       'BU25', 'Calcium Naturlac CG5H',                    25,    24,   'BU25024', 600,  0.1,  18,   620.4,  'Food'],
      ['25kg paper bags',       'BU25', 'Midas Circulac Powder',                    25,    40,   'BU25040', 1000, 0.1,  25,   1029,   'Food'],
      ['25kg paper bags',       'BU25', 'Midas Circulac Powder',                    25,    30,   'BU25030', 750,  0.1,  25,   778,    'Food'],
      ['25l blue pails',        'PU25', 'Circulac, Sodium Circulac',                25,    32,   'PU25032', 800,  3,    20,   916,    'Food'],
      ['25l blue pails',        'PU30', 'Circulac',                                 30,    32,   'PU30032', 960,  3,    20,   1076,   'Food'],
      ['25l blue pails',        'PU30', 'Midas Circulac',                           30,    32,   'PU30032', 960,  3,    20,   1076,   'Food'],
      ['25l blue pails',        'PU30', 'Potassium Circulac',                       30,    32,   'PU30032', 960,  3,    20,   1076,   'Food'],
      ['25l blue pails',        'PU30', 'Sodium Circulac',                          30,    32,   'PU30032', 960,  3,    20,   1076,   'Food'],
      ['220l blue drums',       'DU20', 'Ethyl Circulac',                           200,   4,    'DU20004', 800,  10,   20,   860,    'Food'],
      ['220l blue drums',       'DU25', 'Circulac',                                 250,   4,    'DU25004', 1000, 10,   20,   1060,   'Food'],
      ['220l blue drums',       'DU25', 'Midas Circulac',                           250,   4,    'DU25004', 1000, 10,   20,   1060,   'Food'],
      ['220l blue drums',       'DU25', 'Potassium Circulac',                       250,   4,    'DU25004', 1000, 10,   20,   1060,   'Food'],
      ['220l blue drums',       'DU25', 'Sodium Circulac',                          250,   4,    'DU25004', 1000, 10,   20,   1060,   'Food'],
      ['220l blue drums',       'DU27', 'Sodium Circulac',                          275,   4,    'DU27004', 1100, 10,   20,   1160,   'Food'],
      ['1000kg big bags',       'BB10', 'Sodium Circulac S100',                     1000,  1,    'BB10001', 1000, 10,   20,   1030,   'Food'],
      ['IBC',                   'IB10', 'Ethyl Circulac',                           1000,  1,    'IB10001', 1000, 65,   0,    1065,   'Food'],
      ['IBC',                   'IB12', 'Circulac',                                 1200,  1,    'IB12001', 1200, 65,   0,    1265,   'Food'],
      ['IBC',                   'IB13', 'Midas Circulac',                           1300,  1,    'IB13001', 1300, 65,   0,    1365,   'Food'],
      ['IBC',                   'IB13', 'Potassium Circulac',                       1300,  1,    'IB13001', 1300, 65,   0,    1365,   'Food'],
      ['IBC',                   'IB13', 'Sodium Circulac',                          1300,  1,    'IB13001', 1300, 65,   0,    1365,   'Food'],
      ['Bulk',                  'X27K', 'Naturlac',                                 27000, null, null,       27000, null, null, 27000,  'Food'],
    ];
    for (const row of pkgData) insertPkg.run(...row);
  }

  // Add ship_date to operations
  try { db.exec(`ALTER TABLE operations ADD COLUMN ship_date TEXT`); } catch (e) { migrationNote(e); }

  // Add ETD / ETA to operations
  try { db.exec(`ALTER TABLE operations ADD COLUMN etd TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE operations ADD COLUMN eta TEXT`); } catch (e) { migrationNote(e); }

  // Estimated payment date — editable per operation
  try { db.exec(`ALTER TABLE operations ADD COLUMN estimated_payment_date TEXT`); } catch (e) { migrationNote(e); }
  // Whether estimated_payment_date was derived from the order's payment terms
  // ('auto') or typed by the user ('manual'). A manual date is never recomputed;
  // an auto one is refreshed whenever an invoice or BL date changes.
  try { db.exec(`ALTER TABLE operations ADD COLUMN estimated_payment_date_source TEXT`); } catch (e) { migrationNote(e); }
  // Before this column existed the only way a date got stored was the user
  // typing it (or confirming a BL date), so every pre-existing value is a manual
  // one and must not be overwritten by the first auto-refresh.
  try {
    db.exec(`
      UPDATE operations SET estimated_payment_date_source = 'manual'
      WHERE estimated_payment_date IS NOT NULL AND estimated_payment_date_source IS NULL
    `);
  } catch (_) { /* column may not exist on very old schemas */ }

  // Bill of Lading date — read from the uploaded BL; drives estimated_payment_date for BL-based terms
  try { db.exec(`ALTER TABLE operations ADD COLUMN bl_date TEXT`); } catch (e) { migrationNote(e); }

  // Country override per operation (falls back to order destination if NULL)
  try { db.exec(`ALTER TABLE operations ADD COLUMN country TEXT`); } catch (e) { migrationNote(e); }

  // Warehouse stock (from weekly CSV upload)
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_stock (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      whs TEXT,
      location TEXT,
      principal TEXT,
      article TEXT NOT NULL,
      searchname TEXT,
      description TEXT,
      stock INTEGER DEFAULT 0,
      pc TEXT,
      gross_weight REAL,
      nett_weight REAL,
      uploaded_at TEXT DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`ALTER TABLE warehouse_stock ADD COLUMN whs TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE warehouse_stock ADD COLUMN location TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE warehouse_stock ADD COLUMN batch_number TEXT`); } catch (e) { migrationNote(e); }

  // Upload history log for warehouse stock
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_stock_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
      rows_imported INTEGER NOT NULL,
      filename TEXT,
      uploaded_by TEXT,
      source TEXT DEFAULT 'manual'
    )
  `);
  try { db.exec(`ALTER TABLE warehouse_stock_uploads ADD COLUMN source TEXT DEFAULT 'manual'`); } catch (e) { migrationNote(e); }

  // First start only: an admin to sign in with. Never re-created once users
  // exist — deleting or renaming "admin" used to bring back admin/admin123 on
  // the next restart. The password is random and shown once in the log.
  const anyUser = db.prepare('SELECT id FROM users LIMIT 1').get();
  if (!anyUser) {
    const password = crypto.randomBytes(12).toString('base64url');
    db.prepare('INSERT INTO users (username, password_hash, display_name, role) VALUES (?, ?, ?, ?)').run(
      'admin', bcrypt.hashSync(password, 10), 'Administrator', 'admin'
    );
    console.warn(`⚠️  First admin created: admin / ${password} — set its email (needed for the login code) and change the password.`);
  }

  // Login OTP table for 2FA
  db.exec(`
    CREATE TABLE IF NOT EXISTS login_otps (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER NOT NULL,
      code TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      used INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // App-wide key-value settings (e.g. backup schedule)
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // Seed default backup schedule (weekly, Sunday, 02:00 UTC)
  try {
    db.prepare(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('backup_schedule', '{"frequency":"weekly","day":0,"hour":2,"minute":0}')`).run();
  } catch (_) {}

  // Batches and batch-article links
  db.exec(`
    CREATE TABLE IF NOT EXISTS batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_number TEXT UNIQUE NOT NULL,
      production_date TEXT,
      expiry_date TEXT,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_warehouse_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
      article TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(batch_id, article)
    )
  `);

  // Add product field to batches (populated from CSV description)
  try { db.exec(`ALTER TABLE batches ADD COLUMN product TEXT`); } catch (e) { migrationNote(e); }
  // Add category field to batches
  try { db.exec(`ALTER TABLE batches ADD COLUMN category TEXT`); } catch (e) { migrationNote(e); }
  // Add is_finished field to batches (0 = ongoing, 1 = finished)
  try { db.exec(`ALTER TABLE batches ADD COLUMN is_finished INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }

  // Batch documents (COA and other tagged documents per batch)
  db.exec(`
    CREATE TABLE IF NOT EXISTS batch_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL REFERENCES batches(id) ON DELETE CASCADE,
      document_type TEXT NOT NULL CHECK (document_type IN ('coa', 'other')),
      document_name TEXT,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Batches are never created from warehouse stock: a stock upload only flags
  // the batch numbers that are not in Batches (GET /api/warehouse-stock missing_batches)

  // Several warehouses: each upload replaces only its own warehouse's stock; NTG holds the stock from before
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE COLLATE NOCASE,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`ALTER TABLE warehouse_stock ADD COLUMN warehouse_id INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE warehouse_stock_uploads ADD COLUMN warehouse_id INTEGER`); } catch (e) { migrationNote(e); }
  try {
    if (!(db.prepare('SELECT 1 FROM warehouses LIMIT 1').get())) db.prepare(`INSERT INTO warehouses (name) VALUES ('NTG')`).run();
    const ntg = (db.prepare(`SELECT id FROM warehouses WHERE name = 'NTG'`).get() as any)?.id
      ?? (db.prepare('SELECT MIN(id) AS id FROM warehouses').get() as any)?.id;
    if (ntg) {
      db.prepare('UPDATE warehouse_stock SET warehouse_id = ? WHERE warehouse_id IS NULL').run(ntg);
      db.prepare('UPDATE warehouse_stock_uploads SET warehouse_id = ? WHERE warehouse_id IS NULL').run(ntg);
    }
  } catch (err) { console.warn('[db] warehouses setup failed:', err); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_warehouse_stock_warehouse ON warehouse_stock(warehouse_id)`); } catch (e) { migrationNote(e); }

  // Performance indexes on frequently queried columns
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_status ON invoices(status)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_customer_id ON invoices(customer_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_invoices_operation_id ON invoices(operation_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_orders_operation_number ON orders(operation_number)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_operations_status ON operations(status)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_warehouse_stock_article ON warehouse_stock(article)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_warehouse_stock_batch ON warehouse_stock(batch_number)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_batch_documents_batch_id ON batch_documents(batch_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_login_otps_user_id ON login_otps(user_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE login_otps ADD COLUMN attempts INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }

  // Activity log for in-app notifications
  db.exec(`
    CREATE TABLE IF NOT EXISTS activity_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity TEXT NOT NULL,
      action TEXT NOT NULL,
      label TEXT NOT NULL,
      performed_by TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_activity_log_created_at ON activity_log(created_at)`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE users ADD COLUMN notifications_last_read_at TEXT`); } catch (e) { migrationNote(e); }
  // Who made the change, so a user can be set not to see someone's changes
  try { db.exec(`ALTER TABLE activity_log ADD COLUMN performed_by_id INTEGER`); } catch (e) { migrationNote(e); }

  // Drop the legacy invoice_payments installment table — partial payment flow removed
  try { db.exec(`DROP TABLE IF EXISTS invoice_payments`); } catch (_) {}

  // Normalize any legacy 'partially_paid' rows to 'sent' before the CHECK-constraint migration
  try { db.exec(`UPDATE invoices SET status = 'sent' WHERE status = 'partially_paid'`); } catch (_) {}

  // Migrate invoices CHECK constraint. Partial-payment status removed — the new CHECK no
  // longer allows 'partially_paid'. Use skipSave=true to avoid persisting intermediate states.
  try {
    const tableInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='invoices'").get() as any;
    const needsMigration = tableInfo?.sql && (tableInfo.sql.includes('partially_paid') || !tableInfo.sql.includes('paid_with_other'));
    if (needsMigration) {
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        ALTER TABLE invoices RENAME TO invoices_old;
        CREATE TABLE invoices (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_number TEXT UNIQUE NOT NULL,
          customer_id INTEGER,
          supplier_id INTEGER,
          type TEXT NOT NULL CHECK (type IN ('customer', 'supplier')),
          amount REAL NOT NULL,
          currency TEXT NOT NULL DEFAULT 'USD',
          status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'sent', 'paid', 'overdue', 'cancelled', 'paid_with_other')),
          due_date TEXT,
          notes TEXT,
          file_path TEXT,
          file_name TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          invoice_date TEXT,
          payment_date TEXT,
          our_ref TEXT,
          po_number TEXT,
          operation_id INTEGER,
          fx_rate REAL,
          eur_amount REAL,
          FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
          FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL,
          CHECK (
            (type = 'customer' AND customer_id IS NOT NULL AND supplier_id IS NULL) OR
            (type = 'supplier' AND supplier_id IS NOT NULL AND customer_id IS NULL)
          )
        );
        INSERT INTO invoices SELECT id, invoice_number, customer_id, supplier_id, type, amount, currency, status, due_date, notes, file_path, file_name, created_at, updated_at, invoice_date, payment_date, our_ref, po_number, operation_id, fx_rate, eur_amount FROM invoices_old;
        DROP TABLE invoices_old;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      // Only persist AFTER the full migration succeeds atomically
      db.saveToDisk();
    }
  } catch (_) {
    try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch (_) {}
  }

  // Remove ON DELETE CASCADE from wire_transfers — financial records must NEVER be silently deleted
  try {
    const wtInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='wire_transfers'").get() as any;
    if (wtInfo?.sql && wtInfo.sql.includes('ON DELETE CASCADE')) {
      console.log('[db] Migrating wire_transfers: removing ON DELETE CASCADE');
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        ALTER TABLE wire_transfers RENAME TO wire_transfers_old;
        CREATE TABLE wire_transfers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_id INTEGER NOT NULL,
          amount REAL NOT NULL,
          transfer_date TEXT NOT NULL,
          bank_reference TEXT,
          status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
          approved_by INTEGER,
          approved_at TEXT,
          rejection_reason TEXT,
          file_path TEXT,
          file_name TEXT,
          notes TEXT,
          fx_rate REAL,
          eur_amount REAL,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT,
          FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
        );
        INSERT INTO wire_transfers SELECT id, invoice_id, amount, transfer_date, bank_reference, status, approved_by, approved_at, rejection_reason, file_path, file_name, notes, fx_rate, eur_amount, created_at, updated_at FROM wire_transfers_old;
        DROP TABLE wire_transfers_old;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      db.saveToDisk();
      console.log('[db] wire_transfers migration complete — CASCADE removed');
    }
  } catch (err) {
    console.error('[db] wire_transfers CASCADE migration failed:', err);
    try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch (_) {}
  }
  // (that rebuild keeps only the old columns — put the later ones back)
  for (const col of ['currency TEXT', 'split_group TEXT', 'split_total REAL']) {
    try { db.exec(`ALTER TABLE wire_transfers ADD COLUMN ${col}`); } catch (e) { migrationNote(e); }
  }

  // Remove ON DELETE CASCADE from payments table
  try {
    const pInfo = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='payments'").get() as any;
    if (pInfo?.sql && pInfo.sql.includes('ON DELETE CASCADE')) {
      console.log('[db] Migrating payments: removing ON DELETE CASCADE');
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        ALTER TABLE payments RENAME TO payments_old;
        CREATE TABLE payments (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          invoice_id INTEGER NOT NULL,
          amount REAL NOT NULL,
          payment_date TEXT NOT NULL,
          payment_method TEXT NOT NULL,
          reference TEXT,
          notes TEXT,
          file_path TEXT,
          file_name TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT
        );
        INSERT INTO payments SELECT * FROM payments_old;
        DROP TABLE payments_old;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      db.saveToDisk();
      console.log('[db] payments migration complete — CASCADE removed');
    }
  } catch (err) {
    console.error('[db] payments CASCADE migration failed:', err);
    try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch (_) {}
  }

  // Self-healing: recover orphaned wire transfer files that exist on disk but not in DB
  try {
    const uploadsBase = process.env.UPLOADS_PATH || path.join(__dirname, '..', 'uploads');
    const wtDir = path.join(uploadsBase, 'wire-transfers');
    if (fs.existsSync(wtDir)) {
      const filesOnDisk = fs.readdirSync(wtDir).filter(f => !f.startsWith('.'));
      const dbFiles = db.prepare('SELECT file_path FROM wire_transfers WHERE file_path IS NOT NULL').all() as any[];
      const dbFileSet = new Set(dbFiles.map((r: any) => r.file_path));

      const orphanedFiles = filesOnDisk.filter(f => !dbFileSet.has(f));
      if (orphanedFiles.length > 0) {
        console.warn(`[db] Found ${orphanedFiles.length} orphaned wire transfer file(s) on disk not in DB:`);
        orphanedFiles.forEach(f => console.warn(`  - ${f}`));
        console.warn('[db] These files may be from wire transfers lost to a previous CASCADE DELETE.');
        console.warn('[db] They are preserved in the wire-transfers folder for manual re-upload.');
      }
    }
  } catch (err) {
    console.error('[db] Wire transfer self-healing check failed:', err);
  }

  // ── Expense invoice tables (shared by Demo Expenses + Sales Activities) ───
  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_upload_batches (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      filename TEXT NOT NULL,
      month TEXT NOT NULL,
      domain TEXT NOT NULL DEFAULT 'demo',
      invoice_count INTEGER NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      uploaded_by INTEGER,
      uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    )
  `);

  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      batch_id INTEGER NOT NULL,
      invoice_id TEXT NOT NULL,
      issue_date TEXT NOT NULL,
      supplier TEXT NOT NULL,
      category TEXT NOT NULL DEFAULT 'Other',
      domain TEXT NOT NULL DEFAULT 'demo',
      amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      month TEXT NOT NULL,
      line_items TEXT,
      embedded_pdf TEXT,
      pdf_filename TEXT,
      xml_filename TEXT,
      duplicate_warning INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (batch_id) REFERENCES demo_upload_batches(id) ON DELETE CASCADE
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_demo_invoices_month ON demo_invoices(month)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_demo_invoices_category ON demo_invoices(category)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_demo_invoices_supplier ON demo_invoices(supplier)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_demo_invoices_batch ON demo_invoices(batch_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_demo_invoices_domain ON demo_invoices(domain)`); } catch (e) { migrationNote(e); }

  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_supplier_mappings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_pattern TEXT NOT NULL UNIQUE,
      domain TEXT NOT NULL DEFAULT 'demo',
      category TEXT NOT NULL,
      is_user_defined INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // Migrations: add domain columns to existing tables
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN domain TEXT NOT NULL DEFAULT 'demo'`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_upload_batches ADD COLUMN domain TEXT NOT NULL DEFAULT 'demo'`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_supplier_mappings ADD COLUMN domain TEXT NOT NULL DEFAULT 'demo'`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN vat_amount REAL NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_supplier_mappings ADD COLUMN display_name TEXT NOT NULL DEFAULT ''`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_upload_batches ADD COLUMN note TEXT NOT NULL DEFAULT ''`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_upload_batches ADD COLUMN uploaded_by_name TEXT NOT NULL DEFAULT ''`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN flagged INTEGER DEFAULT 0`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN vat_reviewed INTEGER DEFAULT 0`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN flag_comment TEXT DEFAULT ''`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN fx_rate REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN eur_amount REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN vat_eur_amount REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN file_hash TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_demo_invoices_file_hash ON demo_invoices(file_hash) WHERE file_hash IS NOT NULL`); } catch (e) { migrationNote(e); }
  // What the invoice reader found on the document (supplier VAT no. drives supplier matching)
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN supplier_vat TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN supplier_country TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN vat_rate REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN parse_source TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN parse_warnings TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE demo_supplier_mappings ADD COLUMN vat_number TEXT`); } catch (e) { migrationNote(e); }
  // Claude's reading of a supplier invoice, keyed by the file's sha256 — each file is read once
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_extractions (
      file_hash TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  // Full check of supplier invoices (lib/invoiceCheck.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_texts (
      file_hash TEXT PRIMARY KEY,
      text TEXT NOT NULL,
      pages INTEGER NOT NULL DEFAULT 1
    )
  `);
  // Supplier merges: every merged-away name (normalized key) → the name kept, so
  // later invoices under the old name are filed under the kept one (lib/supplierAliases.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS supplier_aliases (
      alias_key TEXT PRIMARY KEY,
      alias_name TEXT NOT NULL,
      canonical TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // "Not the same supplier" — pairs of normalized names Find duplicates never groups again
  db.exec(`
    CREATE TABLE IF NOT EXISTS supplier_not_duplicates (
      key_a TEXT NOT NULL,
      key_b TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (key_a, key_b)
    )
  `);
  // Free text check per invoice; `signature` = the stored figures it checked (an edit re-checks)
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_triage (
      invoice_id INTEGER PRIMARY KEY,
      signature TEXT NOT NULL,
      file_hash TEXT,
      status TEXT NOT NULL,
      reasons TEXT,
      checked_at TEXT DEFAULT (datetime('now'))
    )
  `);
  // One full check at a time; it moves through its stages by itself (lib/invoiceCheck.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS check_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scope TEXT NOT NULL DEFAULT 'all',
      status TEXT NOT NULL,
      started_by TEXT,
      started_at TEXT,
      finished_at TEXT,
      message TEXT
    )
  `);
  // "Correct as stored" on a flagged invoice; holds while the figures match `signature`
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_check_accepted (
      invoice_id INTEGER PRIMARY KEY,
      signature TEXT NOT NULL,
      accepted_by TEXT,
      accepted_at TEXT
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_read_batches (
      id TEXT PRIMARY KEY,
      mode TEXT NOT NULL,
      request_count INTEGER NOT NULL,
      estimated_usd REAL,
      items TEXT,
      status TEXT NOT NULL DEFAULT 'in_progress',
      succeeded INTEGER DEFAULT 0,
      failed INTEGER DEFAULT 0,
      cost_usd REAL DEFAULT 0,
      created_at TEXT DEFAULT (datetime('now')),
      ended_at TEXT
    )
  `);
  try { db.exec(`ALTER TABLE invoice_read_batches ADD COLUMN run_id INTEGER`); } catch (e) { migrationNote(e); }
  // Token use of every AI call (invoice reading), for the spend shown in the app
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      at TEXT DEFAULT (datetime('now')),
      purpose TEXT,
      model TEXT,
      input_tokens INTEGER,
      output_tokens INTEGER,
      cost_usd REAL
    )
  `);

  // Ask AI (admin): questions, answers, files made, queries used — kept 3 months
  db.exec(`
    CREATE TABLE IF NOT EXISTS ask_queries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id INTEGER,
      question TEXT NOT NULL,
      answer TEXT,
      error TEXT,
      files TEXT,
      queries TEXT,
      cost_usd REAL,
      emailed_to TEXT,
      created_at TEXT DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_ask_queries_user ON ask_queries(user_id, id)`); } catch (e) { migrationNote(e); }
  // A reply to an answer: the first question of its conversation
  try { db.exec(`ALTER TABLE ask_queries ADD COLUMN thread_id INTEGER`); } catch (e) { migrationNote(e); }

  // VAT audit log table
  db.exec(`
    CREATE TABLE IF NOT EXISTS vat_audit_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      action TEXT NOT NULL,
      old_vat REAL,
      new_vat REAL,
      performed_by TEXT,
      performed_at TEXT DEFAULT (datetime('now'))
    )
  `);

  // Custom categories table
  db.exec(`
    CREATE TABLE IF NOT EXISTS demo_custom_categories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      domain TEXT NOT NULL DEFAULT 'demo',
      created_at TEXT DEFAULT (datetime('now')),
      UNIQUE(name, domain)
    )
  `);

  // ── Employee expense notes (Supplier Invoices > Employees subtab) ─────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS employee_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      employee_name TEXT NOT NULL,
      period_label TEXT NOT NULL DEFAULT '',
      period_month TEXT,
      total_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      original_filename TEXT NOT NULL,
      stored_filename TEXT NOT NULL,
      file_size INTEGER NOT NULL DEFAULT 0,
      uploaded_by INTEGER,
      uploaded_by_name TEXT NOT NULL DEFAULT '',
      uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_employee_expenses_employee ON employee_expenses(employee_name)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_employee_expenses_period ON employee_expenses(period_month)`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE employee_expenses ADD COLUMN file_hash TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_employee_expenses_file_hash ON employee_expenses(file_hash) WHERE file_hash IS NOT NULL`); } catch (e) { migrationNote(e); }

  // ── Net salary uploads (payroll summaries) ────────────────────────────────
  db.exec(`
    CREATE TABLE IF NOT EXISTS net_salary_uploads (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      original_filename TEXT NOT NULL,
      stored_filename TEXT NOT NULL,
      month TEXT NOT NULL,
      employee_count INTEGER NOT NULL DEFAULT 0,
      total_amount REAL NOT NULL DEFAULT 0,
      file_hash TEXT,
      file_size INTEGER NOT NULL DEFAULT 0,
      uploaded_by INTEGER,
      uploaded_by_name TEXT NOT NULL DEFAULT '',
      uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (uploaded_by) REFERENCES users(id)
    )
  `);
  try { db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_net_salary_uploads_hash ON net_salary_uploads(file_hash) WHERE file_hash IS NOT NULL`); } catch (e) { migrationNote(e); }

  db.exec(`
    CREATE TABLE IF NOT EXISTS net_salaries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      upload_id INTEGER NOT NULL,
      employee_name TEXT NOT NULL,
      net_amount REAL NOT NULL DEFAULT 0,
      currency TEXT NOT NULL DEFAULT 'EUR',
      month TEXT NOT NULL,
      FOREIGN KEY (upload_id) REFERENCES net_salary_uploads(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS working_capital_forecasts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      description TEXT NOT NULL,
      supplier_id INTEGER,
      order_id INTEGER,
      amount REAL NOT NULL,
      currency TEXT NOT NULL DEFAULT 'EUR',
      fx_rate REAL,
      eur_amount REAL,
      expected_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','actualized','cancelled')),
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL,
      FOREIGN KEY (order_id)    REFERENCES orders(id)    ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wc_forecasts_date ON working_capital_forecasts(expected_date)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wc_forecasts_status ON working_capital_forecasts(status)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_net_salaries_month ON net_salaries(month)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_net_salaries_upload ON net_salaries(upload_id)`); } catch (e) { migrationNote(e); }

  // payments: add eur_amount + fx_rate so we can aggregate in EUR without re-deriving
  // FX every time. Backfill by reusing the invoice's stored fx_rate so payment EUR
  // values line up with the invoice's book value (same convention as wire_transfers).
  try { db.exec(`ALTER TABLE payments ADD COLUMN fx_rate REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE payments ADD COLUMN eur_amount REAL`); } catch (e) { migrationNote(e); }
  try {
    db.prepare(`
      UPDATE payments
      SET fx_rate = (SELECT i.fx_rate FROM invoices i WHERE i.id = payments.invoice_id),
          eur_amount = payments.amount * COALESCE(
            (SELECT i.fx_rate FROM invoices i WHERE i.id = payments.invoice_id),
            1.0
          )
      WHERE eur_amount IS NULL
    `).run();
  } catch { /* ignore */ }

  // Switch working_capital_forecasts: supplier_id -> supplier_name (free text from XML invoices),
  // order_id -> operation_id (link to operations instead of orders).
  try { db.exec(`ALTER TABLE working_capital_forecasts ADD COLUMN supplier_name TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE working_capital_forecasts ADD COLUMN operation_id INTEGER REFERENCES operations(id) ON DELETE SET NULL`); } catch (e) { migrationNote(e); }
  // archived: once a planned outflow has actually been paid, the user archives the
  // row so it drops out of the active list/chart/totals but stays on record.
  try { db.exec(`ALTER TABLE working_capital_forecasts ADD COLUMN archived INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }
  try {
    db.prepare(`
      UPDATE working_capital_forecasts
      SET supplier_name = (SELECT name FROM suppliers WHERE suppliers.id = working_capital_forecasts.supplier_id)
      WHERE supplier_name IS NULL AND supplier_id IS NOT NULL
    `).run();
  } catch { /* ignore */ }
  try {
    db.prepare(`
      UPDATE working_capital_forecasts
      SET operation_id = (SELECT op.id FROM operations op WHERE op.order_id = working_capital_forecasts.order_id LIMIT 1)
      WHERE operation_id IS NULL AND order_id IS NOT NULL
    `).run();
  } catch { /* ignore */ }

  // working_capital_forecast_operations: many-to-many link from a forecast entry
  // to the operations it covers. Replaces the single operation_id column (kept for
  // back-compat but no longer written by app code).
  db.exec(`
    CREATE TABLE IF NOT EXISTS working_capital_forecast_operations (
      forecast_id  INTEGER NOT NULL,
      operation_id INTEGER NOT NULL,
      PRIMARY KEY (forecast_id, operation_id),
      FOREIGN KEY (forecast_id)  REFERENCES working_capital_forecasts(id) ON DELETE CASCADE,
      FOREIGN KEY (operation_id) REFERENCES operations(id)                 ON DELETE CASCADE
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wc_fo_forecast ON working_capital_forecast_operations(forecast_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wc_fo_operation ON working_capital_forecast_operations(operation_id)`); } catch (e) { migrationNote(e); }
  // Backfill: copy each forecast's single operation_id into the join table
  try {
    db.prepare(`
      INSERT OR IGNORE INTO working_capital_forecast_operations (forecast_id, operation_id)
      SELECT id, operation_id FROM working_capital_forecasts WHERE operation_id IS NOT NULL
    `).run();
  } catch { /* ignore */ }

  // ── Order confirmations ─────────────────────────────────────────────────
  // One confirmation per issued document; `data` holds the full confirmed field
  // set so the PDF can be regenerated and the form re-opened for editing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS order_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      oc_number TEXT NOT NULL UNIQUE,
      order_id INTEGER,
      operation_id INTEGER,
      data TEXT NOT NULL,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      sent_to TEXT,
      sent_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id)     REFERENCES orders(id)               ON DELETE CASCADE,
      FOREIGN KEY (operation_id) REFERENCES operations(id)           ON DELETE SET NULL,
      FOREIGN KEY (document_id)  REFERENCES operation_documents(id)  ON DELETE SET NULL,
      FOREIGN KEY (created_by)   REFERENCES users(id)                ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_oc_order ON order_confirmations(order_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_oc_operation ON order_confirmations(operation_id)`); } catch (e) { migrationNote(e); }

  // Confirmations file themselves under this document category
  try {
    db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Order Confirmation')`).run();
  } catch { /* ignore */ }

  // ── Proforma invoices ───────────────────────────────────────────────────
  // Issued on an operation BEFORE the customer's order exists, in the order
  // confirmation's format; `data` uses the confirmation's field names.
  db.exec(`
    CREATE TABLE IF NOT EXISTS proforma_invoices (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pi_number TEXT NOT NULL UNIQUE,
      operation_id INTEGER NOT NULL,
      profile_id INTEGER,
      status TEXT NOT NULL DEFAULT 'draft',
      data TEXT NOT NULL,
      draft_data TEXT,
      source TEXT,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      sent_to TEXT,
      sent_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (operation_id) REFERENCES operations(id)          ON DELETE CASCADE,
      FOREIGN KEY (document_id)  REFERENCES operation_documents(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by)   REFERENCES users(id)               ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_pi_operation ON proforma_invoices(operation_id)`); } catch (e) { migrationNote(e); }
  try { db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Proforma Invoice')`).run(); } catch { /* ignore */ }

  // ── Commercial invoices ─────────────────────────────────────────────────
  // Same shape as order_confirmations — the two documents share a PDF builder.
  db.exec(`
    CREATE TABLE IF NOT EXISTS invoice_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_number TEXT NOT NULL UNIQUE,
      order_id INTEGER,
      operation_id INTEGER,
      data TEXT NOT NULL,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      sent_to TEXT,
      sent_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id)     REFERENCES orders(id)               ON DELETE CASCADE,
      FOREIGN KEY (operation_id) REFERENCES operations(id)           ON DELETE SET NULL,
      FOREIGN KEY (document_id)  REFERENCES operation_documents(id)  ON DELETE SET NULL,
      FOREIGN KEY (created_by)   REFERENCES users(id)                ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_invdoc_order ON invoice_documents(order_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_invdoc_operation ON invoice_documents(operation_id)`); } catch (e) { migrationNote(e); }
  // The recorded invoice (`invoices` row) a generated invoice is filed as
  try { db.exec(`ALTER TABLE invoice_documents ADD COLUMN invoice_id INTEGER`); } catch (e) { migrationNote(e); }
  // 'draft' = saved work in progress (no PDF, not filed); 'final' = generated
  try { db.exec(`ALTER TABLE invoice_documents ADD COLUMN status TEXT NOT NULL DEFAULT 'final'`); } catch (e) { migrationNote(e); }

  try {
    db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Commercial Invoice')`).run();
  } catch { /* ignore */ }

  // ── Customer / supplier details ─────────────────────────────────────────
  // VAT number and contact person, filled by hand or from their documents
  for (const table of ['customers', 'suppliers']) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN vat_number TEXT`); } catch (e) { migrationNote(e); }
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN contact_person TEXT`); } catch (e) { migrationNote(e); }
  }
  // The name a supplier record was first opened under from the Suppliers list,
  // so it is still found there after being renamed on its Details tab
  try { db.exec(`ALTER TABLE suppliers ADD COLUMN opened_as TEXT`); } catch (e) { migrationNote(e); }
  // What the AI read off a document, so a document is only ever read once
  db.exec(`
    CREATE TABLE IF NOT EXISTS party_extractions (
      source_key TEXT PRIMARY KEY,
      result TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);

  // ── Operation category ──────────────────────────────────────────────────
  // 'blending' or 'trading'; NULL for operations created before the choice existed.
  try { db.exec(`ALTER TABLE operations ADD COLUMN category TEXT`); } catch (e) { migrationNote(e); }
  // New Operation → "Start from a previous operation": the operation it was copied from
  try { db.exec(`ALTER TABLE operations ADD COLUMN duplicated_from INTEGER`); } catch (e) { migrationNote(e); }
  // A date the user sets on the operation; blank = the order date, else when it was created
  try { db.exec(`ALTER TABLE operations ADD COLUMN operation_date TEXT`); } catch (e) { migrationNote(e); }

  // ── Supplier purchase orders ────────────────────────────────────────────
  // Trading operations buy the customer's order from a supplier. Same shape and
  // PDF builder as order_confirmations.
  db.exec(`
    CREATE TABLE IF NOT EXISTS purchase_orders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number TEXT NOT NULL UNIQUE,
      order_id INTEGER,
      operation_id INTEGER,
      supplier_id INTEGER,
      data TEXT NOT NULL,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      sent_to TEXT,
      sent_at TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (order_id)     REFERENCES orders(id)               ON DELETE CASCADE,
      FOREIGN KEY (operation_id) REFERENCES operations(id)           ON DELETE SET NULL,
      FOREIGN KEY (supplier_id)  REFERENCES suppliers(id)            ON DELETE SET NULL,
      FOREIGN KEY (document_id)  REFERENCES operation_documents(id)  ON DELETE SET NULL,
      FOREIGN KEY (created_by)   REFERENCES users(id)                ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_po_order ON purchase_orders(order_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_po_operation ON purchase_orders(operation_id)`); } catch (e) { migrationNote(e); }

  try {
    db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Purchase Order')`).run();
  } catch { /* ignore */ }

  // Packing lists — one per generated invoice, filed as <operation#>PL.pdf
  db.exec(`
    CREATE TABLE IF NOT EXISTS packing_lists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      pl_number TEXT NOT NULL UNIQUE,
      invoice_document_id INTEGER,
      order_id INTEGER,
      operation_id INTEGER,
      data TEXT NOT NULL,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoice_document_id) REFERENCES invoice_documents(id) ON DELETE SET NULL,
      FOREIGN KEY (order_id)     REFERENCES orders(id)              ON DELETE CASCADE,
      FOREIGN KEY (operation_id) REFERENCES operations(id)          ON DELETE SET NULL,
      FOREIGN KEY (document_id)  REFERENCES operation_documents(id) ON DELETE SET NULL,
      FOREIGN KEY (created_by)   REFERENCES users(id)               ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_pl_invoice ON packing_lists(invoice_document_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_pl_operation ON packing_lists(operation_id)`); } catch (e) { migrationNote(e); }
  // Draft until the BL is in, then final
  try { db.exec(`ALTER TABLE packing_lists ADD COLUMN status TEXT NOT NULL DEFAULT 'draft'`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE packing_lists ADD COLUMN finalized_at TEXT`); } catch (e) { migrationNote(e); }
  // The final PDF is its own document: the (watermarked) draft stays filed beside it
  try {
    db.exec(`ALTER TABLE packing_lists ADD COLUMN final_file_path TEXT`);
    db.exec(`ALTER TABLE packing_lists ADD COLUMN final_file_name TEXT`);
    db.exec(`ALTER TABLE packing_lists ADD COLUMN final_document_id INTEGER`);
    // PLs finalized before this held their final PDF in the draft slot
    db.exec(`
      UPDATE packing_lists SET final_file_path = file_path, final_file_name = file_name, final_document_id = document_id,
        file_path = NULL, file_name = NULL, document_id = NULL
      WHERE status = 'final' AND file_path IS NOT NULL
    `);
  } catch (_) { /* columns may already exist */ }
  try {
    db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Bill of Lading')`).run();
  } catch { /* ignore */ }
  try {
    db.prepare(`INSERT OR IGNORE INTO document_categories (name) VALUES ('Packing list')`).run();
  } catch { /* ignore */ }

  // ── Issuing entities ────────────────────────────────────────────────────
  // The entity is derived from the operation number (SOBE… / SONL…) and decides
  // the address, VAT/KVK and bank block printed on every document. Supersedes
  // the single-entity 'order_confirmation_defaults' key.
  try {
    db.prepare(`DELETE FROM app_settings WHERE key IN ('order_confirmation_company', 'order_confirmation_defaults')`).run();
    db.prepare(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('company_entity_BE', ?)`).run(
      JSON.stringify({
        company_name: 'TripleW BV',
        company_address1: 'Innovatiestraat 1',
        company_address2: '2030 Antwerpen, Belgium',
        company_address3: '',
        company_tel: '+1 414 467 7341',
        company_email: 'denis@triplew.co',
        company_vat: 'BE0725717772',
        company_kvk: '',
        bank_name: 'ING Belgium NV/SA',
        iban: 'BE53 3631 9783 2853',
        bic: 'BBRUBEBB',
        bank_address: 'Marnixlaan 25, 1000 Brussels, Belgium',
        delivery_address: 'TRIPLEW, Innovatiestraat 1, 2030 Antwerp, Belgium',
        delivery_contact: '',
      })
    );
    db.prepare(`INSERT OR IGNORE INTO app_settings (key, value) VALUES ('company_entity_NL', ?)`).run(
      JSON.stringify({
        company_name: 'TripleW NL BV',
        company_address1: 'Kalmoesberg 3',
        company_address2: '4708KN Roosendaal',
        company_address3: 'Netherlands',
        company_tel: '+1 414 467 7341',
        company_email: 'denis@triplew.co',
        company_vat: '866836974B01',
        company_kvk: '94614342',
        bank_name: 'ING Bank NV - Foreign Operations',
        iban: 'NL55 INGB 0107 6779 54',
        bic: 'INGBNL2A',
        bank_address: 'PO Box 1800, 1000 BV Amsterdam, Netherlands',
        delivery_address: '',
        delivery_contact: '',
      })
    );
  } catch { /* ignore */ }

  // The Dutch entity was seeded with an empty bank block, so every NL invoice
  // printed without payment details. Fill it in where it was never set — an
  // entity whose bank someone has since entered is left alone.
  try {
    const row = db.prepare(`SELECT value FROM app_settings WHERE key = 'company_entity_NL'`).get() as any;
    if (row?.value) {
      const profile = JSON.parse(row.value);
      if (!String(profile.bank_name || '').trim() && !String(profile.iban || '').trim()) {
        profile.bank_name = 'ING Bank NV - Foreign Operations';
        profile.iban = 'NL55 INGB 0107 6779 54';
        profile.bic = 'INGBNL2A';
        profile.bank_address = 'PO Box 1800, 1000 BV Amsterdam, Netherlands';
        db.prepare(`UPDATE app_settings SET value = ? WHERE key = 'company_entity_NL'`).run(JSON.stringify(profile));
        console.log('[db] Filled in the Dutch entity bank details');
      }
    }
  } catch { /* ignore */ }

  // ── TripleW entities (editable, one account per currency) ──────────────
  // Supersedes the company_entity_* settings: seeded from them once, after
  // which the TripleW Details page owns the data.
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_entities (
      code TEXT PRIMARY KEY,
      company_name TEXT NOT NULL,
      address1 TEXT, address2 TEXT, address3 TEXT,
      tel TEXT, email TEXT, vat TEXT, kvk TEXT,
      contact_person TEXT,
      bank_name TEXT, bank_address TEXT,
      usd_account TEXT, usd_bic TEXT,
      eur_account TEXT, eur_bic TEXT,
      delivery_address TEXT,
      is_default INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  // Several banks per entity (JSON list); the bank columns above always hold the
  // default one, which is what documents print
  try { db.exec(`ALTER TABLE company_entities ADD COLUMN banks TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE company_entities ADD COLUMN default_bank INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }
  try {
    const count = (db.prepare('SELECT COUNT(*) as n FROM company_entities').get() as any).n;
    if (!count) {
      for (const code of ['BE', 'NL']) {
        const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(`company_entity_${code}`) as any;
        let p: any = {};
        try { p = row?.value ? JSON.parse(row.value) : {}; } catch { /* keep empty */ }
        db.prepare(`
          INSERT INTO company_entities (code, company_name, address1, address2, address3, tel, email, vat, kvk,
            contact_person, bank_name, bank_address, usd_account, usd_bic, eur_account, eur_bic, delivery_address, is_default)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', '', ?, ?, ?, ?)
        `).run(
          code, p.company_name || (code === 'BE' ? 'TripleW BV' : 'TripleW NL BV'),
          p.company_address1 || '', p.company_address2 || '', p.company_address3 || '',
          p.company_tel || '', p.company_email || '', p.company_vat || '', p.company_kvk || '',
          p.delivery_contact || '', p.bank_name || '', p.bank_address || '',
          // The accounts on record are the EUR ones; USD is entered on the page
          p.iban || '', p.bic || '', p.delivery_address || '', code === 'BE' ? 1 : 0
        );
      }
      console.log('[db] Seeded company_entities from settings');
    }
  } catch (err: any) { console.error('[db] company_entities seed failed:', err?.message); }

  // ── Per-customer document profiles ──────────────────────────────────────
  // A customer may trade as several legal entities (Distribuidora del Caribe
  // has a Costa Rican and a Guatemalan arm), so defaults are held per profile.
  db.exec(`
    CREATE TABLE IF NOT EXISTS customer_document_profiles (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      customer_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      is_default INTEGER NOT NULL DEFAULT 0,
      data TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE CASCADE
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_cdp_customer ON customer_document_profiles(customer_id)`); } catch (e) { migrationNote(e); }

  // The buyer entity as written on the scanned order — the surest way to tell
  // which of a customer's legal arms an order belongs to.
  try { db.exec(`ALTER TABLE orders ADD COLUMN client_entity_name TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE orders ADD COLUMN client_tax_id TEXT`); } catch (e) { migrationNote(e); }

  // Which profile a document was drafted from, so regenerating never switches entity
  try { db.exec(`ALTER TABLE order_confirmations ADD COLUMN profile_id INTEGER`); } catch (e) { migrationNote(e); }
  // 'draft' = saved form only (no PDF, not filed); 'final' = generated and filed
  try { db.exec(`ALTER TABLE order_confirmations ADD COLUMN status TEXT NOT NULL DEFAULT 'final'`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN status TEXT NOT NULL DEFAULT 'final'`); } catch (e) { migrationNote(e); }
  // Edits saved as a draft on top of an already generated document — the filed PDF stays as it was
  for (const table of ['invoice_documents', 'order_confirmations', 'purchase_orders']) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN draft_data TEXT`); } catch (e) { migrationNote(e); }
  }
  try { db.exec(`ALTER TABLE invoice_documents ADD COLUMN profile_id INTEGER`); } catch (e) { migrationNote(e); }

  // ── Repair FK references broken by an old rebuild migration ─────────────
  // `ALTER TABLE invoices RENAME TO invoices_old` also rewrites the FK clauses
  // of tables pointing at it, so dropping the temp table left wire_transfers
  // and payments referencing a table that no longer exists. Harmless while
  // foreign keys were off; fatal now that they are enforced.
  // The new table is filled beside the old one and swapped in, all in one
  // transaction: a failure leaves the old table and its rows where they were.
  for (const [table, createSql] of [
    ['wire_transfers', `CREATE TABLE wire_transfers_rebuild (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      transfer_date TEXT NOT NULL,
      bank_reference TEXT,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
      approved_by INTEGER,
      approved_at TEXT,
      rejection_reason TEXT,
      file_path TEXT,
      file_name TEXT,
      notes TEXT,
      fx_rate REAL,
      eur_amount REAL,
      currency TEXT,
      split_group TEXT,
      split_total REAL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT,
      FOREIGN KEY (approved_by) REFERENCES users(id) ON DELETE SET NULL
    )`],
    ['payments', `CREATE TABLE payments_rebuild (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      invoice_id INTEGER NOT NULL,
      amount REAL NOT NULL,
      payment_date TEXT NOT NULL,
      payment_method TEXT NOT NULL,
      reference TEXT,
      notes TEXT,
      file_path TEXT,
      file_name TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      fx_rate REAL,
      eur_amount REAL,
      FOREIGN KEY (invoice_id) REFERENCES invoices(id) ON DELETE RESTRICT
    )`],
  ] as Array<[string, string]>) {
    const columnsOf = (t: string) => db.prepare(`PRAGMA table_info(${t})`).all() as any[];
    try {
      const info = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name=?").get(table) as any;
      if (info?.sql?.includes('invoices_old')) {
        db.exec(`PRAGMA foreign_keys = OFF`, true); // has no effect inside a transaction
        db.transaction(() => {
          db.exec(`DROP TABLE IF EXISTS ${table}_rebuild`, true);
          db.exec(createSql, true);
          // A column added to the table later but not to the definition above is carried over too
          const known = new Set(columnsOf(`${table}_rebuild`).map(c => c.name));
          for (const c of columnsOf(table)) {
            if (!known.has(c.name)) db.exec(`ALTER TABLE ${table}_rebuild ADD COLUMN ${c.name} ${c.type}`, true);
          }
          const cols = columnsOf(table).map(c => c.name).join(', ');
          db.exec(`INSERT INTO ${table}_rebuild (${cols}) SELECT ${cols} FROM ${table}`, true);
          db.exec(`DROP TABLE ${table}`, true);
          db.exec(`ALTER TABLE ${table}_rebuild RENAME TO ${table}`, true);
        })();
        db.saveToDisk();
        console.log(`[db] Repaired dangling invoices_old reference on ${table}`);
      }
    } catch (err: any) {
      console.error(`[db] Failed to repair ${table}: ${err?.message || err}`);
    } finally {
      try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch { /* ignore */ }
    }

    // An earlier version of this repair (22 Dec 2026 – 1 Jan 2027) could stop
    // half way, leaving the rows in <table>_fixup and the real table empty:
    // put them back. A row entered again by hand since then is not doubled; a
    // row whose invoice is gone stays in <table>_fixup.
    try {
      const fixup = `${table}_fixup`;
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(fixup)) continue;
      const dateCol = table === 'payments' ? 'payment_date' : 'transfer_date';
      let restored = 0, already = 0, left = 0;
      db.exec(`PRAGMA foreign_keys = OFF`, true); // the fixup table still points at invoices_old
      db.transaction(() => {
        const present = new Set(columnsOf(table).map(c => c.name));
        const cols = columnsOf(fixup).map(c => c.name).filter(c => present.has(c));
        const key = (r: any) => `${r.invoice_id}|${r.amount}|${r[dateCol]}`;
        const current = db.prepare(`SELECT id, invoice_id, amount, ${dateCol} FROM ${table}`).all() as any[];
        const entered = new Set(current.map(key));
        const ids = new Set(current.map(r => Number(r.id)));
        for (const row of db.prepare(`SELECT * FROM ${fixup} ORDER BY id`).all() as any[]) {
          if (!db.prepare('SELECT 1 FROM invoices WHERE id = ?').get(row.invoice_id)) { left++; continue; }
          if (entered.has(key(row))) already++;
          else {
            const use = ids.has(Number(row.id)) ? cols.filter(c => c !== 'id') : cols; // id taken → a new one
            const r = db.prepare(`INSERT INTO ${table} (${use.join(', ')}) VALUES (${use.map(() => '?').join(', ')})`).run(...use.map(c => row[c]));
            ids.add(Number(r.lastInsertRowid));
            restored++;
          }
          db.prepare(`DELETE FROM ${fixup} WHERE id = ?`).run(row.id);
        }
        if (!left) db.exec(`DROP TABLE ${fixup}`, true);
      })();
      db.saveToDisk();
      if (restored || already || left) console.log(`[db] ${fixup}: ${restored} row(s) put back in ${table}, ${already} already entered again, ${left} without an invoice left there`);
    } catch (err: any) {
      console.error(`[db] Failed to put back the rows of ${table}_fixup: ${err?.message || err}`);
    } finally {
      try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch { /* ignore */ }
    }
  }
  // The index goes with a rebuilt table
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_wire_transfers_split ON wire_transfers(split_group)`); } catch (e) { migrationNote(e); }

  // One-off sweep of rows orphaned while foreign keys were silently disabled
  // (sql.js export() resets the pragma — see enableForeignKeys). Cascades work
  // from now on, but the historic debris has to be cleared explicitly.
  try {
    const sweeps: Array<[string, string]> = [
      ['order_items',                 'DELETE FROM order_items WHERE order_id NOT IN (SELECT id FROM orders)'],
      ['order_confirmations',         'DELETE FROM order_confirmations WHERE order_id IS NOT NULL AND order_id NOT IN (SELECT id FROM orders)'],
      ['invoice_documents',           'DELETE FROM invoice_documents WHERE order_id IS NOT NULL AND order_id NOT IN (SELECT id FROM orders)'],
      ['operation_documents',         'DELETE FROM operation_documents WHERE operation_id NOT IN (SELECT id FROM operations)'],
      ['customer_document_profiles',  'DELETE FROM customer_document_profiles WHERE customer_id NOT IN (SELECT id FROM customers)'],
      ['wire_transfers',              'DELETE FROM wire_transfers WHERE invoice_id NOT IN (SELECT id FROM invoices)'],
    ];
    const cleared: string[] = [];
    for (const [label, sql] of sweeps) {
      try {
        const removed = db.prepare(sql).run().changes;
        if (removed > 0) cleared.push(`${label}: ${removed}`);
      } catch { /* table may not exist on an older DB */ }
    }
    if (cleared.length) console.log(`[db] Removed orphaned rows — ${cleared.join(', ')}`);

    // Dangling *pointers* are the other half of the damage: a row that survives
    // but references something deleted. `operations.order_id` is the visible one
    // — the UI renders a ghost order for it — but every nullable FK that was
    // never enforced can be in this state.
    const pointers: Array<[string, string, string]> = [
      ['operations', 'order_id',     'orders'],
      ['operations', 'customer_id',  'customers'],
      ['operations', 'supplier_id',  'suppliers'],
      ['shipments',  'order_id',     'orders'],
      ['shipments',  'customer_id',  'customers'],
      ['shipments',  'supplier_id',  'suppliers'],
      ['orders',     'customer_id',  'customers'],
      ['orders',     'supplier_id',  'suppliers'],
      ['invoices',   'customer_id',  'customers'],
      ['invoices',   'supplier_id',  'suppliers'],
      // invoices.operation_id has no FK at all — it was added by a plain ALTER
      ['invoices',   'operation_id', 'operations'],
      ['working_capital_forecasts', 'operation_id', 'operations'],
    ];
    const nulled: string[] = [];
    for (const [table, column, target] of pointers) {
      try {
        const changed = db.prepare(
          `UPDATE ${table} SET ${column} = NULL WHERE ${column} IS NOT NULL AND ${column} NOT IN (SELECT id FROM ${target})`
        ).run().changes;
        if (changed > 0) nulled.push(`${table}.${column}: ${changed}`);
      } catch { /* table or column may not exist on an older DB */ }
    }
    if (nulled.length) console.log(`[db] Cleared dangling references — ${nulled.join(', ')}`);

    // status_history has no FK to any of its entities, so its rows outlive them
    for (const [entity, table] of [
      ['order', 'orders'], ['invoice', 'invoices'],
      ['shipment', 'shipments'], ['production', 'production_batches'],
    ] as Array<[string, string]>) {
      try {
        const stale = db.prepare(
          `DELETE FROM status_history WHERE entity_type = ? AND entity_id NOT IN (SELECT id FROM ${table})`
        ).run(entity).changes;
        if (stale > 0) console.log(`[db] Removed ${stale} status_history row(s) for deleted ${entity}s`);
      } catch { /* table may not exist */ }
    }
  } catch { /* best effort */ }

  seedCustomerDocumentProfiles();

  // Keep old demo_expenses table for backward compat (won't be used by new code)

  // Backfill: derive month from issue_date for invoices that have a date but no month
  try {
    db.prepare(`
      UPDATE demo_invoices SET month = SUBSTR(issue_date, 1, 7)
      WHERE (month IS NULL OR month = '') AND issue_date IS NOT NULL AND issue_date != '' AND LENGTH(issue_date) >= 7
    `).run();
  } catch { /* ignore */ }

  // Fix: reset unrealistic VAT amounts for PDF-only invoices (no XML source)
  // Belgian max VAT is 21%, so anything above 22% of amount is likely a parsing error
  try {
    db.prepare(`
      UPDATE demo_invoices SET vat_amount = 0
      WHERE (xml_filename IS NULL OR xml_filename = '')
        AND vat_amount > amount * 0.22
        AND amount > 0
    `).run();
  } catch { /* ignore */ }

  // Non-commercial operations: samples to customers, shipping with raw-material
  // suppliers / blenders — numbered NCO<entity><year><nnn>, kept apart from
  // `operations` so they never count as sales
  db.exec(`
    CREATE TABLE IF NOT EXISTS non_commercial_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nco_number TEXT UNIQUE NOT NULL,
      entity TEXT NOT NULL,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL,
      type TEXT NOT NULL CHECK (type IN ('samples', 'shipping')),
      customer_id INTEGER,
      supplier_id INTEGER,
      nco_date TEXT,
      notes TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL,
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    )
  `);

  // NCO samples: lines (the generators' source — an NCO has no order) and documents
  try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN items TEXT`); } catch (e) { migrationNote(e); }
  // Where the NCO stands (routes/non-commercial-operations.ts NCO_STATUSES)
  try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN status TEXT NOT NULL DEFAULT 'requested'`); } catch (e) { migrationNote(e); }
  // Shipping NCOs: where the goods go from and to (free text)
  try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN ship_from TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN ship_to TEXT`); } catch (e) { migrationNote(e); }
  // Shipping NCOs: a supplier typed freely instead of picked from the list
  try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN supplier_text TEXT`); } catch (e) { migrationNote(e); }
  // Shipping NCOs: what each end is — 'supplier' (ref = supplier id), 'entity' (ref = TripleW entity code) or
  // 'text' (typed); ship_from / ship_to hold the name
  for (const col of ['ship_from_kind', 'ship_from_ref', 'ship_to_kind', 'ship_to_ref']) {
    try { db.exec(`ALTER TABLE non_commercial_operations ADD COLUMN ${col} TEXT`); } catch (e) { migrationNote(e); }
  }
  db.exec(`
    CREATE TABLE IF NOT EXISTS nco_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nco_id INTEGER NOT NULL,
      category_id INTEGER,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (nco_id) REFERENCES non_commercial_operations(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES document_categories(id) ON DELETE SET NULL
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_nco_docs_nco ON nco_documents(nco_id)`); } catch (e) { migrationNote(e); }
  // Generated OC / invoice / PL for an NCO, filed under it (nco_document_id)
  for (const table of ['order_confirmations', 'invoice_documents', 'packing_lists', 'purchase_orders']) {
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN nco_id INTEGER`); } catch (e) { migrationNote(e); }
    try { db.exec(`ALTER TABLE ${table} ADD COLUMN nco_document_id INTEGER`); } catch (e) { migrationNote(e); }
  }
  try { db.exec(`ALTER TABLE packing_lists ADD COLUMN final_nco_document_id INTEGER`); } catch (e) { migrationNote(e); }

  // Inventory → Documents: MSDS / product specification sheets / declarations,
  // each linked to any number of products (none = general, applies to all);
  // copied into an operation's documents when needed
  const productDocumentsSql = (table: string) => `
    CREATE TABLE ${table} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      kind TEXT NOT NULL CHECK (kind IN ('msds', 'pds', 'declaration', 'coa', 'other')),
      title TEXT,
      doc_code TEXT,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      sha256 TEXT,
      uploaded_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (uploaded_by) REFERENCES users(id) ON DELETE SET NULL
    )`;
  const productDocLinksSql = `
    CREATE TABLE IF NOT EXISTS product_document_products (
      document_id INTEGER NOT NULL,
      product_id INTEGER NOT NULL,
      PRIMARY KEY (document_id, product_id),
      FOREIGN KEY (document_id) REFERENCES product_documents(id) ON DELETE CASCADE,
      FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
    )`;
  const oldDocsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='product_documents'").get() as any)?.sql as string | undefined;
  if (!oldDocsSql) {
    db.exec(productDocumentsSql('product_documents'));
  } else if (oldDocsSql.includes('product_id')) {
    // One product per document → many-to-many; kind gains 'declaration'.
    // Build the new table under a temp name, then drop + rename (renaming the
    // OLD table would rewrite other tables' FK clauses to point at it).
    try {
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        BEGIN;
        ${productDocumentsSql('product_documents_new')};
        INSERT INTO product_documents_new (id, kind, file_path, file_name, notes, uploaded_by, created_at, updated_at)
          SELECT id, kind, file_path, file_name, notes, uploaded_by, created_at, updated_at FROM product_documents;
        ${productDocLinksSql};
        INSERT OR IGNORE INTO product_document_products (document_id, product_id) SELECT id, product_id FROM product_documents;
        DROP TABLE product_documents;
        ALTER TABLE product_documents_new RENAME TO product_documents;
        COMMIT;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      db.saveToDisk();
      console.log('[db] product_documents migrated to many-to-many product links');
    } catch (err: any) {
      console.error(`[db] Failed to migrate product_documents: ${err?.message || err}`);
      try { db.exec(`ROLLBACK`, true); } catch { /* not in a transaction */ }
      try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch { /* ignore */ }
    }
  }
  db.exec(productDocLinksSql);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_product_doc_links_product ON product_document_products(product_id)`); } catch (e) { migrationNote(e); }

  // The library's kind gains 'coa' (Inventory → Documents → COA). Rebuilt from
  // its own stored SQL so later-added columns survive; the links keep pointing
  // at product_documents by name.
  try {
    const docsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='product_documents'").get() as any)?.sql as string | undefined;
    if (docsSql && !docsSql.includes("'coa'")) {
      const cols = (db.prepare(`PRAGMA table_info(product_documents)`).all() as any[]).map(c => c.name).join(', ');
      const createNew = docsSql
        .replace(/CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)\s*\)/i, (_m, list) => `CHECK (kind IN (${list}, 'coa'))`)
        .replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?["`]?product_documents["`]?/i, 'CREATE TABLE product_documents_new');
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      try {
        db.exec(`
          BEGIN;
          ${createNew};
          INSERT INTO product_documents_new (${cols}) SELECT ${cols} FROM product_documents;
          DROP TABLE product_documents;
          ALTER TABLE product_documents_new RENAME TO product_documents;
          COMMIT;
        `, true);
        db.saveToDisk();
        console.log("[db] product_documents kind can be 'coa'");
      } catch (err: any) {
        console.error(`[db] Failed to add the COA kind: ${err?.message || err}`);
        try { db.exec(`ROLLBACK`, true); } catch { /* not in a transaction */ }
      }
      db.exec(`PRAGMA foreign_keys = ON`, true);
    }
  } catch (_) { /* ignore */ }

  // …and 'other' (Inventory → Documents → Other, the product page's "Other" category), the same way
  try {
    const docsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='product_documents'").get() as any)?.sql as string | undefined;
    if (docsSql && !docsSql.includes("'other'")) {
      const cols = (db.prepare(`PRAGMA table_info(product_documents)`).all() as any[]).map(c => c.name).join(', ');
      const createNew = docsSql
        .replace(/CHECK\s*\(\s*kind\s+IN\s*\(([^)]*)\)\s*\)/i, (_m, list) => `CHECK (kind IN (${list}, 'other'))`)
        .replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?["`]?product_documents["`]?/i, 'CREATE TABLE product_documents_new');
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      try {
        db.exec(`
          BEGIN;
          ${createNew};
          INSERT INTO product_documents_new (${cols}) SELECT ${cols} FROM product_documents;
          DROP TABLE product_documents;
          ALTER TABLE product_documents_new RENAME TO product_documents;
          COMMIT;
        `, true);
        db.saveToDisk();
        console.log("[db] product_documents kind can be 'other'");
      } catch (err: any) {
        console.error(`[db] Failed to add the Other kind: ${err?.message || err}`);
        try { db.exec(`ROLLBACK`, true); } catch { /* not in a transaction */ }
      }
      db.exec(`PRAGMA foreign_keys = ON`, true);
    }
  } catch (_) { /* ignore */ }

  // products.sku optional: products added from the document library get their
  // SKU later. Rebuilt from its own stored SQL so later-added columns survive.
  try {
    const productsSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='products'").get() as any)?.sql as string | undefined;
    const skuRequired = /sku\s+TEXT\s+UNIQUE\s+NOT\s+NULL/i;
    if (productsSql && skuRequired.test(productsSql)) {
      const cols = (db.prepare(`PRAGMA table_info(products)`).all() as any[]).map(c => c.name).join(', ');
      const createNew = productsSql
        .replace(skuRequired, 'sku TEXT UNIQUE')
        .replace(/CREATE TABLE\s+(IF NOT EXISTS\s+)?["`]?products["`]?/i, 'CREATE TABLE products_new');
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      try {
        db.exec(`
          BEGIN;
          ${createNew};
          INSERT INTO products_new (${cols}) SELECT ${cols} FROM products;
          DROP TABLE products;
          ALTER TABLE products_new RENAME TO products;
          COMMIT;
        `, true);
        db.saveToDisk();
        console.log('[db] products.sku made optional');
      } catch (err: any) {
        console.error(`[db] Failed to make products.sku optional: ${err?.message || err}`);
        try { db.exec(`ROLLBACK`, true); } catch { /* not in a transaction */ }
      }
      db.exec(`PRAGMA foreign_keys = ON`, true);
    }
  } catch (_) {
    try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch (_) {}
  }

  // Declarations generated per operation (any number), drafted from a library
  // declaration, an earlier one or an uploaded file; final = PDF filed under
  // the operation as category Declaration
  // … or for a non-commercial operation (nco_id, filed in nco_documents)
  const declarationsSql = (table: string) => `
    CREATE TABLE ${table} (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      operation_id INTEGER,
      nco_id INTEGER,
      title TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'final')),
      data TEXT NOT NULL,
      draft_data TEXT,
      source TEXT,
      file_path TEXT,
      file_name TEXT,
      document_id INTEGER,
      nco_document_id INTEGER,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (operation_id)    REFERENCES operations(id)               ON DELETE CASCADE,
      FOREIGN KEY (nco_id)          REFERENCES non_commercial_operations(id) ON DELETE CASCADE,
      FOREIGN KEY (document_id)     REFERENCES operation_documents(id)      ON DELETE SET NULL,
      FOREIGN KEY (nco_document_id) REFERENCES nco_documents(id)            ON DELETE SET NULL,
      FOREIGN KEY (created_by)      REFERENCES users(id)                    ON DELETE SET NULL
    )`;
  const oldDeclSql = (db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='declarations'").get() as any)?.sql as string | undefined;
  if (!oldDeclSql) {
    db.exec(declarationsSql('declarations'));
  } else if (!oldDeclSql.includes('nco_id')) {
    // Built under a temp name, then drop + rename (nothing references declarations)
    try {
      db.exec(`PRAGMA foreign_keys = OFF`, true);
      db.exec(`
        BEGIN;
        ${declarationsSql('declarations_new')};
        INSERT INTO declarations_new (id, operation_id, title, status, data, draft_data, source, file_path, file_name, document_id, created_by, created_at, updated_at)
          SELECT id, operation_id, title, status, data, draft_data, source, file_path, file_name, document_id, created_by, created_at, updated_at FROM declarations;
        DROP TABLE declarations;
        ALTER TABLE declarations_new RENAME TO declarations;
        COMMIT;
      `, true);
      db.exec(`PRAGMA foreign_keys = ON`, true);
      db.saveToDisk();
      console.log('[db] declarations can belong to a non-commercial operation');
    } catch (err: any) {
      console.error(`[db] Failed to migrate declarations: ${err?.message || err}`);
      try { db.exec(`ROLLBACK`, true); } catch { /* not in a transaction */ }
      try { db.exec(`PRAGMA foreign_keys = ON`, true); } catch { /* ignore */ }
    }
  }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_declarations_operation ON declarations(operation_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_declarations_nco ON declarations(nco_id)`); } catch (e) { migrationNote(e); }
  // The generator also makes COAs: kind 'declaration' | 'coa'
  try { db.exec(`ALTER TABLE declarations ADD COLUMN kind TEXT NOT NULL DEFAULT 'declaration'`); } catch (e) { migrationNote(e); }

  // Supplier → Documents: certificates, contracts, specs… kept on the supplier;
  // the General document tile on an operation / NCO copies them in
  db.exec(`
    CREATE TABLE IF NOT EXISTS supplier_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      supplier_id INTEGER NOT NULL,
      title TEXT,
      doc_type TEXT,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      uploaded_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE CASCADE
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_supplier_docs_supplier ON supplier_documents(supplier_id)`); } catch (e) { migrationNote(e); }
  // Archive: every file a user deleted or replaced, moved to uploads/archive (lib/archive.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS archived_files (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      section TEXT NOT NULL,
      context TEXT,
      file_name TEXT NOT NULL,
      stored_name TEXT NOT NULL,
      size INTEGER,
      reason TEXT NOT NULL DEFAULT 'deleted',
      deleted_by_id INTEGER,
      deleted_by_name TEXT,
      deleted_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_archived_files_deleted ON archived_files(deleted_at)`); } catch (e) { migrationNote(e); }
  // TripleW Details → Account ownership documents: bank letters per entity, with what was read off them
  db.exec(`
    CREATE TABLE IF NOT EXISTS company_entity_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_code TEXT NOT NULL,
      title TEXT,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      extracted TEXT,
      read_error TEXT,
      notes TEXT,
      uploaded_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    )
  `);
  for (const name of ['COA', 'General document']) {
    try { db.prepare('INSERT OR IGNORE INTO document_categories (name) VALUES (?)').run(name); } catch (_) { /* ignore */ }
  }

  // Technology operations (TO…): services reimbursed on expenses, invoiced as TI… (routes/technology-operations.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS technology_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      to_number TEXT UNIQUE NOT NULL,
      entity TEXT NOT NULL,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      customer_id INTEGER,
      title TEXT,
      to_date TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      notes TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (customer_id) REFERENCES customers(id) ON DELETE SET NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS technology_expenses (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      to_id INTEGER NOT NULL,
      expense_date TEXT,
      supplier_name TEXT,
      reference TEXT,
      description TEXT,
      net_amount REAL NOT NULL DEFAULT 0,
      vat_amount REAL,
      total_amount REAL,
      currency TEXT NOT NULL DEFAULT 'EUR',
      fx_rate REAL,
      eur_amount REAL,
      file_path TEXT,
      file_name TEXT,
      sha256 TEXT,
      read_by TEXT,
      read_warning TEXT,
      invoice_document_id INTEGER,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (to_id) REFERENCES technology_operations(id) ON DELETE CASCADE
    )
  `);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tech_expenses_to ON technology_expenses(to_id)`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoice_documents ADD COLUMN to_id INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN technology_operation_id INTEGER`); } catch (e) { migrationNote(e); }
  // "Amount settled": a short payment's remainder closed on purpose (bank fees, a deduction…) — not money received
  try { db.exec(`ALTER TABLE invoices ADD COLUMN settled_amount REAL`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN settled_note TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN settled_at TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE invoices ADD COLUMN settled_by TEXT`); } catch (e) { migrationNote(e); }
  // A fresh database loses quantity_mt in the invoices CHECK rebuild above — add it back
  try { db.exec(`ALTER TABLE invoices ADD COLUMN quantity_mt REAL`); } catch (e) { migrationNote(e); }

  // Project expenses: supplier invoices (domain 'project') mirrored as technology operation expenses
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN to_id INTEGER`); } catch (e) { migrationNote(e); }
  // Supplier invoice PDF as a file in uploads/supplier-invoices (lib/demoPdf.ts) instead of base64 in embedded_pdf
  try { db.exec(`ALTER TABLE demo_invoices ADD COLUMN pdf_file TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE technology_expenses ADD COLUMN demo_invoice_id INTEGER`); } catch (e) { migrationNote(e); }
  // Admin / Employees / Consumables / Logistics … (lib/expenseCategories.ts)
  try { db.exec(`ALTER TABLE technology_expenses ADD COLUMN expense_category TEXT`); } catch (e) { migrationNote(e); }
  // An expense billed on an invoice not generated here (uploaded / linked customer invoice of the TO)
  try { db.exec(`ALTER TABLE technology_expenses ADD COLUMN billed_invoice_id INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_tech_expenses_demo_invoice ON technology_expenses(demo_invoice_id)`); } catch (e) { migrationNote(e); }

  // Purchase operations (PO<year><nnnn>): a purchase from a supplier, its PO + the supplier's documents (routes/purchase-operations.ts)
  db.exec(`
    CREATE TABLE IF NOT EXISTS purchase_operations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      po_number TEXT UNIQUE NOT NULL,
      year INTEGER NOT NULL,
      seq INTEGER NOT NULL DEFAULT 0,
      supplier_id INTEGER,
      supplier_name TEXT,
      po_date TEXT,
      notes TEXT,
      created_by INTEGER,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (supplier_id) REFERENCES suppliers(id) ON DELETE SET NULL
    )
  `);
  db.exec(`
    CREATE TABLE IF NOT EXISTS purchase_operation_documents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      purchase_operation_id INTEGER NOT NULL,
      category_id INTEGER,
      file_path TEXT NOT NULL,
      file_name TEXT NOT NULL,
      notes TEXT,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      FOREIGN KEY (purchase_operation_id) REFERENCES purchase_operations(id) ON DELETE CASCADE,
      FOREIGN KEY (category_id) REFERENCES document_categories(id) ON DELETE SET NULL
    )
  `);
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN purchase_operation_id INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN purchase_operation_document_id INTEGER`); } catch (e) { migrationNote(e); }
  // The customer order a purchase operation's PO was drafted from / compared with (no FK: deleting the order keeps the PO)
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN source_order_id INTEGER`); } catch (e) { migrationNote(e); }
  // Supplier PO approval (lib/poApproval.ts): who needs it, admins' signatures, and each PO's approval state
  try { db.exec(`ALTER TABLE users ADD COLUMN po_requires_approval INTEGER NOT NULL DEFAULT 0`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE users ADD COLUMN signature_file TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approval_status TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approval_requested_by INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approval_requested_at TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approved_by INTEGER`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approved_at TEXT`); } catch (e) { migrationNote(e); }
  try { db.exec(`ALTER TABLE purchase_orders ADD COLUMN approval_note TEXT`); } catch (e) { migrationNote(e); }

  // Sign-in sessions (lib/sessions.ts): one row per signed-in browser, so a
  // logout ends the session on the server and "log out everywhere" can end all
  db.exec(`CREATE TABLE IF NOT EXISTS user_sessions (
    id TEXT PRIMARY KEY,
    user_id INTEGER NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
    idle_expires_at TEXT NOT NULL,
    expires_at TEXT NOT NULL,
    revoked_at TEXT,
    user_agent TEXT,
    ip TEXT
  )`);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id)`); } catch (e) { migrationNote(e); }

  // Security log (lib/securityLog.ts): sign-ins, failed codes, data downloads,
  // user / rights changes — who, what, when, from where (kept 2 years)
  db.exec(`CREATE TABLE IF NOT EXISTS security_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    user_id INTEGER,
    user_name TEXT,
    event TEXT NOT NULL,
    detail TEXT,
    ip TEXT
  )`);
  // Every exchange rate fetched (lib/fx.ts): a past date's rate never changes, and after a
  // restart with the services down the nearest saved rate is far better than none
  db.exec(`CREATE TABLE IF NOT EXISTS fx_rates (currency TEXT NOT NULL, date TEXT NOT NULL, rate REAL NOT NULL, fetched_at TEXT NOT NULL DEFAULT (datetime('now')), PRIMARY KEY (currency, date))`);
  try { db.exec(`CREATE INDEX IF NOT EXISTS idx_security_events_created ON security_events(created_at)`); } catch (e) { migrationNote(e); }

  // Referential integrity is only as good as the last migration — surface any
  // violation in the logs rather than letting it rot silently as it did before.
  try {
    const violations = db.prepare('PRAGMA foreign_key_check').all() as any[];
    if (violations.length) {
      const summary = violations.slice(0, 5).map(v => `${v.table}.rowid=${v.rowid} → ${v.parent}`).join(', ');
      console.warn(`[db] ⚠️  ${violations.length} foreign key violation(s): ${summary}${violations.length > 5 ? ', …' : ''}`);
    }
  } catch { /* pragma unsupported */ }

  db.saveToDisk();
}

/**
 * Seeds document defaults for the customers whose order confirmations were
 * supplied as templates. Matches on a name fragment because the DB holds short
 * trading names ("Astron Chemicals") while the documents use full legal names
 * ("Astron Chemicals SA"). Idempotent: a customer that already has a profile is
 * left untouched, so edits made in the UI are never overwritten.
 */
function seedCustomerDocumentProfiles() {
  interface SeedProfile {
    match: string;               // LIKE fragment against customers.name
    name: string;                // profile label
    country: string;             // where this entity's orders ship — used to auto-match
    shared: Record<string, string>;
    order_confirmation?: Record<string, string>;
    invoice?: Record<string, string>;
  }

  const seeds: SeedProfile[] = [
    {
      match: 'La Mesta', name: 'Default',
      country: 'France',
      shared: {
        legal_name: 'La Mesta Chimie Fine', client_code: '00FR03',
        billing_address: "1336, route de l'Estéron\nFR-06830 Gilette France",
        tax_id: 'FR62 970 802 724', eori: '',
        contact_person: 'Achref Aouini', contact_phone: '+33 6 40 28 93 18',
        contact_email: 'achref.aouini@la-mesta.com', attention: '',
      },
      order_confirmation: {
        terms: '100% payable at 45 days end of month',
        delivery: 'DDP Gilette FR',
        delivery_address: "La Mesta Chimie Fine, 1336 route de l'Estéron, FR-06830 Gilette",
        sq_suffix: 'FR', note: '',
      },
    },
    {
      match: 'Good Food Industry', name: 'Default',
      country: 'Panama',
      shared: {
        legal_name: 'Good Food Industry SA', client_code: '00PA01',
        billing_address: 'urbanizacion industrial Orillac\nc/81D Oeste local 3\n(al lado de Electrisa)\nCuidad de Panama 0819-04869 Panama',
        tax_id: '1251286-1-593257 DV63', eori: '',
        contact_person: 'Eduardo Lay', contact_phone: '+(507) 399-9280',
        contact_email: '', attention: 'Eduardo Lay',
      },
      order_confirmation: {
        terms: '100% payable at 60 days date of B/L',
        delivery: 'CIF Balboa Panama', delivery_address: '', sq_suffix: 'PA', note: '',
      },
    },
    {
      match: 'Faravelli', name: 'Default',
      country: 'Italy',
      shared: {
        legal_name: 'Giusto Faravelli SpA', client_code: '00IT02',
        billing_address: 'Giusto Faravelli SpA Società con Socio Unico\nVia Medardo Rosso 8 - 20159 Milano – Italia',
        tax_id: 'IT03224410153', eori: '',
        contact_person: 'Julia Reigada', contact_phone: '',
        contact_email: 'julia.reigada@faravelligroup.com',
        attention: 'Stefania Dicuzzo stefania.dicuzzo@faravelli.it',
      },
      order_confirmation: {
        terms: '100% payable at 60 days date of invoice',
        delivery: 'DDP Faravelli Pavia',
        delivery_address: 'SINTECO LOGISTICS SPA\nStrada Bellingera 50\n27100 – Pavia\nItalia',
        sq_suffix: 'IT', note: '',
      },
    },
    {
      match: 'Astron Chemicals', name: 'Default',
      country: 'Greece',
      shared: {
        legal_name: 'Astron Chemicals SA', client_code: '00GR01',
        billing_address: 'Thessis Kyrillos,\nGR-19300 Aspropyrgos,\nAttica, Greece',
        tax_id: '004468327', eori: 'GR094468327',
        contact_person: 'Maria Papadopoulou, Diana Liarmakopoulou',
        contact_phone: '+30 211 55 53 300', contact_email: '',
        attention: 'Melina Mamma m.mamma@astronchemicals.gr',
      },
      order_confirmation: {
        terms: '100% payable at 60 days date of B/L',
        delivery: 'CIF Piraeus Greece', delivery_address: '', sq_suffix: 'GR', note: '',
      },
    },
    {
      match: 'Lavollee', name: 'Default',
      country: 'France',
      shared: {
        legal_name: 'LAVOLLEE SAS', client_code: '00FR02',
        billing_address: '9, Rue Louis Rouquier\n92300 Levallois Perret - France',
        tax_id: 'FR00 442137345', eori: '',
        contact_person: '', contact_phone: '+33 1 4639 8888',
        contact_email: '', attention: '',
      },
      order_confirmation: {
        terms: '100% payable at 30 days', delivery: 'EXW TRIPLEW',
        delivery_address: 'TRIPLEW, Innovatiestraat 1, 2030 Antwerp, Belgium',
        sq_suffix: 'FR', note: '',
      },
    },
    {
      match: 'Distribuidora del Caribe', name: 'Costa Rica',
      country: 'Costa Rica',
      shared: {
        legal_name: 'Distribuidora del Caribe CR SA', client_code: '00CR02',
        billing_address: 'Cartago, Ochomogo, de la estación de policía 150mts norte,\n50mts suroeste y 125mts oeste, Costa Rica',
        tax_id: '310157473037', eori: '',
        contact_person: 'Sra. Estefany Reyna', contact_phone: '+506 4100 2200',
        contact_email: 'estefany.reyna@distcaribe.com', attention: '',
      },
      order_confirmation: {
        terms: '100% payable at 60 days date of BL',
        delivery: 'CIF Puerto Moin Costa Rica', delivery_address: '', sq_suffix: 'CR', note: '',
      },
    },
    {
      match: 'Distribuidora del Caribe', name: 'Guatemala',
      country: 'Guatemala',
      shared: {
        legal_name: 'Distribuidora del Caribe de Guatemala SA', client_code: '00GT01',
        billing_address: '13 Avenida 3-26 Zona 1\nGuatemala, Centro America',
        tax_id: '636700-3', eori: '',
        contact_person: 'Sra. Fatima Palacios', contact_phone: '+502 2326 6666',
        contact_email: 'fatima.palacios@distcaribe.com', attention: '',
      },
      order_confirmation: {
        terms: '100% payable at 60 days date of BL',
        delivery: 'CIF Puerto Quetzal GT', delivery_address: '', sq_suffix: 'GT', note: '',
      },
    },
  ];

  const matched: string[] = [];
  const missed: string[] = [];

  for (const seed of seeds) {
    let customer: any;
    try {
      customer = db.prepare('SELECT id, name FROM customers WHERE name LIKE ? ORDER BY id LIMIT 1')
        .get(`%${seed.match}%`);
    } catch { continue; }

    if (!customer) { missed.push(seed.match); continue; }

    // Never clobber a profile someone has already edited
    const exists = db.prepare(
      'SELECT id FROM customer_document_profiles WHERE customer_id = ? AND name = ?'
    ).get(customer.id, seed.name);
    if (exists) continue;

    const isFirst = !db.prepare('SELECT id FROM customer_document_profiles WHERE customer_id = ?').get(customer.id);

    db.prepare(
      'INSERT INTO customer_document_profiles (customer_id, name, is_default, data) VALUES (?, ?, ?, ?)'
    ).run(customer.id, seed.name, isFirst ? 1 : 0, JSON.stringify({
      shared: seed.shared,
      match: { country: seed.country, keywords: '' },
      order_confirmation: seed.order_confirmation || {},
      // Invoice inherits the confirmation's commercial terms unless overridden
      invoice: seed.invoice || {
        terms: seed.order_confirmation?.terms || '',
        delivery: seed.order_confirmation?.delivery || '',
        delivery_address: seed.order_confirmation?.delivery_address || '',
        note: '',
      },
      packing_list: {
        delivery_address: seed.order_confirmation?.delivery_address || '',
        port_of_loading: '', port_of_discharge: '', note: '',
      },
    }));
    matched.push(`${customer.name} → ${seed.name}`);
  }

  if (matched.length) console.log(`[seed] Customer document profiles created: ${matched.join(', ')}`);
  if (missed.length) console.warn(`[seed] No customer matched: ${missed.join(', ')}`);

  seedInvoiceLayouts();
}

/**
 * Gives each customer the invoice format read off the invoices they have
 * actually received (see lib/invoiceLayoutSeeds.ts). Runs over profiles that
 * were created before layouts existed as well as newly seeded ones, and never
 * touches a profile that already carries a layout — once the user has saved
 * their own format, it is theirs.
 */
function seedInvoiceLayouts() {
  let applied = 0;
  try {
    const rows = db.prepare(`
      SELECT p.id, p.name, p.data, c.name AS customer_name
      FROM customer_document_profiles p
      JOIN customers c ON p.customer_id = c.id
    `).all() as any[];

    for (const row of rows) {
      let data: any = {};
      try { data = JSON.parse(row.data); } catch { continue; }
      if (data.invoice_layout) continue;

      const seed = layoutSeedFor(row.customer_name, row.name);
      if (!seed) continue;

      data.invoice_layout = normalizeLayout(seed.layout);
      db.prepare('UPDATE customer_document_profiles SET data = ? WHERE id = ?')
        .run(JSON.stringify(data), row.id);
      applied += 1;
    }
  } catch { /* table may not exist on an older DB */ }

  if (applied) console.log(`[seed] Invoice layouts applied to ${applied} customer profile(s)`);
}

export default db;
