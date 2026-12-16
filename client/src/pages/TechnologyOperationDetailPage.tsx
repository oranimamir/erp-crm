import { useEffect, useRef, useState } from 'react';
import { useParams, Link, useNavigate } from 'react-router-dom';
import {
  ArrowLeft, Cpu, Loader2, Upload, Plus, Pencil, Trash2, Eye, Check, X, AlertTriangle, FileText, Receipt, RefreshCw, Download, FileSpreadsheet, FolderDown,
} from 'lucide-react';
import api from '../lib/api';
import { formatDate, todayISO } from '../lib/dates';
import { useToast } from '../contexts/ToastContext';
import { useFilePreview } from '../lib/useFilePreview';
import Button from '../components/ui/Button';
import ConfirmDialog from '../components/ui/ConfirmDialog';
import FilePreviewModal from '../components/ui/FilePreviewModal';
import TechnologyOperationFormModal, { type TechnologyOperation } from '../components/TechnologyOperationFormModal';
import { TO_STATUSES, toStatusOf } from '../lib/toStatus';
import ExpenseCategoryMonthTable from '../components/ExpenseCategoryMonthTable';
import { exportExpensesExcel } from '../lib/expenseExport';

/**
 * One technology operation: its expenses (supplier invoices / receipts uploaded
 * here, read automatically, editable) and the TI… invoices generated from them
 * — at cost, plus a service fee line when wanted. An expense on a generated
 * invoice shows which; ticked expenses go on the next invoice.
 */

interface Expense {
  id: number;
  expense_date: string | null;
  supplier_name: string | null;
  reference: string | null;
  description: string | null;
  net_amount: number;
  vat_amount: number | null;
  total_amount: number | null;
  currency: string;
  fx_rate: number | null;
  eur_amount: number | null;
  file_path: string | null;
  file_name: string | null;
  read_by: string | null;
  read_warning: string | null;
  demo_invoice_id: number | null;
  /** Admin / Employees / Consumables / Logistics … */
  expense_category: string | null;
  invoice_document_id: number | null;
  invoice_number: string | null;
  /** A customer invoice not generated here (uploaded / linked) this expense is billed on */
  billed_invoice_id: number | null;
  billed_invoice_number: string | null;
  invoice_status: 'draft' | 'final' | null;
}

interface TechInvoice {
  id: number;
  invoice_number: string;
  status: 'draft' | 'final';
  has_draft: number;
  doc_date: string | null;
  total: number;
  currency: string;
  recorded_id: number | null;
  recorded_status: string | null;
  /** generated = a TI made here; uploaded = a customer invoice linked to the operation */
  kind: 'generated' | 'uploaded';
  file_path?: string | null;
  file_name?: string | null;
}

interface Detail extends TechnologyOperation {
  expenses: Expense[];
  invoices: TechInvoice[];
  expenses_eur: number;
  invoiced_eur: number;
}

type ExpenseDraft = {
  expense_date: string; supplier_name: string; reference: string; description: string;
  net_amount: string; vat_amount: string; total_amount: string; currency: string; expense_category: string;
};

const CURRENCIES = ['EUR', 'USD', 'GBP', 'CHF', 'DKK', 'SEK', 'NOK', 'PLN', 'CNY', 'JPY'];
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const monthLabel = (key: string) => key === 'none' ? 'No date' : `${MONTHS[Number(key.slice(5, 7)) - 1]} ${key.slice(0, 4)}`;
/** An expense's EUR value: its converted amount, the net when it is in EUR, else null (no rate — never the foreign figure as euros). */
const eurOfExpense = (e: { eur_amount: number | null; net_amount: number; currency: string }): number | null =>
  e.eur_amount != null ? Number(e.eur_amount) : String(e.currency || 'EUR').toUpperCase() === 'EUR' ? Number(e.net_amount) || 0 : null;
const sumEur = (list: Array<{ eur_amount: number | null; net_amount: number; currency: string }>) =>
  list.reduce((t, e) => t + (eurOfExpense(e) ?? 0), 0);
const money = (n: number | null | undefined) =>
  n == null ? '' : Number(n).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cellInput = 'w-full rounded border border-gray-300 px-1.5 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-primary-500';

const draftOf = (e?: Partial<Expense>): ExpenseDraft => ({
  expense_date: e?.expense_date || todayISO(),
  supplier_name: e?.supplier_name || '',
  reference: e?.reference || '',
  description: e?.description || '',
  net_amount: e?.net_amount != null ? String(e.net_amount) : '',
  vat_amount: e?.vat_amount != null ? String(e.vat_amount) : '',
  total_amount: e?.total_amount != null ? String(e.total_amount) : '',
  currency: e?.currency || 'EUR',
  expense_category: e?.expense_category || '',
});

