import { Router, Request, Response } from 'express';
import db from '../database.js';
import { withBalances, outstandingByOperation, balancesFor } from '../lib/invoiceBalance.js';
import { archiveStored, archiveFile, archiveBuffer, archivedBy, ownerOf, contextOf } from '../lib/archive.js';
import { refreshEstimatedPaymentDate, dueDateForInvoice } from '../lib/paymentTerms.js';
import { fileGeneratedForOperation, draftsForOperation } from '../lib/fileGenerated.js';
import { getEurRate, getEurRateOrNull } from '../lib/fx.js';
import { notifyAdmin } from '../lib/notify.js';
import { resolveCountry } from '../lib/portCountry.js';
import { scoreCandidate } from '../lib/wireMatch.js';
import { withSplitInfo, archiveWireFileIfUnused, openItemsForCustomer, suggestSplit } from '../lib/wireSplit.js';
import { entityFromOperationNumber, entityProfile, isEntityCode } from '../lib/companyEntity.js';
import { sendDocumentsEmail, withSizes } from '../lib/documentMail.js';
import { uploadOperationDoc } from '../middleware/upload.js';
import { deleteInvoiceDocument } from './invoice-documents.js';
import { findBillOfLading } from './packing-lists.js';
import { saveDeclarationToLibrary } from '../lib/documentSources.js';
import { mountOwnerDocumentRoutes } from '../lib/ownerDocumentRoutes.js';
import { getOwner } from '../lib/docOwner.js';
import { deleteDeclaration } from './declarations.js';
import { deleteProformaRow } from './proforma-invoices.js';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsBase = process.env.UPLOADS_PATH || path.join(__dirname, '..', '..', 'uploads');
const router = Router();

/** "ETA 12/10/2026 → 15/10/2026; Notes changed" — for the operation change emails */
function describeChanges(before: any, after: any, fields: Record<string, string>): string {
  const show = (v: any) => {
    if (v === null || v === undefined || v === '') return '—';
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(v));
    return m ? `${m[3]}/${m[2]}/${m[1]}` : String(v);
  };
  return Object.entries(fields)
    .filter(([key]) => String(before[key] ?? '') !== String(after[key] ?? ''))
    .map(([key, name]) => ['notes', 'order_id', 'customer_id', 'supplier_id'].includes(key) ? `${name} changed` : `${name} ${show(before[key])} → ${show(after[key])}`)
    .join('; ');
}


// ── Categories ────────────────────────────────────────────────────────────────

router.get('/categories', (_req: Request, res: Response) => {
  const categories = db.prepare('SELECT * FROM document_categories ORDER BY name ASC').all();
  res.json(categories);
});

