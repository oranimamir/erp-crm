import { useState, useEffect, useRef, useCallback } from 'react';
import { useParams, useSearchParams, useNavigate, Link } from 'react-router-dom';
import api from '../lib/api';
import { acceptPlaceholderOnTab } from '../lib/placeholderTab';
import CompareButtons from '../components/CompareButtons';
import LotFields, { lotFieldsFor, lotsOf } from '../components/LotFields';
import { useCompanyEntities } from '../lib/useCompanyEntities';
import { useToast } from '../contexts/ToastContext';
import Button from '../components/ui/Button';
import EntityConfirmStep from '../components/EntityConfirmStep';
import InvoiceLayoutEditor from '../components/InvoiceLayoutEditor';
import { withDefaults, type InvoiceLayout } from '../lib/invoiceLayout';
import {
  ArrowLeft, Plus, Trash2, Loader2, Eye, X, FileDown, Mail,
  CheckCircle, FileText, RefreshCw, User, Package, Truck, Factory,
  LayoutTemplate, ChevronDown, ChevronRight, Save, Building2,
} from 'lucide-react';
import { todayISO } from '../lib/dates';

// ── Types ─────────────────────────────────────────────────────────────────

interface InvLine {
  line: number;
  reference: string;
  commercial_name: string;
  packaging: string;
  quantity: string;
  quantity_unit: string;
  unit_price: string;
  currency: string;
  hs_code: string;
  description: string;
  /** The line's lot numbers — one or more, printed under each other. */
  lots: string[];
  note: string;
}

interface InvData {
  doc_number: string;
  doc_date: string;
  sq_number: string;
  our_ref: string;
  po_number: string;
  operation_number: string;
  client_code: string;
  attention: string;
  client_name: string;
  billing_address: string;
  client_contact: string;
  client_phone: string;
  tax_id: string;
  eori: string;
  contact_email: string;
  items: InvLine[];
  product_reference: string;
  delivery: string;
  delivery_address: string;
  delivery_contact: string;
  delivery_date_text: string;
  payment_terms: string;
  incoterm: string;
  remarks: string;
  /** What the invoice covers, printed above the lines */
  invoice_description: string;
  notes: string;
  freight: string;
  vat: string;
  insurance: string;
  manufacturer: string;
  country_of_origin: string;
  terms: string;
  /** The saved shape of this document — edited through InvoiceLayoutEditor. */
  layout?: Partial<InvoiceLayout>;
  [key: string]: unknown; // issuer + bank constants ride along untouched
}

interface InvoiceRecord {
  id: number;
  invoice_number: string;
  order_id: number | null;
  nco_id?: number | null;
  /** A technology operation's invoice (TI…). */
  to_id?: number | null;
  operation_id: number | null;
  file_name: string | null;
  sent_to: string | null;
  sent_at: string | null;
  /** 'draft' = saved form only; 'final' = generated and filed. */
  status?: 'draft' | 'final';
  data: Partial<InvData>;
  /** Edits saved as a draft on top of the generated document. */
  draft?: Partial<InvData> | null;
}

const UNITS = ['KG', 'TONS', 'MT', 'LBS', 'L', 'PAIL', 'DRUM', 'IBC'];
const CURRENCIES = ['EUR', 'USD', 'GBP'];

const FORM_KEYS = [
  'doc_number', 'doc_date', 'sq_number', 'our_ref', 'po_number', 'operation_number',
  'client_code', 'attention', 'product_reference', 'client_name', 'billing_address',
  'client_contact', 'client_phone', 'tax_id', 'eori', 'contact_email', 'delivery', 'delivery_address',
  'delivery_contact', 'delivery_date_text', 'payment_terms', 'incoterm', 'remarks', 'invoice_description',
  'notes', 'freight', 'vat', 'insurance', 'manufacturer', 'country_of_origin', 'terms',
] as const;

const emptyLine = (n: number): InvLine => ({
  line: n, reference: '', commercial_name: '', packaging: '',
  quantity: '', quantity_unit: 'KG', unit_price: '', currency: 'EUR',
  hs_code: '', description: '', lots: [''], note: '',
});

const blankData = (): InvData => ({
  doc_number: '', doc_date: todayISO(),
  sq_number: '', our_ref: '', po_number: '', operation_number: '',
  client_code: '', attention: '', product_reference: '',
  client_name: '', billing_address: '',
  client_contact: '', client_phone: '', tax_id: '', eori: '', contact_email: '',
  items: [emptyLine(1)],
  delivery: '', delivery_address: '', delivery_contact: '', delivery_date_text: '',
  payment_terms: '', incoterm: '', remarks: '', invoice_description: '', notes: '',
  freight: '0', vat: '0', insurance: '0',
  manufacturer: '', country_of_origin: '', terms: '',
});

function toFormData(raw: any, blankUnit = false): InvData {
  const merged: any = { ...blankData(), ...(raw || {}) };
  for (const key of FORM_KEYS) {
    merged[key] = merged[key] == null ? (blankData() as any)[key] : String(merged[key]);
  }
  const items = Array.isArray(raw?.items) && raw.items.length ? raw.items : [emptyLine(1)];
  merged.items = items.map((item: any, index: number) => ({
    ...emptyLine(index + 1),
    line: item?.line ?? index + 1,
    reference: item?.reference ?? '',
    commercial_name: item?.commercial_name ?? '',
    packaging: item?.packaging ?? '',
    quantity: item?.quantity == null ? '' : String(item.quantity),
    quantity_unit: item?.quantity_unit || (blankUnit ? '' : 'KG'),
    unit_price: item?.unit_price == null ? '' : String(item.unit_price),
    currency: item?.currency || 'EUR',
    hs_code: item?.hs_code ?? '',
    description: item?.description ?? '',
    lots: lotsOf(item),
    note: item?.note ?? '',
  }));
  return merged as InvData;
}

/** Origin is opt-in, so strip it unless the user asked for it. */
function toPayload(form: InvData, includeOrigin: boolean, layout: InvoiceLayout) {
  return {
    ...form,
    layout,
    freight: Number(form.freight) || 0,
    vat: Number(form.vat) || 0,
    insurance: Number(form.insurance) || 0,
    manufacturer: includeOrigin ? form.manufacturer : '',
    country_of_origin: includeOrigin ? form.country_of_origin : '',
    items: form.items.map((item, index) => ({
      ...item,
      ...lotFieldsFor(item.lots),
      line: index + 1,
      quantity: item.quantity === '' ? 0 : Number(item.quantity),
      unit_price: item.unit_price === '' ? 0 : Number(item.unit_price),
    })),
  };
}

