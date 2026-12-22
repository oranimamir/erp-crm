import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import api from '../lib/api';
import OutstandingBadge, { wireUploadMessage, SettleButton } from '../components/OutstandingBadge';
import ShipOperationModal from '../components/ShipOperationModal';
import AllocateRecordsModal from '../components/AllocateRecordsModal';
import { useToast } from '../contexts/ToastContext';
import {
  ArrowLeft, Briefcase, ShoppingCart, FileText, Upload, Trash2,
  Download, Eye, X, Plus, Receipt, ExternalLink, CheckCircle,
  AlertCircle, Loader2, Edit2, Link2, Search, Truck, Landmark,
  FileCheck2, Receipt as ReceiptIcon, Package, Library, Send, Columns2, Type,
  CopyPlus, Unlink, Pencil,
} from 'lucide-react';
import { formatDate, todayISO } from '../lib/dates';
import FilePreviewModal from '../components/ui/FilePreviewModal';
import DocumentGenerators from '../components/DocumentGenerators';
import RequiredDocuments, { type OperationDeclaration } from '../components/RequiredDocuments';
import AddFromLibraryModal from '../components/AddFromLibraryModal';
import PurchaseDocumentPickerModal from '../components/PurchaseDocumentPickerModal';
import { useChecklistSuggest } from '../components/ChecklistSuggestModal';
import OperationDocumentEditModal from '../components/OperationDocumentEditModal';
import DocumentCompareModal from '../components/DocumentCompareModal';
import DocxTextEditModal from '../components/DocxTextEditModal';
import SendDocumentsModal from '../components/SendDocumentsModal';
import Modal from '../components/ui/Modal';
import OperationDateEdit from '../components/OperationDateEdit';
import ProformaInvoicesCard from '../components/ProformaInvoicesCard';
import WireEditModal, { type EditableWire } from '../components/WireEditModal';
import WireSplitModal, { WireSplitNote } from '../components/WireSplitModal';
import OrderFormPage from './OrderFormPage';
import InvoiceFormPage from './InvoiceFormPage';
import { missingRequired, sortForSending, docNumber, DOC_ACCEPT } from '../lib/operationDocs';

// ── Types ─────────────────────────────────────────────────────────────────────

interface Category { id: number; name: string; }

interface OperationDoc {
  id: number;
  file_path: string;
  file_name: string;
  category_id: number | null;
  category_name: string | null;
  notes: string | null;
  created_at: string;
  file_size?: number | null;
}

interface Invoice {
  id: number;
  invoice_number: string;
  type: string;
  amount: number;
  currency: string;
  status: string;
  due_date?: string;
  invoice_date?: string;
  file_path: string | null;
  file_name: string | null;
  customer_name?: string;
  supplier_name?: string;
  outstanding?: number | null;
}

interface OrderItem {
  id: number;
  description: string;
  quantity: number;
  unit: string;
  unit_price: number;
  currency: string;
  total: number;
}

interface WireTransfer {
  id: number;
  invoice_id: number;
  invoice_number: string;
  amount: number;
  currency?: string | null;
  transfer_date: string;
  bank_reference?: string;
  fx_rate?: number;
  eur_amount?: number;
  file_path?: string;
  file_name?: string;
  created_at: string;
  split_with?: Array<{ invoice_id: number; invoice_number: string }>;
  split_total?: number | null;
  same_payment_on?: Array<{ invoice_id: number; invoice_number: string }>;
}

interface Operation {
  id: number;
  operation_number: string;
  category?: 'blending' | 'trading' | null;
  customer_id?: number | null;
  supplier_id?: number | null;
  order_id: number | null;
  order_number?: string;
  order_type?: string;
  order_status?: string;
  order_total?: number;
  order_date?: string;
  inco_terms?: string;
  destination?: string;
  transport?: string;
  delivery_date?: string;
  payment_terms?: string;
  order_description?: string;
  order_file_path?: string;
  order_file_name?: string;
  customer_name?: string;
  supplier_name?: string;
  status: string;
  ship_date?: string;
  notes?: string;
  created_at: string;
  operation_date?: string | null;
  documents: OperationDoc[];
  invoices: Invoice[];
  order_items: OrderItem[];
  wire_transfers: WireTransfer[];
  /** Documents saved as draft in a generator — no PDF yet, so not among `documents` */
  generated_drafts?: GeneratedDraft[];
}

interface GeneratedDraft {
  kind: string; id: number; label: string; number: string | null; updated_at: string | null; path: string;
}

interface PreviewItem {
  fileName: string;
  filePath: string;
  subfolder: string;
  label?: string;
}

interface PendingUpload {
  id: string;
  file: File;
  categoryId: string;
  notes: string;
  status: 'pending' | 'uploading' | 'done' | 'error';
  progress: number;
  error?: string;
}

// ── Constants ─────────────────────────────────────────────────────────────────

