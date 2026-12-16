import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import crypto from 'crypto';
import db from '../database.js';
import { isEntityCode, applyEntityBank } from '../lib/companyEntity.js';
import { notifyAdmin } from '../lib/notify.js';
import { getEurRateOrNull } from '../lib/fx.js';
import { archiveStored, archivedBy } from '../lib/archive.js';
import { AiBudgetError } from '../lib/aiBudget.js';
import { readSupplierInvoice, isCreditError, invoiceReaderConfigured, isPdf, pdfText } from '../lib/supplierInvoiceReader.js';
import { decideCurrency, isChineseSupplier } from '../lib/invoiceCurrency.js';
import { uploadTechnologyExpense } from '../middleware/upload.js';
import { parsePDFInvoice, invoiceCategories, removeDemoInvoice, rereadDemoInvoice } from './demo-expenses.js';
import { expenseCategories, addExpenseCategory, knownCategory, guessExpenseCategory } from '../lib/expenseCategories.js';
import { deleteInvoiceDocument } from './invoice-documents.js';
import { todayISO } from '../lib/today.js';
import { syncProjectExpenses, relabelProject } from '../lib/projectExpenses.js';
import { pdfOfRow } from '../lib/demoPdf.js';
import JSZip from 'jszip';
import { buildRecoWorkbook, recoCategory } from '../lib/techReco.js';
import { buildDocumentPdf, type DocumentData } from '../lib/document-pdf.js';

/**
 * Technology operations (TO): technology services TripleW provides and is
 * reimbursed for on its expenses. Numbered TO + entity + year + running number
 * like sales operations (TOBE20260001). Expenses (supplier invoices / receipts)
 * are uploaded to the operation and invoiced as TI… invoices
 * (routes/invoice-documents.ts `to_id`), which count as revenue.
 */

const router = Router();

