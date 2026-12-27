/**
 * Personal data requests (GDPR art. 15 access, art. 17 erasure) — User Management →
 * Personal data. An admin enters what identifies the person (name, email, phone as
 * written); every text column of every table is searched. Export = an Excel of every
 * row found. Anonymise = the entered text is replaced by "[removed]" where the law
 * lets us remove it; accounting and commercial records (invoices, orders, payments,
 * expenses, filed documents…) are kept unchanged for the legal retention period
 * (7 years — BE Code of Economic Law art. III.88, NL art. 2:10 BW; GDPR art. 17(3)(b)).
 * Uploaded files (PDFs) are not searched.
 */
import ExcelJS from 'exceljs';
import db from '../database.js';

export type Policy = 'erasable' | 'cache' | 'kept' | 'account';

/** Text in these tables is replaced */
const ERASABLE = new Set([
  'customers', 'suppliers', 'customer_document_profiles', 'user_invitations', 'activity_log', 'security_events',
  'archived_files', 'app_settings', 'status_history', 'supplier_documents', 'non_commercial_operations', 'operations',
  'technology_operations', 'purchase_operations', 'supplier_aliases', 'demo_supplier_mappings', 'batches',
  'supplier_not_duplicates', 'vat_audit_log', 'ask_queries',
]);
/** Saved readings / copies that can be made again — rows are deleted */
const CACHE = new Set(['party_extractions', 'invoice_extractions', 'invoice_texts', 'invoice_triage', 'login_otps', 'user_sessions']);

const LABELS: Record<string, string> = {
  customers: 'Customers', suppliers: 'Suppliers', customer_document_profiles: 'Customer details (per entity)',
  user_invitations: 'User invitations', activity_log: 'Notifications', security_events: 'Security log',
  archived_files: 'Archive', app_settings: 'Settings (email recipients)', status_history: 'Status history',
  supplier_documents: 'Supplier documents', non_commercial_operations: 'Non-commercial operations', operations: 'Sales operations',
  technology_operations: 'Technology operations', purchase_operations: 'Purchase operations', users: 'User accounts',
  invoices: 'Invoices', invoice_documents: 'Generated invoices', order_confirmations: 'Order confirmations',
  proforma_invoices: 'Proforma invoices', purchase_orders: 'Supplier purchase orders', packing_lists: 'Packing lists',
  wire_transfers: 'Wire transfers', payments: 'Payments', demo_invoices: 'Supplier invoices', orders: 'Orders',
  order_items: 'Order lines', employee_expenses: 'Employee expenses', net_salaries: 'Net salaries',
  technology_expenses: 'Technology expenses', working_capital_forecasts: 'Working capital', operation_documents: 'Operation documents',
  nco_documents: 'NCO documents', company_entities: 'TripleW entities', party_extractions: 'Saved document readings',
  invoice_extractions: 'Saved invoice readings', invoice_texts: 'Saved invoice texts', invoice_triage: 'Invoice check results',
  user_sessions: 'Sign-in sessions', login_otps: 'Login codes',
};

const SKIP_TABLES = new Set(['fx_rates', 'sqlite_sequence']);
// Binary / derived columns not worth searching
const SKIP_COLS = /^(embedded_pdf|pdf_data|sha256|.*_hash|password_hash|token|stored_name|stored_filename|file_path|final_file_path|signature_file)$/i;

export function policyOf(table: string): Policy {
  if (table === 'users') return 'account';
  if (ERASABLE.has(table)) return 'erasable';
  if (CACHE.has(table)) return 'cache';
  return 'kept';
}

export function cleanTerms(raw: unknown): string[] {
  const list = (Array.isArray(raw) ? raw : [raw]).map(t => String(t ?? '').trim()).filter(Boolean);
  return [...new Set(list)].filter(t => t.length >= 4).slice(0, 5).map(t => t.slice(0, 120));
}

const escLike = (t: string) => `%${t.replace(/[\\%_]/g, c => '\\' + c)}%`;
const escRe = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function textColumns(table: string): string[] {
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as any[];
  return cols.filter(c => !SKIP_COLS.test(c.name) && (!c.type || /TEXT|CHAR|CLOB/i.test(c.type))).map(c => String(c.name));
}

export interface Found {
  table: string; label: string; policy: Policy; count: number;
  rows: Array<{ rowid: number; columns: string[]; preview: string; row: Record<string, unknown> }>;
}