router.post('/categories', (req: Request, res: Response) => {
  const { name } = req.body;
  if (typeof name !== 'string' || !name.trim()) {
    res.status(400).json({ error: 'Category name is required' });
    return;
  }
  try {
    const result = db.prepare('INSERT INTO document_categories (name) VALUES (?)').run(name.trim());
    const cat = db.prepare('SELECT * FROM document_categories WHERE id = ?').get(result.lastInsertRowid);
    notifyAdmin({ action: 'created', entity: 'Operation', label: `Category: ${name.trim()}`, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
    res.status(201).json(cat);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE')) {
      res.status(409).json({ error: 'Category already exists' });
    } else {
      res.status(400).json({ error: err.message });
    }
  }
});

// ── Operations list ───────────────────────────────────────────────────────────

router.get('/', async (req: Request, res: Response) => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  // Exports and pickers ask for everything at once, so the cap is set well above the data size
  const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit as string) || 20));
  const search = (req.query.search as string) || '';
  const sortDir = (req.query.sort_dir as string) === 'asc' ? 'ASC' : 'DESC';
  const sortByMap: Record<string, string> = {
    order_date:         'COALESCE(op.operation_date, o.order_date, op.created_at)',
    created_at:         'op.created_at',
    operation_number:   'op.operation_number',
    status:            'op.status',
    name:               'COALESCE(c.name, s.name)',
    invoice_date:       'inv_dates.latest_invoice_date',
    wire_transfer_date: 'wt_dates.latest_wt_date',
  };
  const sortBy = (Object.hasOwn(sortByMap, req.query.sort_by as string) && sortByMap[req.query.sort_by as string]) || sortByMap.order_date;
  const offset = (page - 1) * limit;

  const tab = (req.query.tab as string) || 'active';

  // Filters
  const filterCustomer = (req.query.customer as string) || '';
  const filterStatus   = (req.query.status as string) || '';
  const filterYear     = (req.query.year as string) || '';
  const dateField      = (req.query.date_field as string) || '';
  const dateFrom       = (req.query.date_from as string) || '';
  const dateTo         = (req.query.date_to as string) || '';
  const filterEntity   = String(req.query.entity || '').toUpperCase();

  const conditions: string[] = [];
  const params: any[] = [];
  if (tab === 'completed') {
    conditions.push("op.status = 'completed'");
    // Year sub-tabs: an order starts the operation, so bucket completed ops by the
    // order date (falling back to the op's created_at when no order date exists).
    if (filterYear) {
      conditions.push("strftime('%Y', COALESCE(op.operation_date, o.order_date, date(op.created_at))) = ?");
      params.push(filterYear);
    }
  } else {
    conditions.push("op.status != 'completed'");
  }
  if (search) {
    conditions.push('(op.operation_number LIKE ? OR c.name LIKE ? OR s.name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`, `%${search}%`);
  }
  if (filterCustomer) {
    conditions.push('(c.name LIKE ? OR s.name LIKE ?)');
    params.push(`%${filterCustomer}%`, `%${filterCustomer}%`);
  }
  if (filterStatus) {
    conditions.push('op.status = ?');
    params.push(filterStatus);
  }
  if (filterEntity && isEntityCode(filterEntity)) {
    // The entity is read off the operation number exactly as documents read it,
    // so the list and the invoices it produces always agree
    const ids = (db.prepare('SELECT id, operation_number FROM operations').all() as any[])
      .filter(r => entityFromOperationNumber(r.operation_number) === filterEntity)
      .map(r => Number(r.id));
    conditions.push(ids.length ? `op.id IN (${ids.join(',')})` : '0');
  }
  if (dateFrom || dateTo) {
    const dateExprMap: Record<string, string> = {
      order_date:         'COALESCE(op.operation_date, o.order_date, date(op.created_at))',
      invoice_date:       'inv_dates.latest_invoice_date',
      wire_transfer_date: 'wt_dates.latest_wt_date',
    };
    const dateExpr = dateExprMap[dateField] || dateExprMap.order_date;
    if (dateFrom) { conditions.push(`${dateExpr} >= ?`); params.push(dateFrom); }
    if (dateTo)   { conditions.push(`${dateExpr} <= ?`); params.push(dateTo); }
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

  const total = (db.prepare(`
    SELECT COUNT(*) as count FROM operations op
    LEFT JOIN customers c ON op.customer_id = c.id
    LEFT JOIN suppliers s ON op.supplier_id = s.id
    LEFT JOIN orders o ON op.order_id = o.id
    LEFT JOIN (SELECT i.operation_id, MAX(i.invoice_date) as latest_invoice_date FROM invoices i GROUP BY i.operation_id) inv_dates ON inv_dates.operation_id = op.id
    LEFT JOIN (SELECT i.operation_id, MAX(wt.transfer_date) as latest_wt_date FROM wire_transfers wt JOIN invoices i ON wt.invoice_id = i.id WHERE i.operation_id IS NOT NULL GROUP BY i.operation_id) wt_dates ON wt_dates.operation_id = op.id
    ${where}
  `).get(...params) as any).count;

  const operations = db.prepare(`
    SELECT op.*,
      -- order_id from the join, not op.*: a pointer at a deleted order reads NULL
      o.id as order_id,
      c.name as customer_name,
      s.name as supplier_name,
      o.order_number,
      o.order_date,
      o.type as order_type,
      o.total_amount as order_total,
      o.destination as order_destination,
      o.payment_terms as order_payment_terms,
      o.file_path as order_file_path,
      o.file_name as order_file_name,
      -- The generated documents' filed PDFs, for the list's Preview column (drafts have none;
      -- a packing list shows its final PDF, else its watermarked draft)
      (SELECT oc.file_path FROM order_confirmations oc WHERE oc.order_id = op.order_id AND oc.file_path IS NOT NULL ORDER BY oc.id DESC LIMIT 1) as oc_file_path,
      (SELECT oc.file_name FROM order_confirmations oc WHERE oc.order_id = op.order_id AND oc.file_path IS NOT NULL ORDER BY oc.id DESC LIMIT 1) as oc_file_name,
      (SELECT po.file_path FROM purchase_orders po WHERE po.order_id = op.order_id AND po.file_path IS NOT NULL ORDER BY po.id DESC LIMIT 1) as po_file_path,
      (SELECT po.file_name FROM purchase_orders po WHERE po.order_id = op.order_id AND po.file_path IS NOT NULL ORDER BY po.id DESC LIMIT 1) as po_file_name,
      (SELECT COALESCE(pl.final_file_path, pl.file_path) FROM packing_lists pl WHERE pl.order_id = op.order_id AND COALESCE(pl.final_file_path, pl.file_path) IS NOT NULL ORDER BY pl.id DESC LIMIT 1) as pl_file_path,
      (SELECT COALESCE(pl.final_file_name, pl.file_name) FROM packing_lists pl WHERE pl.order_id = op.order_id AND COALESCE(pl.final_file_path, pl.file_path) IS NOT NULL ORDER BY pl.id DESC LIMIT 1) as pl_file_name,
      (SELECT COUNT(*) FROM operation_documents od WHERE od.operation_id = op.id) as doc_count,
      (SELECT COUNT(*) FROM invoices i WHERE i.operation_id = op.id) as invoice_count,
      COALESCE(wt_agg.wire_transfer_count, 0) as wire_transfer_count,
      (SELECT COALESCE(SUM(CASE WHEN i.eur_amount IS NOT NULL THEN i.eur_amount WHEN UPPER(COALESCE(i.currency,'USD'))='EUR' THEN i.amount ELSE 0 END), 0) FROM invoices i WHERE i.operation_id = op.id) as invoice_eur_base,
      (SELECT COALESCE(SUM(CASE WHEN i.eur_amount IS NULL AND UPPER(COALESCE(i.currency,'USD'))!='EUR' THEN i.amount ELSE 0 END), 0) FROM invoices i WHERE i.operation_id = op.id) as invoice_fx_amount,
      (SELECT i.currency FROM invoices i WHERE i.eur_amount IS NULL AND UPPER(COALESCE(i.currency,'USD'))!='EUR' AND i.operation_id = op.id ORDER BY i.id LIMIT 1) as invoice_fx_currency,
      -- The order's lines, else (no order / no weights on it) the tonnage of its customer invoices
      COALESCE(NULLIF((SELECT COALESCE(SUM(
        CASE
          WHEN LOWER(oi.unit) IN ('mt', 'metric ton', 'metric tons', 'tonne', 'tonnes', 'tons', 'ton', 't') THEN oi.quantity
          WHEN LOWER(oi.unit) IN ('kg', 'kgs', 'kilogram', 'kilograms') THEN oi.quantity / 1000.0
          WHEN LOWER(oi.unit) IN ('lbs', 'lb', 'pound', 'pounds') THEN oi.quantity / 2204.6226218
          ELSE NULL
        END
      ), 0) FROM order_items oi WHERE oi.order_id = op.order_id), 0), (SELECT SUM(i.quantity_mt) FROM invoices i WHERE i.operation_id = op.id AND i.type = 'customer' AND i.status NOT IN ('cancelled', 'draft') AND i.quantity_mt > 0), 0) as quantity_mt,
      CASE WHEN COALESCE((SELECT COALESCE(SUM(
        CASE
          WHEN LOWER(oi.unit) IN ('mt', 'metric ton', 'metric tons', 'tonne', 'tonnes', 'tons', 'ton', 't') THEN oi.quantity
          WHEN LOWER(oi.unit) IN ('kg', 'kgs', 'kilogram', 'kilograms') THEN oi.quantity / 1000.0
          WHEN LOWER(oi.unit) IN ('lbs', 'lb', 'pound', 'pounds') THEN oi.quantity / 2204.6226218
          ELSE NULL
        END
      ), 0) FROM order_items oi WHERE oi.order_id = op.order_id), 0) = 0 AND (SELECT SUM(i.quantity_mt) FROM invoices i WHERE i.operation_id = op.id AND i.type = 'customer' AND i.status NOT IN ('cancelled', 'draft') AND i.quantity_mt > 0) IS NOT NULL THEN 1 ELSE 0 END as quantity_from_invoices,
      (SELECT COALESCE(SUM(oi.quantity), 0) FROM order_items oi WHERE oi.order_id = op.order_id) as quantity_raw,
      (SELECT oi.unit FROM order_items oi WHERE oi.order_id = op.order_id ORDER BY oi.id LIMIT 1) as quantity_unit,
      (SELECT COALESCE(SUM(i.amount), 0) FROM invoices i WHERE i.operation_id = op.id) as invoice_amount_raw,
      (SELECT i.currency FROM invoices i WHERE i.operation_id = op.id ORDER BY i.id LIMIT 1) as invoice_currency,
      (SELECT UPPER(COALESCE(oi.currency, 'USD')) FROM order_items oi WHERE oi.order_id = op.order_id ORDER BY oi.id LIMIT 1) as order_currency,
      inv_dates.latest_invoice_date as invoice_date,
      wt_dates.latest_wt_date as wire_transfer_date
    FROM operations op
    LEFT JOIN customers c ON op.customer_id = c.id
    LEFT JOIN suppliers s ON op.supplier_id = s.id
    LEFT JOIN orders o ON op.order_id = o.id
    LEFT JOIN (
      SELECT i.operation_id, COUNT(wt.id) as wire_transfer_count
      FROM wire_transfers wt
      JOIN invoices i ON wt.invoice_id = i.id
      WHERE i.operation_id IS NOT NULL
      GROUP BY i.operation_id
    ) wt_agg ON wt_agg.operation_id = op.id
    LEFT JOIN (SELECT i.operation_id, MAX(i.invoice_date) as latest_invoice_date FROM invoices i GROUP BY i.operation_id) inv_dates ON inv_dates.operation_id = op.id
    LEFT JOIN (SELECT i.operation_id, MAX(wt.transfer_date) as latest_wt_date FROM wire_transfers wt JOIN invoices i ON wt.invoice_id = i.id WHERE i.operation_id IS NOT NULL GROUP BY i.operation_id) wt_dates ON wt_dates.operation_id = op.id
    ${where} ORDER BY ${sortBy} ${sortDir} LIMIT ? OFFSET ?
  `).all(...params, limit, offset);

  // Totals across ALL matching operations (not just current page)
  const allForTotals = db.prepare(`
    SELECT op.id as op_id,
      COALESCE(NULLIF((SELECT COALESCE(SUM(
        CASE
          WHEN LOWER(oi.unit) IN ('mt','metric ton','metric tons','tonne','tonnes','tons','ton','t') THEN oi.quantity
          WHEN LOWER(oi.unit) IN ('kg','kgs','kilogram','kilograms') THEN oi.quantity/1000.0
          WHEN LOWER(oi.unit) IN ('lbs','lb','pound','pounds') THEN oi.quantity/2204.6226218
          ELSE NULL END
      ), 0) FROM order_items oi WHERE oi.order_id = op.order_id), 0), (SELECT SUM(i.quantity_mt) FROM invoices i WHERE i.operation_id = op.id AND i.type = 'customer' AND i.status NOT IN ('cancelled', 'draft') AND i.quantity_mt > 0), 0) as quantity_mt,
      COALESCE((SELECT COALESCE(SUM(CASE WHEN i.eur_amount IS NOT NULL THEN i.eur_amount WHEN UPPER(COALESCE(i.currency,'USD'))='EUR' THEN i.amount ELSE 0 END), 0) FROM invoices i WHERE i.operation_id = op.id), 0) as invoice_eur_base,
      COALESCE((SELECT COALESCE(SUM(CASE WHEN i.eur_amount IS NULL AND UPPER(COALESCE(i.currency,'USD'))!='EUR' THEN i.amount ELSE 0 END), 0) FROM invoices i WHERE i.operation_id = op.id), 0) as invoice_fx_amount,
      (SELECT i.currency FROM invoices i WHERE i.eur_amount IS NULL AND UPPER(COALESCE(i.currency,'USD'))!='EUR' AND i.operation_id = op.id ORDER BY i.id LIMIT 1) as invoice_fx_currency,
      (SELECT COUNT(*) FROM invoices i WHERE i.operation_id = op.id) as invoice_count,
      o.total_amount as order_total,
      (SELECT UPPER(COALESCE(oi.currency, 'USD')) FROM order_items oi WHERE oi.order_id = op.order_id ORDER BY oi.id LIMIT 1) as order_currency
    FROM operations op
    LEFT JOIN customers c ON op.customer_id = c.id
    LEFT JOIN suppliers s ON op.supplier_id = s.id
    LEFT JOIN orders o ON op.order_id = o.id
    LEFT JOIN (SELECT i.operation_id, MAX(i.invoice_date) as latest_invoice_date FROM invoices i GROUP BY i.operation_id) inv_dates ON inv_dates.operation_id = op.id
    LEFT JOIN (SELECT i.operation_id, MAX(wt.transfer_date) as latest_wt_date FROM wire_transfers wt JOIN invoices i ON wt.invoice_id = i.id WHERE i.operation_id IS NOT NULL GROUP BY i.operation_id) wt_dates ON wt_dates.operation_id = op.id
    ${where}
  `).all(...params) as any[];

  // Collect all FX currencies from both paginated rows and full totals
  const fxCurrencies = new Set<string>([
    ...(operations as any[]).filter((op: any) => op.invoice_fx_amount > 0 && op.invoice_fx_currency).map((op: any) => (op.invoice_fx_currency as string).toUpperCase()),
    ...(operations as any[]).filter((op: any) => op.order_currency && op.order_currency !== 'EUR').map((op: any) => (op.order_currency as string).toUpperCase()),
    ...allForTotals.filter(r => r.invoice_fx_amount > 0 && r.invoice_fx_currency).map(r => (r.invoice_fx_currency as string).toUpperCase()),
    ...allForTotals.filter(r => r.order_currency && r.order_currency !== 'EUR').map(r => (r.order_currency as string).toUpperCase()),
  ]);
  const rates: Record<string, number> = {};
  await Promise.all([...fxCurrencies].map(async (c) => {
    rates[c] = await getEurRate(c, 'latest');
  }));

  const data = (operations as any[]).map((op: any) => {
    const fxRate = op.invoice_fx_currency ? (rates[(op.invoice_fx_currency as string).toUpperCase()] ?? 1) : 1;
    const invoiceTotal = (op.invoice_eur_base || 0) + (op.invoice_fx_amount || 0) * fxRate;
    // Order-based EUR amount: convert order_total to EUR using live rates
    const orderCur = (op.order_currency || 'USD').toUpperCase();
    const orderEur = orderCur === 'EUR' ? (op.order_total || 0) : (op.order_total || 0) * (rates[orderCur] ?? 1);
    // Country suggestion: resolve the order's freeform destination into a country
    // (handles port names like "Puerto Quetzal" → Guatemala). User can still
    // override via the inline editor; that override lives on op.country.
    const country_suggested = resolveCountry(op.order_destination);
    return {
      ...op,
      invoice_total: invoiceTotal,
      order_total_eur: orderEur,
      country_suggested,
    };
  });

  const totals = allForTotals.reduce((acc, r) => {
    const fxRate = r.invoice_fx_currency ? (rates[(r.invoice_fx_currency as string).toUpperCase()] ?? 1) : 1;
    const invoiceEur = (r.invoice_eur_base || 0) + (r.invoice_fx_amount || 0) * fxRate;
    const orderCur = (r.order_currency || 'USD').toUpperCase();
    const orderEur = orderCur === 'EUR' ? (r.order_total || 0) : (r.order_total || 0) * (rates[orderCur] ?? 1);
    acc.quantity_mt += r.quantity_mt || 0;
    // Use invoice amount when available, otherwise fall back to order amount
    acc.invoice_eur += invoiceEur > 0 ? invoiceEur : 0;
    acc.order_eur += (r.invoice_count || 0) === 0 && orderEur > 0 ? orderEur : 0;
    return acc;
  }, { quantity_mt: 0, invoice_eur: 0, order_eur: 0 });

  // What customers still owe after their wire transfers (an invoice paid short)
  const owed = outstandingByOperation(allForTotals.map(r => Number(r.op_id)));
  const dataWithOwed = data.map((op: any) => {
    const o = owed.get(Number(op.id));
    return { ...op, outstanding_eur: o?.eur ?? 0, outstanding_items: o?.items ?? [] };
  });
  const outstandingEur = Math.round([...owed.values()].reduce((sum, o) => sum + o.eur, 0) * 100) / 100;
  res.json({ data: dataWithOwed, total, page, limit, totalPages: Math.ceil(total / limit),
    totals: { ...totals, outstanding_eur: outstandingEur, outstanding_count: owed.size } });
});

