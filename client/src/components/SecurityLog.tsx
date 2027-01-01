import { useEffect, useState } from 'react';
import { ShieldCheck, Loader2 } from 'lucide-react';
import api from '../lib/api';
import Card from './ui/Card';
import SearchBar from './ui/SearchBar';
import Pagination from './ui/Pagination';

/**
 * User Management → Security log: sign-ins, wrong passwords / codes, lock-outs,
 * sessions ended, user and rights changes, backup downloads and exports.
 * Read only; entries are kept 2 years.
 */

interface Row { id: number; created_at: string; user_id: number | null; user_name: string | null; event: string; detail: string | null; ip: string | null }
interface Data { rows: Row[]; total: number; page: number; pages: number; events: { event: string; n: number }[]; keep_days: number }

const LABELS: Record<string, string> = {
  login: 'Signed in',
  login_failed: 'Wrong password',
  code_failed: 'Wrong login code',
  code_locked: 'Login codes locked',
  logout_all: 'Signed out everywhere',
  password_changed: 'Password changed',
  user_created: 'User created',
  user_invited: 'User invited',
  user_updated: 'User changed',
  user_deleted: 'User deleted',
  user_signed_out: 'Signed out by admin',
  backup_download: 'Backup downloaded',
  data_export: 'Data exported',
  ai_question: 'Ask AI question',
  stock_email_refused: 'Stock email refused',
  service_key_used: 'Budget API key',
  archive_purged: 'Archive cleaned',
  personal_data_search: 'Personal data search',
  personal_data_anonymised: 'Personal data anonymised',
};
const WARN = new Set(['login_failed', 'code_failed', 'code_locked', 'user_deleted', 'personal_data_anonymised']);

const fmtTime = (s: string) => {
  const d = new Date(s.replace(' ', 'T') + (s.endsWith('Z') ? '' : 'Z'));
  if (isNaN(d.getTime())) return s;
  const p = (n: number) => String(n).padStart(2, '0');
  return `${p(d.getDate())}/${p(d.getMonth() + 1)}/${d.getFullYear()} ${p(d.getHours())}:${p(d.getMinutes())}`;
};

export default function SecurityLog() {
  const [data, setData] = useState<Data | null>(null);
  const [event, setEvent] = useState('');
  const [search, setSearch] = useState('');
  const [page, setPage] = useState(1);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let live = true;
    setLoading(true);
    api.get('/users/security-log', { params: { event: event || undefined, search: search || undefined, page } })
      .then(r => { if (live) setData(r.data); })
      .catch(() => { if (live) setData(null); })
      .finally(() => { if (live) setLoading(false); });
    return () => { live = false; };
  }, [event, search, page]);

  return (
    <Card className="p-0 overflow-hidden">
      <div className="p-4 sm:p-5 border-b border-gray-100 space-y-3">
        <div>
          <h2 className="font-semibold text-gray-900 flex items-center gap-2"><ShieldCheck size={16} className="text-gray-400" /> Security log</h2>
          <p className="text-sm text-gray-500 mt-0.5">
            Sign-ins, wrong passwords and codes, user changes, backup downloads and exports — who, when and from which IP address. Kept {data ? Math.round(data.keep_days / 365) : 2} years.
          </p>
        </div>
        <div className="flex flex-wrap gap-2 items-center">
          <div className="flex-1 min-w-[200px]"><SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search person, detail, IP…" /></div>
          <select value={event} onChange={e => { setEvent(e.target.value); setPage(1); }}
            className="border border-gray-300 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500">
            <option value="">All events</option>
            {(data?.events || []).map(e => <option key={e.event} value={e.event}>{LABELS[e.event] || e.event} ({e.n})</option>)}
          </select>
        </div>
      </div>
      {loading && !data ? (
        <p className="flex items-center justify-center gap-2 text-sm text-gray-400 py-12"><Loader2 size={14} className="animate-spin" /> Loading…</p>
      ) : !data?.rows.length ? (
        <p className="text-center text-sm text-gray-400 py-12">Nothing recorded yet.</p>
      ) : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="bg-gray-50 text-xs text-gray-500 uppercase tracking-wide">
              <tr>
                <th className="text-left px-4 py-2 font-medium">When</th>
                <th className="text-left px-4 py-2 font-medium">Event</th>
                <th className="text-left px-4 py-2 font-medium">Who</th>
                <th className="text-left px-4 py-2 font-medium">Detail</th>
                <th className="text-left px-4 py-2 font-medium">IP</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {data.rows.map(r => (
                <tr key={r.id} className="align-top">
                  <td className="px-4 py-2 whitespace-nowrap text-gray-600">{fmtTime(r.created_at)}</td>
                  <td className="px-4 py-2 whitespace-nowrap">
                    <span className={`inline-block px-2 py-0.5 rounded-full text-xs font-medium ${WARN.has(r.event) ? 'bg-amber-50 text-amber-700' : 'bg-gray-100 text-gray-700'}`}>
                      {LABELS[r.event] || r.event}
                    </span>
                  </td>
                  <td className="px-4 py-2 whitespace-nowrap text-gray-800">{r.user_name || (r.user_id ? `#${r.user_id}` : '—')}</td>
                  <td className="px-4 py-2 text-gray-600 break-words max-w-md">{r.detail || ''}</td>
                  <td className="px-4 py-2 whitespace-nowrap text-gray-400 text-xs">{r.ip || ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {data && data.pages > 1 && (
        <div className="p-3 border-t border-gray-100">
          <Pagination page={page} totalPages={data.pages} onPageChange={setPage} />
        </div>
      )}
    </Card>
  );
}
