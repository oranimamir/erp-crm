import { useState } from 'react';
import { Loader2, CheckCircle, AlertTriangle } from 'lucide-react';
import api from '../lib/api';

interface CheckResult {
  settings: { active: boolean; bucket: string | null; path: string; endpoint: string | null; key_id_set: boolean; secret_set: boolean; key_id_length: number };
  warnings: string[];
  ok: boolean;
  empty?: boolean;
  failed?: boolean;
  output: string;
}

/** Settings → Storage: asks the backup bucket what it holds and shows its exact answer */
export default function BackupConnectionCheck() {
  const [busy, setBusy] = useState(false);
  const [result, setResult] = useState<CheckResult | null>(null);
  const [error, setError] = useState('');

  async function run() {
    setBusy(true); setError(''); setResult(null);
    try {
      const { data } = await api.post('/health/backup-check');
      setResult(data);
    } catch (e: any) {
      setError(e.response?.data?.error || e.message || 'Check failed');
    } finally {
      setBusy(false);
    }
  }

  const verdict = result
    ? result.ok
      ? { tone: 'green', text: 'Connected — the bucket holds the database backup.' }
      : result.empty
        ? { tone: 'amber', text: 'Connected, but the bucket has no backup yet. If this stays so after a few minutes, redeploy and check again.' }
        : { tone: 'red', text: 'The bucket could not be reached — see Cloudflare\'s answer and the hints below.' }
    : null;

  return (
    <div className="mt-2">
      <button onClick={run} disabled={busy}
        className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border border-gray-300 bg-white hover:bg-gray-50 disabled:opacity-50">
        {busy && <Loader2 size={12} className="animate-spin" />} Test backup connection
      </button>
      {error && <p className="text-xs text-red-600 mt-2">{error}</p>}
      {result && verdict && (
        <div className="mt-2 space-y-2 text-xs">
          <p className={`flex items-start gap-1.5 font-medium ${verdict.tone === 'green' ? 'text-green-700' : verdict.tone === 'amber' ? 'text-amber-700' : 'text-red-700'}`}>
            {verdict.tone === 'green' ? <CheckCircle size={14} className="shrink-0 mt-px" /> : <AlertTriangle size={14} className="shrink-0 mt-px" />}
            {verdict.text}
          </p>
          {result.warnings.length > 0 && (
            <ul className="list-disc pl-5 text-amber-800 space-y-0.5">
              {result.warnings.map(w => <li key={w}>{w}</li>)}
            </ul>
          )}
          <p className="text-gray-500">
            Bucket <code>{result.settings.bucket || '—'}</code> · folder <code>{result.settings.path}</code> · endpoint <code>{result.settings.endpoint || '—'}</code> · key id {result.settings.key_id_set ? `${result.settings.key_id_length} characters` : 'missing'} · secret {result.settings.secret_set ? 'set' : 'missing'}
          </p>
          {result.output && (
            <pre className="whitespace-pre-wrap break-all bg-gray-900 text-gray-100 rounded-lg p-3 max-h-60 overflow-auto text-[11px]">{result.output}</pre>
          )}
        </div>
      )}
    </div>
  );
}