// ── Distinct completion years (for the Completed tab's year sub-tabs) ──────────
// Registered before '/:id' so the literal path isn't captured as an id.
router.get('/completed-years', (_req: Request, res: Response) => {
  const rows = db.prepare(`
    SELECT DISTINCT strftime('%Y', COALESCE(op.operation_date, o.order_date, date(op.created_at))) as year
    FROM operations op
    LEFT JOIN orders o ON op.order_id = o.id
    WHERE op.status = 'completed'
    ORDER BY year DESC
  `).all() as any[];
  res.json(rows.map(r => r.year).filter(Boolean));
});

// ── Wire-transfer auto-match ──────────────────────────────────────────────────
// Rank the operations a scanned wire transfer could belong to, combining payer
// name, references (invoice / order / operation / PO numbers) and amount.
// Used by the Operations page drag/drop wire upload → "approve association" popup.
// Registered before '/:id' so the literal path isn't captured as an id.

const WIRE_CANDIDATE_SQL = `
  SELECT i.id as invoice_id, i.invoice_number, i.amount, i.status as invoice_status,
    UPPER(COALESCE(i.currency, 'USD')) as currency, i.eur_amount, i.our_ref, i.po_number,
    i.due_date, i.invoice_date,
    op.id as operation_id, op.operation_number, op.status as operation_status,
    o.order_number,
    COALESCE(c.name, oc.name) as customer_name, COALESCE(i.customer_id, op.customer_id) as customer_id
  FROM invoices i
  -- Its operation, else the one its "Our ref" names; invoices on no operation are candidates too
  LEFT JOIN operations op ON op.id = COALESCE(i.operation_id, (SELECT id FROM operations WHERE operation_number = i.our_ref LIMIT 1))
  LEFT JOIN customers c ON i.customer_id = c.id
  LEFT JOIN customers oc ON op.customer_id = oc.id
  LEFT JOIN orders o ON op.order_id = o.id
  WHERE i.type = 'customer' AND i.status != 'cancelled'
`;

/** Every customer's other names — its company and the legal names on its document profiles — for matching a payer. */
function customerAliases(): Map<number, string[]> {
  const out = new Map<number, string[]>();
  const add = (id: number, name: unknown) => {
    const n = String(name || '').trim();
    if (!id || !n) return;
    const list = out.get(id) || [];
    if (!list.includes(n)) list.push(n);
    out.set(id, list);
  };
  for (const c of db.prepare('SELECT id, company FROM customers').all() as any[]) add(c.id, c.company);
  try {
    for (const p of db.prepare('SELECT customer_id, name, data FROM customer_document_profiles').all() as any[]) {
      let d: any = {};
      try { d = JSON.parse(p.data || '{}'); } catch { /* skip */ }
      add(p.customer_id, d?.shared?.legal_name);
      if (!/^(default|main|profile|standard)\b/i.test(String(p.name || ''))) add(p.customer_id, p.name);
    }
  } catch { /* no profiles table */ }
  return out;
}

/** Attach an EUR value to each candidate row (stored eur_amount, else live FX). */
async function withEurAmounts(rows: any[]): Promise<any[]> {
  const currencies = [...new Set(rows.map(r => r.currency).filter((c: string) => c && c !== 'EUR'))];
  const rates: Record<string, number> = {};
  await Promise.all(currencies.map(async (c: string) => {
    try { rates[c] = await getEurRate(c, 'latest'); } catch { rates[c] = 1; }
  }));
  const balances = balancesFor(rows.map(r => ({ id: r.invoice_id, amount: r.amount, currency: r.currency, fx_rate: null, eur_amount: r.eur_amount, status: r.invoice_status })));
  return rows.map(r => ({
    ...r,
    outstanding: balances.get(Number(r.invoice_id))?.outstanding ?? null,
    invoice_eur: r.eur_amount != null
      ? r.eur_amount
      : (r.currency === 'EUR' ? r.amount : r.amount * (rates[r.currency] ?? 1)),
  }));
}

function toCandidate(r: any, extra: Record<string, any> = {}): Record<string, any> {
  return {
    operation_id: r.operation_id,
    operation_number: r.operation_number,
    operation_status: r.operation_status,
    invoice_id: r.invoice_id,
    invoice_number: r.invoice_number,
    invoice_status: r.invoice_status,
    order_number: r.order_number,
    customer_name: r.customer_name,
    currency: r.currency,
    invoice_amount: r.amount,
    invoice_eur: r.invoice_eur,
    outstanding: r.outstanding ?? null,
    ...extra,
  };
}

