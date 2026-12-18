import { useEffect, useState } from 'react';
import api from '../lib/api';
import Modal from './ui/Modal';
import { useToast } from '../contexts/ToastContext';

export interface EditableWire {
  id: number;
  invoice_id: number;
  invoice_number?: string;
  amount: number;
  currency?: string | null;
  transfer_date: string;
  bank_reference?: string | null;
}

const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'CNY', 'JPY'];

/** Correct a wire transfer read wrongly off its proof: amount, currency, date, bank reference (EUR value redone server-side) */
export default function WireEditModal({ wire, fallbackCurrency, onClose, onSaved }: {
  wire: EditableWire | null;
  fallbackCurrency?: string | null;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { addToast } = useToast();
  const [amount, setAmount] = useState('');
  const [currency, setCurrency] = useState('EUR');
  const [date, setDate] = useState('');
  const [ref, setRef] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!wire) return;
    setAmount(String(wire.amount ?? ''));
    setCurrency((wire.currency || fallbackCurrency || 'EUR').toUpperCase());
    setDate(wire.transfer_date || '');
    setRef(wire.bank_reference || '');
  }, [wire, fallbackCurrency]);

  async function save() {
    if (!wire) return;
    // Accept "26.705,57" / "26,705.57" / "26705.57"
    let raw = amount.replace(/[^\d.,-]/g, '');
    if (raw.includes(',') && raw.lastIndexOf(',') > raw.lastIndexOf('.')) raw = raw.replace(/\./g, '').replace(',', '.');
    else raw = raw.replace(/,/g, '');
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) { addToast('Enter an amount above 0', 'error'); return; }
    setSaving(true);
    try {
      await api.put(`/invoices/${wire.invoice_id}/wire-transfers/${wire.id}`, {
        amount: value, currency, transfer_date: date || null, bank_reference: ref,
      });
      addToast('Wire transfer corrected', 'success');
      onSaved();
      onClose();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Save failed', 'error');
    } finally {
      setSaving(false);
    }
  }

  const options = CURRENCIES.includes(currency) ? CURRENCIES : [currency, ...CURRENCIES];
  return (
    <Modal open={!!wire} onClose={onClose} title={`Edit wire transfer${wire?.invoice_number ? ` — ${wire.invoice_number}` : ''}`} size="sm">
      <div className="space-y-3">
        <div className="grid grid-cols-[1fr_6rem] gap-2">
          <label className="block">
            <span className="text-[11px] text-gray-500">Amount received</span>
            <input value={amount} onChange={e => setAmount(e.target.value)} inputMode="decimal"
              className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" autoFocus />
          </label>
          <label className="block">
            <span className="text-[11px] text-gray-500">Currency</span>
            <select value={currency} onChange={e => setCurrency(e.target.value)}
              className="w-full border border-gray-300 rounded-lg px-2 py-2 text-sm">
              {options.map(c => <option key={c} value={c}>{c}</option>)}
            </select>
          </label>
        </div>
        <label className="block">
          <span className="text-[11px] text-gray-500">Transfer date</span>
          <input type="date" value={date} onChange={e => setDate(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
        </label>
        <label className="block">
          <span className="text-[11px] text-gray-500">Bank reference</span>
          <input value={ref} onChange={e => setRef(e.target.value)}
            className="w-full border border-gray-300 rounded-lg px-3 py-2 text-sm" />
        </label>
        <div className="flex justify-end gap-2 pt-1">
          <button onClick={onClose} className="px-3 py-2 text-sm text-gray-600 hover:text-gray-800">Cancel</button>
          <button onClick={save} disabled={saving}
            className="px-4 py-2 text-sm bg-primary-600 text-white rounded-lg hover:bg-primary-700 disabled:opacity-50">
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </Modal>
  );
}