export function findPersonalData(terms: string[], perTable = 1000): Found[] {
  if (!terms.length) return [];
  const tables = (db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all() as any[])
    .map(t => String(t.name)).filter(t => !SKIP_TABLES.has(t) && /^[a-z0-9_]+$/i.test(t));
  const res: Found[] = [];
  const re = new RegExp(terms.map(escRe).join('|'), 'i');
  for (const table of tables) {
    const cols = textColumns(table);
    if (!cols.length) continue;
    const where = cols.flatMap(c => terms.map(() => `"${c}" LIKE ? ESCAPE '\\'`)).join(' OR ');
    const params = cols.flatMap(() => terms.map(escLike));
    let rows: any[];
    try { rows = db.prepare(`SELECT rowid AS __rowid, * FROM "${table}" WHERE ${where} LIMIT ${perTable}`).all(...params) as any[]; }
    catch { continue; }
    if (!rows.length) continue;
    res.push({
      table, label: LABELS[table] || table.replace(/_/g, ' '), policy: policyOf(table), count: rows.length,
      rows: rows.map(r => {
        const { __rowid, ...row } = r;
        for (const k of Object.keys(row)) if (SKIP_COLS.test(k)) delete row[k];
        const columns = cols.filter(c => typeof r[c] === 'string' && re.test(r[c]));
        const first = columns[0] ? String(r[columns[0]]) : '';
        const at = first.search(re);
        const preview = (at > 40 ? '…' : '') + first.slice(Math.max(0, at - 40), at + 80) + (first.length > at + 80 ? '…' : '');
        return { rowid: Number(__rowid), columns, preview, row };
      }),
    });
  }
  const order: Policy[] = ['account', 'erasable', 'cache', 'kept'];
  return res.sort((a, b) => order.indexOf(a.policy) - order.indexOf(b.policy) || a.label.localeCompare(b.label));
}

/** Excel: a summary sheet, then one sheet per table with every row found */
export async function exportPersonalData(terms: string[]): Promise<Buffer> {
  const found = findPersonalData(terms, 10000);
  const wb = new ExcelJS.Workbook();
  const sum = wb.addWorksheet('Summary');
  sum.addRow(['Personal data found for', terms.join(' · ')]);
  sum.addRow(['Made on', new Date().toISOString().slice(0, 16).replace('T', ' ') + ' UTC']);
  sum.addRow(['Not searched', 'uploaded files (PDFs, images, Word…) — check the documents listed in the sheets']);
  sum.addRow([]);
  sum.addRow(['Where', 'Rows', 'What happens on anonymise']).font = { bold: true };
  const what: Record<Policy, string> = {
    account: 'User account — delete it in User Management → Users',
    erasable: 'Text replaced by [removed]',
    cache: 'Saved reading deleted',
    kept: 'Kept: accounting / commercial record (legal retention 7 years)',
  };
  for (const f of found) sum.addRow([f.label, f.count, what[f.policy]]);
  sum.getColumn(1).width = 34; sum.getColumn(3).width = 60;
  const used = new Set<string>(['Summary']);
  for (const f of found) {
    let name = f.label.replace(/[\\/?*[\]:]/g, ' ').slice(0, 28);
    while (used.has(name)) name = name.slice(0, 25) + Math.floor(Math.random() * 99);
    used.add(name);
    const ws = wb.addWorksheet(name);
    const keys = [...new Set(f.rows.flatMap(r => Object.keys(r.row)))];
    ws.addRow(keys).font = { bold: true };
    for (const r of f.rows) ws.addRow(keys.map(k => { const v = r.row[k]; return v == null ? '' : typeof v === 'object' ? JSON.stringify(v) : (typeof v === 'string' ? v.slice(0, 32000) : v); }));
  }
  return Buffer.from(await wb.xlsx.writeBuffer());
}

export interface AnonymiseResult { changed: Record<string, number>; deleted: Record<string, number>; kept: Record<string, number>; accounts: number }

export function anonymisePersonalData(terms: string[]): AnonymiseResult {
  const out: AnonymiseResult = { changed: {}, deleted: {}, kept: {}, accounts: 0 };
  const found = findPersonalData(terms, 100000);
  const re = new RegExp(terms.map(escRe).join('|'), 'gi');
  db.transaction(() => {
    for (const f of found) {
      if (f.policy === 'kept') { out.kept[f.label] = f.count; continue; }
      if (f.policy === 'account') { out.accounts += f.count; continue; }
      if (f.policy === 'cache') {
        const del = db.prepare(`DELETE FROM "${f.table}" WHERE rowid = ?`);
        for (const r of f.rows) del.run(r.rowid);
        out.deleted[f.label] = f.count;
        continue;
      }
      let n = 0;
      for (const r of f.rows) {
        const sets: string[] = []; const vals: unknown[] = [];
        for (const c of r.columns) {
          const v = r.row[c];
          if (typeof v !== 'string') continue;
          const nv = v.replace(re, '[removed]');
          if (nv !== v) { sets.push(`"${c}" = ?`); vals.push(nv); }
        }
        if (!sets.length) continue;
        try { db.prepare(`UPDATE "${f.table}" SET ${sets.join(', ')} WHERE rowid = ?`).run(...vals, r.rowid); n++; }
        catch (err: any) { console.warn(`[personal-data] ${f.table} row not changed:`, err?.message || err); }
      }
      if (n) out.changed[f.label] = n;
    }
  })();
  db.saveToDisk();
  return out;
}
