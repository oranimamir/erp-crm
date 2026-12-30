import crypto from 'crypto';
import db from '../database.js';
import { balancesFor } from './invoiceBalance.js';
import { archiveStored } from './archive.js';

/**
 * One payment covering several invoices ("split wire"): one proof file, one
 * wire_transfers row per invoice with that invoice's share, all carrying the
 * same `split_group` (+ `split_total` = the whole payment). Each invoice is
 * paid on its own row, so balances, totals and exports count the money once.
 */

const round2 = (n: number) => Math.round(n * 100) / 100;

export function newSplitGroup(): string {
  return crypto.randomUUID();
}

/** Remove a wire proof file only once no wire row points at it any more (a split payment shares one file). */
export function archiveWireFileIfUnused(filePath: string | null | undefined, meta: { section: string; context: string; fileName?: string | null }, by?: any): void {
  if (!filePath) return;
  const still = (db.prepare('SELECT COUNT(*) AS n FROM wire_transfers WHERE file_path = ?').get(filePath) as any)?.n || 0;
  if (still > 0) return;
  archiveStored('wire-transfers', filePath, meta, by);
}

/** Invoice paid by a wire: status → paid (+ history), a delivered operation → completed. Already-paid invoices are left alone. */
/**
 * The date on the wire transfer is the date the invoice was paid (user rule). A paid invoice with wires
 * gets the earliest wire's date as its payment date — one invoice, or all of them (startup, hourly).
 * Returns how many invoices were changed.
 */
export function alignPaymentDates(invoiceId?: number): number {
  const rows = db.prepare(`SELECT i.id, i.invoice_number, i.payment_date, MIN(wt.transfer_date) AS wire_date
    FROM invoices i JOIN wire_transfers wt ON wt.invoice_id = i.id
    WHERE i.status = 'paid' AND wt.transfer_date IS NOT NULL AND wt.transfer_date != ''${invoiceId != null ? ' AND i.id = ?' : ''}
    GROUP BY i.id HAVING COALESCE(i.payment_date, '') != wire_date`).all(...(invoiceId != null ? [invoiceId] : [])) as any[];
  const upd = db.prepare(`UPDATE invoices SET payment_date = ?, updated_at = datetime('now') WHERE id = ?`);
  for (const r of rows) upd.run(r.wire_date, r.id);
  if (rows.length && invoiceId == null) {
    console.log(`[payment-dates] ${rows.length} invoice(s) put on their wire date: ` +
      rows.slice(0, 20).map(r => `${r.invoice_number} ${r.payment_date || '—'} → ${r.wire_date}`).join(', '));
  }
  return rows.length;
}

export function markPaidByWire(invoice: any, paymentDate: string, userId: number | null, note = 'Auto-paid via wire transfer upload'): void {
  if (invoice.status !== 'paid') {
    db.prepare(`UPDATE invoices SET status='paid', payment_date=?, updated_at=datetime('now') WHERE id=?`).run(paymentDate, invoice.id);
    db.prepare(`INSERT INTO status_history (entity_type, entity_id, old_status, new_status, changed_by, notes) VALUES ('invoice', ?, ?, 'paid', ?, ?)`)
      .run(invoice.id, invoice.status, userId, note);
  }
  // The wire date is the real payment date (user rule): the invoice's payment date = its earliest wire
  alignPaymentDates(invoice.id);
  if (invoice.operation_id) {
    const op = db.prepare('SELECT status FROM operations WHERE id = ?').get(invoice.operation_id) as any;
    if (op?.status === 'delivered') db.prepare(`UPDATE operations SET status='completed', updated_at=datetime('now') WHERE id=?`).run(invoice.operation_id);
  }
}

/**
 * Adds to each wire row:
 *  - `split_with`: the other invoices the same payment was split over ([{invoice_id, invoice_number, amount, currency}]) + `split_total`
 *  - `same_payment_on`: other invoices of the same customer holding a wire of the same date, currency and amount
 *    that is not part of a split — the same payment recorded twice (needs splitting)
 */
