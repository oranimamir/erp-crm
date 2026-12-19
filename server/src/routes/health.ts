import { Router, Request, Response } from 'express';
import { repairStoredFx } from '../lib/fxRepair.js';
import fs from 'fs';
import path from 'path';
import { execFile } from 'child_process';
import { fileURLToPath } from 'url';
import db, { getStorageInfo } from '../database.js';

const router = Router();

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/** The endpoint as shown to the admin: the account id hidden, the rest (jurisdiction, host) kept */
function maskedEndpoint(raw: string | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    const host = u.hostname.replace(/^[a-f0-9]{12,}(?=\.)/i, m => `${m.slice(0, 4)}…`);
    return `${u.protocol}//${host}${u.pathname !== '/' ? u.pathname : ''}`;
  } catch { return '(not a valid address)'; }
}

/** Problems visible from the settings alone (no network) */
function endpointWarnings(raw: string | undefined): string[] {
  const out: string[] = [];
  if (!raw) return ['LITESTREAM_ENDPOINT is not set.'];
  let u: URL;
  try { u = new URL(raw.trim()); } catch { return ['LITESTREAM_ENDPOINT is not a valid https:// address.']; }
  if (u.protocol !== 'https:') out.push('The endpoint should start with https://');
  if (u.pathname && u.pathname !== '/') out.push(`The endpoint ends with "${u.pathname}" — remove it: it must stop at .cloudflarestorage.com (the bucket goes in LITESTREAM_BUCKET).`);
  if (/r2\.cloudflarestorage\.com$/i.test(u.hostname) && !/\.eu\.r2\./i.test(u.hostname)) out.push('No ".eu." in the endpoint: a bucket created in the EU jurisdiction is only reachable at https://<account>.eu.r2.cloudflarestorage.com');
  if (raw !== raw.trim()) out.push('The endpoint has a space before or after it.');
  return out;
}

// POST /api/health/backup-check — admin: asks the bucket (via litestream) what it holds, and returns its answer
// POST /api/health/fx-repair (admin) — runs the EUR-value repair now (it also runs hourly)
router.post('/fx-repair', async (req: Request, res: Response) => {
  if (req.user?.role !== 'admin') { res.status(403).json({ error: 'Admin access required' }); return; }
  res.json(await repairStoredFx());
});

router.post('/backup-check', (req: Request, res: Response) => {
  if (req.user?.role !== 'admin') { res.status(403).json({ error: 'Admin access required' }); return; }
  const env = process.env;
  const settings = {
    active: !!env.LITESTREAM_ACTIVE,
    bucket: env.LITESTREAM_BUCKET || null,
    path: env.LITESTREAM_PATH || 'erp-db',
    endpoint: maskedEndpoint(env.LITESTREAM_ENDPOINT),
    key_id_set: !!env.LITESTREAM_ACCESS_KEY_ID,
    secret_set: !!env.LITESTREAM_SECRET_ACCESS_KEY,
    key_id_length: (env.LITESTREAM_ACCESS_KEY_ID || '').trim().length,
  };
  const warnings = endpointWarnings(env.LITESTREAM_ENDPOINT);
  if (settings.key_id_set && settings.key_id_length !== 32) warnings.push(`The Access Key ID is ${settings.key_id_length} characters long — an R2 Access Key ID has 32. Check it was copied whole (not the token value).`);
  if (!settings.bucket) warnings.push('LITESTREAM_BUCKET is not set.');
  if (!settings.secret_set) warnings.push('LITESTREAM_SECRET_ACCESS_KEY is not set.');
  const bin = path.join(REPO_ROOT, 'bin', 'litestream');
  if (!fs.existsSync(bin)) { res.json({ settings, warnings: [...warnings, 'The litestream program is missing on the server (its download failed at build) — redeploy.'], ok: false, output: '' }); return; }
  const dbPath = env.DB_PATH || '';
  const childEnv = { ...env, LITESTREAM_PATH: settings.path, LITESTREAM_REGION: env.LITESTREAM_REGION || 'auto' };
  execFile(bin, ['generations', '-config', path.join(REPO_ROOT, 'litestream.yml'), dbPath], { env: childEnv, timeout: 25000, cwd: REPO_ROOT }, (err, stdout, stderr) => {
    let output = `${stdout || ''}${stderr || ''}`.trim();
    // never echo a key back
    for (const k of [env.LITESTREAM_SECRET_ACCESS_KEY, env.LITESTREAM_ACCESS_KEY_ID]) if (k && k.length > 4) output = output.split(k).join('***');
    const lines = output.split('\n').filter(l => l.trim());
    const hasGeneration = lines.some(l => /^s3\s+[0-9a-f]{16}/i.test(l.trim()));
    // litestream exits 0 even when the bucket refused it — the error is in the log line
    const failed = !!err || /level=ERROR/.test(output);
    res.json({
      settings, warnings,
      ok: !failed && hasGeneration,
      empty: !failed && !hasGeneration,
      failed,
      output: output.slice(0, 4000) || (err ? String(err.message || err) : ''),
    });
  });
});