export default function TechnologyOperationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { addToast } = useToast();
  const preview = useFilePreview();
  const [op, setOp] = useState<Detail | null>(null);
  const [loading, setLoading] = useState(true);
  const [showEdit, setShowEdit] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [uploading, setUploading] = useState(0);
  const [dragOver, setDragOver] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);

  // Inline edit: an expense id, or 'new' for a manual expense
  const [editingId, setEditingId] = useState<number | 'new' | null>(null);
  const [draft, setDraft] = useState<ExpenseDraft>(draftOf());
  const [savingExpense, setSavingExpense] = useState(false);
  const [deleteExpense, setDeleteExpense] = useState<Expense | null>(null);

  // Ticked expenses go on the next invoice
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [downloading, setDownloading] = useState(false);
  const [downloadingAll, setDownloadingAll] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [invoiceBusy, setInvoiceBusy] = useState<string | null>(null);

  const [pdf, setPdf] = useState<{ name: string; url: string | null; invoiceId: number } | null>(null);
  const [categories, setCategories] = useState<string[]>([]);
  // Associate ticked expenses with an invoice: 'doc:<id>' | 'inv:<id>' | 'none'
  const [assocTarget, setAssocTarget] = useState('');
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkSearch, setLinkSearch] = useState('');
  const [linkRows, setLinkRows] = useState<any[] | null>(null);
  const [rereading, setRereading] = useState<Set<number>>(new Set());
  const [rereadingAll, setRereadingAll] = useState(false);
  // Invoice lines: one per category (summed) or one per expense
  const [groupBy, setGroupBy] = useState<'category' | 'expense'>(() => {
    try { return localStorage.getItem('to.invoiceGroup') === 'expense' ? 'expense' : 'category'; } catch { return 'category'; }
  });
  const [deleteInvoice, setDeleteInvoice] = useState<TechInvoice | null>(null);

  const load = async (keepSelection = false) => {
    try {
      const { data } = await api.get(`/technology-operations/${id}`);
      setOp(data);
      if (!keepSelection) {
        setSelected(new Set((data.expenses as Expense[]).filter(e => !e.invoice_document_id && !e.billed_invoice_id).map(e => e.id)));
      }
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to load the operation', 'error');
      navigate('/technology-operations');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => { setLoading(true); load(); }, [id]);
  useEffect(() => { api.get('/technology-operations/expense-categories/list').then(r => setCategories(r.data || [])).catch(() => {}); }, []);

  /** "+ New category…" in a category list: asks for the name and adds it. */
  async function newCategory(): Promise<string | null> {
    const name = window.prompt('New expense category');
    if (!name || !name.trim()) return null;
    try {
      const { data } = await api.post('/technology-operations/expense-categories/list', { name: name.trim() });
      setCategories(data || []);
      return (data as string[]).find(c => c.toLowerCase() === name.trim().toLowerCase()) || name.trim();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to add the category', 'error');
      return null;
    }
  }

  async function setCategory(e: Expense, value: string) {
    let cat = value;
    if (value === '__new') { const added = await newCategory(); if (!added) return; cat = added; }
    try {
      await api.put(`/technology-operations/${id}/expenses/${e.id}`, { expense_category: cat || null });
      setOp(prev => prev ? { ...prev, expenses: prev.expenses.map(x => x.id === e.id ? { ...x, expense_category: cat || null } : x) } : prev);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to change the category', 'error');
    }
  }

  /** Puts expenses on one of the operation's invoices (or back to Not invoiced). */
  async function associate(ids: number[], target: string) {
    if (!ids.length || !target) return;
    const [type, raw] = target === 'none' ? ['none', ''] : target.split(':');
    try {
      const { data } = await api.post(`/technology-operations/${id}/expenses/associate`, {
        expense_ids: ids, target: { type: type === 'doc' ? 'document' : type === 'inv' ? 'invoice' : 'none', id: Number(raw) || undefined },
      });
      addToast(`${data.updated} expense${data.updated === 1 ? '' : 's'} → ${data.target}`, 'success');
      // Shown at once; the page refreshes behind it
      const docId = type === 'doc' ? Number(raw) : null, invId = type === 'inv' ? Number(raw) : null;
      const picked = op?.invoices.find(i => (docId && i.kind === 'generated' && i.id === docId) || (invId && i.kind === 'uploaded' && i.id === invId));
      const idSet = new Set(ids);
      setOp(prev => prev ? { ...prev, expenses: prev.expenses.map(e => idSet.has(e.id) ? {
        ...e, invoice_document_id: docId, billed_invoice_id: invId,
        invoice_number: docId ? picked?.invoice_number ?? e.invoice_number : null,
        billed_invoice_number: invId ? picked?.invoice_number ?? null : null,
        invoice_status: docId ? (picked?.status ?? null) : null,
      } : e) } : prev);
      setSelected(prev => { const next = new Set(prev); for (const i of ids) next.delete(i); return next; });
      void load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to associate', 'error');
    }
  }

  async function loadLinkCandidates(q = linkSearch) {
    try {
      const { data } = await api.get(`/technology-operations/${id}/invoice-candidates`, { params: { search: q || undefined } });
      setLinkRows(data || []);
    } catch { setLinkRows([]); }
  }

  async function linkInvoice(invoiceId: number) {
    try {
      await api.post(`/technology-operations/${id}/invoices/link`, { invoice_id: invoiceId });
      addToast('Invoice linked to the operation — you can now put expenses on it', 'success');
      setLinkOpen(false);
      await load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to link the invoice', 'error');
    }
  }

  async function unlinkInvoice(inv: TechInvoice) {
    if (!window.confirm(`Take ${inv.invoice_number} off this operation? The invoice is kept; its expenses become "Not invoiced".`)) return;
    try {
      await api.post(`/technology-operations/${id}/invoices/${inv.id}/unlink`);
      await load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to unlink the invoice', 'error');
    }
  }

  async function reread(e: Expense) {
    setRereading(prev => new Set(prev).add(e.id));
    try {
      const { data } = await api.post(`/technology-operations/${id}/expenses/${e.id}/reread`);
      if (data.ok) addToast('Read again — check the figures', 'success');
      else addToast(`Could not read it: ${data.reason || 'no amount found'} — type the amounts in with the pencil`, 'error');
      await load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to read the file again', 'error');
    } finally {
      setRereading(prev => { const n = new Set(prev); n.delete(e.id); return n; });
    }
  }

  async function rereadUnread() {
    setRereadingAll(true);
    try {
      const { data } = await api.post(`/technology-operations/${id}/expenses/reread-unread`);
      const failed = data.failed || [];
      addToast(`${data.fixed} of ${data.tried} read${failed.length ? ` — not read: ${failed.slice(0, 3).map((f: any) => `${f.name} (${f.reason})`).join('; ')}${failed.length > 3 ? '…' : ''}` : ''}`,
        failed.length ? 'info' : 'success');
      await load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to read the files again', 'error');
    } finally {
      setRereadingAll(false);
    }
  }

  async function uploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (!list.length) return;
    const form = new FormData();
    for (const f of list) form.append('files', f);
    setUploading(list.length);
    try {
      const { data } = await api.post(`/technology-operations/${id}/expenses`, form);
      const added: Expense[] = data.expenses || [];
      const flagged = added.filter(e => e.read_warning).length;
      addToast(`${added.length} expense${added.length === 1 ? '' : 's'} added${flagged ? ` — ${flagged} to check` : ''}`, flagged ? 'info' : 'success');
      await load(true);
      setSelected(prev => new Set([...prev, ...added.map(e => e.id)]));
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Upload failed', 'error');
    } finally {
      setUploading(0);
      if (fileInput.current) fileInput.current.value = '';
    }
  }

  function startEdit(e: Expense | null) {
    setEditingId(e ? e.id : 'new');
    setDraft(draftOf(e ?? undefined));
  }

  async function saveExpense() {
    setSavingExpense(true);
    try {
      const body = {
        ...draft,
        net_amount: draft.net_amount === '' ? 0 : Number(draft.net_amount),
        vat_amount: draft.vat_amount === '' ? null : Number(draft.vat_amount),
        total_amount: draft.total_amount === '' ? null : Number(draft.total_amount),
        expense_category: draft.expense_category || null,
      };
      if (editingId === 'new') {
        const { data } = await api.post(`/technology-operations/${id}/expenses`, body);
        const added: Expense[] = data.expenses || [];
        await load(true);
        setSelected(prev => new Set([...prev, ...added.map(e => e.id)]));
      } else {
        await api.put(`/technology-operations/${id}/expenses/${editingId}`, body);
        await load(true);
      }
      setEditingId(null);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save the expense', 'error');
    } finally {
      setSavingExpense(false);
    }
  }

  async function removeExpense(e: Expense) {
    try {
      await api.delete(`/technology-operations/${id}/expenses/${e.id}`);
      setSelected(prev => { const next = new Set(prev); next.delete(e.id); return next; });
      await load(true);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete the expense', 'error');
    }
  }

  async function setStatus(status: string) {
    try {
      const { data } = await api.put(`/technology-operations/${id}`, { status });
      setOp(prev => (prev ? { ...prev, status: data.status } : prev));
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to change the status', 'error');
    }
  }

  async function handleDelete() {
    try {
      await api.delete(`/technology-operations/${id}`);
      addToast(`${op?.to_number} deleted`, 'success');
      navigate('/technology-operations');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete', 'error');
    }
  }

  async function openPdf(inv: TechInvoice) {
    const name = `${inv.invoice_number}${inv.status === 'draft' ? '-DRAFT' : ''}.pdf`;
    setPdf({ name, url: null, invoiceId: inv.id });
    try {
      const res = await api.get(`/invoice-documents/${inv.id}/pdf`, { responseType: 'blob' });
      setPdf({ name, url: URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' })), invoiceId: inv.id });
    } catch {
      addToast('Failed to load the PDF', 'error');
      setPdf(null);
    }
  }

  function closePdf() {
    if (pdf?.url) URL.revokeObjectURL(pdf.url);
    setPdf(null);
  }

  function downloadPdf() {
    if (!pdf?.url) return;
    const a = document.createElement('a');
    a.href = pdf.url; a.download = pdf.name; a.click();
  }

  async function removeInvoice(inv: TechInvoice) {
    try {
      await api.delete(`/invoice-documents/${inv.id}`);
      addToast(`Invoice ${inv.invoice_number} deleted — its expenses can be invoiced again`, 'success');
      await load();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete the invoice', 'error');
    }
  }

  function generateInvoice() {
    const free = new Set((op?.expenses || []).filter(e => !e.invoice_document_id && !e.billed_invoice_id).map(e => e.id));
    const ids = [...selected].filter(x => free.has(x));
    if (!ids.length) { addToast('Tick expenses that are not invoiced yet', 'error'); return; }
    try { localStorage.setItem('to.invoiceGroup', groupBy); } catch { /* not remembered */ }
    navigate(`/invoices/documents/new?to_id=${id}&expense_ids=${ids.join(',')}&group=${groupBy}`);
  }

  if (loading || !op) {
    return <div className="flex justify-center py-20"><Loader2 className="animate-spin text-primary-600" size={24} /></div>;
  }

  const st = toStatusOf(op.status);
  const uninvoiced = op.expenses.filter(e => !e.invoice_document_id && !e.billed_invoice_id);
  // Any expense can be ticked (to associate it with an invoice); Generate invoice uses the not-invoiced ones
  const selectable = (_e: Expense) => true;
  const invoiceOptions = op.invoices.map(inv => ({
    value: inv.kind === 'generated' ? `doc:${inv.id}` : `inv:${inv.id}`,
    label: `${inv.invoice_number}${inv.kind === 'generated' ? (inv.status === 'draft' ? ' (draft)' : '') : ' (uploaded)'}`,
  }));
  const valueOf = (e: Expense) => e.invoice_document_id ? `doc:${e.invoice_document_id}` : e.billed_invoice_id ? `inv:${e.billed_invoice_id}` : 'none';
  // The header box ticks / unticks every expense (invoiced or not); half-ticked when only some are
  const saveBlob = (blob: Blob, name: string) => {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = name; document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  };
  const nameFrom = (disposition: string | undefined, fallback: string) => {
    const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition || '');
    if (star) { try { return decodeURIComponent(star[1]); } catch { /* plain name below */ } }
    return /filename="([^"]+)"/i.exec(disposition || '')?.[1] || fallback;
  };
  const errorOf = async (err: any, fallback: string) => {
    const d = err?.response?.data;
    if (d instanceof Blob) { try { return JSON.parse(await d.text()).error || fallback; } catch { return fallback; } }
    return d?.error || fallback;
  };
  const downloadExpense = async (e: Expense) => {
    try {
      const res = await api.get(`/technology-operations/${id}/expenses/${e.id}/file?download=1`, { responseType: 'blob' });
      saveBlob(res.data, nameFrom(res.headers['content-disposition'], e.file_name || 'expense.pdf'));
    } catch (err: any) { addToast(await errorOf(err, 'Could not download the file'), 'error'); }
  };
  const withFile = (e: Expense) => !!(e.file_path || e.demo_invoice_id);
  const tickedWithFile = op.expenses.filter(e => selected.has(e.id) && withFile(e));
  const downloadTicked = async () => {
    if (!tickedWithFile.length) return;
    if (tickedWithFile.length === 1) { await downloadExpense(tickedWithFile[0]); return; }
    setDownloading(true);
    try {
      const res = await api.post(`/technology-operations/${id}/expenses/download`, { ids: tickedWithFile.map(e => e.id) }, { responseType: 'blob' });
      saveBlob(res.data, nameFrom(res.headers['content-disposition'], `${op.to_number || 'TO'} expenses.zip`));
      const missing = Number(res.headers['x-missing'] || 0);
      addToast(`${res.headers['x-files'] || tickedWithFile.length} file(s) downloaded${missing ? ` — ${missing} missing (listed in the ZIP)` : ''}`, missing ? 'info' : 'success');
    } catch (err: any) { addToast(await errorOf(err, 'Could not download the files'), 'error'); }
    finally { setDownloading(false); }
  };
  const withFileCount = op.expenses.filter(withFile).length;
  const downloadAll = async () => {
    setDownloadingAll(true);
    try {
      const res = await api.post(`/technology-operations/${id}/expenses/download`, { all: true }, { responseType: 'blob' });
      saveBlob(res.data, nameFrom(res.headers['content-disposition'], `${op.to_number || 'TO'} expenses.zip`));
      const missing = Number(res.headers['x-missing'] || 0);
      addToast(`${res.headers['x-files'] || withFileCount} file(s) downloaded, a folder per invoice${missing ? ` — ${missing} expense(s) without a file (listed in the ZIP)` : ''}`, 'success');
    } catch (err: any) { addToast(await errorOf(err, 'Could not download the files'), 'error'); }
    finally { setDownloadingAll(false); }
  };
  const exportExcel = async () => {
    setExporting(true);
    try {
      await exportExpensesExcel([op.to_number, op.title].filter(Boolean).join(' — '), `${op.to_number || 'TO'} expenses ${todayISO()}`, op.expenses);
    } catch (err: any) { addToast(err?.message || 'Could not build the Excel file', 'error'); }
    finally { setExporting(false); }
  };
  // Per invoice: its reconciliation Excel, or a ZIP with the invoice PDF + Excel + expense files by category
  const downloadInvoicePack = async (inv: TechInvoice, what: 'reco' | 'zip') => {
    const key = `${inv.kind}-${inv.id}-${what}`;
    setInvoiceBusy(key);
    try {
      const res = await api.get(`/technology-operations/${id}/invoices/${inv.kind === 'uploaded' ? 'inv' : 'doc'}/${inv.id}/${what}`, { responseType: 'blob' });
      saveBlob(res.data, nameFrom(res.headers['content-disposition'], what === 'reco' ? `Reco_${inv.invoice_number}.xlsx` : `${inv.invoice_number}.zip`));
      if (what === 'zip') {
        const missing = Number(res.headers['x-missing'] || 0);
        if (missing) addToast(`${missing} expense(s) on ${inv.invoice_number} have no file — listed in the ZIP`, 'info');
      }
    } catch (err: any) { addToast(await errorOf(err, 'Could not download'), 'error'); }
    finally { setInvoiceBusy(null); }
  };
  const allTicked = op.expenses.length > 0 && op.expenses.every(e => selected.has(e.id));
  const someTicked = !allTicked && op.expenses.some(e => selected.has(e.id));
  const totalEur = sumEur(op.expenses);
  const selectedEur = sumEur(op.expenses.filter(e => selected.has(e.id)));
  const noRate = op.expenses.filter(e => eurOfExpense(e) == null).length;
  const dash = <span className="text-gray-300">—</span>;
  // Expenses by month, oldest first; undated ones last
  const byMonth: Array<[string, Expense[]]> = (() => {
    const map = new Map<string, Expense[]>();
    const sorted = [...op.expenses].sort((a, b) => (a.expense_date ? 0 : 1) - (b.expense_date ? 0 : 1)
      || String(a.expense_date || '').localeCompare(String(b.expense_date || '')) || a.id - b.id);
    for (const e of sorted) {
      const key = e.expense_date && /^\d{4}-\d{2}/.test(e.expense_date) ? e.expense_date.slice(0, 7) : 'none';
      map.set(key, [...(map.get(key) || []), e]);
    }
    return [...map.entries()];
  })();
  const unread = op.expenses.filter(e => !e.net_amount && e.invoice_status !== 'final' && (e.file_path || e.demo_invoice_id)).length;

  const editRow = (
    <>
      <td className="px-2 py-2" />
      <td className="px-2 py-2"><input type="date" value={draft.expense_date} onChange={e => setDraft({ ...draft, expense_date: e.target.value })} className={cellInput} /></td>
      <td className="px-2 py-2"><input value={draft.supplier_name} onChange={e => setDraft({ ...draft, supplier_name: e.target.value })} placeholder="Supplier" className={cellInput} /></td>
      <td className="px-2 py-2"><input value={draft.reference} onChange={e => setDraft({ ...draft, reference: e.target.value })} placeholder="Invoice no." className={cellInput} /></td>
      <td className="px-2 py-2"><input value={draft.description} onChange={e => setDraft({ ...draft, description: e.target.value })} placeholder="What it was for" className={cellInput} /></td>
      <td className="px-2 py-2">
        <select value={draft.expense_category} className={cellInput}
          onChange={async e => {
            if (e.target.value === '__new') { const added = await newCategory(); if (added) setDraft(d => ({ ...d, expense_category: added })); return; }
            setDraft({ ...draft, expense_category: e.target.value });
          }}>
          <option value="">—</option>
          {categories.map(c => <option key={c} value={c}>{c}</option>)}
          <option value="__new">+ New category…</option>
        </select>
      </td>
      <td className="px-2 py-2"><input type="number" step="any" value={draft.net_amount} onChange={e => setDraft({ ...draft, net_amount: e.target.value })} className={`${cellInput} text-right`} /></td>
      <td className="px-2 py-2"><input type="number" step="any" value={draft.vat_amount} onChange={e => setDraft({ ...draft, vat_amount: e.target.value })} className={`${cellInput} text-right`} /></td>
      <td className="px-2 py-2"><input type="number" step="any" value={draft.total_amount} onChange={e => setDraft({ ...draft, total_amount: e.target.value })} className={`${cellInput} text-right`} /></td>
      <td className="px-2 py-2">
        <select value={draft.currency} onChange={e => setDraft({ ...draft, currency: e.target.value })} className={cellInput}>
          {[...new Set([...CURRENCIES, draft.currency])].map(c => <option key={c} value={c}>{c}</option>)}
        </select>
      </td>
      <td className="px-2 py-2" />
      <td className="px-2 py-2" />
      <td className="px-2 py-2 text-right whitespace-nowrap">
        <button onClick={saveExpense} disabled={savingExpense} className="p-1.5 rounded text-green-600 hover:bg-green-50" title="Save">
          {savingExpense ? <Loader2 size={14} className="animate-spin" /> : <Check size={14} />}
        </button>
        <button onClick={() => setEditingId(null)} disabled={savingExpense} className="p-1.5 rounded text-gray-400 hover:bg-gray-100" title="Cancel"><X size={14} /></button>
      </td>
    </>
  );

  return (
    <div className="space-y-5">
      <Link to="/technology-operations" className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
        <ArrowLeft size={16} /> Technology operations
      </Link>

      <div className="bg-white rounded-xl border border-gray-200 shadow-sm px-5 py-4 flex flex-wrap items-start justify-between gap-4">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <Cpu size={20} className="text-gray-400" />
            <h1 className="text-2xl font-bold text-gray-900">{op.to_number}</h1>
            <select value={op.status} onChange={e => setStatus(e.target.value)}
              className={`rounded-full border-0 px-2.5 py-0.5 text-xs font-medium focus:outline-none focus:ring-2 focus:ring-primary-500 ${st.cls}`}>
              {TO_STATUSES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
            </select>
          </div>
          {op.title && <p className="text-gray-700">{op.title}</p>}
          <p className="text-sm text-gray-500">
            {op.customer_id ? <Link to={`/customers/${op.customer_id}`} className="text-primary-600 hover:underline">{op.customer_name}</Link> : 'No customer'}
            {op.to_date && <> · {formatDate(op.to_date)}</>}
          </p>
          {op.notes && <p className="text-sm text-gray-500 whitespace-pre-wrap">{op.notes}</p>}
        </div>
        <div className="flex items-center gap-2">
          <div className="text-right mr-3">
            <p className="text-xs text-gray-500">Expenses</p>
            <p className="font-semibold text-gray-900">€{money(totalEur)}</p>
          </div>
          <div className="text-right mr-3">
            <p className="text-xs text-gray-500">Invoiced</p>
            <p className="font-semibold text-gray-900">€{money(op.invoiced_eur)}</p>
          </div>
          <Button variant="secondary" size="sm" onClick={() => setShowEdit(true)}><Pencil size={14} /> Edit</Button>
          <Button variant="secondary" size="sm" onClick={() => setConfirmDelete(true)}><Trash2 size={14} /> Delete</Button>
        </div>
      </div>

      {/* Expenses */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="px-5 py-3.5 border-b border-gray-100 flex flex-wrap items-center gap-2">
          <Receipt size={16} className="text-gray-400" />
          <h2 className="font-semibold text-gray-800 text-sm flex-1">Expenses ({op.expenses.length})</h2>
          {unread > 0 && (
            <Button variant="secondary" size="sm" onClick={rereadUnread} disabled={rereadingAll}
              title="Read every expense without an amount again with the AI">
              {rereadingAll ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />} Re-read {unread} without amount
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={exportExcel} disabled={!op.expenses.length || exporting}
            title="Every expense in Excel, grouped by the invoice it is on (EUR and original amounts, date, category)">
            {exporting ? <Loader2 size={14} className="animate-spin" /> : <FileSpreadsheet size={14} />} Export Excel
          </Button>
          <Button variant="secondary" size="sm" onClick={downloadAll} disabled={!withFileCount || downloadingAll}
            title="Every expense file in one ZIP, a folder per invoice">
            {downloadingAll ? <Loader2 size={14} className="animate-spin" /> : <FolderDown size={14} />} Download all files{withFileCount ? ` (${withFileCount})` : ''}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => startEdit(null)} disabled={editingId !== null}><Plus size={14} /> Add manually</Button>
          <Button variant="secondary" size="sm" onClick={() => fileInput.current?.click()} disabled={uploading > 0}>
            {uploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />} Upload
          </Button>
          <input ref={fileInput} type="file" multiple accept=".pdf,.jpg,.jpeg,.png,.webp" className="hidden"
            onChange={e => e.target.files && uploadFiles(e.target.files)} />
        </div>

        <div
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={() => setDragOver(false)}
          onDrop={e => { e.preventDefault(); setDragOver(false); if (e.dataTransfer.files?.length) uploadFiles(e.dataTransfer.files); }}
          className={`mx-5 mt-4 rounded-lg border-2 border-dashed px-4 py-4 text-center text-sm transition-colors ${
            dragOver ? 'border-primary-400 bg-primary-50 text-primary-700' : 'border-gray-200 text-gray-400'
          }`}
        >
          {uploading
            ? <span className="inline-flex items-center gap-2 text-gray-600"><Loader2 size={14} className="animate-spin" /> Reading {uploading} file{uploading === 1 ? '' : 's'}…</span>
            : <>Drop supplier invoices / receipts here (PDF or images, several at once) — supplier, date, number and amounts are read automatically. Invoices uploaded in Supplier Invoices → Project Expenses under this project appear here by themselves (editing one here changes it there too).</>}
        </div>

        <div className="overflow-x-auto p-5 pt-3">
          {op.expenses.length === 0 && editingId !== 'new' ? (
            <p className="py-8 text-center text-sm text-gray-400">No expenses yet.</p>
          ) : (
            <table className="w-full text-xs">
              <thead>
                <tr className="border-b border-gray-200 text-left font-semibold uppercase tracking-wide text-gray-500">
                  <th className="px-2 py-2 w-8">
                    <input type="checkbox" checked={allTicked} disabled={!op.expenses.length}
                      ref={el => { if (el) el.indeterminate = someTicked; }}
                      onChange={() => setSelected(allTicked || someTicked ? new Set() : new Set(op.expenses.map(x => x.id)))}
                      className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                      title={allTicked || someTicked ? 'Untick all' : 'Tick all expenses'} />
                  </th>
                  <th className="px-2 py-2">Date</th>
                  <th className="px-2 py-2">Supplier</th>
                  <th className="px-2 py-2">Reference</th>
                  <th className="px-2 py-2">Description</th>
                  <th className="px-2 py-2">Category</th>
                  <th className="px-2 py-2 text-right">Net</th>
                  <th className="px-2 py-2 text-right">VAT</th>
                  <th className="px-2 py-2 text-right">Total</th>
                  <th className="px-2 py-2">Cur.</th>
                  <th className="px-2 py-2 text-right">EUR (net)</th>
                  <th className="px-2 py-2">Invoice</th>
                  <th className="px-2 py-2" />
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {byMonth.flatMap(([month, list]) => [
                  <tr key={`m-${month}`} className="bg-gray-50">
                    <td colSpan={10} className="px-2 py-1.5 text-[11px] font-semibold uppercase tracking-wide text-gray-500">
                      {monthLabel(month)} <span className="font-normal normal-case text-gray-400">· {list.length} expense{list.length === 1 ? '' : 's'}</span>
                    </td>
                    <td className="px-2 py-1.5 text-right text-[11px] font-semibold text-gray-600 whitespace-nowrap">€{money(sumEur(list))}{list.some(x => eurOfExpense(x) == null) && <span className="text-amber-600" title="Some expenses have no exchange rate yet — not counted"> *</span>}</td>
                    <td colSpan={2} />
                  </tr>,
                  ...list.map(e => (
                  <tr key={e.id} className={editingId === e.id ? 'bg-primary-50/40' : 'hover:bg-gray-50'}>
                    {editingId === e.id ? editRow : (
                      <>
                        <td className="px-2 py-2">
                          <input type="checkbox" checked={selected.has(e.id)} disabled={!selectable(e)}
                            onChange={ev => setSelected(prev => { const next = new Set(prev); if (ev.target.checked) next.add(e.id); else next.delete(e.id); return next; })}
                            className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-40" />
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap text-gray-700">{formatDate(e.expense_date) || dash}</td>
                        <td className="px-2 py-2 text-gray-900">
                          {e.supplier_name || dash}
                          {e.demo_invoice_id && (
                            <Link to="/supplier-invoices?tab=project" className="ml-1 rounded-full bg-violet-50 px-1.5 py-0.5 text-[10px] font-medium text-violet-700 hover:underline"
                              title="From Supplier Invoices → Project Expenses — an edit or delete here changes it there too">Project expense</Link>
                          )}
                          {e.read_warning && (
                            <span className="ml-1 inline-flex items-center gap-0.5 text-red-600" title={e.read_warning}>
                              <AlertTriangle size={12} /> check
                            </span>
                          )}
                        </td>
                        <td className="px-2 py-2 text-gray-700">{e.reference || dash}</td>
                        <td className="px-2 py-2 text-gray-700 max-w-[14rem] truncate" title={e.description || ''}>{e.description || dash}</td>
                        <td className="px-2 py-2">
                          <select value={e.expense_category || ''} onChange={ev => setCategory(e, ev.target.value)}
                            className={`rounded border px-1 py-0.5 text-[11px] focus:outline-none focus:ring-1 focus:ring-primary-500 ${e.expense_category ? 'border-gray-200 text-gray-700' : 'border-amber-200 bg-amber-50 text-amber-700'}`}
                            title="Expense category">
                            <option value="">— choose —</option>
                            {[...new Set([...categories, ...(e.expense_category ? [e.expense_category] : [])])].map(c => <option key={c} value={c}>{c}</option>)}
                            <option value="__new">+ New category…</option>
                          </select>
                        </td>
                        <td className="px-2 py-2 text-right text-gray-900 whitespace-nowrap">{money(e.net_amount)}</td>
                        <td className="px-2 py-2 text-right text-gray-600 whitespace-nowrap">{e.vat_amount != null ? money(e.vat_amount) : dash}</td>
                        <td className="px-2 py-2 text-right text-gray-600 whitespace-nowrap">{e.total_amount != null ? money(e.total_amount) : dash}</td>
                        <td className="px-2 py-2 text-gray-600">{e.currency}</td>
                        <td className="px-2 py-2 text-right text-gray-900 whitespace-nowrap">
                          {e.eur_amount != null ? money(e.eur_amount) : <span className="text-amber-600" title="No exchange rate">?</span>}
                        </td>
                        <td className="px-2 py-2 whitespace-nowrap">
                          <select value={valueOf(e)} onChange={ev => associate([e.id], ev.target.value)}
                            title="Which invoice this expense is billed on"
                            className={`rounded-full border-0 px-2 py-0.5 text-[11px] font-medium focus:outline-none focus:ring-1 focus:ring-primary-500 ${
                              e.invoice_document_id ? (e.invoice_status === 'final' ? 'bg-green-50 text-green-700' : 'bg-amber-50 text-amber-700')
                                : e.billed_invoice_id ? 'bg-sky-50 text-sky-700' : 'bg-transparent text-gray-400'
                            }`}>
                            <option value="none">Not invoiced</option>
                            {invoiceOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                          </select>
                          {e.invoice_document_id && (
                            <Link to={`/invoices/documents/${e.invoice_document_id}`} className="ml-1 text-gray-400 hover:text-primary-600" title={`Open ${e.invoice_number}`}>↗</Link>
                          )}
                        </td>
                        <td className="px-2 py-2 text-right whitespace-nowrap">
                          {(e.file_path || e.demo_invoice_id) && (
                            <button onClick={() => preview.open({ fileName: e.file_name || 'expense', filePath: e.file_path || '', subfolder: 'technology-expenses', url: `/technology-operations/${id}/expenses/${e.id}/file` })}
                              className="p-1.5 rounded text-gray-400 hover:text-primary-600" title="View file"><Eye size={14} /></button>
                          )}
                          {withFile(e) && (
                            <button onClick={() => downloadExpense(e)}
                              className="p-1.5 rounded text-gray-400 hover:text-primary-600" title="Download file"><Download size={14} /></button>
                          )}
                          {(e.file_path || e.demo_invoice_id) && e.invoice_status !== 'final' && (!e.net_amount || e.read_warning) && (
                            <button onClick={() => reread(e)} disabled={rereading.has(e.id)} className="p-1.5 rounded text-amber-500 hover:text-primary-600 disabled:opacity-40"
                              title="Read the file again with the AI">
                              {rereading.has(e.id) ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
                            </button>
                          )}
                          <button onClick={() => startEdit(e)} disabled={editingId !== null || e.invoice_status === 'final'}
                            className="p-1.5 rounded text-gray-400 hover:text-primary-600 disabled:opacity-40"
                            title={e.invoice_status === 'final' ? `On invoice ${e.invoice_number}` : e.demo_invoice_id ? 'Edit (also changes the supplier invoice)' : 'Edit'}><Pencil size={14} /></button>
                          <button onClick={() => setDeleteExpense(e)} disabled={e.invoice_status === 'final'}
                            className="p-1.5 rounded text-gray-400 hover:text-red-600 disabled:opacity-40"
                            title={e.invoice_status === 'final' ? `On invoice ${e.invoice_number}` : 'Delete'}><Trash2 size={14} /></button>
                        </td>
                      </>
                    )}
                  </tr>
                  )),
                ])}
                {editingId === 'new' && <tr className="bg-primary-50/40">{editRow}</tr>}
              </tbody>
              {op.expenses.length > 0 && (
                <tfoot>
                  <tr className="border-t border-gray-200 font-semibold text-gray-900">
                    <td colSpan={10} className="px-2 py-2 text-right">
                      {noRate > 0 && <span className="mr-3 text-xs font-normal text-amber-600">{noRate} without an exchange rate yet — not counted</span>}
                      Total (EUR)
                    </td>
                    <td className="px-2 py-2 text-right whitespace-nowrap">€{money(totalEur)}</td>
                    <td colSpan={2} />
                  </tr>
                </tfoot>
              )}
            </table>
          )}
        </div>

        <div className="px-5 py-3.5 border-t border-gray-100 bg-gray-50 flex flex-wrap items-center justify-between gap-3">
          <p className="text-sm text-gray-600">
            {selected.size
              ? <><strong>{selected.size}</strong> expense{selected.size === 1 ? '' : 's'} ticked · €{money(selectedEur)} at cost</>
              : uninvoiced.length ? 'Tick the expenses to invoice.' : 'Every expense is invoiced.'}
          </p>
          <Button variant="secondary" size="sm" disabled={!tickedWithFile.length || downloading} onClick={downloadTicked}
            title={tickedWithFile.length > 1 ? 'Download the ticked expenses\' files in one ZIP' : 'Download the ticked expense\'s file'}>
            {downloading ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
            Download files{tickedWithFile.length ? ` (${tickedWithFile.length})` : ''}
          </Button>
          {op.invoices.length > 0 && (
            <div className="flex items-center gap-2">
              <label className="text-xs text-gray-500">Put ticked on</label>
              <select value={assocTarget} onChange={e => setAssocTarget(e.target.value)}
                className="rounded-lg border border-gray-300 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-primary-500">
                <option value="">Choose invoice…</option>
                {invoiceOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
                <option value="none">Not invoiced</option>
              </select>
              <Button variant="secondary" size="sm" disabled={!selected.size || !assocTarget}
                onClick={() => associate([...selected], assocTarget)}>Associate</Button>
            </div>
          )}
          <div className="flex items-center gap-2">
            <label className="text-xs text-gray-500">Invoice lines</label>
            <select value={groupBy} onChange={e => setGroupBy(e.target.value as 'category' | 'expense')}
              className="rounded-lg border border-gray-300 px-2 py-1 text-xs focus:outline-none focus:ring-1 focus:ring-primary-500">
              <option value="category">One per category (total)</option>
              <option value="expense">One per expense</option>
            </select>
            <Button size="sm" onClick={generateInvoice} disabled={!selected.size}>
              <FileText size={14} /> Generate invoice
            </Button>
          </div>
        </div>
      </div>

      {/* Net EUR per category and month — the figures for the invoice */}
      {op.expenses.length > 0 && (
        <ExpenseCategoryMonthTable expenses={op.expenses} categories={categories} selected={selected}
          onToggle={(ids, on) => setSelected(prev => {
            const next = new Set(prev);
            for (const i of ids) { if (on) next.add(i); else next.delete(i); }
            return next;
          })} />
      )}

      {/* Invoices */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="px-5 py-3.5 border-b border-gray-100 flex items-center gap-2">
          <FileText size={16} className="text-gray-400" />
          <h2 className="font-semibold text-gray-800 text-sm flex-1">Invoices ({op.invoices.length})</h2>
          <Button variant="secondary" size="sm" onClick={() => { setLinkOpen(true); setLinkSearch(''); setLinkRows(null); loadLinkCandidates(''); }}
            title="An invoice issued elsewhere (uploaded in Customer Invoices) becomes one of this operation's invoices">
            <Plus size={14} /> Link existing invoice
          </Button>
        </div>
        {op.invoices.length === 0 ? (
          <p className="py-8 text-center text-sm text-gray-400">No invoices yet — tick expenses above and Generate invoice.</p>
        ) : (
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b border-gray-200 bg-gray-50 text-left text-xs font-semibold uppercase tracking-wide text-gray-500">
                <th className="px-4 py-2.5">Invoice #</th>
                <th className="px-4 py-2.5">Date</th>
                <th className="px-4 py-2.5 text-right">Amount</th>
                <th className="px-4 py-2.5">Status</th>
                <th className="px-4 py-2.5" />
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {op.invoices.map(inv => (
                <tr key={`${inv.kind}-${inv.id}`} className="hover:bg-gray-50">
                  <td className="px-4 py-2.5 font-medium">
                    <Link to={inv.kind === 'uploaded' ? `/invoices/${inv.id}` : `/invoices/documents/${inv.id}`} className="text-primary-600 hover:underline">{inv.invoice_number}</Link>
                    <span className="ml-2 text-xs font-normal text-gray-400">
                      {op.expenses.filter(e => inv.kind === 'uploaded' ? e.billed_invoice_id === inv.id : e.invoice_document_id === inv.id).length} expense(s)
                    </span>
                  </td>
                  <td className="px-4 py-2.5 text-gray-600">{formatDate(inv.doc_date) || dash}</td>
                  <td className="px-4 py-2.5 text-right text-gray-900 whitespace-nowrap">{money(inv.total)} {inv.currency}</td>
                  <td className="px-4 py-2.5">
                    {inv.status === 'draft' ? (
                      <span className="rounded-full bg-amber-50 px-2 py-0.5 text-xs font-medium text-amber-700">Draft</span>
                    ) : (
                      <span className="inline-flex items-center gap-1.5">
                        {inv.kind === 'uploaded'
                          ? <span className="rounded-full bg-sky-50 px-2 py-0.5 text-xs font-medium text-sky-700">Uploaded</span>
                          : <span className="rounded-full bg-green-50 px-2 py-0.5 text-xs font-medium text-green-700">Generated</span>}
                        {inv.recorded_id && (
                          <Link to={`/invoices/${inv.recorded_id}`}
                            className={`rounded-full px-2 py-0.5 text-xs font-medium hover:underline ${
                              inv.recorded_status === 'paid' ? 'bg-emerald-50 text-emerald-700' : 'bg-gray-100 text-gray-600'
                            }`}>
                            {inv.recorded_status === 'paid' ? 'Paid' : inv.recorded_status === 'overdue' ? 'Overdue' : 'Unpaid'}
                          </Link>
                        )}
                        {!!inv.has_draft && <span className="text-xs text-amber-600">edits pending</span>}
                      </span>
                    )}
                  </td>
                  <td className="px-4 py-2.5 text-right whitespace-nowrap">
                    <button onClick={() => downloadInvoicePack(inv, 'reco')} disabled={invoiceBusy !== null}
                      className="p-1.5 rounded text-gray-400 hover:text-emerald-600 disabled:opacity-40" title="Reconciliation Excel of this invoice's expenses">
                      {invoiceBusy === `${inv.kind}-${inv.id}-reco` ? <Loader2 size={14} className="animate-spin" /> : <FileSpreadsheet size={14} />}
                    </button>
                    <button onClick={() => downloadInvoicePack(inv, 'zip')} disabled={invoiceBusy !== null}
                      className="p-1.5 rounded text-gray-400 hover:text-primary-600 disabled:opacity-40" title="ZIP: the invoice, its reconciliation Excel and the expense files in a folder per category">
                      {invoiceBusy === `${inv.kind}-${inv.id}-zip` ? <Loader2 size={14} className="animate-spin" /> : <FolderDown size={14} />}
                    </button>
                    {inv.kind === 'uploaded' ? (<>
                      {inv.file_path && (
                        <button onClick={() => preview.open({ fileName: inv.file_name || `${inv.invoice_number}.pdf`, filePath: inv.file_path!, subfolder: 'invoices' })}
                          className="p-1.5 rounded text-gray-400 hover:text-primary-600" title="View the invoice"><Eye size={14} /></button>
                      )}
                      <button onClick={() => unlinkInvoice(inv)} className="p-1.5 rounded text-gray-400 hover:text-red-600" title="Take it off this operation (the invoice is kept)"><X size={14} /></button>
                    </>) : (<>
                    <button onClick={() => openPdf(inv)} className="p-1.5 rounded text-gray-400 hover:text-primary-600"
                      title={inv.status === 'draft' ? 'View the draft PDF (watermarked DRAFT)' : 'View PDF'}><Eye size={14} /></button>
                    <Link to={`/invoices/documents/${inv.id}`} className="inline-block p-1.5 rounded text-gray-400 hover:text-primary-600" title="Edit"><Pencil size={14} /></Link>
                    {inv.status === 'draft' && (
                      <button onClick={() => setDeleteInvoice(inv)} className="p-1.5 rounded text-gray-400 hover:text-red-600" title="Delete draft"><Trash2 size={14} /></button>
                    )}
                    </>)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <TechnologyOperationFormModal
        open={showEdit}
        editing={op}
        onClose={() => setShowEdit(false)}
        onSaved={() => { setShowEdit(false); load(true); }}
      />

      <ConfirmDialog
        open={confirmDelete}
        onClose={() => setConfirmDelete(false)}
        onConfirm={handleDelete}
        title="Delete technology operation"
        message={`Delete ${op.to_number} with its expenses and invoices? The files go to the Archive.`}
        confirmLabel="Delete"
      />
      <ConfirmDialog
        open={deleteExpense !== null}
        onClose={() => setDeleteExpense(null)}
        onConfirm={() => deleteExpense && removeExpense(deleteExpense)}
        title="Delete expense"
        message={`Delete ${deleteExpense?.supplier_name || 'this expense'}${deleteExpense?.reference ? ` ${deleteExpense.reference}` : ''}?${deleteExpense?.demo_invoice_id ? ' It is also deleted from Supplier Invoices → Project Expenses.' : ''}${deleteExpense?.file_path ? ' The file goes to the Archive.' : ''}`}
        confirmLabel="Delete"
      />
      <ConfirmDialog
        open={deleteInvoice !== null}
        onClose={() => setDeleteInvoice(null)}
        onConfirm={() => deleteInvoice && removeInvoice(deleteInvoice)}
        title="Delete draft invoice"
        message={`Delete draft ${deleteInvoice?.invoice_number ?? ''}? Its expenses can be invoiced again.`}
        confirmLabel="Delete"
      />

      {linkOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={() => setLinkOpen(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-2xl flex flex-col max-h-[85vh]" onClick={e => e.stopPropagation()}>
            <div className="px-5 py-4 border-b border-gray-100 flex items-start justify-between gap-3">
              <div>
                <h3 className="font-semibold text-gray-900">Link an existing invoice to {op.to_number}</h3>
                <p className="text-xs text-gray-500 mt-1">Customer invoices issued elsewhere (uploaded in Customer Invoices). Once linked, put expenses on it from the Invoice column or "Put ticked on".</p>
              </div>
              <button onClick={() => setLinkOpen(false)} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500"><X size={18} /></button>
            </div>
            <div className="px-5 py-3 border-b border-gray-100">
              <input value={linkSearch} placeholder="Search invoice number, customer…" autoFocus
                onChange={e => { setLinkSearch(e.target.value); loadLinkCandidates(e.target.value); }}
                className="w-full rounded-lg border border-gray-300 px-3 py-1.5 text-sm" />
            </div>
            <div className="flex-1 overflow-y-auto divide-y divide-gray-100">
              {linkRows === null ? (
                <div className="py-10 flex justify-center"><Loader2 size={18} className="animate-spin text-gray-400" /></div>
              ) : linkRows.length === 0 ? (
                <p className="py-10 text-center text-sm text-gray-400">No customer invoice to link.</p>
              ) : linkRows.map(r => (
                <button key={r.id} onClick={() => linkInvoice(r.id)} className="w-full text-left px-5 py-3 hover:bg-primary-50 flex items-center gap-3">
                  <FileText size={16} className="text-gray-400" />
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="font-medium text-gray-900">{r.invoice_number}</span>
                      {r.same_customer && <span className="rounded-full bg-green-100 px-2 py-0.5 text-[11px] font-medium text-green-700">Same customer</span>}
                      {r.operation_number && <span className="text-[11px] text-gray-400">on {r.operation_number}</span>}
                    </div>
                    <p className="text-xs text-gray-500 truncate">{[r.customer_name, formatDate(r.invoice_date), r.file_name].filter(Boolean).join(' · ')}</p>
                  </div>
                  <span className="text-sm font-semibold text-gray-800 whitespace-nowrap">{money(r.amount)} {r.currency}</span>
                </button>
              ))}
            </div>
          </div>
        </div>
      )}

      {pdf && (
        <FilePreviewModal fileName={pdf.name} url={pdf.url} loading={!pdf.url} onClose={closePdf} onDownload={downloadPdf} />
      )}
      {preview.modal}
    </div>
  );
}
