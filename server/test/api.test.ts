// End-to-end checks of the server over HTTP, once per database engine.
// Run: npm test (from server/)
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, stopServer, TestServer } from './harness.js';

const serverSrc = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

const year = new Date().getFullYear();

for (const engine of ['native', 'sqljs'] as const) {
  describe(`API (${engine === 'native' ? 'better-sqlite3' : 'sql.js'})`, () => {
    let s: TestServer;
    before(async () => { s = await startServer(engine); });
    after(async () => { if (s) await stopServer(s); });

    test('engine in use', async () => {
      const info = await s.json('/api/health/storage');
      assert.equal(info.db_engine, engine === 'native' ? 'better-sqlite3' : 'sql.js');
    });

    test('ping answers without a session', async () => {
      const r = await fetch(s.url + '/api/ping');
      assert.equal(r.status, 200);
      assert.deepEqual(await r.json(), { ok: true });
    });

    test('no session → 401; a change without X-Requested-With → 403', async () => {
      assert.equal((await fetch(s.url + '/api/customers')).status, 401);
      const r = await s.send('POST', '/api/customers', { name: 'X' }, { 'X-Requested-With': '' });
      assert.equal(r.status, 403);
    });

    test('budget API key: reads the allowed figures only; refusals and wrong passwords are in the security log', async () => {
      const key = { 'x-api-key': 'test-service-key', 'X-Requested-With': 'XMLHttpRequest', 'Content-Type': 'application/json' };
      assert.equal((await fetch(s.url + '/api/invoices', { headers: key })).status, 200);
      assert.equal((await fetch(s.url + '/api/users', { headers: key })).status, 403);
      assert.equal((await fetch(s.url + '/api/backup/list', { headers: key })).status, 403);
      const r = await fetch(s.url + '/api/customers', { method: 'POST', headers: key, body: JSON.stringify({ name: 'Leak' }) });
      assert.equal(r.status, 403);
      const bad = await fetch(s.url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ username: 'nobody', password: 'wrong-password' }) });
      assert.equal(bad.status, 401);
      const log = await s.json('/api/users/security-log');
      const events = log.rows.map((x: any) => `${x.event}: ${x.detail}`);
      assert.ok(events.some((e: string) => e.startsWith('service_key_used: refused: POST /api/customers')), events.join('\n'));
      assert.ok(events.some((e: string) => e.startsWith('login_failed:')), events.join('\n'));
    });

    test('login codes are stored hashed', async () => {
      let r = await s.send('POST', '/api/users', { username: 'otpuser', password: 'a-long-password-1', email: 'otp@example.test' });
      assert.equal(r.status, 201);
      // No email service in tests → 503, but the code was stored first
      r = await fetch(s.url + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ username: 'otpuser', password: 'a-long-password-1' }) });
      assert.equal(r.status, 503);
      if (engine !== 'native') return;
      const Database = (await import('better-sqlite3')).default;
      const d = new Database(s.dbFile, { readonly: true, fileMustExist: true });
      try {
        const codes = d.prepare('SELECT o.code FROM login_otps o JOIN users u ON u.id = o.user_id WHERE u.username = ?').all('otpuser') as any[];
        assert.ok(codes.length >= 1);
        for (const c of codes) assert.match(c.code, /^sha256:[0-9a-f]{64}$/);
      } finally { d.close(); }
    });

    test('customers: create, update keeps fields left out, blank clears, delete', async () => {
      let r = await s.send('POST', '/api/customers', { name: 'Acme', email: 'a@acme.test', phone: '123' });
      assert.equal(r.status, 201);
      const c = await r.json();
      r = await s.send('PUT', `/api/customers/${c.id}`, { name: 'Acme NV', phone: '' });
      const u = await r.json();
      assert.equal(u.name, 'Acme NV');
      assert.equal(u.email, 'a@acme.test');   // left out → kept
      assert.equal(u.phone, null);            // sent blank → cleared
      assert.equal((await s.send('DELETE', `/api/customers/${c.id}`)).status, 200);
      assert.equal((await s.send('DELETE', `/api/customers/${c.id}`)).status, 404);
    });

    test('an object where a value belongs → 400, not a crash', async () => {
      const r = await s.send('POST', '/api/customers', { name: 'Bad', email: { a: 1 } });
      assert.equal(r.status, 400);
      assert.equal((await fetch(s.url + '/api/ping')).status, 200);
    });

    test('operations: automatic number, taken number → 409 with the next free one', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Op Client' })).json();
      const next = await s.json('/api/operations/next-number?entity=BE');
      assert.match(JSON.stringify(next), new RegExp(`SOBE${year}`));
      let r = await s.send('POST', '/api/operations', { entity: 'BE', operation_number: '', category: 'blending', customer_id: c.id });
      assert.equal(r.status, 201);
      const op = await r.json();
      assert.match(op.operation_number, new RegExp(`^SOBE${year}0*1$`));
      r = await s.send('POST', '/api/operations', { entity: 'BE', operation_number: op.operation_number, category: 'trading', customer_id: c.id });
      assert.equal(r.status, 409);
      const body = await r.json();
      assert.ok(body.suggested && body.suggested !== op.operation_number);
      r = await s.send('POST', '/api/operations', { entity: 'BE', operation_number: '', customer_id: c.id });
      assert.equal(r.status, 400); // category required
    });

    test('technology operation: expenses, draft invoice, reconciliation Excel + ZIP', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Tech Client' })).json();
      let r = await s.send('POST', '/api/technology-operations', { entity: 'BE', to_number: '', customer_id: c.id, title: 'Pilot' });
      assert.ok(r.ok, await r.clone().text());
      const to = await r.json();
      for (const e of [
        { expense_date: `${year}-09-11`, supplier_name: 'City', reference: '156', net_amount: 30, total_amount: 30, currency: 'EUR', expense_category: 'Expenses and admin' },
        { expense_date: `${year}-10-31`, supplier_name: 'Freight Co', reference: 'F-1', net_amount: 3740.8, total_amount: 3740.8, currency: 'EUR', expense_category: 'Logistics' },
      ]) assert.ok((await s.send('POST', `/api/technology-operations/${to.id}/expenses`, e)).ok);
      const detail = await s.json(`/api/technology-operations/${to.id}`);
      const ids = detail.expenses.map((e: any) => e.id);
      assert.equal(ids.length, 2);
      const prep = await s.json(`/api/invoice-documents/prepare?to_id=${to.id}&expense_ids=${ids.join(',')}`);
      r = await s.send('POST', '/api/invoice-documents', { to_id: to.id, status: 'draft', expense_ids: ids, data: prep.draft });
      assert.ok(r.ok, await r.clone().text());
      const inv = await r.json();
      assert.match(inv.invoice_number, new RegExp(`^TIBE${year}`));

      r = await s.get(`/api/technology-operations/${to.id}/invoices/doc/${inv.id}/reco`);
      assert.equal(r.status, 200);
      const xlsx = Buffer.from(await r.arrayBuffer());
      assert.equal(xlsx.subarray(0, 2).toString(), 'PK');

      r = await s.get(`/api/technology-operations/${to.id}/invoices/doc/${inv.id}/zip`);
      assert.equal(r.status, 200);
      const zip = await JSZip.loadAsync(Buffer.from(await r.arrayBuffer()));
      const names = Object.keys(zip.files);
      assert.ok(names.includes(`Reco_${inv.invoice_number}.xlsx`), names.join(', '));
      assert.ok(names.includes(`${inv.invoice_number}-DRAFT.pdf`), names.join(', '));
      assert.ok(names.includes('MISSING FILES.txt'));
    });

    test('wire transfer: EUR wire on a USD invoice kept in EUR; correcting it redoes the EUR value', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Wire Client' })).json();
      const inv = await (await s.send('POST', '/api/invoices', { invoice_number: `CIBE-W-${engine}`, customer_id: c.id, type: 'customer', amount: 29000, currency: 'USD', invoice_date: '2026-01-10' })).json();
      let r = await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 26705.57, currency: 'EUR', payment_date: '2026-02-01' });
      assert.equal(r.status, 201);
      const wt = await r.json();
      assert.equal(wt.currency, 'EUR');
      assert.equal(wt.eur_amount, 26705.57);
      r = await s.send('PUT', `/api/invoices/${inv.id}/wire-transfers/${wt.id}`, { amount: 26705.57, currency: 'EUR', transfer_date: '2026-02-03' });
      assert.equal(r.status, 200);
      const fixed = await r.json();
      assert.equal(fixed.amount, 26705.57);
      assert.equal(fixed.eur_amount, 26705.57);
      assert.equal(fixed.transfer_date, '2026-02-03');
      assert.equal((await s.send('PUT', `/api/invoices/${inv.id}/wire-transfers/${wt.id}`, { amount: 0 })).status, 400);
    });

    test('wire transfer: one payment for several invoices — suggested, split, the same payment recorded twice put right', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: `Split Chemicals ${engine}` })).json();
      const mk = async (n: string, amount: number) => (await s.send('POST', '/api/invoices', { invoice_number: `SPL-${n}-${engine}`, customer_id: c.id, type: 'customer', amount, currency: 'USD', invoice_date: '2026-01-10', status: 'sent' })).json();
      const a = await mk('37', 1000), b = await mk('38', 500);
      // One wire of 1,500 uploaded on invoice 37 → suggestion: 37 + 38
      let r = await s.send('POST', `/api/invoices/${a.id}/wire-transfers`, { amount: 1500, currency: 'USD', payment_date: '2026-02-01', bank_reference: 'REF-SPLIT' });
      assert.equal(r.status, 201);
      const wa = await r.json();
      assert.deepEqual(wa.split_suggestion?.invoices.map((i: any) => [i.invoice_id, i.amount]), [[a.id, 1000], [b.id, 500]]);
      // ...but the user uploaded it on 38 as well: the same payment twice is flagged
      const wb = await (await s.send('POST', `/api/invoices/${b.id}/wire-transfers`, { amount: 1500, currency: 'USD', payment_date: '2026-02-01', bank_reference: 'REF-SPLIT' })).json();
      let detail = await s.json(`/api/invoices/${a.id}`);
      assert.deepEqual(detail.wire_transfers[0].same_payment_on.map((x: any) => x.invoice_id), [b.id]);
      const opts = await s.json(`/api/invoices/${a.id}/wire-transfers/${wa.id}/split-options`);
      assert.equal(opts.total, 1500);
      assert.equal(opts.duplicates, 1);
      assert.deepEqual(opts.invoices.filter((i: any) => i.suggested).map((i: any) => [i.invoice_id, i.amount]), [[a.id, 1000], [b.id, 500]]);
      r = await s.send('POST', `/api/invoices/${a.id}/wire-transfers/${wa.id}/split`, { allocations: [{ invoice_id: a.id, amount: 1000 }, { invoice_id: b.id, amount: 500 }] });
      assert.equal(r.status, 200);
      detail = await s.json(`/api/invoices/${a.id}`);
      assert.equal(detail.wire_transfers.length, 1);
      assert.equal(detail.wire_transfers[0].amount, 1000);
      assert.equal(detail.wire_transfers[0].split_total, 1500);
      assert.deepEqual(detail.wire_transfers[0].split_with.map((x: any) => x.invoice_id), [b.id]);
      assert.equal(detail.wire_transfers[0].same_payment_on.length, 0);
      assert.equal(detail.outstanding, null);
      const detB = await s.json(`/api/invoices/${b.id}`);
      assert.equal(detB.wire_transfers.length, 1);          // its duplicate became its share
      assert.equal(detB.wire_transfers[0].id, wb.id);
      assert.equal(detB.wire_transfers[0].amount, 500);
      assert.equal(detB.status, 'paid');
      const list = await s.json(`/api/invoices?search=SPL-37-${engine}`);
      assert.deepEqual(list.data[0].paid_together.map((x: any) => x.invoice_id), [b.id]);
      // Wire match: a payment of 1,200 from this customer = invoices 39 + 40
      const c1 = await mk('39', 700), c2 = await mk('40', 500);
      const m = await (await s.send('POST', '/api/operations/wire-match', { amount: 1200, currency: 'USD', payer_name: `Split Chemicals ${engine}`, transfer_date: '2026-02-05' })).json();
      assert.deepEqual(m.split?.invoices.map((i: any) => i.invoice_id), [c1.id, c2.id]);
      // Recorded in one go: one row per invoice, same group
      r = await s.send('POST', '/api/invoices/wire-split', { allocations: JSON.stringify([{ invoice_id: c1.id, amount: 700 }, { invoice_id: c2.id, amount: 490 }]), currency: 'USD', payment_date: '2026-02-05' });
      assert.equal(r.status, 201);
      const sp = await r.json();
      assert.equal(sp.total, 1190);
      assert.equal(sp.invoices[1].outstanding, 10);         // short by bank charges → shows outstanding
      // Removing one share leaves the other as a plain wire
      const d2 = await s.json(`/api/invoices/${c2.id}`);
      assert.equal((await s.send('DELETE', `/api/invoices/${c2.id}/wire-transfers/${d2.wire_transfers[0].id}`)).status, 200);
      const d1 = await s.json(`/api/invoices/${c1.id}`);
      assert.equal(d1.wire_transfers[0].split_group, null);
      assert.equal((await s.send('POST', '/api/invoices/wire-split', { allocations: JSON.stringify([{ invoice_id: c1.id, amount: 5 }]) })).status, 400);
    });

    test('money: EUR value from the rate of the invoice date; none to be had → left empty, never 1:1', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'FX Client' })).json();
      let inv = await (await s.send('POST', '/api/invoices', { invoice_number: `FX-USD-${engine}`, customer_id: c.id, type: 'customer', amount: 1000, currency: 'USD', invoice_date: '2026-01-10' })).json();
      assert.equal(inv.fx_rate, 0.9);
      assert.equal(inv.eur_amount, 900);
      // A currency no service knows: no made-up rate
      inv = await (await s.send('POST', '/api/invoices', { invoice_number: `FX-QQQ-${engine}`, customer_id: c.id, type: 'customer', amount: 500, currency: 'QQQ', invoice_date: '2026-01-10' })).json();
      assert.equal(inv.fx_rate, null);
      assert.equal(inv.eur_amount, null);
    });

    test('money: partial payments, a wire in another currency, settling the rest', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Balance Client' })).json();
      const inv = await (await s.send('POST', '/api/invoices', { invoice_number: `BAL-${engine}`, customer_id: c.id, type: 'customer', amount: 1000, currency: 'USD', invoice_date: '2026-01-10' })).json();
      let r = await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 400, currency: 'USD', payment_date: '2026-02-01' });
      assert.equal(r.status, 201);
      const w1 = await r.json();
      assert.equal(w1.fx_rate, 0.9);          // same currency → the invoice's rate (book value)
      assert.equal(w1.eur_amount, 360);
      assert.equal(w1.outstanding, 600);
      // € 450 at the invoice's rate 0.9 = $ 500
      r = await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 450, currency: 'EUR', payment_date: '2026-02-03' });
      const w2 = await r.json();
      assert.equal(w2.eur_amount, 450);
      assert.equal(Math.round(w2.outstanding * 100) / 100, 100);
      r = await s.send('POST', `/api/invoices/${inv.id}/settle`, { note: 'Bank fees' });
      assert.equal(r.status, 200);
      const after = await s.json(`/api/invoices/${inv.id}`);
      assert.equal(after.outstanding, null);
      assert.equal(after.status, 'paid');
      assert.equal((await s.send('POST', `/api/invoices/${inv.id}/settle`, {})).status, 400); // nothing left
    });

    test('money: amounts stored 1:1 by a failed lookup are put right by the repair', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Repair Client' })).json();
      const inv = await (await s.send('POST', '/api/invoices', { invoice_number: `REP-${engine}`, customer_id: c.id, type: 'customer', amount: 2000, currency: 'USD', invoice_date: '2026-03-01' })).json();
      const wt = await (await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 2000, currency: 'USD', payment_date: '2026-03-01' })).json();
      // As an older version stored it when the rate services were down
      await s.sql([
        ['UPDATE invoices SET fx_rate = 1, eur_amount = amount WHERE id = ?', [inv.id]],
        ['UPDATE wire_transfers SET fx_rate = 1, eur_amount = amount WHERE id = ?', [wt.id]],
      ]);
      const r = await (await s.send('POST', '/api/health/fx-repair', {})).json();
      assert.ok(r.invoices >= 1 && r.wires >= 1, JSON.stringify(r));
      const fixed = await s.json(`/api/invoices/${inv.id}`);
      assert.equal(fixed.fx_rate, 0.95);
      assert.equal(fixed.eur_amount, 1900);
      const wires = (await s.json(`/api/invoices/${inv.id}`)).wire_transfers || [];
      if (wires.length) assert.equal(wires[0].eur_amount, 1900);
    });

    test('money: the EUR value is the rate of the invoice date — a rate of another day is put right', async () => {
      const c = await (await s.send('POST', '/api/customers', { name: 'Invoice Date Client' })).json();
      const inv = await (await s.send('POST', '/api/invoices', { invoice_number: `IDR-${engine}`, customer_id: c.id, type: 'customer', amount: 1000, currency: 'USD', invoice_date: '2026-01-10' })).json();
      assert.equal(inv.fx_rate, 0.9);
      const wt = await (await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 1000, currency: 'USD', payment_date: '2026-03-01' })).json();
      assert.equal(wt.eur_amount, 900); // the invoice's rate, not the transfer day's 0.95
      // Stored at another day's rate (as when it was uploaded before the date was known)
      await s.sql([
        ['UPDATE invoices SET fx_rate = 0.95, eur_amount = 950 WHERE id = ?', [inv.id]],
        ['UPDATE wire_transfers SET fx_rate = 0.95, eur_amount = 950 WHERE id = ?', [wt.id]],
        ['UPDATE invoices SET payment_date = ? WHERE id = ?', ['2026-02-09', inv.id]], // differs from the wire
      ]);
      await s.send('POST', '/api/health/fx-repair', {});
      const fixed = await s.json(`/api/invoices/${inv.id}`);
      assert.equal(fixed.fx_rate, 0.9);
      assert.equal(fixed.eur_amount, 900);
      assert.equal((fixed.wire_transfers || [])[0]?.eur_amount, 900);
      // The wire date is the payment date
      assert.equal(fixed.payment_date, '2026-03-01');
      await s.send('POST', `/api/invoices/${inv.id}/wire-transfers`, { amount: 10, currency: 'USD', payment_date: '2026-02-20' });
      assert.equal((await s.json(`/api/invoices/${inv.id}`)).payment_date, '2026-02-20'); // earliest wire, even on a paid invoice
    });

    test('ask ai: admin only, explains when AI is not set up, history listed', async () => {
      const r = await s.send('POST', '/api/ask', { question: 'What was the revenue in March 2026?' });
      assert.equal(r.status, 400);
      assert.match((await r.json()).error, /not set up/);
      assert.equal((await s.send('POST', '/api/ask', { question: '' })).status, 400);
      const hist = await s.json('/api/ask/history');
      assert.ok(Array.isArray(hist) && hist[0].question.includes('March 2026') && hist[0].error);
      // A reply joins the conversation of the answer it replies to; an unknown one → 404
      const first = hist[0];
      await s.send('POST', '/api/ask', { question: 'Split it by month', reply_to: first.id });
      const h2 = await s.json('/api/ask/history');
      const reply = h2.find((x: any) => x.question === 'Split it by month');
      assert.equal(reply.thread_id, first.id);
      assert.equal((await s.send('POST', '/api/ask', { question: 'And in April?', reply_to: 999999 })).status, 404);
      // Deleting the first question deletes its replies
      await s.send('DELETE', `/api/ask/${first.id}`);
      assert.ok(!(await s.json('/api/ask/history')).some((x: any) => x.id === reply.id));
      const { isBlockedSql } = await import('../src/lib/askAi.js');
      assert.ok(isBlockedSql('SELECT * FROM user_sessions'));
      assert.ok(isBlockedSql('SELECT password_hash FROM users'));
      assert.ok(isBlockedSql('DELETE FROM invoices'));
      assert.ok(isBlockedSql("ATTACH 'x.db' AS x"));
      assert.equal(isBlockedSql('SELECT SUM(amount) FROM invoices'), null);
    });

    test('personal data: found everywhere, exported, anonymised — accounting records kept', async () => {
      const email = `jan.peeters.${engine}@example.test`;
      const c = await (await s.send('POST', '/api/customers', { name: `Peeters BV ${engine}`, email, phone: '0476' })).json();
      const inv = await (await s.send('POST', '/api/invoices', { invoice_number: `PD-${engine}`, customer_id: c.id, type: 'customer', amount: 10, currency: 'EUR', notes: `Contact ${email}` })).json();
      let r = await s.send('POST', '/api/users/personal-data/search', { terms: [email] });
      const found = (await r.json()).found as any[];
      const by = (t: string) => found.find(f => f.table === t);
      assert.equal(by('customers')?.policy, 'erasable');
      assert.equal(by('invoices')?.policy, 'kept');
      r = await s.send('POST', '/api/users/personal-data/export', { terms: [email] });
      assert.equal(r.status, 200);
      assert.ok((await r.arrayBuffer()).byteLength > 1000);
      assert.equal((await s.send('POST', '/api/users/personal-data/anonymise', { terms: [email] })).status, 400); // no confirmation
      r = await s.send('POST', '/api/users/personal-data/anonymise', { terms: [email], confirm: 'ANONYMISE' });
      assert.equal(r.status, 200);
      const cust = await s.json(`/api/customers/${c.id}`);
      assert.equal(cust.email, '[removed]');
      assert.equal(cust.name, `Peeters BV ${engine}`);
      const keptInv = await s.json(`/api/invoices/${inv.id}`);
      assert.equal(keptInv.notes, `Contact ${email}`);
      assert.equal((await s.send('POST', '/api/users/personal-data/search', { terms: ['ab'] })).status, 400);
    });

    test('a write survives a hard kill (no clean shutdown)', async () => {
      const r = await s.send('POST', '/api/customers', { name: 'Survivor' });
      assert.equal(r.status, 201);
      // sql.js writes the file ~100 ms after a change; better-sqlite3 at commit
      if (engine === 'sqljs') await new Promise(res => setTimeout(res, 600));
      await s.kill('SIGKILL');
      await s.start();
      const list = await s.json('/api/customers?search=Survivor');
      assert.equal(list.data.length, 1);
    });

    test('startup repair: an old invoices_old reference keeps the wires; rows stranded by the earlier repair come back once', async () => {
      const wireTable = (name: string) => `CREATE TABLE ${name} (id INTEGER PRIMARY KEY AUTOINCREMENT, invoice_id INTEGER NOT NULL, amount REAL NOT NULL,
        transfer_date TEXT NOT NULL, bank_reference TEXT, status TEXT NOT NULL DEFAULT 'pending', approved_by INTEGER, approved_at TEXT, rejection_reason TEXT,
        file_path TEXT, file_name TEXT, notes TEXT, fx_rate REAL, eur_amount REAL, currency TEXT, split_group TEXT, split_total REAL, later_column TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')), updated_at TEXT NOT NULL DEFAULT (datetime('now')),
        FOREIGN KEY (invoice_id) REFERENCES "invoices_old"(id) ON DELETE RESTRICT)`;
      const r = await s.send('POST', '/api/customers', { name: `Repair ${engine}` });
      const customer = (await r.json()).id;
      const invoice = 90001;
      const wires = async () => (await s.json(`/api/invoices/${invoice}/wire-transfers`) as any[])
        .map(w => [w.amount, w.bank_reference, w.split_group]).sort((a, b) => a[0] - b[0]);

      // A database from before the repair: its wires must survive it
      await s.sql([
        [`INSERT INTO invoices (id, invoice_number, customer_id, type, amount, currency, status, invoice_date) VALUES (?, 'REPAIR-1', ?, 'customer', 1000, 'EUR', 'paid', '2026-01-10')`, [invoice, customer]],
        ['DROP TABLE wire_transfers'],
        [wireTable('wire_transfers')],
        [`INSERT INTO wire_transfers (id, invoice_id, amount, transfer_date, bank_reference, split_group, split_total) VALUES (501, ?, 100, '2026-01-12', 'A', 'g1', 300)`, [invoice]],
      ]);
      assert.deepEqual(await wires(), [[100, 'A', 'g1']]);

      // The half-done state the earlier repair left: 501 has a taken id, 502 was entered again by hand, 503 is free, 504 has no invoice
      await s.sql([
        [wireTable('wire_transfers_fixup')],
        ...([[501, invoice, 200, 'B'], [502, invoice, 100, 'A again'], [503, invoice, 300, 'C'], [504, 99999, 400, 'D']] as any[])
          .map(v => [`INSERT INTO wire_transfers_fixup (id, invoice_id, amount, transfer_date, bank_reference) VALUES (?, ?, ?, '2026-01-12', ?)`, v] as [string, any[]]),
      ]);
      const expected = [[100, 'A', 'g1'], [200, 'B', null], [300, 'C', null]];
      assert.deepEqual(await wires(), expected);
      await s.kill();
      await s.start();
      assert.deepEqual(await wires(), expected);
    });

    test('every GET address without an id answers without a server error (found in the code)', { timeout: 300_000 }, async () => {
      const src = (f: string) => fs.readFileSync(path.join(serverSrc, f), 'utf8');
      const index = src('index.ts');
      const files = new Map<string, string>();
      for (const m of index.matchAll(/^import (\w+)(?:, \{[^}]*\})? from '\.\/routes\/([\w-]+)\.js';/gm)) files.set(m[1], m[2]);
      const urls: string[] = [];
      for (const m of index.matchAll(/app\.use\('(\/api[\w/-]*)', authenticateToken, (\w+)\)/g)) {
        const file = files.get(m[2]);
        if (!file) continue;
        for (const r of src(`routes/${file}.ts`).matchAll(/router\.get\('([^']*)'/g)) {
          if (r[1].includes(':') || r[1].includes('*')) continue;
          urls.push(m[1] + (r[1] === '/' ? '' : r[1]));
        }
      }
      assert.ok(urls.length > 100, `only ${urls.length} addresses found — has index.ts changed shape?`);
      const failed: string[] = [];
      for (const u of [...new Set(urls)]) {
        const r = await s.get(u);
        if (r.status >= 500) failed.push(`${u} → ${r.status} ${(await r.text()).slice(0, 120)}`);
        else await r.arrayBuffer();
      }
      assert.deepEqual(failed, []);
    });

    test('every list page answers without a server error', async () => {
      for (const p of ['/api/customers', '/api/suppliers', '/api/invoices', '/api/orders', '/api/operations',
        '/api/non-commercial-operations', '/api/technology-operations', '/api/purchase-operations',
        '/api/dashboard/stats', '/api/demo-expenses/invoices', '/api/archive', '/api/products', '/api/invoices/register']) {
        const r = await s.get(p);
        assert.ok(r.status < 500, `${p} → ${r.status}`);
      }
    });
  });
}
