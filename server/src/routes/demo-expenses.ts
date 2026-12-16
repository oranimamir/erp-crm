import { Router, Request, Response } from 'express';
import crypto from 'crypto';
import db from '../database.js';
import { archiveStored, archiveFile, archiveBuffer, archivedBy, ownerOf, contextOf } from '../lib/archive.js';
import fs from 'fs';
import { hasPdfSql, loadDemoPdf, pdfOfRow, demoPdfPath, moveEmbeddedPdfs, DEMO_PDF_FOLDER } from '../lib/demoPdf.js';
import JSZip from 'jszip';
import { XMLParser } from 'fast-xml-parser';
import multer from 'multer';
// @ts-ignore — import lib directly to avoid pdf-parse's debug-mode crash in ESM
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import { notifyAdmin } from '../lib/notify.js';
import { getEurRate } from '../lib/fx.js';
import { AiBudgetError, aiBudgetLeft, getAiMonthlyLimit, aiSpentThisMonth } from '../lib/aiBudget.js';
import {
  DEMO_SUPPLIER_MAP, SALES_CAT_DB_MAP, buildSupplierIndex, knownSupplierList, matchSupplier,
  normalizeSupplierName, normalizeVat, levenshtein, supplierTokens, type SupplierIndex,
} from '../lib/supplierMatch.js';
import {
  readSupplierInvoice, checkAmounts, cachedInvoiceExtraction, rememberExtraction, isCreditError, invoiceReaderConfigured, pdfText,
  type InvoiceExtraction,
} from '../lib/supplierInvoiceReader.js';
import {
  triageJob, stageCandidates, pollBatches, startBatchPoller, invoiceSignature, scopeOf,
  startRun, advanceRun, currentRun, triageInvoice,
} from '../lib/invoiceCheck.js';
import { todayISO } from '../lib/today.js';
import { projectOptions, projectByLabel, billedOn, syncProjectExpenses } from '../lib/projectExpenses.js';
import { recordAliases, recordNotDuplicates, notDuplicatePairs, pairKey, applySupplierAliases, aliasMap, supplierKey, pickKeptSupplier, combineSupplierRecords } from '../lib/supplierAliases.js';
import { decideCurrency, isChineseSupplier } from '../lib/invoiceCurrency.js';
import { readNetSalaryWorkbook, monthEnd, type SalaryMonth, type SalaryPayment } from '../lib/netSalaryImport.js';

const router = Router();

// Project expenses: an invoice whose expense is on a final TI invoice can't be changed or deleted;
// after any other change the technology operation expenses follow (lib/projectExpenses.ts)
const LOCKED_EDIT = /^\/invoices\/(\d+)\/(category|domain|amount|vat|date|supplier|apply-check)$/;
router.use((req: Request, res: Response, next) => {
  if (req.method === 'GET') { next(); return; }
  let ids: number[] = [];
  const edit = LOCKED_EDIT.exec(req.path);
  const del = req.method === 'DELETE' ? /^\/invoices\/(\d+)$/.exec(req.path) : null;
  const batch = req.method === 'DELETE' ? /^\/batches\/(\d+)$/.exec(req.path) : null;
  if (edit) ids = [Number(edit[1])];
  else if (del) ids = [Number(del[1])];
  else if (batch) ids = (db.prepare('SELECT id FROM demo_invoices WHERE batch_id = ?').all(Number(batch[1])) as any[]).map(r => r.id);
  for (const id of ids) {
    const ti = billedOn(id);
    if (ti) {
      res.status(400).json({ error: `This project expense is billed on ${ti} — it can't be changed or deleted any more` });
      return;
    }
  }
  res.on('finish', () => {
    if (res.statusCode >= 400) return;
    // New uploads' PDFs → files in uploads/supplier-invoices (out of the database)
    try { if (moveEmbeddedPdfs().moved > 0) db.saveToDisk(); } catch (err: any) { console.error('[supplier-pdfs]', err?.message || err); }
    // A name merged away earlier (typed in, or read off a new upload) → the kept supplier
    try { if (applySupplierAliases() > 0) db.saveToDisk(); } catch (err: any) { console.error('[supplier-aliases]', err?.message || err); }
    syncProjectExpenses();
  });
  next();
});

// Project expense sub categories = technology operations
router.get('/projects', (_req: Request, res: Response) => {
  res.json(projectOptions());
});
const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } });

const sha256 = (buf: Buffer | Uint8Array | string) =>
  crypto.createHash('sha256').update(buf).digest('hex');

// One-time backfill: compute file_hash for legacy demo_invoices rows that have an embedded PDF.
// Must be called AFTER initializeDatabase() — running at import time hits the
// uninitialized db.sqlDb and crashes the startup banner with a confusing trace.
export function backfillDemoInvoicesHash(): void {
  try {
    const rows = db.prepare(
      `SELECT id FROM demo_invoices WHERE file_hash IS NULL AND ${hasPdfSql()}`
    ).all() as any[];
    let updated = 0;
    for (const r of rows) {
      try {
        const buf = loadDemoPdf(r.id);
        if (!buf) continue;
        const hash = sha256(buf);
        try {
          db.prepare(`UPDATE demo_invoices SET file_hash = ? WHERE id = ?`).run(hash, r.id);
          updated++;
        } catch { /* duplicate hash on legacy row — leave null */ }
      } catch { /* malformed base64 — skip */ }
    }
    if (updated > 0) {
      db.saveToDisk();
      console.log(`[demo-expenses] Backfilled file_hash for ${updated} rows`);
    }
  } catch (err) {
    console.warn('[demo-expenses] hash backfill failed:', err);
  }
}

export async function backfillDemoInvoicesFx(): Promise<{ scanned: number; updated: number; failed: number }> {
  const rows = db.prepare(`
    SELECT id, amount, vat_amount, currency, issue_date
    FROM demo_invoices
    -- No EUR value yet, or one taken 1:1 when a rate lookup failed
    WHERE UPPER(COALESCE(currency,'EUR')) != 'EUR' AND (eur_amount IS NULL OR fx_rate = 1)
  `).all() as any[];
  if (rows.length === 0) return { scanned: 0, updated: 0, failed: 0 };
  let updated = 0, failed = 0;
  const update = db.prepare(
    'UPDATE demo_invoices SET fx_rate = ?, eur_amount = ?, vat_eur_amount = ? WHERE id = ?'
  );
  for (const r of rows) {
    const fx = await computeFxFields(r.amount, r.vat_amount, r.currency, r.issue_date);
    if (fx.fx_rate == null) { failed++; continue; }
    update.run(fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, r.id);
    updated++;
  }
  if (updated > 0) db.saveToDisk();
  return { scanned: rows.length, updated, failed };
}

async function computeFxFields(
  amount: number,
  vatAmount: number,
  currency: string,
  issueDate: string,
): Promise<{ fx_rate: number | null; eur_amount: number | null; vat_eur_amount: number | null }> {
  const cur = (currency || 'EUR').toUpperCase();
  if (cur === 'EUR') return { fx_rate: null, eur_amount: null, vat_eur_amount: null };
  const dateForRate = /^\d{4}-\d{2}-\d{2}$/.test(issueDate || '') ? issueDate : 'latest';
  const rate = await getEurRate(cur, dateForRate);
  if (!rate || rate === 1.0) {
    return { fx_rate: null, eur_amount: null, vat_eur_amount: null };
  }
  return {
    fx_rate: rate,
    eur_amount: Math.round(amount * rate * 100) / 100,
    vat_eur_amount: Math.round((vatAmount || 0) * rate * 100) / 100,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPLIER → DOMAIN + CATEGORY (lib/supplierMatch.ts)
// ═══════════════════════════════════════════════════════════════════════════════

/**
 * Classify a supplier into domain + category.
 * Returns null if unknown. `displayName` is the existing supplier's name to
 * store instead of the spelling read off the invoice.
 */
function classifySupplier(
  supplierName: string,
  opts: { vat?: string | null; aiMatch?: string | null; index?: SupplierIndex } = {},
): { domain: string; category: string; displayName?: string; matchedBy?: string } | null {
  const m = matchSupplier(opts.index || buildSupplierIndex(), { name: supplierName, vat: opts.vat, aiMatch: opts.aiMatch });
  if (!m) return null;
  return {
    domain: m.domain,
    category: m.category,
    displayName: m.supplierName !== supplierName ? m.supplierName : undefined,
    matchedBy: m.matchedBy,
  };
}

function isAcerta(supplierName: string): boolean {
  return supplierName.toLowerCase().includes('acerta');
}

// ═══════════════════════════════════════════════════════════════════════════════
// OWN-COMPANY DETECTION (used by both UBL and PDF parsers)
// ═══════════════════════════════════════════════════════════════════════════════

const OWN_COMPANY_PATTERNS = ['triplew', '3plw', 'triple w', 'triple-w'];

function isOwnCompany(name: string): boolean {
  const lower = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  return OWN_COMPANY_PATTERNS.some(p => lower.includes(p.replace(/[^a-z0-9]/g, '')));
}

// ═══════════════════════════════════════════════════════════════════════════════
// UBL/PEPPOL XML PARSER
// ═══════════════════════════════════════════════════════════════════════════════

function parseUBLInvoice(xmlString: string) {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '@_',
    removeNSPrefix: true,
    isArray: (name) => ['InvoiceLine', 'CreditNoteLine', 'AdditionalDocumentReference'].includes(name),
  });
  let doc: any;
  try {
    doc = parser.parse(xmlString);
  } catch (err) {
    console.error('[ubl-parse] Failed to parse XML:', err);
    return null;
  }
  const root = doc.Invoice || doc.CreditNote;
  if (!root) return null;

  const isCreditNote = !!doc.CreditNote;

  const invoiceId = root['ID'] || '';
  const issueDate = root['IssueDate'] || '';
  const currency = root['DocumentCurrencyCode'] || 'EUR';

  // Supplier name — extract both parties, use the one that isn't our own company
  function extractPartyName(party: any): string {
    if (!party) return '';
    let name = party['PartyName']?.['Name']
      || party['PartyLegalEntity']?.['RegistrationName']
      || '';
    if (typeof name === 'object' && name['#text']) name = name['#text'];
    return String(name).trim();
  }
  const supplierParty = root['AccountingSupplierParty']?.['Party'];
  const customerParty = root['AccountingCustomerParty']?.['Party'];
  let supplierName = extractPartyName(supplierParty);
  // If the "supplier" is actually our own company, the real counterparty is the customer
  const supplierIsOwnCompany = isOwnCompany(supplierName);
  if (supplierIsOwnCompany && customerParty) {
    supplierName = extractPartyName(customerParty) || supplierName;
  }

  // Extract supplier country from postal address or VAT number
  function extractCountry(party: any): string {
    if (!party) return '';
    const country = party['PostalAddress']?.['Country']?.['IdentificationCode'];
    if (country) {
      const code = typeof country === 'object' ? country['#text'] : String(country);
      if (code) return code.toUpperCase();
    }
    // Fallback: extract from VAT number prefix (e.g. "BE0725717772")
    const taxScheme = party['PartyTaxScheme'];
    const taxId = Array.isArray(taxScheme) ? taxScheme[0]?.['CompanyID'] : taxScheme?.['CompanyID'];
    const vatNum = typeof taxId === 'object' ? taxId?.['#text'] : String(taxId || '');
    const countryPrefix = vatNum.match(/^([A-Z]{2})/)?.[1];
    if (countryPrefix) return countryPrefix;
    return '';
  }
  // The actual supplier's country (not our own company's)
  const realSupplierParty = supplierIsOwnCompany && customerParty ? customerParty : supplierParty;
  const supplierCountry = extractCountry(realSupplierParty);

  // Supplier VAT number: PartyTaxScheme/CompanyID, else PartyLegalEntity/CompanyID
  function extractVat(party: any): string | null {
    if (!party) return null;
    const txt = (v: any) => (v == null ? '' : typeof v === 'object' ? String(v['#text'] ?? '') : String(v));
    const schemes = Array.isArray(party['PartyTaxScheme']) ? party['PartyTaxScheme'] : [party['PartyTaxScheme']];
    for (const s of schemes) {
      const id = txt(s?.['CompanyID']).trim();
      if (id) return id;
    }
    const legal = txt(party['PartyLegalEntity']?.['CompanyID']).trim();
    return /^[A-Z]{2}/i.test(legal) ? legal : null;
  }
  const supplierVat = extractVat(realSupplierParty);

  // Plain number from a UBL amount element ({ '#text': '12.34', '@_currencyID': 'EUR' } or '12.34')
  const amountOf = (el: any): number | null => {
    if (el == null) return null;
    const n = parseFloat(typeof el === 'object' ? el['#text'] : el);
    return isNaN(n) ? null : n;
  };

  // Tax-exclusive amount
  const lmt = root['LegalMonetaryTotal'];
  let amount = 0;
  if (lmt) {
    const tea = lmt['TaxExclusiveAmount'];
    if (typeof tea === 'object' && tea['#text']) {
      amount = parseFloat(tea['#text']);
    } else if (typeof tea === 'object') {
      for (const v of Object.values(tea)) {
        const n = parseFloat(v as string);
        if (!isNaN(n) && n > 0) { amount = n; break; }
      }
    } else {
      amount = parseFloat(tea) || 0;
    }
  }

  if (isCreditNote && amount > 0) amount = -amount;

  // VAT/Tax amount
  let vatAmount = 0;
  const taxTotal = root['TaxTotal'];
  if (taxTotal) {
    const ta = Array.isArray(taxTotal) ? taxTotal[0]?.['TaxAmount'] : taxTotal['TaxAmount'];
    if (typeof ta === 'object' && ta?.['#text']) {
      vatAmount = parseFloat(ta['#text']) || 0;
    } else if (typeof ta === 'object') {
      for (const v of Object.values(ta)) {
        const n = parseFloat(v as string);
        if (!isNaN(n) && n > 0) { vatAmount = n; break; }
      }
    } else {
      vatAmount = parseFloat(ta) || 0;
    }
  }
  // Per-rate VAT summary and the VAT-inclusive total, to check the figures add up
  const taxTotals = Array.isArray(taxTotal) ? taxTotal : taxTotal ? [taxTotal] : [];
  const subtotals = taxTotals.flatMap((t: any) => (Array.isArray(t?.['TaxSubtotal']) ? t['TaxSubtotal'] : t?.['TaxSubtotal'] ? [t['TaxSubtotal']] : []));
  const vatLines = subtotals.map((st: any) => ({
    rate: amountOf(st?.['TaxCategory']?.['Percent']) ?? 0,
    base: Math.abs(amountOf(st?.['TaxableAmount']) ?? 0),
    vat: Math.abs(amountOf(st?.['TaxAmount']) ?? 0),
  }));
  const reverseCharge = subtotals.some((st: any) => {
    const code = st?.['TaxCategory']?.['ID'];
    const c = String(typeof code === 'object' ? code?.['#text'] : code || '').toUpperCase();
    return c === 'AE' || c === 'K'; // UNCL5305: AE = reverse charge, K = intra-community
  });
  const totalIncl = amountOf(lmt?.['TaxInclusiveAmount']) ?? amountOf(lmt?.['PayableAmount']);
  const check = checkAmounts({
    net: Math.abs(amount), vat: Math.abs(vatAmount), total: totalIncl != null ? Math.abs(totalIncl) : null,
    vatLines, country: supplierCountry, reverseCharge,
  });

  if (isCreditNote && vatAmount > 0) vatAmount = -vatAmount;

  // Line items
  const lineItems: { description: string; amount: number }[] = [];
  const lines = root['InvoiceLine'] || root['CreditNoteLine'] || [];
  const linesArr = Array.isArray(lines) ? lines : [lines];
  for (const line of linesArr) {
    if (!line) continue;
    const desc = line['Item']?.['Name'] || line['Item']?.['Description'] || '';
    const lineAmt = line['LineExtensionAmount'];
    let la = 0;
    if (typeof lineAmt === 'object' && lineAmt['#text']) la = parseFloat(lineAmt['#text']);
    else if (typeof lineAmt === 'object') {
      for (const v of Object.values(lineAmt)) { const n = parseFloat(v as string); if (!isNaN(n)) { la = n; break; } }
    } else la = parseFloat(lineAmt) || 0;
    lineItems.push({ description: typeof desc === 'object' ? (desc['#text'] || JSON.stringify(desc)) : String(desc), amount: la });
  }

  // Embedded PDF
  let embeddedPdf: string | null = null;
  let pdfFilename: string | null = null;
  const additionalDocs = root['AdditionalDocumentReference'] || [];
  const docsArr = Array.isArray(additionalDocs) ? additionalDocs : [additionalDocs];
  for (const docRef of docsArr) {
    if (!docRef) continue;
    const attachment = docRef['Attachment'];
    if (!attachment) continue;
    const binary = attachment['EmbeddedDocumentBinaryObject'];
    if (binary) {
      const base64 = typeof binary === 'object' ? binary['#text'] : binary;
      if (base64 && typeof base64 === 'string' && base64.length > 100) {
        embeddedPdf = base64;
        const rawId = docRef['ID'];
        pdfFilename = rawId == null ? null : typeof rawId === 'object' ? String(rawId['#text'] || '') : String(rawId);
        break;
      }
    }
  }

  // VAT sanity check based on supplier country
  // Non-Belgian suppliers typically don't charge VAT to a Belgian company (intra-community / reverse charge)
  const isBelgian = supplierCountry === 'BE';
  if (!isBelgian && vatAmount > 0) {
    // Non-Belgian supplier charging VAT is unusual — likely a parsing artifact
    // Keep it but log for awareness
    console.log(`[ubl-parse] Non-Belgian supplier (${supplierCountry || '??'}) "${supplierName}" has VAT ${vatAmount} — keeping as-is`);
  }

  return {
    invoiceId: typeof invoiceId === 'object' ? (invoiceId as any)['#text'] || String(invoiceId) : String(invoiceId),
    issueDate: typeof issueDate === 'object' ? (issueDate as any)['#text'] || String(issueDate) : String(issueDate),
    supplierName: String(supplierName).trim(),
    amount,
    vatAmount,
    currency: typeof currency === 'object' ? (currency as any)['#text'] || 'EUR' : String(currency),
    supplierCountry,
    supplierVat,
    vatRate: check.vatRate,
    parseSource: 'xml' as 'xml' | 'ai' | 'text',
    vatLines,
    totalIncl: totalIncl != null ? Math.abs(totalIncl) : null,
    reverseCharge,
    parseWarnings: check.warnings,
    lineItems,
    embeddedPdf,
    pdfFilename,
  };
}

/** Store an e-invoice's own figures as its reading (shared with the full check). */
function rememberUblReading(fileHash: string, inv: NonNullable<ReturnType<typeof parseUBLInvoice>>): void {
  try {
    rememberExtraction(fileHash, {
      is_invoice: true,
      is_credit_note: inv.amount < 0,
      invoice_number: inv.invoiceId || null,
      issue_date: /^\d{4}-\d{2}-\d{2}$/.test(inv.issueDate) ? inv.issueDate : null,
      currency: inv.currency || null,
      supplier_name: inv.supplierName || null,
      supplier_vat_number: inv.supplierVat || null,
      supplier_country: inv.supplierCountry || null,
      net_amount: Math.abs(inv.amount),
      vat_amount: Math.abs(inv.vatAmount),
      total_amount: inv.totalIncl,
      vat_lines: inv.vatLines,
      reverse_charge: inv.reverseCharge,
      matched_known_supplier: null,
      suggested_domain: null,
      suggested_category: null,
      description: null,
      read_by: 'xml',
    });
  } catch { /* reading cache only */ }
}

// ═══════════════════════════════════════════════════════════════════════════════
// PDF INVOICE PARSER — extracts data from PDF text
// ═══════════════════════════════════════════════════════════════════════════════

function parseEuropeanNumber(raw: string): number {
  let numStr = raw.replace(/[€£$\s]/g, '').replace(/\b(?:EUR|USD|GBP)\b/g, '').trim();
  if (!numStr) return 0;
  if (numStr.includes(',') && numStr.includes('.')) {
    if (numStr.lastIndexOf(',') > numStr.lastIndexOf('.')) {
      numStr = numStr.replace(/\./g, '').replace(',', '.');
    } else {
      numStr = numStr.replace(/,/g, '');
    }
  } else if (numStr.includes(',')) {
    const parts = numStr.split(',');
    if (parts[parts.length - 1].length <= 2) {
      numStr = numStr.replace(/,/g, '.'); // decimal comma
    } else {
      numStr = numStr.replace(/,/g, ''); // thousands comma
    }
  }
  const n = parseFloat(numStr);
  return isNaN(n) ? 0 : n;
}

/** Reject numbers that look like date fragments (YYYYMMDD, YYYYMM, or year-like) */
function looksLikeDateNumber(raw: string, parsed: number): boolean {
  const stripped = raw.replace(/[€EUR\s.,]/g, '');
  // Exactly 8 digits starting with 20XX → YYYYMMDD
  if (/^20\d{6}$/.test(stripped)) return true;
  // Exactly 6 digits starting with 20XX → YYYYMM
  if (/^20\d{4}$/.test(stripped)) return true;
  // Plain year 2020-2035 with no decimal separators
  if (parsed >= 2020 && parsed <= 2035 && !raw.includes(',') && !raw.includes('.')) return true;
  // Unreasonably large: > €999,999 for a single expense invoice
  if (parsed > 999999) return true;
  return false;
}

// Month name → number mapping (Dutch, French, English — short & full)
const MONTH_NAMES: Record<string, number> = {
  // Dutch
  jan: 1, januari: 1, feb: 2, februari: 2, mrt: 3, maart: 3, apr: 4, april: 4,
  mei: 5, jun: 6, juni: 6, jul: 7, juli: 7, aug: 8, augustus: 8,
  sep: 9, sept: 9, september: 9, okt: 10, oktober: 10, nov: 11, november: 11, dec: 12, december: 12,
  // French
  janv: 1, janvier: 1, fév: 2, fevr: 2, février: 2, fevrier: 2, mars: 3, avr: 4, avril: 4,
  mai_fr: 5, juin: 6, juil: 7, juillet: 7, août: 8, aout: 8,
  // sept already covered
  oct: 10, octobre: 10,
  // nov, dec already covered
  // English
  january: 1, february: 2, mar: 3, march: 3, may: 5, june: 6,
  july: 7, august: 8, october: 10,
};
// Special case: "mai" maps to 5 in both Dutch and French
MONTH_NAMES['mai'] = 5;

function monthNameToNumber(name: string): number | null {
  return MONTH_NAMES[name.toLowerCase().replace(/[.]/g, '')] || null;
}

function parseDateToISO(d: string): string | null {
  // DD/MM/YYYY or DD.MM.YYYY
  const eu = d.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})$/);
  if (eu) return `${eu[3]}-${eu[2].padStart(2, '0')}-${eu[1].padStart(2, '0')}`;
  // DD-MM-YYYY
  const dm = d.match(/^(\d{1,2})-(\d{1,2})-(\d{4})$/);
  if (dm) return `${dm[3]}-${dm[2].padStart(2, '0')}-${dm[1].padStart(2, '0')}`;
  // Already YYYY-MM-DD
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) return d;
  // "15 mrt 2026", "3 februari 2026", "15-feb-2026", "1 jan. 2026"
  const monthName = d.match(/^(\d{1,2})[\s\-./]+([a-zA-Zéû.]+)[\s\-./]+(\d{4})$/);
  if (monthName) {
    const m = monthNameToNumber(monthName[2]);
    if (m) return `${monthName[3]}-${String(m).padStart(2, '0')}-${monthName[1].padStart(2, '0')}`;
  }
  // "maart 15, 2026", "February 3, 2026"
  const monthFirst = d.match(/^([a-zA-Zéû.]+)\s+(\d{1,2}),?\s+(\d{4})$/);
  if (monthFirst) {
    const m = monthNameToNumber(monthFirst[1]);
    if (m) return `${monthFirst[3]}-${String(m).padStart(2, '0')}-${monthFirst[2].padStart(2, '0')}`;
  }
  return null;
}

