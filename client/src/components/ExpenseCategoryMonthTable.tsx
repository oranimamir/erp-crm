import { useState } from 'react';
import { Copy, Table2 } from 'lucide-react';
import { useToast } from '../contexts/ToastContext';

/** The fields of a technology expense this summary needs. */
export interface SummaryExpense {
  id: number;
  expense_date: string | null;
  expense_category: string | null;
  net_amount: number;
  currency: string;
  eur_amount: number | null;
  invoice_document_id: number | null;
  billed_invoice_id: number | null;
}

type Scope = 'all' | 'uninvoiced' | 'ticked';
const SCOPES: Array<[Scope, string]> = [['all', 'All expenses'], ['uninvoiced', 'Not invoiced'], ['ticked', 'Ticked']];
const SCOPE_KEY = 'to.summaryScope';
const NO_CATEGORY = 'Other expenses';
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const monthLabel = (key: string) => key === 'none' ? 'No date' : `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
const monthOf = (e: SummaryExpense) => e.expense_date && /^\d{4}-\d{2}/.test(e.expense_date) ? e.expense_date.slice(0, 7) : 'none';
/** EUR value of an expense: converted amount, the net when in EUR, else null (no rate yet — never counted as euros). */
const eurOf = (e: SummaryExpense): number | null =>
  e.eur_amount != null ? Number(e.eur_amount) : String(e.currency || 'EUR').toUpperCase() === 'EUR' ? Number(e.net_amount) || 0 : null;
const money = (n: number) => n.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

function readScope(): Scope {
  try { const v = localStorage.getItem(SCOPE_KEY); if (v === 'all' || v === 'uninvoiced' || v === 'ticked') return v; } catch { /* storage off */ }
  return 'all';
}

/**
 * Net EUR per category (rows) and month (columns) — the figures to put on a
 * technology invoice. A cell click ticks / unticks its expenses in the list.
 */
export default function ExpenseCategoryMonthTable({ expenses, categories, selected, onToggle }: {
  expenses: SummaryExpense[];
  /** The category list, so rows follow its order */
  categories: string[];
  selected: Set<number>;
  /** Tick (on = true) or untick these expenses */
  onToggle: (ids: number[], on: boolean) => void;
}) {
  const { addToast } = useToast();
  const [scope, setScopeState] = useState<Scope>(readScope);
  const setScope = (s: Scope) => { setScopeState(s); try { localStorage.setItem(SCOPE_KEY, s); } catch { /* ignore */ } };

  const shown = expenses.filter(e =>
    scope === 'all' ? true
      : scope === 'uninvoiced' ? !e.invoice_document_id && !e.billed_invoice_id
        : selected.has(e.id));
  const counted = shown.filter(e => eurOf(e) != null);
  const noRate = shown.length - counted.length;

  const months = [...new Set(shown.map(monthOf))].sort((a, b) => a === 'none' ? 1 : b === 'none' ? -1 : a.localeCompare(b));
  const catOf = (e: SummaryExpense) => (e.expense_category || '').trim() || NO_CATEGORY;
  const present = new Set(shown.map(catOf));
  const order = categories.map(c => c.trim()).filter(Boolean);
  const rows = [
    ...order.filter(c => present.has(c)),
    ...[...present].filter(c => c !== NO_CATEGORY && !order.includes(c)).sort((a, b) => a.localeCompare(b)),
    ...(present.has(NO_CATEGORY) ? [NO_CATEGORY] : []),
  ];

  const cell = (cat: string | null, month: string | null) => {
    const list = shown.filter(e => (cat == null || catOf(e) === cat) && (month == null || monthOf(e) === month));
    return { list, eur: list.reduce((t, e) => t + (eurOf(e) ?? 0), 0), missing: list.some(e => eurOf(e) == null) };
  };

  function copyTable() {
    const lines = [
      ['Category', ...months.map(monthLabel), 'Total (EUR)'].join('\t'),
      ...rows.map(c => [c, ...months.map(m => cell(c, m).eur.toFixed(2)), cell(c, null).eur.toFixed(2)].join('\t')),
      ['Total', ...months.map(m => cell(null, m).eur.toFixed(2)), cell(null, null).eur.toFixed(2)].join('\t'),
    ];
    navigator.clipboard.writeText(lines.join('\n'))
      .then(() => addToast('Table copied — paste it into Excel', 'success'))
      .catch(() => addToast('Could not copy the table', 'error'));
  }

  const Cell = ({ cat, month, strong }: { cat: string | null; month: string | null; strong?: boolean }) => {
    const { list, eur, missing } = cell(cat, month);
    if (!list.length) return <td className="px-3 py-2 text-right text-gray-300">—</td>;
    const allTicked = list.every(e => selected.has(e.id));
    const someTicked = !allTicked && list.some(e => selected.has(e.id));
    return (
      <td className="px-1 py-1 text-right">
        <button type="button" onClick={() => onToggle(list.map(e => e.id), !allTicked)}
          title={`${list.length} expense${list.length === 1 ? '' : 's'} — click to ${allTicked ? 'untick' : 'tick'} them in the list`}
          className={`w-full rounded px-2 py-1 text-right tabular-nums whitespace-nowrap transition-colors ${
            allTicked ? 'bg-primary-50 text-primary-700 ring-1 ring-primary-200'
              : someTicked ? 'bg-primary-50/50 text-gray-800' : 'hover:bg-gray-100 text-gray-800'} ${strong ? 'font-semibold' : ''}`}>
          €{money(eur)}{missing && <span className="text-amber-600"> *</span>}
          <span className="block text-[10px] font-normal text-gray-400">{list.length} exp.</span>
        </button>
      </td>
    );
  };

  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
      <div className="px-5 py-3.5 border-b border-gray-100 flex flex-wrap items-center gap-2">
        <Table2 size={16} className="text-gray-400" />
        <h2 className="font-semibold text-gray-800 text-sm flex-1">Totals per category and month <span className="font-normal text-gray-400">(net, EUR)</span></h2>
        <div className="inline-flex rounded-lg border border-gray-200 p-0.5 text-xs">
          {SCOPES.map(([s, label]) => (
            <button key={s} type="button" onClick={() => setScope(s)}
              className={`rounded-md px-2.5 py-1 ${scope === s ? 'bg-primary-600 text-white' : 'text-gray-600 hover:bg-gray-100'}`}>
              {label}{s === 'ticked' && selected.size ? ` (${selected.size})` : ''}
            </button>
          ))}
        </div>
        <button type="button" onClick={copyTable} disabled={!shown.length}
          className="inline-flex items-center gap-1 rounded-lg border border-gray-300 px-2.5 py-1 text-xs text-gray-600 hover:bg-gray-50 disabled:opacity-40">
          <Copy size={13} /> Copy
        </button>
      </div>
      {!shown.length ? (
        <p className="py-6 text-center text-sm text-gray-400">
          {scope === 'ticked' ? 'Tick expenses in the list (or click a figure here) to total them.' : scope === 'uninvoiced' ? 'Every expense is invoiced.' : 'No expenses yet.'}
        </p>
      ) : (
        <div className="overflow-x-auto p-4">
          <table className="w-full text-xs">
            <thead>
              <tr className="border-b border-gray-200 text-left font-semibold uppercase tracking-wide text-gray-500">
                <th className="px-3 py-2">Category</th>
                {months.map(m => <th key={m} className="px-3 py-2 text-right whitespace-nowrap">{monthLabel(m)}</th>)}
                <th className="px-3 py-2 text-right">Total</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {rows.map(c => (
                <tr key={c}>
                  <td className={`px-3 py-2 font-medium whitespace-nowrap ${c === NO_CATEGORY ? 'text-amber-700' : 'text-gray-700'}`}
                    title={c === NO_CATEGORY ? 'Expenses with no category' : undefined}>{c}</td>
                  {months.map(m => <Cell key={m} cat={c} month={m} />)}
                  <Cell cat={c} month={null} strong />
                </tr>
              ))}
              <tr className="border-t-2 border-gray-200 bg-gray-50">
                <td className="px-3 py-2 font-semibold text-gray-800">Total</td>
                {months.map(m => <Cell key={m} cat={null} month={m} strong />)}
                <Cell cat={null} month={null} strong />
              </tr>
            </tbody>
          </table>
          <p className="mt-2 text-[11px] text-gray-400">
            Click a figure to tick those expenses in the list, then Generate invoice or Associate.
            {noRate > 0 && <span className="text-amber-600"> * {noRate} expense{noRate === 1 ? '' : 's'} without an exchange rate yet — not counted.</span>}
          </p>
        </div>
      )}
    </div>
  );
}
