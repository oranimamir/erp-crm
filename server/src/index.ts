import 'dotenv/config';
import './lib/asyncErrors.js';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import { rateLimit, ipKeyGenerator } from 'express-rate-limit';
import path from 'path';
import { fileURLToPath } from 'url';
import db, { initializeDatabase } from './database.js';
import { backfillEstimatedPaymentDates } from './lib/paymentTerms.js';
import { fileAllUnfiledGenerated } from './lib/fileGenerated.js';
import { applySupplierAliases, consolidateDuplicateSuppliers, rekeyAliases, tidyMappingNames } from './lib/supplierAliases.js';
import { authenticateToken } from './middleware/auth.js';
import authRoutes from './routes/auth.js';
import customerRoutes from './routes/customers.js';
import supplierRoutes from './routes/suppliers.js';
import invoiceRoutes from './routes/invoices.js';
import invoiceScanRoutes from './routes/invoice-scan.js';
import paymentRoutes from './routes/payments.js';
import orderRoutes from './routes/orders.js';
import orderScanRoutes from './routes/order-scan.js';
import orderConfirmationRoutes from './routes/order-confirmations.js';
import proformaInvoiceRoutes from './routes/proforma-invoices.js';
import invoiceDocumentRoutes, { backfillRecordedInvoices } from './routes/invoice-documents.js';
import { scheduleAmountCheck } from './lib/invoiceAmountCheck.js';
import purchaseOrderRoutes from './routes/purchase-orders.js';
import declarationRoutes from './routes/declarations.js';
import packingListRoutes, { backfillPackingListFiling } from './routes/packing-lists.js';
import settingsRoutes from './routes/settings.js';
import companyEntityRoutes from './routes/company-entities.js';
import shipmentRoutes from './routes/shipments.js';
import dashboardRoutes from './routes/dashboard.js';
import fileRoutes from './routes/files.js';
import userRoutes from './routes/users.js';
import inventoryRoutes from './routes/inventory.js';
import productionRoutes from './routes/production.js';
import wireTransferScanRoutes from './routes/wire-transfer-scan.js';
import blScanRoutes from './routes/bl-scan.js';
import productRoutes from './routes/products.js';
import productDocumentRoutes from './routes/product-documents.js';
import invoiceGenerateRoutes from './routes/invoice-generate.js';
import invoiceTemplateRoutes from './routes/invoice-template.js';
import operationRoutes from './routes/operations.js';
import nonCommercialOperationRoutes from './routes/non-commercial-operations.js';
import technologyOperationRoutes, { repairExpenseFx } from './routes/technology-operations.js';
import purchaseOperationRoutes from './routes/purchase-operations.js';
import analyticsRoutes from './routes/analytics.js';
import packagingRoutes from './routes/packaging.js';
import backupRoutes, { backupDownloadByLink } from './routes/backup.js';
import warehouseStockRoutes from './routes/warehouse-stock.js';
import notificationRoutes from './routes/notifications.js';
import demoExpenseRoutes, { backfillDemoInvoicesFx, backfillDemoInvoicesHash } from './routes/demo-expenses.js';
import { migrateEmbeddedPdfs } from './lib/demoPdf.js';
import employeeExpenseRoutes, { backfillEmployeeExpensesHash } from './routes/employee-expenses.js';
import workingCapitalRoutes from './routes/working-capital.js';
import healthRoutes from './routes/health.js';
import archiveRoutes from './routes/archive.js';
import askRoutes, { purgeOldAskQueries } from './routes/ask.js';
import cron from 'node-cron';
import { markOverdueInvoices } from './lib/overdue.js';
import { checkEmailForStockUpdates } from './lib/email-stock.js';
import { startBackupScheduler, buildCronExpr } from './lib/backup-scheduler.js';
import { pruneBackups } from './lib/backup.js';
import { startBackupEmailScheduler, getBackupEmailSettings, saveBackupEmailSettings } from './lib/backupEmail.js';
import { purgeOldArchive, ARCHIVE_KEEP_DAYS } from './lib/archive.js';
import { securityLog, pruneSecurityLog } from './lib/securityLog.js';
import { startRevenueReportScheduler } from './lib/revenueReport.js';
import { repairStoredFx } from './lib/fxRepair.js';
import { alignPaymentDates } from './lib/wireSplit.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
// Railway fronts the app with one proxy hop; without this every client shares
// the proxy's IP and the per-IP rate limits below throttle everyone at once
app.set('trust proxy', 1);
const PORT = process.env.PORT || 3001;