export function withSplitInfo<T extends Record<string, any>>(rows: T[]): Array<T & { split_with: any[]; split_total: number | null; same_payment_on: any[] }> {
  if (!rows.length) return rows as any;
  const groups = [...new Set(rows.map(r => r.split_group).filter(Boolean))];
  const members = new Map<string, any[]>();
  if (groups.length) {
    const list = db.prepare(`SELECT wt.id, wt.split_group, wt.invoice_id, wt.amount, wt.currency, i.invoice_number
      FROM wire_transfers wt JOIN invoices i ON i.id = wt.invoice_id
      WHERE wt.split_group IN (${groups.map(() => '?').join(',')}) ORDER BY i.invoice_number`).all(...groups) as any[];
    for (const m of list) members.set(m.split_group, [...(members.get(m.split_group) || []), m]);
  }
  const twin = db.prepare(`SELECT w2.invoice_id, i2.invoice_number FROM wire_transfers w1
      JOIN invoices i1 ON i1.id = w1.invoice_id
      JOIN wire_transfers w2 ON w2.id != w1.id AND w2.invoice_id != w1.invoice_id
        AND w2.transfer_date = w1.transfer_date AND ABS(w2.amount - w1.amount) < 0.01
        AND UPPER(COALESCE(w2.currency, '')) = UPPER(COALESCE(w1.currency, ''))
        AND w2.split_group IS NULL
      JOIN invoices i2 ON i2.id = w2.invoice_id AND i2.status != 'cancelled'
        AND COALESCE(i2.customer_id, -1) = COALESCE(i1.customer_id, -2)
      WHERE w1.id = ? GROUP BY w2.invoice_id ORDER BY i2.invoice_number`);
  return rows.map(r => {
    const group = r.split_group ? members.get(r.split_group) || [] : [];
    const split_with = group.filter(m => m.id !== r.id).map(m => ({ invoice_id: m.invoice_id, invoice_number: m.invoice_number, amount: m.amount, currency: m.currency }));
    const same_payment_on = r.split_group ? [] : (twin.all(r.id) as any[]);
    return { ...r, split_with, split_total: r.split_group ? (r.split_total ?? round2(group.reduce((s, m) => s + Number(m.amount || 0), 0))) : null, same_payment_on };
  });
}

export interface OpenItem {
  invoice_id: number;
  invoice_number: string;
  operation_id?: number | null;
  operation_number?: string | null;
  customer_id: number | null;
  customer_name?: string | null;
  currency: string;
  invoice_amount: number;
  /** Still owed, in the invoice currency */
  due: number;
  /** `due` in the wire's currency (null = can't compare) */
  due_in_wire: number | null;
  ref_match?: boolean;
  invoice_date?: string | null;
}

export interface SplitSuggestion {
  customer_id: number | null;
  customer_name: string | null;
  currency: string;
  total: number;
  /** Payment smaller than the invoices together (bank charges) — taken off the last invoice */
  shortfall: number;
  confident: boolean;
  reason: string;
  invoices: Array<OpenItem & { amount: number }>;
}

/** Converts `due` (invoice currency) into the wire's currency through EUR values; null when there is no basis. */
export function dueInWire(item: { currency: string; due: number; invoice_amount: number; invoice_eur?: number | null }, wireCurrency: string, wireEurPerUnit: number | null): number | null {
  if (item.currency === wireCurrency) return item.due;
  if (!wireEurPerUnit || !item.invoice_eur || !item.invoice_amount) return null;
  const eur = item.due * (Number(item.invoice_eur) / Number(item.invoice_amount));
  return round2(eur / wireEurPerUnit);
}

/** Does a set of invoices add up to the payment? Exact, or short by bank charges (≤ 1.5 % or 150). */
function fits(sum: number, paid: number): boolean {
  if (Math.abs(sum - paid) < 0.01) return true;
  const short = sum - paid;
  return short > 0 && short <= Math.max(sum * 0.015, Math.min(150, sum * 0.05));
}

function combinations<T>(items: T[], k: number, cb: (pick: T[]) => void, start = 0, acc: T[] = []): void {
  if (acc.length === k) { cb(acc); return; }
  for (let i = start; i <= items.length - (k - acc.length); i++) combinations(items, k, cb, i + 1, [...acc, items[i]]);
}

/**
 * Which open invoices of one customer this payment covers, when it is more than
 * one: the invoices named on the proof (≥ 2), else the set of 2–5 open invoices
 * whose balances add up to the amount. Null when one invoice explains it.
 */