// GET /api/health/storage — admin-only diagnostic that exposes the resolved
// persistence paths, DB file size, and key row counts. Use this in production
// to verify that DB_PATH / UPLOADS_PATH / BACKUPS_PATH point at a persistent
// volume and that data is actually being preserved across deploys.
router.get('/storage', (req: Request, res: Response) => {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  const info = getStorageInfo();
  const counts: Record<string, number | null> = {};
  for (const t of ['operations', 'invoices', 'orders', 'customers', 'suppliers', 'operation_documents', 'wire_transfers', 'payments', 'working_capital_forecasts']) {
    try {
      const r = db.prepare(`SELECT COUNT(*) as c FROM ${t}`).get() as any;
      counts[t] = Number(r?.c ?? 0);
    } catch {
      counts[t] = null;
    }
  }
  // Dangling references are invisible in normal use; surface the count here
  let fkViolations: number | null = null;
  try {
    fkViolations = (db.prepare('PRAGMA foreign_key_check').all() as any[]).length;
  } catch {
    fkViolations = null;
  }

  let uploadsSize = 0;
  let uploadsCount = 0;
  try {
    const walk = (dir: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = `${dir}/${entry.name}`;
        if (entry.isDirectory()) walk(full);
        else if (entry.isFile()) {
          try {
            uploadsSize += fs.statSync(full).size;
            uploadsCount += 1;
          } catch {}
        }
      }
    };
    walk(info.uploads_path);
  } catch {}

  res.json({
    ...info,
    disk: diskBreakdown(info),
    row_counts: counts,
    foreign_key_violations: fkViolations,
    uploads_file_count: uploadsCount,
    uploads_total_bytes: uploadsSize,
  });
});

/** Size and file count of a folder (or file), leaving out the `skip` folders. */
function sizeOf(target: string, skip: Set<string>): { bytes: number; files: number } {
  let bytes = 0, files = 0;
  const walk = (p: string) => {
    if (skip.has(p)) return;
    let st: fs.Stats;
    try { st = fs.lstatSync(p); } catch { return; }
    if (st.isDirectory()) {
      let entries: string[] = [];
      try { entries = fs.readdirSync(p); } catch { return; }
      for (const e of entries) walk(path.join(p, e));
    } else if (st.isFile()) { bytes += st.size; files += 1; }
  };
  walk(target);
  return { bytes, files };
}

const UPLOAD_LABELS: Record<string, string> = {
  archive: 'Archive (deleted / replaced files)',
  'operation-docs': 'Operation & NCO documents',
  invoices: 'Customer & supplier invoices',
  'wire-transfers': 'Wire transfers',
  orders: 'Order documents',
  'supplier-docs': 'Supplier documents',
  'product-docs': 'Product documents library',
  'batch-documents': 'Batch documents',
  'technology-expenses': 'Technology expenses',
};

