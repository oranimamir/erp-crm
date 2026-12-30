/**
 * Ask AI (admin only): a question in plain words → an answer prepared by Claude from
 * the app's data. Claude can only READ: every query goes through `db.readOnlyQuery`
 * (a read-only SQLite connection — SQLite itself refuses writes; sql.js: a throw-away
 * copy). Tools: run_sql (look figures up), revenue_report (the TripleW Revenues
 * workbook for a period, each invoice at the rate of its invoice date) and
 * excel_from_sql (a workbook of query results). Answers, files and the queries used
 * are kept in `ask_queries` (files in uploads/ask).
 */
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import Anthropic from '@anthropic-ai/sdk';
import ExcelJS from 'exceljs';
import db from '../database.js';
import { assertAiBudget } from './aiBudget.js';
import { MODELS, logUsage } from './supplierInvoiceReader.js';
import { buildRevenueWorkbook } from './revenueReport.js';
import { todayISO } from './today.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsBase = process.env.UPLOADS_PATH || path.join(__dirname, '..', '..', 'uploads');
export const ASK_DIR = path.join(uploadsBase, 'ask');

/** Tables never shown to the AI (sign-in secrets, caches of whole documents) */
const HIDDEN_TABLES = new Set([
  'user_sessions', 'login_otps', 'party_extractions', 'invoice_extractions', 'invoice_texts', 'ask_queries',
  'sqlite_sequence',
]);
/** Columns never shown (secrets, whole files) */
const HIDDEN_COLUMN = /password|token|secret|otp|embedded_pdf|signature_file|api_key/i;

export function isBlockedSql(sql: string): string | null {
  const s = sql.toLowerCase();
  for (const t of HIDDEN_TABLES) if (new RegExp(`\\b${t}\\b`).test(s)) return `the table ${t} is not available`;
  if (HIDDEN_COLUMN.test(s)) return 'that column is not available';
  if (/\b(attach|detach|pragma|load_extension|vacuum)\b/.test(s)) return 'only SELECT queries are allowed';
  if (!/^\s*(select|with)\b/.test(s)) return 'only SELECT queries are allowed';
  return null;
}