export const TO_STATUSES = ['open', 'completed', 'cancelled'] as const;
const STATUS_LABEL: Record<string, string> = { open: 'Open', completed: 'Completed', cancelled: 'Cancelled' };
const isStatus = (v: unknown): v is string => TO_STATUSES.includes(v as any);
const validDate = (v: unknown) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v);
const who = (req: Request) => ({ performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
const SECTION = 'Technology operations';

function yearOf(date: string | null | undefined): number {
  const m = String(date || '').match(/^(\d{4})-\d{2}-\d{2}$/);
  return m ? Number(m[1]) : Number(todayISO().slice(0, 4));
}

/**
 * The next TO number of an entity and year: one after the highest already
 * used, keeping its zero padding — TOBE20260007 → TOBE20260008; the first of a
 * year is TO<entity><year>0001 (as `nextOperationNumber` for SO numbers).
 */
export function nextTechnologyNumber(entity: string, year: number = yearOf(null)): string {
  const prefix = `TO${entity.toUpperCase()}${year}`;
  const pattern = new RegExp(`^${prefix}(\\d+)$`, 'i');
  const used = db.prepare('SELECT to_number AS n FROM technology_operations WHERE UPPER(to_number) LIKE ?').all(`${prefix}%`) as any[];
  let max = 0;
  let width = 4;
  for (const { n } of used) {
    const m = pattern.exec(String(n || '').trim());
    if (!m) continue;
    const value = Number(m[1]);
    if (value > max) { max = value; width = Math.max(4, m[1].length); }
  }
  return `${prefix}${String(max + 1).padStart(width, '0')}`;
}

/** The running number inside a number that follows the series (TOBE20260007 → 7), else 0. */
function seqOf(number: string, entity: string, year: number): number {
  const m = number.toUpperCase().match(new RegExp(`^TO${entity}${year}(\\d+)$`));
  return m ? Number(m[1]) : 0;
}

const CUSTOM_NUMBER = /^[A-Za-z0-9][A-Za-z0-9._\-/]{1,39}$/;
function numberTaken(number: string, exceptId?: number): boolean {
  const row = db.prepare('SELECT id FROM technology_operations WHERE lower(to_number) = lower(?)').get(number) as any;
  return !!row && row.id !== exceptId;
}

const SELECT = `
  SELECT t.*, c.name AS customer_name,
    (SELECT COALESCE(SUM(COALESCE(e.eur_amount, CASE WHEN UPPER(COALESCE(e.currency, 'EUR')) = 'EUR' THEN e.net_amount END, 0)), 0) FROM technology_expenses e WHERE e.to_id = t.id) AS expenses_eur,
    (SELECT COUNT(*) FROM technology_expenses e WHERE e.to_id = t.id AND e.eur_amount IS NULL AND UPPER(COALESCE(e.currency, 'EUR')) != 'EUR') AS expenses_without_rate,
    (SELECT COUNT(*) FROM technology_expenses e WHERE e.to_id = t.id) AS expense_count,
    (SELECT COUNT(*) FROM technology_expenses e WHERE e.to_id = t.id AND e.invoice_document_id IS NULL AND e.billed_invoice_id IS NULL) AS uninvoiced_count,
    (SELECT COALESCE(SUM(COALESCE(i.eur_amount, i.amount)), 0) FROM invoices i WHERE i.technology_operation_id = t.id) AS invoiced_eur
  FROM technology_operations t
  LEFT JOIN customers c ON c.id = t.customer_id
`;

const EXPENSE_SELECT = `
  SELECT e.*, d.invoice_number, d.status AS invoice_status, bi.invoice_number AS billed_invoice_number
  FROM technology_expenses e
  LEFT JOIN invoice_documents d ON d.id = e.invoice_document_id
  LEFT JOIN invoices bi ON bi.id = e.billed_invoice_id
`;

function detail(id: number | string) {
  const row = db.prepare(`${SELECT} WHERE t.id = ?`).get(id) as any;
  if (!row) return null;
  // An expense billed on an invoice that was deleted or left the operation is "Not invoiced" again
  db.prepare(`UPDATE technology_expenses SET billed_invoice_id = NULL WHERE to_id = ? AND billed_invoice_id IS NOT NULL
    AND billed_invoice_id NOT IN (SELECT id FROM invoices WHERE technology_operation_id = ?)`).run(row.id, row.id);
  const expenses = db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? ORDER BY e.expense_date IS NULL, e.expense_date, e.id`).all(row.id);
  const invoices = (db.prepare(`
    SELECT d.id, d.invoice_number, d.status, d.data, d.draft_data IS NOT NULL AS has_draft, d.created_at, d.updated_at,
      i.id AS recorded_id, i.status AS recorded_status, i.amount AS recorded_amount, i.currency AS recorded_currency, i.invoice_date
    FROM invoice_documents d
    LEFT JOIN invoices i ON i.id = d.invoice_id
    WHERE d.to_id = ?
    ORDER BY d.id DESC
  `).all(row.id) as any[]).map(inv => {
    let data: any = {};
    try { data = JSON.parse(inv.data); } catch { /* corrupt row */ }
    const items: any[] = Array.isArray(data.items) ? data.items : [];
    const subtotal = items.reduce((s, it) => s + (Number(it.quantity) || 0) * (Number(it.unit_price) || 0), 0);
    const total = subtotal + (Number(data.freight) || 0) + (Number(data.insurance) || 0) + (Number(data.vat) || 0);
    const { data: _omit, ...rest } = inv;
    return {
      ...rest, doc_date: data.doc_date || null, total: Math.round(total * 100) / 100,
      currency: String(items.find(it => it?.currency)?.currency || 'EUR').toUpperCase(),
      kind: 'generated',
    };
  });
  // Customer invoices linked to the operation that were not generated here (uploaded / issued elsewhere)
  const uploaded = (db.prepare(`
    SELECT i.id, i.invoice_number, i.status AS recorded_status, i.amount, i.currency, i.invoice_date, i.file_path, i.file_name
    FROM invoices i
    WHERE i.technology_operation_id = ? AND NOT EXISTS (SELECT 1 FROM invoice_documents d WHERE d.invoice_id = i.id)
    ORDER BY COALESCE(i.invoice_date, i.created_at) DESC
  `).all(row.id) as any[]).map(i => ({
    id: i.id, invoice_number: i.invoice_number, status: 'final', has_draft: 0, doc_date: i.invoice_date,
    total: Number(i.amount) || 0, currency: String(i.currency || 'EUR').toUpperCase(),
    recorded_id: i.id, recorded_status: i.recorded_status, file_path: i.file_path, file_name: i.file_name, kind: 'uploaded',
  }));
  return { ...row, expenses, invoices: [...invoices, ...uploaded] };
}

// ── Operations ────────────────────────────────────────────────────────────

// GET /api/technology-operations?entity=BE&status=open&search=
router.get('/', (req: Request, res: Response) => {
  syncProjectExpenses();
  const conditions: string[] = [];
  const params: any[] = [];
  const entity = String(req.query.entity || '').toUpperCase();
  if (isEntityCode(entity)) { conditions.push('t.entity = ?'); params.push(entity); }
  if (isStatus(req.query.status)) { conditions.push('t.status = ?'); params.push(req.query.status); }
  const search = String(req.query.search || '').trim();
  if (search) {
    conditions.push('(t.to_number LIKE ? OR t.title LIKE ? OR c.name LIKE ? OR t.notes LIKE ?)');
    params.push(...Array(4).fill(`%${search}%`));
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
  res.json({ data: db.prepare(`${SELECT} ${where} ORDER BY t.year DESC, t.entity, t.seq DESC, t.id DESC`).all(...params) });
});

// GET /api/technology-operations/next-number?entity=BE&date=2026-10-11 — preview only
router.get('/next-number', (req: Request, res: Response) => {
  const entity = String(req.query.entity || '').toUpperCase();
  if (!isEntityCode(entity)) { res.status(400).json({ error: 'Choose the entity (BE or NL)' }); return; }
  res.json({ to_number: nextTechnologyNumber(entity, yearOf(req.query.date as string)) });
});

router.get('/:id', async (req: Request, res: Response) => {
  syncProjectExpenses();
  // Expenses in another currency without a real EUR value get one (rate of their date) — at most
  // every 10 min per operation and never holding the page more than 2 s (the rest finishes behind)
  const toId = Number(req.params.id);
  if ((fxRepairedAt.get(toId) || 0) < Date.now() - 10 * 60 * 1000) {
    fxRepairedAt.set(toId, Date.now());
    const repair = repairExpenseFx(toId).catch((err: any) => { console.warn('[technology] FX repair failed:', err?.message || err); return 0; });
    await Promise.race([repair, new Promise(r => setTimeout(r, 2000))]);
  }
  const row = detail(req.params.id as string);
  if (!row) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  res.json(row);
});

function customerError(id: unknown): string | null {
  const n = Number(id);
  if (!n || !db.prepare('SELECT id FROM customers WHERE id = ?').get(n)) return 'Choose the customer';
  return null;
}

// POST /api/technology-operations — {entity, to_number ('' = automatic), customer_id, title, to_date, status, notes}
router.post('/', (req: Request, res: Response) => {
  const body = req.body || {};
  const entity = String(body.entity || '').toUpperCase();
  if (!isEntityCode(entity)) { res.status(400).json({ error: 'Choose the entity (BE or NL)' }); return; }
  const custErr = customerError(body.customer_id);
  if (custErr) { res.status(400).json({ error: custErr }); return; }
  if (body.to_date && !validDate(body.to_date)) { res.status(400).json({ error: 'Invalid date' }); return; }
  const status = body.status ? body.status : 'open';
  if (!isStatus(status)) { res.status(400).json({ error: 'Unknown status' }); return; }
  const date = body.to_date || todayISO();
  const year = yearOf(date);
  const typed = String(body.to_number ?? '').trim();
  const title = String(body.title ?? '').trim() || null;
  const notes = String(body.notes ?? '').trim() || null;

  const insert = (number: string) => db.prepare(`
    INSERT INTO technology_operations (to_number, entity, year, seq, customer_id, title, to_date, status, notes, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(number, entity, year, seqOf(number, entity, year), Number(body.customer_id), title, date, status, notes, req.user?.userId ?? null);

  if (typed) {
    if (!CUSTOM_NUMBER.test(typed)) { res.status(400).json({ error: 'The number may use letters, digits and - _ . / only' }); return; }
    if (numberTaken(typed)) {
      res.status(409).json({ error: `${typed} is already used`, suggested: nextTechnologyNumber(entity, year) });
      return;
    }
    const result = insert(typed);
    notifyAdmin({ action: 'created', entity: 'Technology Operation', label: typed, detail: title || undefined, ...who(req) });
    res.status(201).json(detail(Number(result.lastInsertRowid)));
    return;
  }
  // Two people creating at once can pick the same number — the second takes the next one
  for (let attempt = 0; attempt < 5; attempt++) {
    const number = nextTechnologyNumber(entity, year);
    try {
      const result = insert(number);
      notifyAdmin({ action: 'created', entity: 'Technology Operation', label: number, detail: title || undefined, ...who(req) });
      res.status(201).json(detail(Number(result.lastInsertRowid)));
      return;
    } catch (err: any) {
      if (!/UNIQUE/i.test(String(err?.message))) throw err;
    }
  }
  res.status(409).json({ error: 'Could not assign a number — try again' });
});

// PUT /api/technology-operations/:id — a field left out keeps its value
router.put('/:id', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM technology_operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const body = req.body || {};
  const customerId = body.customer_id === undefined ? existing.customer_id : body.customer_id;
  const custErr = customerError(customerId);
  if (custErr) { res.status(400).json({ error: custErr }); return; }
  if (body.to_date !== undefined && body.to_date && !validDate(body.to_date)) { res.status(400).json({ error: 'Invalid date' }); return; }
  const status = body.status === undefined || body.status === '' ? existing.status : body.status;
  if (!isStatus(status)) { res.status(400).json({ error: 'Unknown status' }); return; }
  const title = body.title === undefined ? existing.title : (String(body.title ?? '').trim() || null);
  const notes = body.notes === undefined ? existing.notes : (String(body.notes ?? '').trim() || null);
  const date = body.to_date === undefined ? existing.to_date : (body.to_date || null);

  let number = existing.to_number as string;
  const typed = String(body.to_number ?? '').trim();
  if (body.to_number !== undefined && typed && typed !== existing.to_number) {
    if (!CUSTOM_NUMBER.test(typed)) { res.status(400).json({ error: 'The number may use letters, digits and - _ . / only' }); return; }
    if (numberTaken(typed, existing.id)) {
      res.status(409).json({ error: `${typed} is already used`, suggested: nextTechnologyNumber(existing.entity, existing.year) });
      return;
    }
    number = typed;
  }

  db.prepare(`
    UPDATE technology_operations
    SET to_number = ?, seq = ?, customer_id = ?, title = ?, to_date = ?, status = ?, notes = ?, updated_at = datetime('now')
    WHERE id = ?
  `).run(number, number === existing.to_number ? existing.seq : seqOf(number, existing.entity, existing.year),
    Number(customerId), title, date, status, notes, existing.id);
  if (title !== existing.title) { relabelProject(existing.id); syncProjectExpenses(); }

  const changes = [
    number !== existing.to_number ? `renumbered from ${existing.to_number}` : '',
    status !== existing.status ? `status: ${STATUS_LABEL[existing.status] || existing.status} → ${STATUS_LABEL[status]}` : '',
    title !== existing.title ? `title: ${title || '—'}` : '',
  ].filter(Boolean);
  notifyAdmin({
    action: 'updated', entity: 'Technology Operation', label: number,
    detail: changes.length ? changes.join('; ') : undefined, ...who(req),
  });
  res.json(detail(existing.id));
});

router.delete('/:id', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM technology_operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const paid = db.prepare(`
    SELECT i.invoice_number FROM invoices i
    WHERE i.technology_operation_id = ?
      AND (EXISTS (SELECT 1 FROM wire_transfers w WHERE w.invoice_id = i.id) OR i.status = 'paid')
  `).all(existing.id) as any[];
  if (paid.length) {
    res.status(400).json({ error: `Invoice ${paid.map(p => p.invoice_number).join(', ')} is paid — it can't be deleted with the operation` });
    return;
  }
  for (const inv of db.prepare('SELECT * FROM invoice_documents WHERE to_id = ?').all(existing.id) as any[]) deleteInvoiceDocument(inv);
  const by = archivedBy(req);
  for (const e of db.prepare('SELECT * FROM technology_expenses WHERE to_id = ?').all(existing.id) as any[]) {
    if (e.file_path) archiveStored('technology-expenses', e.file_path, { section: SECTION, context: expenseContext(existing.to_number, e), fileName: e.file_name }, by);
  }
  db.prepare('DELETE FROM technology_expenses WHERE to_id = ?').run(existing.id);
  db.prepare('DELETE FROM technology_operations WHERE id = ?').run(existing.id);
  notifyAdmin({ action: 'deleted', entity: 'Technology Operation', label: existing.to_number, ...who(req) });
  res.json({ ok: true });
});