/**
 * Where the disk space goes: the database (and the supplier invoice PDFs kept
 * inside it), its safety copies, the saved backups and each uploads folder;
 * plus the rest of the volume when all three paths share one folder.
 */
function diskBreakdown(info: ReturnType<typeof getStorageInfo>) {
  const dbFile = path.resolve(info.db_path);
  const dataDir = path.dirname(dbFile);
  const uploads = path.resolve(info.uploads_path);
  const backups = path.resolve(info.backups_path);
  const inside = (child: string, parent: string) => child !== parent && child.startsWith(parent + path.sep);
  const items: Array<{ label: string; bytes: number; files: number; hint?: string }> = [];

  const dbSize = sizeOf(dbFile, new Set());
  for (const extra of [dbFile + '-wal', dbFile + '-shm']) { const x = sizeOf(extra, new Set()); dbSize.bytes += x.bytes; }
  let pdfBytes = 0;
  try { pdfBytes = Number((db.prepare('SELECT COALESCE(SUM(LENGTH(embedded_pdf)), 0) AS b FROM demo_invoices WHERE embedded_pdf IS NOT NULL').get() as any)?.b || 0); } catch { /* no table */ }
  items.push({ label: 'Database', ...dbSize,
    hint: pdfBytes ? `about ${(pdfBytes / 1048576).toFixed(0)} MB of it is supplier invoice PDFs stored inside the database` : undefined });

  const nestedSkip = new Set([dbFile, dbFile + '-wal', dbFile + '-shm', uploads, backups]);
  const copies = sizeOf(dataDir, nestedSkip);
  if (copies.files) items.push({ label: 'Database safety copies', ...copies, hint: 'Earlier copies of the database kept in case the main file is damaged (how many: Railway variable DB_BACKUP_RETENTION, default 1)' });

  const backupSize = sizeOf(backups, new Set());
  items.push({ label: 'Saved backups', ...backupSize, hint: 'The scheduled backups (Settings → Backup → Saved backups: delete them or keep fewer); each is a ZIP of the database and every uploaded file' });

  const uploadsSkip = new Set([backups, dbFile]);
  let entries: string[] = [];
  try { entries = fs.readdirSync(uploads); } catch { /* no uploads yet */ }
  for (const name of entries.sort()) {
    const full = path.join(uploads, name);
    if (uploadsSkip.has(full)) continue;
    const size = sizeOf(full, uploadsSkip);
    if (size.bytes) items.push({ label: UPLOAD_LABELS[name] || `Uploads: ${name}`, ...size });
  }

  // The rest of the volume, when the three paths share a persistent folder
  let other: { bytes: number; files: number } | null = null;
  let root: string | null = null;
  if (info.db_path_from_env && info.uploads_path_from_env && info.backups_path_from_env) {
    const parts = [dataDir, uploads, backups].map(p => p.split(path.sep));
    const common: string[] = [];
    for (let i = 0; parts.every(p => i < p.length && p[i] === parts[0][i]); i++) common.push(parts[0][i]);
    root = common.join(path.sep) || null;
    if (root && root !== path.sep) {
      const total = sizeOf(root, new Set());
      const counted = items.reduce((s, x) => s + x.bytes, 0);
      other = { bytes: Math.max(0, total.bytes - counted), files: Math.max(0, total.files - items.reduce((s, x) => s + x.files, 0)) };
      if (other.bytes > 1048576) items.push({ label: 'Other files on the volume', ...other, hint: `Not in the database, uploads or backups folders (under ${root})` });
    } else root = null;
  }

  items.sort((a, b) => b.bytes - a.bytes);
  return {
    items,
    total_bytes: items.reduce((s, x) => s + x.bytes, 0),
    root,
    backups_inside_uploads: inside(backups, uploads),
  };
}

export default router;