// Require JWT_SECRET in production; warn loudly in development
if (!process.env.JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    console.error('FATAL: JWT_SECRET environment variable is not set. Refusing to start in production.');
    process.exit(1);
  } else {
    console.warn('⚠️  JWT_SECRET is not set — using insecure default. Set it in your .env file.');
  }
}

// ── Security headers ────────────────────────────────────────────────────────
// The CSP is the backstop against XSS: injected script must not run or reach
// another host (the session itself is an httpOnly cookie scripts can't read).
// blob: covers PDF/image previews, which are object URLs of fetched files.
app.use(helmet({
  crossOriginEmbedderPolicy: false, // Allow file previews/embeds
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      scriptSrcAttr: ["'none'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com', 'data:'],
      imgSrc: ["'self'", 'data:', 'blob:'],
      frameSrc: ["'self'", 'blob:'],
      objectSrc: ["'self'", 'blob:'],
      workerSrc: ["'self'", 'blob:'],
      connectSrc: ["'self'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      frameAncestors: ["'self'"],
    },
  },
}));

// ── CORS ────────────────────────────────────────────────────────────────────
const allowedOrigins = process.env.APP_URL
  ? [process.env.APP_URL, 'http://localhost:5173', 'http://localhost:3001']
  : ['http://localhost:5173', 'http://localhost:3001']; // Restrict to localhost even in dev

app.use(cors({
  origin: allowedOrigins,
  credentials: true,
  maxAge: 86400, // Cache preflight for 24h
}));

// ── Compression ──────────────────────────────────────────────────────────────
// JSON and the app's script / style files shrink 3–5x; PDFs, images and ZIPs
// are left as they are (already compressed)
app.use(compression());

// ── Body parsing ─────────────────────────────────────────────────────────────
// The public auth endpoints only ever take a few short fields — cap them so an
// anonymous caller can't make the server parse a 50MB body. Only the supplier
// invoice import sends large JSON (every invoice's PDF, base64); everything
// else is form data, so 5 MB is plenty (file uploads go through multer).
app.use('/api/auth', express.json({ limit: '20kb' }));
app.use('/api/demo-expenses', express.json({ limit: '50mb' }));
app.use(express.json({ limit: '5mb' }));

// ── Rate limiters ─────────────────────────────────────────────────────────────

