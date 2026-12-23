/**
 * Puts a real EUR value on stored amounts in another currency that have none, or one
 * taken 1:1 (fx_rate = 1 on a non-EUR amount = a rate lookup that failed — no currency
 * is worth exactly one euro). Customer invoices (and their recorded payments), wire
 * transfers, working-capital forecasts. Supplier invoices (`backfillDemoInvoicesFx`) and
 * technology expenses (`repairExpenseFx`) have their own. Rate of the row's own date;
 * a row with no rate available is left for the next run (hourly + at startup).
 */
import db from '../database.js';
import { getEurRateOrNull } from './fx.js';

const NON_EUR_NO_RATE = `(fx_rate IS NULL OR fx_rate = 1 OR eur_amount IS NULL)`;
const day = (d: unknown): string => {
  const s = String(d || '').slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(s) ? s : 'latest';
};
const r2 = (n: number) => Math.round(n * 100) / 100;

export interface FxRepairResult { invoices: number; payments: number; wires: number; forecasts: number; waiting: number; stopped?: string }

let running = false;

export async function repairStoredFx(): Promise<FxRepairResult> {
  const out: FxRepairResult = { invoices: 0, payments: 0, wires: 0, forecasts: 0, waiting: 0 };
  if (running) return out;
  running = true;
  // The services down → every lookup waits on timeouts; stop after a few misses in a row
  let misses = 0;
  const rate = async (cur: string, date: string): Promise<number | null> => {
    if (misses >= 5) return null;
    const r = await getEurRateOrNull(cur, date);
    misses = r == null ? misses + 1 : 0;
    return r;
  };
  try {
    // 1. Customer / supplier invoices (blank currency = USD, as everywhere else)
    const invoices = db.prepare(`
      SELECT id, amount, UPPER(COALESCE(NULLIF(currency, ''), 'USD')) AS cur, invoice_date, created_at
      FROM invoices WHERE UPPER(COALESCE(NULLIF(currency, ''), 'USD')) != 'EUR' AND ${NON_EUR_NO_RATE}`).all() as any[];
    for (const inv of invoices) {
      const fx = await rate(inv.cur, day(inv.invoice_date || inv.created_at));
      if (fx == null) { out.waiting++; continue; }
      db.prepare('UPDATE invoices SET fx_rate = ?, eur_amount = ? WHERE id = ?').run(fx, r2((Number(inv.amount) || 0) * fx), inv.id);
      out.invoices++;
    }

    // 1b. The EUR value is the rate of the INVOICE DATE: a stored rate of another day
    //     (taken on upload / creation before the date was known, or before the date was
    //     corrected) is put back on the invoice date's rate
    const dated = db.prepare(`
      SELECT id, amount, fx_rate, UPPER(COALESCE(NULLIF(currency, ''), 'USD')) AS cur, invoice_date
      FROM invoices WHERE UPPER(COALESCE(NULLIF(currency, ''), 'USD')) != 'EUR'
        AND fx_rate IS NOT NULL AND fx_rate != 1 AND invoice_date IS NOT NULL AND invoice_date != ''`).all() as any[];
    for (const inv of dated) {
      const d = day(inv.invoice_date);
      if (d === 'latest') continue;
      const fx = await rate(inv.cur, d);
      if (fx == null) continue;
      if (Math.abs(Number(inv.fx_rate) - fx) / fx <= 0.0005) continue; // same day's rate
      db.prepare('UPDATE invoices SET fx_rate = ?, eur_amount = ? WHERE id = ?').run(fx, r2((Number(inv.amount) || 0) * fx), inv.id);
      out.invoices++;
    }

    // 2. Recorded payments carry the invoice's rate (no currency of their own)
    out.payments = db.prepare(`
      UPDATE payments SET
        fx_rate = (SELECT i.fx_rate FROM invoices i WHERE i.id = payments.invoice_id),
        eur_amount = ROUND(payments.amount * (SELECT i.fx_rate FROM invoices i WHERE i.id = payments.invoice_id), 2)
      WHERE invoice_id IN (
        SELECT i.id FROM invoices i
        WHERE UPPER(COALESCE(NULLIF(i.currency, ''), 'USD')) != 'EUR' AND i.fx_rate IS NOT NULL AND i.fx_rate != 1)
        AND (payments.fx_rate IS NULL OR payments.fx_rate = 1 OR payments.eur_amount IS NULL
             OR payments.fx_rate != (SELECT i.fx_rate FROM invoices i WHERE i.id = payments.invoice_id))`).run().changes;

    // 3. Wire transfers — their own currency (blank = the invoice's); same currency as the
    //    invoice → the invoice's rate (book value), else the rate of the invoice date
    const wires = db.prepare(`
      SELECT wt.id, wt.amount, wt.transfer_date, wt.created_at,
             UPPER(COALESCE(NULLIF(wt.currency, ''), NULLIF(i.currency, ''), 'USD')) AS cur,
             UPPER(COALESCE(NULLIF(i.currency, ''), 'USD')) AS inv_cur, i.fx_rate AS inv_fx, i.invoice_date, wt.fx_rate AS wt_fx
      FROM wire_transfers wt JOIN invoices i ON i.id = wt.invoice_id
      WHERE UPPER(COALESCE(NULLIF(wt.currency, ''), NULLIF(i.currency, ''), 'USD')) != 'EUR'`).all() as any[];
    for (const w of wires) {
      const missing = w.wt_fx == null || w.wt_fx === 1;
      const sameCur = w.cur === w.inv_cur && w.inv_fx != null && w.inv_fx !== 1;
      // Rows that already carry a rate are only checked against the invoice (same currency) or its date
      if (!missing && !sameCur && !w.invoice_date) continue;
      const fx = sameCur ? w.inv_fx : await rate(w.cur, day(w.invoice_date || w.transfer_date || w.created_at));
      if (fx == null) { if (missing) out.waiting++; continue; }
      if (!missing && Math.abs(Number(w.wt_fx) - fx) / fx <= 0.0005) continue;
      db.prepare('UPDATE wire_transfers SET fx_rate = ?, eur_amount = ? WHERE id = ?').run(fx, r2((Number(w.amount) || 0) * fx), w.id);
      out.wires++;
    }

    // 4. Working-capital forecasts
    const forecasts = db.prepare(`
      SELECT id, amount, UPPER(currency) AS cur, expected_date FROM working_capital_forecasts
      WHERE UPPER(COALESCE(currency, 'EUR')) != 'EUR' AND ${NON_EUR_NO_RATE}`).all() as any[];
    for (const f of forecasts) {
      const fx = await rate(f.cur, day(f.expected_date));
      if (fx == null) { out.waiting++; continue; }
      db.prepare('UPDATE working_capital_forecasts SET fx_rate = ?, eur_amount = ? WHERE id = ?').run(fx, r2((Number(f.amount) || 0) * fx), f.id);
      out.forecasts++;
    }
    if (misses >= 5) out.stopped = 'exchange-rate services not answering — the rest waits for the next run';
  } catch (err: any) {
    console.error('[fx-repair] failed:', err?.message || err);
  } finally {
    running = false;
  }
  if (out.invoices || out.payments || out.wires || out.forecasts || out.waiting) {
    console.log(`[fx-repair] EUR values put right: ${out.invoices} invoice(s), ${out.payments} payment(s), ${out.wires} wire(s), ${out.forecasts} forecast(s)` +
      (out.waiting ? `; ${out.waiting} still without a rate` : '') + (out.stopped ? ` (${out.stopped})` : ''));
  }
  return out;
}