// ── Expenses ──────────────────────────────────────────────────────────────

function expenseContext(toNumber: string, e: any): string {
  const what = [e.supplier_name, e.reference].filter(Boolean).join(' ');
  return what ? `${toNumber} — ${what}` : toNumber;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const numOrNull = (v: unknown): number | null => {
  if (v === '' || v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** EUR value of the net amount on the expense date (null when the rate is unavailable). */
async function eurOf(net: number, currency: string, date: string | null): Promise<{ fx_rate: number | null; eur_amount: number | null }> {
  if (currency === 'EUR') return { fx_rate: 1, eur_amount: round2(net) };
  // Never a made-up rate of 1: no rate → no EUR value (shown as "?" and left out of the EUR totals)
  const rate = await getEurRateOrNull(currency, date || todayISO());
  return rate ? { fx_rate: rate, eur_amount: round2(net * rate) } : { fx_rate: null, eur_amount: null };
}

/**
 * Expenses in another currency whose EUR value is missing or was taken 1:1
 * (an exchange-rate lookup that failed used to give 1.0 — 3,182 KRW showed as
 * €3,182): the rate of the expense date is fetched again and the EUR value
 * redone. Project expenses are corrected at their supplier invoice too.
 * Returns how many were fixed.
 */
const fxRepairedAt = new Map<number, number>();

export async function repairExpenseFx(toId?: number): Promise<number> {
  const rows = db.prepare(`
    SELECT id, to_id, demo_invoice_id, net_amount, vat_amount, currency, expense_date, fx_rate, eur_amount FROM technology_expenses
    WHERE UPPER(COALESCE(currency, 'EUR')) != 'EUR' ${toId ? 'AND to_id = ?' : ''}
      AND (eur_amount IS NULL OR fx_rate IS NULL OR fx_rate = 1 OR (net_amount != 0 AND ABS(eur_amount - net_amount) < 0.005))
  `).all(...(toId ? [toId] : [])) as any[];
  let fixed = 0;
  for (const e of rows) {
    const cur = String(e.currency).toUpperCase();
    const rate = await getEurRateOrNull(cur, e.expense_date || todayISO());
    if (!rate || rate === 1) {
      // No rate to be had now: a 1:1 value is known to be wrong — cleared (shown "?", out of the totals) until one is
      if (e.eur_amount != null && (Number(e.fx_rate) === 1 || Math.abs(Number(e.eur_amount) - Number(e.net_amount)) < 0.005)) {
        db.prepare('UPDATE technology_expenses SET fx_rate = NULL, eur_amount = NULL WHERE id = ?').run(e.id);
        if (e.demo_invoice_id) db.prepare('UPDATE demo_invoices SET fx_rate = NULL, eur_amount = NULL, vat_eur_amount = NULL WHERE id = ? AND (fx_rate = 1 OR (amount != 0 AND ABS(eur_amount - amount) < 0.005))').run(e.demo_invoice_id);
        fixed++;
      }
      continue;
    }
    const eur = round2((Number(e.net_amount) || 0) * rate);
    db.prepare('UPDATE technology_expenses SET fx_rate = ?, eur_amount = ? WHERE id = ?').run(rate, eur, e.id);
    if (e.demo_invoice_id) {
      db.prepare('UPDATE demo_invoices SET fx_rate = ?, eur_amount = ?, vat_eur_amount = ? WHERE id = ? AND UPPER(COALESCE(currency, \'EUR\')) = ?')
        .run(rate, eur, round2((Number(e.vat_amount) || 0) * rate), e.demo_invoice_id, cur);
    }
    fixed++;
  }
  if (fixed) { console.log(`[technology] EUR value redone on ${fixed} expense(s) in another currency`); }
  return fixed;
}

let creditOutUntil = 0;

/** readExpenseRaw with the currency rules (Chinese suppliers invoice in USD, a code in the text counts). */
async function readExpense(buf: Buffer, fileName: string, sha: string, force = false) {
  const r = await readExpenseRaw(buf, fileName, sha, force);
  const text = isPdf(buf) ? (await pdfText(buf)).text : '';
  const read = r.read_by === 'ai' ? r.currency : (r.currency === 'EUR' ? null : r.currency);
  const d = decideCurrency(read, text, isChineseSupplier({ name: r.supplier_name, country: (r as any).supplier_country, text }));
  if (d.currency === r.currency && !d.note) return r;
  const note = d.note === 'currency_china_eur' ? 'Chinese supplier in EUR — check the currency'
    : d.currency !== r.currency ? `Currency set to ${d.currency}${d.note === 'currency_china_usd' ? ' (Chinese supplier)' : ' (shown on the invoice)'} — please check` : null;
  return { ...r, currency: d.currency, read_warning: [r.read_warning, note].filter(Boolean).join(' · ') || null };
}

/** What an uploaded expense says: Claude first (cached by sha256, within the AI budget), the basic reader otherwise. */
async function readExpenseRaw(buf: Buffer, fileName: string, sha: string, force = false) {
  let warning: string | null = null;
  if (invoiceReaderConfigured() && Date.now() >= creditOutUntil) {
    try {
      const x = await readSupplierInvoice({ fileHash: sha, file: buf, categories: invoiceCategories(), force });
      if (x) {
        const sign = x.is_credit_note ? -1 : 1;
        const net = x.net_amount ?? (x.total_amount != null && x.vat_amount != null ? x.total_amount - x.vat_amount : x.total_amount);
        return {
          expense_date: x.issue_date, supplier_name: x.supplier_name, reference: x.invoice_number,
          description: x.description, currency: (x.currency || 'EUR').toUpperCase(),
          net_amount: net != null ? sign * Math.abs(net) : 0,
          vat_amount: x.vat_amount != null ? sign * Math.abs(x.vat_amount) : null,
          total_amount: x.total_amount != null ? sign * Math.abs(x.total_amount) : null,
          read_by: 'ai', read_warning: net == null ? 'Amount not found — please check' : null, supplier_country: x.supplier_country,
        };
      }
      warning = 'Could not be read automatically — please check';
    } catch (err: any) {
      if (isCreditError(err)) creditOutUntil = Date.now() + 5 * 60_000;
      warning = err instanceof AiBudgetError ? 'Monthly AI limit reached — read by the basic reader, please check' : 'AI reading unavailable — read by the basic reader, please check';
      console.warn(`[technology] Claude read failed for ${fileName}:`, err?.message || err);
    }
  } else {
    warning = 'AI reading unavailable — read by the basic reader, please check';
  }
  if (isPdf(buf)) {
    const r = await parsePDFInvoice(buf, fileName);
    return {
      expense_date: r.issueDate, supplier_name: r.supplierName === 'Unknown' ? null : r.supplierName, reference: r.invoiceId,
      description: null, currency: (r.currency || 'EUR').toUpperCase(), net_amount: Number(r.amount) || 0,
      vat_amount: Number(r.vatAmount) || null, total_amount: r.amount ? round2(Number(r.amount) + (Number(r.vatAmount) || 0)) : null,
      read_by: 'basic', read_warning: warning,
    };
  }
  return {
    expense_date: null, supplier_name: null, reference: null, description: null, currency: 'EUR',
    net_amount: 0, vat_amount: null, total_amount: null, read_by: 'manual', read_warning: warning || 'Fill in the amounts',
  };
}

/** Fields of a manual expense / an edit, normalised. */
function expenseFields(body: any, existing: any = {}) {
  const pick = (key: string) => (body[key] === undefined ? existing[key] ?? null : body[key]);
  const text = (key: string) => { const v = pick(key); return v == null ? null : (String(v).trim() || null); };
  const date = text('expense_date');
  return {
    expense_date: date && validDate(date) ? date : null,
    supplier_name: text('supplier_name'),
    reference: text('reference'),
    description: text('description'),
    currency: (String(pick('currency') || 'EUR').trim().toUpperCase() || 'EUR').slice(0, 3),
    net_amount: numOrNull(pick('net_amount')) ?? 0,
    vat_amount: numOrNull(pick('vat_amount')),
    total_amount: numOrNull(pick('total_amount')),
    expense_category: knownCategory(pick('expense_category')),
  };
}

function loadTo(id: unknown) {
  return db.prepare('SELECT * FROM technology_operations WHERE id = ?').get(Number(id)) as any;
}

// POST /api/technology-operations/:id/expenses — multipart `files` (each read and added), or JSON (a manual expense)
router.post('/:id/expenses', uploadTechnologyExpense.array('files', 50), async (req: Request, res: Response) => {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  const to = loadTo(req.params.id);
  if (!to) {
    for (const f of files) { try { fs.unlinkSync(f.path); } catch { /* best effort */ } }
    res.status(404).json({ error: 'Technology operation not found' });
    return;
  }
  const added: number[] = [];
  if (!files.length) {
    const f = expenseFields(req.body || {});
    const fx = await eurOf(f.net_amount, f.currency, f.expense_date);
    const result = db.prepare(`
      INSERT INTO technology_expenses (to_id, expense_date, supplier_name, reference, description, net_amount, vat_amount, total_amount,
        currency, fx_rate, eur_amount, read_by, created_by, expense_category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', ?, ?)
    `).run(to.id, f.expense_date || todayISO(), f.supplier_name, f.reference, f.description, f.net_amount, f.vat_amount, f.total_amount,
      f.currency, fx.fx_rate, fx.eur_amount, req.user?.userId ?? null,
      f.expense_category ?? guessExpenseCategory(f.supplier_name, f.description, f.reference));
    added.push(Number(result.lastInsertRowid));
  }
  for (const file of files) {
    if (!/^[a-zA-Z0-9._-]+$/.test(file.filename)) { try { fs.unlinkSync(file.path); } catch { /* best effort */ } continue; }
    const buf = fs.readFileSync(file.path);
    const sha = crypto.createHash('sha256').update(buf).digest('hex');
    const r = await readExpense(buf, file.originalname, sha);
    const fx = await eurOf(r.net_amount, r.currency, r.expense_date);
    const result = db.prepare(`
      INSERT INTO technology_expenses (to_id, expense_date, supplier_name, reference, description, net_amount, vat_amount, total_amount,
        currency, fx_rate, eur_amount, file_path, file_name, sha256, read_by, read_warning, created_by, expense_category)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(to.id, r.expense_date, r.supplier_name, r.reference, r.description, round2(r.net_amount), r.vat_amount, r.total_amount,
      r.currency, fx.fx_rate, fx.eur_amount, file.filename, file.originalname, sha, r.read_by, r.read_warning, req.user?.userId ?? null,
      guessExpenseCategory(r.supplier_name, r.description, r.reference, file.originalname));
    added.push(Number(result.lastInsertRowid));
  }
  notifyAdmin({
    action: 'created', entity: 'Technology Operation Expense', label: to.to_number,
    detail: `${added.length} expense(s) added`, ...who(req),
  });
  const rows = added.length
    ? db.prepare(`${EXPENSE_SELECT} WHERE e.id IN (${added.map(() => '?').join(',')})`).all(...added)
    : [];
  res.status(201).json({ expenses: rows });
});

// PUT /api/technology-operations/:id/expenses/:expenseId — a field left out keeps its value; EUR redone
router.put('/:id/expenses/:expenseId', async (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM technology_expenses WHERE id = ? AND to_id = ?').get(Number(req.params.expenseId), Number(req.params.id)) as any;
  if (!existing) { res.status(404).json({ error: 'Expense not found' }); return; }
  const billed = existing.invoice_document_id
    ? (db.prepare("SELECT invoice_number FROM invoice_documents WHERE id = ? AND status = 'final'").get(existing.invoice_document_id) as any)
    : null;
  const f = expenseFields(req.body || {}, existing);
  // Only the category may change on an expense already on a generated invoice
  if (billed) {
    const onlyCategory = Object.keys(req.body || {}).every(k => k === 'expense_category');
    if (!onlyCategory) { res.status(400).json({ error: `This expense is on invoice ${billed.invoice_number} — its amounts can't change any more` }); return; }
    db.prepare('UPDATE technology_expenses SET expense_category = ? WHERE id = ?').run(f.expense_category, existing.id);
    res.json(db.prepare(`${EXPENSE_SELECT} WHERE e.id = ?`).get(existing.id));
    return;
  }
  const fx = await eurOf(f.net_amount, f.currency, f.expense_date);
  if (existing.demo_invoice_id) {
    // A project expense: the supplier invoice is the source — the edit goes there, the mirror follows
    const vatEur = f.vat_amount != null && fx.fx_rate != null ? round2(f.vat_amount * fx.fx_rate) : null;
    db.prepare(`UPDATE demo_invoices SET issue_date = COALESCE(?, issue_date), month = COALESCE(?, month), supplier = COALESCE(?, supplier),
        invoice_id = COALESCE(?, invoice_id), amount = ?, vat_amount = ?, currency = ?, fx_rate = ?, eur_amount = ?, vat_eur_amount = ?
      WHERE id = ?`)
      .run(f.expense_date, f.expense_date ? f.expense_date.slice(0, 7) : null, f.supplier_name, f.reference,
        f.net_amount, f.vat_amount ?? 0, f.currency, fx.fx_rate, fx.eur_amount, vatEur, existing.demo_invoice_id);
    syncProjectExpenses();
    db.prepare('UPDATE technology_expenses SET description = ?, total_amount = COALESCE(?, total_amount), expense_category = ?, read_warning = NULL WHERE id = ?')
      .run(f.description, f.total_amount, f.expense_category, existing.id);
    db.saveToDisk();
    res.json(db.prepare(`${EXPENSE_SELECT} WHERE e.id = ?`).get(existing.id));
    return;
  }
  db.prepare(`
    UPDATE technology_expenses SET expense_date = ?, supplier_name = ?, reference = ?, description = ?, net_amount = ?, vat_amount = ?,
      total_amount = ?, currency = ?, fx_rate = ?, eur_amount = ?, expense_category = ?, read_warning = NULL
    WHERE id = ?
  `).run(f.expense_date, f.supplier_name, f.reference, f.description, f.net_amount, f.vat_amount, f.total_amount,
    f.currency, fx.fx_rate, fx.eur_amount, f.expense_category, existing.id);
  res.json(db.prepare(`${EXPENSE_SELECT} WHERE e.id = ?`).get(existing.id));
});

// DELETE /api/technology-operations/:id/expenses/:expenseId — not while it is on a generated invoice; the file goes to the Archive
router.delete('/:id/expenses/:expenseId', (req: Request, res: Response) => {
  const expense = db.prepare(`${EXPENSE_SELECT} WHERE e.id = ? AND e.to_id = ?`).get(Number(req.params.expenseId), Number(req.params.id)) as any;
  if (!expense) { res.status(404).json({ error: 'Expense not found' }); return; }
  if (expense.invoice_document_id && expense.invoice_status === 'final') {
    res.status(400).json({ error: `This expense is on invoice ${expense.invoice_number} — remove it from the invoice first` });
    return;
  }
  if (expense.demo_invoice_id) {
    // A project expense: deleting it deletes its supplier invoice (PDF to the Archive); the mirror goes with it
    const inv = db.prepare('SELECT id, batch_id FROM demo_invoices WHERE id = ?').get(expense.demo_invoice_id) as any;
    if (inv) removeDemoInvoice(inv, req);
    syncProjectExpenses();
    db.saveToDisk();
    const to = loadTo(expense.to_id);
    notifyAdmin({ action: 'deleted', entity: 'Technology Operation Expense', label: `${to?.to_number || ''} — ${expense.supplier_name || expense.reference || 'project expense'}`, ...who(req) });
    res.json({ ok: true });
    return;
  }
  const to = loadTo(expense.to_id);
  if (expense.file_path) {
    archiveStored('technology-expenses', expense.file_path, { section: SECTION, context: expenseContext(to?.to_number || '', expense), fileName: expense.file_name }, archivedBy(req));
  }
  db.prepare('DELETE FROM technology_expenses WHERE id = ?').run(expense.id);
  notifyAdmin({ action: 'deleted', entity: 'Technology Operation Expense', label: `${to?.to_number || ''} — ${expense.file_name || expense.supplier_name || 'expense'}`, ...who(req) });
  res.json({ ok: true });
});

/** Keeps a generated invoice's own list of billed expenses (`data.expense_ids`, and a pending draft's) in step. */
function setDocExpenseIds(docId: number, change: (ids: number[]) => number[]): void {
  const doc = db.prepare('SELECT data, draft_data FROM invoice_documents WHERE id = ?').get(docId) as any;
  if (!doc) return;
  const patch = (raw: string | null) => {
    if (!raw) return raw;
    try {
      const d = JSON.parse(raw);
      const ids = Array.isArray(d.expense_ids) ? d.expense_ids.map(Number).filter((n: number) => n > 0) : [];
      d.expense_ids = [...new Set(change(ids))];
      return JSON.stringify(d);
    } catch { return raw; }
  };
  db.prepare('UPDATE invoice_documents SET data = ?, draft_data = ? WHERE id = ?').run(patch(doc.data), patch(doc.draft_data), docId);
}

/**
 * POST /:id/expenses/associate {expense_ids, target: {type: 'document'|'invoice'|'none', id?}}
 * Puts expenses on one of the operation's invoices — a TI generated here
 * (`invoice_document_id`; its expense list follows) or a customer invoice
 * linked to the operation (`billed_invoice_id`) — or back to "Not invoiced".
 * A generated PDF is not redrawn: the link records what the invoice covers.
 */
router.post('/:id/expenses/associate', (req: Request, res: Response) => {
  const to = loadTo(req.params.id);
  if (!to) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const ids = (Array.isArray(req.body?.expense_ids) ? req.body.expense_ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
  if (!ids.length) { res.status(400).json({ error: 'Choose the expenses' }); return; }
  const type = String(req.body?.target?.type || 'none');
  const targetId = Number(req.body?.target?.id) || 0;
  let doc: any = null, inv: any = null;
  if (type === 'document') {
    doc = db.prepare('SELECT id, invoice_number, status FROM invoice_documents WHERE id = ? AND to_id = ?').get(targetId, to.id);
    if (!doc) { res.status(400).json({ error: 'That invoice is not one of this operation' }); return; }
  } else if (type === 'invoice') {
    inv = db.prepare('SELECT id, invoice_number FROM invoices WHERE id = ? AND technology_operation_id = ?').get(targetId, to.id);
    if (!inv) { res.status(400).json({ error: 'Link that invoice to the operation first' }); return; }
  } else if (type !== 'none') { res.status(400).json({ error: 'Unknown target' }); return; }

  const rows = db.prepare(`SELECT id, invoice_document_id FROM technology_expenses WHERE to_id = ? AND id IN (${ids.map(() => '?').join(',')})`).all(to.id, ...ids) as any[];
  for (const e of rows) {
    if (e.invoice_document_id && e.invoice_document_id !== doc?.id) setDocExpenseIds(e.invoice_document_id, l => l.filter(x => x !== e.id));
    db.prepare('UPDATE technology_expenses SET invoice_document_id = ?, billed_invoice_id = ? WHERE id = ?').run(doc?.id ?? null, inv?.id ?? null, e.id);
  }
  if (doc) setDocExpenseIds(doc.id, l => [...l, ...rows.map(r => r.id)]);
  syncProjectExpenses();
  const label = doc ? doc.invoice_number : inv ? inv.invoice_number : 'not invoiced';
  notifyAdmin({ action: 'updated', entity: 'Technology Operation Expense', label: to.to_number, detail: `${rows.length} expense(s) → ${label}`, ...who(req) });
  res.json({ updated: rows.length, target: label });
});

// GET /:id/invoice-candidates?search= — customer invoices that can be linked to the operation (not generated here, not on another TO); same customer first
router.get('/:id/invoice-candidates', (req: Request, res: Response) => {
  const to = loadTo(req.params.id);
  if (!to) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const q = String(req.query.search || '').trim();
  const rows = db.prepare(`
    SELECT i.id, i.invoice_number, i.amount, i.currency, i.invoice_date, i.status, i.customer_id, c.name AS customer_name, i.file_name,
      o.operation_number
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN operations o ON o.id = i.operation_id
    WHERE i.type = 'customer' AND i.technology_operation_id IS NULL AND i.status != 'cancelled'
      AND NOT EXISTS (SELECT 1 FROM invoice_documents d WHERE d.invoice_id = i.id)
      ${q ? 'AND (i.invoice_number LIKE ? OR c.name LIKE ? OR COALESCE(i.notes, \'\') LIKE ?)' : ''}
    ORDER BY (i.customer_id = ?) DESC, COALESCE(i.invoice_date, i.created_at) DESC
    LIMIT 40
  `).all(...(q ? [`%${q}%`, `%${q}%`, `%${q}%`] : []), to.customer_id ?? -1) as any[];
  res.json(rows.map(r => ({ ...r, same_customer: r.customer_id === to.customer_id })));
});

// POST /:id/invoices/link {invoice_id} — a customer invoice issued elsewhere becomes one of the operation's invoices
router.post('/:id/invoices/link', (req: Request, res: Response) => {
  const to = loadTo(req.params.id);
  if (!to) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const inv = db.prepare(`SELECT id, invoice_number, technology_operation_id FROM invoices WHERE id = ? AND type = 'customer'`).get(Number(req.body?.invoice_id)) as any;
  if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
  if (inv.technology_operation_id && inv.technology_operation_id !== to.id) { res.status(400).json({ error: 'That invoice is on another technology operation' }); return; }
  db.prepare(`UPDATE invoices SET technology_operation_id = ?, updated_at = datetime('now') WHERE id = ?`).run(to.id, inv.id);
  db.saveToDisk();
  notifyAdmin({ action: 'updated', entity: 'Technology Operation', label: to.to_number, detail: `invoice ${inv.invoice_number} linked`, ...who(req) });
  res.json({ ok: true });
});

// POST /:id/invoices/:invoiceId/unlink — the invoice leaves the operation (kept); its expenses go back to "Not invoiced"
router.post('/:id/invoices/:invoiceId/unlink', (req: Request, res: Response) => {
  const to = loadTo(req.params.id);
  if (!to) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  const inv = db.prepare('SELECT id, invoice_number FROM invoices WHERE id = ? AND technology_operation_id = ?').get(Number(req.params.invoiceId), to.id) as any;
  if (!inv) { res.status(404).json({ error: 'Invoice not found on this operation' }); return; }
  if (db.prepare('SELECT 1 FROM invoice_documents WHERE invoice_id = ?').get(inv.id)) { res.status(400).json({ error: 'A generated invoice stays with its operation — delete it instead' }); return; }
  db.prepare('UPDATE technology_expenses SET billed_invoice_id = NULL WHERE billed_invoice_id = ?').run(inv.id);
  db.prepare(`UPDATE invoices SET technology_operation_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(inv.id);
  db.saveToDisk();
  notifyAdmin({ action: 'updated', entity: 'Technology Operation', label: to.to_number, detail: `invoice ${inv.invoice_number} unlinked`, ...who(req) });
  res.json({ ok: true });
});

/** Why an expense could not be read by the AI, in words. */
function problemText(p?: string | null): string {
  switch (p) {
    case 'limit': return 'the monthly AI spending limit is reached (Settings → AI reading)';
    case 'credit': return 'the AI account is out of credit';
    case 'not_configured': return 'AI reading is not set up on the server';
    case 'no_file': return 'there is no file to read';
    case 'unreadable': return 'the AI could not find an invoice in the file';
    default: return 'the AI reading failed';
  }
}

/** Reads one expense again (AI, forced). Project expenses are re-read at their supplier invoice. */
async function rereadExpense(e: any): Promise<{ ok: boolean; reason?: string }> {
  if (e.demo_invoice_id) {
    const r = await rereadDemoInvoice(e.demo_invoice_id);
    syncProjectExpenses();
    if (r.ok) {
      const fresh = db.prepare('SELECT supplier_name, description, reference FROM technology_expenses WHERE id = ?').get(e.id) as any;
      if (!e.expense_category && fresh) {
        db.prepare('UPDATE technology_expenses SET expense_category = ? WHERE id = ?').run(guessExpenseCategory(fresh.supplier_name, fresh.description, fresh.reference), e.id);
      }
    }
    return r.ok ? { ok: true } : { ok: false, reason: r.problem ? problemText(r.problem) : 'no amount was found on it' };
  }
  if (!e.file_path || !/^[a-zA-Z0-9._-]+$/.test(e.file_path)) return { ok: false, reason: problemText('no_file') };
  const full = resolveExpenseFile(e.file_path);
  if (!full) return { ok: false, reason: problemText('no_file') };
  const buf = fs.readFileSync(full);
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const r = await readExpense(buf, e.file_name || 'expense', sha, true);
  if (r.read_by !== 'ai') return { ok: false, reason: r.read_warning || problemText('error') };
  const fx = await eurOf(r.net_amount, r.currency, r.expense_date);
  db.prepare(`UPDATE technology_expenses SET expense_date = COALESCE(?, expense_date), supplier_name = COALESCE(?, supplier_name), reference = COALESCE(?, reference),
      description = COALESCE(?, description), net_amount = ?, vat_amount = ?, total_amount = ?, currency = ?, fx_rate = ?, eur_amount = ?,
      read_by = 'ai', read_warning = ?, expense_category = COALESCE(expense_category, ?) WHERE id = ?`)
    .run(r.expense_date, r.supplier_name, r.reference, r.description, round2(r.net_amount), r.vat_amount, r.total_amount, r.currency,
      fx.fx_rate, fx.eur_amount, r.read_warning, guessExpenseCategory(r.supplier_name, r.description, r.reference), e.id);
  return r.net_amount ? { ok: true } : { ok: false, reason: 'no amount was found on it' };
}

function resolveExpenseFile(name: string): string | null {
  const dir = path.join(process.env.UPLOADS_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'uploads'), 'technology-expenses');
  const full = path.join(dir, name);
  return fs.existsSync(full) ? full : null;
}

/** What a stored file is, from its first bytes (a project copy is always named .pdf). */
function sniffType(buf: Buffer): { type: string; ext: string } {
  if (buf.subarray(0, 4).toString('latin1') === '%PDF') return { type: 'application/pdf', ext: '.pdf' };
  if (buf[0] === 0x89 && buf.subarray(1, 4).toString('latin1') === 'PNG') return { type: 'image/png', ext: '.png' };
  if (buf[0] === 0xff && buf[1] === 0xd8) return { type: 'image/jpeg', ext: '.jpg' };
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return { type: 'image/webp', ext: '.webp' };
  return { type: 'application/pdf', ext: '.pdf' };
}

// GET /api/technology-operations/:id/expenses/:expenseId/file — the expense's file (preview / download);
// a project expense whose copy is missing gets it again from its supplier invoice
/** The file of an expense (a project expense whose copy is missing is rebuilt from its supplier invoice). */
function expenseFileBuffer(e: { id: number; file_path: string | null; demo_invoice_id: number | null }): Buffer | null {
  let buf: Buffer | null = null;
  const stored = e.file_path && /^[a-zA-Z0-9._-]+$/.test(e.file_path) ? resolveExpenseFile(e.file_path) : null;
  if (stored) {
    try { buf = fs.readFileSync(stored); } catch { buf = null; }
  }
  if (!buf && e.demo_invoice_id) {
    const inv = db.prepare('SELECT pdf_file, embedded_pdf, pdf_filename FROM demo_invoices WHERE id = ?').get(e.demo_invoice_id) as any;
    const pdf = pdfOfRow(inv);
    if (pdf) {
      buf = pdf;
      // Put the copy back so the next look is a plain read
      try {
        const dir = path.join(process.env.UPLOADS_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'uploads'), 'technology-expenses');
        fs.mkdirSync(dir, { recursive: true });
        const name = `${Date.now()}-${crypto.randomBytes(8).toString('hex')}${sniffType(buf).ext}`;
        fs.writeFileSync(path.join(dir, name), buf);
        db.prepare('UPDATE technology_expenses SET file_path = ?, file_name = COALESCE(file_name, ?) WHERE id = ?').run(name, inv.pdf_filename || 'invoice.pdf', e.id);
      } catch (err: any) { console.warn('[technology] could not restore an expense file:', err?.message || err); }
    }
  }
  return buf && buf.length ? buf : null;
}

/** "2026-11-03 - Supplier - REF.pdf" — the name a downloaded expense file gets. */
function expenseDownloadName(e: any, buf: Buffer): string {
  const ext = path.extname(String(e.file_name || '')).toLowerCase() || sniffType(buf).ext || '.pdf';
  const parts = [e.expense_date, e.supplier_name, e.reference].filter(Boolean).map(String);
  const base = parts.length ? parts.join(' - ') : path.basename(String(e.file_name || `expense-${e.id}`), path.extname(String(e.file_name || '')));
  return (base.replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150) || `expense-${e.id}`) + ext;
}

router.get('/:id/expenses/:expenseId/file', (req: Request, res: Response) => {
  const e = db.prepare('SELECT id, file_path, file_name, demo_invoice_id, expense_date, supplier_name, reference FROM technology_expenses WHERE id = ? AND to_id = ?')
    .get(Number(req.params.expenseId), Number(req.params.id)) as any;
  if (!e) { res.status(404).json({ error: 'Expense not found' }); return; }
  const buf = expenseFileBuffer(e);
  if (!buf) { res.status(404).json({ error: 'The file of this expense is missing' }); return; }
  const { type } = sniffType(buf);
  const download = req.query.download === '1';
  const name = download ? expenseDownloadName(e, buf) : String(e.file_name || 'expense');
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${name.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send(buf);
});

const uploadsDir = process.env.UPLOADS_PATH || path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'uploads');
/** One invoice of the operation (`doc` = a TI generated here, `inv` = an uploaded / linked invoice) with its expenses and its PDF. */
async function recoSource(toId: number, kind: string, invId: number) {
  const op = db.prepare('SELECT id, to_number FROM technology_operations WHERE id = ?').get(toId) as any;
  if (!op) return { error: 'Technology operation not found' };
  let label = '', pdf: { buf: Buffer; name: string } | null = null, expenses: any[] = [];
  if (kind === 'doc') {
    const d = db.prepare('SELECT * FROM invoice_documents WHERE id = ? AND to_id = ?').get(invId, toId) as any;
    if (!d) return { error: 'Invoice not found on this operation' };
    label = d.invoice_number || `TI ${d.id}`;
    expenses = db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? AND e.invoice_document_id = ? ORDER BY e.expense_date, e.id`).all(toId, invId) as any[];
    try {
      if (d.status === 'final' && d.file_path && /^[a-zA-Z0-9._-]+$/.test(d.file_path)) {
        const full = path.join(uploadsDir, 'operation-docs', d.file_path);
        if (fs.existsSync(full)) pdf = { buf: fs.readFileSync(full), name: d.file_name || `${label}.pdf` };
      } else {
        // A draft goes in as the watermarked DRAFT rendering
        const data = JSON.parse(d.data || '{}') || {};
        pdf = { buf: await buildDocumentPdf('invoice', applyEntityBank({ ...data, watermark: 'DRAFT' } as DocumentData)), name: `${label}-DRAFT.pdf` };
      }
    } catch (err: any) { console.warn('[technology] reco: invoice PDF failed:', err?.message || err); }
  } else if (kind === 'inv') {
    const i = db.prepare('SELECT id, invoice_number, file_path, file_name FROM invoices WHERE id = ? AND technology_operation_id = ?').get(invId, toId) as any;
    if (!i) return { error: 'Invoice not found on this operation' };
    label = i.invoice_number || `Invoice ${i.id}`;
    expenses = db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? AND e.billed_invoice_id = ? ORDER BY e.expense_date, e.id`).all(toId, invId) as any[];
    if (i.file_path && /^[a-zA-Z0-9._-]+$/.test(i.file_path)) {
      const full = path.join(uploadsDir, 'invoices', i.file_path);
      try { if (fs.existsSync(full)) pdf = { buf: fs.readFileSync(full), name: i.file_name || `${label}.pdf` }; } catch { /* left out */ }
    }
  } else return { error: 'Unknown invoice kind' };
  return { op, label, expenses, pdf };
}
const safeName = (s: string) => String(s).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/\s+/g, ' ').trim().slice(0, 150);
const sendFile = (res: Response, buf: Buffer, name: string, type: string) => {
  res.setHeader('Content-Type', type);
  res.setHeader('Content-Disposition', `attachment; filename="${name.replace(/[^\w.\- ]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(name)}`);
  res.send(buf);
};
const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

// GET /api/technology-operations/:id/invoices/:kind/:invId/reco — the invoice's reconciliation Excel (Reco_<invoice#>.xlsx)
router.get('/:id/invoices/:kind/:invId/reco', async (req: Request, res: Response) => {
  const src = await recoSource(Number(req.params.id), String(req.params.kind), Number(req.params.invId));
  if ('error' in src) { res.status(404).json({ error: src.error }); return; }
  sendFile(res, await buildRecoWorkbook(src.label, src.expenses), `Reco_${safeName(src.label)}.xlsx`, XLSX_TYPE);
});

// GET /api/technology-operations/:id/invoices/:kind/:invId/zip — <invoice#>.zip: the invoice PDF, Reco_<invoice#>.xlsx
// and a folder per expense category holding its expense files
router.get('/:id/invoices/:kind/:invId/zip', async (req: Request, res: Response) => {
  const src = await recoSource(Number(req.params.id), String(req.params.kind), Number(req.params.invId));
  if ('error' in src) { res.status(404).json({ error: src.error }); return; }
  const zip = new JSZip();
  const used = new Set<string>();
  const missing: string[] = [];
  const add = (name: string, buf: Buffer) => {
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    let n = name;
    for (let i = 2; used.has(n.toLowerCase()); i++) n = `${base} (${i})${ext}`;
    used.add(n.toLowerCase());
    zip.file(n, buf);
  };
  if (src.pdf) add(safeName(src.pdf.name) || `${safeName(src.label)}.pdf`, src.pdf.buf);
  add(`Reco_${safeName(src.label)}.xlsx`, await buildRecoWorkbook(src.label, src.expenses));
  for (const e of src.expenses) {
    const buf = expenseFileBuffer(e);
    if (!buf) { missing.push([e.expense_date, e.supplier_name, e.reference].filter(Boolean).join(' - ') || `expense ${e.id}`); continue; }
    add(`${safeName(recoCategory(e)) || 'Other'}/${expenseDownloadName(e, buf)}`, buf);
  }
  if (missing.length) zip.file('MISSING FILES.txt', `These expenses have no file:\r\n${missing.join('\r\n')}\r\n`);
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  res.setHeader('X-Files', String(src.expenses.length - missing.length));
  res.setHeader('X-Missing', String(missing.length));
  sendFile(res, out, `${safeName(src.label)}.zip`, 'application/zip');
});

// POST /api/technology-operations/:id/expenses/download {ids} — the ticked expenses' files in one ZIP
router.post('/:id/expenses/download', async (req: Request, res: Response) => {
  const toId = Number(req.params.id);
  const op = db.prepare('SELECT id, to_number, title FROM technology_operations WHERE id = ?').get(toId) as any;
  if (!op) { res.status(404).json({ error: 'Technology operation not found' }); return; }
  // ids = the ticked expenses; all: true = every expense of the operation, in a folder per invoice
  const all = req.body?.all === true;
  const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, 2000);
  if (!all && !ids.length) { res.status(400).json({ error: 'No expenses chosen' }); return; }
  const rows = (all
    ? db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? ORDER BY e.expense_date, e.id`).all(toId)
    : db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? AND e.id IN (${ids.map(() => '?').join(',')}) ORDER BY e.expense_date, e.id`).all(toId, ...ids)) as any[];
  const byInvoice = all || req.body?.folders === 'invoice';
  const folderOf = (e: any) => !byInvoice ? ''
    : `${String(e.invoice_number || (e.billed_invoice_number ? `${e.billed_invoice_number} (uploaded)` : 'Not invoiced')).replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').trim() || 'Not invoiced'}/`;
  const zip = new JSZip();
  const used = new Set<string>();
  const missing: string[] = [];
  for (const e of rows) {
    const buf = expenseFileBuffer(e);
    if (!buf) { missing.push([e.expense_date, e.supplier_name, e.reference].filter(Boolean).join(' - ') || `expense ${e.id}`); continue; }
    let name = folderOf(e) + expenseDownloadName(e, buf);
    const ext = path.extname(name), base = name.slice(0, name.length - ext.length);
    for (let n = 2; used.has(name.toLowerCase()); n++) name = `${base} (${n})${ext}`;
    used.add(name.toLowerCase());
    zip.file(name, buf);
  }
  if (!used.size) { res.status(404).json({ error: 'None of the chosen expenses has a file' }); return; }
  if (missing.length) zip.file('MISSING FILES.txt', `These expenses have no file:\r\n${missing.join('\r\n')}\r\n`);
  const out = await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE', compressionOptions: { level: 6 } });
  const zipName = `${op.to_number || 'TO'} expenses.zip`;
  res.setHeader('Content-Type', 'application/zip');
  res.setHeader('Content-Disposition', `attachment; filename="${zipName.replace(/[^\w.\- ]/g, '_')}"`);
  res.setHeader('X-Files', String(used.size));
  res.setHeader('X-Missing', String(missing.length));
  res.send(out);
});

// POST /api/technology-operations/:id/expenses/:expenseId/reread — read the file again with the AI
router.post('/:id/expenses/:expenseId/reread', async (req: Request, res: Response) => {
  const e = db.prepare(`${EXPENSE_SELECT} WHERE e.id = ? AND e.to_id = ?`).get(Number(req.params.expenseId), Number(req.params.id)) as any;
  if (!e) { res.status(404).json({ error: 'Expense not found' }); return; }
  if (e.invoice_status === 'final') { res.status(400).json({ error: `This expense is on invoice ${e.invoice_number}` }); return; }
  const r = await rereadExpense(e);
  db.saveToDisk();
  const row = db.prepare(`${EXPENSE_SELECT} WHERE e.id = ? OR e.demo_invoice_id = ?`).get(e.id, e.demo_invoice_id ?? -1);
  res.json({ ok: r.ok, reason: r.reason || null, expense: row });
});

// POST /api/technology-operations/:id/expenses/reread-unread — every expense with no amount, read again
router.post('/:id/expenses/reread-unread', async (req: Request, res: Response) => {
  const rows = db.prepare(`${EXPENSE_SELECT} WHERE e.to_id = ? AND COALESCE(e.net_amount, 0) = 0 AND COALESCE(d.status, '') != 'final'`).all(Number(req.params.id)) as any[];
  let fixed = 0;
  const failed: Array<{ id: number; name: string; reason: string }> = [];
  for (const e of rows) {
    try {
      const r = await rereadExpense(e);
      if (r.ok) fixed++;
      else failed.push({ id: e.id, name: e.reference || e.file_name || `#${e.id}`, reason: r.reason || 'not read' });
      // The AI is out (limit / credit / not set up): no point trying the rest
      if (!r.ok && /limit|credit|not set up/.test(r.reason || '')) break;
    } catch (err: any) {
      failed.push({ id: e.id, name: e.reference || e.file_name || `#${e.id}`, reason: err?.message || 'reading failed' });
    }
  }
  db.saveToDisk();
  res.json({ tried: rows.length, fixed, failed });
});

// GET /api/technology-operations/expense-categories · POST {name} adds one
router.get('/expense-categories/list', (_req: Request, res: Response) => { res.json(expenseCategories()); });
router.post('/expense-categories/list', (req: Request, res: Response) => {
  const name = String(req.body?.name || '').trim();
  if (!name) { res.status(400).json({ error: 'Type the category name' }); return; }
  res.json(addExpenseCategory(name));
});

export default router;