router.post('/wire-match', async (req: Request, res: Response) => {
  const body = req.body || {};
  const amount = body.amount != null && !Number.isNaN(Number(body.amount)) ? Number(body.amount) : null;
  const currency = body.currency ? String(body.currency).toUpperCase() : null;

  // The wire may be in a different currency than the invoice — convert it once so
  // amounts can be compared on an EUR basis too.
  let amountEur: number | null = amount;
  if (amount != null && currency && currency !== 'EUR') {
    const rate = await getEurRateOrNull(currency, body.transfer_date || 'latest');
    amountEur = rate != null ? amount * rate : null;
  }

  const references: string[] = [
    body.bank_reference, body.payment_reference, body.reference,
    ...(Array.isArray(body.references) ? body.references : []),
  ].filter(Boolean).map((s: any) => String(s));

  const wire = {
    amount,
    amountEur,
    payerName: body.payer_name ? String(body.payer_name) : null,
    currency,
    date: typeof body.transfer_date === 'string' ? body.transfer_date : null,
    references,
    text: [body.raw_text, body.notes, body.payment_reference, body.payer_name, ...references]
      .filter(Boolean).join(' \n '),
  };

  const rows = await withEurAmounts(db.prepare(WIRE_CANDIDATE_SQL + ' ORDER BY i.id DESC').all() as any[]);
  const aliases = customerAliases();

  const scored = rows.map(r => {
    const m = scoreCandidate(wire, {
      customerAliases: aliases.get(Number(r.customer_id)) || [],
      invoiceCurrency: r.currency,
      outstanding: r.outstanding,
      invoiceDate: r.invoice_date,
      customerName: r.customer_name,
      invoiceNumber: r.invoice_number,
      orderNumber: r.order_number,
      operationNumber: r.operation_number,
      ourRef: r.our_ref,
      poNumber: r.po_number,
      invoiceAmount: r.amount,
      invoiceEur: r.invoice_eur,
      invoiceStatus: r.invoice_status,
    });
    return toCandidate(r, {
      score: m.score,
      reasons: m.reasons,
      ref_match: m.refMatch,
      name_match: m.nameMatch,
      amount_match: m.amountMatch,
    });
  });

  scored.sort((a, b) => b.score - a.score);

  // Anything scoring at or below the status bonus alone carries no real signal.
  const meaningful = scored.filter(c => c.score > 8);
  const candidates = (meaningful.length ? meaningful : scored).slice(0, 10);
  const best = candidates[0];
  // Auto-select only when the top candidate is both strong and clearly ahead.
  const confident = !!best && best.score >= 60 && (candidates[1] ? best.score - candidates[1].score >= 15 : true);

  // One payment for several invoices of one customer? (named on the proof, or their balances add up to it)
  let split = null;
  if (amount != null && currency) {
    try {
      const eurUnit = currency === 'EUR' ? 1 : (amountEur != null && amount ? amountEur / amount : null);
      const named = new Set(scored.filter(c => c.ref_match).map(c => Number(c.invoice_id)));
      const strongCustomers = [...new Set(scored.filter(c => c.score >= 30 && (c.name_match || c.ref_match)).map(c => rows.find(r => r.invoice_id === c.invoice_id)?.customer_id).filter((x: any) => x != null))].slice(0, 3);
      const items = strongCustomers.flatMap((cid: any) => openItemsForCustomer(Number(cid), currency, eurUnit))
        .map(i => ({ ...i, ref_match: named.has(i.invoice_id) }));
      split = suggestSplit(items, amount, currency);
      // One invoice that fits the payment on its own beats a split guessed from amounts alone
      if (split && confident && !split.invoices.some(i => i.ref_match) && best?.amount_match) split = null;
    } catch (err) { console.warn('[wire-match] split suggestion failed:', (err as any)?.message || err); }
  }

  res.json({ candidates, confident, split });
});

// Manual fallback: free-text search over every operation invoice, so a wire can
// always be filed by hand when the automatic ranking misses.
router.get('/wire-match/search', async (req: Request, res: Response) => {
  const q = ((req.query.q as string) || '').trim();
  const like = `%${q}%`;
  const rows = db.prepare(
    WIRE_CANDIDATE_SQL +
    (q
      ? ` AND (op.operation_number LIKE ? OR i.invoice_number LIKE ? OR COALESCE(c.name, oc.name) LIKE ?
             OR o.order_number LIKE ? OR COALESCE(i.our_ref,'') LIKE ? OR COALESCE(i.po_number,'') LIKE ?)`
      : '') +
    ' ORDER BY op.id DESC LIMIT 30'
  ).all(...(q ? [like, like, like, like, like, like] : [])) as any[];

  const candidates = (await withEurAmounts(rows)).map(r => toCandidate(r));
  res.json({ candidates });
});

// Legacy GET kept for older clients: amount + reference only.
router.get('/wire-match', async (req: Request, res: Response) => {
  const rows = await withEurAmounts(db.prepare(WIRE_CANDIDATE_SQL + ` AND i.status IN ('sent','overdue') ORDER BY op.id DESC`).all() as any[]);
  const amount = parseFloat(req.query.amount as string);
  const reference = ((req.query.reference as string) || '').trim();
  const wire = {
    amount: Number.isNaN(amount) ? null : amount,
    amountEur: Number.isNaN(amount) ? null : amount,
    payerName: null,
    references: reference ? [reference] : [],
    text: reference,
  };
  const candidates = rows.map(r => {
    const m = scoreCandidate(wire, {
      customerName: r.customer_name, invoiceNumber: r.invoice_number, orderNumber: r.order_number,
      operationNumber: r.operation_number, ourRef: r.our_ref, poNumber: r.po_number,
      invoiceAmount: r.amount, invoiceEur: r.invoice_eur, invoiceStatus: r.invoice_status,
    });
    return toCandidate(r, { score: m.score, reasons: m.reasons, ref_match: m.refMatch });
  }).sort((a, b) => b.score - a.score).slice(0, 10);
  res.json({ candidates });
});

// ── Single operation ──────────────────────────────────────────────────────────

/**
 * The next operation number of an entity and year: SO + entity + year +
 * running number, one after the highest already used (on operations, or
 * written on an order), keeping its zero padding — SOBE20260124 → SOBE20260125;
 * the first of a year is SO<entity><year>0001.
 */
export function nextOperationNumber(entity: string, year: number = new Date().getFullYear()): string {
  const prefix = `SO${entity.toUpperCase()}${year}`;
  const pattern = new RegExp(`^${prefix}(\\d+)$`, 'i');
  const used = [
    ...(db.prepare('SELECT operation_number AS n FROM operations WHERE UPPER(operation_number) LIKE ?').all(`${prefix}%`) as any[]),
    ...(db.prepare('SELECT operation_number AS n FROM orders WHERE operation_number IS NOT NULL AND UPPER(operation_number) LIKE ?').all(`${prefix}%`) as any[]),
  ];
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

// GET /api/operations/next-number?entity=BE — preview of the automatic number
// GET /duplicate-sources — every operation with an order, newest first, for
// New Operation → "Start from a previous operation" (client, order, products)
router.get('/duplicate-sources', (_req: Request, res: Response) => {
  const rows = db.prepare(`
    SELECT op.id, op.operation_number, op.category, op.status, op.created_at,
      COALESCE(c.name, s.name) AS party, o.order_number, o.order_date,
      (SELECT GROUP_CONCAT(oi.description, ' · ') FROM order_items oi WHERE oi.order_id = op.order_id) AS products,
      (SELECT COALESCE(SUM(oi.quantity * oi.unit_price), 0) FROM order_items oi WHERE oi.order_id = op.order_id) AS order_total,
      (SELECT UPPER(COALESCE(oi.currency, 'USD')) FROM order_items oi WHERE oi.order_id = op.order_id ORDER BY oi.id LIMIT 1) AS currency
    FROM operations op
    LEFT JOIN customers c ON c.id = op.customer_id
    LEFT JOIN suppliers s ON s.id = op.supplier_id
    LEFT JOIN orders o ON o.id = op.order_id
    ORDER BY COALESCE(op.operation_date, o.order_date, op.created_at) DESC, op.id DESC
  `).all();
  res.json(rows);
});

router.get('/next-number', (req: Request, res: Response) => {
  const entity = String(req.query.entity || '').toUpperCase();
  if (!isEntityCode(entity)) { res.status(400).json({ error: 'Choose the entity (BE or NL)' }); return; }
  res.json({ operation_number: nextOperationNumber(entity) });
});

// ── Link existing invoices (older operations) ─────────────────────────────────
// An invoice recorded before it was tied to its operation: pick it here and it
// joins the operation — with its wire transfers, which hang off the invoice.

const digitsOf = (v: unknown) => String(v || '').replace(/\D/g, '');

// GET /:id/invoice-candidates?search= — customer invoices not on this operation, likely ones first
router.get('/:id/invoice-candidates', (req: Request, res: Response) => {
  const op = db.prepare(`SELECT op.id, op.operation_number, op.customer_id, o.order_number
    FROM operations op LEFT JOIN orders o ON o.id = op.order_id WHERE op.id = ?`).get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }
  const term = String(req.query.search || '').trim().toLowerCase();
  const rows = db.prepare(`
    SELECT i.id, i.invoice_number, i.amount, i.currency, i.status, i.invoice_date, i.our_ref, i.po_number, i.customer_id,
      c.name AS customer_name, lo.id AS linked_operation_id, lo.operation_number AS linked_operation_number,
      (SELECT COUNT(*) FROM wire_transfers w WHERE w.invoice_id = i.id) AS wire_count
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN operations lo ON lo.id = i.operation_id
    WHERE i.type = 'customer' AND (i.operation_id IS NULL OR i.operation_id != ?)
    ORDER BY COALESCE(i.invoice_date, i.created_at) DESC
  `).all(op.id) as any[];
  const opDigits = digitsOf(op.operation_number);
  const scored = rows.map(r => {
    const reasons: string[] = [];
    if (r.our_ref && String(r.our_ref).trim().toUpperCase() === String(op.operation_number).toUpperCase()) reasons.push('names this operation');
    if (opDigits.length >= 6 && digitsOf(r.invoice_number) === opDigits) reasons.push('same number as the operation');
    if (op.order_number && r.po_number && String(r.po_number).replace(/\s/g, '').toLowerCase() === String(op.order_number).replace(/\s/g, '').toLowerCase()) reasons.push('same order number');
    if (op.customer_id && r.customer_id === op.customer_id) reasons.push('same client');
    const score = (reasons.includes('names this operation') ? 8 : 0) + (reasons.includes('same number as the operation') ? 8 : 0)
      + (reasons.includes('same order number') ? 5 : 0) + (reasons.includes('same client') ? 2 : 0) + (r.linked_operation_id ? -3 : 0);
    return { ...r, reasons, suggested: score >= 5, score };
  });
  const filtered = term
    ? scored.filter(r => [r.invoice_number, r.customer_name, r.po_number, r.our_ref, r.linked_operation_number].some(v => String(v || '').toLowerCase().includes(term)))
    : scored.filter(r => r.score > 0 || !r.linked_operation_id);
  filtered.sort((a, b) => b.score - a.score);
  res.json({ invoices: filtered.slice(0, 150), total: filtered.length });
});

