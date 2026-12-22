import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { Link2, AlertTriangle, Loader2 } from 'lucide-react';
import api from '../lib/api';
import Modal from './ui/Modal';
import { useToast } from '../contexts/ToastContext';

/** One payment covering several invoices: the invoices it is shared with + how much went to each. */

export interface SplitRow {
  invoice_id: number;
  invoice_number: string;
  operation_id?: number | null;
  operation_number?: string | null;
  currency: string;
  invoice_amount: number;
  /** Still owed, invoice currency */
  due: number;
  ticked: boolean;
  /** Share of the payment, typed as text (payment currency) */
  amount: string;
}

const fmt = (n: number) => n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/** "26.705,57" / "26,705.57" / "26705.57" → number */
export function parseAmount(text: string): number {
  let raw = String(text || '').replace(/[^\d.,-]/g, '');
  if (raw.includes(',') && raw.lastIndexOf(',') > raw.lastIndexOf('.')) raw = raw.replace(/\./g, '').replace(',', '.');
  else raw = raw.replace(/,/g, '');
  const v = Number(raw);
  return Number.isFinite(v) ? v : NaN;
}

export function rowsFromServer(list: any[]): SplitRow[] {
  return (list || []).map((i: any) => ({
    invoice_id: i.invoice_id, invoice_number: i.invoice_number, operation_id: i.operation_id ?? null, operation_number: i.operation_number ?? null,
    currency: i.currency, invoice_amount: Number(i.invoice_amount) || 0, due: Number(i.due) || 0,
    ticked: !!(i.suggested ?? true), amount: i.amount != null ? String(i.amount) : '',
  }));
}

export function splitTotals(rows: SplitRow[], total: number) {
  const picked = rows.filter(r => r.ticked);
  const allocated = Math.round(picked.reduce((s, r) => s + (parseAmount(r.amount) || 0), 0) * 100) / 100;
  const left = Math.round((total - allocated) * 100) / 100;
  const valid = picked.length >= 2 && Math.abs(left) < 0.01 && picked.every(r => parseAmount(r.amount) > 0);
  return { picked, allocated, left, valid };
}

/** The invoices a payment is split over, with an amount per invoice (shared by the upload window and the split window). */
export function SplitTable({ rows, setRows, total, currency }: { rows: SplitRow[]; setRows: (r: SplitRow[]) => void; total: number; currency: string }) {
  const { picked, allocated, left } = splitTotals(rows, total);
  const update = (id: number, patch: Partial<SplitRow>) => setRows(rows.map(r => r.invoice_id === id ? { ...r, ...patch } : r));
  return (
    <div>
      <div className="border border-gray-200 rounded-lg divide-y divide-gray-100 max-h-72 overflow-y-auto">
        {rows.map(r => (
          <label key={r.invoice_id} className={`flex items-center gap-2 px-3 py-2 text-sm ${r.ticked ? 'bg-purple-50/60' : ''}`}>
            <input type="checkbox" checked={r.ticked}
              onChange={e => update(r.invoice_id, { ticked: e.target.checked, amount: e.target.checked && !r.amount && r.currency === currency ? String(r.due || '') : r.amount })} />
            <span className="flex-1 min-w-0">
              <span className="font-medium text-gray-900">{r.invoice_number}</span>
              {r.operation_number && <span className="text-xs text-gray-500"> · {r.operation_number}</span>}
              <span className="block text-[11px] text-gray-500">
                Invoice {fmt(r.invoice_amount)} {r.currency}{r.due > 0.009 ? ` · owed ${fmt(r.due)} ${r.currency}` : ' · nothing owed'}
              </span>
            </span>
            <input value={r.amount} disabled={!r.ticked} inputMode="decimal"
              onChange={e => update(r.invoice_id, { amount: e.target.value })}
              className="w-28 border border-gray-300 rounded px-2 py-1 text-sm text-right disabled:bg-gray-50 disabled:text-gray-400" placeholder="0.00" />
            <span className="text-xs text-gray-500 w-8">{currency}</span>
          </label>
        ))}
        {!rows.length && <p className="px-3 py-4 text-sm text-gray-500 text-center">No open invoices of this customer.</p>}
      </div>
      <div className="flex justify-between text-xs mt-2">
        <span className="text-gray-500">{picked.length} invoice{picked.length === 1 ? '' : 's'} · allocated {fmt(allocated)} of {fmt(total)} {currency}</span>
        {Math.abs(left) >= 0.01 && <span className={left > 0 ? 'text-amber-700 font-medium' : 'text-red-600 font-medium'}>{left > 0 ? `${fmt(left)} left to allocate` : `${fmt(-left)} too much`}</span>}
      </div>
    </div>
  );
}