const lineTotal = (item: InvLine) => (Number(item.quantity) || 0) * (Number(item.unit_price) || 0);
const money = (n: number) => n.toLocaleString('en-US', { maximumFractionDigits: 2 });

// ── Field primitives ──────────────────────────────────────────────────────

const inputCls =
  'block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 shadow-sm transition-colors focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500';

function Field({ label, value, onChange, placeholder, type = 'text', className = '' }: {
  label: string; value: string; onChange: (v: string) => void;
  placeholder?: string; type?: string; className?: string;
}) {
  return (
    <div className={`space-y-1 ${className}`}>
      <label className="block text-xs font-medium text-gray-500">{label}</label>
      <input type={type} step={type === 'number' ? 'any' : undefined} value={value} placeholder={placeholder}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => acceptPlaceholderOnTab(e, value, placeholder, onChange)} className={inputCls} />
    </div>
  );
}

function AreaField({ label, value, onChange, placeholder, rows = 2, className = '' }: {
  label: string; value: string; onChange: (v: string) => void;
  placeholder?: string; rows?: number; className?: string;
}) {
  return (
    <div className={`space-y-1 ${className}`}>
      <label className="block text-xs font-medium text-gray-500">{label}</label>
      <textarea value={value} rows={rows} placeholder={placeholder}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => acceptPlaceholderOnTab(e, value, placeholder, onChange)} className={inputCls} />
    </div>
  );
}

function Section({ icon, title, children, action }: {
  icon: React.ReactNode; title: string; children: React.ReactNode; action?: React.ReactNode;
}) {
  return (
    <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
      <div className="px-5 py-3.5 border-b border-gray-100 flex items-center gap-2">
        <span className="text-gray-400">{icon}</span>
        <h2 className="font-semibold text-gray-800 text-sm flex-1">{title}</h2>
        {action}
      </div>
      <div className="p-5">{children}</div>
    </div>
  );
}

// ── Page ──────────────────────────────────────────────────────────────────

/** The rows of a technology invoice (server `INVOICE_CATEGORIES`). */
const TECH_ROWS = ['Employees', 'Expenses and admin', 'Consumables', 'Logistics', 'Other'];

