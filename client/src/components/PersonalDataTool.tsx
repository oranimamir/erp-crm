import { useState } from 'react';
import { UserSearch, Download, Eraser, Loader2, Plus, X, AlertTriangle, CheckCircle } from 'lucide-react';
import api from '../lib/api';
import { useToast } from '../contexts/ToastContext';
import Card from './ui/Card';
import Button from './ui/Button';

/**
 * User Management → Personal data: answer a person's GDPR request — find everything
 * stored about them, give them an export, or anonymise it (accounting records kept).
 */

type Policy = 'erasable' | 'cache' | 'kept' | 'account';
interface Found { table: string; label: string; policy: Policy; count: number; rows: { rowid: number; columns: string[]; preview: string }[] }
interface Result { changed: Record<string, number>; deleted: Record<string, number>; kept: Record<string, number>; accounts: number }

const POLICY: Record<Policy, { text: string; cls: string }> = {
  account: { text: 'User account — delete it in Users', cls: 'bg-blue-50 text-blue-700' },
  erasable: { text: 'Will be replaced by [removed]', cls: 'bg-amber-50 text-amber-700' },
  cache: { text: 'Saved reading — will be deleted', cls: 'bg-amber-50 text-amber-700' },
  kept: { text: 'Kept — accounting record (7 years by law)', cls: 'bg-gray-100 text-gray-600' },
};