export function suggestSplit(items: OpenItem[], wireAmount: number | null, wireCurrency: string, opts: { mustInclude?: number } = {}): SplitSuggestion | null {
  if (wireAmount == null || !(wireAmount > 0)) return null;
  const usable = items.filter(i => i.due_in_wire != null && i.due_in_wire > 0.009);
  const byCustomer = new Map<number | null, OpenItem[]>();
  for (const it of usable) byCustomer.set(it.customer_id, [...(byCustomer.get(it.customer_id) || []), it]);
  let best: { pick: OpenItem[]; diff: number; refs: number; confident: boolean; reason: string } | null = null;
  for (const [, list] of byCustomer) {
    if (opts.mustInclude && !list.some(i => i.invoice_id === opts.mustInclude)) continue;
    // One invoice already explains the payment → no split
    if (!opts.mustInclude && list.some(i => fits(i.due_in_wire!, wireAmount))) continue;
    const named = list.filter(i => i.ref_match);
    if (named.length >= 2) {
      const sum = named.reduce((s, i) => s + i.due_in_wire!, 0);
      if (!opts.mustInclude || named.some(i => i.invoice_id === opts.mustInclude)) {
        const ok = fits(sum, wireAmount);
        const cand = { pick: named, diff: Math.abs(sum - wireAmount), refs: named.length, confident: ok, reason: ok ? `the payment names ${named.length} invoices and pays their total` : `the payment names ${named.length} invoices` };
        if (!best || (cand.confident && !best.confident) || cand.refs > best.refs) best = cand;
        continue;
      }
    }
    // Amount search over the customer's open invoices (named ones and the oldest first)
    const pool = [...list].sort((a, b) => Number(!!b.ref_match) - Number(!!a.ref_match) || String(a.invoice_date || '').localeCompare(String(b.invoice_date || ''))).slice(0, 14);
    for (let k = 2; k <= Math.min(5, pool.length); k++) {
      combinations(pool, k, pick => {
        if (opts.mustInclude && !pick.some(i => i.invoice_id === opts.mustInclude)) return;
        const sum = pick.reduce((s, i) => s + i.due_in_wire!, 0);
        if (!fits(sum, wireAmount)) return;
        const diff = Math.abs(sum - wireAmount);
        const refs = pick.filter(i => i.ref_match).length;
        if (!best || refs > best.refs || (refs === best.refs && (diff < best.diff - 0.009 || (Math.abs(diff - best.diff) < 0.01 && pick.length < best.pick.length)))) {
          best = { pick: [...pick], diff, refs, confident: diff < 0.01 || refs > 0, reason: `${pick.length} open invoices add up to the payment` };
        }
      });
    }
  }
  if (!best) return null;
  const b: { pick: OpenItem[]; diff: number; refs: number; confident: boolean; reason: string } = best;
  return allocate(b.pick, wireAmount, wireCurrency, b.confident, b.reason);
}

/** Shares of the payment: each invoice its balance, the last one takes what is short (or extra). */
export function allocate(pick: OpenItem[], wireAmount: number, wireCurrency: string, confident: boolean, reason: string): SplitSuggestion {
  const ordered = [...pick].sort((a, b) => String(a.invoice_number).localeCompare(String(b.invoice_number)));
  const sum = round2(ordered.reduce((s, i) => s + (i.due_in_wire || 0), 0));
  const invoices = ordered.map(i => ({ ...i, amount: round2(i.due_in_wire || 0) }));
  const diff = round2(wireAmount - sum);
  if (invoices.length && Math.abs(diff) >= 0.01) invoices[invoices.length - 1].amount = round2(invoices[invoices.length - 1].amount + diff);
  return {
    customer_id: ordered[0]?.customer_id ?? null,
    customer_name: ordered[0]?.customer_name ?? null,
    currency: wireCurrency,
    total: round2(wireAmount),
    shortfall: diff < 0 ? round2(-diff) : 0,
    confident,
    reason,
    invoices,
  };
}

/**
 * A customer's invoices that a payment could be split over, as open items: what
 * is owed on each, NOT counting `ignoreWireIds` (the payment being split — it is
 * recorded in full on each invoice while it is a duplicate).
 */
