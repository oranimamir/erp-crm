// Checks of the database wrapper itself (src/database.ts), run once per engine
// in its own process (the module is a singleton, its engine fixed at start).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function dbChecks(engine: 'native' | 'sqljs') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-db-'));
  process.env.DB_PATH = path.join(dir, 'erp.db');
  process.env.UPLOADS_PATH = path.join(dir, 'uploads');
  process.env.BACKUPS_PATH = path.join(dir, 'backups');
  process.env.DB_ENGINE = engine === 'sqljs' ? 'sqljs' : '';

  let db: any;
  test('opens with the expected engine', async () => {
    db = (await import('../src/database.js')).default;
    await db.init();
    assert.equal(db.engine, engine === 'native' ? 'better-sqlite3' : 'sql.js');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a, b)');
  });

  test('run returns the new id and the change count', () => {
    const r = db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run('x', 1);
    assert.equal(r.lastInsertRowid, 1);
    assert.equal(r.changes, 1);
    assert.equal(db.prepare('UPDATE t SET b = 2').run().changes, 1);
  });

  test('true / false are stored as 1 / 0 (undefined: NULL on better-sqlite3, refused by sql.js)', () => {
    const { lastInsertRowid } = db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run(true, false);
    assert.deepEqual({ ...db.prepare('SELECT a, b FROM t WHERE id = ?').get(lastInsertRowid) }, { a: 1, b: 0 });
    if (engine === 'native') {
      const r = db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run('u', undefined);
      assert.equal(db.prepare('SELECT b FROM t WHERE id = ?').get(r.lastInsertRowid).b, null);
    }
  });

  test('a plain object can\'t be stored (→ the 400 message)', () => {
    assert.throws(() => db.prepare('INSERT INTO t (a) VALUES (?)').run({ x: 1 }),
      (e: any) => String(e?.message ?? e).includes('tried to bind a value of an unknown type'));
  });

  test('fewer values than placeholders → the rest NULL (as sql.js did)', () => {
    const { lastInsertRowid } = db.prepare('INSERT INTO t (a, b) VALUES (?, ?)').run('only-a');
    assert.equal(db.prepare('SELECT b FROM t WHERE id = ?').get(lastInsertRowid).b, null);
  });

  test('get / all: a row, undefined, a list; get on an INSERT runs it', () => {
    assert.equal(db.prepare('SELECT * FROM t WHERE id = ?').get(999), undefined);
    assert.ok(db.prepare('SELECT * FROM t').all().length >= 3);
    const before = db.prepare('SELECT COUNT(*) c FROM t').get().c;
    assert.equal(db.prepare('INSERT INTO t (a) VALUES (?)').get('via-get'), undefined);
    assert.equal(db.prepare('SELECT COUNT(*) c FROM t').get().c, before + 1);
  });

  test('readOnlyQuery reads, row limit, and can never write', () => {
    const r = db.readOnlyQuery('SELECT id, a FROM t ORDER BY id', 2);
    assert.deepEqual(r.columns, ['id', 'a']);
    assert.equal(r.rows.length, 2);
    assert.equal(r.truncated, true);
    const before = db.prepare('SELECT COUNT(*) c FROM t').get().c;
    for (const sql of ["DELETE FROM t", "UPDATE t SET a = 'x'", "INSERT INTO t (a) VALUES ('ro')", "DROP TABLE t"]) {
      try { db.readOnlyQuery(sql); } catch { /* refused */ }
    }
    assert.equal(db.prepare('SELECT COUNT(*) c FROM t').get().c, before);
    assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE name = 't'").get());
    if (engine === 'native') assert.throws(() => db.readOnlyQuery('DELETE FROM t'));
  });

  test('a blob comes back with the same bytes', () => {
    const bytes = Buffer.from([0, 1, 2, 250, 255]);
    const { lastInsertRowid } = db.prepare('INSERT INTO t (a) VALUES (?)').run(bytes);
    assert.deepEqual(Buffer.from(db.prepare('SELECT a FROM t WHERE id = ?').get(lastInsertRowid).a), bytes);
  });

  test('a transaction that throws leaves nothing behind', () => {
    const before = db.prepare('SELECT COUNT(*) c FROM t').get().c;
    assert.throws(() => db.transaction(() => {
      db.prepare('INSERT INTO t (a) VALUES (?)').run('rolled back');
      throw new Error('boom');
    })());
    assert.equal(db.prepare('SELECT COUNT(*) c FROM t').get().c, before);
    const r = db.transaction(() => { db.prepare('INSERT INTO t (a) VALUES (?)').run('kept'); return 'done'; })();
    assert.equal(r, 'done');
    assert.equal(db.prepare('SELECT COUNT(*) c FROM t').get().c, before + 1);
  });

  test('foreign keys are enforced (ON DELETE CASCADE fires)', () => {
    db.exec('CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, p INTEGER REFERENCES parent(id) ON DELETE CASCADE)');
    db.prepare('INSERT INTO parent (id) VALUES (1)').run();
    db.prepare('INSERT INTO child (p) VALUES (1)').run();
    db.saveToDisk(); // sql.js export() used to switch foreign keys off
    db.prepare('DELETE FROM parent WHERE id = 1').run();
    assert.equal(db.prepare('SELECT COUNT(*) c FROM child').get().c, 0);
  });

  test('exportBuffer is a complete SQLite file', async () => {
    const buf: Buffer = db.exportBuffer();
    assert.equal(buf.subarray(0, 15).toString(), 'SQLite format 3');
    const SQL = await (await import('sql.js')).default();
    const copy = new SQL.Database(buf);
    assert.ok(Number(copy.exec('SELECT COUNT(*) FROM t')[0].values[0][0]) >= 5);
  });

  test('saved to the file', () => {
    db.flushSync();
    assert.ok(fs.statSync(process.env.DB_PATH!).size > 0);
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