// ── Allocate existing records (order + invoices + their wire transfers) ───────
// For operations created after the fact: everything that already exists for
// it — its order, its invoices and, through them, their wire transfers — is
// suggested in one list and allocated in one go.

const compactNo = (v: unknown) => String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

// GET /:id/allocation-candidates?search=
router.get('/:id/allocation-candidates', (req: Request, res: Response) => {
  const op = db.prepare(`SELECT op.id, op.operation_number, op.customer_id, op.order_id, o.order_number
    FROM operations op LEFT JOIN orders o ON o.id = op.order_id WHERE op.id = ?`).get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }
  const term = String(req.query.search || '').trim().toLowerCase();
  const opNo = compactNo(op.operation_number);
  const opDigits = digitsOf(op.operation_number);

  // Invoices (customer) not on this operation, with their wire transfers
  const invRows = db.prepare(`
    SELECT i.id, i.invoice_number, i.amount, i.currency, i.status, i.invoice_date, i.our_ref, i.po_number, i.customer_id,
      c.name AS customer_name, lo.id AS linked_operation_id, lo.operation_number AS linked_operation_number
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN operations lo ON lo.id = i.operation_id
    WHERE i.type = 'customer' AND (i.operation_id IS NULL OR i.operation_id != ?)
    ORDER BY COALESCE(i.invoice_date, i.created_at) DESC
  `).all(op.id) as any[];
  const invoices = invRows.map(r => {
    const reasons: string[] = []; let score = 0;
    const no = compactNo(r.invoice_number);
    if (opNo.length >= 6 && no.includes(opNo)) { reasons.push('invoice number contains the operation number'); score += 12; }
    else if (opDigits.length >= 6 && digitsOf(r.invoice_number) === opDigits) { reasons.push('same number as the operation'); score += 8; }
    if (r.our_ref && compactNo(r.our_ref) === opNo) { reasons.push('names this operation'); score += 8; }
    if (op.order_number && r.po_number && compactNo(r.po_number) === compactNo(op.order_number)) { reasons.push('same order number'); score += 5; }
    if (op.customer_id && r.customer_id === op.customer_id) { reasons.push('same client'); score += 2; }
    if (r.linked_operation_id) score -= 3;
    return { ...r, reasons, score, suggested: score >= 5 };
  });

  // Orders not on this operation
  const ordRows = db.prepare(`
    SELECT o.id, o.order_number, o.order_date, o.status, o.total_amount, o.operation_number, o.customer_id, o.type,
      COALESCE(c.name, s.name) AS party,
      (SELECT op2.id FROM operations op2 WHERE op2.order_id = o.id LIMIT 1) AS linked_operation_id,
      (SELECT op2.operation_number FROM operations op2 WHERE op2.order_id = o.id LIMIT 1) AS linked_operation_number,
      (SELECT UPPER(COALESCE(oi.currency, 'USD')) FROM order_items oi WHERE oi.order_id = o.id ORDER BY oi.id LIMIT 1) AS currency
    FROM orders o
    LEFT JOIN customers c ON c.id = o.customer_id
    LEFT JOIN suppliers s ON s.id = o.supplier_id
    WHERE o.id != COALESCE(?, -1)
    ORDER BY COALESCE(o.order_date, o.created_at) DESC
  `).all(op.order_id ?? null) as any[];
  const invoicePos = new Set(invoices.filter(i => i.score >= 8).map(i => compactNo(i.po_number)).filter(Boolean));
  const orders = ordRows.map(r => {
    const reasons: string[] = []; let score = 0;
    if (r.operation_number && compactNo(r.operation_number) === opNo) { reasons.push('carries this operation number'); score += 10; }
    if (invoicePos.has(compactNo(r.order_number))) { reasons.push("is the PO on this operation's invoice"); score += 8; }
    if (op.customer_id && r.customer_id === op.customer_id) { reasons.push('same client'); score += 2; }
    if (r.linked_operation_id) score -= 3;
    return { ...r, reasons, score, suggested: score >= 8 };
  });

  const match = (vals: unknown[]) => !term || vals.some(v => String(v || '').toLowerCase().includes(term));
  const pickInv = invoices.filter(r => match([r.invoice_number, r.customer_name, r.po_number, r.our_ref, r.linked_operation_number]))
    .filter(r => term || r.score > 0 || !r.linked_operation_id).sort((a, b) => b.score - a.score).slice(0, 100);
  const pickOrd = orders.filter(r => match([r.order_number, r.party, r.operation_number, r.linked_operation_number]))
    .filter(r => term || r.score > 0 || !r.linked_operation_id).sort((a, b) => b.score - a.score).slice(0, 60);

  // The wire transfers each listed invoice brings along
  const wires = pickInv.length ? db.prepare(`SELECT id, invoice_id, amount, currency, transfer_date, bank_reference, file_name
    FROM wire_transfers WHERE invoice_id IN (${pickInv.map(() => '?').join(',')}) ORDER BY transfer_date`).all(...pickInv.map(i => i.id)) as any[] : [];
  res.json({
    operation: { id: op.id, operation_number: op.operation_number, has_order: !!op.order_id, order_number: op.order_number || null },
    orders: pickOrd,
    invoices: pickInv.map(i => ({ ...i, wire_transfers: wires.filter(w => w.invoice_id === i.id) })),
  });
});

