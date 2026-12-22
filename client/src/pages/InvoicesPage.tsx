import { useState, useEffect, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import api from '../lib/api';
import OutstandingBadge, { SettleButton } from '../components/OutstandingBadge';
import InvoiceAmountCheck from '../components/InvoiceAmountCheck';
import { ScanSearch } from 'lucide-react';
import { useToast } from '../contexts/ToastContext';
import FilePreviewModal from '../components/ui/FilePreviewModal';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import SearchBar from '../components/ui/SearchBar';
import Pagination from '../components/ui/Pagination';
import ConfirmDialog from '../components/ui/ConfirmDialog';
import EmptyState from '../components/ui/EmptyState';
import { Plus, FileText, Eye, Trash2, FileDown, ChevronUp, ChevronDown, FileSpreadsheet, Landmark, Download, X, Loader2, Filter, CalendarDays, BarChart3 } from 'lucide-react';
import { formatDate, todayISO } from '../lib/dates';
import { downloadExcel } from '../lib/exportExcel';
import { invoiceExportDetails, invoiceDetailCells, INVOICE_DETAIL_HEADERS, fmtDate } from '../lib/invoiceExport';
import InvoiceRegister from '../components/InvoiceRegister';

const statusBadgeClasses: Record<string, string> = {
  draft:           'bg-gray-100 text-gray-700 border-gray-200',
  sent:            'bg-blue-100 text-blue-700 border-blue-200',
  paid:            'bg-green-100 text-green-700 border-green-200',
  paid_with_other: 'bg-purple-100 text-purple-700 border-purple-200',
  overdue:         'bg-red-100 text-red-700 border-red-200',
  cancelled:       'bg-gray-100 text-gray-500 border-gray-200',
};

const statusOptions = [
  { value: 'draft', label: 'Draft' },
  { value: 'sent', label: 'Sent' },
  { value: 'paid', label: 'Paid' },
  { value: 'paid_with_other', label: 'Paid with Other Invoice' },
  { value: 'overdue', label: 'Overdue' },
  { value: 'cancelled', label: 'Cancelled' },
];

const currentYear = new Date().getFullYear();
const yearOptions = Array.from({ length: currentYear - 2019 }, (_, i) => currentYear - i);
const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];

const STORAGE_KEY = 'invoices-filters';

function loadFilters(): Record<string, any> {
  try { return JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '{}'); } catch { return {}; }
}
function saveFilters(f: Record<string, any>) { sessionStorage.setItem(STORAGE_KEY, JSON.stringify(f)); }