/** Split an existing wire transfer over several invoices of the customer (or change its split). */
export default function WireSplitModal({ target, onClose, onSaved }: {
  target: { invoiceId: number; wireId: number } | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { addToast } = useToast();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [info, setInfo] = useState<any>(null);
  const [rows, setRows] = useState<SplitRow[]>([]);

  useEffect(() => {
    if (!target) return;
    setLoading(true); setInfo(null); setRows([]);
    api.get(`/invoices/${target.invoiceId}/wire-transfers/${target.wireId}/split-options`)
      .then(({ data }) => {
        setInfo(data);
        setRows(rowsFromServer(data.invoices).map(r => ({ ...r, ticked: !!data.invoices.find((i: any) => i.invoice_id === r.invoice_id)?.suggested })));
      })
      .catch(err => { addToast(err.response?.data?.error || 'Could not load the invoices', 'error'); onClose(); })
      .finally(() => setLoading(false));
  }, [target?.invoiceId, target?.wireId]);

  const total = Number(info?.total) || 0;
  const { valid, picked } = useMemo(() => splitTotals(rows, total), [rows, total]);

  async function save() {
    if (!target || !valid) return;
    setSaving(true);
    try {
      await api.post(`/invoices/${target.invoiceId}/wire-transfers/${target.wireId}/split`, {
        allocations: picked.map(r => ({ invoice_id: r.invoice_id, amount: parseAmount(r.amount) })),
      });
      addToast(`Payment split over ${picked.length} invoices`, 'success');
      onSaved();
      onClose();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Save failed', 'error');
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal open={!!target} onClose={onClose} title="One payment for several invoices" size="lg" closeOnBackdrop={false}>
      {loading || !info ? (
        <p className="flex items-center gap-2 text-sm text-gray-500 py-6 justify-center"><Loader2 size={14} className="animate-spin" /> Loading invoices…</p>
      ) : (
        <div className="space-y-3">
          <div className="rounded-lg bg-gray-50 border border-gray-200 p-3 text-sm">
            Payment of <strong>{fmt(total)} {info.currency}</strong> on {info.wire.transfer_date}{info.wire.bank_reference ? <> · ref {info.wire.bank_reference}</> : null}
            {info.duplicates > 0 && (
              <p className="mt-1.5 text-xs text-amber-800 flex items-start gap-1.5"><AlertTriangle size={13} className="mt-0.5 shrink-0" />
                This payment is recorded in full on {info.duplicates + 1} invoices — it is counted {info.duplicates + 1} times. Splitting it puts each invoice's share on it.</p>
            )}
            {info.reason && <p className="mt-1 text-xs text-gray-500">Suggested: {info.reason}.</p>}
          </div>
          <p className="text-xs text-gray-500">Tick the invoices this payment pays and how much went to each. A payment short by bank charges: put the difference on one invoice and use <em>Settle</em> on it afterwards.</p>
          <SplitTable rows={rows} setRows={setRows} total={total} currency={info.currency} />
          <div className="flex justify-end gap-2 pt-1">
            <button onClick={onClose} className="px-3 py-2 text-sm text-gray-600 hover:text-gray-800">Cancel</button>
            <button onClick={save} disabled={saving || !valid}
              className="px-4 py-2 text-sm bg-purple-600 text-white rounded-lg hover:bg-purple-700 disabled:opacity-50">
              {saving ? 'Saving…' : `Split over ${picked.length} invoices`}
            </button>
          </div>
        </div>
      )}
    </Modal>
  );
}

/**
 * The signal on a wire row: purple "Paid together with …" for a split payment,
 * amber "Same payment also on …" (+ Split) when it was recorded in full on several invoices.
 */
export function WireSplitNote({ wire, onSplit }: { wire: any; onSplit?: () => void }) {
  const others: any[] = wire?.split_with || [];
  const twins: any[] = wire?.same_payment_on || [];
  if (others.length) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1 text-[11px] bg-purple-50 text-purple-700 border border-purple-200 rounded px-1.5 py-0.5"
        title={`One payment of ${fmt(Number(wire.split_total) || 0)} ${wire.currency || ''} split over ${others.length + 1} invoices`}>
        <Link2 size={11} /> Paid together with{' '}
        {others.map((o, k) => <span key={o.invoice_id}>{k > 0 && ', '}<Link to={`/invoices/${o.invoice_id}`} className="underline hover:text-purple-900" onClick={e => e.stopPropagation()}>{o.invoice_number}</Link></span>)}
        {' '}· total {fmt(Number(wire.split_total) || 0)}
        {onSplit && <button onClick={onSplit} className="ml-1 underline hover:text-purple-900">change</button>}
      </span>
    );
  }
  if (twins.length) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1 text-[11px] bg-amber-50 text-amber-800 border border-amber-200 rounded px-1.5 py-0.5">
        <AlertTriangle size={11} /> Same payment also recorded on {twins.map(t => t.invoice_number).join(', ')}
        {onSplit && <button onClick={onSplit} className="ml-1 font-semibold underline hover:text-amber-900">Split it</button>}
      </span>
    );
  }
  return null;
}