// POST /:id/allocate {order_id?, invoice_ids?} — the order and invoices join this operation (wire transfers come with their invoice)
router.post('/:id/allocate', (req: Request, res: Response) => {
  const op = db.prepare('SELECT id, operation_number, customer_id, supplier_id, order_id FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }
  const orderId = Number(req.body?.order_id);
  const invoiceIds = (Array.isArray(req.body?.invoice_ids) ? req.body.invoice_ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
  const done: string[] = [];
  const touched = new Set<number>([op.id]);

  if (Number.isInteger(orderId) && orderId > 0 && orderId !== op.order_id) {
    const order = db.prepare('SELECT id, order_number, customer_id, supplier_id FROM orders WHERE id = ?').get(orderId) as any;
    if (!order) { res.status(404).json({ error: 'Order not found' }); return; }
    // An order belongs to one operation: it leaves the one it was on
    for (const other of db.prepare('SELECT id FROM operations WHERE order_id = ? AND id != ?').all(order.id, op.id) as any[]) {
      db.prepare(`UPDATE operations SET order_id = NULL, updated_at = datetime('now') WHERE id = ?`).run(other.id);
      touched.add(other.id);
    }
    db.prepare(`UPDATE operations SET order_id = ?, customer_id = COALESCE(customer_id, ?), supplier_id = COALESCE(supplier_id, ?), updated_at = datetime('now') WHERE id = ?`)
      .run(order.id, order.customer_id ?? null, order.supplier_id ?? null, op.id);
    db.prepare(`UPDATE orders SET operation_number = ? WHERE id = ?`).run(op.operation_number, order.id);
    done.push(`order ${order.order_number}`);
  }

  let wireCount = 0;
  for (const id of invoiceIds) {
    const inv = db.prepare(`SELECT id, invoice_number, operation_id FROM invoices WHERE id = ? AND type = 'customer'`).get(id) as any;
    if (!inv || inv.operation_id === op.id) continue;
    if (inv.operation_id) touched.add(inv.operation_id);
    const cust = db.prepare('SELECT customer_id FROM operations WHERE id = ?').get(op.id) as any;
    db.prepare(`UPDATE invoices SET operation_id = ?, customer_id = COALESCE(customer_id, ?), updated_at = datetime('now') WHERE id = ?`)
      .run(op.id, cust?.customer_id ?? null, inv.id);
    wireCount += (db.prepare('SELECT COUNT(*) AS n FROM wire_transfers WHERE invoice_id = ?').get(inv.id) as any).n;
    done.push(`invoice ${inv.invoice_number}`);
  }
  if (!done.length) { res.json({ allocated: [], wire_transfers: 0 }); return; }
  // The operation takes the client of what it now holds when it had none
  const opNow = db.prepare('SELECT customer_id FROM operations WHERE id = ?').get(op.id) as any;
  if (!opNow?.customer_id) {
    const c = db.prepare(`SELECT customer_id FROM invoices WHERE operation_id = ? AND customer_id IS NOT NULL LIMIT 1`).get(op.id) as any;
    if (c?.customer_id) db.prepare('UPDATE operations SET customer_id = ? WHERE id = ?').run(c.customer_id, op.id);
  }
  for (const t of touched) refreshEstimatedPaymentDate(db, t);
  // As on a wire upload: delivered + a wire transfer = completed
  let completed = false;
  const st = db.prepare('SELECT status FROM operations WHERE id = ?').get(op.id) as any;
  if (st?.status === 'delivered' && (db.prepare(`SELECT COUNT(*) AS n FROM wire_transfers w JOIN invoices i ON i.id = w.invoice_id WHERE i.operation_id = ?`).get(op.id) as any).n > 0) {
    db.prepare(`UPDATE operations SET status = 'completed', updated_at = datetime('now') WHERE id = ?`).run(op.id);
    completed = true;
  }
  notifyAdmin({ action: 'updated', entity: 'Operation', label: op.operation_number,
    detail: `Allocated: ${done.join(', ')}${wireCount ? ` (+ ${wireCount} wire transfer${wireCount === 1 ? '' : 's'})` : ''}`,
    performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  db.saveToDisk();
  res.json({ allocated: done, wire_transfers: wireCount, completed });
});

// POST /:id/invoices/link {invoice_ids} — these invoices (and their wire transfers) join this operation
router.post('/:id/invoices/link', (req: Request, res: Response) => {
  const op = db.prepare('SELECT id, operation_number, customer_id, status FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }
  const ids = (Array.isArray(req.body?.invoice_ids) ? req.body.invoice_ids : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0);
  if (!ids.length) { res.status(400).json({ error: 'Choose at least one invoice' }); return; }
  const moved: string[] = [];
  const formerOps = new Set<number>();
  for (const id of ids) {
    const inv = db.prepare(`SELECT id, invoice_number, operation_id, customer_id FROM invoices WHERE id = ? AND type = 'customer'`).get(id) as any;
    if (!inv || inv.operation_id === op.id) continue;
    if (inv.operation_id) formerOps.add(inv.operation_id);
    db.prepare(`UPDATE invoices SET operation_id = ?, customer_id = COALESCE(customer_id, ?), updated_at = datetime('now') WHERE id = ?`)
      .run(op.id, op.customer_id ?? null, inv.id);
    moved.push(inv.invoice_number);
  }
  if (!moved.length) { res.json({ linked: 0 }); return; }
  if (!op.customer_id) {
    const cust = db.prepare(`SELECT customer_id FROM invoices WHERE operation_id = ? AND customer_id IS NOT NULL LIMIT 1`).get(op.id) as any;
    if (cust?.customer_id) db.prepare(`UPDATE operations SET customer_id = ? WHERE id = ?`).run(cust.customer_id, op.id);
  }
  refreshEstimatedPaymentDate(db, op.id);
  for (const f of formerOps) refreshEstimatedPaymentDate(db, f);
  notifyAdmin({ action: 'updated', entity: 'Operation', label: op.operation_number,
    detail: `Invoice${moved.length === 1 ? '' : 's'} linked: ${moved.join(', ')}`,
    performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  db.saveToDisk();
  res.json({ linked: moved.length, invoices: moved });
});

// POST /:id/invoices/:invoiceId/unlink — the invoice stays, it just no longer belongs to this operation
router.post('/:id/invoices/:invoiceId/unlink', (req: Request, res: Response) => {
  const op = db.prepare('SELECT id, operation_number FROM operations WHERE id = ?').get(req.params.id) as any;
  const inv = db.prepare('SELECT id, invoice_number, operation_id, our_ref FROM invoices WHERE id = ?').get(req.params.invoiceId) as any;
  if (!op || !inv || inv.operation_id !== op.id) { res.status(404).json({ error: 'This invoice is not on this operation' }); return; }
  // "Our ref" naming the operation would tie it back on the invoice lists — clear it with the link
  const clearRef = inv.our_ref && String(inv.our_ref).trim().toUpperCase() === String(op.operation_number).toUpperCase();
  db.prepare(`UPDATE invoices SET operation_id = NULL${clearRef ? ', our_ref = NULL' : ''}, updated_at = datetime('now') WHERE id = ?`).run(inv.id);
  refreshEstimatedPaymentDate(db, op.id);
  notifyAdmin({ action: 'updated', entity: 'Operation', label: op.operation_number, detail: `Invoice unlinked: ${inv.invoice_number}`,
    performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  db.saveToDisk();
  res.json({ ok: true });
});

router.get('/:id', (req: Request, res: Response) => {
  // An OC / PO generated before the order had this operation is filed now
  try { if (fileGeneratedForOperation(Number(req.params.id))) db.saveToDisk(); } catch (err: any) { console.error('[operations] filing generated documents failed:', err?.message || err); }
  const operation = db.prepare(`
    SELECT op.*,
      -- order_id from the join, not op.*: a pointer at a deleted order reads NULL
      o.id as order_id,
      c.name as customer_name,
      s.name as supplier_name,
      o.order_number, o.type as order_type, o.total_amount as order_total,
      o.status as order_status, o.order_date, o.inco_terms, o.destination,
      o.transport, o.delivery_date, o.payment_terms, o.description as order_description,
      o.file_path as order_file_path, o.file_name as order_file_name,
      o.operation_number as order_operation_number
    FROM operations op
    LEFT JOIN customers c ON op.customer_id = c.id
    LEFT JOIN suppliers s ON op.supplier_id = s.id
    LEFT JOIN orders o ON op.order_id = o.id
    WHERE op.id = ?
  `).get(req.params.id) as any;

  if (!operation) { res.status(404).json({ error: 'Operation not found' }); return; }

  const documents = db.prepare(`
    SELECT od.*, dc.name as category_name
    FROM operation_documents od
    LEFT JOIN document_categories dc ON od.category_id = dc.id
    WHERE od.operation_id = ?
    ORDER BY od.created_at DESC
  `).all(operation.id);

  const invoices = db.prepare(`
    SELECT i.id, i.invoice_number, i.type, i.amount, i.currency, i.fx_rate, i.status, i.due_date, i.invoice_date,
      i.file_path, i.file_name,
      c.name as customer_name, s.name as supplier_name
    FROM invoices i
    LEFT JOIN customers c ON i.customer_id = c.id
    LEFT JOIN suppliers s ON i.supplier_id = s.id
    WHERE i.operation_id = ?
    ORDER BY i.created_at DESC
  `).all(operation.id);

  const orderItems = operation.order_id
    ? db.prepare('SELECT * FROM order_items WHERE order_id = ?').all(operation.order_id)
    : [];

  const wire_transfers = db.prepare(`
    SELECT wt.*, i.invoice_number
    FROM wire_transfers wt
    JOIN invoices i ON wt.invoice_id = i.id
    WHERE i.operation_id = ?
    ORDER BY wt.created_at DESC
  `).all(Number(req.params.id)) as any[];

  res.json({ ...operation, documents: withSizes(documents as any[]), invoices: withBalances(invoices as any[]), order_items: orderItems, wire_transfers: withSplitInfo(wire_transfers),
    generated_drafts: draftsForOperation(operation.id) });
});

// ── Create operation ──────────────────────────────────────────────────────────

const VALID_STATUSES = ['pre-ordered', 'ordered', 'in production', 'shipped', 'in clearance', 'delivered', 'completed'];
const VALID_CATEGORIES = ['blending', 'trading'];

router.post('/', (req: Request, res: Response) => {
  const { order_id, customer_id, supplier_id, notes, status, category } = req.body;
  // Blank number + entity → the next automatic number, allocated here so two people creating at once can't collide
  const entity = String(req.body?.entity || '').toUpperCase();
  const operation_number = String(req.body?.operation_number || '').trim()
    || (isEntityCode(entity) ? nextOperationNumber(entity) : '');
  if (!operation_number) {
    res.status(400).json({ error: 'Enter an operation number or choose the entity (BE / NL)' });
    return;
  }
  if (!VALID_CATEGORIES.includes(category)) {
    res.status(400).json({ error: 'Choose a category: blending or trading' });
    return;
  }
  if (status && !VALID_STATUSES.includes(status)) {
    res.status(400).json({ error: `Invalid status. Expected one of: ${VALID_STATUSES.join(', ')}` });
    return;
  }
  try {
    // A copy of an earlier operation remembers it (its documents fill the new drafts) and takes its country
    const dupId = Number(req.body?.duplicated_from);
    const source = Number.isInteger(dupId) && dupId > 0
      ? db.prepare('SELECT id, country FROM operations WHERE id = ?').get(dupId) as any : null;
    const result = db.prepare(`
      INSERT INTO operations (operation_number, order_id, customer_id, supplier_id, notes, status, category, duplicated_from, country)
      VALUES (?, ?, ?, ?, ?, COALESCE(?, 'ordered'), ?, ?, ?)
    `).run(operation_number, order_id || null, customer_id || null, supplier_id || null, notes || null, status || null, category,
      source?.id ?? null, source?.country ?? null);
    const op = db.prepare('SELECT * FROM operations WHERE id = ?').get(result.lastInsertRowid);
    notifyAdmin({ action: 'created', entity: 'Operation', label: operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
    res.status(201).json(op);
  } catch (err: any) {
    if (err.message?.includes('UNIQUE')) {
      const suggested = nextOperationNumber(entityFromOperationNumber(operation_number));
      res.status(409).json({ error: `Operation number ${operation_number} already exists — next free: ${suggested}`, suggested });
    } else {
      res.status(400).json({ error: err.message });
    }
  }
});

// ── Patch status ──────────────────────────────────────────────────────────────

router.patch('/:id/status', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }
  const { status } = req.body;
  if (!status) { res.status(400).json({ error: 'status is required' }); return; }
  if (!VALID_STATUSES.includes(status)) {
    res.status(400).json({ error: `Invalid status. Expected one of: ${VALID_STATUSES.join(', ')}` });
    return;
  }

  if (status === 'completed') {
    if (existing.status !== 'delivered') {
      res.status(400).json({ error: 'Operation must be in Delivered status before completing' });
      return;
    }
    const wtCount = (db.prepare(
      `SELECT COUNT(*) as count FROM wire_transfers wt JOIN invoices i ON wt.invoice_id = i.id WHERE i.operation_id = ?`
    ).get(req.params.id) as any).count;
    if (wtCount === 0) {
      res.status(400).json({ error: 'At least one wire transfer must be uploaded before the operation can be completed' });
      return;
    }
  }

  db.prepare(`UPDATE operations SET status=?, updated_at=datetime('now') WHERE id=?`).run(status, req.params.id);
  notifyAdmin({ action: 'status changed', entity: 'Operation', label: existing.operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId, detail: status });
  res.json({ id: existing.id, status });
});

// ── Ship operation ─────────────────────────────────────────────────────────────
// Sets status to 'shipped' AND updates all customer invoices: due date from
// each invoice's own payment terms (or as the user set it), draft→sent.
// No fixed number of days — an invoice whose terms can't be read keeps its due date.

const ISO = /^\d{4}-\d{2}-\d{2}$/;

/** Each customer invoice with its terms and the due date they give for this shipment date. */
function shipPreview(operationId: number, shipDate: string | null) {
  const op = db.prepare(`
    SELECT op.bl_date, o.payment_terms AS order_terms FROM operations op LEFT JOIN orders o ON o.id = op.order_id WHERE op.id = ?
  `).get(operationId) as any;
  const invoices = db.prepare(
    "SELECT id, invoice_number, status, invoice_date, due_date FROM invoices WHERE operation_id = ? AND type = 'customer' ORDER BY invoice_date, id"
  ).all(operationId) as any[];
  return invoices.map(inv => {
    const { terms, estimate } = dueDateForInvoice(db, inv, { bl_date: op?.bl_date, ship_date: shipDate, order_terms: op?.order_terms });
    return {
      id: inv.id, invoice_number: inv.invoice_number, status: inv.status, invoice_date: inv.invoice_date,
      current_due_date: inv.due_date, terms: terms?.terms ?? null, terms_source: terms?.source ?? null,
      due_date: estimate?.date ?? null, basis: estimate?.basis ?? null, days: estimate?.days ?? null, end_of_month: estimate?.endOfMonth ?? false,
    };
  });
}

// GET /api/operations/:id/ship-preview?ship_date=YYYY-MM-DD
router.get('/:id/ship-preview', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT id FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }
  const shipDate = ISO.test(String(req.query.ship_date || '')) ? String(req.query.ship_date) : null;
  res.json({ invoices: shipPreview(existing.id, shipDate) });
});

// POST /api/operations/:id/ship — { ship_date, due_dates?: { [invoiceId]: 'YYYY-MM-DD' | '' } }
// An invoice left out of due_dates gets the date its terms give; '' leaves its due date as it is.
router.post('/:id/ship', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }

  const { ship_date } = req.body;
  const chosen: Record<string, unknown> = req.body?.due_dates && typeof req.body.due_dates === 'object' ? req.body.due_dates : {};
  if (!ship_date || !ISO.test(ship_date)) { res.status(400).json({ error: 'A shipment date (YYYY-MM-DD) is required' }); return; }
  for (const v of Object.values(chosen)) {
    if (v && !ISO.test(String(v))) { res.status(400).json({ error: 'Dates must be YYYY-MM-DD' }); return; }
  }

  // Update operation: status + ship_date (invoice_date stays on the invoice itself)
  db.prepare(`UPDATE operations SET status = 'shipped', ship_date = ?, updated_at = datetime('now') WHERE id = ?`).run(ship_date, req.params.id);

  // Update customer invoices: due date from their terms — invoice_date is per the invoice
  const invoices = shipPreview(existing.id, ship_date);

  for (const inv of invoices) {
    const newStatus = inv.status === 'draft' ? 'sent' : inv.status;
    const picked = Object.prototype.hasOwnProperty.call(chosen, String(inv.id)) ? (String(chosen[String(inv.id)] || '') || null) : inv.due_date;
    db.prepare(`
      UPDATE invoices
      SET due_date = COALESCE(?, due_date), status = ?, updated_at = datetime('now')
      WHERE id = ?
    `).run(picked, newStatus, inv.id);

    if (inv.status === 'draft') {
      try {
        db.prepare(
          "INSERT INTO status_history (entity_type, entity_id, new_status, changed_by) VALUES ('invoice', ?, 'sent', ?)"
        ).run(inv.id, req.user!.userId);
      } catch { /* ignore */ }
    }
  }

  // BL-based terms count from the shipment date until a BL date is recorded
  refreshEstimatedPaymentDate(db, existing.id);
  notifyAdmin({ action: 'status changed', entity: 'Operation', label: existing.operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId, detail: 'shipped' });
  res.json({ ok: true, invoices_updated: invoices.length });
});

// ── Update ETD / ETA ─────────────────────────────────────────────────────────

router.patch('/:id/country', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }
  const { country } = req.body;
  const next = country === undefined ? existing.country : (country?.trim() || null);
  db.prepare(`UPDATE operations SET country=?, updated_at=datetime('now') WHERE id=?`).run(next, req.params.id);
  const detail = describeChanges(existing, { country: next }, { country: 'Country' });
  if (detail) notifyAdmin({ action: 'updated', entity: 'Operation', label: existing.operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId, detail });
  res.json({ id: existing.id, country: next });
});

/**
 * Operation dates. `estimated_payment_date` behaves differently from the others:
 *
 *   a date        → stored as a manual override; auto-refresh leaves it alone
 *   '' or null    → clears the override and falls back to the derived date
 *
 * so clearing the field is how the user says "go back to computing it for me"
 * rather than "leave this permanently blank".
 */
router.patch('/:id/dates', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }
  const { etd, eta, estimated_payment_date, bl_date } = req.body;
  const nextEtd = etd !== undefined ? (etd || null) : existing.etd;
  const nextEta = eta !== undefined ? (eta || null) : existing.eta;
  const nextBl = bl_date !== undefined ? (bl_date || null) : existing.bl_date;

  const epdTouched = estimated_payment_date !== undefined;
  const manualDate = epdTouched ? (estimated_payment_date || null) : null;
  const nextEpd = epdTouched ? manualDate : existing.estimated_payment_date;
  const nextSource = epdTouched
    ? (manualDate ? 'manual' : null)   // cleared → drop back to auto below
    : existing.estimated_payment_date_source;

  db.prepare(`
    UPDATE operations
    SET etd=?, eta=?, estimated_payment_date=?, estimated_payment_date_source=?, bl_date=?, updated_at=datetime('now')
    WHERE id=?
  `).run(nextEtd, nextEta, nextEpd, nextSource, nextBl, req.params.id);

  // Recompute when the override was cleared, or when a new BL date just made a
  // BL-based estimate resolvable. Skips itself if the date is still manual.
  if ((epdTouched && !manualDate) || (bl_date !== undefined && nextBl !== existing.bl_date)) {
    refreshEstimatedPaymentDate(db, existing.id);
  }
  db.saveToDisk();

  const updated = db.prepare(
    'SELECT etd, eta, estimated_payment_date, estimated_payment_date_source, bl_date FROM operations WHERE id = ?'
  ).get(req.params.id) as any;
  const detail = describeChanges(existing, updated, { etd: 'ETD', eta: 'ETA', bl_date: 'BL date', estimated_payment_date: 'Est. payment date' });
  if (detail) notifyAdmin({ action: 'updated', entity: 'Operation', label: existing.operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId, detail });
  res.json({ id: existing.id, ...updated });
});

// ── Update operation ──────────────────────────────────────────────────────────

router.put('/:id', (req: Request, res: Response) => {
  const existing = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'Operation not found' }); return; }

  const { operation_number, status, notes, order_id, customer_id, supplier_id, category } = req.body;
  const operationDate = req.body.operation_date;
  if (operationDate !== undefined && operationDate !== null && operationDate !== '' &&
      (typeof operationDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(operationDate) || isNaN(Date.parse(operationDate)))) {
    res.status(400).json({ error: 'Operation date must be a date (YYYY-MM-DD)' });
    return;
  }
  if (category !== undefined && category !== null && !VALID_CATEGORIES.includes(category)) {
    res.status(400).json({ error: 'Category must be blending or trading' });
    return;
  }
  if (status && !VALID_STATUSES.includes(status)) {
    res.status(400).json({ error: `Invalid status. Expected one of: ${VALID_STATUSES.join(', ')}` });
    return;
  }
  try {
    db.prepare(`
      UPDATE operations SET operation_number=?, status=?, notes=?, order_id=?, customer_id=?, supplier_id=?, category=?, operation_date=?, updated_at=datetime('now') WHERE id=?
    `).run(
      operation_number || existing.operation_number,
      status || existing.status,
      notes ?? existing.notes,
      order_id !== undefined ? (order_id || null) : existing.order_id,
      customer_id !== undefined ? (customer_id || null) : existing.customer_id,
      supplier_id !== undefined ? (supplier_id || null) : existing.supplier_id,
      category !== undefined ? (category || null) : existing.category,
      operationDate !== undefined ? (operationDate || null) : existing.operation_date,
      req.params.id
    );
    const op = db.prepare('SELECT * FROM operations WHERE id = ?').get(req.params.id) as any;
    const detail = describeChanges(existing, op, {
      operation_date: 'Operation date', operation_number: 'Number', status: 'Status', category: 'Category', notes: 'Notes',
      order_id: 'Order', customer_id: 'Customer', supplier_id: 'Supplier',
    });
    notifyAdmin({ action: 'updated', entity: 'Operation', label: op.operation_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId, detail: detail || undefined });
    res.json(op);
  } catch (err: any) {
    res.status(400).json({ error: err.message });
  }
});