function MultiSelect({ options, selected, onChange, placeholder }: {
  options: { value: string; label: string }[];
  selected: string[];
  onChange: (v: string[]) => void;
  placeholder: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const handler = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, []);

  const toggle = (val: string) => {
    onChange(selected.includes(val) ? selected.filter(v => v !== val) : [...selected, val]);
  };

  const label = selected.length === 0 ? placeholder
    : selected.length <= 2 ? selected.map(v => options.find(o => o.value === v)?.label || v).join(', ')
    : `${selected.length} selected`;

  return (
    <div ref={ref} className="relative">
      <button
        onClick={() => setOpen(!open)}
        className={`rounded-lg border px-3 py-2 text-sm text-left min-w-[140px] flex items-center justify-between gap-2 ${
          selected.length > 0 ? 'border-primary-400 bg-primary-50 text-primary-700' : 'border-gray-300 text-gray-600'
        }`}
      >
        <span className="truncate">{label}</span>
        <ChevronDown size={14} className={`transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && (
        <div className="absolute z-50 mt-1 bg-white border border-gray-200 rounded-lg shadow-lg py-1 min-w-[180px] max-h-60 overflow-auto">
          {options.map(o => (
            <label key={o.value} className="flex items-center gap-2 px-3 py-1.5 hover:bg-gray-50 cursor-pointer text-sm">
              <input type="checkbox" checked={selected.includes(o.value)} onChange={() => toggle(o.value)} className="rounded border-gray-300 text-primary-600 focus:ring-primary-500" />
              {o.label}
            </label>
          ))}
        </div>
      )}
    </div>
  );
}

export default function InvoicesPage() {
  const { addToast } = useToast();
  const navigate = useNavigate();
  const saved = loadFilters();
  // Sub-tab: the working list, or the register in invoice-number order
  const [view, setView] = useState<'invoices' | 'list'>(() => {
    try { return localStorage.getItem('invoicesView') === 'list' ? 'list' : 'invoices'; } catch { return 'invoices'; }
  });
  const switchView = (v: 'invoices' | 'list') => {
    setView(v);
    try { localStorage.setItem('invoicesView', v); } catch { /* private mode */ }
  };
  const [invoices, setInvoices] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [listTotals, setListTotals] = useState<any>(null);
  const [search, setSearch] = useState(saved.search || '');
  const [statusFilter, setStatusFilter] = useState<string[]>(saved.statusFilter || []);
  const [yearFilter,  setYearFilter]  = useState(saved.yearFilter || '');
  const [monthFilter, setMonthFilter] = useState<string[]>(saved.monthFilter || []);
  const [wireFilter,  setWireFilter]  = useState(saved.wireFilter || '');
  const [customerFilter, setCustomerFilter] = useState(saved.customerFilter || '');
  const [dateFrom,    setDateFrom]    = useState(saved.dateFrom || '');
  const [dateTo,      setDateTo]      = useState(saved.dateTo || '');
  const [wireDateFrom, setWireDateFrom] = useState(saved.wireDateFrom || '');
  const [wireDateTo,   setWireDateTo]   = useState(saved.wireDateTo || '');
  const [sortBy, setSortBy] = useState('date');
  const [sortDir, setSortDir] = useState<'asc' | 'desc'>('desc');
  const [loading, setLoading] = useState(true);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [monthlySummary, setMonthlySummary] = useState<{ invoicesByMonth: { month: string; total_eur: number; count: number }[]; wiresByMonth: { month: string; total_eur: number; count: number }[] } | null>(null);
  const [showSummary, setShowSummary] = useState(true);
  const [selected, setSelected] = useState<Set<number>>(new Set());
  const [downloading, setDownloading] = useState(false);

  const toggleSelect = (id: number) => {
    setSelected(prev => {
      const next = new Set(prev);
      next.has(id) ? next.delete(id) : next.add(id);
      return next;
    });
  };

  const invoicesWithFile = invoices.filter(inv => inv.file_path);
  const allSelected = invoicesWithFile.length > 0 && invoicesWithFile.every(inv => selected.has(inv.id));

  const toggleSelectAll = () => {
    setSelected(prev => {
      if (allSelected) {
        const next = new Set(prev);
        invoicesWithFile.forEach(inv => next.delete(inv.id));
        return next;
      }
      return new Set([...prev, ...invoicesWithFile.map(inv => inv.id)]);
    });
  };

  const downloadSelected = async () => {
    if (selected.size === 0) return;
    setDownloading(true);
    try {
      const res = await api.get('/invoices/bulk-download', { params: { ids: [...selected].join(',') }, responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = `invoices-${todayISO()}.zip`;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
      setSelected(new Set());
    } catch (err: any) {
      let msg = 'Failed to download selected invoices';
      try { msg = JSON.parse(await err.response.data.text()).error || msg; } catch {}
      addToast(msg, 'error');
    } finally {
      setDownloading(false);
    }
  };

  const downloadFile = async (apiPath: string, filename: string) => {
    try {
      const res = await api.get(apiPath, { responseType: 'blob' });
      const url = URL.createObjectURL(res.data);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      addToast('Failed to download file', 'error');
    }
  };

  useEffect(() => {
    api.get('/invoices/monthly-summary').then(res => setMonthlySummary(res.data)).catch(() => {});
  }, []);

  // Persist filters to sessionStorage
  useEffect(() => {
    saveFilters({ search, statusFilter, yearFilter, monthFilter, wireFilter, customerFilter, dateFrom, dateTo, wireDateFrom, wireDateTo });
  }, [search, statusFilter, yearFilter, monthFilter, wireFilter, customerFilter, dateFrom, dateTo, wireDateFrom, wireDateTo]);

  // Preview modal
  const [previewItem, setPreviewItem] = useState<{ fileName: string; filePath: string; subfolder: string } | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [loadingWirePreview, setLoadingWirePreview] = useState<Set<number>>(new Set());

  async function openPreview(fileName: string, filePath: string, subfolder: string) {
    setPreviewItem({ fileName, filePath, subfolder });
    setPreviewUrl(null);
    setPreviewLoading(true);
    try {
      const resp = await api.get(`/files/${subfolder}/${filePath}`, { responseType: 'blob' });
      const blob = new Blob([resp.data], { type: String(resp.headers['content-type'] || 'application/octet-stream') });
      setPreviewUrl(URL.createObjectURL(blob));
    } catch {
      addToast('Failed to load preview', 'error');
      setPreviewItem(null);
    } finally {
      setPreviewLoading(false);
    }
  }

  function closePreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
    setPreviewItem(null);
    setPreviewUrl(null);
  }

  async function previewWire(invId: number) {
    if (loadingWirePreview.has(invId)) return;
    setLoadingWirePreview(prev => new Set(prev).add(invId));
    try {
      const { data } = await api.get(`/invoices/${invId}/wire-transfers`);
      const wt = data.find((w: any) => w.file_path);
      if (wt) {
        openPreview(wt.file_name || wt.file_path, wt.file_path, 'wire-transfers');
      } else {
        navigate(`/invoices/${invId}`);
      }
    } catch {
      addToast('Failed to load wire transfer', 'error');
    } finally {
      setLoadingWirePreview(prev => { const s = new Set(prev); s.delete(invId); return s; });
    }
  }

  const handleSort = (field: string) => {
    if (sortBy === field) {
      setSortDir(d => d === 'asc' ? 'desc' : 'asc');
    } else {
      setSortBy(field);
      setSortDir('desc');
    }
    setPage(1);
  };

  const SortIcon = ({ field }: { field: string }) => {
    if (sortBy !== field) return <ChevronDown size={12} className="opacity-30" />;
    return sortDir === 'asc' ? <ChevronUp size={12} className="text-primary-600" /> : <ChevronDown size={12} className="text-primary-600" />;
  };

  const [amountCheckOpen, setAmountCheckOpen] = useState(false);
  const fetchInvoices = () => {
    setLoading(true);
    api.get('/invoices', {
      params: {
        page,
        limit: 20,
        search,
        status: statusFilter.length ? statusFilter.join(',') : undefined,
        type: 'customer',
        year:  yearFilter  || undefined,
        month: monthFilter.length ? monthFilter.join(',') : undefined,
        wire:  wireFilter  || undefined,
        customer: customerFilter || undefined,
        date_from: dateFrom || undefined,
        date_to:   dateTo   || undefined,
        wire_date_from: wireDateFrom || undefined,
        wire_date_to:   wireDateTo   || undefined,
        sort_by: sortBy,
        sort_dir: sortDir,
      },
    })
      .then(res => {
        setInvoices(res.data.data);
        setTotal(res.data.total);
        setTotalPages(res.data.totalPages);
        setListTotals(res.data.totals || null);
      })
      .catch((err) => console.error('[Invoices] load failed:', err))
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchInvoices(); }, [page, search, statusFilter, yearFilter, monthFilter, wireFilter, customerFilter, dateFrom, dateTo, wireDateFrom, wireDateTo, sortBy, sortDir]);

  const handleDelete = async () => {
    if (!deleteId) return;
    try {
      await api.delete(`/invoices/${deleteId}`);
      addToast('Invoice deleted', 'success');
      fetchInvoices();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete invoice', 'error');
    }
    setDeleteId(null);
  };

  const handleStatusChange = async (invoiceId: number, newStatus: string) => {
    try {
      await api.patch(`/invoices/${invoiceId}/status`, { status: newStatus });
      setInvoices(prev => prev.map(inv => inv.id === invoiceId ? { ...inv, status: newStatus } : inv));
      addToast('Status updated', 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to update status', 'error');
    }
  };

  const formatDateOrDash = (dateStr: string) => formatDate(dateStr) || '-';

  const handleExport = async () => {
    const res = await api.get('/invoices', { params: { page: 1, limit: 9999, search, status: statusFilter.length ? statusFilter.join(',') : undefined, type: 'customer', year: yearFilter || undefined, month: monthFilter.length ? monthFilter.join(',') : undefined, wire: wireFilter || undefined, customer: customerFilter || undefined, date_from: dateFrom || undefined, date_to: dateTo || undefined } });
    const list = res.data.data as any[];
    const details = await invoiceExportDetails(list.map(inv => inv.id));
    const rows = list.map((inv: any) => {
      const d = details[inv.id];
      return [
        inv.invoice_number,
        inv.order_number || '',
        d?.po_number || inv.po_number || '',
        d?.our_ref || inv.our_ref || '',
        inv.customer_name || inv.supplier_name || '',
        ...invoiceDetailCells(inv, d),
        inv.status,
        fmtDate(inv.invoice_date),
        fmtDate(inv.due_date),
        fmtDate(inv.payment_date),
      ];
    });
    await downloadExcel('invoices', ['Invoice #', 'Order #', 'Customer PO #', 'Operation #', 'Customer', ...INVOICE_DETAIL_HEADERS,
      'Status', 'Invoice Date', 'Due Date', 'Payment Date'], rows);
  };

  const formatAmount = (amount: number, currency?: string) => {
    if (amount == null) return '-';
    const symbol = currency === 'EUR' ? '\u20AC' : currency === 'GBP' ? '\u00A3' : '$';
    return `${symbol}${amount.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-gray-900">Customer Invoices</h1>
        <div className="flex gap-2">
          {selected.size > 0 && (
            <Button variant="secondary" onClick={downloadSelected} disabled={downloading}>
              <Download size={16} /> Download Selected ({selected.size})
            </Button>
          )}
          <Button variant="secondary" onClick={() => setAmountCheckOpen(true)} title="Read the uploaded invoices again and list the ones recorded at a different amount">
            <ScanSearch size={16} /> Check amounts
          </Button>
          <Button variant="secondary" onClick={handleExport}><FileSpreadsheet size={16} /> Export Excel</Button>
          <Link to="/invoices/generate">
            <Button variant="secondary"><FileDown size={16} /> Generate PDF</Button>
          </Link>
          <Link to="/invoices/new">
            <Button><Plus size={16} /> New Invoice</Button>
          </Link>
        </div>
      </div>

      <div className="flex gap-1 border-b border-gray-200">
        {([['invoices', 'Invoices'], ['list', 'Invoices list']] as const).map(([key, label]) => (
          <button key={key} onClick={() => switchView(key)}
            className={`px-4 py-2 text-sm font-medium border-b-2 -mb-px transition-colors ${
              view === key ? 'border-primary-600 text-primary-700' : 'border-transparent text-gray-500 hover:text-gray-700'
            }`}>
            {label}
          </button>
        ))}
      </div>

      {view === 'list' ? <InvoiceRegister /> : (<>
      {/* Monthly Summary: Invoices vs Wire Transfers */}
      {monthlySummary && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm">
          <button
            onClick={() => setShowSummary(!showSummary)}
            className="w-full flex items-center justify-between px-6 py-3 text-left hover:bg-gray-50 transition-colors"
          >
            <div className="flex items-center gap-2">
              <BarChart3 size={18} className="text-primary-600" />
              <h2 className="text-sm font-semibold text-gray-700">Monthly Overview (EUR)</h2>
            </div>
            {showSummary ? <ChevronUp size={16} className="text-gray-400" /> : <ChevronDown size={16} className="text-gray-400" />}
          </button>
          {showSummary && (() => {
            // Merge months from both datasets
            const allMonths = new Set([
              ...monthlySummary.invoicesByMonth.map(r => r.month),
              ...monthlySummary.wiresByMonth.map(r => r.month),
            ]);
            const sorted = [...allMonths].sort();
            const invMap = new Map(monthlySummary.invoicesByMonth.map(r => [r.month, r]));
            const wireMap = new Map(monthlySummary.wiresByMonth.map(r => [r.month, r]));
            const maxVal = Math.max(
              ...monthlySummary.invoicesByMonth.map(r => r.total_eur),
              ...monthlySummary.wiresByMonth.map(r => r.total_eur),
              1
            );
            const fmtMonth = (m: string) => {
              const [y, mo] = m.split('-');
              return `${['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'][parseInt(mo) - 1]} ${y}`;
            };
            const fmtEur = (n: number) => `\u20AC${n.toLocaleString(undefined, { minimumFractionDigits: 0, maximumFractionDigits: 0 })}`;

            const invTotal = monthlySummary.invoicesByMonth.reduce((s, r) => s + r.total_eur, 0);
            const wireTotal = monthlySummary.wiresByMonth.reduce((s, r) => s + r.total_eur, 0);

            return (
              <div className="px-6 pb-5">
                <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
                  {/* Invoices Generated */}
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Invoices Generated</h3>
                      <span className="text-sm font-bold text-gray-900">{fmtEur(invTotal)}</span>
                    </div>
                    <div className="space-y-1.5">
                      {sorted.map(m => {
                        const inv = invMap.get(m);
                        const val = inv?.total_eur || 0;
                        const pct = (val / maxVal) * 100;
                        return (
                          <div key={`inv-${m}`} className="flex items-center gap-2 text-xs">
                            <span className="w-16 text-gray-500 shrink-0">{fmtMonth(m)}</span>
                            <div className="flex-1 bg-gray-100 rounded-full h-5 relative overflow-hidden">
                              {val > 0 && (
                                <div
                                  className="bg-blue-500 h-full rounded-full transition-all duration-300"
                                  style={{ width: `${Math.max(pct, 1)}%` }}
                                />
                              )}
                            </div>
                            <span className="w-24 text-right font-medium text-gray-700 shrink-0">
                              {val > 0 ? `${fmtEur(val)} (${inv!.count})` : '-'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Wire Transfers Made */}
                  <div>
                    <div className="flex items-center justify-between mb-3">
                      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider">Wire Transfers Received</h3>
                      <span className="text-sm font-bold text-gray-900">{fmtEur(wireTotal)}</span>
                    </div>
                    <div className="space-y-1.5">
                      {sorted.map(m => {
                        const wire = wireMap.get(m);
                        const val = wire?.total_eur || 0;
                        const pct = (val / maxVal) * 100;
                        return (
                          <div key={`wire-${m}`} className="flex items-center gap-2 text-xs">
                            <span className="w-16 text-gray-500 shrink-0">{fmtMonth(m)}</span>
                            <div className="flex-1 bg-gray-100 rounded-full h-5 relative overflow-hidden">
                              {val > 0 && (
                                <div
                                  className="bg-green-500 h-full rounded-full transition-all duration-300"
                                  style={{ width: `${Math.max(pct, 1)}%` }}
                                />
                              )}
                            </div>
                            <span className="w-24 text-right font-medium text-gray-700 shrink-0">
                              {val > 0 ? `${fmtEur(val)} (${wire!.count})` : '-'}
                            </span>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                </div>

                {/* Quarterly Summary */}
                {(() => {
                  const qMap: Record<string, { inv: number; wire: number; invCnt: number; wireCnt: number }> = {};
                  for (const m of sorted) {
                    const [y, mo] = m.split('-');
                    const q = `${y}-Q${Math.ceil(parseInt(mo) / 3)}`;
                    if (!qMap[q]) qMap[q] = { inv: 0, wire: 0, invCnt: 0, wireCnt: 0 };
                    const inv = invMap.get(m);
                    const wire = wireMap.get(m);
                    if (inv) { qMap[q].inv += inv.total_eur; qMap[q].invCnt += inv.count; }
                    if (wire) { qMap[q].wire += wire.total_eur; qMap[q].wireCnt += wire.count; }
                  }
                  const qSorted = Object.entries(qMap).sort((a, b) => a[0].localeCompare(b[0]));
                  if (qSorted.length < 1) return null;
                  let tInv = 0, tWire = 0;
                  for (const [, v] of qSorted) { tInv += v.inv; tWire += v.wire; }
                  return (
                    <div className="mt-5">
                      <h3 className="text-xs font-semibold text-gray-500 uppercase tracking-wider mb-3">Quarterly Summary</h3>
                      <table className="w-full text-sm">
                        <thead>
                          <tr className="bg-gray-50 border-b">
                            <th className="text-left px-4 py-2 text-xs font-medium text-gray-500 uppercase">Quarter</th>
                            <th className="text-right px-4 py-2 text-xs font-medium text-blue-600 uppercase">Invoices</th>
                            <th className="text-right px-4 py-2 text-xs font-medium text-gray-400 uppercase">#</th>
                            <th className="text-right px-4 py-2 text-xs font-medium text-green-600 uppercase">Wire Transfers</th>
                            <th className="text-right px-4 py-2 text-xs font-medium text-gray-400 uppercase">#</th>
                            <th className="text-right px-4 py-2 text-xs font-medium text-gray-700 uppercase">Balance</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {qSorted.map(([q, v]) => (
                            <tr key={q} className="hover:bg-gray-50">
                              <td className="px-4 py-2 text-gray-700 font-medium">{q}</td>
                              <td className="px-4 py-2 text-right tabular-nums text-blue-700">{fmtEur(v.inv)}</td>
                              <td className="px-4 py-2 text-right tabular-nums text-gray-400">{v.invCnt}</td>
                              <td className="px-4 py-2 text-right tabular-nums text-green-700">{fmtEur(v.wire)}</td>
                              <td className="px-4 py-2 text-right tabular-nums text-gray-400">{v.wireCnt}</td>
                              <td className={`px-4 py-2 text-right tabular-nums font-semibold ${v.inv - v.wire >= 0 ? 'text-amber-600' : 'text-green-700'}`}>
                                {fmtEur(v.inv - v.wire)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                        <tfoot>
                          <tr className="bg-gray-50 border-t-2 border-gray-300 font-bold">
                            <td className="px-4 py-2 text-gray-900">Total</td>
                            <td className="px-4 py-2 text-right tabular-nums text-blue-700">{fmtEur(tInv)}</td>
                            <td className="px-4 py-2 text-right tabular-nums text-gray-400"></td>
                            <td className="px-4 py-2 text-right tabular-nums text-green-700">{fmtEur(tWire)}</td>
                            <td className="px-4 py-2 text-right tabular-nums text-gray-400"></td>
                            <td className={`px-4 py-2 text-right tabular-nums ${tInv - tWire >= 0 ? 'text-amber-600' : 'text-green-700'}`}>
                              {fmtEur(tInv - tWire)}
                            </td>
                          </tr>
                        </tfoot>
                      </table>
                    </div>
                  );
                })()}
              </div>
            );
          })()}
        </div>
      )}

      <Card>
        <div className="p-4 border-b border-gray-100 space-y-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex-1 min-w-[200px] max-w-sm">
              <SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search invoices..." />
            </div>
            <MultiSelect
              options={statusOptions}
              selected={statusFilter}
              onChange={v => { setStatusFilter(v); setPage(1); }}
              placeholder="All Statuses"
            />
            <select
              value={yearFilter}
              onChange={e => { setYearFilter(e.target.value); setPage(1); }}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="">All Years</option>
              {yearOptions.map(y => <option key={y} value={y}>{y}</option>)}
            </select>
            <MultiSelect
              options={MONTHS.map((m, i) => ({ value: String(i + 1), label: m }))}
              selected={monthFilter}
              onChange={v => { setMonthFilter(v); setPage(1); }}
              placeholder="All Months"
            />
            <input
              type="text"
              value={customerFilter}
              onChange={e => { setCustomerFilter(e.target.value); setPage(1); }}
              placeholder="Filter by customer"
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm min-w-[160px]"
            />
            <select
              value={wireFilter}
              onChange={e => { setWireFilter(e.target.value); setPage(1); }}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="">All (Wire)</option>
              <option value="yes">Wire Transfer: Yes</option>
              <option value="no">Wire Transfer: No</option>
            </select>
            <span className="text-sm text-gray-500">{total} invoices</span>
          </div>
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <CalendarDays size={14} />
              <span>Invoice date:</span>
              <input type="date" value={dateFrom} onChange={e => { setDateFrom(e.target.value); setPage(1); }}
                className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm" />
              <span>to</span>
              <input type="date" value={dateTo} onChange={e => { setDateTo(e.target.value); setPage(1); }}
                className="rounded-lg border border-gray-300 px-2 py-1.5 text-sm" />
            </div>
            <div className="flex items-center gap-2 text-sm text-gray-500">
              <Landmark size={14} />
              <span>Wire date:</span>
              <input type="date" value={wireDateFrom} onChange={e => { setWireDateFrom(e.target.value); setPage(1); }}
                className={`rounded-lg border px-2 py-1.5 text-sm ${wireDateFrom ? 'border-green-400 bg-green-50' : 'border-gray-300'}`} />
              <span>to</span>
              <input type="date" value={wireDateTo} onChange={e => { setWireDateTo(e.target.value); setPage(1); }}
                className={`rounded-lg border px-2 py-1.5 text-sm ${wireDateTo ? 'border-green-400 bg-green-50' : 'border-gray-300'}`} />
            </div>
            {(statusFilter.length > 0 || yearFilter || monthFilter.length > 0 || wireFilter || customerFilter || dateFrom || dateTo || wireDateFrom || wireDateTo || search) && (
              <button
                onClick={() => { setSearch(''); setStatusFilter([]); setYearFilter(''); setMonthFilter([]); setWireFilter(''); setCustomerFilter(''); setDateFrom(''); setDateTo(''); setWireDateFrom(''); setWireDateTo(''); setPage(1); }}
                className="flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-red-600 bg-red-50 border border-red-200 rounded-lg hover:bg-red-100"
              >
                <X size={12} /> Clear all filters
              </button>
            )}
          </div>
        </div>

        {listTotals && listTotals.count > 0 && (() => {
          const money = (n: number, cur = 'EUR') => `${cur === 'EUR' ? '\u20AC' : cur === 'USD' ? '$' : cur + ' '}${n.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
          const filtered = !!(statusFilter.length > 0 || yearFilter || monthFilter.length > 0 || wireFilter || customerFilter || dateFrom || dateTo || wireDateFrom || wireDateTo || search);
          const onlyEur = listTotals.by_currency.length === 1 && listTotals.by_currency[0].currency === 'EUR';
          return (
            <div className="flex flex-wrap items-center gap-x-5 gap-y-1.5 px-4 py-2.5 border-b border-gray-100 bg-primary-50/40 text-sm" data-testid="invoice-totals">
              <span className="text-gray-500">
                {filtered ? 'Matching' : 'All'}: <span className="font-semibold text-gray-800">{listTotals.count} invoice{listTotals.count === 1 ? '' : 's'}</span>
                {listTotals.cancelled_count > 0 && <span className="text-xs text-gray-400"> ({listTotals.cancelled_count} cancelled, not counted)</span>}
              </span>
              <span className="text-gray-500">
                Total: {listTotals.by_currency.map((c: any, i: number) => (
                  <span key={c.currency} className="font-semibold text-gray-900">{i > 0 && <span className="text-gray-400 font-normal"> + </span>}{money(c.amount, c.currency)}</span>
                ))}
                {!onlyEur && <span className="text-gray-500"> ≈ <span className="font-semibold text-gray-900">{money(listTotals.eur)}</span></span>}
              </span>
              <span className="text-gray-500">Paid ({listTotals.paid_count}): <span className="font-semibold text-green-700">{money(listTotals.paid_eur)}</span></span>
              <span className="text-gray-500">Unpaid ({listTotals.unpaid_count}): <span className="font-semibold text-red-600">{money(listTotals.unpaid_eur)}</span></span>
              {listTotals.outstanding_count > 0 && (
                <span className="text-gray-500">Outstanding ({listTotals.outstanding_count}): <span className="font-semibold text-amber-700">{money(listTotals.outstanding_eur)}</span></span>
              )}
            </div>
          );
        })()}

        {loading ? (
          <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" /></div>
        ) : invoices.length === 0 ? (
          <EmptyState
            icon={<FileText size={24} />}
            title="No invoices found"
            description="Get started by creating your first invoice."
            action={<Link to="/invoices/new"><Button size="sm"><Plus size={14} /> New Invoice</Button></Link>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="px-4 py-3 w-10">
                    <input
                      type="checkbox"
                      checked={allSelected}
                      onChange={toggleSelectAll}
                      disabled={invoicesWithFile.length === 0}
                      className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                      title="Select all with a file"
                    />
                  </th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Invoice #</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Operation</th>
                  <th
                    className="text-left px-4 py-3 font-medium text-gray-600 cursor-pointer hover:text-gray-900 select-none"
                    onClick={() => handleSort('name')}
                  >
                    <span className="flex items-center gap-1">Customer <SortIcon field="name" /></span>
                  </th>
                  <th
                    className="text-right px-4 py-3 font-medium text-gray-600 cursor-pointer hover:text-gray-900 select-none"
                    onClick={() => handleSort('amount')}
                  >
                    <span className="flex items-center justify-end gap-1">Amount <SortIcon field="amount" /></span>
                  </th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Status</th>
                  <th className="text-center px-4 py-3 font-medium text-gray-600">Wire</th>
                  <th
                    className="text-left px-4 py-3 font-medium text-gray-600 cursor-pointer hover:text-gray-900 select-none"
                    onClick={() => handleSort('wire_date')}
                  >
                    <span className="flex items-center gap-1">Wire Date <SortIcon field="wire_date" /></span>
                  </th>
                  <th
                    className="text-left px-4 py-3 font-medium text-gray-600 cursor-pointer hover:text-gray-900 select-none"
                    onClick={() => handleSort('date')}
                  >
                    <span className="flex items-center gap-1">Invoice Date <SortIcon field="date" /></span>
                  </th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {invoices.map(inv => (
                  <tr key={inv.id} className="hover:bg-gray-50">
                    <td className="px-4 py-3">
                      <input
                        type="checkbox"
                        checked={selected.has(inv.id)}
                        onChange={() => toggleSelect(inv.id)}
                        disabled={!inv.file_path}
                        className="rounded border-gray-300 text-primary-600 focus:ring-primary-500 disabled:opacity-30"
                        title={inv.file_path ? 'Select for bulk download' : 'No file attached'}
                      />
                    </td>
                    <td className="px-4 py-3 font-medium text-gray-900">
                      <div className="flex items-center gap-1.5">
                        {inv.invoice_number}
                        {inv.file_path && (
                          <button
                            onClick={e => { e.stopPropagation(); openPreview(inv.file_name || inv.file_path, inv.file_path, 'invoices'); }}
                            className="p-0.5 text-gray-400 hover:text-primary-600 rounded"
                            title="Preview invoice file"
                          >
                            <Eye size={13} />
                          </button>
                        )}
                      </div>
                    </td>
                    <td className="px-4 py-3 whitespace-nowrap">
                      {inv.linked_operation_id ? (
                        <Link to={`/operations/${inv.linked_operation_id}`} onClick={e => e.stopPropagation()}
                          className="font-medium text-primary-600 hover:text-primary-700 hover:underline" title="Open the operation">
                          {inv.linked_operation_number}
                        </Link>
                      ) : inv.technology_operation_id ? (
                        <Link to={`/technology-operations/${inv.technology_operation_id}`} onClick={e => e.stopPropagation()}
                          className="font-medium text-primary-600 hover:text-primary-700 hover:underline" title="Open the technology operation">
                          {inv.linked_to_number || 'Technology op'}
                        </Link>
                      ) : <span className="text-gray-300">—</span>}
                    </td>
                    <td className="px-4 py-3 text-gray-600">
                      {(inv.customer_id || inv.supplier_id) ? (
                        <Link
                          to={inv.type === 'customer' ? `/customers/${inv.customer_id}` : `/suppliers/${inv.supplier_id}`}
                          className="text-primary-600 hover:text-primary-700 hover:underline"
                          onClick={e => e.stopPropagation()}
                        >
                          {inv.customer_name || inv.supplier_name}
                        </Link>
                      ) : (
                        inv.customer_name || inv.supplier_name || '-'
                      )}
                    </td>
                    <td className="px-4 py-3 text-right text-gray-900 font-medium">
                      {formatAmount(inv.amount, inv.currency)}
                      {inv.outstanding ? (
                        <div className="mt-0.5 flex flex-wrap justify-end gap-1" onClick={e => e.stopPropagation()}>
                          <OutstandingBadge outstanding={inv.outstanding} currency={inv.currency} />
                          <SettleButton invoiceId={inv.id} outstanding={inv.outstanding} currency={inv.currency} invoiceNumber={inv.invoice_number} amount={inv.amount} paid={inv.paid_amount} onDone={fetchInvoices} />
                        </div>
                      ) : null}
                    </td>
                    <td className="px-4 py-3">
                      <select
                        value={inv.status}
                        onChange={e => handleStatusChange(inv.id, e.target.value)}
                        className={`text-xs rounded-full px-2 py-0.5 font-medium border cursor-pointer focus:outline-none focus:ring-2 focus:ring-primary-500 ${statusBadgeClasses[inv.status] || 'bg-gray-100 text-gray-700 border-gray-200'}`}
                      >
                        {statusOptions.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
                      </select>
                      {inv.paid_together?.length > 0 && (
                        <div className="mt-1 text-[10px] text-purple-700" title="One wire transfer paid these invoices together">
                          Paid together with {inv.paid_together.map((o: any) => o.invoice_number).join(', ')}
                        </div>
                      )}
                      {inv.same_payment_twice && !inv.paid_together?.length && (
                        <div className="mt-1 text-[10px] text-amber-700" title="The same payment is recorded in full on another invoice of this customer — open the invoice and use Split">
                          Same payment on another invoice — split it
                        </div>
                      )}
                    </td>
                    <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                      {inv.wire_transfer_count > 0 ? (
                        <div className="flex items-center gap-1 text-indigo-600">
                          <Landmark size={14} />
                          <span className="text-xs font-medium">{inv.wire_transfer_count}</span>
                          <button
                            onClick={() => previewWire(inv.id)}
                            className="p-0.5 rounded hover:bg-gray-100 text-gray-400 hover:text-indigo-600"
                            title="Preview wire transfer"
                          >
                            {loadingWirePreview.has(inv.id)
                              ? <Loader2 size={13} className="animate-spin" />
                              : <Eye size={13} />}
                          </button>
                        </div>
                      ) : (
                        <span className="text-gray-300">—</span>
                      )}
                    </td>
                    <td className="px-4 py-3 text-gray-600">{inv.last_wire_date ? formatDateOrDash(inv.last_wire_date) : <span className="text-gray-300">—</span>}</td>
                    <td className="px-4 py-3 text-gray-600">{formatDateOrDash(inv.invoice_date || inv.due_date)}</td>
                    <td className="px-4 py-3">
                      <div className="flex items-center justify-end gap-1">
                        <Link to={`/invoices/${inv.id}`} className="p-1.5 text-gray-400 hover:text-primary-600 rounded"><Eye size={16} /></Link>
                        {inv.file_path && (
                          <button
                            onClick={() => downloadFile(`/files/invoices/${inv.file_path}`, inv.file_name || inv.file_path)}
                            className="p-1.5 text-gray-400 hover:text-primary-600 rounded"
                            title="Download invoice file"
                          >
                            <Download size={16} />
                          </button>
                        )}
                        <button onClick={() => setDeleteId(inv.id)} className="p-1.5 text-gray-400 hover:text-red-600 rounded"><Trash2 size={16} /></button>
                      </div>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
      </Card>
      </>)}

      <ConfirmDialog
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Invoice"
        message="Are you sure you want to delete this invoice? This action cannot be undone."
        confirmLabel="Delete"
      />

      {previewItem && (
        <FilePreviewModal
          fileName={previewItem.fileName}
          url={previewUrl}
          loading={previewLoading}
          onClose={closePreview}
          onDownload={previewUrl ? () => {
            const a = document.createElement('a');
            a.href = previewUrl;
            a.download = previewItem.fileName;
            document.body.appendChild(a); a.click(); document.body.removeChild(a);
          } : undefined}
        />
      )}

      <InvoiceAmountCheck open={amountCheckOpen} onClose={() => setAmountCheckOpen(false)} onChanged={fetchInvoices} />
    </div>
  );
}