let schemaCache: { at: number; text: string } | null = null;
/** Every table with its columns (hidden ones left out) — what the AI may query */
export function schemaText(): string {
  if (schemaCache && Date.now() - schemaCache.at < 10 * 60_000) return schemaCache.text;
  const tables = db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name`).all() as any[];
  const lines: string[] = [];
  for (const { name } of tables) {
    if (HIDDEN_TABLES.has(name)) continue;
    const cols = (db.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as any[])
      .filter(c => !HIDDEN_COLUMN.test(c.name))
      .map(c => `${c.name}${c.type ? ' ' + c.type.toLowerCase() : ''}`);
    lines.push(`${name}(${cols.join(', ')})`);
  }
  schemaCache = { at: Date.now(), text: lines.join('\n') };
  return schemaCache.text;
}

const NOTES = `Business: TripleW (TripleW BV in Belgium = entity BE, TripleW NL BV = NL) sells lactic acid / lactates (trade names Circulac, Naturlac, Midas…). Money is shown in EUR.

Key tables and rules:
- invoices: customer invoices (type = 'customer') and a few supplier ones (type = 'supplier'). amount + currency as issued; eur_amount = EUR value at the rate of the invoice date (NULL = no rate yet; for EUR invoices use amount). EUR value: CASE WHEN UPPER(COALESCE(currency,'USD')) = 'EUR' THEN amount ELSE eur_amount END. Revenue = customer invoices with status NOT IN ('draft','cancelled'); status 'paid' / 'paid_with_other' = paid. invoice_date is YYYY-MM-DD. quantity_mt = tonnage. operation_id → operations; technology_operation_id set = technology (reimbursement) invoice.
- wire_transfers: payments received on invoices (invoice_id, amount, currency — blank = the invoice's, transfer_date, eur_amount). split_group = one payment shared by several invoices. The wire's transfer_date IS the date the invoice was paid (the invoice's payment_date is kept equal to its earliest wire); for "when was it paid / received in a period" use wire_transfers.transfer_date, and invoices.payment_date only for paid invoices with no wire.
- operations: sales operations (operation_number SO<entity><year>…, category 'blending' | 'trading', status, customer_id, order_id, operation_date, country).
- orders + order_items: customer orders (orders.type = 'customer') and purchase orders to suppliers (type = 'supplier'); order_items has description (product), quantity, unit (tons / kg / lbs), unit_price, currency, total.
- demo_invoices = SUPPLIER INVOICES (costs). domain: 'demo' = company / demo expenses, 'sales' = sales activities (purchases for operations), 'project' = technology project expenses. supplier, category, issue_date (YYYY-MM-DD), month (YYYY-MM), amount = NET amount in currency, vat_amount, eur_amount = net in EUR (EUR invoices may have it NULL: use amount). line_items is JSON text of the invoice lines.
- purchase_orders / order_confirmations / invoice_documents / packing_lists: generated documents; their content is JSON in data (final) — prefer invoices / orders for figures.
- technology_operations + technology_expenses: technology projects and the expenses TripleW is reimbursed for (amount net, currency, eur_amount, expense_date, expense_category).
- working_capital_forecasts, employee_expenses, products (name, sku = product code), batches, warehouse_stock, customers (name), suppliers (name), non_commercial_operations (samples — never revenue), fx_rates (currency, date, rate = EUR per unit).
- Dates are text YYYY-MM-DD (created_at is a datetime). Today is ${'{{TODAY}}'} (Brussels).

How to work:
- Look the figures up with run_sql (SQLite dialect; single-quoted strings; LIKE is case-insensitive for ASCII). Explore first when unsure what a word means (e.g. find the product / supplier / category names with a LIKE search) rather than guessing.
- "Cost of X" usually means what TripleW paid: supplier invoices (demo_invoices, by supplier / category / line_items) or supplier purchase orders (orders.type = 'supplier' + order_items). Say which source you used.
- For a revenues report / revenues for a period use the revenue_report tool (the standard TripleW Revenues workbook; EUR at each invoice's own rate). For any other list the user wants as a file use excel_from_sql.
- Never invent figures. If something can't be found, say what you looked for.
- Answer in English (or the user's language), short and clear for a non-technical reader: the answer first, then how it was worked out (period, source, filters, count of records) in one or two lines. Use EUR with thousands separators (€12,345.67) and dates as DD/MM/YYYY. A small markdown table is fine when it helps. Do not show SQL in the answer.`;

const TOOLS: any[] = [
  {
    name: 'run_sql',
    description: 'Run ONE read-only SQLite SELECT (or WITH … SELECT) on the ERP database. Returns at most 200 rows as JSON.',
    input_schema: {
      type: 'object', required: ['sql'],
      properties: { sql: { type: 'string' }, purpose: { type: 'string', description: 'What this query finds, in a few words' } },
    },
  },
  {
    name: 'revenue_report',
    description: 'Build the TripleW Revenues Excel workbook for a period (invoices by invoice date, open orders by order date; EUR at each invoice\'s own rate). Returns its totals; the file is given to the user.',
    input_schema: {
      type: 'object', required: ['from', 'to'],
      properties: { from: { type: 'string', description: 'YYYY-MM-DD, first day' }, to: { type: 'string', description: 'YYYY-MM-DD, last day' } },
    },
  },
  {
    name: 'excel_from_sql',
    description: 'Make an Excel file for the user: one sheet per query (read-only SELECT), with the query\'s column names as headers. Up to 20,000 rows a sheet.',
    input_schema: {
      type: 'object', required: ['file_name', 'sheets'],
      properties: {
        file_name: { type: 'string', description: 'e.g. "Supplier costs Jan-Mar 2026" (no extension)' },
        sheets: {
          type: 'array',
          items: { type: 'object', required: ['name', 'sql'], properties: { name: { type: 'string' }, sql: { type: 'string' } } },
        },
      },
    },
  },
];

export interface AskFile { name: string; stored: string }
export interface AskResult { answer: string; files: AskFile[]; queries: Array<{ purpose: string; sql: string; rows: number; error?: string }>; cost_usd: number }

const clean = (v: any): any => {
  if (v == null) return v;
  if (Buffer.isBuffer(v) || v instanceof Uint8Array) return '[binary]';
  if (typeof v === 'string' && v.length > 300) return v.slice(0, 300) + '…';
  return v;
};

function runQuery(sql: string, maxRows: number) {
  const blocked = isBlockedSql(sql);
  if (blocked) throw new Error(blocked);
  const r = db.readOnlyQuery(sql, maxRows);
  return { ...r, rows: r.rows.map(row => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, clean(v)]))) };
}

const safeName = (s: string) => (String(s || 'Report').replace(/[^a-zA-Z0-9 ._-]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Report');
const isDay = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** Asks Claude; `queryId` names the files it makes. Throws on API / budget errors. */
export async function askQuestion(question: string, queryId: number, history: Array<{ question: string; answer: string; sql?: string[] }> = []): Promise<AskResult> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('NO_API_KEY');
  fs.mkdirSync(ASK_DIR, { recursive: true });
  const files: AskFile[] = [];
  const queries: AskResult['queries'] = [];
  let cost = 0;

  const system: any[] = [
    { type: 'text', text: NOTES.replace('{{TODAY}}', todayISO()) },
    { type: 'text', text: `Database tables (columns):\n${schemaText()}`, cache_control: { type: 'ephemeral' } },
  ];
  const messages: any[] = [];
  // The earlier questions and answers of this conversation (a reply to an answer)
  for (const h of history.slice(-8)) {
    const how = h.sql?.length ? `\n\n[Looked up with: ${h.sql.slice(0, 4).map(q => q.slice(0, 600)).join(' ;; ')}]` : '';
    messages.push({ role: 'user', content: h.question }, { role: 'assistant', content: h.answer + how });
  }
  messages.push({ role: 'user', content: question });

  const client = new Anthropic();
  const model = MODELS['sonnet-pdf'];
  for (let turn = 0; turn < 14; turn++) {
    assertAiBudget(0.08);
    const res: any = await client.messages.create({ model, max_tokens: 4000, system, tools: TOOLS, messages });
    logUsage('ask ai', 'sonnet-pdf', res.usage, false);
    const u = res.usage || {};
    cost += (((u.input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.cache_read_input_tokens || 0)) * 2 + (u.output_tokens || 0) * 10) / 1_000_000;
    messages.push({ role: 'assistant', content: res.content });
    const uses = (res.content || []).filter((b: any) => b.type === 'tool_use');
    if (!uses.length || res.stop_reason !== 'tool_use') {
      const answer = (res.content || []).filter((b: any) => b.type === 'text').map((b: any) => b.text).join('\n').trim();
      return { answer: answer || 'No answer could be prepared.', files, queries, cost_usd: Math.round(cost * 10000) / 10000 };
    }
    const results: any[] = [];
    for (const use of uses) {
      let content: string;
      let isError = false;
      try {
        if (use.name === 'run_sql') {
          const sql = String(use.input?.sql || '');
          try {
            const r = runQuery(sql, 200);
            queries.push({ purpose: String(use.input?.purpose || ''), sql, rows: r.rows.length });
            content = JSON.stringify({ columns: r.columns, rows: r.rows, truncated: r.truncated }).slice(0, 60_000);
          } catch (e: any) {
            queries.push({ purpose: String(use.input?.purpose || ''), sql, rows: 0, error: String(e?.message || e) });
            throw e;
          }
        } else if (use.name === 'revenue_report') {
          const from = isDay(use.input?.from) ? use.input.from : null;
          const to = isDay(use.input?.to) ? use.input.to : null;
          const { buffer, totals } = await buildRevenueWorkbook(undefined, { from, to, invoiceFx: true });
          const name = `TripleW Revenues ${from || ''}${to ? ' to ' + to : ''}.xlsx`.replace(/\s+/g, ' ');
          const stored = `ask-${queryId}-${files.length + 1}.xlsx`;
          fs.writeFileSync(path.join(ASK_DIR, stored), buffer);
          files.push({ name, stored });
          content = JSON.stringify({ file: name, ...totals, note: 'EUR at each invoice\'s own rate (its invoice date); open orders at the rate of the order date. no_rate = rows without a rate, not counted.' });
        } else if (use.name === 'excel_from_sql') {
          const sheets = Array.isArray(use.input?.sheets) ? use.input.sheets.slice(0, 10) : [];
          if (!sheets.length) throw new Error('no sheets given');
          const wb = new ExcelJS.Workbook();
          wb.creator = 'TripleW ERP — Ask AI';
          const used = new Set<string>();
          for (const sh of sheets) {
            const sql = String(sh?.sql || '');
            const r = runQuery(sql, 20_000);
            queries.push({ purpose: `Excel sheet ${sh?.name || ''}`, sql, rows: r.rows.length });
            let wsName = safeName(sh?.name || 'Sheet').slice(0, 28);
            for (let n = 2; used.has(wsName.toLowerCase()); n++) wsName = `${safeName(sh?.name || 'Sheet').slice(0, 26)} ${n}`;
            used.add(wsName.toLowerCase());
            const ws = wb.addWorksheet(wsName);
            ws.columns = r.columns.map(c => ({ header: c, key: c, width: Math.min(40, Math.max(10, c.length + 2)) }));
            for (const row of r.rows) ws.addRow(row);
            ws.getRow(1).font = { bold: true };
            ws.views = [{ state: 'frozen', ySplit: 1 }];
          }
          const name = `${safeName(use.input?.file_name)}.xlsx`;
          const stored = `ask-${queryId}-${files.length + 1}.xlsx`;
          fs.writeFileSync(path.join(ASK_DIR, stored), Buffer.from(await wb.xlsx.writeBuffer()));
          files.push({ name, stored });
          content = JSON.stringify({ file: name, sheets: wb.worksheets.map(w => ({ name: w.name, rows: w.rowCount - 1 })) });
        } else {
          throw new Error(`unknown tool ${use.name}`);
        }
      } catch (e: any) {
        if ((e as any)?.name === 'AiBudgetError') throw e;
        content = `Error: ${String(e?.message || e)}`;
        isError = true;
      }
      results.push({ type: 'tool_result', tool_use_id: use.id, content, ...(isError ? { is_error: true } : {}) });
    }
    messages.push({ role: 'user', content: results });
  }
  return { answer: 'The question needed too many steps — try asking it more precisely (name the period and what to include).', files, queries, cost_usd: Math.round(cost * 10000) / 10000 };
}