export default function PersonalDataTool() {
  const { addToast } = useToast();
  const [terms, setTerms] = useState<string[]>(['']);
  const [found, setFound] = useState<Found[] | null>(null);
  const [searched, setSearched] = useState<string[]>([]);
  const [busy, setBusy] = useState<'' | 'search' | 'export' | 'erase'>('');
  const [open, setOpen] = useState<string | null>(null);
  const [confirm, setConfirm] = useState('');
  const [result, setResult] = useState<Result | null>(null);

  const clean = terms.map(t => t.trim()).filter(t => t.length >= 4);
  const err = (e: any, fallback: string) => addToast(e?.response?.data?.error || fallback, 'error');

  const search = async () => {
    setBusy('search'); setResult(null); setConfirm('');
    try {
      const r = await api.post('/users/personal-data/search', { terms: clean });
      setFound(r.data.found); setSearched(r.data.terms);
    } catch (e) { err(e, 'Search failed'); } finally { setBusy(''); }
  };
  const exportXlsx = async () => {
    setBusy('export');
    try {
      const r = await api.post('/users/personal-data/export', { terms: searched }, { responseType: 'blob' });
      const url = URL.createObjectURL(r.data);
      const a = document.createElement('a'); a.href = url; a.download = 'personal-data.xlsx'; a.click();
      setTimeout(() => URL.revokeObjectURL(url), 5000);
    } catch (e) { err(e, 'Export failed'); } finally { setBusy(''); }
  };
  const erase = async () => {
    setBusy('erase');
    try {
      const r = await api.post('/users/personal-data/anonymise', { terms: searched, confirm });
      setResult(r.data); setConfirm('');
      const again = await api.post('/users/personal-data/search', { terms: searched });
      setFound(again.data.found);
      addToast('Personal data anonymised', 'success');
    } catch (e) { err(e, 'Anonymise failed'); } finally { setBusy(''); }
  };

  const total = (found || []).reduce((n, f) => n + f.count, 0);
  const erasable = (found || []).filter(f => f.policy === 'erasable' || f.policy === 'cache').reduce((n, f) => n + f.count, 0);
  const sum = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);

  return (
    <div className="space-y-4">
      <Card className="p-5 space-y-4">
        <div>
          <h2 className="font-semibold text-gray-900 flex items-center gap-2"><UserSearch size={16} className="text-gray-400" /> Personal data request</h2>
          <p className="text-sm text-gray-500 mt-0.5">
            When a person asks what we hold about them, or asks to be removed (GDPR): enter their name, email address and phone number as written in the app.
            Search for the <strong>person</strong>, not their company. Uploaded files (PDFs, Word…) are not searched.
          </p>
        </div>
        <div className="space-y-2 max-w-xl">
          {terms.map((t, i) => (
            <div key={i} className="flex gap-2">
              <input value={t} onChange={e => setTerms(terms.map((x, j) => j === i ? e.target.value : x))}
                onKeyDown={e => { if (e.key === 'Enter' && clean.length) search(); }}
                placeholder={i === 0 ? 'e.g. Jan Peeters' : i === 1 ? 'e.g. jan.peeters@example.com' : 'name, email or phone'}
                className="flex-1 border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" />
              {terms.length > 1 && <button type="button" onClick={() => setTerms(terms.filter((_, j) => j !== i))} className="text-gray-400 hover:text-gray-600 px-1"><X size={16} /></button>}
            </div>
          ))}
          <div className="flex flex-wrap gap-2 items-center">
            {terms.length < 5 && <button type="button" onClick={() => setTerms([...terms, ''])} className="text-sm text-primary-600 hover:underline flex items-center gap-1"><Plus size={14} /> Add another</button>}
            <span className="flex-1" />
            <Button onClick={search} disabled={!clean.length || !!busy}>
              {busy === 'search' ? <Loader2 size={14} className="animate-spin" /> : <UserSearch size={14} />} Search
            </Button>
          </div>
          {terms.some(t => t.trim() && t.trim().length < 4) && <p className="text-xs text-gray-400">At least 4 characters each.</p>}
        </div>
      </Card>

      {found && (
        <Card className="p-0 overflow-hidden">
          <div className="p-4 sm:p-5 border-b border-gray-100 flex flex-wrap gap-3 items-center justify-between">
            <p className="text-sm text-gray-700">
              {total ? <>Found in <strong>{total}</strong> record{total === 1 ? '' : 's'} in {found.length} place{found.length === 1 ? '' : 's'}.</> : 'Nothing found.'}
            </p>
            {total > 0 && (
              <Button variant="secondary" onClick={exportXlsx} disabled={!!busy}>
                {busy === 'export' ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} Export to Excel
              </Button>
            )}
          </div>
          {found.length > 0 && (
            <ul className="divide-y divide-gray-100">
              {found.map(f => (
                <li key={f.table} className="px-4 sm:px-5 py-2.5">
                  <button type="button" onClick={() => setOpen(open === f.table ? null : f.table)} className="w-full flex flex-wrap items-center gap-2 text-left">
                    <span className="font-medium text-gray-800">{f.label}</span>
                    <span className="text-xs text-gray-500">{f.count} record{f.count === 1 ? '' : 's'}</span>
                    <span className="flex-1" />
                    <span className={`text-xs px-2 py-0.5 rounded-full ${POLICY[f.policy].cls}`}>{POLICY[f.policy].text}</span>
                  </button>
                  {open === f.table && (
                    <ul className="mt-2 space-y-1">
                      {f.rows.map(r => (
                        <li key={r.rowid} className="text-xs text-gray-600 bg-gray-50 rounded px-2 py-1 break-words">
                          <span className="text-gray-400">{r.columns.join(', ')}:</span> {r.preview}
                        </li>
                      ))}
                      {f.count > f.rows.length && <li className="text-xs text-gray-400">… and {f.count - f.rows.length} more (all in the export)</li>}
                    </ul>
                  )}
                </li>
              ))}
            </ul>
          )}
          {erasable > 0 && (
            <div className="p-4 sm:p-5 border-t border-gray-100 bg-red-50/40 space-y-2">
              <p className="text-sm text-gray-700 flex items-start gap-2">
                <AlertTriangle size={14} className="text-red-600 mt-0.5 flex-shrink-0" />
                <span>
                  Anonymise replaces the text above by “[removed]” in {erasable} record{erasable === 1 ? '' : 's'} and cannot be undone. Export first if the person asked for a copy.
                  Invoices, orders, payments and filed documents are kept as the law requires; a user account is deleted in the Users tab.
                </span>
              </p>
              <div className="flex flex-wrap gap-2 items-center">
                <input value={confirm} onChange={e => setConfirm(e.target.value)} placeholder="Type ANONYMISE"
                  className="border border-gray-300 rounded-lg px-3 py-2 text-sm w-48 focus:outline-none focus:ring-2 focus:ring-red-400" />
                <Button variant="danger" onClick={erase} disabled={confirm !== 'ANONYMISE' || !!busy}>
                  {busy === 'erase' ? <Loader2 size={14} className="animate-spin" /> : <Eraser size={14} />} Anonymise
                </Button>
              </div>
            </div>
          )}
          {result && (
            <p className="m-4 sm:m-5 text-sm text-green-800 bg-green-50 border border-green-200 rounded-lg px-3 py-2 flex items-start gap-2">
              <CheckCircle size={14} className="mt-0.5 flex-shrink-0" />
              <span>Done: {sum(result.changed)} record(s) anonymised, {sum(result.deleted)} saved reading(s) deleted, {sum(result.kept)} accounting record(s) kept{result.accounts ? `; ${result.accounts} user account(s) still to delete in the Users tab` : ''}.</span>
            </p>
          )}
        </Card>
      )}
    </div>
  );
}
