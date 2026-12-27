import { useEffect, useRef, useState, Fragment, type ReactNode } from 'react';
import { Sparkles, Send, Loader2, Download, Trash2, RotateCcw, Mail, ChevronDown, ChevronRight, AlertTriangle } from 'lucide-react';
import api from '../lib/api';
import { useAuth } from '../contexts/AuthContext';
import { useToast } from '../contexts/ToastContext';

interface AskItem {
  id: number; question: string; answer: string | null; error: string | null; created_at: string;
  files: Array<{ name: string; url: string }>;
  queries: Array<{ purpose: string; sql: string; rows: number; error?: string }>;
  cost_usd: number | null; emailed_to: string | null; email_error?: string | null;
}

const EXAMPLES = [
  'What was the average cost per kg of lactic acid we bought from January to March 2026?',
  'Send me the revenues report from March to April 2026',
  'Which customers paid late this year, and by how many days on average?',
  'Total supplier invoices per category in 2026, as an Excel file',
];

/** **bold** inside a line */
function inline(text: string): ReactNode {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : <Fragment key={i}>{p}</Fragment>));
}

/** The small part of markdown the answers use: headings, bullets, tables, bold */
function Answer({ text }: { text: string }) {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\|.*\|\s*$/.test(line)) {
      const rows: string[][] = [];
      while (i < lines.length && /^\s*\|.*\|\s*$/.test(lines[i])) {
        const cells = lines[i].trim().slice(1, -1).split('|').map(c => c.trim());
        if (!cells.every(c => /^:?-{2,}:?$/.test(c))) rows.push(cells);
        i++;
      }
      i--;
      const [head, ...body] = rows;
      out.push(
        <div key={i} className="overflow-x-auto my-2">
          <table className="text-sm border border-gray-200 rounded">
            <thead className="bg-gray-50"><tr>{head?.map((c, k) => <th key={k} className="px-3 py-1.5 text-left font-semibold text-gray-700 border-b border-gray-200">{inline(c)}</th>)}</tr></thead>
            <tbody>{body.map((r, k) => <tr key={k} className="border-b border-gray-100">{r.map((c, m) => (
              <td key={m} className={`px-3 py-1.5 ${/^[-€$£\d.,%\s]+$/.test(c) ? 'text-right tabular-nums' : ''}`}>{inline(c)}</td>
            ))}</tr>)}</tbody>
          </table>
        </div>,
      );
    } else if (/^#{1,4}\s/.test(line)) {
      out.push(<p key={i} className="font-semibold text-gray-900 mt-3">{inline(line.replace(/^#+\s/, ''))}</p>);
    } else if (/^\s*[-*•]\s/.test(line)) {
      out.push(<p key={i} className="pl-4 -indent-3">• {inline(line.replace(/^\s*[-*•]\s/, ''))}</p>);
    } else if (!line.trim()) {
      out.push(<div key={i} className="h-2" />);
    } else {
      out.push(<p key={i}>{inline(line)}</p>);
    }
  }
  return <div className="text-sm text-gray-800 leading-relaxed space-y-0.5">{out}</div>;
}

export default function AskPage() {
  const { user } = useAuth();
  const { addToast } = useToast();
  const [question, setQuestion] = useState('');
  const [email, setEmail] = useState(false);
  const [busy, setBusy] = useState(false);
  const [items, setItems] = useState<AskItem[]>([]);
  const [openSteps, setOpenSteps] = useState<Record<number, boolean>>({});
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (user?.role !== 'admin') return;
    api.get('/ask/history').then(r => setItems(r.data)).catch(() => {});
  }, [user?.role]);

  if (user?.role !== 'admin') {
    return <div className="p-6 text-sm text-gray-600">Ask AI is available to admins only.</div>;
  }

  const ask = async (q = question) => {
    const text = q.trim();
    if (!text || busy) return;
    setBusy(true);
    try {
      const { data } = await api.post('/ask', { question: text, email }, { timeout: 300_000 });
      setItems(prev => [data, ...prev.filter(x => x.id !== data.id)]);
      setQuestion('');
      if (data.emailed_to) addToast(`Answer emailed to ${data.emailed_to}`, 'success');
      if (data.email_error) addToast(`Not emailed: ${data.email_error}`, 'error');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'The question could not be answered', 'error');
      api.get('/ask/history').then(r => setItems(r.data)).catch(() => {});
    } finally {
      setBusy(false);
    }
  };

  const download = async (f: { name: string; url: string }) => {
    try {
      const res = await api.get(f.url, { responseType: 'blob' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(res.data);
      a.download = f.name;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    } catch {
      addToast('The file could not be downloaded — ask again', 'error');
    }
  };

  const remove = async (id: number) => {
    try { await api.delete(`/ask/${id}`); setItems(prev => prev.filter(x => x.id !== id)); }
    catch { addToast('Could not delete', 'error'); }
  };

  return (
    <div className="max-w-4xl mx-auto space-y-5">
      <div>
        <h1 className="text-2xl font-bold text-gray-900 flex items-center gap-2"><Sparkles className="text-primary-600" size={24} /> Ask AI</h1>
        <p className="text-sm text-gray-500 mt-1">Ask about your data in plain words — figures, averages, lists, reports. The AI only reads the data; it never changes anything.</p>
      </div>

      <div className="bg-white rounded-xl border border-gray-200 shadow-sm p-4 space-y-3">
        <textarea
          ref={inputRef}
          value={question}
          onChange={e => setQuestion(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); ask(); } }}
          rows={3}
          placeholder="e.g. What was the average cost of Circulac LF88 from January to March 2026?"
          className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
          disabled={busy}
        />
        <div className="flex flex-wrap items-center justify-between gap-3">
          <label className="inline-flex items-center gap-2 text-sm text-gray-600">
            <input type="checkbox" checked={email} onChange={e => setEmail(e.target.checked)} className="rounded border-gray-300" />
            <Mail size={14} /> Also email me the answer
            <span className="text-xs text-gray-400">(automatic when you write "send me…")</span>
          </label>
          <button onClick={() => ask()} disabled={busy || !question.trim()}
            className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-primary-600 text-white text-sm font-medium hover:bg-primary-700 disabled:opacity-50">
            {busy ? <Loader2 size={16} className="animate-spin" /> : <Send size={16} />} {busy ? 'Working it out…' : 'Ask'}
          </button>
        </div>
        {busy && <p className="text-xs text-gray-500">Looking up the figures — this usually takes 10–60 seconds.</p>}
        {!items.length && !busy && (
          <div className="pt-1">
            <p className="text-xs text-gray-500 mb-1.5">Try for example:</p>
            <div className="flex flex-wrap gap-2">
              {EXAMPLES.map(x => (
                <button key={x} onClick={() => { setQuestion(x); inputRef.current?.focus(); }}
                  className="text-xs px-2.5 py-1 rounded-full border border-gray-200 text-gray-600 hover:bg-gray-50 text-left">{x}</button>
              ))}
            </div>
          </div>
        )}
      </div>

      {items.map(it => (
        <div key={it.id} className="bg-white rounded-xl border border-gray-200 shadow-sm p-4 space-y-3">
          <div className="flex items-start justify-between gap-3">
            <p className="font-medium text-gray-900">{it.question}</p>
            <div className="flex items-center gap-1 shrink-0">
              <span className="text-xs text-gray-400 mr-1">{new Date(it.created_at.replace(' ', 'T') + 'Z').toLocaleString('en-GB', { dateStyle: 'short', timeStyle: 'short' })}</span>
              <button title="Ask again (fresh figures)" onClick={() => ask(it.question)} disabled={busy} className="p-1.5 rounded text-gray-400 hover:text-primary-600 hover:bg-gray-50"><RotateCcw size={15} /></button>
              <button title="Edit and ask" onClick={() => { setQuestion(it.question); inputRef.current?.focus(); window.scrollTo({ top: 0, behavior: 'smooth' }); }}
                className="px-1.5 py-1 rounded text-xs text-gray-400 hover:text-primary-600 hover:bg-gray-50">Edit</button>
              <button title="Delete" onClick={() => remove(it.id)} className="p-1.5 rounded text-gray-400 hover:text-red-600 hover:bg-gray-50"><Trash2 size={15} /></button>
            </div>
          </div>
          {it.error ? (
            <p className="text-sm text-red-700 bg-red-50 border border-red-200 rounded-lg px-3 py-2 flex items-center gap-2"><AlertTriangle size={15} /> {it.error}</p>
          ) : it.answer ? (
            <Answer text={it.answer} />
          ) : (
            <p className="text-sm text-gray-400">No answer (interrupted).</p>
          )}
          {it.files.length > 0 && (
            <div className="flex flex-wrap gap-2">
              {it.files.map(f => (
                <button key={f.url} onClick={() => download(f)}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-green-200 bg-green-50 text-green-800 text-sm font-medium hover:bg-green-100">
                  <Download size={15} /> {f.name}
                </button>
              ))}
            </div>
          )}
          <div className="flex flex-wrap items-center gap-3 text-xs text-gray-400">
            {it.emailed_to && <span className="inline-flex items-center gap-1"><Mail size={12} /> emailed to {it.emailed_to}</span>}
            {it.cost_usd != null && <span>AI cost ≈ ${it.cost_usd.toFixed(3)}</span>}
            {it.queries.length > 0 && (
              <button onClick={() => setOpenSteps(p => ({ ...p, [it.id]: !p[it.id] }))} className="inline-flex items-center gap-0.5 hover:text-gray-600">
                {openSteps[it.id] ? <ChevronDown size={12} /> : <ChevronRight size={12} />} How it was looked up ({it.queries.length})
              </button>
            )}
          </div>
          {openSteps[it.id] && (
            <div className="space-y-2">
              {it.queries.map((q, k) => (
                <div key={k} className="text-xs bg-gray-50 border border-gray-200 rounded p-2">
                  <p className="text-gray-600">{q.purpose || 'Query'} — {q.error ? <span className="text-red-600">{q.error}</span> : `${q.rows} row(s)`}</p>
                  <pre className="mt-1 whitespace-pre-wrap text-gray-500 font-mono text-[11px]">{q.sql}</pre>
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