export async function parsePDFInvoice(pdfBuffer: Buffer, pdfFilename: string) {
  let text = '';
  try {
    const result = await (pdfParse as any)(pdfBuffer);
    text = result.text || '';
  } catch (err) {
    console.error(`[pdf-parse] Failed to parse ${pdfFilename}:`, err);
  }

  // Even if text extraction fails, still create an entry from filename
  let fileBaseName = (pdfFilename.replace(/\.pdf$/i, '').split('/').pop() || '').trim();
  // Guard against empty/blank/generic basenames from files like ".pdf", "  .pdf", "(2).pdf"
  if (!fileBaseName || fileBaseName.length <= 1) {
    fileBaseName = `PDF-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  }
  if (!text.trim()) {
    return {
      invoiceId: fileBaseName,
      issueDate: todayISO(),
      supplierName: 'Unknown',
      amount: 0,
      vatAmount: 0,
      currency: 'EUR',
      supplierCountry: '',
      supplierVat: null as string | null,
      vatRate: null as number | null,
      parseSource: 'text' as 'xml' | 'ai' | 'text',
      parseWarnings: [] as string[],
      lineItems: [] as { description: string; amount: number }[],
      embeddedPdf: null as string | null,
      pdfFilename,
    };
  }

  const lines = text.split('\n').map(l => l.trim()).filter(Boolean);

  // ─── INVOICE ID ──────────────────────────────────────────────────────
  // Prefer filename-derived ID when it looks like an invoice number.
  // PDF text extraction often jumbles multi-column layouts, making regex ID
  // extraction unreliable (e.g. matching a phone number next to "Invoice No.").
  // Filenames are typically more reliable since users name files by invoice number.
  let invoiceId = '';

  // Check if filename itself is a usable invoice ID.
  // Filenames are far more reliable than PDF text extraction (which jumbles columns).
  // Only fall back to text parsing for truly generic/unusable filenames.
  const filenameId = fileBaseName.replace(/\s+/g, ' ').trim();
  const isGenericFilename = /^(invoice|factuur|facture|proforma|credit|debit|document|unknown|pdf|scan|img|image|page|receipt|spaces)\b/i.test(filenameId)
    || /^(Loonaangifte|Uitnodiging|Sales Invoice Header|PDFOnly)/i.test(filenameId);
  const looksLikeInvoiceId = !isGenericFilename && filenameId.length >= 3
    && /[A-Z0-9]/i.test(filenameId);

  if (looksLikeInvoiceId) {
    invoiceId = filenameId;
  }

  // Fall back to text-based extraction if filename didn't provide a good ID
  if (!invoiceId) {
    const invIdPatterns = [
      // "Factuurnummer: F2026-001", "Factuur nr: 123", "Factuurnr.: ABC-123"
      /(?:factu(?:ur|re)\s*(?:no|nr|nummer|num)?\.?)[\s.:]+([A-Z0-9][\w\-\/\.]+)/i,
      // "Invoice Number: INV-123", "Invoice nr.: 456", "Invoice: ABC/2026"
      /(?:invoice\s*(?:no|nr|number|num|#|id)\.?)[\s.:]+([A-Z0-9][\w\-\/\.]+)/i,
      // "Credit note nr: CN-123"
      /(?:credit\s*(?:note|nota)\s*(?:no|nr|num)?\.?)[\s.:]+([A-Z0-9][\w\-\/\.]+)/i,
      // "Document nr: 12345"
      /(?:document\s*(?:no|nr|number|num)?\.?)[\s.:]+([A-Z0-9][\w\-\/\.]+)/i,
      // "Bestellnummer: PO-123"  "Bestelnummer: 123"
      /(?:bestell?\s*(?:nummer|nr)\.?)[\s.:]+([A-Z0-9][\w\-\/\.]+)/i,
      // Standalone invoice-like codes: INV-2026-001, F2026/001, VF20260001
      /\b((?:INV|VF|F|CR|CN)[\-\/]?\d{2,}[\w\-\/]*)\b/,
    ];
    for (const pat of invIdPatterns) {
      const m = text.match(pat);
      if (m && m[1].length >= 2) {
        // Reject if the "ID" is just a common label word
        const val = m[1].trim();
        if (/^(invoice|factuur|facture|credit|debiteur|datum|date|nummer|number|btw|tva|page|total)$/i.test(val)) continue;
        // Reject if it looks like a date
        if (/^\d{1,2}[\/\-.]\d{1,2}[\/\-.]\d{2,4}$/.test(val)) continue;
        invoiceId = val;
        break;
      }
    }
  }
  if (!invoiceId) {
    invoiceId = fileBaseName;
  }

  // ─── DATE ──────────────────────────────��─────────────────────────────
  let issueDate = '';
  // Due-date keywords to EXCLUDE (Dutch, French, English)
  const dueDateKw = /(?:vervaldatum|vervaldag|vervaldag|échéance|date\s*d['']?échéance|due\s*date|payment\s*date|betaaldatum|uiterste\s*betaaldatum)/i;
  // Invoice-date keywords (prefer these matches)
  const dateKw = /(?:invoice\s*date|factuurdatum|datum\s*factuur|date\s*(?:de\s*)?facture|datum|date)/i;

  // Helper: check if a match position is near a due-date keyword (within 60 chars before)
  const isNearDueDate = (fullText: string, matchIndex: number): boolean => {
    const preceding = fullText.substring(Math.max(0, matchIndex - 60), matchIndex);
    return dueDateKw.test(preceding);
  };

  // Strategy 1: keyword-anchored line search — look for date keyword lines, extract date from same/next line
  for (let i = 0; i < lines.length && !issueDate; i++) {
    const line = lines[i];
    if (!dateKw.test(line)) continue;
    if (dueDateKw.test(line)) continue; // skip due-date lines

    // Search this line and the next line for a date
    const searchText = line + (lines[i + 1] ? ' ' + lines[i + 1] : '');

    // Try numeric formats: DD/MM/YYYY, DD.MM.YYYY, DD-MM-YYYY
    const numDate = searchText.match(/(\d{1,2})[\/.\-](\d{1,2})[\/.\-](\d{4})/);
    if (numDate) {
      const d = parseDateToISO(numDate[0]);
      if (d) { issueDate = d; break; }
    }
    // Try YYYY-MM-DD
    const isoMatch = searchText.match(/(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (isoMatch) { issueDate = isoMatch[0]; break; }
    // Try month name: "15 mrt 2026", "3 februari 2026"
    const monthNameMatch = searchText.match(/(\d{1,2})[\s\-./]+([a-zA-Zéû.]+)[\s\-./]+(\d{4})/);
    if (monthNameMatch) {
      const d = parseDateToISO(monthNameMatch[0]);
      if (d) { issueDate = d; break; }
    }
    // Try "Month DD, YYYY": "March 15, 2026"
    const monthFirstMatch = searchText.match(/([a-zA-Zéû.]+)\s+(\d{1,2}),?\s+(\d{4})/);
    if (monthFirstMatch) {
      const d = parseDateToISO(monthFirstMatch[0]);
      if (d) { issueDate = d; break; }
    }
  }

  // Strategy 2: regex scan of full text with keyword proximity
  if (!issueDate) {
    const dateKwPatterns = [
      new RegExp(dateKw.source + '[\\s.:]*' + '(\\d{1,2}[\\/.\\-]\\d{1,2}[\\/.\\-]\\d{4})', 'gi'),
      new RegExp(dateKw.source + '[\\s.:]*' + '(\\d{4}[\\-\\/]\\d{1,2}[\\-\\/]\\d{1,2})', 'gi'),
      new RegExp(dateKw.source + '[\\s.:]*' + '(\\d{1,2}[\\s\\-./]+[a-zA-Zéû.]+[\\s\\-./]+\\d{4})', 'gi'),
      new RegExp(dateKw.source + '[\\s.:]*' + '([a-zA-Zéû.]+\\s+\\d{1,2},?\\s+\\d{4})', 'gi'),
    ];
    for (const pat of dateKwPatterns) {
      let m;
      while ((m = pat.exec(text)) !== null) {
        if (isNearDueDate(text, m.index)) continue;
        const dateStr = m[m.length - 1]; // last capture group is the date
        const d = parseDateToISO(dateStr);
        if (d) { issueDate = d; break; }
      }
      if (issueDate) break;
    }
  }

  // Strategy 3: Fallback — scan first ~30 lines for any date, excluding due-date proximity
  if (!issueDate) {
    const topText = lines.slice(0, 30).join('\n');
    // Numeric dates: DD/MM/YYYY, DD.MM.YYYY, DD-MM-YYYY
    const numericDateRe = /\d{1,2}[\/.\-]\d{1,2}[\/.\-]\d{4}/g;
    let match;
    while ((match = numericDateRe.exec(topText)) !== null) {
      if (isNearDueDate(topText, match.index)) continue;
      const d = parseDateToISO(match[0]);
      if (d) { issueDate = d; break; }
    }
    // YYYY-MM-DD
    if (!issueDate) {
      const isoRe = /\d{4}-\d{2}-\d{2}/g;
      while ((match = isoRe.exec(topText)) !== null) {
        if (isNearDueDate(topText, match.index)) continue;
        issueDate = match[0]; break;
      }
    }
    // YYYYMMDD compact format (e.g. 20260315)
    if (!issueDate) {
      const compactRe = /\b(20\d{2})(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\b/g;
      while ((match = compactRe.exec(topText)) !== null) {
        if (isNearDueDate(topText, match.index)) continue;
        issueDate = `${match[1]}-${match[2]}-${match[3]}`; break;
      }
    }
    // Month name dates: "15 mrt 2026", "3 februari 2026"
    if (!issueDate) {
      const monthNameRe = /(\d{1,2})[\s\-./]+(?:jan(?:uari)?|feb(?:ruari)?|mrt|maart|apr(?:il)?|mei|jun[i]?|jul[i]?|aug(?:ustus)?|sep(?:t(?:ember)?)?|okt(?:ober)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?|january|february|march|may|june|july|august|october)\.?[\s\-./]+(\d{4})/gi;
      while ((match = monthNameRe.exec(topText)) !== null) {
        if (isNearDueDate(topText, match.index)) continue;
        const d = parseDateToISO(match[0]);
        if (d) { issueDate = d; break; }
      }
    }
  }
  if (!issueDate) {
    issueDate = todayISO();
  }

  // ─── SUPPLIER NAME ──────────────────────────────────────────────────
  // STRATEGY: Match known suppliers first (highest accuracy), then fall back to extraction
  let supplierName = '';
  const textLower = text.toLowerCase();

  // 1. Search for known suppliers from hardcoded map, DB suppliers, and user-defined mappings
  const knownSuppliers: { name: string; pattern: string }[] = [];
  for (const { pattern } of DEMO_SUPPLIER_MAP) {
    knownSuppliers.push({ name: pattern, pattern: pattern.toLowerCase() });
  }
  try {
    const salesSuppliers = db.prepare('SELECT name FROM suppliers').all() as any[];
    for (const s of salesSuppliers) {
      if (s.name) knownSuppliers.push({ name: s.name, pattern: s.name.toLowerCase() });
    }
    const userMappings = db.prepare('SELECT supplier_pattern FROM demo_supplier_mappings').all() as any[];
    for (const m of userMappings) {
      if (m.supplier_pattern) knownSuppliers.push({ name: m.supplier_pattern, pattern: m.supplier_pattern.toLowerCase() });
    }
  } catch { /* ignore DB errors during parsing */ }

  // Sort by pattern length descending so longer/more specific names match first
  knownSuppliers.sort((a, b) => b.pattern.length - a.pattern.length);

  // Search the full text for each known supplier (skip very short patterns that cause false positives)
  for (const ks of knownSuppliers) {
    if (ks.pattern.length < 3) continue;
    // Use word boundary check to avoid partial matches (e.g. "gas" inside "gastronomie")
    const escaped = ks.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const wordBoundaryRegex = ks.pattern.length <= 4
      ? new RegExp(`\\b${escaped}\\b`, 'i')  // short patterns need strict word boundaries
      : new RegExp(escaped, 'i');              // longer patterns can be substring matches
    if (wordBoundaryRegex.test(textLower) && !isOwnCompany(ks.name)) {
      // Try to find the actual full name from the text (with legal suffix if present)
      const nameEscaped = ks.pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const fullNameMatch = text.match(new RegExp(`(${nameEscaped}[^\\n]{0,40}?)(?:\\n|$)`, 'i'));
      if (fullNameMatch) {
        let extracted = fullNameMatch[1].trim();
        // Trim trailing noise (numbers, punctuation, common labels)
        extracted = extracted.replace(/[\s]*[-–—:;,.]?\s*(?:€|EUR|BTW|VAT|TVA|\d{2}[\/.-]\d{2}[\/.-]\d{4}|BE\s?\d).*/i, '').trim();
        // Keep it reasonable length
        if (extracted.length > 80) extracted = extracted.substring(0, 80).trim();
        supplierName = extracted || ks.name;
      } else {
        supplierName = ks.name;
      }
      break;
    }
  }

  // 2. If no known supplier matched, try extracting company names with legal suffixes
  if (!supplierName) {
    const companyNames: string[] = [];
    const companyGlobalRegex = /(.{2,60}?)\s*\b(?:BV|NV|BVBA|SA\/NV|SRL|GmbH|B\.V\.|N\.V\.|S\.A\.|VOF|CV|CVBA|AG|Ltd|LLC|Inc)\b/gi;
    let cm;
    while ((cm = companyGlobalRegex.exec(text)) !== null) {
      const name = cm[0].trim();
      const cleaned = name.replace(/^[\d\s.,:;()\-]+/, '').trim();
      if (cleaned.length > 2) companyNames.push(cleaned);
    }
    for (const name of companyNames) {
      if (!isOwnCompany(name)) {
        supplierName = name;
        break;
      }
    }
  }

  // 3. Try "From" / "Van" / "Leverancier" label approach
  if (!supplierName) {
    const fromPatterns = [
      /(?:van|from|leverancier|supplier|fournisseur)[\s.:]+(.{3,80})/i,
    ];
    for (const pat of fromPatterns) {
      const m = text.match(pat);
      if (m && !isOwnCompany(m[1].trim())) {
        supplierName = m[1].split('\n')[0].trim();
        break;
      }
    }
  }

  // 4. Last resort: first non-trivial, non-own-company line
  if (!supplierName) {
    for (const line of lines.slice(0, 20)) {
      if (line.length < 3 || line.length > 100) continue;
      if (/^\d+[\/.\\-]/.test(line)) continue;
      if (/^(page|pagina|invoice|factu|credit|btw|tva|date|datum|total|amount|€|eur|debiteur|bestelling|bestel|order|iban|bic|rek)/i.test(line)) continue;
      if (/^\d+[,.]?\d*$/.test(line)) continue;
      if (isOwnCompany(line)) continue;
      supplierName = line;
      break;
    }
  }

  // ─── CURRENCY DETECTION ──────────────────────────────────────────────
  // Detect currency from explicit codes and symbols in the text
  let currency = 'EUR'; // default
  // Count occurrences of currency indicators near amount-related keywords
  const currencyContext = textLower;
  const usdCodeCount = (currencyContext.match(/\busd\b/g) || []).length;
  const gbpCodeCount = (currencyContext.match(/\bgbp\b/g) || []).length;
  const eurCodeCount = (currencyContext.match(/\beur\b/g) || []).length;
  // Symbol-based detection (less reliable, used as tiebreaker)
  const dollarCount = (text.match(/\$/g) || []).length;
  const poundCount = (text.match(/£/g) || []).length;
  const euroCount = (text.match(/€/g) || []).length;

  // Explicit currency codes take priority
  if (usdCodeCount > eurCodeCount && usdCodeCount > gbpCodeCount) {
    currency = 'USD';
  } else if (gbpCodeCount > eurCodeCount && gbpCodeCount > usdCodeCount) {
    currency = 'GBP';
  } else if (eurCodeCount === 0 && usdCodeCount === 0 && gbpCodeCount === 0) {
    // No explicit codes — fall back to symbols
    if (dollarCount > euroCount && dollarCount > poundCount) {
      currency = 'USD';
    } else if (poundCount > euroCount && poundCount > dollarCount) {
      currency = 'GBP';
    }
  }

  // ─── AMOUNT (excl. BTW/VAT) ─────────────────────────────────────────
  // European number regex fragment: handles "1.431,25" or "1,431.25" or "431,25"
  const eurNum = '([\\d]+(?:[.,]\\d{3})*[.,]\\d{2})';

  let amount = 0;
  let matchedInclVat = false;
  // Search from bottom of document — invoice totals are always near the end.
  // Reverse lines so the first regex match corresponds to the last occurrence in the original text.
  const reversedText = lines.slice().reverse().join('\n');

  // Currency-aware symbol group for amount patterns
  const curSym = '(?:€|\\$|£|EUR|USD|GBP)';

  const amountPatterns: { pattern: RegExp; inclVat?: boolean }[] = [
    // ── Commercial invoice patterns (Chinese/Asian suppliers) ──
    // "AMOUNT" column with currency-prefixed value: "AMOUNT USD31,200.00"
    { pattern: new RegExp(`\\bAMOUNT\\b.{0,20}?${curSym}\\s*${eurNum}`, 'i') },
    // TOTAL line with currency-prefixed amount (skip quantity info between): "TOTAL 24.000MTS USD31,200.00"
    { pattern: new RegExp(`(?:totaal|total|totale|montant)\\b.{0,60}?${curSym}\\s*${eurNum}`, 'i') },

    // ── European invoice patterns ──
    // "Te betalen" / "Te betalen bedrag" (Dutch: amount to pay — usually incl. BTW)
    { pattern: new RegExp(`(?:te\\s*betalen(?:\\s*bedrag)?|verschuldigd\\s*bedrag)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i'), inclVat: true },
    // "Totaalbedrag" (Dutch: grand total — usually incl. BTW)
    { pattern: new RegExp(`(?:totaalbedrag)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i'), inclVat: true },
    // "Totaal van de items" (Belgian/Dutch — excl. BTW)
    { pattern: new RegExp(`(?:totaal\\s*van\\s*de\\s*items|totaal\\s*van\\s*de\\s*artikelen)\\s*[:.]*\\s*${curSym}?\\s*${eurNum}`, 'i') },
    // Tax exclusive totals — "bedrag excl. btw" (with optional period after excl)
    { pattern: new RegExp(`(?:total\\s*(?:excl|hors|zonder|ex)\\.?\\s*(?:btw|tva|vat)?|subtotal|sous[\\s-]*total|netto\\s*bedrag|netto|taxable\\s*amount|maatstaf\\s*van\\s*heffing)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i') },
    { pattern: new RegExp(`(?:totaal\\s*(?:excl|exclusief|zonder)\\.?\\s*(?:btw|tva)?|bedrag\\s*excl\\.?\\s*(?:btw|tva)?)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i') },
    { pattern: new RegExp(`(?:total\\s*h\\.?t\\.?)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i') },
    // Totaal incl. BTW patterns — flagged so we can subtract VAT if available
    { pattern: new RegExp(`(?:totaal\\s*incl\\.?\\s*(?:btw|tva)?|total\\s*incl\\.?\\s*(?:btw|tva|vat)?)\\s*[:. ]*\\s*${curSym}?\\s*${eurNum}`, 'i'), inclVat: true },
    // Generic total (but NOT "totaal van factuur" which is incl. VAT)
    { pattern: new RegExp(`(?:totaal|total|totale|montant)\\s*[:.]*\\s*${curSym}?\\s*${eurNum}`, 'i') },
  ];
  for (const { pattern: pat, inclVat } of amountPatterns) {
    // Search reversed text so we find the LAST occurrence (closest to bottom of document)
    const m = reversedText.match(pat);
    if (m) {
      const parsed = parseEuropeanNumber(m[1]);
      if (parsed > 0 && !looksLikeDateNumber(m[1], parsed)) {
        amount = parsed;
        if (inclVat) matchedInclVat = true;
        break;
      }
    }
  }

  // Fallback: find currency-prefixed amounts, take the LAST reasonable one
  // (not the largest — the last one in the document is most likely the total)
  if (amount === 0) {
    let lastCurrencyAmount = 0;
    const currencyPattern = new RegExp(`${curSym}\\s*${eurNum}`, 'gi');
    let em;
    while ((em = currencyPattern.exec(text)) !== null) {
      const n = parseEuropeanNumber(em[1]);
      if (n > 1 && n <= 500000 && !looksLikeDateNumber(em[1], n)) {
        lastCurrencyAmount = n;
      }
    }
    if (lastCurrencyAmount > 0) {
      amount = lastCurrencyAmount;
    }
  }

  // Second fallback: look for the LAST reasonable European-format number with decimals
  if (amount === 0) {
    let lastAmount = 0;
    const numPattern = /([\d]+(?:[.,]\d{3})*[.,]\d{2})\b/g;
    let nm;
    while ((nm = numPattern.exec(text)) !== null) {
      const n = parseEuropeanNumber(nm[1]);
      if (n > 1 && n <= 500000 && !looksLikeDateNumber(nm[1], n)) {
        lastAmount = n;
      }
    }
    if (lastAmount > 0) {
      amount = lastAmount;
    }
  }

  // ─── SUPPLIER COUNTRY DETECTION ──────────────────────────────────────
  // Detect if supplier is Belgian from VAT number (BE0...) or address
  let supplierCountry = '';
  // Look for Belgian VAT number: BE0xxxxxxxxx or BE 0xxx.xxx.xxx
  const beVatMatch = text.match(/\bBE\s?0[\d.\s]{8,12}\b/);
  if (beVatMatch) {
    // Check this isn't OUR VAT number (TripleW is Belgian too)
    // If we find 2+ BE VAT numbers, supplier is likely Belgian
    // If we find 1, check if it's near supplier-related context vs customer
    const beVatAll = text.match(/\bBE\s?0[\d.\s]{8,12}\b/g) || [];
    if (beVatAll.length >= 2) {
      supplierCountry = 'BE'; // Both parties are Belgian
    } else {
      // Single BE VAT — could be ours or theirs. Check text context.
      // If supplier name or nearby text has Belgian indicators, mark as BE
      const hasNonBelgianIndicator = /\b(united kingdom|UK|germany|deutschland|france|nederland|netherlands|china|india|usa|ireland)\b/i.test(text);
      if (!hasNonBelgianIndicator) supplierCountry = 'BE';
    }
  }
  // Check for explicit country indicators if no VAT number found
  if (!supplierCountry) {
    if (/\b(United Kingdom|England|Scotland|Wales)\b/i.test(text)) supplierCountry = 'GB';
    else if (/\b(Deutschland|Germany)\b/i.test(text)) supplierCountry = 'DE';
    else if (/\b(Nederland|Netherlands|Pays-Bas)\b/i.test(text)) supplierCountry = 'NL';
    else if (/\b(France|République Française)\b/i.test(text)) supplierCountry = 'FR';
    else if (/\b(Ireland|Éire)\b/i.test(text)) supplierCountry = 'IE';
    else if (/\b(China|中国|P\.?R\.?\s*C)\b/i.test(text)) supplierCountry = 'CN';
    else if (/\b(India)\b/i.test(text)) supplierCountry = 'IN';
  }
  const isBelgianSupplier = supplierCountry === 'BE' || supplierCountry === '';
  // If no country detected and we found Belgian-specific keywords, assume Belgian
  if (!supplierCountry && /\b(btw|belgisch|belgi[eë]|bruxelles|brussel|antwerp|gent|liège)\b/i.test(text)) {
    supplierCountry = 'BE';
  }

  // ─── VAT/BTW AMOUNT ──────────────────────────────────────────────────
  let vatAmount = 0;
  const vatPatterns = [
    // "BTW 21,00%: EUR 300,56" or "BTW: EUR 300,56" or "BTW 21%: 300,56"
    new RegExp(`(?:btw|tva)\\s*(?:\\d+[.,]?\\d*\\s*%)?\\s*[:.]*\\s*(?:€|EUR)?\\s*${eurNum}`, 'i'),
    // "VAT Amount: 300.56" or "Tax amount: EUR 300,56"
    new RegExp(`(?:vat|tax|mwst)\\s*(?:amount|bedrag)?\\s*[:.]*\\s*(?:€|EUR)?\\s*${eurNum}`, 'i'),
    // "Vat Amount In GBP0.00" (Chemoxy-style)
    new RegExp(`(?:vat|btw|tva)\\s*(?:amount)?\\s*(?:in)?\\s*(?:€|EUR|GBP|USD)?\\s*${eurNum}`, 'i'),
  ];
  for (const pat of vatPatterns) {
    // Search reversed text to prefer the last (bottom-of-document) match
    const m = reversedText.match(pat);
    if (m) {
      const parsed = parseEuropeanNumber(m[1]);
      if (!looksLikeDateNumber(m[1], parsed)) {
        vatAmount = parsed;
        break;
      }
    }
  }

  // VAT sanity checks based on supplier country
  if (!isBelgianSupplier && vatAmount > 0) {
    // Non-Belgian suppliers typically don't charge VAT to a Belgian company
    // (intra-community supply / reverse charge). The parsed VAT is likely noise.
    console.log(`[pdf-parse] Non-Belgian supplier (${supplierCountry}) "${supplierName}" — zeroing parsed VAT ${vatAmount} (reverse charge expected)`);
    vatAmount = 0;
  }

  // For Belgian suppliers: if no VAT was parsed but amount > 0,
  // check if the "total incl. VAT" was used as amount (common for Belgian invoices)
  // Belgian standard VAT is 21%. If amount / 1.21 gives a clean-ish number, flag it.
  // We don't auto-correct — just log for awareness.
  if (isBelgianSupplier && vatAmount === 0 && amount > 0 && !matchedInclVat) {
    const possibleExcl = amount / 1.21;
    const possibleVat = amount - possibleExcl;
    // Check if "21%" appears in the text — strong indicator that VAT should be present
    if (/\b21\s*%/.test(text) || /\b21,00\s*%/.test(text)) {
      console.log(`[pdf-parse] Belgian supplier "${supplierName}" mentions 21% but no VAT parsed — amount=${amount}, possible VAT=${possibleVat.toFixed(2)}`);
    }
  }

  // Safety net: if we matched an "incl. VAT" pattern and have a VAT amount, subtract it
  if (matchedInclVat && vatAmount > 0 && vatAmount < amount) {
    amount = Math.round((amount - vatAmount) * 100) / 100;
  }

  // Plausibility guard: the highest EU standard VAT rate is 27% (Hungary);
  // Belgian standard is 21%. Anything above 30% of the net amount is almost
  // certainly a mis-parse (e.g. the parser latched onto the subtotal under
  // a "BTW" heading instead of the actual tax line). Zero it so the running
  // VAT totals aren't inflated.
  if (amount > 0 && vatAmount > amount * 0.30) {
    console.log(`[pdf-parse] Implausible VAT ${vatAmount} on amount ${amount} for "${supplierName}" — zeroing (likely mis-parse)`);
    vatAmount = 0;
  }

  console.log(`[pdf-parse] ${pdfFilename}: id="${invoiceId}" supplier="${supplierName}" country=${supplierCountry || '??'} date=${issueDate} amount=${amount} vat=${vatAmount} currency=${currency}`);

  return {
    invoiceId,
    issueDate,
    supplierName: supplierName || fileBaseName,
    amount,
    vatAmount,
    currency,
    supplierCountry,
    supplierVat: null as string | null,
    vatRate: amount > 0 ? Math.round((vatAmount / amount) * 10000) / 100 : null,
    parseSource: 'text' as 'xml' | 'ai' | 'text',
    parseWarnings: [] as string[],
    lineItems: [] as { description: string; amount: number }[],
    embeddedPdf: null as string | null,
    pdfFilename,
  };
}

// ═══════════════════════════════════════════════════════════════════════════════
// PDF READING — Claude first, the regex reader above as fallback and cross-check
// ═══════════════════════════════════════════════════════════════════════════════

const BASE_DEMO_CATEGORIES = ['Salaries', 'Cars', 'Overhead', 'Consumables', 'Materials', 'Utilities and Maintenance', 'Feedstock', 'Subcontractors and Consultants', 'Regulatory', 'Equipment', 'Couriers', 'Other'];
const BASE_SALES_CATEGORIES = ['Raw Materials', 'Logistics', 'Blenders', 'Shipping', 'Other'];

export function invoiceCategories(): { demo: string[]; sales: string[] } {
  const custom = db.prepare('SELECT name, domain FROM demo_custom_categories').all() as any[];
  return {
    demo: [...new Set([...BASE_DEMO_CATEGORIES, ...custom.filter(c => c.domain === 'demo').map(c => c.name)])],
    sales: [...new Set([...BASE_SALES_CATEGORIES, ...custom.filter(c => c.domain === 'sales').map(c => c.name)])],
  };
}

/** Parsed invoice in the shape the upload endpoints use, from Claude's reading. */
function fromExtraction(x: InvoiceExtraction, textResult: Awaited<ReturnType<typeof parsePDFInvoice>>) {
  const check = checkAmounts({
    net: x.net_amount, vat: x.vat_amount, total: x.total_amount,
    vatLines: x.vat_lines, country: x.supplier_country, reverseCharge: x.reverse_charge,
  });
  const warnings = [...check.warnings];
  if (!x.is_invoice) warnings.push('not_an_invoice');
  // Log when the text reader saw a different net — not a review flag, the text
  // reader is the less reliable of the two
  if (textResult.amount > 0 && check.net > 0 && Math.abs(textResult.amount - check.net) > Math.max(1, check.net * 0.01)) {
    console.log(`[invoice-reader] ${textResult.pdfFilename}: text reader net ${textResult.amount} vs Claude ${check.net}`);
  }
  const sign = x.is_credit_note ? -1 : 1;
  const supplierName = x.supplier_name && !isOwnCompany(x.supplier_name) ? x.supplier_name : textResult.supplierName;
  return {
    ...textResult,
    // Keep a filename-derived ID only when Claude found no invoice number
    invoiceId: x.invoice_number || textResult.invoiceId,
    issueDate: x.issue_date || textResult.issueDate,
    supplierName,
    amount: sign * check.net,
    vatAmount: sign * check.vat,
    currency: x.currency || textResult.currency,
    supplierCountry: x.supplier_country || textResult.supplierCountry,
    supplierVat: x.supplier_vat_number,
    vatRate: check.vatRate,
    parseSource: 'ai' as 'xml' | 'ai' | 'text',
    parseWarnings: warnings,
    lineItems: x.description ? [{ description: x.description, amount: sign * check.net }] : textResult.lineItems,
  };
}

type ReadInvoice = Awaited<ReturnType<typeof parsePDFInvoice>> & {
  /** Why the basic reader was used: 'credit' | 'not_configured' | 'error' | 'unreadable' */
  aiProblem?: string;
  aiMatch?: string | null;
  suggestedDomain?: 'demo' | 'sales' | null;
  suggestedCategory?: string | null;
};

// After "credit used up", skip AI for a few minutes instead of failing on every file of the ZIP
let creditOutUntil = 0;

// Uploads are read by Sonnet from the PDF (lib/supplierInvoiceReader.ts). There is no
// free "confirmed by the text" shortcut any more: in testing it passed invoices whose
// figures were wrong (a VAT of 0 matching other numbers printed on the page).
async function readPdfInvoice(buf: Buffer, fileName: string, fileHash: string, _index: SupplierIndex, force = false): Promise<ReadInvoice> {
  const textResult = await parsePDFInvoice(buf, fileName);
  let x: InvoiceExtraction | null = null;
  let aiProblem: string | undefined;
  // A saved PDF / e-invoice reading needs no AI, credit or not (a Haiku text reading is read again)
  const saved = force ? null : cachedInvoiceExtraction(fileHash);
  if (saved && saved.read_by !== 'haiku-text') x = saved;
  if (x) { /* saved reading */ }
  else if (Date.now() < creditOutUntil) aiProblem = 'credit';
  else {
    try {
      x = await readSupplierInvoice({ fileHash, file: buf, categories: invoiceCategories(), force });
    } catch (err: any) {
      aiProblem = err instanceof AiBudgetError ? 'limit' : isCreditError(err) ? 'credit' : 'error';
      if (aiProblem === 'credit') creditOutUntil = Date.now() + 5 * 60_000;
      console.warn(`[invoice-reader] Claude read failed for ${fileName}, using text reader:`, err?.message || err);
    }
  }
  // Currency: Chinese suppliers invoice in USD; a code glued to the figures in the text counts
  const { text } = await pdfText(buf);
  const settleCurrency = <T extends { currency: string; supplierName: string; supplierCountry?: string | null; supplierVat?: string | null; parseWarnings: string[] }>(inv: T, read: string | null): T => {
    const chinese = isChineseSupplier({ country: inv.supplierCountry, vat: inv.supplierVat, name: inv.supplierName, text });
    const d = decideCurrency(read, text, chinese);
    if (d.currency !== (inv.currency || '').toUpperCase()) console.log(`[invoice-reader] ${fileName}: currency ${inv.currency || '-'} → ${d.currency} (${d.note})`);
    return { ...inv, currency: d.currency, parseWarnings: d.note ? [...inv.parseWarnings, d.note] : inv.parseWarnings };
  };
  if (!x) {
    // Basic reader only — make sure the user sees that
    aiProblem = aiProblem || (invoiceReaderConfigured() ? 'unreadable' : 'not_configured');
    // The basic reader falls back to EUR: only another currency it found counts as read
    const basic = settleCurrency(textResult, (textResult.currency || 'EUR').toUpperCase() === 'EUR' ? null : textResult.currency);
    return { ...basic, parseWarnings: [...basic.parseWarnings, 'ai_unavailable'], aiProblem };
  }
  const inv = settleCurrency(fromExtraction(x, textResult), x.currency);
  console.log(`[invoice-reader] ${fileName}: id="${inv.invoiceId}" supplier="${inv.supplierName}" vat_no=${inv.supplierVat || '-'} country=${inv.supplierCountry || '??'} net=${inv.amount} vat=${inv.vatAmount} ${inv.currency} warnings=${inv.parseWarnings.join(',') || '-'}`);
  return {
    ...inv,
    aiMatch: x.matched_known_supplier,
    suggestedDomain: x.suggested_domain,
    suggestedCategory: x.suggested_category,
  };
}

/** Run `fn` over `items`, at most `limit` at a time, keeping order. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  }));
  return out;
}

// ═══════════════════════════════════════════════════════════════════════════════
// UPLOAD ZIP — shared endpoint, classifies into demo/sales domains
// ═══════════════════════════════════════════════════════════════════════════════

// ═══════════════════════════════════════════════════════════════════════════════
// DUPLICATES ON UPLOAD — one rule set for ZIP, single upload and import
//   same_file        identical bytes already stored                       → skip
//   same_number      same invoice number (as stored or as printed on the
//                    PDF, ignoring spacing / leading zeros) from the same
//                    supplier (VAT no. or name), amount or invoice date   → skip
//   same_amount_date same supplier + amount + date, a number missing on
//                    one side                                             → review (pre-skipped)
// Same supplier with two different invoice numbers is never a duplicate.
// ═══════════════════════════════════════════════════════════════════════════════

/** Invoice number usable for matching: compact, has a digit, not a bare word. */
function dupNumber(v: unknown): string | null {
  const c = compactId(typeof v === 'string' ? v : '');
  return c.length >= 3 && /\d/.test(c) ? c : null;
}

interface DupRow {
  id: number; invoice_id: string; supplier: string; amount: number; issue_date: string; domain: string;
  pdf_filename: string | null; xml_filename: string | null;
  nums: string[]; vats: string[]; names: string[];
  /** Number read off the document itself (AI / e-invoice / text-confirmed), not e.g. a file name */
  readNums: string[];
}
interface DupIndex { rows: DupRow[]; byHash: Map<string, DupRow>; byNum: Map<string, DupRow[]> }

function buildDuplicateIndex(): DupIndex {
  const raw = db.prepare(`
    SELECT i.id, i.invoice_id, i.supplier, i.amount, i.issue_date, i.domain, i.pdf_filename, i.xml_filename, i.supplier_vat,
      COALESCE(i.file_hash, t.file_hash) as file_hash
    FROM demo_invoices i LEFT JOIN invoice_triage t ON t.invoice_id = i.id
    WHERE COALESCE(i.parse_source, '') != 'salary_excel'
  `).all() as any[];
  const aliases = db.prepare('SELECT supplier_pattern, display_name FROM demo_supplier_mappings').all() as any[];
  const idx: DupIndex = { rows: [], byHash: new Map(), byNum: new Map() };
  for (const r of raw) {
    const x = cachedInvoiceExtraction(r.file_hash);
    const names = [r.supplier, x?.supplier_name].filter(Boolean) as string[];
    // a renamed supplier also answers to its original spelling
    for (const a of aliases) if (a.display_name && names.some(n => sameSupplier(n, a.display_name))) names.push(a.supplier_pattern);
    const row: DupRow = {
      id: r.id, invoice_id: r.invoice_id, supplier: r.supplier, amount: r.amount, issue_date: r.issue_date, domain: r.domain,
      pdf_filename: r.pdf_filename, xml_filename: r.xml_filename,
      nums: [...new Set([dupNumber(r.invoice_id), dupNumber(x?.invoice_number)].filter(Boolean) as string[])],
      readNums: [dupNumber(x?.invoice_number)].filter(Boolean) as string[],
      vats: [...new Set([normalizeVat(r.supplier_vat), normalizeVat(x?.supplier_vat_number)].filter(Boolean) as string[])],
      names,
    };
    idx.rows.push(row);
    if (r.file_hash) idx.byHash.set(r.file_hash, row);
    for (const n of row.nums) idx.byNum.set(n, [...(idx.byNum.get(n) || []), row]);
  }
  return idx;
}

interface DupCandidate {
  fileHash?: string | null; invoiceId?: string | null; supplierName?: string | null; readName?: string | null;
  supplierVat?: string | null; amount?: number; issueDate?: string | null;
  /** The invoice number was read off the document (not taken from the file name) */
  numberReliable?: boolean;
}

function sameSeller(row: DupRow, inv: DupCandidate): boolean {
  const vat = normalizeVat(inv.supplierVat);
  if (vat && row.vats.includes(vat)) return true;
  if (vat && row.vats.length > 0) return false; // both have VAT numbers and they differ
  const names = [inv.supplierName, inv.readName].filter(Boolean) as string[];
  return names.some(n => row.names.some(m => sameSupplier(n, m)));
}

function findDuplicate(idx: DupIndex, inv: DupCandidate): { kind: 'same_file' | 'same_number' | 'same_amount_date'; row: DupRow } | null {
  if (inv.fileHash) {
    const hit = idx.byHash.get(inv.fileHash);
    if (hit) return { kind: 'same_file', row: hit };
  }
  const amount = Math.abs(inv.amount || 0);
  const num = dupNumber(inv.invoiceId);
  if (num) {
    for (const row of idx.byNum.get(num) || []) {
      // Same number plus the same supplier, amount or invoice date — the last one also
      // holds when a poor reading got the supplier and amount wrong
      if (sameSeller(row, inv)
        || (amount > 0 && Math.abs(Math.abs(row.amount) - amount) < 0.02)
        || (!!inv.issueDate && row.issue_date === inv.issueDate)) return { kind: 'same_number', row };
    }
  }
  if (amount > 0 && inv.issueDate) {
    for (const row of idx.rows) {
      if (row.issue_date !== inv.issueDate || Math.abs(Math.abs(row.amount) - amount) >= 0.02) continue;
      if (!sameSeller(row, inv)) continue;
      // Both numbers read off the documents and they differ → two separate invoices
      if (num && inv.numberReliable && row.readNums.length > 0 && !row.nums.includes(num)) continue;
      return { kind: 'same_amount_date', row };
    }
  }
  return null;
}

/** Add an accepted invoice to the index, so later ones in the same upload match it too. */
function addToDuplicateIndex(idx: DupIndex, inv: DupCandidate & { invoiceId?: string | null }): void {
  const row: DupRow = {
    id: -1, invoice_id: inv.invoiceId || '', supplier: inv.supplierName || '', amount: inv.amount || 0, issue_date: inv.issueDate || '',
    domain: '', pdf_filename: null, xml_filename: null,
    nums: [dupNumber(inv.invoiceId)].filter(Boolean) as string[],
    readNums: inv.numberReliable ? [dupNumber(inv.invoiceId)].filter(Boolean) as string[] : [],
    vats: [normalizeVat(inv.supplierVat)].filter(Boolean) as string[],
    names: [inv.supplierName, inv.readName].filter(Boolean) as string[],
  };
  idx.rows.push(row);
  if (inv.fileHash) idx.byHash.set(inv.fileHash, row);
  for (const n of row.nums) idx.byNum.set(n, [...(idx.byNum.get(n) || []), row]);
}

router.post('/upload-zip', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }

    const filename = req.file.originalname || 'upload.zip';
    const zip = await JSZip.loadAsync(req.file.buffer);
    const xmlFiles: { name: string; content: string; hash: string }[] = [];
    const pdfFiles: Map<string, Buffer> = new Map();
    const pdfHashes: Map<string, string> = new Map(); // pdfKey → sha256 of the PDF bytes
    const allFileNames: string[] = [];

    for (const [name, entry] of Object.entries(zip.files)) {
      if (entry.dir) continue;
      allFileNames.push(name);
      const lower = name.toLowerCase();
      if (lower.endsWith('.xml')) {
        const buf = await entry.async('nodebuffer');
        xmlFiles.push({ name, content: buf.toString('utf-8'), hash: sha256(buf) });
      } else if (lower.endsWith('.pdf')) {
        const buf = await entry.async('nodebuffer');
        const pdfKey = (name.replace(/\.pdf$/i, '').split('/').pop() || '').trim().toLowerCase();
        const key = pdfKey || `__blank_pdf_${pdfFiles.size}`;
        pdfFiles.set(key, buf);
        pdfHashes.set(key, sha256(buf));
      }
    }

    console.log(`[upload-zip] ZIP "${filename}" contains ${allFileNames.length} files:`, allFileNames.slice(0, 30));

    // If no XML files found, check if there are files with UBL content but different extensions
    if (xmlFiles.length === 0) {
      // Try to detect XML content in non-.xml files (some systems use different extensions)
      for (const [name, entry] of Object.entries(zip.files)) {
        if (entry.dir) continue;
        const lower = name.toLowerCase();
        if (lower.endsWith('.xml')) continue; // already processed
        if (lower.endsWith('.pdf') || lower.endsWith('.jpg') || lower.endsWith('.png')) continue;
        try {
          const buf = await entry.async('nodebuffer');
          const content = buf.toString('utf-8');
          if (content.trim().startsWith('<?xml') || content.includes('<Invoice') || content.includes('<CreditNote')) {
            xmlFiles.push({ name, content, hash: sha256(buf) });
          }
        } catch { /* binary file, skip */ }
      }
    }

    // Parse all invoices — track every file's fate
    const parsed: any[] = [];
    const failedFiles: { name: string; type: string; reason: string }[] = [];

    // Process XML files (UBL/PEPPOL)
    for (const xml of xmlFiles) {
      const inv = parseUBLInvoice(xml.content);
      if (!inv) {
        failedFiles.push({ name: xml.name, type: 'xml', reason: 'Failed to parse XML structure (not valid UBL/PEPPOL)' });
        console.warn(`[upload-zip] XML parse failed — skipped: ${xml.name}`);
        continue;
      }
      const xmlBaseName = (xml.name.replace(/\.xml$/i, '').split('/').pop() || '').trim();
      const pairedPdf = pdfFiles.get(xmlBaseName.toLowerCase());
      const pairedPdfHash = pdfHashes.get(xmlBaseName.toLowerCase());
      // The e-invoice data is the reading: saved so the full check never pays AI to re-read its PDF
      rememberUblReading(pairedPdfHash || xml.hash, inv);
      parsed.push({
        ...inv,
        xmlFilename: xml.name,
        embeddedPdf: inv.embeddedPdf || (pairedPdf ? pairedPdf.toString('base64') : null),
        pdfFilename: inv.pdfFilename || (pairedPdf ? xmlBaseName + '.pdf' : null),
        // Hash the artifact users actually re-upload — prefer the PDF, fall back to the XML.
        fileHash: pairedPdfHash || xml.hash,
      });
    }

    // Process PDF files that weren't paired with XML files
    const pairedPdfNames = new Set<string>();
    for (const xml of xmlFiles) {
      const xmlBaseName = (xml.name.replace(/\.xml$/i, '').split('/').pop() || '').trim().toLowerCase();
      if (pdfFiles.has(xmlBaseName)) pairedPdfNames.add(xmlBaseName);
    }

    // Parse standalone PDFs (not paired with XML) — Claude reads them, a few at a time
    const supplierIndex = buildSupplierIndex();
    const standalonePdfs = Object.entries(zip.files).filter(([name, entry]) => {
      if (entry.dir || !name.toLowerCase().endsWith('.pdf')) return false;
      const pdfBaseName = (name.replace(/\.pdf$/i, '').split('/').pop() || '').trim().toLowerCase();
      return !pairedPdfNames.has(pdfBaseName); // paired ones come from their XML
    });
    const pdfResults = await mapLimit(standalonePdfs, 4, async ([name, entry]) => {
      try {
        const pdfBuffer = await entry.async('nodebuffer');
        const fileHash = sha256(pdfBuffer);
        const inv = await readPdfInvoice(pdfBuffer, name, fileHash, supplierIndex);
        return { name, inv, pdfBuffer, fileHash };
      } catch (err: any) {
        console.error(`[upload-zip] Failed to parse PDF ${name}:`, err);
        return { name, error: err?.message || 'Exception during PDF parsing' };
      }
    });
    for (const r of pdfResults) {
      if (!('inv' in r) || !r.inv) {
        failedFiles.push({ name: r.name, type: 'pdf', reason: (r as any).error || 'PDF parser returned no data' });
        continue;
      }
      parsed.push({
        ...r.inv,
        xmlFilename: null,
        embeddedPdf: r.pdfBuffer!.toString('base64'),
        pdfFilename: r.name,
        fileHash: r.fileHash,
      });
    }

    if (failedFiles.length > 0) {
      console.warn(`[upload-zip] ${failedFiles.length} file(s) failed to parse:`, failedFiles.map(f => f.name));
    }

    if (parsed.length === 0) {
      const extensions = [...new Set(allFileNames.map(f => f.split('.').pop()?.toLowerCase() || 'unknown'))];
      res.status(400).json({ error: `No valid invoices found in the ZIP. Found ${allFileNames.length} file(s) with extensions: ${extensions.join(', ')}.` });
      return;
    }

    // --- Deduplicate within the ZIP itself (same rules as against the stored invoices) ---
    // Sure duplicates (same file / same number from the same supplier — e.g. an XML and its
    // PDF) are dropped; same supplier + amount + date with a number missing is flagged.
    const zipIndex: DupIndex = { rows: [], byHash: new Map(), byNum: new Map() };
    const deduped: typeof parsed = [];
    let inZipDuplicateCount = 0;
    for (const inv of parsed) {
      const cand = { fileHash: inv.fileHash, invoiceId: inv.invoiceId, supplierName: inv.supplierName, supplierVat: inv.supplierVat, amount: inv.amount, issueDate: inv.issueDate,
        numberReliable: !(inv.parseWarnings || []).includes('ai_unavailable') };
      const dup = findDuplicate(zipIndex, cand);
      if (dup && dup.kind !== 'same_amount_date') {
        console.log(`[upload-zip] In-ZIP duplicate (${dup.kind}): "${inv.supplierName}" ${inv.invoiceId}`);
        inZipDuplicateCount++;
        continue;
      }
      if (dup) {
        inv.duplicateWarning = true;
        inv.zipDuplicateOf = { invoiceId: dup.row.invoice_id, supplier: dup.row.supplier, date: dup.row.issue_date, amount: dup.row.amount, inThisZip: true };
      }
      addToDuplicateIndex(zipIndex, cand);
      deduped.push(inv);
    }
    if (inZipDuplicateCount > 0) {
      console.log(`[upload-zip] Removed ${inZipDuplicateCount} duplicate(s) within the ZIP`);
    }

    // Infer month
    const monthCounts: Record<string, number> = {};
    for (const inv of deduped) {
      if (inv.issueDate) {
        const m = inv.issueDate.substring(0, 7);
        monthCounts[m] = (monthCounts[m] || 0) + 1;
      }
    }
    const inferredMonth = Object.entries(monthCounts).sort((a, b) => b[1] - a[1])[0]?.[0]
      || todayISO().slice(0, 7);

    // Classify each invoice into domain + category
    const classified = deduped.map(inv => {
      const match = classifySupplier(inv.supplierName, { vat: inv.supplierVat, aiMatch: inv.aiMatch, index: supplierIndex });
      return {
        ...inv,
        // Store the existing supplier's name when matched (renamed / differently spelled)
        supplierName: match?.displayName || inv.supplierName,
        readName: inv.supplierName,
        domain: match?.domain || null,
        category: match?.category || null,
        matchedBy: match?.matchedBy || null,
        isAcerta: isAcerta(inv.supplierName),
      };
    });

    // Find unknown suppliers (no domain match), excluding own-company names
    // Include embeddedPdf + lineItems so client can show a preview
    const unknownSuppliers = classified
      .filter(inv => !inv.domain && !isOwnCompany(inv.supplierName))
      .map(inv => ({
        supplier: inv.supplierName,
        amount: inv.amount,
        vatAmount: inv.vatAmount || 0,
        date: inv.issueDate,
        invoiceId: inv.invoiceId,
        currency: inv.currency,
        lineItems: inv.lineItems,
        embeddedPdf: inv.embeddedPdf || null,
        supplierVat: inv.supplierVat || null,
        // Claude's guess, to pre-fill the review
        suggestedDomain: inv.suggestedDomain || null,
        suggestedCategory: inv.suggestedCategory || null,
      }));
    // Show ALL unknown invoices (not just unique-per-supplier) so user reviews each one
    const uniqueUnknowns = [...new Map(unknownSuppliers.map(u => [u.invoiceId, u])).values()];

    // --- Duplicates against the stored invoices ---
    const dupIndex = buildDuplicateIndex();
    const fileHashDuplicates: { newFilename: string; invoiceId: string; existing: any }[] = [];
    const duplicates: any[] = [];
    const sureDuplicate = new Set<any>();               // skipped
    const possibleDuplicate = new Map<any, any>();      // reviewed, pre-skipped
    for (const inv of classified) {
      const dup = findDuplicate(dupIndex, { fileHash: inv.fileHash, invoiceId: inv.invoiceId, supplierName: inv.supplierName, readName: inv.readName, supplierVat: inv.supplierVat, amount: inv.amount, issueDate: inv.issueDate,
        numberReliable: !(inv.parseWarnings || []).includes('ai_unavailable') });
      if (!dup) continue;
      const existing = { invoiceId: dup.row.invoice_id, supplier: dup.row.supplier, date: dup.row.issue_date, amount: dup.row.amount, domain: dup.row.domain, filename: dup.row.pdf_filename || dup.row.xml_filename };
      if (dup.kind === 'same_file') {
        fileHashDuplicates.push({ newFilename: inv.pdfFilename || inv.xmlFilename || '(unknown)', invoiceId: inv.invoiceId, existing });
        sureDuplicate.add(inv);
      } else if (dup.kind === 'same_number') {
        duplicates.push({ new: { invoiceId: inv.invoiceId, supplier: inv.supplierName, date: inv.issueDate, amount: inv.amount }, existing, reason: 'same_number' });
        sureDuplicate.add(inv);
      } else {
        possibleDuplicate.set(inv, existing);
      }
    }

    // Check if month already exists in either domain
    const existingDemoBatch = db.prepare("SELECT id, filename FROM demo_upload_batches WHERE month = ? AND domain = 'demo'").get(inferredMonth) as any;
    const existingSalesBatch = db.prepare("SELECT id, filename FROM demo_upload_batches WHERE month = ? AND domain = 'sales'").get(inferredMonth) as any;

    // Detect category conflicts: supplier already exists in DB with a different category
    const existingSupplierCategories = db.prepare(
      'SELECT supplier, category, domain, COUNT(*) as cnt FROM demo_invoices GROUP BY supplier, category, domain'
    ).all() as { supplier: string; category: string; domain: string; cnt: number }[];
    const supplierCatMap = new Map<string, { category: string; domain: string; cnt: number }[]>();
    for (const row of existingSupplierCategories) {
      const key = row.supplier.toLowerCase();
      if (!supplierCatMap.has(key)) supplierCatMap.set(key, []);
      supplierCatMap.get(key)!.push(row);
    }
    const categoryConflicts: { supplier: string; newCategory: string; newDomain: string; existingCategories: { category: string; domain: string; count: number }[] }[] = [];
    for (const inv of classified) {
      if (!inv.category || !inv.domain) continue;
      const existing = supplierCatMap.get(inv.supplierName.toLowerCase());
      if (!existing) continue;
      const hasConflict = existing.some(e => e.category !== inv.category || e.domain !== inv.domain);
      if (hasConflict && !categoryConflicts.some(c => c.supplier.toLowerCase() === inv.supplierName.toLowerCase())) {
        categoryConflicts.push({
          supplier: inv.supplierName,
          newCategory: inv.category,
          newDomain: inv.domain,
          existingCategories: existing.map(e => ({ category: e.category, domain: e.domain, count: e.cnt })),
        });
      }
    }

    // Separate own-company invoices so we can report them to the user
    const ownCompanyInvoices = classified.filter(inv => isOwnCompany(inv.supplierName));

    // Sure duplicates are skipped (reported in the toast); possible ones go to the review
    const newInvoices = classified.filter((inv: any) => !sureDuplicate.has(inv));

    // Flag invoices that need user attention (amount=0, fallback date, unknown supplier, own-company, bad dates)
    const today = todayISO();
    const currentYear = new Date().getFullYear();
    const warnings: { invoiceId: string; supplier: string; issues: string[]; duplicateOf?: any }[] = [];
    for (const inv of newInvoices) {
      const issues: string[] = [];
      const dupOf = possibleDuplicate.get(inv) || inv.zipDuplicateOf;
      if (dupOf) issues.push('possible_duplicate');
      if (isOwnCompany(inv.supplierName)) issues.push('own_company');
      if (inv.amount === 0) issues.push('amount_zero');
      if (!inv.issueDate || inv.issueDate === today) issues.push('date_uncertain');
      // Date sanity checks
      if (inv.issueDate && inv.issueDate !== today) {
        const invoiceDate = new Date(inv.issueDate);
        const invoiceYear = invoiceDate.getFullYear();
        if (inv.issueDate > today) issues.push('date_future');
        if (invoiceYear < 2020 || invoiceYear > currentYear + 1) issues.push('date_illogical');
      }
      const pdfBase = typeof inv.pdfFilename === 'string' ? inv.pdfFilename.replace(/\.pdf$/i, '').split('/').pop() : null;
      if (inv.supplierName === 'Unknown' || inv.supplierName === pdfBase) {
        issues.push('supplier_uncertain');
      }
      for (const w of inv.parseWarnings || []) issues.push(w);
      if (issues.length > 0) {
        warnings.push({ invoiceId: inv.invoiceId, supplier: inv.supplierName, issues, ...(dupOf ? { duplicateOf: dupOf } : {}) });
      }
    }

    // Reconciliation counts
    const xmlOnlyCount = parsed.filter(inv => inv.xmlFilename && !inv.embeddedPdf).length;
    const pdfOnlyCount = parsed.filter(inv => !inv.xmlFilename && inv.embeddedPdf).length;
    const pairedCount = parsed.filter(inv => inv.xmlFilename && inv.embeddedPdf).length;
    const existingDbCount = (db.prepare('SELECT COUNT(*) as cnt FROM demo_invoices').get() as any).cnt;

    console.log(`[upload-zip] Summary: ${allFileNames.length} files (${xmlFiles.length} XML + ${pdfFiles.size} PDF, ${failedFiles.length} failed) → ${parsed.length} parsed (${pairedCount} paired, ${xmlOnlyCount} XML-only, ${pdfOnlyCount} PDF-only) → ${deduped.length} after in-ZIP dedup → ${newInvoices.length} new (${duplicates.length} DB duplicates skipped, ${inZipDuplicateCount} in-ZIP duplicates, ${ownCompanyInvoices.length} own-company, ${warnings.length} with warnings). DB has ${existingDbCount} invoices.`);

    res.json({
      parsed: newInvoices.map(inv => ({
        invoiceId: inv.invoiceId,
        issueDate: inv.issueDate,
        supplier: inv.supplierName,
        domain: inv.domain,
        category: inv.category,
        amount: inv.amount,
        vatAmount: inv.vatAmount || 0,
        currency: inv.currency,
        supplierVat: inv.supplierVat || null,
        supplierCountry: inv.supplierCountry || null,
        vatRate: inv.vatRate ?? null,
        parseSource: inv.parseSource || null,
        parseWarnings: inv.parseWarnings || [],
        matchedBy: inv.matchedBy || null,
        readName: inv.readName,
        lineItems: inv.lineItems,
        xmlFilename: inv.xmlFilename,
        hasPdf: !!inv.embeddedPdf,
        isAcerta: inv.isAcerta,
      })),
      inferredMonth,
      unknownSuppliers: uniqueUnknowns,
      duplicates,
      duplicatesSkipped: duplicates.length,
      fileHashDuplicates,
      fileHashDuplicatesSkipped: fileHashDuplicates.length,
      inZipDuplicatesRemoved: inZipDuplicateCount,
      totalParsed: parsed.length,
      existingDemoBatch: existingDemoBatch ? { id: existingDemoBatch.id, filename: existingDemoBatch.filename } : null,
      existingSalesBatch: existingSalesBatch ? { id: existingSalesBatch.id, filename: existingSalesBatch.filename } : null,
      filename,
      ownCompanyExcluded: ownCompanyInvoices.map(inv => ({
        invoiceId: inv.invoiceId,
        supplier: inv.supplierName,
        amount: inv.amount,
        date: inv.issueDate,
      })),
      categoryConflicts,
      warnings,
      aiUnavailable: (() => {
        const hit = parsed.filter((p: any) => p.aiProblem);
        if (hit.length === 0) return null;
        const order = ['credit', 'limit', 'not_configured', 'error', 'unreadable'];
        const reason = order.find(r => hit.some((p: any) => p.aiProblem === r)) || 'error';
        return { count: hit.length, reason };
      })(),
      // Reconciliation data
      reconciliation: {
        totalFilesInZip: allFileNames.length,
        xmlFiles: xmlFiles.length,
        pdfFiles: pdfFiles.size,
        totalParsed: parsed.length,
        pairedXmlPdf: pairedCount,
        xmlOnly: xmlOnlyCount,
        pdfOnly: pdfOnlyCount,
        inZipDuplicatesRemoved: inZipDuplicateCount,
        dbDuplicatesSkipped: duplicates.length,
        ownCompanyExcluded: ownCompanyInvoices.length,
        warningsCount: warnings.length,
        failedToParse: failedFiles.length,
        failedFiles: failedFiles,
        readyToImport: newInvoices.length,
        existingDbTotal: existingDbCount,
      },
      _fullData: newInvoices.map(inv => ({
        invoiceId: inv.invoiceId,
        issueDate: inv.issueDate,
        supplier: inv.supplierName,
        domain: inv.domain,
        category: inv.category,
        amount: inv.amount,
        vatAmount: inv.vatAmount || 0,
        currency: inv.currency,
        supplierVat: inv.supplierVat || null,
        supplierCountry: inv.supplierCountry || null,
        vatRate: inv.vatRate ?? null,
        parseSource: inv.parseSource || null,
        parseWarnings: inv.parseWarnings || [],
        matchedBy: inv.matchedBy || null,
        readName: inv.readName,
        lineItems: JSON.stringify(inv.lineItems),
        embeddedPdf: inv.embeddedPdf,
        pdfFilename: inv.pdfFilename,
        xmlFilename: inv.xmlFilename,
        isAcerta: inv.isAcerta,
        fileHash: inv.fileHash || null,
      })),
    });
  } catch (err: any) {
    console.error('[expense-upload] upload-zip error:', err);
    res.status(500).json({ error: 'Failed to process ZIP file: ' + (err.message || '') });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// CONFIRM IMPORT — creates batches per domain
// ═══════════════════════════════════════════════════════════════════════════════

/** VAT rate in % for storage: the reader's rate unless the amounts were edited since. */
function invoiceVatRate(amount: number, vat: number, readRate?: number | null): number | null {
  if (!amount) return null;
  const eff = Math.round(((vat || 0) / amount) * 10000) / 100;
  return readRate != null && Math.abs(readRate - eff) < 0.3 ? readRate : eff;
}

function warningsText(w: unknown): string | null {
  return Array.isArray(w) && w.length ? w.join(',') : null;
}

router.post('/confirm-import', async (req: Request, res: Response) => {
  try {
    const {
      invoices,
      month,
      filename,
      categoryOverrides,   // { supplier: { domain, category } }
      domainOverrides,     // { supplier: domain } — for unknowns
      nameOverrides,       // { originalName: correctedName } — renamed suppliers
      rememberSuppliers,   // string[] of supplier names to persist
      skipInvoiceIds,
      replaceDemoMonth,
      replaceSalesMonth,
      note,
    } = req.body;

    if (!invoices || !month || !filename) {
      res.status(400).json({ error: 'invoices, month, and filename required' });
      return;
    }

    const userId = (req as any).user?.userId;
    const userRow = userId ? db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) as any : null;
    const uploadedByName = userRow?.display_name || 'Unknown';
    const skipSet = new Set(skipInvoiceIds || []);

    // Pre-fetch FX rates for all non-EUR invoices (transaction callback is sync).
    const fxMap = new Map<string, { fx_rate: number | null; eur_amount: number | null; vat_eur_amount: number | null }>();
    for (const inv of invoices as any[]) {
      const cur = (inv.currency || 'EUR').toUpperCase();
      if (cur === 'EUR') continue;
      const key = `${cur}|${inv.issueDate}|${inv.amount}|${inv.vatAmount || 0}`;
      if (fxMap.has(key)) continue;
      fxMap.set(key, await computeFxFields(inv.amount, inv.vatAmount || 0, cur, inv.issueDate));
    }

    const doImport = db.transaction(() => {
      // If replacing, delete existing batches
      if (replaceDemoMonth) {
        const old = db.prepare("SELECT id FROM demo_upload_batches WHERE month = ? AND domain = 'demo'").get(month) as any;
        if (old) {
          archiveDemoInvoices('batch_id = ?', [old.id]);
          db.prepare('DELETE FROM demo_invoices WHERE batch_id = ?').run(old.id);
          db.prepare('DELETE FROM demo_upload_batches WHERE id = ?').run(old.id);
        }
      }
      if (replaceSalesMonth) {
        const old = db.prepare("SELECT id FROM demo_upload_batches WHERE month = ? AND domain = 'sales'").get(month) as any;
        if (old) {
          archiveDemoInvoices('batch_id = ?', [old.id]);
          db.prepare('DELETE FROM demo_invoices WHERE batch_id = ?').run(old.id);
          db.prepare('DELETE FROM demo_upload_batches WHERE id = ?').run(old.id);
        }
      }

      // Save remembered supplier mappings (with optional display_name for renamed suppliers)
      if (rememberSuppliers && categoryOverrides) {
        const upsert = db.prepare(
          'INSERT OR REPLACE INTO demo_supplier_mappings (supplier_pattern, domain, category, display_name, vat_number) VALUES (?, ?, ?, ?, ?)'
        );
        for (const supplier of rememberSuppliers) {
          const override = categoryOverrides[supplier];
          if (override) {
            // Store the original extracted name as pattern, corrected name as display_name,
            // and the VAT number read off its invoice so the next one matches on that
            const correctedName = nameOverrides?.[supplier] || '';
            const vat = (invoices as any[]).find(i => i.supplier === supplier && i.supplierVat)?.supplierVat;
            upsert.run(supplier.toLowerCase(), override.domain || 'demo', override.category, correctedName, normalizeVat(vat));
          }
        }
      }

      // Split invoices by domain and create separate batches
      const filtered = invoices.filter((inv: any) => !skipSet.has(inv.invoiceId));

      // Server-side duplicate guard (race with another upload, or a re-sent request):
      // sure duplicates only — possible ones were reviewed and kept by the user
      const guardIndex = buildDuplicateIndex();
      const nonDuplicate: any[] = [];
      const skippedDetails: { invoiceId: string; supplier: string; reason: string }[] = [];
      for (const inv of filtered) {
        const cand = { fileHash: inv.fileHash, invoiceId: inv.invoiceId, supplierName: nameOverrides?.[inv.supplier] || inv.supplier, readName: inv.supplier, supplierVat: inv.supplierVat, amount: inv.amount, issueDate: inv.issueDate };
        const dup = findDuplicate(guardIndex, cand);
        if (dup && dup.kind !== 'same_amount_date') {
          skippedDetails.push({ invoiceId: inv.invoiceId, supplier: inv.supplier, reason: dup.kind === 'same_file' ? 'duplicate_file_hash' : 'duplicate_id' });
          continue;
        }
        // Reserve it so a later row in this import can't be inserted twice
        addToDuplicateIndex(guardIndex, cand);
        nonDuplicate.push(inv);
      }

      if (nonDuplicate.length === 0) {
        return { skippedAll: true, message: 'All invoices already exist in the system', skippedDetails };
      }

      // Resolve final domain + category + supplier name for each invoice
      const resolved = nonDuplicate.map((inv: any) => {
        let domain = inv.domain || 'demo';
        let category = inv.category || 'Other';
        let supplier = inv.supplier;

        if (inv.isAcerta) {
          domain = 'demo';
          category = 'Salaries';
        } else if (!inv.domain && domainOverrides && domainOverrides[inv.supplier]) {
          domain = domainOverrides[inv.supplier];
        }
        if (!inv.category && categoryOverrides && categoryOverrides[inv.supplier]) {
          category = categoryOverrides[inv.supplier].category || category;
          if (categoryOverrides[inv.supplier].domain) domain = categoryOverrides[inv.supplier].domain;
        }

        // Apply supplier name correction
        if (nameOverrides && nameOverrides[inv.supplier]) {
          supplier = nameOverrides[inv.supplier];
        }

        return { ...inv, domain, category, supplier };
      });

      // Group by domain
      const byDomain: Record<string, any[]> = {};
      for (const inv of resolved) {
        if (!byDomain[inv.domain]) byDomain[inv.domain] = [];
        byDomain[inv.domain].push(inv);
      }

      const results: any[] = [];
      const insertInv = db.prepare(`
        INSERT INTO demo_invoices (batch_id, invoice_id, issue_date, supplier, category, domain, amount, vat_amount, currency, month, line_items, embedded_pdf, pdf_filename, xml_filename, duplicate_warning, flagged, fx_rate, eur_amount, vat_eur_amount, file_hash,
          supplier_vat, supplier_country, vat_rate, parse_source, parse_warnings)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const [domain, domainInvoices] of Object.entries(byDomain)) {
        const totalAmount = domainInvoices.reduce((s: number, inv: any) => s + (inv.amount || 0), 0);

        const batchResult = db.prepare(
          'INSERT INTO demo_upload_batches (filename, month, domain, invoice_count, total_amount, uploaded_by, note, uploaded_by_name) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
        ).run(filename, month, domain, domainInvoices.length, totalAmount, userId, note || '', uploadedByName);
        const batchId = batchResult.lastInsertRowid;

        for (const inv of domainInvoices) {
          const isDuplicateIncluded = skipInvoiceIds && !skipSet.has(inv.invoiceId) && (req.body.duplicateInvoiceIds || []).includes(inv.invoiceId);
          // Derive month from the invoice's own issue_date, falling back to batch month
          const invMonth = inv.issueDate ? inv.issueDate.substring(0, 7) : month;
          const cur = (inv.currency || 'EUR').toUpperCase();
          const fxKey = `${cur}|${inv.issueDate}|${inv.amount}|${inv.vatAmount || 0}`;
          const fx = fxMap.get(fxKey) || { fx_rate: null, eur_amount: null, vat_eur_amount: null };
          insertInv.run(
            batchId, inv.invoiceId, inv.issueDate, inv.supplier, inv.category, domain,
            inv.amount, inv.vatAmount || 0, inv.currency || 'EUR', invMonth,
            inv.lineItems || '[]', inv.embeddedPdf || null, inv.pdfFilename || null,
            inv.xmlFilename || null, isDuplicateIncluded ? 1 : 0, inv.flagged ? 1 : 0,
            fx.fx_rate, fx.eur_amount, fx.vat_eur_amount,
            inv.fileHash || null,
            normalizeVat(inv.supplierVat), inv.supplierCountry || null, invoiceVatRate(inv.amount, inv.vatAmount, inv.vatRate),
            inv.parseSource || null, warningsText(inv.parseWarnings),
          );
        }

        results.push({ domain, count: domainInvoices.length, totalAmount });
      }

      return { results, submitted: invoices.length, skippedByUser: skipSet.size, skippedAsDuplicate: filtered.length - nonDuplicate.length, skippedDetails };
    });

    const txResult = doImport();
    if (txResult && (txResult as any).skippedAll) {
      res.json({ success: true, results: [], message: (txResult as any).message, skippedDetails: (txResult as any).skippedDetails });
      return;
    }
    db.saveToDisk();
    const { results: importResults, submitted, skippedByUser, skippedAsDuplicate } = txResult as any;
    const totalImported = (importResults as any[]).reduce((s: number, r: any) => s + r.count, 0);
    notifyAdmin({
      entity: 'Invoice Batch',
      action: 'created',
      label: `${totalImported} invoices (${filename})`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    // Return reconciliation with current DB totals
    const dbTotal = (db.prepare('SELECT COUNT(*) as cnt FROM demo_invoices').get() as any).cnt;
    const demoTotal = (db.prepare("SELECT COUNT(*) as cnt FROM demo_invoices WHERE domain = 'demo'").get() as any).cnt;
    const salesTotal = (db.prepare("SELECT COUNT(*) as cnt FROM demo_invoices WHERE domain = 'sales'").get() as any).cnt;
    const { skippedDetails: txSkipped } = txResult as any;
    res.json({
      success: true,
      results: importResults,
      skippedDetails: txSkipped || [],
      reconciliation: {
        submitted,
        skippedByUser,
        skippedAsDuplicate,
        imported: totalImported,
        dbTotalAfterImport: dbTotal,
        dbDemoCount: demoTotal,
        dbSalesCount: salesTotal,
      },
    });
  } catch (err: any) {
    console.error('[expense-upload] confirm-import error:', err);
    res.status(500).json({ error: 'Failed to import invoices: ' + (err.message || String(err)) });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DOMAIN-FILTERED QUERY ENDPOINTS
// All accept ?domain=demo|sales to filter
// ═══════════════════════════════════════════════════════════════════════════════

// Reconciliation endpoint — verify total invoice counts after bulk uploads
// ═══════════════════════════════════════════════════════════════════════════════
// CUSTOM CATEGORIES
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/categories', (_req: Request, res: Response) => {
  try {
    const custom = db.prepare('SELECT id, name, domain FROM demo_custom_categories ORDER BY domain, name').all();
    res.json({ custom });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/categories', (req: Request, res: Response) => {
  try {
    const { name, domain } = req.body;
    if (!name || !domain) { res.status(400).json({ error: 'name and domain required' }); return; }
    if (!['demo', 'sales'].includes(domain)) { res.status(400).json({ error: 'domain must be demo or sales' }); return; }
    const trimmed = name.trim();
    if (!trimmed) { res.status(400).json({ error: 'Category name cannot be empty' }); return; }
    db.prepare('INSERT OR IGNORE INTO demo_custom_categories (name, domain) VALUES (?, ?)').run(trimmed, domain);
    db.saveToDisk();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/categories/:id', (req: Request, res: Response) => {
  try {
    db.prepare('DELETE FROM demo_custom_categories WHERE id = ?').run(req.params.id);
    db.saveToDisk();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/reconciliation', (_req: Request, res: Response) => {
  try {
    const total = (db.prepare('SELECT COUNT(*) as cnt FROM demo_invoices').get() as any).cnt;
    const demoCount = (db.prepare("SELECT COUNT(*) as cnt FROM demo_invoices WHERE domain = 'demo'").get() as any).cnt;
    const salesCount = (db.prepare("SELECT COUNT(*) as cnt FROM demo_invoices WHERE domain = 'sales'").get() as any).cnt;
    const batchCount = (db.prepare('SELECT COUNT(*) as cnt FROM demo_upload_batches').get() as any).cnt;
    const bySupplier = db.prepare('SELECT supplier, COUNT(*) as cnt, SUM(COALESCE(eur_amount, amount)) as total FROM demo_invoices GROUP BY supplier ORDER BY cnt DESC').all();
    const byMonth = db.prepare('SELECT month, domain, COUNT(*) as cnt, SUM(COALESCE(eur_amount, amount)) as total FROM demo_invoices GROUP BY month, domain ORDER BY month').all();
    const duplicateWarnings = (db.prepare('SELECT COUNT(*) as cnt FROM demo_invoices WHERE duplicate_warning = 1').get() as any).cnt;
    const zeroAmount = (db.prepare('SELECT COUNT(*) as cnt FROM demo_invoices WHERE amount = 0').get() as any).cnt;
    const noDate = (db.prepare("SELECT COUNT(*) as cnt FROM demo_invoices WHERE issue_date IS NULL OR issue_date = ''").get() as any).cnt;
    const uniqueSuppliers = (db.prepare('SELECT COUNT(DISTINCT supplier) as cnt FROM demo_invoices').get() as any).cnt;
    res.json({
      total, demoCount, salesCount, batchCount,
      uniqueSuppliers, duplicateWarnings, zeroAmount, noDate,
      bySupplier, byMonth,
    });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

router.get('/data-quality', (req: Request, res: Response) => {
  try {
    const today = todayISO();
    const currentYear = new Date().getFullYear();
    const invoices = db.prepare('SELECT id, invoice_id, issue_date, supplier, amount, created_at FROM demo_invoices').all() as any[];
    const issues: { id: number; invoice_id: string; supplier: string; issue: string; detail: string }[] = [];
    for (const inv of invoices) {
      if (inv.issue_date) {
        const d = new Date(inv.issue_date);
        const y = d.getFullYear();
        if (inv.issue_date > today) {
          issues.push({ id: inv.id, invoice_id: inv.invoice_id, supplier: inv.supplier, issue: 'date_future', detail: `Invoice date ${inv.issue_date} is in the future` });
        }
        if (y < 2020 || y > currentYear + 1) {
          issues.push({ id: inv.id, invoice_id: inv.invoice_id, supplier: inv.supplier, issue: 'date_illogical', detail: `Invoice date ${inv.issue_date} has illogical year ${y}` });
        }
        // Invoice date after upload date (created_at)
        if (inv.created_at) {
          const uploadDate = inv.created_at.substring(0, 10);
          if (inv.issue_date > uploadDate) {
            issues.push({ id: inv.id, invoice_id: inv.invoice_id, supplier: inv.supplier, issue: 'date_after_upload', detail: `Invoice date ${inv.issue_date} is after upload date ${uploadDate}` });
          }
        }
      }
      if (inv.amount === 0) {
        issues.push({ id: inv.id, invoice_id: inv.invoice_id, supplier: inv.supplier, issue: 'amount_zero', detail: 'Amount is 0' });
      }
      if (!inv.issue_date) {
        issues.push({ id: inv.id, invoice_id: inv.invoice_id, supplier: inv.supplier, issue: 'date_missing', detail: 'No issue date' });
      }
    }
    res.json({ total_invoices: invoices.length, issues_found: issues.length, issues });
  } catch (err: any) {
    res.status(500).json({ error: err.message });
  }
});

/** "1250", "1.250,00", "€ 1,250.5" → 1250 / 1250.5; anything else → null. */
function amountFromSearch(q: string): number | null {
  let t = q.replace(/[€$£\s]|eur|usd/gi, '');
  if (!/^-?[\d.,]+$/.test(t) || !/\d/.test(t)) return null;
  const lastSep = Math.max(t.lastIndexOf('.'), t.lastIndexOf(','));
  // A separator followed by 1–2 digits is the decimal one; the rest are thousands
  if (lastSep >= 0 && t.length - lastSep - 1 <= 2) t = t.slice(0, lastSep).replace(/[.,]/g, '') + '.' + t.slice(lastSep + 1);
  else t = t.replace(/[.,]/g, '');
  const n = Number(t);
  return Number.isFinite(n) ? n : null;
}
// Within a cent of the net or total, in EUR or the invoice currency
const AMOUNT_HIT = `(ABS(amount - ?) < 0.005 OR ABS(COALESCE(eur_amount, amount) - ?) < 0.005
  OR ABS(amount + COALESCE(vat_amount, 0) - ?) < 0.005 OR ABS(COALESCE(eur_amount, amount) + COALESCE(vat_eur_amount, vat_amount, 0) - ?) < 0.005)`;

router.get('/invoices', (req: Request, res: Response) => {
  try {
    const { domain, categories, suppliers, month, date_from, date_to, sort_by, sort_dir, search, flagged, amount_min, amount_max } = req.query;
    let sql = 'SELECT id, invoice_id, issue_date, supplier, category, domain, amount, vat_amount, currency, fx_rate, eur_amount, vat_eur_amount, month, xml_filename, duplicate_warning, flagged, flag_comment, created_at, supplier_vat, supplier_country, vat_rate, parse_source, parse_warnings FROM demo_invoices WHERE 1=1';
    const params: any[] = [];

    if (search) {
      // A number ("1250", "1.250,00", "€ 1250") also finds invoices of that amount (net or total, EUR or original)
      const num = amountFromSearch(String(search));
      sql += ` AND (invoice_id LIKE ? OR supplier LIKE ? OR category LIKE ?${num !== null ? ` OR ${AMOUNT_HIT}` : ''})`;
      const term = `%${search}%`;
      params.push(term, term, term);
      if (num !== null) params.push(num, num, num, num);
    }
    for (const [v, op] of [[amount_min, '>='], [amount_max, '<=']] as const) {
      const n = Number(v);
      if (v !== undefined && v !== '' && Number.isFinite(n)) { sql += ` AND COALESCE(eur_amount, amount) ${op} ?`; params.push(n); }
    }
    if (domain) { sql += ' AND domain = ?'; params.push(domain); }
    if (categories) {
      const cats = (categories as string).split(',');
      sql += ` AND category IN (${cats.map(() => '?').join(',')})`;
      params.push(...cats);
    }
    if (suppliers) {
      const supps = (suppliers as string).split('|').filter(Boolean);
      if (supps.length > 0) {
        sql += ` AND (${supps.map(() => 'LOWER(TRIM(supplier)) = LOWER(TRIM(?))').join(' OR ')})`;
        params.push(...supps);
      }
    }
    if (month) { sql += ' AND month = ?'; params.push(month); }
    if (date_from) { sql += ' AND issue_date >= ?'; params.push(date_from); }
    if (date_to) { sql += ' AND issue_date <= ?'; params.push(date_to); }
    if (flagged === '1') { sql += ' AND flagged = 1'; }

    const sortExprs: Record<string, string> = {
      invoice_id: 'invoice_id', issue_date: 'issue_date', supplier: 'supplier', category: 'category', domain: 'domain',
      amount: 'COALESCE(eur_amount, amount)', vat_amount: 'COALESCE(vat_eur_amount, vat_amount)',
      total: '(COALESCE(eur_amount, amount) + COALESCE(vat_eur_amount, vat_amount))',
      month: 'month', created_at: 'created_at',
    };
    const sortCol = (Object.hasOwn(sortExprs, sort_by as string) && sortExprs[sort_by as string]) || 'issue_date';
    const sortDirection = (sort_dir as string)?.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';
    sql += ` ORDER BY ${sortCol} ${sortDirection}`;

    res.json(db.prepare(sql).all(...params));
  } catch (err: any) {
    console.error('[demo-expenses] invoices error:', err);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

router.get('/invoices/:id', (req: Request, res: Response) => {
  try {
    const inv = db.prepare('SELECT * FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    // The pages show the PDF from base64 — read from its file (else the older database copy)
    const pdf = pdfOfRow(inv);
    const { pdf_file: _f, ...rest } = inv;
    res.json({ ...rest, embedded_pdf: pdf ? pdf.toString('base64') : null });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

router.get('/summary', (req: Request, res: Response) => {
  try {
    const { domain, categories, suppliers, month, date_from, date_to, amount_min, amount_max } = req.query;
    let where = '1=1';
    const params: any[] = [];

    if (domain) { where += ' AND domain = ?'; params.push(domain); }
    if (categories) {
      const cats = (categories as string).split(',');
      where += ` AND category IN (${cats.map(() => '?').join(',')})`;
      params.push(...cats);
    }
    if (suppliers) {
      const supps = (suppliers as string).split('|').filter(Boolean);
      if (supps.length > 0) {
        where += ` AND (${supps.map(() => 'LOWER(TRIM(supplier)) = LOWER(TRIM(?))').join(' OR ')})`;
        params.push(...supps);
      }
    }
    if (month) { where += ' AND month = ?'; params.push(month); }
    if (date_from) { where += ' AND issue_date >= ?'; params.push(date_from); }
    if (date_to) { where += ' AND issue_date <= ?'; params.push(date_to); }
    for (const [v, op] of [[amount_min, '>='], [amount_max, '<=']] as const) {
      const n = Number(v);
      if (v !== undefined && v !== '' && Number.isFinite(n)) { where += ` AND COALESCE(eur_amount, amount) ${op} ?`; params.push(n); }
    }

    const byCategory = db.prepare(`SELECT category, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total FROM demo_invoices WHERE ${where} GROUP BY category ORDER BY total DESC`).all(...params);
    const bySupplier = db.prepare(`SELECT supplier, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total FROM demo_invoices WHERE ${where} GROUP BY supplier ORDER BY total DESC`).all(...params);
    const monthlyByCategory = db.prepare(`SELECT month, category, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total FROM demo_invoices WHERE ${where} GROUP BY month, category ORDER BY month ASC`).all(...params);
    const months = db.prepare(`SELECT DISTINCT month FROM demo_invoices WHERE ${domain ? 'domain = ?' : '1=1'} ORDER BY month ASC`).all(...(domain ? [domain] : []));
    const allSuppliers = db.prepare(`SELECT supplier, COUNT(*) as n FROM demo_invoices WHERE ${domain ? 'domain = ?' : '1=1'} GROUP BY supplier ORDER BY supplier ASC`).all(...(domain ? [domain] : []));
    // Years with invoices (by invoice date) for the period chips
    const years = db.prepare(`SELECT DISTINCT substr(issue_date, 1, 4) as y FROM demo_invoices WHERE issue_date GLOB '[12][0-9][0-9][0-9]-*'${domain ? ' AND domain = ?' : ''} ORDER BY y ASC`).all(...(domain ? [domain] : []));
    const allCategories = db.prepare(`SELECT DISTINCT category FROM demo_invoices WHERE ${domain ? 'domain = ?' : '1=1'} ORDER BY category ASC`).all(...(domain ? [domain] : []));
    const avgByCategory = db.prepare(
      `SELECT category, AVG(monthly_total) as avg_total FROM (
        SELECT month, category, SUM(COALESCE(eur_amount, amount)) as monthly_total FROM demo_invoices WHERE ${where} GROUP BY month, category
      ) GROUP BY category ORDER BY avg_total DESC`
    ).all(...params);
    const totals = db.prepare(`SELECT SUM(COALESCE(eur_amount, amount)) as total_amount, SUM(COALESCE(vat_eur_amount, vat_amount)) as total_vat, COUNT(*) as invoice_count FROM demo_invoices WHERE ${where}`).get(...params) as any;
    // Monthly breakdown by domain (for amount and VAT tables)
    const monthlyByDomain = db.prepare(
      `SELECT month, domain, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total, COUNT(*) as cnt FROM demo_invoices WHERE ${where} GROUP BY month, domain ORDER BY month ASC`
    ).all(...params);

    res.json({
      by_category: byCategory,
      by_supplier: bySupplier,
      monthly_by_category: monthlyByCategory,
      monthly_by_domain: monthlyByDomain,
      avg_by_category: avgByCategory,
      months: months.map((m: any) => m.month),
      suppliers: allSuppliers.map((s: any) => s.supplier),
      supplier_counts: Object.fromEntries(allSuppliers.map((s: any) => [s.supplier, s.n])),
      years: years.map((r: any) => r.y),
      categories: allCategories.map((c: any) => c.category),
      total_amount: totals?.total_amount || 0,
      total_vat: totals?.total_vat || 0,
      invoice_count: totals?.invoice_count || 0,
    });
  } catch (err: any) {
    console.error('[demo-expenses] summary error:', err);
    res.status(500).json({ error: 'Failed to fetch summary' });
  }
});

router.get('/batches', (req: Request, res: Response) => {
  try {
    const { domain } = req.query;
    let sql = 'SELECT * FROM demo_upload_batches';
    const params: any[] = [];
    if (domain) { sql += ' WHERE domain = ?'; params.push(domain); }
    sql += ' ORDER BY uploaded_at DESC';
    res.json(db.prepare(sql).all(...params));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch batches' });
  }
});

/** Supplier invoices about to be deleted: their PDFs go to the Archive. */
function archiveDemoInvoices(where: string, params: any[], req?: Request) {
  const rows = db.prepare(`SELECT id, invoice_id, supplier, domain, pdf_file, embedded_pdf, pdf_filename FROM demo_invoices WHERE ${where} AND ${hasPdfSql()}`).all(...params) as any[];
  for (const r of rows) {
    const meta = {
      section: 'Supplier invoices',
      context: contextOf(r.supplier, `Invoice ${r.invoice_id}`, r.domain === 'sales' ? 'Sales activities' : r.domain === 'project' ? 'Project expenses' : 'Demo expenses'),
      fileName: r.pdf_filename || `${r.invoice_id || 'invoice'}.pdf`,
    };
    const by = req ? archivedBy(req) : undefined;
    // A file in uploads/supplier-invoices is moved to the Archive; an older database copy is written there
    if (r.pdf_file && demoPdfPath(r.pdf_file) && fs.existsSync(demoPdfPath(r.pdf_file)!)) {
      archiveStored(DEMO_PDF_FOLDER, r.pdf_file, meta, by);
    } else {
      const buf = pdfOfRow(r);
      if (buf) archiveBuffer(buf, meta, by);
    }
  }
}

router.delete('/batches/:id', (req: Request, res: Response) => {
  try {
    const batch = db.prepare('SELECT filename, month FROM demo_upload_batches WHERE id = ?').get(req.params.id) as any;
    if (!batch) { res.status(404).json({ error: 'Batch not found' }); return; }
    archiveDemoInvoices('batch_id = ?', [req.params.id], req);
    db.prepare('DELETE FROM demo_invoices WHERE batch_id = ?').run(req.params.id);
    db.prepare('DELETE FROM demo_upload_batches WHERE id = ?').run(req.params.id);
    db.saveToDisk();
    notifyAdmin({
      entity: 'Invoice Batch',
      action: 'deleted',
      label: batch ? `${batch.filename} (${batch.month})` : `Batch #${req.params.id}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete batch' });
  }
});

/**
 * Reads a project-expense supplier invoice again from its PDF with the AI
 * (forced — a failed or basic reading is not reused) and stores what it finds.
 * Returns the problem when the AI could not read it ('limit', 'credit',
 * 'error', 'unreadable', 'not_configured', 'no_file').
 */
export async function rereadDemoInvoice(id: number): Promise<{ ok: boolean; problem?: string }> {
  const row = db.prepare('SELECT id, pdf_file, embedded_pdf, pdf_filename, invoice_id, supplier FROM demo_invoices WHERE id = ?').get(id) as any;
  const buf = pdfOfRow(row);
  if (!buf) return { ok: false, problem: 'no_file' };
  const index = buildSupplierIndex();
  const parsed = await readPdfInvoice(buf, row.pdf_filename || 'invoice.pdf', sha256(buf), index, true);
  if (parsed.aiProblem) return { ok: false, problem: parsed.aiProblem };
  const match = classifySupplier(parsed.supplierName || '', { vat: parsed.supplierVat, aiMatch: parsed.aiMatch, index });
  const supplier = match?.displayName || parsed.supplierName || row.supplier || 'Unknown';
  const readDate = String(parsed.issueDate || '');
  const issueDate = /^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(readDate) ? readDate : todayISO();
  const amount = Number(parsed.amount) || 0, vat = Number(parsed.vatAmount) || 0;
  const currency = (parsed.currency || 'EUR').toUpperCase();
  const fx = await computeFxFields(amount, vat, currency, issueDate);
  db.prepare(`UPDATE demo_invoices SET invoice_id = ?, issue_date = ?, month = ?, supplier = ?, amount = ?, vat_amount = ?, currency = ?,
      fx_rate = ?, eur_amount = ?, vat_eur_amount = ?, supplier_vat = ?, supplier_country = ?, vat_rate = ?, parse_source = ?, parse_warnings = ?,
      line_items = ? WHERE id = ?`)
    .run(parsed.invoiceId || row.invoice_id || '', issueDate, issueDate.substring(0, 7), supplier, amount, vat, currency,
      fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, normalizeVat(parsed.supplierVat), parsed.supplierCountry || null,
      invoiceVatRate(amount, vat, parsed.vatRate), parsed.parseSource || null, warningsText(parsed.parseWarnings || []),
      JSON.stringify(parsed.lineItems || []), id);
  return { ok: amount !== 0 };
}

/** Deletes a supplier invoice (its PDF to the Archive) and tidies its upload batch. Returns true when the batch went too. */
export function removeDemoInvoice(inv: { id: number; batch_id: number | null }, req: Request): boolean {
  archiveDemoInvoices('id = ?', [inv.id], req);
  db.prepare('DELETE FROM demo_invoices WHERE id = ?').run(inv.id);
  if (inv.batch_id == null) return false;
  const remaining = db.prepare('SELECT COUNT(*) as cnt, COALESCE(SUM(amount), 0) as total FROM demo_invoices WHERE batch_id = ?').get(inv.batch_id) as any;
  if (remaining.cnt === 0) {
    db.prepare('DELETE FROM demo_upload_batches WHERE id = ?').run(inv.batch_id);
    return true;
  }
  db.prepare('UPDATE demo_upload_batches SET invoice_count = ?, total_amount = ? WHERE id = ?').run(remaining.cnt, remaining.total, inv.batch_id);
  return false;
}

router.delete('/invoices/:id', (req: Request, res: Response) => {
  try {
    const inv = db.prepare('SELECT id, batch_id, invoice_id, supplier, amount FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    const batchDeleted = removeDemoInvoice(inv, req);

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'deleted',
      label: `${inv.invoice_id} — ${inv.supplier}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, batchDeleted });
  } catch (err: any) {
    console.error('[demo-expenses] delete invoice error:', err);
    res.status(500).json({ error: 'Failed to delete invoice' });
  }
});

router.patch('/invoices/:id/category', (req: Request, res: Response) => {
  try {
    const { category, domain, applyToAll } = req.body;
    if (!category) { res.status(400).json({ error: 'Category required' }); return; }

    const inv = db.prepare('SELECT supplier, domain FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    if (false && isAcerta(inv.supplier)) { // Acerta lock removed — allow editing all invoices
      res.status(400).json({ error: 'Cannot override category for Acerta invoices' });
      return;
    }

    const newDomain = domain || inv.domain;
    db.prepare('UPDATE demo_invoices SET category = ?, domain = ? WHERE id = ?').run(category, newDomain, req.params.id);

    // A project is chosen per invoice, never remembered for the supplier
    if (applyToAll && newDomain !== 'project') {
      db.prepare('UPDATE demo_invoices SET category = ?, domain = ? WHERE LOWER(supplier) = LOWER(?) AND LOWER(supplier) NOT LIKE ?')
        .run(category, newDomain, inv.supplier, '%acerta%');
      db.prepare('INSERT OR REPLACE INTO demo_supplier_mappings (supplier_pattern, domain, category) VALUES (?, ?, ?)')
        .run(inv.supplier.toLowerCase(), newDomain, category);
    }

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `${inv.supplier} — category → ${category}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update category' });
  }
});

// Domain supplier list (hardcoded + user-defined mappings, filtered by domain)
router.get('/demo-suppliers', (req: Request, res: Response) => {
  try {
    const domain = (req.query.domain as string) || 'demo';
    let hardcoded: { id?: number | null; mappingId?: number | null; suppliersId?: number | null; pattern: string; category: string; invoiceCount?: number; source: string }[] = [];
    if (domain === 'demo') {
      // A built-in the user has given their own mapping (moved to Sales, or another
      // category) is listed through that mapping instead
      const mapped = new Set((db.prepare('SELECT supplier_pattern, display_name FROM demo_supplier_mappings WHERE is_user_defined = 1').all() as any[])
        .flatMap(m => [m.supplier_pattern, m.display_name]).filter(Boolean).map((n: string) => n.trim().toLowerCase()));
      hardcoded = DEMO_SUPPLIER_MAP.filter(m => !mapped.has(m.pattern.trim().toLowerCase()))
        .map(m => ({ pattern: m.pattern, category: m.category, source: 'hardcoded' }));
    } else if (domain === 'sales') {
      // Source of truth = distinct suppliers actually referenced by sales
      // invoices. Enrich with category + ids from the mapping tables so the
      // client can still edit/delete the underlying records.
      const invoiceRows = db.prepare(
        `SELECT TRIM(supplier) AS name, COUNT(*) AS invoice_count
         FROM demo_invoices
         WHERE domain = 'sales' AND supplier IS NOT NULL AND TRIM(supplier) != ''
         GROUP BY LOWER(TRIM(supplier))
         ORDER BY name COLLATE NOCASE ASC`
      ).all() as any[];

      const mappings = db.prepare(
        `SELECT id, supplier_pattern, display_name, category
         FROM demo_supplier_mappings
         WHERE domain = 'sales' AND is_user_defined = 1`
      ).all() as any[];
      const suppliersRows = db.prepare(
        'SELECT id, name, category FROM suppliers'
      ).all() as any[];

      const mapByKey = new Map<string, any>();
      for (const m of mappings) {
        const key = (m.display_name || m.supplier_pattern || '').trim().toLowerCase();
        if (key && !mapByKey.has(key)) mapByKey.set(key, m);
      }
      const supByKey = new Map<string, any>();
      for (const s of suppliersRows) {
        const key = (s.name || '').trim().toLowerCase();
        if (key && !supByKey.has(key)) supByKey.set(key, s);
      }

      hardcoded = invoiceRows.map((r: any) => {
        const key = r.name.toLowerCase();
        const m = mapByKey.get(key);
        const s = supByKey.get(key);
        const category =
          m?.category ||
          (s ? (SALES_CAT_DB_MAP[s.category] || s.category) : null) ||
          'Uncategorized';
        return {
          id: m?.id ?? s?.id,
          mappingId: m?.id ?? null,
          suppliersId: s?.id ?? null,
          pattern: r.name,
          category,
          invoiceCount: r.invoice_count,
          source: m ? 'user-mapping' : (s ? 'suppliers-table' : 'invoice-only'),
        };
      });
      // Sales suppliers set up by hand (added here, or moved over from Demo) that have no invoice yet
      const listed = new Set(invoiceRows.map((r: any) => r.name.toLowerCase()));
      for (const [key, m] of mapByKey) {
        if (listed.has(key)) continue;
        hardcoded.push({ id: m.id, mappingId: m.id, suppliersId: supByKey.get(key)?.id ?? null,
          pattern: m.display_name || m.supplier_pattern, category: m.category, invoiceCount: 0, source: 'user-mapping' });
      }
      hardcoded.sort((a, b) => a.pattern.localeCompare(b.pattern, undefined, { sensitivity: 'base' }));
    }
    const userDefined = db.prepare(
      'SELECT supplier_pattern as pattern, category FROM demo_supplier_mappings WHERE domain = ?'
    ).all(domain) as any[];
    res.json({ hardcoded, userDefined: userDefined.map((u: any) => ({ ...u, source: 'user' })) });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch suppliers' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// MONTHLY SUMMARY (cross-domain aggregation for Summary tab)
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/monthly-summary', (req: Request, res: Response) => {
  try {
    const { month } = req.query;
    let allWhere = '1=1';
    const params: any[] = [];
    if (month) { allWhere += ' AND month = ?'; params.push(month); }
    // Company expenses only: project expenses are reimbursed through TI invoices (listed in domain_totals on their own)
    const where = `${allWhere} AND domain != 'project'`;

    // Per-month totals by domain
    const byMonth = db.prepare(
      `SELECT month, domain, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total, COUNT(*) as count
       FROM demo_invoices WHERE ${where} GROUP BY month, domain ORDER BY month ASC`
    ).all(...params) as any[];

    // Per-month + category breakdown
    const byMonthCategory = db.prepare(
      `SELECT month, domain, category, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total, COUNT(*) as count
       FROM demo_invoices WHERE ${where} GROUP BY month, domain, category ORDER BY month ASC, total DESC`
    ).all(...params) as any[];

    // Grand totals
    const grandTotals = db.prepare(
      `SELECT SUM(COALESCE(eur_amount, amount)) as total_amount, SUM(COALESCE(vat_eur_amount, vat_amount)) as total_vat, COUNT(*) as invoice_count
       FROM demo_invoices WHERE ${where}`
    ).get(...params) as any;

    // Domain totals
    const domainTotals = db.prepare(
      `SELECT domain, SUM(COALESCE(eur_amount, amount)) as total, SUM(COALESCE(vat_eur_amount, vat_amount)) as vat_total, COUNT(*) as count
       FROM demo_invoices WHERE ${allWhere} GROUP BY domain`
    ).all(...params) as any[];

    // Available months
    const months = db.prepare('SELECT DISTINCT month FROM demo_invoices ORDER BY month ASC').all() as any[];

    res.json({
      by_month: byMonth,
      by_month_category: byMonthCategory,
      grand_totals: {
        total_amount: grandTotals?.total_amount || 0,
        total_vat: grandTotals?.total_vat || 0,
        invoice_count: grandTotals?.invoice_count || 0,
      },
      domain_totals: domainTotals,
      months: months.map((m: any) => m.month),
    });
  } catch (err: any) {
    console.error('[demo-expenses] monthly-summary error:', err);
    res.status(500).json({ error: 'Failed to fetch monthly summary' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SINGLE INVOICE UPLOAD (manual upload with review-before-confirm)
// ═══════════════════════════════════════════════════════════════════════════════

router.post('/upload-single', upload.single('file'), async (req: Request, res: Response) => {
  try {
    const file = req.file;
    if (!file) { res.status(400).json({ error: 'No file uploaded' }); return; }

    // Reject identical bytes already in the system, regardless of filename.
    const fileHash = sha256(file.buffer);
    const existing = db.prepare(
      `SELECT id, invoice_id, supplier, issue_date, pdf_filename, xml_filename
       FROM demo_invoices WHERE file_hash = ?`
    ).get(fileHash) as any;
    if (existing) {
      const label = existing.pdf_filename || existing.xml_filename || `invoice ${existing.invoice_id}`;
      res.status(409).json({
        error: `Duplicate file — already uploaded as "${label}" (${existing.supplier}, invoice ${existing.invoice_id}, ${existing.issue_date})`,
        duplicate: existing,
      });
      return;
    }

    const filename = file.originalname.toLowerCase();
    let parsed: any = null;
    const supplierIndex = buildSupplierIndex();

    if (filename.endsWith('.xml')) {
      const xmlString = file.buffer.toString('utf-8');
      parsed = parseUBLInvoice(xmlString);
      if (parsed) {
        rememberUblReading(fileHash, parsed);
        parsed.xmlFilename = file.originalname;
        parsed.pdfFilename = null;
        parsed.embeddedPdf = null;
      }
    } else if (filename.endsWith('.pdf')) {
      parsed = await readPdfInvoice(file.buffer, file.originalname, fileHash, supplierIndex);
      if (parsed) {
        parsed.pdfFilename = file.originalname;
        parsed.embeddedPdf = file.buffer.toString('base64');
        parsed.xmlFilename = null;
      }
    } else {
      res.status(400).json({ error: 'Unsupported file type. Please upload XML or PDF.' });
      return;
    }

    if (!parsed) {
      res.status(400).json({ error: 'Could not parse invoice from file' });
      return;
    }

    // Same invoice already stored (another file, same number from the same supplier)?
    const singleDup = findDuplicate(buildDuplicateIndex(), {
      fileHash, invoiceId: parsed.invoiceId, supplierName: parsed.supplierName, supplierVat: parsed.supplierVat, amount: parsed.amount, issueDate: parsed.issueDate,
      numberReliable: !(parsed.parseWarnings || []).includes('ai_unavailable'),
    });
    if (singleDup && singleDup.kind !== 'same_amount_date') {
      const e = singleDup.row;
      res.status(409).json({ error: `Already in the system: invoice ${e.invoice_id} from ${e.supplier} (${e.issue_date}, ${e.amount})` });
      return;
    }
    if (singleDup) {
      parsed.possibleDuplicate = { invoiceId: singleDup.row.invoice_id, supplier: singleDup.row.supplier, date: singleDup.row.issue_date, amount: singleDup.row.amount };
    }

    // Auto-classify
    const classification = classifySupplier(parsed.supplierName || '', { vat: parsed.supplierVat, aiMatch: parsed.aiMatch, index: supplierIndex });
    parsed.readName = parsed.supplierName;
    if (classification) {
      parsed.domain = classification.domain;
      parsed.category = classification.category;
      if (classification.displayName) parsed.supplierName = classification.displayName;
    } else {
      // Unknown supplier: Claude's guess, else Demo / Other
      parsed.domain = parsed.suggestedDomain || 'demo';
      parsed.category = parsed.suggestedCategory || 'Other';
    }

    // Derive month
    if (parsed.issueDate) {
      const d = new Date(parsed.issueDate);
      if (!isNaN(d.getTime())) {
        parsed.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
      }
    }

    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'created',
      label: `${parsed.supplierName || 'Unknown'} — ${file.originalname}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });

    res.json({
      invoice: {
        invoiceId: parsed.invoiceId || '',
        date: parsed.issueDate || '',
        supplier: parsed.supplierName || 'Unknown',
        amount: parsed.amount || 0,
        vatAmount: parsed.vatAmount || 0,
        currency: parsed.currency || 'EUR',
        domain: parsed.domain,
        category: parsed.category,
        month: parsed.month || '',
        lineItems: parsed.lineItems || [],
        pdfFilename: parsed.pdfFilename || null,
        xmlFilename: parsed.xmlFilename || null,
        embeddedPdf: parsed.embeddedPdf || null,
        fileHash,
        supplierVat: parsed.supplierVat || null,
        supplierCountry: parsed.supplierCountry || null,
        vatRate: parsed.vatRate ?? null,
        parseSource: parsed.parseSource || null,
        parseWarnings: parsed.parseWarnings || [],
        aiProblem: parsed.aiProblem || null,
        possibleDuplicate: parsed.possibleDuplicate || null,
        matchedBy: classification?.matchedBy || null,
        readName: parsed.readName,
      },
    });
  } catch (err: any) {
    console.error('[demo-expenses] upload-single error:', err);
    res.status(500).json({ error: 'Failed to parse invoice' });
  }
});

router.post('/confirm-single', async (req: Request, res: Response) => {
  try {
    const { invoice } = req.body;
    if (!invoice) { res.status(400).json({ error: 'No invoice data' }); return; }

    const userId = (req as any).user?.userId;
    const userRow = userId ? db.prepare('SELECT display_name FROM users WHERE id = ?').get(userId) as any : null;
    const uploadedByName = userRow?.display_name || 'Unknown';

    // Check for duplicate (race-condition guard — same hash may have been imported between upload + confirm)
    if (invoice.fileHash) {
      const dup = db.prepare('SELECT id, invoice_id, supplier FROM demo_invoices WHERE file_hash = ?').get(invoice.fileHash) as any;
      if (dup) {
        res.status(409).json({ error: `Duplicate file — already imported as invoice ${dup.invoice_id} (${dup.supplier})` });
        return;
      }
    }
    const dup = findDuplicate(buildDuplicateIndex(), {
      invoiceId: invoice.invoiceId, supplierName: invoice.supplier, supplierVat: invoice.supplierVat, amount: invoice.amount, issueDate: invoice.date,
    });
    if (dup && dup.kind === 'same_number') {
      res.status(409).json({ error: `Invoice ${dup.row.invoice_id} from ${dup.row.supplier} is already in the system` });
      return;
    }

    const fx = await computeFxFields(
      invoice.amount || 0,
      invoice.vatAmount || 0,
      invoice.currency || 'EUR',
      invoice.date || '',
    );

    // Create a single-invoice batch
    const batchResult = db.prepare(
      'INSERT INTO demo_upload_batches (filename, month, domain, invoice_count, total_amount, uploaded_by, uploaded_by_name, uploaded_at) VALUES (?, ?, ?, 1, ?, ?, ?, ?)'
    ).run(invoice.pdfFilename || invoice.xmlFilename || 'manual-upload', invoice.month || '', invoice.domain, invoice.amount || 0, userId, uploadedByName, new Date().toISOString());
    const batchId = batchResult.lastInsertRowid;

    db.prepare(
      `INSERT INTO demo_invoices (batch_id, invoice_id, issue_date, supplier, category, domain, amount, vat_amount, currency, month, line_items, embedded_pdf, pdf_filename, xml_filename, duplicate_warning, fx_rate, eur_amount, vat_eur_amount, file_hash,
         supplier_vat, supplier_country, vat_rate, parse_source, parse_warnings)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      batchId,
      invoice.invoiceId || '',
      invoice.date || '',
      invoice.supplier || 'Unknown',
      invoice.category || 'Other',
      invoice.domain || 'demo',
      invoice.amount || 0,
      invoice.vatAmount || 0,
      invoice.currency || 'EUR',
      invoice.month || '',
      typeof invoice.lineItems === 'string' ? invoice.lineItems : JSON.stringify(invoice.lineItems || []),
      invoice.embeddedPdf || null,
      invoice.pdfFilename || null,
      invoice.xmlFilename || null,
      fx.fx_rate,
      fx.eur_amount,
      fx.vat_eur_amount,
      invoice.fileHash || null,
      normalizeVat(invoice.supplierVat), invoice.supplierCountry || null,
      invoiceVatRate(invoice.amount || 0, invoice.vatAmount || 0, invoice.vatRate),
      invoice.parseSource || null, warningsText(invoice.parseWarnings),
    );

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'created',
      label: `${invoice.supplier || 'Unknown'} — ${invoice.invoiceId || 'no ID'}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, batchId });
  } catch (err: any) {
    console.error('[demo-expenses] confirm-single error:', err);
    res.status(500).json({ error: 'Failed to save invoice' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// PROJECT EXPENSES UPLOAD — files read and filed straight under a project (a
// technology operation); the operation gets them as expenses (lib/projectExpenses.ts)
// ═══════════════════════════════════════════════════════════════════════════════
router.post('/project-upload', upload.array('files', 50), async (req: Request, res: Response) => {
  const files = (req.files as Express.Multer.File[] | undefined) || [];
  try {
    if (!files.length) { res.status(400).json({ error: 'No files uploaded' }); return; }
    const project = projectByLabel(req.body?.project) || projectOptions().find(p => p.to_id === Number(req.body?.to_id)) || null;
    if (!project) { res.status(400).json({ error: 'Choose the project' }); return; }
    const userId = (req as any).user?.userId;
    const uploadedByName = (req as any).user?.display_name || 'Unknown';
    const index = buildSupplierIndex();
    const dupIndex = buildDuplicateIndex();
    const added: { id: number; file: string; supplier: string; invoiceId: string; amount: number; warnings: string[] }[] = [];
    const skipped: { file: string; reason: string }[] = [];
    let batchId: number | bigint | null = null;
    let batchTotal = 0;

    for (const file of files) {
      const name = file.originalname;
      const lower = name.toLowerCase();
      if (!lower.endsWith('.pdf') && !lower.endsWith('.xml')) { skipped.push({ file: name, reason: 'Only PDF or XML invoices' }); continue; }
      const fileHash = sha256(file.buffer);
      let parsed: any = null;
      try {
        if (lower.endsWith('.xml')) {
          parsed = parseUBLInvoice(file.buffer.toString('utf-8'));
          if (parsed) { rememberUblReading(fileHash, parsed); parsed.xmlFilename = name; parsed.pdfFilename = null; parsed.embeddedPdf = null; }
        } else {
          parsed = await readPdfInvoice(file.buffer, name, fileHash, index);
          if (parsed) { parsed.pdfFilename = name; parsed.embeddedPdf = file.buffer.toString('base64'); parsed.xmlFilename = null; }
        }
      } catch (err: any) {
        console.warn(`[project-upload] could not read ${name}:`, err?.message || err);
      }
      if (!parsed) { skipped.push({ file: name, reason: 'Could not be read' }); continue; }
      const cand = { fileHash, invoiceId: parsed.invoiceId, supplierName: parsed.supplierName, supplierVat: parsed.supplierVat, amount: parsed.amount, issueDate: parsed.issueDate };
      const dup = findDuplicate(dupIndex, cand);
      if (dup && dup.kind !== 'same_amount_date') {
        skipped.push({ file: name, reason: `Already in the system: invoice ${dup.row.invoice_id} from ${dup.row.supplier}` });
        continue;
      }
      addToDuplicateIndex(dupIndex, cand);
      const match = classifySupplier(parsed.supplierName || '', { vat: parsed.supplierVat, aiMatch: parsed.aiMatch, index });
      const supplier = match?.displayName || parsed.supplierName || 'Unknown';
      // A date read as nonsense (e.g. 8919-29-86) is not kept
      const readDate = String(parsed.issueDate || '');
      const issueDate = /^(19|20)\d{2}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/.test(readDate) ? readDate : todayISO();
      const amount = Number(parsed.amount) || 0, vat = Number(parsed.vatAmount) || 0;
      const currency = (parsed.currency || 'EUR').toUpperCase();
      const fx = await computeFxFields(amount, vat, currency, issueDate);
      if (batchId == null) {
        batchId = db.prepare(
          'INSERT INTO demo_upload_batches (filename, month, domain, invoice_count, total_amount, uploaded_by, uploaded_by_name, uploaded_at) VALUES (?, ?, ?, 0, 0, ?, ?, ?)'
        ).run(files.length === 1 ? name : `${files.length} files — ${project.label}`, issueDate.substring(0, 7), 'project', userId, uploadedByName, new Date().toISOString()).lastInsertRowid;
      }
      const warnings: string[] = [...(parsed.parseWarnings || [])];
      if (dup) warnings.push('possible_duplicate');
      const r = db.prepare(
        `INSERT INTO demo_invoices (batch_id, invoice_id, issue_date, supplier, category, domain, to_id, amount, vat_amount, currency, month, line_items, embedded_pdf, pdf_filename, xml_filename, duplicate_warning, fx_rate, eur_amount, vat_eur_amount, file_hash,
           supplier_vat, supplier_country, vat_rate, parse_source, parse_warnings)
         VALUES (?, ?, ?, ?, ?, 'project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        batchId, parsed.invoiceId || '', issueDate, supplier, project.label, project.to_id, amount, vat, currency, issueDate.substring(0, 7),
        JSON.stringify(parsed.lineItems || []), parsed.embeddedPdf || null, parsed.pdfFilename || null, parsed.xmlFilename || null, dup ? 1 : 0,
        fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, fileHash,
        normalizeVat(parsed.supplierVat), parsed.supplierCountry || null, invoiceVatRate(amount, vat, parsed.vatRate),
        parsed.parseSource || null, warningsText(warnings),
      );
      batchTotal += amount;
      added.push({ id: Number(r.lastInsertRowid), file: name, supplier, invoiceId: parsed.invoiceId || '', amount, warnings });
    }
    if (batchId != null) {
      db.prepare('UPDATE demo_upload_batches SET invoice_count = ?, total_amount = ? WHERE id = ?').run(added.length, batchTotal, batchId);
    }
    db.saveToDisk();
    if (added.length) {
      notifyAdmin({
        entity: 'Supplier Invoice', action: 'created',
        label: `${added.length} project expense(s) — ${project.label}`,
        performedBy: uploadedByName, performedById: userId,
      });
    }
    res.json({ project: project.label, added, skipped });
  } catch (err: any) {
    console.error('[demo-expenses] project-upload error:', err);
    res.status(500).json({ error: 'Failed to upload project expenses' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// NET SALARIES — the Acerta "total paid by month" Excel: one Demo expenses →
// Salaries row per salary month (supplier "Net salaries", NETSAL-YYYY-MM). A new
// file adds only what is new: months not imported yet, and payments (e.g. late
// or corrective ones) not yet on an imported month.
// ═══════════════════════════════════════════════════════════════════════════════
const NET_SALARY_SUPPLIER = 'Net salaries';
const salaryLineKey = (l: SalaryPayment) => `${l.payment_date || ''}|${l.period_from || ''}|${Math.round(l.amount * 100)}`;

function salaryPlan(months: SalaryMonth[]) {
  return months.map(m => {
    const row = db.prepare("SELECT id, amount, line_items FROM demo_invoices WHERE parse_source = 'salary_excel' AND month = ?").get(m.month) as any;
    if (!row) return { ...m, status: 'new' as const, existing_id: null, new_lines: m.lines, new_total: m.total };
    let stored: SalaryPayment[] = [];
    try { stored = JSON.parse(row.line_items || '[]'); } catch { /* corrupt */ }
    const have = new Map<string, number>();
    for (const l of stored) have.set(salaryLineKey(l), (have.get(salaryLineKey(l)) || 0) + 1);
    const newLines: SalaryPayment[] = [];
    for (const l of m.lines) {
      const k = salaryLineKey(l);
      if (have.get(k)) have.set(k, have.get(k)! - 1);
      else newLines.push(l);
    }
    const newTotal = Math.round(newLines.reduce((t, l) => t + l.amount, 0) * 100) / 100;
    return { ...m, status: newLines.length ? 'more' as const : 'same' as const, existing_id: row.id as number, stored_total: row.amount, new_lines: newLines, new_total: newTotal };
  });
}

router.post('/net-salaries/preview', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }
    const months = await readNetSalaryWorkbook(req.file.buffer);
    if (!months.length) { res.status(400).json({ error: 'No net salary months found in this Excel' }); return; }
    res.json({ months: salaryPlan(months) });
  } catch (err: any) {
    console.error('[demo-expenses] net salary preview error:', err);
    res.status(400).json({ error: 'Could not read the Excel: ' + (err?.message || '') });
  }
});

router.post('/net-salaries/import', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!req.file) { res.status(400).json({ error: 'No file uploaded' }); return; }
    let only: Set<string> | null = null;
    try { const m = JSON.parse(req.body?.months || 'null'); if (Array.isArray(m)) only = new Set(m.map(String)); } catch { /* all */ }
    const plan = salaryPlan(await readNetSalaryWorkbook(req.file.buffer))
      .filter(m => m.status !== 'same' && (!only || only.has(m.month)));
    if (!plan.length) { res.json({ added: 0, updated: 0, total: 0 }); return; }
    const userId = (req as any).user?.userId;
    const by = (req as any).user?.display_name || 'Unknown';
    let batchId: number | bigint | null = null;
    let added = 0, updated = 0, total = 0;
    const touchedBatches = new Set<number>();
    db.transaction(() => {
      for (const m of plan) {
        if (m.status === 'new') {
          if (batchId == null) {
            batchId = db.prepare(
              'INSERT INTO demo_upload_batches (filename, month, domain, invoice_count, total_amount, uploaded_by, uploaded_by_name, uploaded_at, note) VALUES (?, ?, ?, 0, 0, ?, ?, ?, ?)'
            ).run(req.file!.originalname, m.month, 'demo', userId, by, new Date().toISOString(), 'Net salaries import').lastInsertRowid;
          }
          db.prepare(`
            INSERT INTO demo_invoices (batch_id, invoice_id, issue_date, supplier, category, domain, amount, vat_amount, currency, month, line_items,
              duplicate_warning, fx_rate, eur_amount, vat_eur_amount, vat_rate, parse_source)
            VALUES (?, ?, ?, ?, 'Salaries', 'demo', ?, 0, 'EUR', ?, ?, 0, 1, ?, 0, 0, 'salary_excel')
          `).run(batchId, `NETSAL-${m.month}`, monthEnd(m.month), NET_SALARY_SUPPLIER, m.total, m.month, JSON.stringify(m.lines), m.total);
          added++; total += m.total;
        } else {
          const row = db.prepare('SELECT amount, line_items, batch_id FROM demo_invoices WHERE id = ?').get(m.existing_id) as any;
          let lines: SalaryPayment[] = [];
          try { lines = JSON.parse(row.line_items || '[]'); } catch { /* corrupt */ }
          const amount = Math.round(((Number(row.amount) || 0) + m.new_total) * 100) / 100;
          db.prepare('UPDATE demo_invoices SET amount = ?, eur_amount = ?, line_items = ? WHERE id = ?')
            .run(amount, amount, JSON.stringify([...lines, ...m.new_lines]), m.existing_id);
          if (row.batch_id) touchedBatches.add(row.batch_id);
          updated++; total += m.new_total;
        }
      }
      if (batchId != null) touchedBatches.add(Number(batchId));
      for (const b of touchedBatches) {
        const t = db.prepare('SELECT COUNT(*) as c, COALESCE(SUM(amount), 0) as s FROM demo_invoices WHERE batch_id = ?').get(b) as any;
        db.prepare('UPDATE demo_upload_batches SET invoice_count = ?, total_amount = ? WHERE id = ?').run(t.c, t.s, b);
      }
    })();
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice', action: 'created',
      label: `Net salaries — ${added} month(s) added${updated ? `, ${updated} with new payments` : ''} (${req.file.originalname})`,
      performedBy: by, performedById: userId,
    });
    res.json({ added, updated, total: Math.round(total * 100) / 100 });
  } catch (err: any) {
    console.error('[demo-expenses] net salary import error:', err);
    res.status(500).json({ error: 'Failed to import net salaries: ' + (err?.message || '') });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPLIER NAME UPDATE
// ═══════════════════════════════════════════════════════════════════════════════

router.patch('/invoices/:id/supplier', (req: Request, res: Response) => {
  try {
    const { supplier } = req.body;
    if (!supplier) { res.status(400).json({ error: 'Supplier name required' }); return; }

    const inv = db.prepare('SELECT id FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    db.prepare('UPDATE demo_invoices SET supplier = ? WHERE id = ?').run(supplier, req.params.id);
    // Typing a name merged away earlier on purpose brings it back as its own supplier
    db.prepare('DELETE FROM supplier_aliases WHERE alias_key = ?').run(supplierKey(supplier));
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `Supplier renamed to "${supplier}"`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update supplier' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// AMOUNT / CURRENCY UPDATE
// ═══════════════════════════════════════════════════════════════════════════════

router.patch('/invoices/:id/amount', async (req: Request, res: Response) => {
  try {
    const { amount, currency } = req.body;
    if (amount == null && !currency) { res.status(400).json({ error: 'amount or currency required' }); return; }

    const inv = db.prepare('SELECT id, amount, vat_amount, currency, issue_date, batch_id FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    const newAmount = amount != null ? Number(amount) : inv.amount;
    if (isNaN(newAmount) || newAmount < 0) { res.status(400).json({ error: 'Invalid amount' }); return; }
    const newCurrency = currency || inv.currency;
    // Every total reads COALESCE(eur_amount, amount), so the EUR value must be
    // redone with the amount — otherwise the old figure keeps being counted.
    const fx = await computeFxFields(newAmount, inv.vat_amount, newCurrency, inv.issue_date);
    db.prepare('UPDATE demo_invoices SET amount = ?, currency = ?, fx_rate = ?, eur_amount = ?, vat_eur_amount = ? WHERE id = ?')
      .run(newAmount, newCurrency, fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, req.params.id);

    // Update batch total
    if (inv.batch_id) {
      const totals = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM demo_invoices WHERE batch_id = ?').get(inv.batch_id) as any;
      db.prepare('UPDATE demo_upload_batches SET total_amount = ? WHERE id = ?').run(totals.total, inv.batch_id);
    }

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `Amount updated to ${newCurrency} ${newAmount}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update amount' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// DATE UPDATE
// ═══════════════════════════════════════════════════════════════════════════════

router.patch('/invoices/:id/date', (req: Request, res: Response) => {
  try {
    const { issue_date } = req.body;
    if (!issue_date) { res.status(400).json({ error: 'issue_date required' }); return; }
    if (!/^\d{4}-\d{2}-\d{2}/.test(issue_date)) { res.status(400).json({ error: 'Invalid date format, expected YYYY-MM-DD' }); return; }

    // Validate date sanity
    const dateObj = new Date(issue_date);
    const year = dateObj.getFullYear();
    const today = todayISO();
    const dateWarnings: string[] = [];
    if (year < 2020 || year > new Date().getFullYear() + 1) dateWarnings.push(`Year ${year} looks illogical`);
    if (issue_date > today) dateWarnings.push('Date is in the future');

    const inv = db.prepare('SELECT id FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    // Derive month (YYYY-MM) from the new date
    const month = issue_date.substring(0, 7); // e.g. "2026-03-15" → "2026-03"
    db.prepare('UPDATE demo_invoices SET issue_date = ?, month = ? WHERE id = ?').run(issue_date, month, req.params.id);
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `Date updated to ${issue_date}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, warnings: dateWarnings.length > 0 ? dateWarnings : undefined });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update date' });
  }
});

router.patch('/invoices/:id/flag', (req: Request, res: Response) => {
  try {
    const { flagged, comment, from_vat_audit } = req.body;
    const inv = db.prepare('SELECT id, vat_amount FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    db.prepare('UPDATE demo_invoices SET flagged = ?, flag_comment = ? WHERE id = ?').run(
      flagged ? 1 : 0, flagged ? (comment || '') : '', req.params.id
    );
    if (from_vat_audit) {
      db.prepare('INSERT INTO vat_audit_log (invoice_id, action, old_vat, new_vat, performed_by) VALUES (?, ?, ?, ?, ?)').run(
        inv.id, 'flag', inv.vat_amount, inv.vat_amount, (req as any).user?.display_name || 'Unknown'
      );
    }
    db.saveToDisk();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update flag' });
  }
});

// Sets the VAT; with `amount` also the net (e.g. "split 21% out of the amount"),
// so net and VAT always change together.
router.patch('/invoices/:id/vat', async (req: Request, res: Response) => {
  try {
    const { vat_amount, amount, audit_action } = req.body;
    if (vat_amount == null) { res.status(400).json({ error: 'vat_amount required' }); return; }
    const inv = db.prepare('SELECT id, invoice_id, supplier, amount, vat_amount, currency, issue_date, batch_id FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    const newVat = Number(vat_amount);
    // Credit notes carry negative amounts, so only reject a VAT whose sign fights the net
    if (isNaN(newVat)) { res.status(400).json({ error: 'Invalid vat_amount' }); return; }
    const newAmount = amount != null ? Number(amount) : inv.amount;
    if (isNaN(newAmount)) { res.status(400).json({ error: 'Invalid amount' }); return; }
    if ((newAmount >= 0 && newVat < 0) || (newAmount < 0 && newVat > 0)) { res.status(400).json({ error: 'VAT and amount must have the same sign' }); return; }
    const oldVat = inv.vat_amount;
    const fx = await computeFxFields(newAmount, newVat, inv.currency, inv.issue_date);
    db.prepare(`UPDATE demo_invoices SET amount = ?, vat_amount = ?, vat_rate = ?,
      fx_rate = ?, eur_amount = ?, vat_eur_amount = ? WHERE id = ?`)
      .run(newAmount, newVat, invoiceVatRate(newAmount, newVat), fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, req.params.id);
    if (amount != null && inv.batch_id) {
      const totals = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM demo_invoices WHERE batch_id = ?').get(inv.batch_id) as any;
      db.prepare('UPDATE demo_upload_batches SET total_amount = ? WHERE id = ?').run(totals.total, inv.batch_id);
    }
    if (audit_action) {
      db.prepare('INSERT INTO vat_audit_log (invoice_id, action, old_vat, new_vat, performed_by) VALUES (?, ?, ?, ?, ?)').run(
        inv.id, audit_action, oldVat, newVat, (req as any).user?.display_name || 'Unknown'
      );
    }
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `VAT updated to ${newVat}${amount != null ? ` (net ${newAmount})` : ''} for ${inv.invoice_id} (${inv.supplier})`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update VAT' });
  }
});

router.get('/vat-audit-log', (_req: Request, res: Response) => {
  try {
    const logs = db.prepare(`
      SELECT l.*, i.invoice_id, i.supplier, i.amount, i.currency
      FROM vat_audit_log l
      JOIN demo_invoices i ON l.invoice_id = i.id
      ORDER BY l.performed_at DESC
    `).all();
    res.json(logs);
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch audit log' });
  }
});

router.patch('/invoices/:id/domain', (req: Request, res: Response) => {
  try {
    const { domain } = req.body;
    if (!domain || !['demo', 'sales', 'project'].includes(domain)) {
      res.status(400).json({ error: 'domain must be "demo", "sales" or "project"' });
      return;
    }

    const inv = db.prepare('SELECT id, supplier FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }

    db.prepare('UPDATE demo_invoices SET domain = ? WHERE id = ?').run(domain, req.params.id);
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Invoice',
      action: 'updated',
      label: `${inv.supplier} — domain → ${domain}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update domain' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPLIER MANAGEMENT — add/list/delete user-defined supplier mappings
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/supplier-mappings', (req: Request, res: Response) => {
  try {
    const { domain } = req.query;
    let sql = 'SELECT id, supplier_pattern, domain, category, display_name, created_at FROM demo_supplier_mappings WHERE is_user_defined = 1';
    const params: any[] = [];
    if (domain) { sql += ' AND domain = ?'; params.push(domain); }
    sql += ' ORDER BY supplier_pattern ASC';
    res.json(db.prepare(sql).all(...params));
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to fetch supplier mappings' });
  }
});

router.post('/supplier-mappings', (req: Request, res: Response) => {
  try {
    const { supplierName, category, domain } = req.body;
    if (!supplierName || !category || !domain) {
      res.status(400).json({ error: 'supplierName, category, and domain are required' });
      return;
    }

    const trimmedName = supplierName.trim();
    if (!trimmedName) { res.status(400).json({ error: 'supplierName required' }); return; }

    // Upsert: if a mapping already exists (user-defined or auto-detected), update
    // it in place and promote to user-defined so cascades take effect here too.
    const existing = db.prepare(
      'SELECT id FROM demo_supplier_mappings WHERE LOWER(TRIM(supplier_pattern)) = LOWER(TRIM(?))'
    ).get(trimmedName) as any;

    let mappingId: number;
    let action: 'created' | 'updated';
    if (existing) {
      db.prepare(
        `UPDATE demo_supplier_mappings
         SET domain = ?, category = ?, display_name = ?, is_user_defined = 1
         WHERE id = ?`
      ).run(domain, category, trimmedName, existing.id);
      mappingId = existing.id;
      action = 'updated';
    } else {
      const result = db.prepare(
        'INSERT INTO demo_supplier_mappings (supplier_pattern, domain, category, display_name, is_user_defined) VALUES (?, ?, ?, ?, 1)'
      ).run(trimmedName.toLowerCase(), domain, category, trimmedName);
      mappingId = result.lastInsertRowid as number;
      action = 'created';
    }

    // A VAT no. known on the Suppliers record goes onto the mapping, so a VAT
    // match on a later invoice follows the domain / category chosen here
    const supplierVat = (db.prepare('SELECT vat_number FROM suppliers WHERE LOWER(TRIM(name)) = LOWER(TRIM(?)) AND vat_number IS NOT NULL').get(trimmedName) as any)?.vat_number;
    if (supplierVat) {
      db.prepare("UPDATE demo_supplier_mappings SET vat_number = ? WHERE id = ? AND (vat_number IS NULL OR vat_number = '')").run(supplierVat, mappingId);
    }

    // Cascade: every invoice that uses this exact supplier name follows the
    // new category and domain.
    const cascadeRes = db.prepare(
      'UPDATE demo_invoices SET category = ?, domain = ? WHERE LOWER(TRIM(supplier)) = LOWER(TRIM(?))'
    ).run(category, domain, trimmedName);
    const cascadedInvoices = (cascadeRes as any).changes || 0;

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Mapping',
      action,
      label: `${trimmedName} → ${category} (${domain})${cascadedInvoices ? ` · ${cascadedInvoices} invoices reclassified` : ''}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, id: mappingId, cascadedInvoices });
  } catch (err: any) {
    console.error('[demo-expenses] add supplier mapping error:', err);
    res.status(500).json({ error: 'Failed to add supplier' });
  }
});

router.patch('/supplier-mappings/:id', (req: Request, res: Response) => {
  try {
    const { category, domain } = req.body;
    const mapping = db.prepare('SELECT id, supplier_pattern, display_name, domain, category FROM demo_supplier_mappings WHERE id = ? AND is_user_defined = 1').get(req.params.id) as any;
    if (!mapping) { res.status(404).json({ error: 'Supplier mapping not found' }); return; }

    const updates: string[] = [];
    const params: any[] = [];
    if (category) { updates.push('category = ?'); params.push(category); }
    if (domain && ['demo', 'sales'].includes(domain)) { updates.push('domain = ?'); params.push(domain); }
    if (updates.length === 0) { res.status(400).json({ error: 'Nothing to update' }); return; }

    params.push(req.params.id);
    db.prepare(`UPDATE demo_supplier_mappings SET ${updates.join(', ')} WHERE id = ?`).run(...params);

    // Cascade: re-classify all invoices whose supplier matches this pattern
    let cascadedInvoices = 0;
    const categoryChanged = category && category !== mapping.category;
    const domainChanged = domain && domain !== mapping.domain;
    if (categoryChanged || domainChanged) {
      const newCategory = category || mapping.category;
      const newDomain = domain || mapping.domain;
      // The supplier's own invoices only (same name as shown / as read, spacing and legal
      // form ignored), never every invoice whose name merely contains the pattern
      const keys = new Set([mapping.display_name, mapping.supplier_pattern].map(n => supplierKey(n)).filter(Boolean));
      const upd = db.prepare("UPDATE demo_invoices SET category = ?, domain = ? WHERE supplier = ? AND domain != 'project'");
      for (const r of db.prepare("SELECT DISTINCT supplier FROM demo_invoices WHERE supplier IS NOT NULL AND supplier != ''").all() as any[]) {
        if (keys.has(supplierKey(r.supplier))) cascadedInvoices += (upd.run(newCategory, newDomain, r.supplier) as any).changes || 0;
      }
    }

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Mapping',
      action: 'updated',
      label: `${mapping.supplier_pattern} — ${category ? `category → ${category}` : ''}${domain ? ` domain → ${domain}` : ''}${cascadedInvoices > 0 ? ` (${cascadedInvoices} invoices reclassified)` : ''}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, cascadedInvoices });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to update supplier mapping' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// SUPPLIER DUPLICATES — fuzzy-find similarly-named suppliers and merge them
// ═══════════════════════════════════════════════════════════════════════════════

router.get('/supplier-duplicates', (req: Request, res: Response) => {
  try {
    const domain = req.query.domain as string;
    const domainFilter = (domain === 'demo' || domain === 'sales') ? domain : null;
    const aliases = aliasMap();

    // Names from invoices, mappings (as shown) and the Suppliers table, one item per
    // spelling (trimmed, case ignored); names already merged away are left out
    type Item = { name: string; count: number; invoiceIds: number[]; key: string; tokens: string; vats: Set<string> };
    const byLower = new Map<string, Item>();
    const add = (rawName: string | null | undefined, count: number, invoiceIds: number[], vats: (string | null | undefined)[]) => {
      const name = (rawName || '').trim();
      if (!name) return;
      const key = normalizeSupplierName(name);
      if (!key || aliases.has(key)) return;
      const lower = name.toLowerCase();
      let item = byLower.get(lower);
      if (!item) {
        item = { name, count: 0, invoiceIds: [], key, tokens: [...new Set(supplierTokens(name))].sort().join(' '), vats: new Set() };
        byLower.set(lower, item);
      }
      item.count += count;
      for (const id of invoiceIds) if (item.invoiceIds.length < 5 && !item.invoiceIds.includes(id)) item.invoiceIds.push(id);
      for (const v of vats) { const n = normalizeVat(v); if (n) item.vats.add(n); }
    };

    {
      let sql = "SELECT supplier as name, COUNT(*) as count, GROUP_CONCAT(id) as ids, GROUP_CONCAT(DISTINCT supplier_vat) as vats FROM demo_invoices WHERE supplier IS NOT NULL AND supplier != '' AND domain != 'project'";
      const params: any[] = [];
      if (domainFilter) { sql += ' AND domain = ?'; params.push(domainFilter); }
      sql += ' GROUP BY supplier';
      for (const r of db.prepare(sql).all(...params) as any[]) {
        add(r.name, r.count, (r.ids || '').split(',').map(Number).filter((n: number) => !isNaN(n)), (r.vats || '').split(','));
      }
    }
    {
      let sql = 'SELECT display_name, supplier_pattern, vat_number FROM demo_supplier_mappings WHERE is_user_defined = 1';
      const params: any[] = [];
      if (domainFilter) { sql += ' AND domain = ?'; params.push(domainFilter); }
      for (const r of db.prepare(sql).all(...params) as any[]) add((r.display_name || '').trim() || r.supplier_pattern, 0, [], [r.vat_number]);
    }
    if (domainFilter === 'sales' || !domainFilter) {
      for (const r of db.prepare('SELECT name, vat_number FROM suppliers').all() as any[]) add(r.name, 0, [], [r.vat_number]);
    }

    const items: Item[] = [...byLower.values()];
    const notDup = notDuplicatePairs();
    const parent = items.map((_, i) => i);
    const find = (x: number): number => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
    const why = new Map<number, Set<string>>();
    const union = (a: number, b: number, reason: string) => {
      // "Not the same supplier" answered for this pair earlier
      if (items[a].key !== items[b].key && notDup.has(pairKey(items[a].key, items[b].key))) return;
      const ra = find(a), rb = find(b);
      const reasons = new Set([...(why.get(ra) || []), ...(why.get(rb) || []), reason]);
      if (ra !== rb) parent[ra] = rb;
      why.set(rb, reasons);
    };
    const groupBy = (keysOf: (it: Item) => string[], reason: string) => {
      const first = new Map<string, number>();
      items.forEach((it, i) => {
        for (const k of keysOf(it)) {
          if (!k) continue;
          if (first.has(k)) union(first.get(k)!, i, reason); else first.set(k, i);
        }
      });
    };

    // 1. Same name once legal forms / punctuation / spacing are dropped
    groupBy(it => [it.key], 'same name');
    // 2. Same words in another order ("Brenntag N.V." / "N.V. Brenntag")
    groupBy(it => [it.tokens], 'same name');
    // 3. Same VAT number: the surest sign of one company under two names
    groupBy(it => [...it.vats], 'same VAT number');
    // 4. One name inside the other ("Caldic" / "Caldic Benelux"), or a typo
    for (let i = 0; i < items.length; i++) {
      for (let j = i + 1; j < items.length; j++) {
        const a = items[i].key, b = items[j].key;
        if (a === b || a.length < 4 || b.length < 4) continue;
        const shorter = a.length <= b.length ? a : b;
        const longer = a.length <= b.length ? b : a;
        if (shorter.length >= 5 && longer.includes(shorter)) { union(i, j, 'similar name'); continue; }
        const threshold = longer.length <= 6 ? 1 : longer.length <= 12 ? 2 : 3;
        if (Math.abs(a.length - b.length) > threshold) continue;
        if (levenshtein(a, b) <= threshold) union(i, j, 'similar name');
      }
    }

    const groupMap = new Map<number, Item[]>();
    items.forEach((it, i) => {
      const r = find(i);
      if (!groupMap.has(r)) groupMap.set(r, []);
      groupMap.get(r)!.push(it);
    });
    const groups = [...groupMap.entries()]
      .filter(([, g]) => g.length >= 2)
      .map(([root, g]) => {
        const sorted = g.slice().sort((a, b) => b.count - a.count || b.name.length - a.name.length);
        return {
          canonical: sorted[0].name,
          reasons: [...(why.get(root) || [])],
          suppliers: sorted.map(x => ({ name: x.name, count: x.count, invoiceIds: x.invoiceIds, vat: [...x.vats][0] || null })),
        };
      })
      .sort((a, b) => b.suppliers.length - a.suppliers.length);

    res.json({ groups, totalGroups: groups.length });
  } catch (err: any) {
    console.error('[demo-expenses] supplier-duplicates error:', err);
    res.status(500).json({ error: 'Failed to find supplier duplicates' });
  }
});

// "Not the same supplier": never group these names again
router.post('/supplier-duplicates/dismiss', (req: Request, res: Response) => {
  const names = Array.isArray(req.body?.names) ? (req.body.names as any[]).map(n => String(n || '').trim()).filter(Boolean) : [];
  if (names.length < 2) { res.status(400).json({ error: 'names[] (2 or more) required' }); return; }
  recordNotDuplicates(names);
  db.saveToDisk();
  res.json({ success: true });
});

router.post('/supplier-merge', (req: Request, res: Response) => {
  try {
    const { canonicalName, names, domain, notSame } = req.body as { canonicalName: string; names: string[]; domain?: string; notSame?: string[] };
    if (!canonicalName || !canonicalName.trim() || !Array.isArray(names) || names.length === 0) {
      res.status(400).json({ error: 'canonicalName and names[] required' });
      return;
    }
    const canonical = canonicalName.trim();
    const trimmedNames = names.map(n => (n || '').trim()).filter(Boolean);
    const scopedDomain = (domain === 'demo' || domain === 'sales') ? domain : null;
    // Matched on the normalized name, so "Agilent", "Agilent " and "AGILENT B.V." all go
    const mergedKeys = new Set([...trimmedNames, canonical].map(supplierKey).filter(Boolean));
    const isMerged = (n: string | null | undefined) => mergedKeys.has(supplierKey(n));

    // 1. Invoices, in every domain but project expenses (one company = one supplier)
    let updatedInvoices = 0;
    const vats = new Set<string>();
    const upd = db.prepare("UPDATE demo_invoices SET supplier = ? WHERE supplier = ? AND domain != 'project'");
    for (const r of db.prepare("SELECT supplier, GROUP_CONCAT(DISTINCT supplier_vat) as vats FROM demo_invoices WHERE supplier IS NOT NULL AND supplier != '' GROUP BY supplier").all() as any[]) {
      if (!isMerged(r.supplier)) continue;
      for (const v of String(r.vats || '').split(',')) { const n = normalizeVat(v); if (n) vats.add(n); }
      if (r.supplier !== canonical) updatedInvoices += (upd.run(canonical, r.supplier) as any).changes || 0;
    }

    // 2. Mappings, found by the name they are SHOWN under as well as the name they were
    //    read as. The old merge missed the first kind ("one physical location" shown as
    //    "Agilent "), and that is what kept bringing merged suppliers back
    const allMaps = db.prepare('SELECT id, supplier_pattern, display_name, category, domain, vat_number FROM demo_supplier_mappings').all() as any[];
    const hit = allMaps.filter(m => isMerged((m.display_name || '').trim()) || isMerged(m.supplier_pattern));
    const inScope = (m: any) => !scopedDomain || m.domain === scopedDomain;
    const preferred = hit.find(m => inScope(m) && supplierKey((m.display_name || '').trim() || m.supplier_pattern) === supplierKey(canonical))
      || hit.find(inScope) || hit[0];
    let inheritedCategory: string | null = preferred?.category || null;
    let inheritedDomain: string = preferred?.domain || scopedDomain || 'demo';
    for (const m of hit) { const n = normalizeVat(m.vat_number); if (n) vats.add(n); }
    if (hit.length) {
      const idP = hit.map(() => '?').join(',');
      db.prepare(`DELETE FROM demo_supplier_mappings WHERE id IN (${idP})`).run(...hit.map(m => m.id));
    }

    // 3. Suppliers table (sales): one row under the kept name
    let consolidatedSuppliers = 0;
    // Also a record renamed on its Details tab, found by the name it was first opened under
    const supRows = (db.prepare('SELECT * FROM suppliers').all() as any[]).filter(s => isMerged(s.name) || (s.opened_as && isMerged(s.opened_as)));
    let movedDocuments = 0;
    if (supRows.length > 0) {
      // The record with the most details is kept (not an empty one that merely
      // carries the kept name), its blanks filled from the others
      const keep = pickKeptSupplier(supRows, canonical);
      if (!inheritedCategory) {
        inheritedCategory = SALES_CAT_DB_MAP[keep.category] || keep.category;
        inheritedDomain = 'sales';
      }
      for (const s of supRows) { const n = normalizeVat(s.vat_number); if (n) vats.add(n); }
      db.prepare(`UPDATE suppliers SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(canonical, keep.id);
      // Documents, orders, operations, POs… of a merged-away supplier move to the kept one
      const combined = combineSupplierRecords(supRows, keep);
      movedDocuments = combined.movedDocuments;
      consolidatedSuppliers = combined.removed;
    }

    // 4. Category from the invoices if still unknown
    if (!inheritedCategory) {
      const sample = db.prepare("SELECT category, domain FROM demo_invoices WHERE supplier = ? AND domain != 'project' GROUP BY category, domain ORDER BY COUNT(*) DESC LIMIT 1").get(canonical) as any;
      if (sample) { inheritedCategory = sample.category; inheritedDomain = sample.domain || inheritedDomain; }
    }

    // 5. One mapping for the kept name, with a VAT number seen, so the next invoice matches on it
    if (inheritedCategory) {
      db.prepare(
        'INSERT OR REPLACE INTO demo_supplier_mappings (supplier_pattern, domain, category, display_name, is_user_defined, vat_number) VALUES (?, ?, ?, ?, 1, ?)'
      ).run(canonical.toLowerCase(), inheritedDomain, inheritedCategory, canonical, [...vats][0] || null);
    }

    // 6. Remember the merge: every other spelling, and the names the mappings were read as
    //    when recognisably the same company, now mean the kept supplier
    const aliasNames = [...trimmedNames];
    for (const m of hit) {
      const shown = (m.display_name || '').trim();
      if (!shown || !m.supplier_pattern) continue;
      const shownWords = new Set(supplierTokens(shown).filter(w => w.length >= 3));
      if (supplierTokens(m.supplier_pattern).some(w => shownWords.has(w))) aliasNames.push(m.supplier_pattern);
    }
    recordAliases(aliasNames, canonical);
    // Names left unticked in the group are other companies
    const others = Array.isArray(notSame) ? notSame.map(n => String(n || '').trim()).filter(Boolean) : [];
    for (const o of others) recordNotDuplicates([o, canonical]);

    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Mapping',
      action: 'updated',
      label: `Merged ${names.length} suppliers → "${canonical}" (${updatedInvoices} invoices renamed${consolidatedSuppliers ? `, ${consolidatedSuppliers} suppliers consolidated` : ''}${movedDocuments ? `, ${movedDocuments} documents moved` : ''})`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true, updatedInvoices, consolidatedSuppliers, movedDocuments });
  } catch (err: any) {
    console.error('[demo-expenses] supplier-merge error:', err);
    res.status(500).json({ error: 'Failed to merge suppliers' });
  }
});

router.delete('/supplier-mappings/:id', (req: Request, res: Response) => {
  try {
    const mapping = db.prepare('SELECT supplier_pattern, category FROM demo_supplier_mappings WHERE id = ? AND is_user_defined = 1').get(req.params.id) as any;
    db.prepare('DELETE FROM demo_supplier_mappings WHERE id = ? AND is_user_defined = 1').run(req.params.id);
    db.saveToDisk();
    notifyAdmin({
      entity: 'Supplier Mapping',
      action: 'deleted',
      label: mapping ? `${mapping.supplier_pattern} (${mapping.category})` : `Mapping #${req.params.id}`,
      performedBy: (req as any).user?.display_name || 'Unknown',
      performedById: (req as any).user?.userId,
    });
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to delete supplier mapping' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// CHECK DUPLICATES — scan all demo_invoices for suspected duplicates
// ═══════════════════════════════════════════════════════════════════════════════
router.get('/check-duplicates', (req: Request, res: Response) => {
  const scope = scopeOf(req.query.domain);
  try {
    const allInvoices = db.prepare(`
      SELECT i.id, i.invoice_id, i.issue_date, i.supplier, i.category, i.domain, i.amount, i.vat_amount, i.currency, i.month,
        COALESCE(i.file_hash, t.file_hash) as file_hash
      FROM demo_invoices i LEFT JOIN invoice_triage t ON t.invoice_id = i.id
      WHERE COALESCE(i.parse_source, '') != 'salary_excel'${scope ? ' AND i.domain = ?' : ''}
    `).all(...(scope ? [scope] : [])) as { id: number; invoice_id: string; issue_date: string; supplier: string; category: string; domain: string; amount: number; vat_amount: number; currency: string; month: string; file_hash: string | null; printed_invoice_id?: string | null; printed_supplier?: string | null }[];
    // Track which id-pairs we've already grouped to avoid duplicates across strategies
    const seenPairs = new Set<string>();
    const pairKey = (a: number, b: number) => a < b ? `${a}|${b}` : `${b}|${a}`;
    const groups: { reason: string; invoices: typeof allInvoices }[] = [];

    // What the full check read off each PDF (no new AI calls): the printed invoice
    // number and the seller — far more reliable than stored IDs, which are often file names
    const printed = new Map<number, { no: string; seller: string }>();
    for (const inv of allInvoices) {
      const x = cachedInvoiceExtraction(inv.file_hash);
      if (!x) continue;
      inv.printed_invoice_id = x.invoice_number;
      inv.printed_supplier = x.supplier_name;
      const no = compactId(x.invoice_number);
      const seller = normalizeVat(x.supplier_vat_number) || normalizeSupplierName(x.supplier_name || inv.supplier);
      if (no.length >= 3 && seller) printed.set(inv.id, { no, seller });
    }
    // Both read, same seller, different printed numbers → two real invoices, never duplicates
    const provenDifferent = (a: number, b: number) => {
      const pa = printed.get(a), pb = printed.get(b);
      return !!pa && !!pb && pa.seller === pb.seller && pa.no !== pb.no;
    };
    const addGroup = (reason: string, invs: typeof allInvoices) => {
      const keep = invs.filter(a => invs.some(b => b.id !== a.id && !provenDifferent(a.id, b.id)));
      if (keep.length < 2) return;
      for (let i = 0; i < keep.length; i++) for (let j = i + 1; j < keep.length; j++) seenPairs.add(pairKey(keep[i].id, keep[j].id));
      groups.push({ reason, invoices: keep });
    };

    // --- Strategy A: the very same file stored twice ---
    const byHash = new Map<string, typeof allInvoices>();
    for (const inv of allInvoices) if (inv.file_hash) byHash.set(inv.file_hash, [...(byHash.get(inv.file_hash) || []), inv]);
    for (const [, invs] of byHash) if (invs.length >= 2) addGroup('same_file', invs);

    // --- Strategy B: same seller + same invoice number as printed on the PDF ---
    const byPrinted = new Map<string, typeof allInvoices>();
    for (const inv of allInvoices) {
      const p = printed.get(inv.id);
      if (p) byPrinted.set(`${p.seller}|${p.no}`, [...(byPrinted.get(`${p.seller}|${p.no}`) || []), inv]);
    }
    for (const [, invs] of byPrinted) {
      const fresh = invs.filter(a => invs.some(b => b.id !== a.id && !seenPairs.has(pairKey(a.id, b.id))));
      if (fresh.length >= 2) addGroup('printed_match', fresh);
    }

    // --- Strategy 1: Exact invoice_id match ---
    const exactIdMap = new Map<string, typeof allInvoices>();
    for (const inv of allInvoices) {
      const key = inv.invoice_id;
      if (!exactIdMap.has(key)) exactIdMap.set(key, []);
      exactIdMap.get(key)!.push(inv);
    }
    for (const [, invs] of exactIdMap) {
      if (invs.length < 2) continue;
      addGroup('exact_id', invs.filter(a => invs.some(b => b.id !== a.id && !seenPairs.has(pairKey(a.id, b.id)))));
    }

    // --- Strategy 2: Copy-suffix match (e.g. "SI037954" vs "SI037954 (2)") ---
    const copySuffixRegex = /\s*\(\d+\)\s*$/;
    const baseIdMap = new Map<string, typeof allInvoices>();
    for (const inv of allInvoices) {
      const baseId = inv.invoice_id.replace(copySuffixRegex, '');
      // Only index if this invoice actually has a suffix OR shares a base with another
      if (!baseIdMap.has(baseId)) baseIdMap.set(baseId, []);
      baseIdMap.get(baseId)!.push(inv);
    }
    for (const [, invs] of baseIdMap) {
      if (invs.length < 2) continue;
      // Must have at least one pair with matching amount AND date
      // Also skip if all invoice_ids are identical (already caught by strategy 1)
      const allSameId = invs.every(i => i.invoice_id === invs[0].invoice_id);
      if (allSameId) continue;

      // Find sub-groups where amount+date match
      const matched: typeof allInvoices = [];
      for (let i = 0; i < invs.length; i++) {
        for (let j = i + 1; j < invs.length; j++) {
          if (seenPairs.has(pairKey(invs[i].id, invs[j].id))) continue;
          if (Math.abs(invs[i].amount - invs[j].amount) < 0.01 && invs[i].issue_date === invs[j].issue_date) {
            if (!matched.includes(invs[i])) matched.push(invs[i]);
            if (!matched.includes(invs[j])) matched.push(invs[j]);
            seenPairs.add(pairKey(invs[i].id, invs[j].id));
          }
        }
      }
      if (matched.length >= 2) addGroup('copy_suffix', matched);
    }

    // --- Strategy 3: Combo match (same supplier + amount + date, different IDs) ---
    // Normalize supplier (trim + collapse whitespace + lowercase) and date
    // (first 10 chars) so whitespace/casing/timestamp variants still collide.
    const normSupplier = (s: string) => (s || '').trim().replace(/\s+/g, ' ').toLowerCase();
    const normDate = (d: string) => (d || '').substring(0, 10);
    const comboMap = new Map<string, typeof allInvoices>();
    for (const inv of allInvoices) {
      if (inv.amount === 0) continue; // skip zero-amount to avoid false positives
      const key = `${normSupplier(inv.supplier)}|${Math.round(inv.amount * 100)}|${normDate(inv.issue_date)}`;
      if (!comboMap.has(key)) comboMap.set(key, []);
      comboMap.get(key)!.push(inv);
    }
    for (const [, invs] of comboMap) {
      if (invs.length < 2) continue;
      // Filter to only unseen pairs
      const unseen: typeof allInvoices = [];
      for (let i = 0; i < invs.length; i++) {
        for (let j = i + 1; j < invs.length; j++) {
          if (seenPairs.has(pairKey(invs[i].id, invs[j].id))) continue;
          if (!unseen.includes(invs[i])) unseen.push(invs[i]);
          if (!unseen.includes(invs[j])) unseen.push(invs[j]);
          seenPairs.add(pairKey(invs[i].id, invs[j].id));
        }
      }
      if (unseen.length >= 2) addGroup('combo_match', unseen);
    }

    const totalSuspected = groups.reduce((s, g) => s + g.invoices.length, 0);
    res.json({ groups, totalGroups: groups.length, totalSuspected });
  } catch (err: any) {
    console.error('[demo-expenses] check-duplicates error:', err);
    res.status(500).json({ error: 'Failed to check for duplicates' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// VAT RULES — for invoices without a stored PDF, which the full check cannot read
// ═══════════════════════════════════════════════════════════════════════════════

const NON_BE_SUPPLIERS = [
  { pattern: 'chemoxy', country: 'GB' }, { pattern: 'henan', country: 'CN' }, { pattern: 'jindan', country: 'CN' },
  { pattern: 'seqens', country: 'FR' }, { pattern: 'brenntag nederland', country: 'NL' },
  { pattern: 'jungbunzlauer', country: 'DE' }, { pattern: 'corbion', country: 'NL' },
];
const BE_SUPPLIERS = [
  'acerta', 'kbc', 'belfius', 'proximus', 'telenet', 'elia', 'engie', 'bpost', 'securitas', 'athlon', 'modalizy',
  'lyreco', 'vanbreda', 'ethias', 'edenred', 'coolblue', 'bnp', 'axa', 'dhl express belgium',
];

/** A VAT suggestion from rules alone: { warning, vat, amount (net, when it changes) } or null. */
function vatRuleSuggestion(inv: { supplier: string; amount: number; vat_amount: number; supplier_country?: string | null; supplier_vat?: string | null }):
  { warning: string; vat: number; amount: number | null } | null {
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const lower = (inv.supplier || '').toLowerCase();
  let country = (inv.supplier_country || inv.supplier_vat?.slice(0, 2) || '').toUpperCase();
  if (!country) country = NON_BE_SUPPLIERS.find(x => lower.includes(x.pattern))?.country || (BE_SUPPLIERS.some(p => lower.includes(p)) ? 'BE' : '');
  const amount = inv.amount || 0, vat = inv.vat_amount || 0;
  if (country && country !== 'BE' && vat > 0) return { warning: 'rule_foreign_vat', vat: 0, amount: null };
  if (amount > 0 && vat > amount * 0.3) return country && country !== 'BE' ? { warning: 'rule_vat_too_high', vat: 0, amount: null } : { warning: 'rule_vat_too_high', vat: r2(amount * 0.21), amount: null };
  if (country === 'BE' && vat === 0 && amount > 200) {
    const excl = amount / 1.21;
    if (Math.abs(excl - Math.round(excl)) < 0.5) {
      const v = r2(amount - r2(excl));
      return { warning: 'rule_may_include_vat', vat: v, amount: r2(amount - v) };
    }
  }
  return null;
}

// "Correct as stored": the user checked a flagged invoice and keeps it. Holds
// until the invoice's figures change (signature).
router.post('/invoices/:id/accept-check', (req: Request, res: Response) => {
  try {
    const inv = db.prepare('SELECT id, invoice_id, issue_date, supplier, amount, vat_amount, currency FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    const by = (req as any).user?.display_name || 'Unknown';
    db.prepare("INSERT OR REPLACE INTO invoice_check_accepted (invoice_id, signature, accepted_by, accepted_at) VALUES (?, ?, ?, datetime('now'))")
      .run(inv.id, invoiceSignature(inv), by);
    db.prepare('INSERT INTO vat_audit_log (invoice_id, action, old_vat, new_vat, performed_by) VALUES (?, ?, ?, ?, ?)')
      .run(inv.id, 'check_keep', inv.vat_amount, inv.vat_amount, by);
    db.saveToDisk();
    res.json({ success: true });
  } catch (err: any) {
    res.status(500).json({ error: 'Failed to save' });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// RE-READ — read a stored invoice PDF again with Claude; the user decides what to apply
// ═══════════════════════════════════════════════════════════════════════════════
router.post('/invoices/:id/reread', async (req: Request, res: Response) => {
  try {
    const inv = db.prepare('SELECT id, invoice_id, issue_date, supplier, domain, category, amount, vat_amount, currency, pdf_file, embedded_pdf, pdf_filename, file_hash FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    const buf = pdfOfRow(inv);
    if (!buf) { res.status(400).json({ error: 'No PDF stored for this invoice' }); return; }
    if (!process.env.ANTHROPIC_API_KEY) { res.status(400).json({ error: 'AI reading is not configured (ANTHROPIC_API_KEY)' }); return; }
    const fileHash = inv.file_hash || sha256(buf);
    const index = buildSupplierIndex();
    const read = await readPdfInvoice(buf, inv.pdf_filename || 'invoice.pdf', fileHash, index, req.body?.force === true);
    if (read.parseSource !== 'ai') { res.status(502).json({ error: 'Claude could not read this invoice' }); return; }
    const match = classifySupplier(read.supplierName, { vat: read.supplierVat, aiMatch: read.aiMatch, index });
    // Keep what the document says about the supplier, whatever the user applies
    db.prepare('UPDATE demo_invoices SET supplier_vat = COALESCE(?, supplier_vat), supplier_country = COALESCE(?, supplier_country), parse_warnings = ? WHERE id = ?')
      .run(normalizeVat(read.supplierVat), read.supplierCountry || null, warningsText(read.parseWarnings), inv.id);
    db.saveToDisk();
    res.json({
      stored: { invoice_id: inv.invoice_id, issue_date: inv.issue_date, supplier: inv.supplier, domain: inv.domain, category: inv.category, amount: inv.amount, vat_amount: inv.vat_amount, currency: inv.currency },
      read: {
        invoice_id: read.invoiceId, issue_date: read.issueDate,
        supplier: match?.displayName || read.supplierName, supplier_as_printed: read.supplierName,
        supplier_vat: read.supplierVat, supplier_country: read.supplierCountry,
        domain: match?.domain || read.suggestedDomain || null, category: match?.category || read.suggestedCategory || null,
        matched_by: match?.matchedBy || null,
        amount: read.amount, vat_amount: read.vatAmount,
        total: Math.round(((read.amount || 0) + (read.vatAmount || 0)) * 100) / 100,
        currency: read.currency, vat_rate: read.vatRate, warnings: read.parseWarnings,
      },
    });
  } catch (err: any) {
    console.error('[demo-expenses] reread error:', err);
    res.status(500).json({ error: 'Failed to re-read invoice: ' + (err?.message || '') });
  }
});

// ═══════════════════════════════════════════════════════════════════════════════
// FULL CHECK — cheapest first (lib/invoiceCheck.ts): free text check, then Haiku
// on the text and Sonnet on the PDF through the Batches API, each stage only for
// what the one before could not settle. Report only: never changes an invoice.
// ═══════════════════════════════════════════════════════════════════════════════

startBatchPoller();

// Start the check: the server runs text check → AI on text → AI on PDF by itself
router.post('/full-check/run', (req: Request, res: Response) => {
  try {
    const run = startRun(scopeOf(req.body?.domain), (req as any).user?.display_name || 'Unknown');
    res.json({ run });
  } catch (err: any) {
    res.status(409).json({ error: err?.message || 'Could not start the check' });
  }
});

const compactId = (s: string | null | undefined) => (s || '').toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^0+/, '');

/** Same number printed differently: spacing / punctuation / leading zeros, a
 *  filename around it ("invoice_FCB…"), or the same running number at the end
 *  ("5.178/11 2026 000.633" ↔ "202611000633"). */
function sameInvoiceNumber(stored: string, read: string): boolean {
  const a = compactId(stored), b = compactId(read);
  if (!b || a === b || a.includes(b) || b.includes(a) && a.length >= 4) return true;
  const tail = (s: string) => s.replace(/\D/g, '').slice(-6);
  if (tail(a).length === 6 && tail(a) === tail(b)) return true;
  // The same digit groups with / without zero padding: "VF2026/833" ↔ "2026000833"
  const padded = (x: string, y: string) => {
    const groups = (x.match(/\d+/g) || []).map(g => g.replace(/^0+/, '')).filter(Boolean);
    const digits = (y.match(/\d+/g) || []).join('');
    return groups.length >= 2 && groups.join('').length >= 4 && new RegExp(`^0*${groups.join('0*')}$`).test(digits);
  };
  return padded(String(read || ''), String(stored || '')) || padded(String(stored || ''), String(read || ''));
}

/** Same supplier: same name once legal forms / punctuation go, or one's words inside the other's. */
function sameSupplier(a: string, b: string): boolean {
  const na = normalizeSupplierName(a), nb = normalizeSupplierName(b);
  if (na === nb) return true;
  // Near spelling (a typo or missing letter in the stored name)
  if (Math.min(na.length, nb.length) >= 5 && levenshtein(na, nb) / Math.max(na.length, nb.length) <= 0.15) return true;
  // Web addresses ("dhl.com") count by their name; word order doesn't matter ("Sociaal Secretariaat Acerta" ↔ "Acerta Sociaal Secretariaat vzw")
  const WEB = new Set(['www', 'com', 'be', 'nl', 'eu', 'net', 'org', 'de', 'fr', 'co', 'uk']);
  const ta = supplierTokens(a).filter(w => !WEB.has(w)), tb = supplierTokens(b).filter(w => !WEB.has(w));
  const [short, long] = ta.length <= tb.length ? [ta, tb] : [tb, ta];
  if (short.join('').length < 3) return false;
  const longSet = new Set(long);
  return short.every(w => longSet.has(w));
}

// Fix from the full check: the reading's values ("Fix") or the user's own (manual).
// Fields left out keep their stored value; net, VAT and currency are saved together
// so the EUR figures are redone once.
router.post('/invoices/:id/apply-check', async (req: Request, res: Response) => {
  try {
    const inv = db.prepare('SELECT id, invoice_id, issue_date, supplier, amount, vat_amount, currency, batch_id FROM demo_invoices WHERE id = ?').get(req.params.id) as any;
    if (!inv) { res.status(404).json({ error: 'Invoice not found' }); return; }
    const f = req.body?.fields || {};
    const amount = f.amount != null ? Number(f.amount) : inv.amount;
    const vat = f.vat_amount != null ? Number(f.vat_amount) : inv.vat_amount;
    if (isNaN(amount) || isNaN(vat)) { res.status(400).json({ error: 'Invalid amount' }); return; }
    if ((amount >= 0 && vat < 0) || (amount < 0 && vat > 0)) { res.status(400).json({ error: 'VAT and net must have the same sign' }); return; }
    const currency = f.currency ? String(f.currency).toUpperCase().slice(0, 3) : inv.currency;
    const issueDate = f.issue_date || inv.issue_date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(issueDate)) { res.status(400).json({ error: 'Invalid date, expected YYYY-MM-DD' }); return; }
    const supplier = f.supplier != null && String(f.supplier).trim() ? String(f.supplier).trim() : inv.supplier;
    const invoiceId = f.invoice_id != null && String(f.invoice_id).trim() ? String(f.invoice_id).trim() : inv.invoice_id;

    const fx = await computeFxFields(amount, vat, currency, issueDate);
    db.prepare(`UPDATE demo_invoices SET amount = ?, vat_amount = ?, currency = ?, vat_rate = ?, fx_rate = ?, eur_amount = ?, vat_eur_amount = ?,
      issue_date = ?, month = ?, supplier = ?, invoice_id = ? WHERE id = ?`)
      .run(amount, vat, currency, invoiceVatRate(amount, vat), fx.fx_rate, fx.eur_amount, fx.vat_eur_amount,
        issueDate, issueDate.substring(0, 7), supplier, invoiceId, inv.id);
    if (inv.batch_id && amount !== inv.amount) {
      const totals = db.prepare('SELECT COALESCE(SUM(amount), 0) as total FROM demo_invoices WHERE batch_id = ?').get(inv.batch_id) as any;
      db.prepare('UPDATE demo_upload_batches SET total_amount = ? WHERE id = ?').run(totals.total, inv.batch_id);
    }
    const action = req.body?.source === 'manual' ? 'check_manual' : 'check_fix';
    if (vat !== inv.vat_amount) {
      db.prepare('INSERT INTO vat_audit_log (invoice_id, action, old_vat, new_vat, performed_by) VALUES (?, ?, ?, ?, ?)')
        .run(inv.id, action, inv.vat_amount, vat, (req as any).user?.display_name || 'Unknown');
    }
    db.saveToDisk();

    const changed: string[] = [];
    if (amount !== inv.amount) changed.push(`net ${inv.amount} → ${amount}`);
    if (vat !== inv.vat_amount) changed.push(`VAT ${inv.vat_amount} → ${vat}`);
    if (currency !== inv.currency) changed.push(`currency ${inv.currency} → ${currency}`);
    if (supplier !== inv.supplier) changed.push(`supplier "${inv.supplier}" → "${supplier}"`);
    if (invoiceId !== inv.invoice_id) changed.push(`number ${inv.invoice_id} → ${invoiceId}`);
    if (issueDate !== inv.issue_date) changed.push(`date ${inv.issue_date} → ${issueDate}`);
    if (changed.length) {
      notifyAdmin({
        entity: 'Supplier Invoice',
        action: 'updated',
        label: `${invoiceId} (${supplier}) — ${changed.join(', ')}`,
        performedBy: (req as any).user?.display_name || 'Unknown',
        performedById: (req as any).user?.userId,
      });
    }
    res.json({ success: true, changed });
  } catch (err: any) {
    console.error('[demo-expenses] apply-check error:', err);
    res.status(500).json({ error: 'Failed to update invoice' });
  }
});

const VERIFIED_BY: Record<string, string> = {
  text: 'Text check', 'haiku-text': 'AI (text)', 'sonnet-pdf': 'AI (PDF)', 'opus-pdf': 'AI (PDF)', xml: 'E-invoice data (XML)', rules: 'VAT rules (no PDF)',
};

router.get('/full-check', async (req: Request, res: Response) => {
  const scope = scopeOf(req.query.domain);
  try {
    // Collect finished batches and move the run on, in the background — the report never waits on Anthropic
    pollBatches().catch(() => {}).then(() => advanceRun()).catch(() => {});
    const rows = db.prepare(`
      SELECT i.id, i.invoice_id, i.issue_date, i.supplier, i.domain, i.category, i.amount, i.vat_amount, i.currency,
        i.fx_rate, i.eur_amount, i.vat_eur_amount, COALESCE(i.file_hash, t.file_hash) as file_hash,
        ${hasPdfSql('i.')} as has_pdf,
        i.supplier_country, i.supplier_vat,
        t.signature as t_sig, t.status as t_status, t.reasons as t_reasons,
        a.signature as a_sig, a.accepted_by, a.accepted_at
      FROM demo_invoices i
      LEFT JOIN invoice_triage t ON t.invoice_id = i.id
      LEFT JOIN invoice_check_accepted a ON a.invoice_id = i.id
      WHERE COALESCE(i.parse_source, '') != 'salary_excel'${scope ? ' AND i.domain = ?' : ''}
      ORDER BY i.issue_date DESC, i.id DESC
    `).all(...(scope ? [scope] : [])) as any[];
    const pending = new Set<string>();
    for (const b of db.prepare("SELECT items FROM invoice_read_batches WHERE status = 'in_progress'").all() as any[]) {
      try { for (const h of JSON.parse(b.items || '[]')) pending.add(h); } catch { /* ignore */ }
    }
    const index = buildSupplierIndex();
    const r2 = (n: number) => Math.round(n * 100) / 100;

    const report: any[] = [];
    for (const row of rows) {
      const base = {
        id: row.id, domain: row.domain, category: row.category,
        stored: { invoice_id: row.invoice_id, issue_date: row.issue_date, supplier: row.supplier, currency: row.currency, amount: row.amount, vat_amount: row.vat_amount, total: r2(row.amount + (row.vat_amount || 0)) },
        diffs: [] as string[], warnings: [] as string[], reasons: [] as string[],
      };
      const sig = invoiceSignature(row);
      const accepted = row.a_sig && row.a_sig === sig ? { accepted_by: row.accepted_by, accepted_at: row.accepted_at } : null;
      if (!row.has_pdf) {
        // Nothing to read: the VAT rules are all we have
        const rule = vatRuleSuggestion(row);
        if (!rule) { report.push({ ...base, status: 'no_pdf' }); continue; }
        const amount = rule.amount ?? row.amount;
        const diffs = [...(rule.amount != null ? ['net'] : []), 'vat'];
        report.push({
          ...base, status: accepted ? 'accepted' : 'differs', ...accepted,
          read: { ...base.stored, supplier_as_printed: null, supplier_vat: row.supplier_vat, supplier_country: row.supplier_country, amount, vat_amount: rule.vat, total: r2(amount + rule.vat), vat_rate: amount ? r2((rule.vat / amount) * 100) : null },
          diffs, warnings: [rule.warning], verified_by: VERIFIED_BY.rules,
          eur_net_diff: r2((amount - row.amount) * (row.fx_rate || 1)), eur_vat_diff: r2((rule.vat - (row.vat_amount || 0)) * (row.fx_rate || 1)),
        });
        continue;
      }
      const triageCurrent = row.t_sig && row.t_sig === sig;
      // Text readings (Haiku) made wrong suggestions — only a reading of the PDF itself (or e-invoice XML) counts
      const cached = cachedInvoiceExtraction(row.file_hash);
      const x = cached && cached.read_by !== 'haiku-text' ? cached : null;

      // The text check alone never confirms: it passed wrong stored figures in testing
      if (!x) {
        if (!triageCurrent) { report.push({ ...base, status: 'not_checked' }); continue; }
        report.push({ ...base, status: pending.has(row.file_hash) ? 'waiting' : 'not_read', reasons: (row.t_reasons || '').split(',').filter(Boolean) });
        continue;
      }
      // Read, but no amounts on it (a statement, tax filing, receipt annex…): look once and keep or change
      if (x.net_amount == null) {
        report.push({
          ...base, status: accepted ? 'accepted' : 'unclear', ...accepted,
          warnings: [x.is_invoice ? 'no_amounts' : 'not_an_invoice'], verified_by: VERIFIED_BY[x.read_by || 'opus-pdf'],
        });
        continue;
      }

      const chk = checkAmounts({ net: x.net_amount, vat: x.vat_amount, total: x.total_amount, vatLines: x.vat_lines, country: x.supplier_country, reverseCharge: x.reverse_charge });
      const sign = x.is_credit_note ? -1 : 1;
      const readName = x.supplier_name && !isOwnCompany(x.supplier_name) ? x.supplier_name : '';
      const match = readName ? matchSupplier(index, { name: readName, vat: x.supplier_vat_number, aiMatch: x.matched_known_supplier }) : null;
      const read = {
        invoice_id: x.invoice_number, issue_date: x.issue_date,
        supplier: match?.supplierName || readName || null, supplier_as_printed: readName || null,
        supplier_vat: x.supplier_vat_number, supplier_country: x.supplier_country,
        currency: x.currency, amount: sign * chk.net, vat_amount: sign * chk.vat,
        total: sign * r2(chk.net + chk.vat), vat_rate: chk.vatRate,
      };
      // Currency: a reading in EUR (or none) of a Chinese supplier, or of an invoice whose
      // text shows another currency, is settled by the currency rules (lib/invoiceCurrency.ts)
      let currencyNote: string | null = null;
      if (!x.currency || x.currency.toUpperCase() === 'EUR') {
        const meta = { country: x.supplier_country || row.supplier_country, vat: x.supplier_vat_number || row.supplier_vat };
        const flagged = String(row.t_reasons || '').split(',').includes('currency');
        if (flagged || isChineseSupplier({ ...meta, name: readName || row.supplier }) || isChineseSupplier({ name: row.supplier })) {
          const text = (db.prepare('SELECT text FROM invoice_texts WHERE file_hash = ?').get(row.file_hash) as any)?.text || '';
          const d = decideCurrency(x.currency, text, isChineseSupplier({ ...meta, name: readName || row.supplier, text }) || isChineseSupplier({ name: row.supplier }));
          read.currency = d.currency;
          currencyNote = d.note;
          if (d.note) chk.warnings.push(d.note);
        }
      }
      const diffs: string[] = [];
      if (Math.abs(read.amount - row.amount) > 0.02) diffs.push('net');
      if (Math.abs(read.vat_amount - (row.vat_amount || 0)) > 0.02) diffs.push('vat');
      if (read.currency && read.currency !== (row.currency || 'EUR').toUpperCase()) diffs.push('currency');
      if (read.issue_date && read.issue_date !== row.issue_date) diffs.push('date');
      if (read.invoice_id && !sameInvoiceNumber(row.invoice_id, read.invoice_id)) diffs.push('invoice_number');
      // Supplier: only when the invoice is clearly another known supplier (not just a name printed differently)
      if (match?.supplierName && read.supplier && !sameSupplier(read.supplier, row.supplier) && !(readName && sameSupplier(readName, row.supplier))
        && !(row.supplier_vat && x.supplier_vat_number && normalizeVat(row.supplier_vat) === normalizeVat(x.supplier_vat_number))) diffs.push('supplier');
      if (!x.is_invoice) chk.warnings.push('not_an_invoice');
      // A reading whose own figures don't add up is no basis for a suggestion: check by hand
      if (diffs.length && chk.warnings.includes('totals_mismatch')) {
        report.push({
          ...base, status: accepted ? 'accepted' : 'unclear', ...accepted, read, diffs, warnings: chk.warnings,
          verified_by: VERIFIED_BY[x.read_by || 'opus-pdf'], eur_net_diff: 0, eur_vat_diff: 0,
        });
        continue;
      }

      // A Chinese supplier's invoice read as EUR from a scan: kept as stored, but look once
      if (!diffs.length && currencyNote === 'currency_china_eur') {
        report.push({
          ...base, status: accepted ? 'accepted' : 'unclear', ...accepted, read, diffs, warnings: chk.warnings,
          verified_by: VERIFIED_BY[x.read_by || 'opus-pdf'], eur_net_diff: 0, eur_vat_diff: 0,
        });
        continue;
      }

      let eurNetDiff = 0, eurVatDiff = 0;
      if (diffs.includes('net') || diffs.includes('vat') || diffs.includes('currency')) {
        const readCur = (read.currency || row.currency || 'EUR').toUpperCase();
        let rate = 1;
        if (readCur !== 'EUR') {
          rate = readCur === (row.currency || '').toUpperCase() && row.fx_rate
            ? row.fx_rate
            : await getEurRate(readCur, /^\d{4}-\d{2}-\d{2}$/.test(read.issue_date || row.issue_date || '') ? (read.issue_date || row.issue_date) : 'latest') || 1;
        }
        eurNetDiff = r2(read.amount * rate - (row.eur_amount ?? row.amount));
        eurVatDiff = r2(read.vat_amount * rate - (row.vat_eur_amount ?? row.vat_amount ?? 0));
      }
      report.push({
        ...base, status: diffs.length ? (accepted ? 'accepted' : 'differs') : 'ok', ...(diffs.length ? accepted : null), read, diffs, warnings: chk.warnings,
        verified_by: VERIFIED_BY[x.read_by || 'opus-pdf'], eur_net_diff: eurNetDiff, eur_vat_diff: eurVatDiff,
      });
    }

    const count = (st: string) => report.filter(r => r.status === st).length;
    const differing = report.filter(r => r.status === 'differs');
    const run = currentRun();
    const runBatches = run ? db.prepare('SELECT mode, request_count, status, cost_usd FROM invoice_read_batches WHERE run_id = ?').all(run.id) as any[] : [];
    const limit = getAiMonthlyLimit(), spentMonth = aiSpentThisMonth();
    res.json({
      run: run && {
        ...run,
        text_progress: { running: triageJob.running, done: triageJob.done, total: triageJob.total },
        ai_reading: runBatches.filter(b => b.status === 'in_progress').reduce((a, b) => a + b.request_count, 0),
        ai_read: runBatches.filter(b => b.status === 'ended').reduce((a, b) => a + b.request_count, 0),
        cost_usd: Math.round(runBatches.reduce((a, b) => a + (b.cost_usd || 0), 0) * 1000) / 1000,
      },
      budget: { monthly_usd: limit, spent_usd: Math.round(spentMonth * 100) / 100, left_usd: Math.round(aiBudgetLeft() * 100) / 100 },
      summary: {
        total: rows.length,
        ok: count('ok'),
        accepted: count('accepted'),
        confirmed_free: report.filter(r => r.status === 'ok' && r.verified_by === VERIFIED_BY.text).length,
        differing: differing.length,
        amount_diffs: differing.filter(r => r.diffs.includes('net') || r.diffs.includes('vat')).length,
        unclear: count('unclear'),
        waiting: count('waiting'),
        not_read: count('not_read'),
        not_checked: count('not_checked'),
        no_pdf: count('no_pdf'),
        eur_net_diff: r2(differing.reduce((a, r) => a + r.eur_net_diff, 0)),
        eur_vat_diff: r2(differing.reduce((a, r) => a + r.eur_vat_diff, 0)),
      },
      report,
    });
  } catch (err: any) {
    console.error('[demo-expenses] full-check report error:', err);
    res.status(500).json({ error: 'Failed to build the check report' });
  }
});

router.post('/backfill-fx-rates', async (_req: Request, res: Response) => {
  try {
    const rows = db.prepare(`
      SELECT id, amount, vat_amount, currency, issue_date
      FROM demo_invoices
      WHERE UPPER(COALESCE(currency,'EUR')) != 'EUR' AND eur_amount IS NULL
    `).all() as any[];

    let updated = 0, failed = 0;
    const update = db.prepare(
      'UPDATE demo_invoices SET fx_rate = ?, eur_amount = ?, vat_eur_amount = ? WHERE id = ?'
    );
    for (const r of rows) {
      const fx = await computeFxFields(r.amount, r.vat_amount, r.currency, r.issue_date);
      if (fx.fx_rate == null) { failed++; continue; }
      update.run(fx.fx_rate, fx.eur_amount, fx.vat_eur_amount, r.id);
      updated++;
    }
    db.saveToDisk();
    res.json({ scanned: rows.length, updated, skipped: rows.length - updated - failed, failed });
  } catch (err: any) {
    console.error('[demo-expenses] backfill-fx-rates error:', err);
    res.status(500).json({ error: 'Backfill failed' });
  }
});

export default router;