// ── Delete operation ──────────────────────────────────────────────────────────

router.delete('/:id', (req: Request, res: Response) => {
  const op = db.prepare('SELECT id, operation_number, order_id FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }

  // Files go to the Archive, labelled with the operation they belonged to
  const unlinkSafe = (folder: string, filePath: string | null | undefined, fileName?: string | null, what?: string | null) => {
    if (!filePath) return;
    archiveStored(folder, filePath, { section: 'Operations', context: contextOf(op.operation_number, what, '(operation deleted)'), fileName }, archivedBy(req));
  };

  // 1. Linked invoices → wire transfers + invoice files + rows
  const invoices = db.prepare('SELECT id, invoice_number, file_path, file_name FROM invoices WHERE operation_id = ?').all(op.id) as any[];
  for (const inv of invoices) {
    const transfers = db.prepare('SELECT id, file_path, file_name FROM wire_transfers WHERE invoice_id = ?').all(inv.id) as any[];
    db.prepare('DELETE FROM wire_transfers WHERE invoice_id = ?').run(inv.id);
    // (a payment split with an invoice of another operation keeps its proof there)
    for (const t of transfers) archiveWireFileIfUnused(t.file_path, { section: 'Operations', context: contextOf(op.operation_number, `Wire transfer for ${inv.invoice_number}`, '(operation deleted)'), fileName: t.file_name }, archivedBy(req));
    unlinkSafe('invoices', inv.file_path, inv.file_name, `Invoice ${inv.invoice_number}`);
    db.prepare('DELETE FROM invoices WHERE id = ?').run(inv.id);
  }

  // 2. Linked order → file + row
  if (op.order_id) {
    const order = db.prepare('SELECT order_number, file_path, file_name FROM orders WHERE id = ?').get(op.order_id) as any;
    if (order) {
      unlinkSafe('orders', order.file_path, order.file_name, `Order ${order.order_number}`);
      db.prepare('DELETE FROM orders WHERE id = ?').run(op.order_id);
    }
  }

  // 3. Operation documents (rows cascade via FK; remove files manually)
  const docs = db.prepare(`SELECT d.file_path, d.file_name, c.name AS category_name FROM operation_documents d
    LEFT JOIN document_categories c ON c.id = d.category_id WHERE d.operation_id = ?`).all(op.id) as any[];
  for (const doc of docs) unlinkSafe('operation-docs', doc.file_path, doc.file_name, doc.category_name);

  // Proformas (their PDFs were archived with the documents above)
  db.prepare('DELETE FROM proforma_invoices WHERE operation_id = ?').run(op.id);

  // 4. Operation row
  db.prepare('DELETE FROM operations WHERE id = ?').run(op.id);
  db.saveToDisk();

  notifyAdmin({ action: 'deleted', entity: 'Operation', label: `Operation ${op.operation_number}`, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  res.json({ message: 'Operation and all linked records deleted' });
});

// ── Upload document ───────────────────────────────────────────────────────────

router.post('/:id/documents', uploadOperationDoc.single('file'), (req: Request, res: Response) => {
  const operation = db.prepare('SELECT id, operation_number FROM operations WHERE id = ?').get(req.params.id) as any;
  if (!operation) { res.status(404).json({ error: 'Operation not found' }); return; }

  if (!req.file) {
    res.status(400).json({ error: 'File is required' });
    return;
  }

  const { category_id, notes } = req.body;

  const result = db.prepare(`
    INSERT INTO operation_documents (operation_id, category_id, file_path, file_name, notes)
    VALUES (?, ?, ?, ?, ?)
  `).run(
    req.params.id,
    category_id ? Number(category_id) : null,
    req.file.filename,
    req.file.originalname,
    notes || null
  );

  const doc = db.prepare(`
    SELECT od.*, dc.name as category_name
    FROM operation_documents od
    LEFT JOIN document_categories dc ON od.category_id = dc.id
    WHERE od.id = ?
  `).get(result.lastInsertRowid);

  // A declaration uploaded here also goes into the library for later operations
  if (/^declarations?$/i.test(String((doc as any)?.category_name || '').trim())) {
    try {
      saveDeclarationToLibrary(fs.readFileSync(req.file.path), req.file.originalname, getOwner('operation', operation.id)!, req.user?.userId ?? null);
    } catch (err: any) {
      console.error('[operations] could not save the declaration to the library:', err?.message || err);
    }
  }

  notifyAdmin({ action: 'created', entity: 'Operation Document', label: `${operation.operation_number} — ${req.file.originalname}`, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  res.status(201).json(doc);
});

// ── Choose from the system, edit a document, edit a Word document's text ──
// (shared with non-commercial operations — lib/ownerDocumentRoutes.ts)
mountOwnerDocumentRoutes(router, 'operation');

// ── Send documents by email ───────────────────────────────────────────────

/**
 * POST /api/operations/:id/documents/email — { to, cc, subject, message,
 * documents: [docId, …] in attachment order, numbered }
 */
router.post('/:id/documents/email', async (req: Request, res: Response) => {
  const op = db.prepare(`
    SELECT op.id, op.operation_number, c.name AS customer_name
    FROM operations op LEFT JOIN customers c ON c.id = op.customer_id WHERE op.id = ?
  `).get(req.params.id) as any;
  if (!op) { res.status(404).json({ error: 'Operation not found' }); return; }
  const docs = db.prepare('SELECT id, file_path, file_name FROM operation_documents WHERE operation_id = ?').all(op.id) as any[];
  const result = await sendDocumentsEmail(req.body || {}, docs, {
    subject: `${op.operation_number} — documents${op.customer_name ? ` — ${op.customer_name}` : ''}`,
    reference: op.operation_number,
    company: entityProfile(entityFromOperationNumber(op.operation_number)).company_name || 'TripleW',
  });
  if (result.status === 200) {
    notifyAdmin({
      action: 'updated', entity: 'Operation', label: `Operation ${op.operation_number}`,
      detail: `${result.body.count} document(s) emailed to ${result.body.to.join(', ')}`,
      performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId,
    });
  }
  res.status(result.status).json(result.body);
});

// ── The operation's Bill of Lading, for the generators' "Compare with BL" ──

router.get('/:id/bill-of-lading', (req: Request, res: Response) => {
  res.json(findBillOfLading(Number(req.params.id)));
});

// ── Delete document ───────────────────────────────────────────────────────────

router.delete('/:id/documents/:docId', (req: Request, res: Response) => {
  const doc = db.prepare(
    'SELECT * FROM operation_documents WHERE id = ? AND operation_id = ?'
  ).get(Number(req.params.docId), Number(req.params.id)) as any;

  if (!doc) { res.status(404).json({ error: 'Document not found' }); return; }

  // A generated declaration's PDF is the declaration — deleting it deletes the declaration
  const declaration = db.prepare('SELECT * FROM declarations WHERE document_id = ?').get(doc.id) as any;
  if (declaration) {
    deleteDeclaration(declaration);
    notifyAdmin({ action: 'deleted', entity: 'Declaration', label: declaration.title, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
    res.json({ message: 'Declaration deleted' });
    return;
  }

  // A proforma's PDF is the proforma — deleting it deletes the proforma
  const proforma = db.prepare('SELECT * FROM proforma_invoices WHERE document_id = ?').get(doc.id) as any;
  if (proforma) {
    deleteProformaRow(proforma);
    notifyAdmin({ action: 'deleted', entity: 'Proforma Invoice', label: proforma.pi_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
    res.json({ message: 'Proforma invoice deleted' });
    return;
  }

  // A generated invoice's PDF is the invoice — deleting it deletes the invoice
  const generated = db.prepare('SELECT * FROM invoice_documents WHERE document_id = ?').get(doc.id) as any;
  if (generated) {
    deleteInvoiceDocument(generated);
    notifyAdmin({ action: 'deleted', entity: 'Commercial Invoice', label: generated.invoice_number, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
    res.json({ message: 'Invoice deleted' });
    return;
  }

  const category = doc.category_id ? (db.prepare('SELECT name FROM document_categories WHERE id = ?').get(doc.category_id) as any)?.name : null;
  archiveStored('operation-docs', doc.file_path, { section: 'Operations', context: contextOf(ownerOf(doc.operation_id).number, category), fileName: doc.file_name }, archivedBy(req));

  db.prepare('DELETE FROM operation_documents WHERE id = ?').run(doc.id);
  notifyAdmin({ action: 'deleted', entity: 'Operation Document', label: `${(db.prepare('SELECT operation_number FROM operations WHERE id = ?').get(doc.operation_id) as any)?.operation_number ?? ''} — ${doc.file_name || `Document #${doc.id}`}`, performedBy: req.user?.display_name || 'Unknown', performedById: req.user?.userId });
  res.json({ message: 'Document deleted' });
});

export default router;
