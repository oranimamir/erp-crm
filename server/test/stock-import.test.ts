// The stock mailbox import from end to end: a real database, the mail server's answers faked
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { ImapFlow } from 'imapflow';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'erp-stock-'));
Object.assign(process.env, {
  DB_PATH: path.join(dir, 'erp.db'), UPLOADS_PATH: path.join(dir, 'uploads'), BACKUPS_PATH: path.join(dir, 'backups'),
  STOCK_EMAIL_USER: 'stock@us.test', STOCK_EMAIL_PASS: 'x', STOCK_EMAIL_ALLOWED: '', RESEND_API_KEY: '', DB_ENGINE: '',
});

let db: any;
let check: () => Promise<{ imported: number; refused: number }>;
let inbox: Array<{ from: string; article: string; auth?: string }> = [];
let seen: number[] = [];
let downloaded: number[] = [];

before(async () => {
  const database = await import('../src/database.js');
  db = database.default;
  await database.initializeDatabase();
  check = (await import('../src/lib/email-stock.js')).checkEmailForStockUpdates;
  Object.assign(ImapFlow.prototype as any, {
    connect: async () => {}, mailboxOpen: async () => {}, logout: async () => {},
    messageFlagsAdd: async (uid: string) => { seen.push(Number(uid)); },
    async *fetch() {
      for (const [i, m] of inbox.entries()) {
        yield { uid: i + 1, size: 500, envelope: { from: [{ address: m.from }] },
          bodyStructure: { type: 'multipart/mixed', childNodes: [{ type: 'text/plain' }, { type: 'text/csv', dispositionParameters: { filename: 'stock.csv' } }] } };
      }
    },
    download: async (uid: string) => {
      downloaded.push(Number(uid));
      const m = inbox[Number(uid) - 1];
      return { content: Readable.from([Buffer.from([
        `Authentication-Results: mx.test; dmarc=${m.auth || 'pass'}`, `From: Sender <${m.from}>`, 'MIME-Version: 1.0',
        'Content-Type: multipart/mixed; boundary=b', '', '--b', 'Content-Type: text/csv; name=stock.csv',
        'Content-Disposition: attachment; filename=stock.csv', '', 'article,description,stock', `${m.article},Thing,5`, '--b--', ''].join('\r\n'))]) };
    },
  });
});
after(() => { db.flushSync?.(); fs.rmSync(dir, { recursive: true, force: true }); });

const run = async (...mails: typeof inbox) => { inbox = mails; seen = []; downloaded = []; return check(); };
const articles = () => db.prepare('SELECT article FROM warehouse_stock ORDER BY article').all().map((r: any) => r.article);

test('nobody allowed yet → refused unread; an allowed sender replaces the stock', async () => {
  assert.deepEqual(await run({ from: 'ntg@wh.test', article: 'A1' }), { imported: 0, refused: 1 });
  assert.deepEqual([articles(), downloaded, seen], [[], [], [1]]);
  process.env.STOCK_EMAIL_ALLOWED = '@wh.test';
  assert.deepEqual(await run({ from: 'ntg@wh.test', article: 'A1' }), { imported: 1, refused: 0 });
  assert.deepEqual(articles(), ['A1']);
});

test('setting removed → the earlier sender still works; a stranger and a faked From leave the stock alone', async () => {
  process.env.STOCK_EMAIL_ALLOWED = '';
  assert.deepEqual(await run({ from: 'x@evil.test', article: 'BAD1' }, { from: 'ntg@wh.test', article: 'BAD2', auth: 'fail' }), { imported: 0, refused: 2 });
  assert.deepEqual([articles(), downloaded], [['A1'], [2]]);
  assert.deepEqual(await run({ from: 'ntg@wh.test', article: 'A2' }), { imported: 1, refused: 0 });
  assert.deepEqual(articles(), ['A2']);
  assert.equal(db.prepare(`SELECT COUNT(*) AS n FROM security_events WHERE event = 'stock_email_refused'`).get().n, 3);
});