export default function InvoiceDocumentPage() {
  const { id } = useParams<{ id: string }>();
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const { addToast } = useToast();

  const orderIdParam = params.get('order_id');
  // A samples NCO stands in for the order
  const ncoIdParam = params.get('nco_id');
  // A technology operation: the invoice bills its expenses (TI… series)
  const toIdParam = params.get('to_id');
  const expenseIdsParam = params.get('expense_ids');
  const operationIdParam = params.get('operation_id');

  const [loading, setLoading] = useState(true);
  const [form, setForm] = useState<InvData>(blankData());
  const [record, setRecord] = useState<InvoiceRecord | null>(null);
  const [packingListId, setPackingListId] = useState<number | null>(null);
  const [orderId, setOrderId] = useState<number | null>(orderIdParam ? Number(orderIdParam) : null);
  const [ncoId, setNcoId] = useState<number | null>(ncoIdParam ? Number(ncoIdParam) : null);
  const [toId, setToId] = useState<number | null>(toIdParam ? Number(toIdParam) : null);
  const isTech = !!(toIdParam || toId);
  /** What the draft is prepared from: the technology operation, the NCO, else the order. */
  const sourceParams = () => (toIdParam || toId)
    ? { to_id: toIdParam || toId, ...(expenseIdsParam ? { expense_ids: expenseIdsParam } : {}), ...(params.get('group') ? { group: params.get('group') } : {}) }
    : (ncoIdParam || ncoId) ? { nco_id: ncoIdParam || ncoId } : { order_id: orderIdParam || orderId };
  const [operationId, setOperationId] = useState<number | null>(operationIdParam ? Number(operationIdParam) : null);

  const [entity, setEntity] = useState<string>('BE');
  const entities = useCompanyEntities();
  const [profiles, setProfiles] = useState<Array<{ id: number; name: string; is_default: boolean }>>([]);
  const [profileId, setProfileId] = useState<number | null>(null);
  const [profileName, setProfileName] = useState<string | null>(null);
  const [matchedBy, setMatchedBy] = useState('');
  const [matchConfident, setMatchConfident] = useState(false);
  // The entity must be confirmed before a document can be generated
  const [entityConfirmed, setEntityConfirmed] = useState(false);
  const [chooseEntity, setChooseEntity] = useState(false);
  const [includeOrigin, setIncludeOrigin] = useState(false);
  // Set from the order, so the generator can link to the customer's own screen
  const [customerId, setCustomerId] = useState<number | null>(null);

  // How this customer's invoice is laid out — see InvoiceLayoutEditor
  const [layout, setLayout] = useState<InvoiceLayout>(withDefaults(null));
  const [layoutSource, setLayoutSource] = useState('the standard company template');
  const [showLayout, setShowLayout] = useState(false);
  const [savingLayout, setSavingLayout] = useState(false);

  const [saving, setSaving] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  // The order confirmation the invoice is drafted from (and compared with)
  const [oc, setOc] = useState<{ oc_number: string; file_path: string | null; file_name: string | null } | null>(null);
  const [fromOc, setFromOc] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);

  const [showEmail, setShowEmail] = useState(false);
  const [emailTo, setEmailTo] = useState('');
  const [emailCc, setEmailCc] = useState('');
  const [emailSubject, setEmailSubject] = useState('');
  const [emailMessage, setEmailMessage] = useState('');
  const [sending, setSending] = useState(false);

  const previewUrlRef = useRef<string | null>(null);
  previewUrlRef.current = previewUrl;
  useEffect(() => () => { if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current); }, []);

  const set = (key: string, value: string) => setForm(prev => ({ ...prev, [key]: value }));

  const setItem = (index: number, patch: Partial<InvLine>) =>
    setForm(prev => ({ ...prev, items: prev.items.map((it, i) => (i === index ? { ...it, ...patch } : it)) }));

  const addItem = () =>
    setForm(prev => ({ ...prev, items: [...prev.items, emptyLine(prev.items.length + 1)] }));

  /** A technology invoice's fee on top of the expenses at cost: one line, the amount typed in. */
  const addFeeLine = () =>
    setForm(prev => ({
      ...prev,
      items: [...prev.items, {
        ...emptyLine(prev.items.length + 1), reference: 'Other', commercial_name: 'Service fee', quantity: '1', quantity_unit: '',
        currency: prev.items.find(i => i.currency)?.currency || 'EUR', lots: [],
      }],
    }));

  const removeItem = (index: number) =>
    setForm(prev => ({
      ...prev,
      items: prev.items.length === 1 ? prev.items : prev.items.filter((_, i) => i !== index),
    }));

  const adopt = useCallback((rec: InvoiceRecord) => {
    setRecord(rec);
    setEntityConfirmed(true);
    // Edits saved as a draft on a generated invoice pick up where they were left
    const shown = rec.draft || rec.data;
    setForm(toFormData(shown, !!rec.to_id));
    setOrderId(rec.order_id);
    setNcoId(rec.nco_id ?? null);
    setToId(rec.to_id ?? null);
    setOperationId(rec.operation_id);
    setIncludeOrigin(!!(shown.manufacturer || shown.country_of_origin));
    setLayout(withDefaults(shown.layout));
    setLayoutSource(rec.draft ? 'your saved draft of this invoice' : 'this invoice as it was generated');
  }, []);

  /** Re-fetch the draft when the entity or billing profile changes. */
  const loadDraft = useCallback(async (opts: { entity?: string; profile_id?: number } = {}) => {
    const { data } = await api.get('/invoice-documents/prepare', {
      params: { ...sourceParams(), ...opts },
    });
    if (data.existing) { adopt(data.existing); return; }
    setForm(toFormData(data.draft, !!data.technology));
    setFromOc(!!data.oc);
    setLayout(withDefaults(data.layout));
    setLayoutSource(data.layout_source || 'the standard company template');
    setCustomerId(data.order?.customer_id ?? data.nco?.customer_id ?? data.technology?.customer_id ?? null);
    setEntity(data.entity);
    setProfiles(data.profiles || []);
    setProfileId(data.profile_id ?? null);
    setProfileName(data.profile_name ?? null);
    setMatchedBy(data.matched_by || '');
    setMatchConfident(!!data.match_confident);
    setIncludeOrigin(!!data.layout?.origin && !!(data.draft?.manufacturer || data.draft?.country_of_origin));
    if (data.operation) setOperationId(data.operation.id);
  }, [orderIdParam, orderId, ncoIdParam, ncoId, toIdParam, toId, expenseIdsParam, adopt]);

  useEffect(() => {
    let cancelled = false;

    async function load() {
      try {
        if (id) {
          const { data } = await api.get(`/invoice-documents/${id}`);
          if (!cancelled) adopt(data);
          return;
        }
        if (!orderIdParam && !ncoIdParam && !toIdParam) {
          addToast('No order selected', 'error');
          navigate('/operations');
          return;
        }
        await loadDraft();
      } catch (err: any) {
        if (!cancelled) {
          addToast(err.response?.data?.error || 'Failed to load the invoice', 'error');
          navigate('/operations');
        }
      } finally {
        if (!cancelled) setLoading(false);
      }
    }

    load();
    return () => { cancelled = true; };
  }, [id, orderIdParam, ncoIdParam, toIdParam]);

  // The order's confirmation, for "Compare with OC"
  useEffect(() => {
    if (!orderId) { setOc(null); return; }
    api.get(`/order-confirmations/by-order/${orderId}`)
      .then(({ data }) => {
        const latest = data?.[0];
        setOc(latest ? { oc_number: latest.oc_number, file_path: latest.file_path, file_name: latest.file_name } : null);
      })
      .catch(() => setOc(null));
  }, [orderId]);

  // Whether this invoice already has its packing list
  useEffect(() => {
    if (!record) { setPackingListId(null); return; }
    api.get(`/packing-lists/by-invoice/${record.id}`)
      .then(({ data }) => setPackingListId(data?.[0]?.id ?? null))
      .catch(() => setPackingListId(null));
  }, [record?.id]);

  useEffect(() => {
    if (!showEmail) return;
    setEmailTo(prev => prev || form.contact_email || '');
    // The default recipients from Settings → Document emails join the customer's contact
    api.get('/settings/document-emails').then(({ data }) => {
      const join = (a: string, b: string[] = []) =>
        [...new Set([...a.split(/[,;]/).map(x => x.trim()), ...b].filter(Boolean))].join(', ');
      setEmailTo(prev => join(prev || form.contact_email || '', data?.invoice?.to));
      setEmailCc(prev => join(prev, data?.invoice?.cc));
    }).catch(() => { /* the dialog still works without defaults */ });
    setEmailSubject(prev => prev || `${ncoId ? 'Sample Invoice' : isTech ? 'Invoice' : 'Commercial Invoice'} ${form.doc_number}${form.client_name ? ` — ${form.client_name}` : ''}`);
  }, [showEmail]);

  async function switchEntity(next: string) {
    setEntity(next);
    if (record) { addToast('Entity is fixed once the invoice is generated', 'info'); return; }
    try { await loadDraft({ entity: next, ...(profileId ? { profile_id: profileId } : {}) }); }
    catch { addToast('Failed to switch entity', 'error'); }
  }

  // The entity is never applied silently — see EntityConfirmStep
  const entityReady = profiles.length < 2 || entityConfirmed;

  async function chooseEntityProfile(nextId: number) {
    setProfileId(nextId);
    setChooseEntity(false);
    try {
      const { data } = await api.get('/invoice-documents/prepare', {
        params: { ...sourceParams(), entity, profile_id: nextId },
      });
      if (data.draft) {
        setForm(toFormData(data.draft, !!data.technology));
        setLayout(withDefaults(data.layout));
        setLayoutSource(data.layout_source || 'the standard company template');
        setProfileName(data.profile_name ?? null);
        setMatchedBy(data.matched_by || '');
        setMatchConfident(!!data.match_confident);
      }
    } catch {
      addToast('Failed to load that entity', 'error');
    }
  }

  async function handlePreview() {
    setPreviewing(true);
    try {
      // Not generated yet, or edits not regenerated: the preview is watermarked DRAFT
      const notFinal = !record || record.status === 'draft' || !!record.draft;
      const res = await api.post('/invoice-documents/preview', { data: toPayload(form, includeOrigin, layout), draft: notFinal }, { responseType: 'blob' });
      if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
      setPreviewUrl(URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' })));
    } catch {
      addToast('Failed to render the preview', 'error');
    } finally {
      setPreviewing(false);
    }
  }

  async function handleSave(status: 'draft' | 'final') {
    if (!orderId && !ncoId && !toId) { addToast('No order linked', 'error'); return; }
    setSaving(true);
    try {
      const body = { order_id: orderId, nco_id: ncoId, to_id: toId, operation_id: operationId, profile_id: profileId, status, data: toPayload(form, includeOrigin, layout) };
      const { data } = record
        ? await api.put(`/invoice-documents/${record.id}`, body)
        : await api.post('/invoice-documents', body);
      adopt(data);
      if (data.renumbered_from) {
        addToast(`${data.renumbered_from} was already used — numbered ${data.invoice_number}`, 'info');
      }
      addToast(status === 'draft'
        ? `Draft ${data.invoice_number} saved`
        : `Generated ${data.file_name}${operationId ? ' — filed under the operation documents' : ''}`, 'success');
      if (!record) navigate(`/invoices/documents/${data.id}`, { replace: true });
    } catch (err: any) {
      addToast(err.response?.data?.error || (status === 'draft' ? 'Failed to save the draft' : 'Failed to generate the invoice'), 'error');
    } finally {
      setSaving(false);
    }
  }

  /** Deletes the invoice (or draft) and frees its number. */
  async function handleDelete() {
    if (!record) return;
    const draft = record.status === 'draft';
    if (!window.confirm(`Delete ${draft ? 'draft ' : ''}invoice ${record.invoice_number}? Its number becomes free again.`)) return;
    setDeleting(true);
    try {
      await api.delete(`/invoice-documents/${record.id}`);
      addToast(`Invoice ${record.invoice_number} deleted`, 'success');
      navigate(toId ? `/technology-operations/${toId}` : operationId ? `/operations/${operationId}` : orderId ? `/orders/${orderId}` : '/operations');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete the invoice', 'error');
      setDeleting(false);
    }
  }

  /** Makes this layout the customer's standing invoice format. */
  async function handleSaveLayout() {
    if (!profileId) { addToast('Confirm the customer entity first', 'error'); return; }
    setSavingLayout(true);
    try {
      // A sample invoice's format is kept apart from the customer's commercial invoice format
      const { data } = await api.put(`/invoice-documents/layout/${profileId}`, { layout }, { params: ncoId ? { kind: 'sample' } : toId ? { kind: 'technology' } : {} });
      setLayout(withDefaults(data.layout));
      setLayoutSource(`saved on ${profileName || 'this customer'}`);
      addToast(data.message || 'Invoice format saved', 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save the invoice format', 'error');
    } finally {
      setSavingLayout(false);
    }
  }

  async function handleDownload() {
    if (!record) return;
    try {
      // A saved draft downloads watermarked DRAFT (rendered from the saved form)
      const draftOnly = record.status === 'draft';
      const res = await api.get(`/invoice-documents/${record.id}/pdf`, { responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([res.data], { type: 'application/pdf' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = draftOnly ? `${(form.doc_number || 'invoice').replace(/[^A-Za-z0-9._-]+/g, '-')}-DRAFT.pdf` : (record.file_name || `${form.doc_number}.pdf`);
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    } catch {
      addToast('Download failed', 'error');
    }
  }

  async function handleSend() {
    if (!record) return;
    if (!emailTo.trim()) { addToast('Enter at least one recipient', 'error'); return; }
    setSending(true);
    try {
      const { data } = await api.post(`/invoice-documents/${record.id}/email`, {
        to: emailTo, cc: emailCc, subject: emailSubject, message: emailMessage,
      });
      setRecord(data.invoice);
      addToast(data.message, 'success');
      setShowEmail(false);
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to send the email', 'error');
    } finally {
      setSending(false);
    }
  }

  /** Refills the sender block (address, phone, email…) from TripleW Details as they are now. */
  async function reloadSender() {
    try {
      const { data } = await api.get('/company-entities');
      const code = String(form.entity_code || entity || '');
      const row = (data || []).find((e: any) => e.code === code) || (data || [])[0];
      if (!row) return;
      setForm(prev => ({ ...prev,
        company_name: row.company_name || '', company_address1: row.address1 || '', company_address2: row.address2 || '',
        company_address3: row.address3 || '', company_tel: row.tel || '', company_email: row.email || '',
        company_vat: row.vat || '', company_kvk: row.kvk || '', company_contact: row.contact_person || '' } as any));
      addToast('Sender details taken from TripleW Details', 'success');
    } catch { addToast('Could not load TripleW Details', 'error'); }
  }

  // A technology invoice line is one amount: a line without a quantity counts once
  useEffect(() => {
    if (!isTech || !form.items.some(i => !(Number(i.quantity) > 0))) return;
    setForm(prev => ({ ...prev, items: prev.items.map(i => Number(i.quantity) > 0 ? i : { ...i, quantity: '1' }) }));
  }, [isTech, form.items]);

  // The preview beside the form follows the edits (a moment after typing stops)
  const previewRef = useRef(handlePreview);
  previewRef.current = handlePreview;
  useEffect(() => {
    if (loading) return;
    const t = setTimeout(() => { void previewRef.current(); }, 1200);
    return () => clearTimeout(t);
  }, [loading, form, layout, includeOrigin, record?.status, record?.draft]);

  if (loading) {
    return <div className="flex justify-center py-20"><Loader2 className="animate-spin text-primary-600" size={24} /></div>;
  }

  const subtotal = form.items.reduce((sum, item) => sum + lineTotal(item), 0);
  const freight = Number(form.freight) || 0;
  const vat = Number(form.vat) || 0;
  const insurance = Number(form.insurance) || 0;
  // The summary mirrors whatever the layout actually prints
  // A charge with a value but no row of its own gets one (as on the PDF)
  const totalsShown = layout.totals.length
    ? (() => {
        const rows: Array<{ label: string; field: string }> = layout.totals.map(r => ({ label: r.label, field: r.field }));
        const has = (f: string) => rows.some(r => r.field === f);
        const add = (field: string, label: string, after: string[]) => {
          let at = -1;
          for (const a of after) { const i = rows.map(r => r.field).lastIndexOf(a); if (i > at) at = i; }
          if (at < 0) { const t = rows.findIndex(r => r.field === 'total'); at = t < 0 ? rows.length - 1 : t - 1; }
          rows.splice(at + 1, 0, { label, field });
        };
        if (freight && !has('freight')) add('freight', 'Freight', ['subtotal']);
        if (insurance && !has('insurance')) add('insurance', 'Insurance', ['subtotal', 'freight']);
        if (vat && !has('vat')) add('vat', 'Vat', ['subtotal', 'freight', 'insurance']);
        return rows;
      })()
    : [{ label: 'Total', field: 'total' as const }];
  const totalValues: Record<string, number> = {
    subtotal, freight, vat, insurance, total: subtotal + freight + vat + insurance,
  };
  const currency = form.items.find(i => i.currency)?.currency || 'EUR';

  const isDraft = !record || record.status === 'draft';
  const generated = !!record && !isDraft;

  const backTo = toId ? `/technology-operations/${toId}` : ncoId ? `/non-commercial-operations/${ncoId}`
    : operationId ? `/operations/${operationId}` : orderId ? `/orders/${orderId}` : '/operations';

  return (
    <div className="space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center gap-3 sm:justify-between">
        <Link to={backTo} className="inline-flex items-center gap-1 text-sm text-gray-500 hover:text-gray-700">
          <ArrowLeft size={16} /> Back to {toId ? 'technology operation' : ncoId ? 'samples' : operationId ? 'operation' : 'order'}
        </Link>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="secondary" size="sm" onClick={handlePreview} disabled={previewing}>
            {previewing ? <Loader2 size={14} className="animate-spin" /> : <Eye size={14} />} Preview
          </Button>
          <CompareButtons
            kinds={isTech ? [] : ['order', 'oc', 'bl']}
            orderId={orderId}
            operationId={operationId}
            ncoId={ncoId}
            title="Invoice"
            renderPreview={async () => (await api.post('/invoice-documents/preview', { data: toPayload(form, includeOrigin, layout) }, { responseType: 'blob' })).data as Blob}
          />
          <Button variant="secondary" size="sm" onClick={() => handleSave('draft')} disabled={saving}
            title={generated
              ? 'Keep these edits as a draft — the generated PDF stays as it is until you regenerate'
              : 'Keep this invoice as a draft — nothing is generated or filed yet'}>
            {saving ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save draft
          </Button>
          <Button
            size="sm"
            onClick={() => handleSave('final')}
            disabled={saving || !entityReady}
            title={entityReady ? undefined : 'Confirm the customer entity first'}
          >
            {saving ? <Loader2 size={14} className="animate-spin" /> : <CheckCircle size={14} />}
            {generated ? 'Confirm & regenerate' : 'Confirm & generate'}
          </Button>
          <Button variant="secondary" size="sm" onClick={handleDownload} disabled={!record}
            title={record && !generated ? 'Downloads the saved draft, watermarked DRAFT' : undefined}>
            <FileDown size={14} /> {record && !generated ? 'Download draft PDF' : 'Download PDF'}
          </Button>
          <Button variant="secondary" size="sm" onClick={() => setShowEmail(true)} disabled={!generated}>
            <Mail size={14} /> Send by email
          </Button>
          {!isTech && <Button variant="secondary" size="sm" disabled={!generated}
            onClick={() => record && navigate(packingListId ? `/packing-lists/${packingListId}` : `/packing-lists/new?invoice_document_id=${record.id}`)}
            title={generated ? 'Packing list for this invoice' : 'Generate the invoice first'}>
            <Package size={14} /> Packing list{packingListId ? ' ✓' : ''}
          </Button>}
          {record && (
            <Button variant="secondary" size="sm" onClick={handleDelete} disabled={deleting}
              title="Delete this invoice and free its number">
              {deleting ? <Loader2 size={14} className="animate-spin" /> : <Trash2 size={14} />} Delete
            </Button>
          )}
        </div>
      </div>

      <EntityConfirmStep
        profiles={profiles}
        profileId={profileId}
        profileName={profileName}
        matchedBy={matchedBy}
        confident={matchConfident}
        confirmed={entityConfirmed}
        chooseMode={chooseEntity}
        identity={{ client_code: form.client_code, tax_id: form.tax_id, billing_address: form.billing_address }}
        onConfirm={() => setEntityConfirmed(true)}
        onChoose={chooseEntityProfile}
        onReopen={() => { setEntityConfirmed(false); setChooseEntity(true); }}
      />

      <div>
        <h1 className="text-2xl font-bold text-gray-900">{isTech ? 'Technology Invoice' : ncoId ? 'Sample Invoice' : 'Commercial Invoice'}</h1>
        <p className="text-sm text-gray-500 mt-1">
          Check the details, then confirm to produce the PDF as{' '}
          <strong className="text-gray-700">{(form.doc_number || 'invoice').replace(/[^A-Za-z0-9._-]+/g, '-')}.pdf</strong>
          {operationId && ' under the operation documents'}.
        </p>
        {fromOc && oc && !record && (
          <p className="text-sm text-gray-500 mt-1">Drafted from order confirmation <strong className="text-gray-700">{oc.oc_number}</strong>.</p>
        )}
      </div>

      {record && isDraft && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
          <Save size={16} className="text-amber-600 flex-shrink-0" />
          <span className="text-amber-800">
            <strong>Draft {record.invoice_number}</strong> — saved, not generated yet. Confirm &amp; generate when the details are complete.
          </span>
        </div>
      )}

      {generated && record.draft && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 text-sm">
          <Save size={16} className="text-amber-600 flex-shrink-0" />
          <span className="text-amber-800">
            Draft changes saved on top of the generated <strong>{record.file_name}</strong> — Confirm &amp; regenerate to apply them.
          </span>
        </div>
      )}

      {generated && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-green-200 bg-green-50 px-4 py-3 text-sm">
          <CheckCircle size={16} className="text-green-600 flex-shrink-0" />
          <span className="text-green-800"><strong>{record.file_name}</strong> generated.</span>
          {record.sent_at && <span className="text-green-700">Sent to {record.sent_to}.</span>}
        </div>
      )}

      {/* Issuer + billing profile */}
      <div className="bg-white rounded-xl border border-gray-200 shadow-sm px-5 py-4 flex flex-wrap items-center gap-x-8 gap-y-3">
        <div className="flex items-center gap-2">
          <span className="text-xs font-medium text-gray-500">Issuing entity</span>
          <div className="flex gap-1 bg-gray-100 p-1 rounded-lg">
            {entities.map(e => (
              <button
                key={e.code}
                onClick={() => switchEntity(e.code)}
                disabled={!!record}
                className={`px-3 py-1 rounded-md text-xs font-medium transition-colors disabled:opacity-60 ${
                  (record ? (form.entity_code || entity) : entity) === e.code ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-600 hover:text-gray-900'
                }`}
              >
                {e.company_name} ({e.code})
              </button>
            ))}
          </div>
          <span className="text-xs text-gray-400">from the operation number</span>
        </div>

        {/* The bank printed on the invoice: one of the issuing entity's banks */}
        {(() => {
          const code = (record ? (form.entity_code as string) || entity : entity) as string;
          const banks = entities.find(e => e.code === code)?.banks || [];
          const defaultIndex = entities.find(e => e.code === code)?.default_bank ?? 0;
          if (!banks.length) return null;
          const currency = String(form.items?.[0]?.currency || 'EUR').toUpperCase();
          const tail = (b: typeof banks[number]) => {
            const acc = (currency === 'USD' ? b.usd_account || b.eur_account : b.eur_account || b.usd_account).replace(/\s+/g, '');
            return acc ? ` · …${acc.slice(-4)}` : ' · no account set';
          };
          const raw = form.bank_index;
          const value = raw === null || raw === undefined || raw === '' ? '' : String(raw);
          return (
            <div className="flex items-center gap-2">
              <span className="text-xs font-medium text-gray-500">Bank account</span>
              <select value={value}
                onChange={e => setForm(prev => ({ ...prev, bank_index: e.target.value === '' ? null : Number(e.target.value) }))}
                className="rounded-lg border border-gray-300 bg-white px-2.5 py-1.5 text-sm text-gray-800 focus:outline-none focus:ring-2 focus:ring-primary-500"
                title={`The ${currency} account of the chosen bank is printed`}>
                <option value="">
                  {form.bank_override ? "Customer's bank (from their profile)" : `${banks[defaultIndex]?.bank_name || 'Default bank'} (default)${banks[defaultIndex] ? tail(banks[defaultIndex]) : ''}`}
                </option>
                {banks.map((b, i) => (
                  <option key={i} value={i}>{b.bank_name || `Bank ${i + 1}`}{tail(b)}</option>
                ))}
              </select>
              <span className="text-xs text-gray-400">{currency} account printed</span>
            </div>
          );
        })()}
      </div>

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-5 items-start">
        <div className="order-2 xl:order-1">
          {/* Left: the invoice as it will print, kept in view while scrolling the form */}
          <div className="xl:sticky xl:top-4 bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
            <div className="px-4 py-2.5 border-b border-gray-100 flex items-center gap-2">
              <Eye size={16} className="text-gray-400" />
              <h2 className="font-semibold text-gray-800 text-sm flex-1">Invoice preview</h2>
              {previewing && <span className="inline-flex items-center gap-1 text-xs text-gray-400"><Loader2 size={12} className="animate-spin" /> Updating…</span>}
              <button type="button" onClick={handlePreview} disabled={previewing} title="Refresh the preview"
                className="p-1.5 rounded text-gray-400 hover:text-primary-600 disabled:opacity-40"><RefreshCw size={14} /></button>
            </div>
            {previewUrl ? (
              <iframe src={previewUrl} title="Invoice preview" className="w-full bg-white" style={{ height: 'calc(100vh - 7rem)', minHeight: 480 }} />
            ) : (
              <div className="flex flex-col items-center justify-center text-sm text-gray-400" style={{ height: 'calc(100vh - 7rem)', minHeight: 480 }}>
                <Loader2 size={20} className="mb-2 animate-spin text-gray-300" />
                Rendering the invoice…
              </div>
            )}
          </div>
        </div>

        <div className="order-1 xl:order-2 space-y-5">
          <Section icon={<Package size={16} />} title={`Line items (${form.items.length})`}>
            <div className="space-y-4">
              {form.items.map((item, index) => (
                <div key={index} className="rounded-lg border border-gray-200 p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-gray-500 uppercase tracking-wide">Line {index + 1}</span>
                    <button type="button" onClick={() => removeItem(index)} disabled={form.items.length === 1}
                      className="p-1 rounded text-gray-300 hover:text-red-600 disabled:opacity-40 disabled:hover:text-gray-300" title="Remove line">
                      <Trash2 size={14} />
                    </button>
                  </div>

                  {isTech ? (
                    <>
                      {/* Technology invoice row: Category | what it covers | total (a row at 0 is not printed) */}
                      <div className="grid grid-cols-1 sm:grid-cols-[1fr_140px_90px] gap-3">
                        <div className="space-y-1">
                          <label className="block text-xs font-medium text-gray-500">Category</label>
                          <select value={TECH_ROWS.includes(item.reference) ? item.reference : item.reference ? '__typed' : ''}
                            onChange={e => e.target.value !== '__typed' && setItem(index, { reference: e.target.value })} className={inputCls}>
                            <option value="">—</option>
                            {TECH_ROWS.map(c => <option key={c} value={c}>{c}</option>)}
                            {item.reference && !TECH_ROWS.includes(item.reference) && <option value="__typed">{item.reference}</option>}
                          </select>
                        </div>
                        <Field label="Total amount" type="number" value={item.unit_price} onChange={v => setItem(index, { unit_price: v, quantity: Number(item.quantity) > 0 ? item.quantity : '1' })} />
                        <div className="space-y-1">
                          <label className="block text-xs font-medium text-gray-500">Currency</label>
                          <select value={item.currency} onChange={e => setItem(index, { currency: e.target.value })} className={inputCls}>
                            {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                          </select>
                        </div>
                      </div>
                      <Field label="Description (what is included)" value={item.commercial_name} onChange={v => setItem(index, { commercial_name: v })} />
                      <Field label="Note under the description" value={item.note} onChange={v => setItem(index, { note: v })} placeholder="12 expenses, 01/10/2026 – 30/11/2026" />
                      <p className={`text-right text-sm font-semibold ${lineTotal(item) ? 'text-gray-800' : 'text-gray-400'}`}>
                        {lineTotal(item) ? `${money(lineTotal(item))} ${item.currency}` : 'No amount — this row is not printed'}
                      </p>
                    </>
                  ) : (<>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <Field label="Reference" value={item.reference} onChange={v => setItem(index, { reference: v })} placeholder="CLNCG5H BU25" />
                    <Field label="Commercial name" value={item.commercial_name} onChange={v => setItem(index, { commercial_name: v })} />
                    <Field label="Packaging" value={item.packaging} onChange={v => setItem(index, { packaging: v })} placeholder="25 KG bags" />
                    <Field label="HS code" value={item.hs_code} onChange={v => setItem(index, { hs_code: v })} placeholder="2918.11" />
                    <LotFields lots={item.lots} onChange={lots => setItem(index, { lots })} placeholder="01.2602-003"
                      className="sm:col-span-2" />
                    <Field label="Packing note" value={item.note} onChange={v => setItem(index, { note: v })}
                      placeholder="80 drums on 20 pallets" />
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                    <Field label="Quantity" type="number" value={item.quantity} onChange={v => setItem(index, { quantity: v })} />
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-gray-500">Unit</label>
                      <select value={item.quantity_unit} onChange={e => setItem(index, { quantity_unit: e.target.value })} className={inputCls}>
                        {(isTech || !item.quantity_unit) && <option value="">—</option>}
                        {UNITS.map(u => <option key={u} value={u}>{u}</option>)}
                      </select>
                    </div>
                    <Field label="Unit price" type="number" value={item.unit_price} onChange={v => setItem(index, { unit_price: v })} />
                    <div className="space-y-1">
                      <label className="block text-xs font-medium text-gray-500">Currency</label>
                      <select value={item.currency} onChange={e => setItem(index, { currency: e.target.value })} className={inputCls}>
                        {CURRENCIES.map(c => <option key={c} value={c}>{c}</option>)}
                      </select>
                    </div>
                  </div>

                  <AreaField label="Description (optional)" value={item.description} onChange={v => setItem(index, { description: v })} />

                  <p className="text-right text-sm font-semibold text-gray-800">
                    {money(lineTotal(item))} {item.currency}
                  </p>
                  </>)}
                </div>
              ))}

              <button type="button" onClick={addItem}
                className="flex items-center gap-1.5 px-3 py-1.5 text-sm border border-gray-300 text-gray-600 rounded-lg hover:bg-gray-50">
                <Plus size={14} /> Add line
              </button>
              {isTech && (
                <button type="button" onClick={addFeeLine}
                  className="inline-flex items-center gap-1.5 px-3 py-1.5 text-sm border border-primary-200 text-primary-700 rounded-lg hover:bg-primary-50">
                  <Plus size={14} /> Add service fee line
                </button>
              )}

              <AreaField label="Notes (printed under the table)" value={form.notes} onChange={v => set('notes', v)}
                rows={3} placeholder="e.g. Goods shipped in 2 x 20' containers" />
            </div>
          </Section>

          <Section icon={<Building2 size={16} />} title="From (TripleW)">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Phone" value={String((form as any).company_tel ?? '')} onChange={v => set('company_tel', v)} />
              <Field label="Email" type="email" value={String((form as any).company_email ?? '')} onChange={v => set('company_email', v)} />
              <Field label="Contact person" value={String((form as any).company_contact ?? '')} onChange={v => set('company_contact', v)} />
              <Field label="VAT" value={String((form as any).company_vat ?? '')} onChange={v => set('company_vat', v)} />
            </div>
            <div className="mt-3 flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-gray-400">
              <span>Printed at the top of this invoice. To change them for every new document, edit <Link to="/triplew" className="text-primary-600 hover:underline">TripleW Details</Link>.</span>
              <button type="button" onClick={reloadSender} className="text-primary-600 hover:underline">Use the current TripleW Details</button>
            </div>
          </Section>

          <Section icon={<FileText size={16} />} title="Document">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Invoice number" value={form.doc_number} onChange={v => set('doc_number', v)} placeholder="CIBE202601" />
              <Field label="Date" type="date" value={form.doc_date} onChange={v => set('doc_date', v)} />
              <Field label="SQ" value={form.sq_number} onChange={v => set('sq_number', v)} placeholder="SQ202601 GR" />
              <Field label="Our ref" value={form.our_ref} onChange={v => set('our_ref', v)} />
              <Field label="Your order# (PO)" value={form.po_number} onChange={v => set('po_number', v)} />
              <Field label="Our order# (operation)" value={form.operation_number} onChange={v => set('operation_number', v)} />
              <Field label="Client code" value={form.client_code} onChange={v => set('client_code', v)} placeholder="00GR01" />
              <Field label="Attention" value={form.attention} onChange={v => set('attention', v)} />
              <Field label="Product reference" value={form.product_reference} onChange={v => set('product_reference', v)}
                placeholder="Ethyl Circulac EF99" className="sm:col-span-2" />
              <AreaField label="Invoice description (printed above the lines)" value={form.invoice_description} onChange={v => set('invoice_description', v)}
                className="sm:col-span-2" rows={2}
                placeholder={isTech ? 'e.g. Pilot plant trial — reimbursement of expenses, October–November 2026' : 'What this invoice covers (optional)'} />
            </div>
            <p className="mt-3 text-xs text-gray-400">
              Only the rows your layout lists are printed — open <strong className="text-gray-500">Invoice format</strong> to change them.
            </p>
          </Section>

          <Section icon={<User size={16} />} title="Client">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Client name" value={form.client_name} onChange={v => set('client_name', v)} className="sm:col-span-2" />
              <AreaField label="Address (one line per row)" value={form.billing_address} onChange={v => set('billing_address', v)} className="sm:col-span-2" />
              <Field label="Contact person" value={form.client_contact} onChange={v => set('client_contact', v)} />
              <Field label="Contact phone" value={form.client_phone} onChange={v => set('client_phone', v)} />
              <Field label="Contact email" type="email" value={form.contact_email} onChange={v => set('contact_email', v)} />
              <Field label="Tax Id" value={form.tax_id} onChange={v => set('tax_id', v)} />
              <Field label="EORI#" value={form.eori} onChange={v => set('eori', v)} />
            </div>
          </Section>

          <Section icon={<Truck size={16} />} title="Delivery, terms & totals">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <Field label="Delivery" value={form.delivery} onChange={v => set('delivery', v)} placeholder="CIF Piraeus Greece" />
              <Field label="Delivery date" value={form.delivery_date_text} onChange={v => set('delivery_date_text', v)} placeholder="May 24, 2026" />
              <Field label="Delivery address" value={form.delivery_address} onChange={v => set('delivery_address', v)} className="sm:col-span-2" />
              <Field label="Delivery contact" value={form.delivery_contact} onChange={v => set('delivery_contact', v)} className="sm:col-span-2" />
              <Field label="Payment terms" value={form.payment_terms} onChange={v => set('payment_terms', v)}
                placeholder="Swift at 45 days Invoice date" />
              <Field label="Incoterm and destination" value={form.incoterm} onChange={v => set('incoterm', v)}
                placeholder="CIF New York" />
              <AreaField label="Remarks" value={form.remarks} onChange={v => set('remarks', v)}
                placeholder="HTS : 2918.11.5100, non-GMO, 16 totes * 2,640 lb" className="sm:col-span-2" />
              <Field label={`Freight (${currency})`} type="number" value={form.freight} onChange={v => set('freight', v)} />
              <Field label={`VAT (${currency})`} type="number" value={form.vat} onChange={v => set('vat', v)} />
              <Field label={`Insurance (${currency})`} type="number" value={form.insurance} onChange={v => set('insurance', v)} />
              <AreaField label="Terms & conditions" value={form.terms} onChange={v => set('terms', v)} className="sm:col-span-2" />
            </div>

            <div className="mt-4 border-t border-gray-100 pt-3 space-y-1 text-sm">
              {totalsShown.map((row, i) => (
                <div
                  key={`${row.field}-${i}`}
                  className={row.field === 'total'
                    ? 'flex justify-between font-semibold text-gray-900 pt-1 border-t border-gray-100'
                    : 'flex justify-between text-gray-600'}
                >
                  <span>{row.label}</span>
                  <span>{money(totalValues[row.field] ?? 0)} {currency}</span>
                </div>
              ))}
            </div>
          </Section>

          {/* The customer's own invoice format */}
          <div className="bg-white rounded-xl border border-gray-200 shadow-sm overflow-hidden">
            {/* The link sits beside the toggle, not inside it — a link nested in
                a button is invalid and swallows the click either way. */}
            <div className="px-5 py-3.5 border-b border-gray-100 flex items-center gap-3">
              <button
                type="button"
                onClick={() => setShowLayout(v => !v)}
                className="flex items-center gap-2 text-left flex-1 min-w-0"
              >
                <span className="text-gray-400"><LayoutTemplate size={16} /></span>
                <span className="font-semibold text-gray-800 text-sm truncate">
                  Invoice format
                  <span className="ml-2 font-normal text-xs text-gray-400">from {layoutSource}</span>
                </span>
              </button>
              {customerId && (
                <Link
                  to={`/customers/${customerId}?tab=invoice`}
                  className="text-xs text-primary-600 hover:text-primary-700 hover:underline whitespace-nowrap"
                >
                  Edit this customer&rsquo;s template
                </Link>
              )}
              <button type="button" onClick={() => setShowLayout(v => !v)} className="text-gray-400" aria-label="Toggle invoice format">
                {showLayout ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
              </button>
            </div>
            {showLayout && (
              <div className="p-5">
                <InvoiceLayoutEditor
                  layout={layout}
                  source={layoutSource}
                  customerName={form.client_name}
                  canSaveDefault={!!profileId}
                  saving={savingLayout}
                  onChange={setLayout}
                  onSaveDefault={handleSaveLayout}
                />
              </div>
            )}
          </div>

          {/* Origin block — opt-in, per the template */}
          {!isTech && <Section
            icon={<Factory size={16} />}
            title="Manufacturer & country of origin"
            action={
              <label className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer">
                <input
                  type="checkbox"
                  checked={includeOrigin}
                  onChange={e => setIncludeOrigin(e.target.checked)}
                  className="rounded border-gray-300 text-primary-600 focus:ring-primary-500"
                />
                Add to this invoice
              </label>
            }
          >
            {includeOrigin ? (
              <div className="space-y-4">
                <AreaField label="Manufacturer" value={form.manufacturer} onChange={v => set('manufacturer', v)} rows={3}
                  placeholder="Made in China for TripleW by …" />
                <Field label="Country of origin" value={form.country_of_origin} onChange={v => set('country_of_origin', v)} placeholder="China" />
              </div>
            ) : (
              <p className="text-sm text-gray-400">
                Not included. Tick <strong className="text-gray-600">Add to this invoice</strong> if this shipment needs the manufacturer and origin declared.
              </p>
            )}
          </Section>}
        </div>
      </div>

      {showEmail && generated && record && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" onClick={() => !sending && setShowEmail(false)}>
          <div className="bg-white rounded-xl shadow-2xl w-full max-w-lg overflow-hidden" onClick={e => e.stopPropagation()}>
            <div className="flex items-center justify-between px-5 py-3.5 border-b border-gray-200">
              <h3 className="font-semibold text-gray-900 flex items-center gap-2">
                <Mail size={16} className="text-gray-400" /> Send {record.file_name}
              </h3>
              <button onClick={() => setShowEmail(false)} disabled={sending} className="p-1.5 rounded-lg hover:bg-gray-100 text-gray-500">
                <X size={18} />
              </button>
            </div>
            <div className="p-5 space-y-4">
              <Field label="To (comma-separated)" value={emailTo} onChange={setEmailTo} placeholder="buyer@example.com" />
              <Field label="CC (comma-separated)" value={emailCc} onChange={setEmailCc} placeholder="accounting@example.com" />
              <Field label="Subject" value={emailSubject} onChange={setEmailSubject} />
              <AreaField label="Message (optional)" value={emailMessage} onChange={setEmailMessage} rows={4} placeholder="Leave empty to use the default covering note." />
              <p className="text-xs text-gray-500 flex items-center gap-1.5">
                <FileText size={12} /> {record.file_name} will be attached.
              </p>
            </div>
            <div className="px-5 py-3.5 border-t border-gray-200 flex justify-end gap-2">
              <Button variant="secondary" size="sm" onClick={() => setShowEmail(false)} disabled={sending}>Cancel</Button>
              <Button size="sm" onClick={handleSend} disabled={sending || !emailTo.trim()}>
                {sending ? <Loader2 size={14} className="animate-spin" /> : <Mail size={14} />} Send
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