// Sign-in limits are counted per person (IP + username / user id), so colleagues
// behind the office's one IP don't lock each other out; a looser cap per IP
// alone still stops one machine trying many accounts.
const ipKey = (req: any) => ipKeyGenerator(String(req.ip || ''));
const nameKey = (req: any) => {
  const b = req.body || {};
  const who = typeof b.username === 'string' ? `u:${b.username.trim().toLowerCase().slice(0, 80)}`
    : (b.user_id != null ? `id:${String(b.user_id).slice(0, 20)}` : (typeof b.token === 'string' ? `t:${b.token.slice(0, 16)}` : ''));
  return `${ipKey(req)}|${who}`;
};
// Login / invitation / resend — 20 per 15 min per person, 100 per IP
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  keyGenerator: nameKey,
  message: { error: 'Too many login attempts. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const authIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100,
  keyGenerator: ipKey,
  message: { error: 'Too many login attempts from this network. Please try again in 15 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Code verification — 5 per 10 min per person (on top of the 5-per-code and
// 10-per-30-min per-user locks in routes/auth.ts), 30 per IP
const otpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 5,
  keyGenerator: nameKey,
  message: { error: 'Too many OTP attempts. Please try again in 10 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});
const otpIpLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  keyGenerator: ipKey,
  message: { error: 'Too many OTP attempts from this network. Please try again in 10 minutes.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// General API limiter — 300 req per minute per IP
const apiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 300,
  message: { error: 'Too many requests. Please slow down.' },
  standardHeaders: true,
  legacyHeaders: false,
});

// Initialize database (the time each startup stage takes is logged, so a slow one shows in the deploy log)
const bootAt = Date.now();
await initializeDatabase();
db.startPeriodicSave();
const dbReadyAt = Date.now();

// Operations invoiced before estimates were derived automatically still have an
// empty payment date; fill those in once so the cash-flow forecasts see them.
// Order confirmations / supplier POs generated before their order had an
// operation: file them under it so they show in its Documents
try {
  const filedDocs = fileAllUnfiledGenerated();
  if (filedDocs > 0) { console.log(`[startup] Filed ${filedDocs} generated OC / PO document(s) under their operation`); db.saveToDisk(); }
} catch (err: any) { console.error('[startup] filing generated documents failed:', err?.message || err); }

// Supplier merges stick: names merged away are put under the kept name
try {
  rekeyAliases();
  tidyMappingNames();
  const renamed = applySupplierAliases();
  if (renamed > 0) console.log(`[startup] ${renamed} supplier invoice(s) put under their merged supplier name`);
  const dup = consolidateDuplicateSuppliers();
  if (dup.groups > 0) console.log(`[startup] Combined ${dup.groups} duplicated supplier record(s), ${dup.movedDocuments} document(s) moved`);
  db.saveToDisk();
} catch (err: any) { console.error('[startup] supplier aliases failed:', err?.message || err); }

try {
  const filled = backfillEstimatedPaymentDates(db);
  if (filled > 0) {
    console.log(`[startup] Derived estimated payment date for ${filled} operation(s)`);
    db.saveToDisk();
  }
} catch (err: any) {
  console.warn('[startup] Estimated payment date backfill skipped:', err?.message || err);
}

// Run the legacy hash backfills now that the DB is ready. These used to live
// at module-import time and threw "Cannot read properties of undefined (reading
// 'prepare')" because db.sqlDb didn't exist yet — see deploy logs from 2026-05.
backfillDemoInvoicesHash();
// Supplier invoice PDFs out of the database into uploads/supplier-invoices (verified, then the copy is cleared)
migrateEmbeddedPdfs();
backfillEmployeeExpensesHash();

// Amounts in another currency with no EUR value, or one taken 1:1 when a rate lookup
// failed, get the rate of their date — 1 minute after startup, then hourly (lib/fxRepair.ts)
setTimeout(() => { void repairStoredFx(); }, 60_000).unref();
// The wire date is the payment date: paid invoices whose payment date is not their earliest wire's are put on it
try { alignPaymentDates(); } catch (e: any) { console.warn('[payment-dates] failed:', e?.message || e); }
cron.schedule('17 * * * *', () => {
  void repairStoredFx()
    .then(() => backfillDemoInvoicesFx())
    .then(() => repairExpenseFx())
    .then(() => { alignPaymentDates(); })
    .catch((err: any) => console.warn('[fx-repair] hourly run failed:', err?.message || err));
});

// Schedule backup based on DB-stored schedule (default: weekly Sunday 02:00 UTC)
{
  const schedRow = db.prepare("SELECT value FROM app_settings WHERE key = 'backup_schedule'").get() as any;
  const sched = schedRow ? JSON.parse(schedRow.value) : { frequency: 'weekly', day: 0, hour: 2, minute: 0 };
  startBackupScheduler(buildCronExpr(sched));
  // Older saved backups beyond the number to keep are removed at startup too (they fill the volume)
  try {
    const gone = pruneBackups();
    if (gone.length) console.log(`[Backup] Removed ${gone.length} older saved backup(s): ${gone.join(', ')}`);
  } catch (err) { console.warn('[Backup] prune at startup failed:', err); }
}

// Dec 2026 privacy review: emailed backups leave full copies of the data in
// mailboxes (and the database no longer fits an email), so the weekly email is
// paused once; an admin can turn it back on in User Management → Backups
try {
  const done = db.prepare("SELECT value FROM app_settings WHERE key = 'backup_email_paused_2026_12'").get();
  if (!done) {
    const cur = getBackupEmailSettings();
    if (cur.enabled) { saveBackupEmailSettings({ ...cur, enabled: false }); console.log('[BackupEmail] weekly backup email paused (privacy review) — can be turned back on in User Management → Backups'); }
    db.prepare("INSERT OR REPLACE INTO app_settings (key, value) VALUES ('backup_email_paused_2026_12', '1')").run();
  }
} catch (err) { console.warn('[BackupEmail] one-time pause failed:', err); }

// The weekly backup by email — Monday 06:00 Brussels time unless an admin changed it
try { startBackupEmailScheduler(); } catch (err) { console.warn('[BackupEmail] scheduler not started:', err); }

// The daily revenue workbook by email — 07:00 Brussels time unless an admin changed it
try { startRevenueReportScheduler(); } catch (err) { console.warn('[RevenueReport] scheduler not started:', err); }

// Sent invoices past their due date become overdue — at startup, then nightly
{
  const run = () => {
    try {
      const n = markOverdueInvoices();
      if (n) console.log(`[overdue] marked ${n} invoice(s) overdue`);
    } catch (err) { console.error('[overdue]', err); }
  };
  run();
  cron.schedule('5 0 * * *', run);
}

// Retention (GDPR data minimisation) — 03:20 daily and 2 minutes after startup:
// archived (deleted / replaced) files after ${ARCHIVE_KEEP_DAYS} days, login codes
// after a day, the security log after 2 years
{
  const run = () => {
    const a = purgeOldArchive();
    if (a.count) {
      console.log(`[retention] removed ${a.count} archived file(s) older than ${ARCHIVE_KEEP_DAYS} days (${(a.bytes / 1048576).toFixed(1)} MB)`);
      securityLog('archive_purged', `${a.count} archived file(s) older than ${ARCHIVE_KEEP_DAYS} days removed for good`, { userId: null, userName: 'System' });
    }
    try {
      const otps = db.prepare(`DELETE FROM login_otps WHERE datetime(created_at) < datetime('now', '-1 day')`).run().changes;
      if (otps) console.log(`[retention] removed ${otps} old login code(s)`);
    } catch (err) { console.warn('[retention] login codes:', err); }
    try {
      const acts = db.prepare(`DELETE FROM activity_log WHERE datetime(created_at) < datetime('now', '-3 months')`).run().changes;
      if (acts) console.log(`[retention] removed ${acts} notification(s) older than 3 months`);
    } catch (err) { console.warn('[retention] notifications:', err); }
    try {
      const asks = purgeOldAskQueries();
      if (asks) console.log(`[retention] removed ${asks} Ask AI question(s) older than 3 months`);
    } catch (err) { console.warn('[retention] ask ai:', err); }
    const sec = pruneSecurityLog();
    if (sec) console.log(`[retention] removed ${sec} security log entries older than 2 years`);
  };
  setTimeout(run, 2 * 60 * 1000).unref();
  cron.schedule('20 3 * * *', run, { timezone: 'Europe/Brussels' });
}

// Poll inbox for warehouse stock CSV every 15 minutes
cron.schedule('*/15 * * * *', () => {
  if (process.env.STOCK_EMAIL_USER) {
    checkEmailForStockUpdates().catch(err => console.error('[Email stock]', err));
  }
});

// ── Public routes (with rate limiting) ───────────────────────────────────────
// Public status check for the uptime monitor: answers 200 only when the
// database answers too; tells nothing about the data
app.get('/api/ping', (_req, res) => {
  try {
    db.prepare('SELECT 1').get();
    res.setHeader('Cache-Control', 'no-store');
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.use('/api/auth/login', authIpLimiter, authLimiter);
app.use('/api/auth/verify-otp', otpIpLimiter, otpLimiter);
app.use('/api/auth/accept-invite', authIpLimiter, authLimiter);
app.use('/api/auth/resend-otp', authIpLimiter, authLimiter);
app.use('/api/auth/invite-info', authIpLimiter);
app.use('/api/auth', authRoutes);

// ── Protected routes ──────────────────────────────────────────────────────────
app.use('/api', apiLimiter);
app.use('/api/customers', authenticateToken, customerRoutes);
app.use('/api/suppliers', authenticateToken, supplierRoutes);
app.use('/api/invoices/scan', authenticateToken, invoiceScanRoutes);
app.use('/api/invoices', authenticateToken, invoiceRoutes);
app.use('/api/payments', authenticateToken, paymentRoutes);
app.use('/api/orders/scan', authenticateToken, orderScanRoutes);
app.use('/api/order-confirmations', authenticateToken, orderConfirmationRoutes);
app.use('/api/proforma-invoices', authenticateToken, proformaInvoiceRoutes);
app.use('/api/invoice-documents', authenticateToken, invoiceDocumentRoutes);
app.use('/api/purchase-orders', authenticateToken, purchaseOrderRoutes);
app.use('/api/declarations', authenticateToken, declarationRoutes);
app.use('/api/packing-lists', authenticateToken, packingListRoutes);
app.use('/api/company-entities', authenticateToken, companyEntityRoutes);
app.use('/api/orders', authenticateToken, orderRoutes);
app.use('/api/shipments', authenticateToken, shipmentRoutes);
app.use('/api/dashboard', authenticateToken, dashboardRoutes);
app.use('/api/files', authenticateToken, fileRoutes);
app.use('/api/users', authenticateToken, userRoutes);
app.use('/api/inventory', authenticateToken, inventoryRoutes);
app.use('/api/production', authenticateToken, productionRoutes);
app.use('/api/wire-transfers/scan', authenticateToken, wireTransferScanRoutes);
app.use('/api/bl-scan', authenticateToken, blScanRoutes);
app.use('/api/products', authenticateToken, productRoutes);
app.use('/api/product-documents', authenticateToken, productDocumentRoutes);
app.use('/api/invoice-generate', authenticateToken, invoiceGenerateRoutes);
app.use('/api/invoice-template', authenticateToken, invoiceTemplateRoutes);
app.use('/api/operations', authenticateToken, operationRoutes);
app.use('/api/non-commercial-operations', authenticateToken, nonCommercialOperationRoutes);
app.use('/api/technology-operations', authenticateToken, technologyOperationRoutes);
app.use('/api/purchase-operations', authenticateToken, purchaseOperationRoutes);
app.use('/api/analytics', authenticateToken, analyticsRoutes);
app.use('/api/packaging', authenticateToken, packagingRoutes);
// A signed 5-minute link (no session header — the browser opens it itself)
app.get('/api/backup-download/:token', backupDownloadByLink);
app.use('/api/backup', authenticateToken, backupRoutes);
app.use('/api/settings', authenticateToken, settingsRoutes);
app.use('/api/warehouse-stock', authenticateToken, warehouseStockRoutes);
app.use('/api/notifications', authenticateToken, notificationRoutes);
app.use('/api/demo-expenses', authenticateToken, demoExpenseRoutes);
app.use('/api/employee-expenses', authenticateToken, employeeExpenseRoutes);
app.use('/api/working-capital', authenticateToken, workingCapitalRoutes);
app.use('/api/health', authenticateToken, healthRoutes);
app.use('/api/archive', authenticateToken, archiveRoutes);
app.use('/api/ask', authenticateToken, askRoutes);

// ── Serve built client in production ─────────────────────────────────────────
const clientDist = path.join(__dirname, '..', '..', 'client', 'dist');
// Built files carry a content hash in their name, so they never change: the
// browser keeps them for a year. index.html is always checked, so a new
// version is picked up on the next load.
app.use('/assets', express.static(path.join(clientDist, 'assets'), { immutable: true, maxAge: '365d', fallthrough: false }));
app.use(express.static(clientDist, {
  setHeaders: (res, filePath) => { if (filePath.endsWith('.html')) res.setHeader('Cache-Control', 'no-cache'); },
}));

// An unmatched /api path must not fall through to the SPA fallback below —
// callers would get index.html with a 200 and a confusing JSON parse error.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ── Error handling ────────────────────────────────────────────────────────────
app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
  // Log full error server-side only — never expose stack traces or DB details to clients
  console.error('[Error]', err?.message || err);
  if (res.headersSent) return;

  if (err.code === 'LIMIT_FILE_SIZE') {
    res.status(400).json({ error: 'File too large for this upload (10 MB for documents, 100 MB for supplier documents / ZIPs).' });
    return;
  }
  // A malformed request body is the caller's mistake, not a server fault
  if (err.type === 'entity.parse.failed' || err instanceof SyntaxError) {
    res.status(400).json({ error: 'Malformed request body' });
    return;
  }
  // A missing /assets file (an old version's file name after a deploy) — a plain 404
  if (err.status === 404 || err.statusCode === 404) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (err.type === 'entity.too.large') {
    res.status(413).json({ error: 'Request body too large' });
    return;
  }
  // Safe user-facing multer/upload errors
  // A field sent as an object / array where text or a number belongs — the
  // database refuses to store it; tell the caller instead of a 500
  // (sql.js throws a bare string, better-sqlite3 an Error — both carry this text)
  if (String(err?.message ?? err).includes('tried to bind a value of an unknown type')) {
    res.status(400).json({ error: 'Invalid value in the request' });
    return;
  }
  if (err.message?.includes('Only PDF') || err.message?.includes('files are allowed') || err.message?.includes('are not allowed')) {
    res.status(400).json({ error: err.message });
    return;
  }
  res.status(500).json({ error: 'An unexpected error occurred. Please try again.' });
});

// ── SPA fallback ──────────────────────────────────────────────────────────────
app.get('*', (_req, res) => {
  res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(clientDist, 'index.html'));
});

const server = app.listen(PORT, () => {
  console.log(`Server running on http://localhost:${PORT}`);
  console.log(`[startup] ready in ${((Date.now() - bootAt) / 1000).toFixed(1)} s — database ${((dbReadyAt - bootAt) / 1000).toFixed(1)} s, startup repairs ${((Date.now() - dbReadyAt) / 1000).toFixed(1)} s`);
  // Generated invoices from before they were filed alongside recorded invoices
  backfillRecordedInvoices()
    .then(() => backfillPackingListFiling())
    .then(() => db.saveToDisk())
    .then(() => scheduleAmountCheck())
    .catch((err: any) => console.warn('[startup] Recorded-invoice backfill skipped:', err?.message || err));
  // Technology expenses in another currency stored without a real EUR value (a failed rate lookup gave 1:1) get one
  setTimeout(() => { repairExpenseFx().catch((err: any) => console.warn('[technology] FX repair failed:', err?.message || err)); }, 90_000);
  // Fire-and-forget: normalize any non-EUR demo invoices that still
  // lack an eur_amount (e.g. uploaded before the multi-currency fix).
  backfillDemoInvoicesFx()
    .then((r) => {
      if (r.scanned > 0) {
        console.log(`[startup-fx-backfill] scanned=${r.scanned} updated=${r.updated} failed=${r.failed}`);
      }
    })
    .catch((err) => console.warn('[startup-fx-backfill] error:', err));
});

// Flush the in-memory SQLite to disk on shutdown — Railway sends SIGTERM before
// each redeploy. Without this, any write within the 100ms debounce window is lost.
function gracefulShutdown(signal: string) {
  console.log(`[shutdown] Received ${signal} — flushing DB to disk...`);
  try {
    db.flushSync();
    console.log('[shutdown] DB flushed.');
  } catch (err: any) {
    console.error('[shutdown] DB flush failed:', err?.message ?? err);
  }
  server.close(() => {
    console.log('[shutdown] HTTP server closed. Exiting.');
    process.exit(0);
  });
  // Hard timeout in case server.close hangs
  setTimeout(() => process.exit(0), 5_000).unref();
}
process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
process.on('SIGINT',  () => gracefulShutdown('SIGINT'));
