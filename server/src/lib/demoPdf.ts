import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { fileURLToPath } from 'url';
import db from '../database.js';

/**
 * Supplier invoice PDFs (demo_invoices) live as files in uploads/supplier-invoices
 * (`demo_invoices.pdf_file` = stored name). They used to be base64 in
 * `embedded_pdf`, which made the in-memory database large and every save slow.
 * `embedded_pdf` is still read as a fallback for any row not moved yet.
 */
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsBase = process.env.UPLOADS_PATH || path.join(__dirname, '..', '..', 'uploads');
export const DEMO_PDF_FOLDER = 'supplier-invoices';
export const demoPdfDir = path.join(uploadsBase, DEMO_PDF_FOLDER);
const SAFE = /^[a-zA-Z0-9._-]+$/;

/** SQL: the invoice has a stored file (new place or old). */
export const hasPdfSql = (a = '') =>
  `((${a}pdf_file IS NOT NULL AND ${a}pdf_file != '') OR (${a}embedded_pdf IS NOT NULL AND ${a}embedded_pdf != ''))`;

function decodeBase64(v: any): Buffer | null {
  if (!v) return null;
  let b64 = String(v);
  const at = b64.indexOf('base64,');
  if (at >= 0) b64 = b64.slice(at + 7);
  try { const b = Buffer.from(b64, 'base64'); return b.length ? b : null; } catch { return null; }
}

export function demoPdfPath(stored: string | null | undefined): string | null {
  if (!stored) return null;
  const base = path.basename(String(stored));
  return SAFE.test(base) ? path.join(demoPdfDir, base) : null;
}

/** The PDF of a row that carries `pdf_file` and/or `embedded_pdf`. */
export function pdfOfRow(row: { pdf_file?: string | null; embedded_pdf?: string | null } | null | undefined): Buffer | null {
  if (!row) return null;
  const p = demoPdfPath(row.pdf_file);
  if (p) {
    try { const b = fs.readFileSync(p); if (b.length) return b; } catch { /* fall back */ }
  }
  return decodeBase64(row.embedded_pdf);
}

/** The PDF of supplier invoice `id`, or null. */
export function loadDemoPdf(id: number | string): Buffer | null {
  const row = db.prepare('SELECT pdf_file, embedded_pdf FROM demo_invoices WHERE id = ?').get(id) as any;
  return pdfOfRow(row);
}

function writeVerified(id: number, buf: Buffer): string {
  fs.mkdirSync(demoPdfDir, { recursive: true });
  const ext = buf.subarray(0, 5).toString('latin1') === '%PDF-' ? '.pdf' : '.bin';
  const name = `si-${id}-${crypto.randomBytes(6).toString('hex')}${ext}`;
  const full = path.join(demoPdfDir, name);
  fs.writeFileSync(full, buf);
  const back = fs.readFileSync(full);
  const h = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
  if (back.length !== buf.length || h(back) !== h(buf)) {
    try { fs.unlinkSync(full); } catch { /* ignore */ }
    throw new Error('file written does not match');
  }
  return name;
}

/**
 * Moves the PDF of each given row (or every row still holding one) out of
 * the database into a file. The database copy is cleared only after the file
 * was read back identical. Returns how many were moved.
 */
export function moveEmbeddedPdfs(ids?: number[]): { moved: number; failed: number; bytes: number } {
  let list: number[];
  try {
    list = ids?.length
      ? ids
      : (db.prepare(`SELECT id FROM demo_invoices WHERE embedded_pdf IS NOT NULL AND embedded_pdf != ''`).all() as any[]).map(r => r.id);
  } catch { return { moved: 0, failed: 0, bytes: 0 }; }
  let moved = 0, failed = 0, bytes = 0;
  for (const id of list) {
    try {
      const row = db.prepare('SELECT id, pdf_file, embedded_pdf FROM demo_invoices WHERE id = ?').get(id) as any;
      if (!row?.embedded_pdf) continue;
      const buf = decodeBase64(row.embedded_pdf);
      if (!buf) continue;
      // Already moved earlier (file present and identical) → only clear the database copy
      const existing = demoPdfPath(row.pdf_file);
      let name: string | null = null;
      if (existing) {
        try { if (fs.readFileSync(existing).equals(buf)) name = path.basename(existing); } catch { /* rewrite */ }
      }
      if (!name) name = writeVerified(row.id, buf);
      db.prepare('UPDATE demo_invoices SET pdf_file = ?, embedded_pdf = NULL WHERE id = ?').run(name, row.id);
      moved++; bytes += buf.length;
    } catch (err: any) {
      failed++;
      console.warn(`[supplier-pdfs] could not move the PDF of supplier invoice ${id}:`, err?.message || err);
    }
  }
  return { moved, failed, bytes };
}

/** Startup: move every PDF still in the database, then compact the database file. */
export function migrateEmbeddedPdfs(): void {
  const r = moveEmbeddedPdfs();
  if (!r.moved && !r.failed) return;
  console.log(`[supplier-pdfs] moved ${r.moved} supplier invoice PDF(s) (${(r.bytes / 1048576).toFixed(1)} MB) out of the database into ${demoPdfDir}${r.failed ? ` — ${r.failed} left in the database (still readable)` : ''}`);
  if (r.moved) {
    try { db.exec('VACUUM', true); } catch (err: any) { console.warn('[supplier-pdfs] VACUUM failed:', err?.message || err); }
    db.saveToDisk();
  }
}

/** Checks every row's file: those whose file is missing and that have no database copy either. */
export function missingDemoPdfs(): number[] {
  const rows = db.prepare(`SELECT id, pdf_file FROM demo_invoices WHERE pdf_file IS NOT NULL AND pdf_file != '' AND (embedded_pdf IS NULL OR embedded_pdf = '')`).all() as any[];
  return rows.filter(r => { const p = demoPdfPath(r.pdf_file); return !p || !fs.existsSync(p); }).map(r => r.id);
}