export function openItemsForCustomer(customerId: number | null, wireCurrency: string, wireEurPerUnit: number | null, ignoreWireIds: number[] = []): OpenItem[] {
  if (customerId == null) return [];
  const rows = db.prepare(`
    SELECT i.id, i.invoice_number, i.amount, UPPER(COALESCE(i.currency, 'USD')) AS currency, i.fx_rate, i.eur_amount, i.status, i.invoice_date,
      i.customer_id, c.name AS customer_name, op.id AS operation_id, op.operation_number
    FROM invoices i
    LEFT JOIN customers c ON c.id = i.customer_id
    LEFT JOIN operations op ON op.id = COALESCE(i.operation_id, (SELECT id FROM operations WHERE operation_number = i.our_ref LIMIT 1))
    WHERE i.type = 'customer' AND i.customer_id = ? AND i.status NOT IN ('cancelled', 'paid_with_other', 'draft')
    ORDER BY i.invoice_date, i.id`).all(customerId) as any[];
  const balances = balancesFor(rows);
  const ignored = new Map<number, number>();
  if (ignoreWireIds.length) {
    const ws = db.prepare(`SELECT invoice_id, amount, currency, eur_amount FROM wire_transfers WHERE id IN (${ignoreWireIds.map(() => '?').join(',')})`).all(...ignoreWireIds) as any[];
    for (const w of ws) {
      const inv = rows.find(r => r.id === w.invoice_id);
      if (!inv) continue;
      const cur = String(w.currency || inv.currency).toUpperCase();
      let v = Number(w.amount) || 0;
      if (cur !== inv.currency) {
        const eur = w.eur_amount != null ? Number(w.eur_amount) : cur === 'EUR' ? v : null;
        v = eur == null ? v : inv.currency === 'EUR' ? eur : inv.fx_rate ? eur / Number(inv.fx_rate) : v;
      }
      ignored.set(inv.id, (ignored.get(inv.id) || 0) + v);
    }
  }
  return rows.map(r => {
    const b = balances.get(r.id);
    const paid = (b?.paid_amount || 0) - (ignored.get(r.id) || 0);
    const due = Math.max(0, round2((Number(r.amount) || 0) - paid - (b?.settled_amount || 0)));
    const item = { currency: r.currency, due, invoice_amount: Number(r.amount) || 0, invoice_eur: r.eur_amount };
    return {
      invoice_id: r.id, invoice_number: r.invoice_number, operation_id: r.operation_id, operation_number: r.operation_number,
      customer_id: r.customer_id, customer_name: r.customer_name, currency: r.currency,
      invoice_amount: Number(r.amount) || 0, due, due_in_wire: dueInWire(item, wireCurrency, wireEurPerUnit),
      invoice_date: r.invoice_date,
    };
  });
}

/**
 * Per invoice of a list: the other invoices it was paid together with (split
 * payments) and whether a payment of it is also recorded in full on another of
 * the customer's invoices (`same_payment_twice` — needs splitting).
 */
export function withPaidTogether<T extends { id: number }>(rows: T[]): Array<T & { paid_together: Array<{ invoice_id: number; invoice_number: string }>; same_payment_twice: boolean }> {
  if (!rows.length) return rows as any;
  const ids = rows.map(r => Number(r.id));
  const ph = ids.map(() => '?').join(',');
  const together = new Map<number, Map<number, string>>();
  const twice = new Set<number>();
  try {
    const pairs = db.prepare(`SELECT a.invoice_id AS id, b.invoice_id AS other_id, i.invoice_number AS other_number
      FROM wire_transfers a JOIN wire_transfers b ON b.split_group = a.split_group AND b.invoice_id != a.invoice_id
      JOIN invoices i ON i.id = b.invoice_id
      WHERE a.split_group IS NOT NULL AND a.invoice_id IN (${ph})`).all(...ids) as any[];
    for (const p of pairs) {
      const m = together.get(p.id) || new Map<number, string>();
      m.set(p.other_id, p.other_number);
      together.set(p.id, m);
    }
    const dups = db.prepare(`SELECT DISTINCT w1.invoice_id AS id FROM wire_transfers w1
      JOIN invoices i1 ON i1.id = w1.invoice_id
      JOIN wire_transfers w2 ON w2.invoice_id != w1.invoice_id AND w2.split_group IS NULL AND w1.split_group IS NULL
        AND w2.transfer_date = w1.transfer_date AND ABS(w2.amount - w1.amount) < 0.01
        AND UPPER(COALESCE(w2.currency, '')) = UPPER(COALESCE(w1.currency, ''))
      JOIN invoices i2 ON i2.id = w2.invoice_id AND i2.status != 'cancelled' AND COALESCE(i2.customer_id, -1) = COALESCE(i1.customer_id, -2)
      WHERE w1.invoice_id IN (${ph})`).all(...ids) as any[];
    for (const d of dups) twice.add(Number(d.id));
  } catch (err) {
    console.warn('[wire-split] paid-together lookup failed:', (err as any)?.message || err);
  }
  return rows.map(r => ({
    ...r,
    paid_together: [...(together.get(Number(r.id)) || new Map()).entries()].map(([invoice_id, invoice_number]) => ({ invoice_id, invoice_number })),
    same_payment_twice: twice.has(Number(r.id)),
  }));
}