const STATUS_OPTIONS = ['pre-ordered', 'ordered', 'in production', 'shipped', 'in clearance', 'delivered'];
const STATUS_COLORS: Record<string, string> = {
  'pre-ordered':   'bg-purple-100 text-purple-800',
  ordered:         'bg-yellow-100 text-yellow-800',
  'in production': 'bg-pink-100   text-pink-800',
  shipped:         'bg-blue-100   text-blue-800',
  'in clearance':  'bg-orange-100 text-orange-800',
  delivered:       'bg-green-100  text-green-800',
};
const INVOICE_STATUS_COLORS: Record<string, string> = {
  draft:     'bg-gray-100  text-gray-700',
  sent:      'bg-blue-100  text-blue-800',
  paid:      'bg-green-100 text-green-800',
  overdue:   'bg-red-100   text-red-800',
  cancelled: 'bg-gray-100  text-gray-500',
};
const ACCEPTED_EXTS = DOC_ACCEPT;
const ACCEPTED_MIME = ['application/pdf', 'image/jpeg', 'image/png', 'image/webp'];

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatCurrency(amount: number, currency = 'USD') {
  const sym = currency === 'EUR' ? '€' : currency === 'GBP' ? '£' : '$';
  return `${sym}${Number(amount).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}
function uid() { return Math.random().toString(36).slice(2); }

// ── Component ─────────────────────────────────────────────────────────────────

export default function OperationDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { addToast } = useToast();
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dropZoneRef = useRef<HTMLDivElement>(null);

  const [operation, setOperation] = useState<Operation | null>(null);
  const [loading, setLoading] = useState(true);
  const [categories, setCategories] = useState<Category[]>([]);

  // Multi-file upload queue
  const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
  const [isDragging, setIsDragging] = useState(false);
  const [uploadingAll, setUploadingAll] = useState(false);

  // Add-category inline
  const [newCatName, setNewCatName] = useState('');
  const [addingCat, setAddingCat] = useState(false);
  const [showAddCat, setShowAddCat] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const [showPurchaseDocs, setShowPurchaseDocs] = useState(false);
  const checklistSuggest = useChecklistSuggest({ kind: 'operation', id: Number(id) }, () => fetchOperation());
  checklistSuggest.docsRef.current = operation?.documents || [];
  const [editDoc, setEditDoc] = useState<OperationDoc | null>(null);
  const [compareDocId, setCompareDocId] = useState<number | null>(null);
  const [textDocId, setTextDocId] = useState<number | null>(null);
  const [declarations, setDeclarations] = useState<OperationDeclaration[]>([]);
  const [showSend, setShowSend] = useState(false);

  // Wire transfer upload (inline in invoices section)
  const [wireUploadInvoiceId, setWireUploadInvoiceId] = useState<number | null>(null);
  const [wirePaymentDate, setWirePaymentDate] = useState(todayISO());
  const [wireBankRef, setWireBankRef] = useState('');
  const [wireUploading, setWireUploading] = useState(false);
  const [wireUploadStatus, setWireUploadStatus] = useState('');
  const wireFileRef = useRef<HTMLInputElement>(null);

  // Generic preview
  const [previewItem, setPreviewItem] = useState<PreviewItem | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Status
  const [savingStatus, setSavingStatus] = useState(false);

  // Ship modal
  const [showShipModal, setShowShipModal] = useState(false);

  // Order confirmation issued for the linked order, if any

  // Link Order modal
  const [showLinkOrder, setShowLinkOrder] = useState(false);
  // Order form in a window on this page: { orderId } edits the linked order, {} makes a new one
  const [orderForm, setOrderForm] = useState<{ orderId?: number; file?: File } | null>(null);
  const [orderDrag, setOrderDrag] = useState(false);
  const orderFileRef = useRef<HTMLInputElement>(null);
  // An updated version of the linked order — dropped on its card or chosen with the button
  const updatedOrderRef = useRef<HTMLInputElement>(null);
  const [updatedOrderDrag, setUpdatedOrderDrag] = useState(false);
  // Invoice upload / edit in a window on this page: { invoiceId } edits, {} adds
  const [invoiceForm, setInvoiceForm] = useState<{ invoiceId?: number } | null>(null);
  const [linkInvoiceOpen, setLinkInvoiceOpen] = useState(false);
  const [orderSearch, setOrderSearch] = useState('');
  const [availableOrders, setAvailableOrders] = useState<any[]>([]);
  const [loadingOrders, setLoadingOrders] = useState(false);
  const [linkingOrder, setLinkingOrder] = useState(false);

  // ── Data fetching ───────────────────────────────────────────────────────────

  const fetchOperation = useCallback(async () => {
    try {
      const { data } = await api.get(`/operations/${id}`);
      setOperation(data);
      api.get(`/declarations/by-operation/${id}`).then(r => setDeclarations(r.data || [])).catch(() => setDeclarations([]));
    } catch {
      addToast('Operation not found', 'error');
      navigate('/operations');
    } finally {
      setLoading(false);
    }
  }, [id]);

  async function fetchCategories() {
    try {
      const { data } = await api.get('/operations/categories');
      setCategories(data);
    } catch (err) { console.warn('fetchCategories failed', err); }
  }

  const handleWireUpload = async (invoiceId: number, file: File) => {
    setWireUploading(true);
    const alreadyPaid = operation?.invoices.find(i => i.id === invoiceId)?.status === 'paid';
    let paymentDate = wirePaymentDate;
    let scannedAmount: number | null = null;
    let scannedRef: string | null = null;
    let scannedCurrency: string | null = null;

    // Auto-detect date + amount from document
    setWireUploadStatus('Reading details from document...');
    try {
      const scanForm = new FormData();
      scanForm.append('file', file);
      const scanRes = await api.post('/wire-transfers/scan', scanForm, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      if (scanRes.data.transfer_date) {
        paymentDate = scanRes.data.transfer_date;
        setWirePaymentDate(paymentDate);
      }
      if (scanRes.data.amount != null && !Number.isNaN(Number(scanRes.data.amount))) {
        scannedAmount = Number(scanRes.data.amount);
      }
      if (scanRes.data.bank_reference) {
        scannedRef = scanRes.data.bank_reference;
      }
      if (scanRes.data.currency) scannedCurrency = String(scanRes.data.currency);
    } catch (err) { console.warn('wire-transfer scan failed, using current date', err); }

    setWireUploadStatus('Uploading & converting to EUR...');
    try {
      const formData = new FormData();
      formData.append('file', file);
      formData.append('payment_date', paymentDate);
      // Use the amount read from the wire transfer document, not the invoice amount —
      // a single invoice can be settled by a partial/over wire that differs from its face value.
      if (scannedAmount != null) formData.append('amount', String(scannedAmount));
      // The currency read with it — without it a EUR wire on a USD invoice was taken as dollars
      if (scannedAmount != null && scannedCurrency) formData.append('currency', scannedCurrency);
      const bankRef = wireBankRef || scannedRef;
      if (bankRef) formData.append('bank_reference', bankRef);
      const { data: wire } = await api.post(`/invoices/${invoiceId}/wire-transfers`, formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      const msg = wireUploadMessage(wire, alreadyPaid ? 'Wire transfer added to invoice' : 'Wire transfer uploaded — invoice marked as Paid');
      // More than this invoice owed: it looks like it pays other invoices too → offer the split
      const others = (wire.split_suggestion?.invoices || []).filter((i: any) => i.invoice_id !== invoiceId);
      if (others.length) {
        addToast(`This payment is more than the invoice — it looks like it also pays ${others.map((i: any) => i.invoice_number).join(', ')}. Check the split.`, 'info');
        setSplitWire({ invoiceId, wireId: wire.id });
      } else addToast(msg.text, msg.partial ? 'info' : 'success');
      setWireUploadInvoiceId(null);
      setWireBankRef('');
      setWirePaymentDate(todayISO());
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Upload failed', 'error');
    } finally {
      setWireUploading(false);
      setWireUploadStatus('');
    }
  };

  useEffect(() => {
    fetchOperation();
    fetchCategories();
  }, [id]);

  // ── Preview ─────────────────────────────────────────────────────────────────

  async function openPreview(item: PreviewItem) {
    setPreviewItem(item);
    setPreviewUrl(null);
    setPreviewLoading(true);
    try {
      const resp = await api.get(`/files/${item.subfolder}/${item.filePath}`, { responseType: 'blob' });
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

  // ── Download ────────────────────────────────────────────────────────────────

  async function downloadFile(filePath: string, fileName: string, subfolder = 'operation-docs') {
    try {
      const resp = await api.get(`/files/${subfolder}/${filePath}`, { responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([resp.data]));
      const a = document.createElement('a');
      a.href = url; a.download = fileName; a.click();
      URL.revokeObjectURL(url);
    } catch {
      addToast('Download failed', 'error');
    }
  }

  // ── Drag-and-drop ───────────────────────────────────────────────────────────

  function addFilesToQueue(files: FileList | File[]) {
    const arr = Array.from(files);
    const valid = arr.filter(f =>
      ACCEPTED_MIME.includes(f.type) ||
      ACCEPTED_EXTS.split(',').some(ext => f.name.toLowerCase().endsWith(ext.replace('.', '.')))
    );
    const invalid = arr.length - valid.length;
    if (invalid > 0) addToast(`${invalid} file(s) skipped — only PDF, images, Word, Excel, CSV and text allowed`, 'error');
    if (valid.length === 0) return;
    setPendingUploads(prev => [
      ...prev,
      ...valid.map(f => ({
        id: uid(), file: f,
        categoryId: categories[0] ? String(categories[0].id) : '',
        notes: '', status: 'pending' as const, progress: 0,
      })),
    ]);
  }

  function handleDragOver(e: React.DragEvent) { e.preventDefault(); setIsDragging(true); }
  function handleDragLeave(e: React.DragEvent) {
    if (!dropZoneRef.current?.contains(e.relatedTarget as Node)) setIsDragging(false);
  }
  function handleDrop(e: React.DragEvent) {
    e.preventDefault(); setIsDragging(false); addFilesToQueue(e.dataTransfer.files);
  }
  function handleFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    if (e.target.files) addFilesToQueue(e.target.files);
    e.target.value = '';
  }
  function updatePending(uid: string, patch: Partial<PendingUpload>) {
    setPendingUploads(prev => prev.map(p => p.id === uid ? { ...p, ...patch } : p));
  }
  function removePending(uid: string) {
    setPendingUploads(prev => prev.filter(p => p.id !== uid));
  }

  /** Uploads one queued file; the new document's id, or null. */
  async function uploadOne(pending: PendingUpload, categoryId: string): Promise<number | null> {
    if (!categoryId) {
      updatePending(pending.id, { status: 'error', error: 'Category required' });
      return null;
    }
    updatePending(pending.id, { status: 'uploading', progress: 0 });
    try {
      const fd = new FormData();
      fd.append('file', pending.file);
      fd.append('category_id', categoryId);
      if (pending.notes) fd.append('notes', pending.notes);
      const { data } = await api.post(`/operations/${id}/documents`, fd, {
        onUploadProgress: (evt) => {
          const pct = evt.total ? Math.round((evt.loaded / evt.total) * 100) : 0;
          updatePending(pending.id, { progress: pct });
        },
      });
      updatePending(pending.id, { status: 'done', progress: 100 });
      return data?.id ?? null;
    } catch (err: any) {
      updatePending(pending.id, { status: 'error', error: err.response?.data?.error || 'Upload failed' });
      return null;
    }
  }

  async function handleUploadAll() {
    const toUpload = pendingUploads.filter(p => p.status === 'pending' || p.status === 'error');
    if (toUpload.length === 0) return;
    setUploadingAll(true);
    // Files headed for an unticked shipping-documents box: ask first
    const target = await checklistSuggest.confirmUploads(
      toUpload.map(p => ({ ref: p.id, name: p.file.name, categoryId: Number(p.categoryId) || null })),
      categories, operation?.documents || [],
    );
    const declined = new Set(toUpload.filter(p => String(target.get(p.id) ?? '') !== p.categoryId).map(p => p.id));
    const ids = await Promise.all(toUpload.map(p => uploadOne(p, String(target.get(p.id) ?? ''))));
    setUploadingAll(false);
    await fetchOperation();
    setPendingUploads(prev => prev.filter(p => p.status !== 'done'));
    // Not asked again about a file the user just said no to
    checklistSuggest.check(ids.filter((x, i): x is number => !!x && !declined.has(toUpload[i].id)));
  }

  /** One file straight into a category — the shipping-documents checklist. */
  async function uploadToCategory(file: File, categoryId: number) {
    try {
      const target = (await checklistSuggest.confirmUploads([{ ref: 0, name: file.name, categoryId }], categories, operation?.documents || [])).get(0) ?? null;
      const fd = new FormData();
      fd.append('file', file);
      if (target) fd.append('category_id', String(target));
      const { data } = await api.post(`/operations/${id}/documents`, fd);
      await fetchOperation();
      addToast('Document uploaded', 'success');
      // A General document tile upload may well be a checklist document (not when the user just said no)
      if (data?.id && target === categoryId) checklistSuggest.check([data.id]);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Upload failed', 'error');
    }
  }

  // ── Add category ────────────────────────────────────────────────────────────

  async function handleAddCategory(e: React.FormEvent) {
    e.preventDefault();
    if (!newCatName.trim()) return;
    setAddingCat(true);
    try {
      const { data } = await api.post('/operations/categories', { name: newCatName.trim() });
      const sorted = [...categories, data].sort((a, b) => a.name.localeCompare(b.name));
      setCategories(sorted);
      setPendingUploads(prev => prev.map(p => p.categoryId ? p : { ...p, categoryId: String(data.id) }));
      setNewCatName('');
      setShowAddCat(false);
      addToast('Category added', 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to add category', 'error');
    } finally {
      setAddingCat(false);
    }
  }

  // ── Delete doc ──────────────────────────────────────────────────────────────

  async function handleDeleteDoc(docId: number) {
    if (!confirm('Delete this document?')) return;
    try {
      await api.delete(`/operations/${id}/documents/${docId}`);
      addToast('Document deleted', 'success');
      fetchOperation();
    } catch {
      addToast('Delete failed', 'error');
    }
  }

  const [editWire, setEditWire] = useState<EditableWire | null>(null);
  const [splitWire, setSplitWire] = useState<{ invoiceId: number; wireId: number } | null>(null);

  async function handleDeleteWire(invoiceId: number, transferId: number) {
    if (!confirm('Remove this wire transfer? The invoice will revert to Sent if no other wires remain.')) return;
    try {
      await api.delete(`/invoices/${invoiceId}/wire-transfers/${transferId}`);
      addToast('Wire transfer removed', 'success');
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Remove failed', 'error');
    }
  }

  // ── Status ──────────────────────────────────────────────────────────────────

  async function handleStatusChange(newStatus: string) {
    if (newStatus === 'shipped') {
      // Intercept: confirm the shipment date; due dates come from each invoice's payment terms
      setShowShipModal(true);
      return;
    }
    setSavingStatus(true);
    try {
      await api.patch(`/operations/${id}/status`, { status: newStatus });
      setOperation(prev => prev ? { ...prev, status: newStatus } : prev);
    } catch {
      addToast('Failed to update status', 'error');
    } finally {
      setSavingStatus(false);
    }
  }

  async function handleCategoryChange(category: string) {
    if (category !== 'blending' && category !== 'trading') return;
    try {
      await api.put(`/operations/${id}`, { category });
      setOperation(prev => prev ? { ...prev, category } : prev);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to update category', 'error');
    }
  }

  // ── Delete invoice ───────────────────────────────────────────────────────────

  async function handleUnlinkInvoice(invoiceId: number, invoiceNumber: string) {
    if (!confirm(`Unlink invoice ${invoiceNumber} from this operation? The invoice and its wire transfers are kept — you can link it to another operation.`)) return;
    try {
      await api.post(`/operations/${id}/invoices/${invoiceId}/unlink`, {});
      addToast(`${invoiceNumber} unlinked`, 'success');
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not unlink the invoice', 'error');
    }
  }

  async function handleDeleteInvoice(invoiceId: number, invoiceNumber: string) {
    if (!confirm(`Delete invoice ${invoiceNumber}? This cannot be undone.`)) return;
    try {
      await api.delete(`/invoices/${invoiceId}`);
      addToast('Invoice deleted', 'success');
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Delete failed', 'error');
    }
  }

  // ── Delete order ─────────────────────────────────────────────────────────────

  async function handleDeleteOrder() {
    if (!operation?.order_id) return;
    if (!confirm(`Delete order ${operation.order_number}? This cannot be undone.`)) return;
    try {
      await api.delete(`/orders/${operation.order_id}`);
      addToast('Order deleted', 'success');
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Delete failed', 'error');
    }
  }

  // ── Delete operation ─────────────────────────────────────────────────────────

  async function handleDeleteOperation() {
    if (!operation) return;
    const ok = confirm(
      `Delete Operation ${operation.operation_number}?\n\n` +
      `This will also remove the linked order, all invoices, wire transfers, and uploaded documents. ` +
      `This cannot be undone.`
    );
    if (!ok) return;
    try {
      await api.delete(`/operations/${operation.id}`);
      addToast('Operation deleted', 'success');
      navigate('/operations');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete operation', 'error');
    }
  }

  // ── Link Order modal ─────────────────────────────────────────────────────────

  async function openLinkOrder() {
    setShowLinkOrder(true);
    setOrderSearch('');
    setLoadingOrders(true);
    try {
      const { data } = await api.get('/orders', { params: { limit: 50 } });
      setAvailableOrders(data.data || []);
    } catch {
      addToast('Failed to load orders', 'error');
    } finally {
      setLoadingOrders(false);
    }
  }

  async function handleOrderSearch(q: string) {
    setOrderSearch(q);
    setLoadingOrders(true);
    try {
      const { data } = await api.get('/orders', { params: { limit: 50, search: q } });
      setAvailableOrders(data.data || []);
    } catch (err) {
      console.warn('order search failed', err);
    } finally {
      setLoadingOrders(false);
    }
  }

  async function handleLinkOrder(orderId: number) {
    setLinkingOrder(true);
    try {
      await api.put(`/operations/${id}`, { order_id: orderId });
      addToast('Order linked to operation', 'success');
      setShowLinkOrder(false);
      fetchOperation();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to link order', 'error');
    } finally {
      setLinkingOrder(false);
    }
  }

  async function handleUnlinkOrder() {
    if (!confirm('Unlink this order from the operation?')) return;
    try {
      await api.put(`/operations/${id}`, { order_id: null });
      addToast('Order unlinked', 'success');
      fetchOperation();
    } catch {
      addToast('Failed to unlink order', 'error');
    }
  }

  // ── Render ──────────────────────────────────────────────────────────────────

  if (loading) {
    return (
      <div className="flex items-center justify-center py-24">
        <div className="animate-spin rounded-full h-10 w-10 border-b-2 border-primary-600" />
      </div>
    );
  }
  if (!operation) return null;

  const pendingCount = pendingUploads.filter(p => p.status === 'pending' || p.status === 'error').length;

  // Documents in sending order, numbered as they go out (superseded drafts unnumbered)
  const sortedDocs = sortForSending(operation.documents);
  const numbered = sortedDocs.filter(d => !/-DRAFT\.pdf$/i.test(d.file_name));
  const docNumbers = new Map(numbered.map((d, i) => [d.id, docNumber(i, numbered.length)]));

  return (
    <div className="space-y-6 max-w-5xl mx-auto">
      {/* ── Header ─────────────────────────────────────────────────────────── */}
      <div className="flex items-start gap-4">
        <button onClick={() => navigate('/operations')} className="p-2 hover:bg-gray-100 rounded-lg text-gray-500">
          <ArrowLeft size={20} />
        </button>
        <div className="flex-1">
          <div className="flex items-center gap-2 sm:gap-3 flex-wrap">
            <h1 className="text-lg sm:text-2xl font-bold text-gray-900 flex items-center gap-2">
              <Briefcase size={20} className="text-primary-600 shrink-0" />
              {operation.operation_number}
            </h1>
            <button
              onClick={handleDeleteOperation}
              className="flex items-center gap-1 text-xs sm:text-sm text-red-600 hover:text-red-800 border border-red-200 bg-red-50 hover:bg-red-100 rounded-lg px-2 py-1"
              title="Delete operation and all linked records"
            >
              <Trash2 size={13} /> Delete operation
            </button>
            <button
              onClick={() => navigate(`/operations/new?from=${operation.id}`)}
              className="flex items-center gap-1 text-xs sm:text-sm text-primary-700 hover:text-primary-900 border border-primary-200 bg-primary-50 hover:bg-primary-100 rounded-lg px-2 py-1"
              title="Start a new operation pre-filled from this one (recurring sale)"
            >
              <CopyPlus size={13} /> Duplicate
            </button>
            <button
              onClick={() => setLinkInvoiceOpen(true)}
              className="flex items-center gap-1 text-xs sm:text-sm text-gray-700 hover:text-gray-900 border border-gray-300 bg-white hover:bg-gray-50 rounded-lg px-2 py-1"
              title="Allocate the order, invoices and wire transfers already in the system to this operation"
            >
              <Link2 size={13} /> Allocate existing records
            </button>
            <select
              value={STATUS_OPTIONS.includes(operation.status) ? operation.status : ''}
              onChange={e => handleStatusChange(e.target.value)}
              disabled={savingStatus}
              className={`text-xs font-medium px-2 py-1 rounded-full border-0 focus:ring-2 focus:ring-primary-500 cursor-pointer ${STATUS_COLORS[operation.status] || 'bg-gray-100 text-gray-700'}`}
            >
              {!STATUS_OPTIONS.includes(operation.status) && (
                <option value="">{operation.status.charAt(0).toUpperCase() + operation.status.slice(1)}</option>
              )}
              {STATUS_OPTIONS.map(s => (
                <option key={s} value={s}>{s.charAt(0).toUpperCase() + s.slice(1)}</option>
              ))}
            </select>
            <select
              value={operation.category || ''}
              onChange={e => handleCategoryChange(e.target.value)}
              className={`text-xs font-medium px-2 py-1 rounded-full border-0 focus:ring-2 focus:ring-primary-500 cursor-pointer ${
                operation.category === 'trading' ? 'bg-sky-100 text-sky-700'
                : operation.category === 'blending' ? 'bg-violet-100 text-violet-700'
                : 'bg-gray-100 text-gray-500'
              }`}
              title="Operation category"
            >
              {!operation.category && <option value="">No category</option>}
              <option value="blending">Blending</option>
              <option value="trading">Trading</option>
            </select>
            {(operation.status === 'shipped' || operation.status === 'in clearance' || operation.status === 'delivered') && (
              <button
                onClick={() => setShowShipModal(true)}
                className="flex items-center gap-1 text-xs text-blue-600 hover:text-blue-800 border border-blue-200 bg-blue-50 rounded-lg px-2 py-1"
                title="Edit shipment date / invoice due date"
              >
                <Truck size={12} /> {operation.ship_date ? `Shipped ${formatDate(operation.ship_date)}` : 'Set ship dates'}
              </button>
            )}
          </div>
          <p className="text-sm text-gray-500 mt-1">
            {operation.customer_id && operation.customer_name ? (
              <Link to={`/customers/${operation.customer_id}`} className="hover:text-primary-600 hover:underline">{operation.customer_name}</Link>
            ) : operation.supplier_id && operation.supplier_name ? (
              <Link to={`/suppliers/${operation.supplier_id}`} className="hover:text-primary-600 hover:underline">{operation.supplier_name}</Link>
            ) : (operation.customer_name || operation.supplier_name || '—')} · <OperationDateEdit operation={operation} onSaved={fetchOperation} />
          </p>
        </div>
      </div>

      {/* Money in, goods not yet with the customer */}
      {(operation.wire_transfers?.length || 0) > 0 && ['pre-ordered', 'ordered', 'in production', 'shipped', 'in clearance'].includes(operation.status) && (
        <div className="flex items-center gap-3 rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-3 text-sm text-emerald-900">
          <Landmark size={18} className="shrink-0 text-emerald-600" />
          <span>
            <strong>{operation.invoices.some((i: any) => i.outstanding) ? 'Partly paid' : 'Paid'}, not delivered yet</strong>
            {' '}— {operation.wire_transfers.length} wire transfer{operation.wire_transfers.length === 1 ? '' : 's'} received while the operation is <strong>{operation.status}</strong>.
          </span>
        </div>
      )}

      {/* ── Linked Order ───────────────────────────────────────────────────── */}
      {/* Require the joined order, not just the pointer: a reference to a deleted
          order must render the "no order linked" state, never an empty card. */}
      {operation.order_id && operation.order_number ? (
        <div
          onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); setUpdatedOrderDrag(true); } }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setUpdatedOrderDrag(false); }}
          onDrop={e => {
            const f = e.dataTransfer.files?.[0];
            if (!f) return;
            e.preventDefault(); setUpdatedOrderDrag(false);
            setOrderForm({ orderId: operation.order_id!, file: f });
          }}
          className={`relative bg-white rounded-xl border shadow-sm overflow-hidden transition-colors ${updatedOrderDrag ? 'border-primary-400 ring-2 ring-primary-200' : 'border-gray-200'}`}>
          {updatedOrderDrag && (
            <div className="absolute inset-0 z-10 flex items-center justify-center bg-primary-50/90 pointer-events-none">
              <p className="text-sm font-medium text-primary-700 flex items-center gap-2"><Upload size={16} /> Drop the updated order — it replaces {operation.order_file_name || 'the attached document'}</p>
            </div>
          )}
          <input ref={updatedOrderRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setOrderForm({ orderId: operation.order_id!, file: f }); }} />
          <div className="px-4 sm:px-5 py-3 sm:py-4 border-b border-gray-100 flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
            <h2 className="font-semibold text-gray-800 flex items-center gap-2 text-sm sm:text-base">
              <ShoppingCart size={16} className="text-gray-500 shrink-0" />
              Linked Order
            </h2>
            <div className="flex items-center gap-1.5 sm:gap-2 flex-wrap">
              {operation.order_file_path && (
                <button
                  onClick={() => openPreview({
                    fileName: operation.order_file_name || operation.order_file_path!,
                    filePath: operation.order_file_path!,
                    subfolder: 'orders',
                    label: 'Order document',
                  })}
                  className="flex items-center gap-1 text-xs sm:text-sm text-gray-600 hover:text-gray-800 border border-gray-200 rounded-lg px-2 py-1"
                  title="Quick preview of the order document"
                >
                  <Eye size={13} /> Preview
                </button>
              )}
              <DocumentGenerators orderId={operation.order_id} operationId={operation.id} refreshKey={operation.documents.length} onPreview={openPreview} onChanged={fetchOperation}
                importedPo={operation.documents.find(d => /^From purchase operation /i.test(d.notes || '') && /^purchase order$/i.test(d.category_name || '')) || null} />
              <button
                onClick={() => setOrderForm({ orderId: operation.order_id! })}
                className="flex items-center gap-1 text-xs sm:text-sm text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-2 py-1"
                title="Edit the order here"
              >
                <Edit2 size={13} /> Edit
              </button>
              <button
                onClick={() => updatedOrderRef.current?.click()}
                className="flex items-center gap-1 text-xs sm:text-sm text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-2 py-1"
                title="Upload a new version of the client's order: it is read, you check the changes, and it replaces the attached document (the old one goes to the Archive). You can also drop it on this card."
              >
                <Upload size={13} /> Upload updated order
              </button>
              <button
                onClick={openLinkOrder}
                className="flex items-center gap-1 text-xs sm:text-sm text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-2 py-1"
                title="Link a different order to this operation"
              >
                <Link2 size={13} /> Change
              </button>
              <button
                onClick={handleUnlinkOrder}
                className="flex items-center gap-1 text-xs sm:text-sm text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-2 py-1"
                title="Unlink order from this operation"
              >
                <X size={13} /> Unlink
              </button>
              <button
                onClick={handleDeleteOrder}
                className="flex items-center gap-1 text-xs sm:text-sm text-red-500 hover:text-red-700 border border-red-200 rounded-lg px-2 py-1"
              >
                <Trash2 size={13} /> Delete
              </button>
              <Link to={`/orders/${operation.order_id}`} className="flex items-center gap-1 text-xs sm:text-sm text-primary-600 hover:underline ml-1" title="Go to the order page">
                Open order <ExternalLink size={13} />
              </Link>
            </div>
          </div>

          <div className="px-5 py-4 grid grid-cols-2 md:grid-cols-3 gap-4 text-sm">
            {([
              ['Order #', operation.order_number],
              ['Type', operation.order_type],
              ['Status', operation.order_status?.replace(/_/g, ' ')],
              operation.order_date    ? ['Order Date', formatDate(operation.order_date)] : null,
              operation.destination   ? ['Destination', operation.destination] : null,
              operation.inco_terms    ? ['Inco Terms', operation.inco_terms] : null,
              operation.transport     ? ['Transport', operation.transport] : null,
              operation.delivery_date ? ['Delivery Date', formatDate(operation.delivery_date)] : null,
              operation.payment_terms ? ['Payment Terms', operation.payment_terms] : null,
              operation.order_total !== undefined ? ['Total', formatCurrency(operation.order_total)] : null,
            ] as ([string, string] | null)[]).filter((x): x is [string, string] => Boolean(x)).map(([label, value]) => (
              <div key={label}>
                <p className="text-xs text-gray-500 mb-0.5">{label}</p>
                <p className="font-medium text-gray-900 capitalize">{value || '—'}</p>
              </div>
            ))}
          </div>

          {operation.order_items.length > 0 && (
            <div className="border-t border-gray-100">
              <table className="w-full text-sm">
                <thead className="bg-gray-50">
                  <tr>
                    <th className="text-left px-5 py-2 text-xs font-medium text-gray-500">Product</th>
                    <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Qty</th>
                    <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Unit Price</th>
                    <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Total</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-gray-50">
                  {operation.order_items.map(item => (
                    <tr key={item.id}>
                      <td className="px-5 py-2 text-gray-800">{item.description}</td>
                      <td className="px-4 py-2 text-right text-gray-700">{item.quantity} {item.unit}</td>
                      <td className="px-4 py-2 text-right text-gray-700">{formatCurrency(item.unit_price, item.currency)}</td>
                      <td className="px-4 py-2 text-right font-medium text-gray-900">{formatCurrency(item.total, item.currency)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {operation.order_file_path && (
            <div className="px-5 py-3 border-t border-gray-100 flex items-center gap-3">
              <FileText size={15} className="text-gray-400 flex-shrink-0" />
              <span className="text-sm text-gray-700 flex-1 truncate">{operation.order_file_name}</span>
              <button
                onClick={() => openPreview({ fileName: operation.order_file_name!, filePath: operation.order_file_path!, subfolder: 'orders', label: 'Order document' })}
                className="flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700"
              >
                <Eye size={14} /> View
              </button>
              <button
                onClick={() => downloadFile(operation.order_file_path!, operation.order_file_name!, 'orders')}
                className="flex items-center gap-1 text-sm text-primary-600 hover:text-primary-700"
              >
                <Download size={14} /> Download
              </button>
            </div>
          )}
        </div>
      ) : (
        /* No order linked */
        <div
          onDragOver={e => { e.preventDefault(); setOrderDrag(true); }}
          onDragLeave={() => setOrderDrag(false)}
          onDrop={e => {
            e.preventDefault(); setOrderDrag(false);
            const f = e.dataTransfer.files?.[0];
            if (f) setOrderForm({ file: f });
          }}
          className={`bg-white rounded-xl border-2 border-dashed shadow-sm p-6 flex flex-col sm:flex-row items-center gap-4 transition-colors ${orderDrag ? 'border-primary-400 bg-primary-50' : 'border-gray-300'}`}>
          <input ref={orderFileRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp" className="hidden"
            onChange={e => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setOrderForm({ file: f }); }} />
          <ShoppingCart size={28} className="text-gray-300 flex-shrink-0" />
          <div className="flex-1 text-center sm:text-left">
            <p className="text-sm font-medium text-gray-700">No order linked yet — drop the client's order here</p>
            <p className="text-xs text-gray-500 mt-0.5">It is read automatically and attached to {operation.operation_number}. Or enter it by hand, or link an existing order.</p>
          </div>
          <button
            onClick={() => orderFileRef.current?.click()}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm border border-primary-300 text-primary-700 rounded-lg hover:bg-primary-50 flex-shrink-0"
          >
            <Upload size={14} /> Upload order
          </button>
          <div className="flex gap-2 flex-shrink-0">
            <button
              onClick={() => setOrderForm({})}
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm bg-primary-600 text-white rounded-lg hover:bg-primary-700"
            >
              <Plus size={14} /> New Order
            </button>
            <button
              onClick={() => setLinkInvoiceOpen(true)}
              title="Allocate the order, invoices and wire transfers already in the system"
              className="flex items-center gap-1.5 px-3 py-1.5 text-sm border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50"
            >
              <Link2 size={14} /> Link Existing
            </button>
          </div>
        </div>
      )}

      {/* ── Proforma invoices (before the order) ─────────────────────────────── */}
      <ProformaInvoicesCard operationId={operation.id} hasOrder={!!operation.order_id} refreshKey={operation.documents.length}
        onPreview={openPreview} onChanged={fetchOperation} />

      {/* ── Linked Invoices ─────────────────────────────────────────────────── */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
          <h2 className="font-semibold text-gray-800 flex items-center gap-2">
            <Receipt size={16} className="text-gray-500" />
            Invoices ({operation.invoices.length})
          </h2>
          <div className="flex items-center gap-2">
            <button
              onClick={() => setLinkInvoiceOpen(true)}
              title="Connect an invoice that was recorded without this operation (its wire transfers come along)"
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium border border-gray-300 text-gray-700 rounded-lg hover:bg-gray-50"
            >
              <Link2 size={13} /> Link existing invoice
            </button>
            <button
              onClick={() => setInvoiceForm({})}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary-600 text-white rounded-lg hover:bg-primary-700"
            >
              <Plus size={13} /> New Invoice
            </button>
          </div>
        </div>

        {operation.invoices.length === 0 ? (
          <div className="px-5 py-8 text-center text-gray-400 text-sm">
            No invoices yet.{' '}
            <button
              onClick={() => setInvoiceForm({})}
              className="text-primary-600 hover:underline"
            >
              Create one
            </button>
            {' '}or{' '}
            <button onClick={() => setLinkInvoiceOpen(true)} className="text-primary-600 hover:underline">
              link an existing invoice
            </button>
          </div>
        ) : (
          <table className="w-full text-sm">
            <thead className="bg-gray-50">
              <tr>
                <th className="text-left px-5 py-2 text-xs font-medium text-gray-500">Invoice #</th>
                <th className="text-left px-4 py-2 text-xs font-medium text-gray-500">Party</th>
                <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Amount</th>
                <th className="text-left px-4 py-2 text-xs font-medium text-gray-500">Status</th>
                <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {operation.invoices.map(inv => {
                // Allow attaching a wire to sent/overdue invoices, and to already-paid invoices
                // too — an invoice is sometimes settled with several wire transfers.
                const canUploadWire = inv.status === 'sent' || inv.status === 'overdue' || inv.status === 'paid';
                const isWireOpen = wireUploadInvoiceId === inv.id;
                return [
                <tr key={inv.id} className="hover:bg-gray-50">
                  <td className="px-5 py-2.5 font-medium text-primary-700">{inv.invoice_number}</td>
                  <td className="px-4 py-2.5 text-gray-700">{inv.customer_name || inv.supplier_name || '—'}</td>
                  <td className="px-4 py-2.5 text-right font-medium text-gray-900">
                    {formatCurrency(inv.amount, inv.currency)}
                    {inv.outstanding ? (
                      <div className="mt-0.5 flex flex-wrap justify-end gap-1">
                        <OutstandingBadge outstanding={inv.outstanding} currency={inv.currency} />
                        <SettleButton invoiceId={inv.id} outstanding={inv.outstanding} currency={inv.currency} invoiceNumber={inv.invoice_number} amount={inv.amount} paid={(inv as any).paid_amount} onDone={fetchOperation} />
                      </div>
                    ) : null}
                  </td>
                  <td className="px-4 py-2.5">
                    <span className={`inline-flex px-2 py-0.5 rounded-full text-xs font-medium ${INVOICE_STATUS_COLORS[inv.status] || 'bg-gray-100 text-gray-700'}`}>
                      {inv.status}
                    </span>
                  </td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center justify-end gap-2">
                      {canUploadWire && (
                        <button
                          onClick={() => { setWireUploadInvoiceId(isWireOpen ? null : inv.id); setWireBankRef(''); setWirePaymentDate(todayISO()); }}
                          className={`flex items-center gap-1 text-xs font-medium rounded-lg px-2 py-1 transition-colors ${isWireOpen ? 'bg-primary-100 text-primary-700' : 'text-green-600 hover:bg-green-50 border border-green-200'}`}
                        >
                          <Landmark size={12} /> {isWireOpen ? 'Cancel' : inv.status === 'paid' ? 'Add Payment' : 'Payment'}
                        </button>
                      )}
                      {inv.file_path && (
                        <>
                          <button
                            onClick={() => openPreview({ fileName: inv.file_name!, filePath: inv.file_path!, subfolder: 'invoices', label: inv.invoice_number })}
                            className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700"
                          >
                            <Eye size={13} /> View
                          </button>
                          <button
                            onClick={() => downloadFile(inv.file_path!, inv.file_name!, 'invoices')}
                            className="p-0.5 text-xs text-gray-400 hover:text-gray-600"
                          >
                            <Download size={13} />
                          </button>
                        </>
                      )}
                      <button
                        onClick={() => setInvoiceForm({ invoiceId: inv.id })}
                        className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700"
                      >
                        <Edit2 size={13} /> Edit
                      </button>
                      <button
                        onClick={() => handleUnlinkInvoice(inv.id, inv.invoice_number)}
                        title="Unlink from this operation (the invoice is kept)"
                        className="flex items-center gap-1 text-xs text-gray-400 hover:text-gray-700"
                      >
                        <Unlink size={13} />
                      </button>
                      <button
                        onClick={() => handleDeleteInvoice(inv.id, inv.invoice_number)}
                        className="flex items-center gap-1 text-xs text-red-400 hover:text-red-600"
                      >
                        <Trash2 size={13} />
                      </button>
                      <Link to={`/invoices/${inv.id}`} className="flex items-center gap-1 text-xs text-primary-600 hover:underline">
                        Open <ExternalLink size={11} />
                      </Link>
                    </div>
                  </td>
                </tr>,
                isWireOpen && (
                  <tr key={`wire-${inv.id}`}>
                    <td colSpan={5} className="bg-green-50/50 border-t border-green-100 px-5 py-3">
                      <div className="flex flex-wrap items-end gap-3">
                        <div>
                          <label className="block text-[11px] font-medium text-gray-500 mb-0.5">Payment Date</label>
                          <input type="date" value={wirePaymentDate}
                            onChange={e => setWirePaymentDate(e.target.value)}
                            className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm" />
                        </div>
                        <div>
                          <label className="block text-[11px] font-medium text-gray-500 mb-0.5">Bank Reference</label>
                          <input type="text" value={wireBankRef}
                            onChange={e => setWireBankRef(e.target.value)}
                            placeholder="Optional"
                            className="border border-gray-300 rounded-lg px-2.5 py-1.5 text-sm w-40" />
                        </div>
                        <div>
                          <input ref={wireFileRef} type="file" accept=".pdf,.jpg,.jpeg,.png,.webp"
                            className="hidden"
                            onChange={e => { const f = e.target.files?.[0]; if (f) handleWireUpload(inv.id, f); e.target.value = ''; }} />
                          <button
                            onClick={() => wireFileRef.current?.click()}
                            disabled={wireUploading}
                            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-medium bg-green-600 text-white rounded-lg hover:bg-green-700 disabled:opacity-50"
                          >
                            {wireUploading ? <Loader2 size={14} className="animate-spin" /> : <Upload size={14} />}
                            {wireUploading ? (wireUploadStatus || 'Processing...') : 'Upload Wire Transfer'}
                          </button>
                        </div>
                      </div>
                    </td>
                  </tr>
                ),
                ];
              })}
            </tbody>
          </table>
        )}
      </div>

      {/* ── Wire Transfers ──────────────────────────────────────────────────── */}
      {operation.wire_transfers?.length > 0 && (
        <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
          <div className="px-5 py-4 border-b border-gray-100">
            <h2 className="font-semibold text-gray-800 flex items-center gap-2">
              <Landmark size={16} className="text-gray-500" />
              Wire Transfers ({operation.wire_transfers.length})
            </h2>
          </div>
          <table className="w-full text-sm">
            <thead className="bg-gray-50">
              <tr>
                <th className="text-left px-5 py-2 text-xs font-medium text-gray-500">Invoice</th>
                <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Amount</th>
                <th className="text-left px-4 py-2 text-xs font-medium text-gray-500">Date</th>
                <th className="text-left px-4 py-2 text-xs font-medium text-gray-500">Reference</th>
                <th className="text-right px-4 py-2 text-xs font-medium text-gray-500">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {operation.wire_transfers.map(wt => (
                <tr key={wt.id} className="hover:bg-gray-50">
                  <td className="px-5 py-2.5 font-medium text-primary-700">
                    {wt.invoice_number}
                    <div className="font-normal"><WireSplitNote wire={wt} onSplit={() => setSplitWire({ invoiceId: wt.invoice_id, wireId: wt.id })} /></div>
                  </td>
                  <td className="px-4 py-2.5 text-right font-medium text-gray-900">
                    {(() => {
                      const cur = (wt.currency || operation.invoices.find(i => i.id === wt.invoice_id)?.currency || 'USD').toUpperCase();
                      const fmt = (n: number) => Number(n).toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
                      return (
                        <>
                          {cur === 'EUR' ? `€${fmt(wt.amount)}` : `${fmt(wt.amount)} ${cur}`}
                          {cur !== 'EUR' && wt.eur_amount != null && <div className="text-[11px] font-normal text-gray-500">≈ €{fmt(wt.eur_amount)}</div>}
                        </>
                      );
                    })()}
                  </td>
                  <td className="px-4 py-2.5 text-gray-700">{formatDate(wt.transfer_date)}</td>
                  <td className="px-4 py-2.5 text-gray-500">{wt.bank_reference || '—'}</td>
                  <td className="px-4 py-2.5">
                    <div className="flex items-center justify-end gap-2">
                      {wt.file_path && (
                        <>
                          <button
                            onClick={() => openPreview({ fileName: wt.file_name!, filePath: wt.file_path!, subfolder: 'wire-transfers', label: `Wire Transfer - ${wt.invoice_number}` })}
                            className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700"
                          >
                            <Eye size={13} /> View
                          </button>
                          <button
                            onClick={() => downloadFile(wt.file_path!, wt.file_name!, 'wire-transfers')}
                            className="p-0.5 text-xs text-gray-400 hover:text-gray-600"
                          >
                            <Download size={13} />
                          </button>
                        </>
                      )}
                      <button
                        onClick={() => setEditWire(wt)}
                        className="p-0.5 text-xs text-gray-400 hover:text-primary-600"
                        title="Correct amount / currency / date"
                      >
                        <Pencil size={13} />
                      </button>
                      <button
                        onClick={() => setSplitWire({ invoiceId: wt.invoice_id, wireId: wt.id })}
                        className="p-0.5 text-xs text-gray-400 hover:text-purple-600"
                        title="This payment also pays other invoices — split it"
                      >
                        <Link2 size={13} />
                      </button>
                      <button
                        onClick={() => handleDeleteWire(wt.invoice_id, wt.id)}
                        className="p-0.5 text-xs text-gray-400 hover:text-red-600"
                        title="Remove wire transfer"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <WireEditModal
            wire={editWire}
            fallbackCurrency={editWire ? operation.invoices.find(i => i.id === editWire.invoice_id)?.currency : null}
            onClose={() => setEditWire(null)}
            onSaved={fetchOperation}
          />
        </div>
      )}
      <WireSplitModal target={splitWire} onClose={() => setSplitWire(null)} onSaved={fetchOperation} />

      {/* ── Shipping documents checklist ───────────────────────────────────── */}
      <RequiredDocuments
        onDeclarationDeleted={fetchOperation}
        owner={{ kind: 'operation', id: operation.id }}
        onFiled={fetchOperation}
        onOpenFile={openPreview}
        onEditText={docId => setTextDocId(docId)}
        declarations={declarations}
        documents={operation.documents}
        categories={categories}
        onUpload={uploadToCategory}
        onPreview={(doc, label) => openPreview({ fileName: doc.file_name, filePath: doc.file_path, subfolder: 'operation-docs', label })}
      />

      {/* ── Documents ──────────────────────────────────────────────────────── */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
        <div className="px-5 py-4 border-b border-gray-100 flex items-center justify-between">
          <h2 className="font-semibold text-gray-800 flex items-center gap-2">
            <FileText size={16} className="text-gray-500" />
            Documents ({operation.documents.length})
          </h2>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setShowSend(true)}
              disabled={operation.documents.length === 0}
              title="Email the documents as attachments"
              className="flex items-center gap-1 text-xs text-white bg-primary-600 hover:bg-primary-700 rounded-lg px-2 py-1 disabled:opacity-50"
            >
              <Send size={12} /> Send documents
            </button>
            <button
              type="button"
              onClick={() => setShowLibrary(true)}
              title="Add MSDS / product specification sheets / declarations / COAs from Inventory → Documents"
              className="flex items-center gap-1 text-xs text-primary-600 hover:text-primary-700 border border-primary-200 bg-primary-50 rounded-lg px-2 py-1"
            >
              <Library size={12} /> Add from library
            </button>
            <button
              type="button"
              onClick={() => setShowPurchaseDocs(true)}
              title="Copy documents of a purchase operation (PO) into this operation"
              className="flex items-center gap-1 text-xs text-primary-600 hover:text-primary-700 border border-primary-200 bg-primary-50 rounded-lg px-2 py-1"
            >
              <ShoppingCart size={12} /> From purchase operation
            </button>
            <button
              type="button"
              onClick={() => setShowAddCat(v => !v)}
              className="flex items-center gap-1 text-xs text-gray-500 hover:text-gray-700 border border-gray-200 rounded-lg px-2 py-1"
            >
              <Plus size={12} /> Add category
            </button>
          </div>
        </div>

        <SendDocumentsModal
          open={showSend}
          onClose={() => setShowSend(false)}
          endpoint={`/operations/${operation.id}/documents/email`}
          reference={operation.operation_number}
          partyName={operation.customer_name || ''}
          documents={sortedDocs}
          defaultNumbered
          missingRequired={missingRequired(operation.documents)}
        />

        <AddFromLibraryModal
          open={showLibrary}
          onClose={() => setShowLibrary(false)}
          owner={{ kind: 'operation', id: operation.id }}
          existingNames={operation.documents.map(d => d.file_name)}
          onAdded={fetchOperation}
        />

        {checklistSuggest.modal}

        <PurchaseDocumentPickerModal
          open={showPurchaseDocs}
          owner={{ kind: 'operation', id: operation.id }}
          categories={categories}
          existing={operation.documents}
          onClose={() => setShowPurchaseDocs(false)}
          onFiled={fetchOperation}
          onPreview={openPreview}
        />

        {showAddCat && (
          <form onSubmit={handleAddCategory} className="px-5 py-3 bg-gray-50 border-b border-gray-200 flex gap-2 items-center">
            <input
              value={newCatName}
              onChange={e => setNewCatName(e.target.value)}
              placeholder="New category name…"
              className="flex-1 border border-gray-300 rounded-lg px-3 py-1.5 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
              autoFocus
            />
            <button type="submit" disabled={addingCat || !newCatName.trim()}
              className="px-3 py-1.5 bg-gray-800 text-white text-sm rounded-lg hover:bg-gray-700 disabled:opacity-50">
              {addingCat ? 'Adding…' : 'Add'}
            </button>
            <button type="button" onClick={() => setShowAddCat(false)} className="p-1.5 text-gray-400 hover:text-gray-600">
              <X size={16} />
            </button>
          </form>
        )}

        <div
          ref={dropZoneRef}
          onDragOver={handleDragOver}
          onDragLeave={handleDragLeave}
          onDrop={handleDrop}
          className={`mx-5 my-4 border-2 border-dashed rounded-xl flex flex-col items-center justify-center gap-2 py-6 cursor-pointer transition-colors ${
            isDragging ? 'border-primary-400 bg-primary-50' : 'border-gray-200 hover:border-gray-300 bg-gray-50 hover:bg-gray-100'
          }`}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload size={22} className={isDragging ? 'text-primary-500' : 'text-gray-400'} />
          <p className="text-sm font-medium text-gray-600">
            {isDragging ? 'Drop files here' : 'Drag & drop files here, or click to browse'}
          </p>
          <p className="text-xs text-gray-400">PDF, images, Word, Excel, CSV, text · max 10 MB each</p>
          <input ref={fileInputRef} type="file" accept={ACCEPTED_EXTS} multiple className="hidden" onChange={handleFileInputChange} />
        </div>

        {pendingUploads.length > 0 && (
          <div className="px-5 pb-4 space-y-2">
            <div className="flex items-center justify-between mb-1">
              <p className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Upload queue</p>
              <div className="flex gap-2">
                <button type="button" onClick={() => setPendingUploads([])} className="text-xs text-gray-400 hover:text-gray-600">Clear all</button>
                {pendingCount > 0 && (
                  <button type="button" onClick={handleUploadAll} disabled={uploadingAll}
                    className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium bg-primary-600 text-white rounded-lg hover:bg-primary-700 disabled:opacity-60">
                    {uploadingAll ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
                    Upload {pendingCount} file{pendingCount !== 1 ? 's' : ''}
                  </button>
                )}
              </div>
            </div>
            {pendingUploads.map(p => (
              <div key={p.id} className="border border-gray-200 rounded-lg px-3 py-2.5 bg-white space-y-2">
                <div className="flex items-center gap-2">
                  {p.status === 'done'      && <CheckCircle size={15} className="text-green-500 flex-shrink-0" />}
                  {p.status === 'error'     && <AlertCircle size={15} className="text-red-500 flex-shrink-0" />}
                  {p.status === 'uploading' && <Loader2 size={15} className="text-primary-500 animate-spin flex-shrink-0" />}
                  {p.status === 'pending'   && <FileText size={15} className="text-gray-400 flex-shrink-0" />}
                  <span className="text-sm text-gray-800 truncate flex-1">{p.file.name}</span>
                  <span className="text-xs text-gray-400 flex-shrink-0">{(p.file.size / 1024).toFixed(0)} KB</span>
                  {p.status !== 'uploading' && (
                    <button onClick={() => removePending(p.id)} className="p-0.5 text-gray-300 hover:text-gray-500">
                      <X size={14} />
                    </button>
                  )}
                </div>
                {p.status === 'uploading' && (
                  <div className="w-full bg-gray-200 rounded-full h-1.5">
                    <div className="bg-primary-500 h-1.5 rounded-full transition-all duration-200" style={{ width: `${p.progress}%` }} />
                  </div>
                )}
                {p.status === 'error' && p.error && <p className="text-xs text-red-600">{p.error}</p>}
                {(p.status === 'pending' || p.status === 'error') && (
                  <div className="flex gap-2">
                    <select
                      value={p.categoryId}
                      onChange={e => updatePending(p.id, { categoryId: e.target.value })}
                      className="flex-1 border border-gray-300 rounded-md px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-primary-500"
                    >
                      <option value="">Select category *</option>
                      {categories.map(c => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                    <input
                      value={p.notes}
                      onChange={e => updatePending(p.id, { notes: e.target.value })}
                      placeholder="Notes (optional)"
                      className="flex-1 border border-gray-300 rounded-md px-2 py-1 text-xs focus:outline-none focus:ring-2 focus:ring-primary-500"
                    />
                  </div>
                )}
                {p.status === 'done' && <p className="text-xs text-green-600 font-medium">Uploaded successfully</p>}
              </div>
            ))}
          </div>
        )}

        {(operation.generated_drafts?.length ?? 0) > 0 && (
          <ul className="divide-y divide-gray-100 border-b border-gray-100 bg-amber-50/40">
            {operation.generated_drafts!.map(d => (
              <li key={`${d.kind}-${d.id}`} className="flex items-center gap-3 px-5 py-2.5">
                <span className="w-7 flex-shrink-0 text-center text-[10px] text-amber-700" title="Saved as draft — not generated yet">draft</span>
                <FileText size={18} className="text-amber-400 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800 truncate">{d.label}{d.number ? ` ${d.number}` : ''}</p>
                  <div className="flex items-center gap-2 mt-0.5">
                    <span className="text-xs bg-amber-100 text-amber-800 px-1.5 py-0.5 rounded font-medium">Draft — no PDF yet</span>
                    <span className="text-xs text-gray-500">Confirm &amp; generate it to file the PDF here</span>
                    {d.updated_at && <span className="text-xs text-gray-400">{formatDate(d.updated_at)}</span>}
                  </div>
                </div>
                <button onClick={() => navigate(d.path)}
                  className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium text-primary-700 border border-primary-200 hover:bg-primary-50"
                  title="Open the draft to finish and generate it">
                  <Edit2 size={13} /> Open draft
                </button>
              </li>
            ))}
          </ul>
        )}
        {operation.documents.length === 0 && pendingUploads.length === 0 ? (
          <div className="text-center pb-8 pt-2 text-gray-400 text-sm">
            No documents yet — drag files above or click to upload.
          </div>
        ) : operation.documents.length > 0 ? (
          <ul className="divide-y divide-gray-100">
            {sortedDocs.map(doc => (
              <li key={doc.id} className="flex items-center gap-3 px-5 py-3 hover:bg-gray-50">
                {docNumbers.has(doc.id) ? (
                  <span className="w-7 flex-shrink-0 text-center text-xs font-semibold text-primary-700 bg-primary-50 rounded py-0.5" title="Order in the Send documents email">
                    {docNumbers.get(doc.id)}
                  </span>
                ) : (
                  <span className="w-7 flex-shrink-0 text-center text-[10px] text-gray-400" title="Draft — not sent by default">draft</span>
                )}
                <FileText size={18} className="text-gray-400 flex-shrink-0" />
                <div className="flex-1 min-w-0">
                  <p className="text-sm font-medium text-gray-800 truncate">{doc.file_name}</p>
                  <div className="flex items-center gap-2 mt-0.5">
                    {doc.category_name && (
                      <span className="text-xs bg-indigo-100 text-indigo-700 px-1.5 py-0.5 rounded font-medium">{doc.category_name}</span>
                    )}
                    {doc.notes && <span className="text-xs text-gray-500 truncate">{doc.notes}</span>}
                    <span className="text-xs text-gray-400">{formatDate(doc.created_at) || '-'}</span>
                  </div>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  <button onClick={() => openPreview({ fileName: doc.file_name, filePath: doc.file_path, subfolder: 'operation-docs', label: doc.category_name || undefined })}
                    className="p-1.5 rounded-lg hover:bg-gray-200 text-gray-500 hover:text-gray-700" title="Preview">
                    <Eye size={15} />
                  </button>
                  <button onClick={() => downloadFile(doc.file_path, doc.file_name)}
                    className="p-1.5 rounded-lg hover:bg-gray-200 text-gray-500 hover:text-gray-700" title="Download">
                    <Download size={15} />
                  </button>
                  {/\.docx$/i.test(doc.file_name) && (
                    <button onClick={() => setTextDocId(doc.id)}
                      className="p-1.5 rounded-lg hover:bg-gray-200 text-gray-500 hover:text-primary-600" title="Edit the text of this Word document">
                      <Type size={15} />
                    </button>
                  )}
                  <button onClick={() => setEditDoc(doc)}
                    className="p-1.5 rounded-lg hover:bg-gray-200 text-gray-500 hover:text-primary-600" title="Edit name, category, notes or file">
                    <Edit2 size={15} />
                  </button>
                  <button onClick={() => setCompareDocId(doc.id)} disabled={operation.documents.length < 2}
                    className="flex items-center gap-1 px-2 py-1 rounded-lg text-xs font-medium text-gray-600 border border-gray-200 hover:bg-gray-100 disabled:opacity-40 disabled:cursor-not-allowed"
                    title={operation.documents.length < 2 ? 'Add another document to compare with' : 'Compare with another document of this operation'}>
                    <Columns2 size={13} /> Compare with
                  </button>
                  <button onClick={() => handleDeleteDoc(doc.id)}
                    className="p-1.5 rounded-lg hover:bg-red-100 text-gray-400 hover:text-red-600" title="Delete">
                    <Trash2 size={15} />
                  </button>
                </div>
              </li>
            ))}
          </ul>
        ) : null}
      </div>

      <DocxTextEditModal endpoint={textDocId !== null ? `/operations/${operation.id}/documents/${textDocId}/text` : null}
        title="Edit document text" note="Only this operation's copy changes — the library stays as it is."
        onClose={() => setTextDocId(null)} onSaved={fetchOperation} />
      <OperationDocumentEditModal doc={editDoc} apiBase={`/operations/${operation.id}`} categories={categories}
        onClose={() => setEditDoc(null)} onSaved={fetchOperation} />
      {compareDocId !== null && (
        <DocumentCompareModal docs={operation.documents} initialLeft={compareDocId} onClose={() => setCompareDocId(null)} />
      )}

      {/* ── Preview Modal ──────────────────────────────────────────────────── */}
      {previewItem && (
        <FilePreviewModal
          fileName={previewItem.fileName}
          url={previewUrl}
          loading={previewLoading}
          label={previewItem.label}
          onClose={closePreview}
          onDownload={() => downloadFile(previewItem.filePath, previewItem.fileName, previewItem.subfolder)}
        />
      )}

      {/* ── Ship Modal ─────────────────────────────────────────────────────── */}
      {showShipModal && operation && (
        <ShipOperationModal operation={operation} onClose={() => setShowShipModal(false)}
          onShipped={() => { setShowShipModal(false); fetchOperation(); }} />
      )}

      {/* ── Order form (edit / new) ────────────────────────────────────────── */}
      {orderForm && (
        <Modal open onClose={() => setOrderForm(null)} size="xl" closeOnBackdrop={false}
          title={orderForm.orderId ? `${orderForm.file ? 'Updated order' : 'Edit Order'} ${operation.order_number || ''}` : `New Order for ${operation.operation_number}`}>
          <OrderFormPage embedded orderId={orderForm.orderId ?? null} operationNumber={operation.operation_number}
            operationId={operation.id} initialFile={orderForm.file ?? null}
            party={operation.customer_id ? { type: 'customer', id: operation.customer_id }
              : operation.supplier_id ? { type: 'supplier', id: operation.supplier_id } : null}
            onCancel={() => setOrderForm(null)}
            onDone={async saved => {
              // A new order is linked to this operation if the save didn't already do it
              if (!orderForm.orderId && saved?.id && saved.operation_id !== operation.id) {
                try { await api.put(`/operations/${id}`, { order_id: saved.id }); } catch { /* shown as not linked */ }
              }
              setOrderForm(null);
              fetchOperation();
            }} />
        </Modal>
      )}

      {/* ── Invoice form (upload / edit) ───────────────────────────────────── */}
      {linkInvoiceOpen && (
        <AllocateRecordsModal operationId={operation.id} operationNumber={operation.operation_number}
          onClose={() => setLinkInvoiceOpen(false)}
          onDone={() => { setLinkInvoiceOpen(false); fetchOperation(); }} />
      )}

      {invoiceForm && (
        <Modal open onClose={() => setInvoiceForm(null)} size="xl" closeOnBackdrop={false}
          title={invoiceForm.invoiceId ? 'Edit Invoice' : `New Invoice for ${operation.operation_number}`}>
          <InvoiceFormPage embedded invoiceId={invoiceForm.invoiceId ?? null} operationId={operation.id}
            onCancel={() => setInvoiceForm(null)}
            onDone={() => { setInvoiceForm(null); fetchOperation(); }} />
        </Modal>
      )}

      {/* ── Link Order Modal ───────────────────────────────────────────────── */}
      {showLinkOrder && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60" onClick={() => setShowLinkOrder(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg mx-4 overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-4 border-b border-gray-200">
              <h3 className="font-semibold text-gray-900 flex items-center gap-2">
                <Link2 size={16} className="text-primary-600" /> {operation.order_id ? 'Change Linked Order' : 'Link Existing Order'}
              </h3>
              <button onClick={() => setShowLinkOrder(false)} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500">
                <X size={18} />
              </button>
            </div>
            <div className="px-5 pt-4 pb-2">
              <div className="relative">
                <Search size={15} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                <input
                  className="w-full pl-9 pr-3 py-2 border border-gray-300 rounded-lg text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                  placeholder="Search by order #, customer, supplier..."
                  value={orderSearch}
                  onChange={e => handleOrderSearch(e.target.value)}
                  autoFocus
                />
              </div>
            </div>
            <div className="overflow-y-auto" style={{ maxHeight: '340px' }}>
              {loadingOrders ? (
                <div className="flex justify-center py-8">
                  <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" />
                </div>
              ) : availableOrders.length === 0 ? (
                <p className="text-center text-gray-400 py-8 text-sm">No orders found</p>
              ) : (
                <ul className="divide-y divide-gray-100 px-2 py-2">
                  {availableOrders.map(order => (
                    <li key={order.id}>
                      <button
                        onClick={() => handleLinkOrder(order.id)}
                        disabled={linkingOrder}
                        className="w-full text-left px-3 py-3 rounded-lg hover:bg-gray-50 flex items-center justify-between gap-4 disabled:opacity-60"
                      >
                        <div>
                          <p className="font-medium text-gray-900 text-sm">{order.order_number}</p>
                          <p className="text-xs text-gray-500">{order.customer_name || order.supplier_name || '—'}</p>
                        </div>
                        <div className="text-right flex-shrink-0">
                          <p className="text-xs text-gray-500">{formatDate(order.order_date) || '—'}</p>
                          <span className="text-xs bg-gray-100 text-gray-600 px-1.5 py-0.5 rounded capitalize">{order.status?.replace(/_/g, ' ')}</span>
                        </div>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
