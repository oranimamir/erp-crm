import { useNavigate, useSearchParams } from 'react-router-dom';
import { useState, useEffect } from 'react';
import api from '../lib/api';
import { useToast } from '../contexts/ToastContext';
import Card from '../components/ui/Card';
import Button from '../components/ui/Button';
import Input from '../components/ui/Input';
import Select from '../components/ui/Select';
import Modal from '../components/ui/Modal';
import SearchBar from '../components/ui/SearchBar';
import Pagination from '../components/ui/Pagination';
import ConfirmDialog from '../components/ui/ConfirmDialog';
import EmptyState from '../components/ui/EmptyState';
import Badge from '../components/ui/Badge';
import { Plus, Warehouse, Pencil, Trash2, PackagePlus, FileSpreadsheet, Package, Box, Upload, Mail, RefreshCw, ChevronRight, ChevronDown, Tag, Download, Loader2, CheckCircle2, ArchiveRestore, AlertTriangle, X, ChevronUp, ChevronsUpDown } from 'lucide-react';
import SkuImportModal from '../components/SkuImportModal';
import { downloadExcel } from '../lib/exportExcel';
import { formatDate } from '../lib/dates';
import ProductDocumentsTab from '../components/ProductDocumentsTab';

// ─── Inventory Tab ────────────────────────────────────────────────────────────

const unitOptions = [
  { value: 'tons', label: 'tons' },
  { value: 'kg', label: 'kg' },
  { value: 'L', label: 'L' },
  { value: 'pcs', label: 'pcs' },
  { value: 'boxes', label: 'boxes' },
];

const categoryColor = (cat: string): 'blue' | 'green' | 'gray' => {
  if (cat === 'Circulac') return 'blue';
  if (cat === 'Naturlac') return 'green';
  return 'gray';
};

function InventoryTab() {
  const { addToast } = useToast();
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [search, setSearch] = useState('');
  const [filterCategory, setFilterCategory] = useState('');
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [suppliers, setSuppliers] = useState<any[]>([]);
  const [products, setProducts] = useState<any[]>([]);
  const [selectedProduct, setSelectedProduct] = useState('');
  const [form, setForm] = useState({
    name: '', sku: '', category: '', quantity: '0', unit: 'tons',
    min_stock_level: '0', supplier_id: '', notes: '',
  });
  const [saving, setSaving] = useState(false);
  const [adjustModal, setAdjustModal] = useState<any>(null);
  const [adjustAmount, setAdjustAmount] = useState('');
  const [adjustReason, setAdjustReason] = useState('');

  const fetchItems = () => {
    setLoading(true);
    api.get('/inventory', { params: { page, limit: 20, search, category: filterCategory } })
      .then(res => { setItems(res.data.data); setTotal(res.data.total); setTotalPages(res.data.totalPages); })
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchItems(); }, [page, search, filterCategory]);
  useEffect(() => {
    api.get('/suppliers', { params: { limit: 100 } }).then(res => setSuppliers(res.data.data || []));
    api.get('/products', { params: { limit: 1000 } }).then(res => setProducts(res.data.data || [])).catch(() => {});
  }, []);

  const applyProduct = (pid: string, prev: typeof form) => {
    const p = products.find((x: any) => String(x.id) === pid);
    if (!p) return prev;
    return { ...prev, name: p.name, sku: p.sku, category: p.category };
  };

  const openCreate = () => {
    setEditing(null);
    setSelectedProduct('');
    setForm({ name: '', sku: '', category: '', quantity: '0', unit: 'tons', min_stock_level: '0', supplier_id: '', notes: '' });
    setShowModal(true);
  };

  const openEdit = (item: any) => {
    setEditing(item);
    const matched = products.find((p: any) => p.sku === item.sku);
    setSelectedProduct(matched ? String(matched.id) : '');
    setForm({
      name: item.name || '', sku: item.sku || '', category: item.category || '',
      quantity: String(item.quantity ?? 0), unit: item.unit || 'tons',
      min_stock_level: String(item.min_stock_level ?? 0), supplier_id: String(item.supplier_id || ''),
      notes: item.notes || '',
    });
    setShowModal(true);
  };

  const handleSave = async () => {
    if (!editing && !selectedProduct) { addToast('Please select a product', 'error'); return; }
    if (!form.name.trim()) { addToast('A product must be selected', 'error'); return; }
    setSaving(true);
    try {
      if (editing) {
        await api.put(`/inventory/${editing.id}`, form);
        addToast('Item updated', 'success');
      } else {
        await api.post('/inventory', form);
        addToast('Item created', 'success');
      }
      setShowModal(false);
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save', 'error');
    } finally { setSaving(false); }
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    try {
      await api.delete(`/inventory/${deleteId}`);
      addToast('Item deleted', 'success');
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete', 'error');
    }
    setDeleteId(null);
  };

  const handleAdjust = async () => {
    if (!adjustModal || !adjustAmount) return;
    try {
      await api.patch(`/inventory/${adjustModal.id}/adjust`, { adjustment: parseFloat(adjustAmount), reason: adjustReason });
      addToast('Stock adjusted', 'success');
      setAdjustModal(null);
      setAdjustAmount('');
      setAdjustReason('');
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to adjust stock', 'error');
    }
  };

  const selectedProductData = products.find((p: any) => String(p.id) === selectedProduct);

  return (
    <div className="space-y-4">
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={async () => {
          const res = await api.get('/inventory', { params: { page: 1, limit: 9999, search, category: filterCategory } });
          downloadExcel('inventory', ['Product', 'SKU', 'Category', 'Quantity', 'Unit', 'Min Stock', 'Supplier'],
            res.data.data.map((item: any) => [item.name, item.sku || '', item.category || '', item.quantity, item.unit, item.min_stock_level, item.supplier_name || '']));
        }}><FileSpreadsheet size={16} /> Export Excel</Button>
        <Button onClick={openCreate}><Plus size={16} /> Add Item</Button>
      </div>

      <Card>
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex-1 min-w-[200px] max-w-sm">
              <SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search inventory..." />
            </div>
            <select
              value={filterCategory}
              onChange={e => { setFilterCategory(e.target.value); setPage(1); }}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="">All Categories</option>
              <option value="Circulac">Circulac</option>
              <option value="Naturlac">Naturlac</option>
            </select>
            <span className="text-sm text-gray-500">{total} items</span>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" /></div>
        ) : items.length === 0 ? (
          <EmptyState icon={<Warehouse size={24} />} title="No inventory items" description="Get started by adding your first item." action={<Button onClick={openCreate} size="sm"><Plus size={14} /> Add Item</Button>} />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Product</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Product code</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Category</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Qty</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Min Stock</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Supplier</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.map(item => {
                  const lowStock = item.quantity < item.min_stock_level;
                  return (
                    <tr key={item.id} className={`hover:bg-gray-50 ${lowStock ? 'bg-red-50' : ''}`}>
                      <td className="px-4 py-3 font-medium text-gray-900">{item.name}</td>
                      <td className="px-4 py-3 text-gray-600 font-mono text-xs">{item.sku}</td>
                      <td className="px-4 py-3"><Badge variant={categoryColor(item.category)}>{item.category || '-'}</Badge></td>
                      <td className={`px-4 py-3 text-right font-medium ${lowStock ? 'text-red-600' : 'text-gray-900'}`}>{item.quantity} {item.unit}</td>
                      <td className="px-4 py-3 text-right text-gray-600">{item.min_stock_level} {item.unit}</td>
                      <td className="px-4 py-3 text-gray-600">{item.supplier_name || '-'}</td>
                      <td className="px-4 py-3">
                        <div className="flex items-center justify-end gap-1">
                          <button onClick={() => { setAdjustModal(item); setAdjustAmount(''); setAdjustReason(''); }} className="p-1.5 text-gray-400 hover:text-green-600 rounded" title="Adjust stock"><PackagePlus size={16} /></button>
                          <button onClick={() => openEdit(item)} className="p-1.5 text-gray-400 hover:text-primary-600 rounded"><Pencil size={16} /></button>
                          <button onClick={() => setDeleteId(item.id)} className="p-1.5 text-gray-400 hover:text-red-600 rounded"><Trash2 size={16} /></button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <Pagination page={page} totalPages={totalPages} onPageChange={setPage} />
      </Card>

      <Modal open={showModal} onClose={() => setShowModal(false)} title={editing ? 'Edit Inventory Item' : 'New Inventory Item'} size="lg">
        <div className="space-y-4">
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Product *</label>
            <select
              value={selectedProduct}
              onChange={e => {
                const pid = e.target.value;
                setSelectedProduct(pid);
                setForm(prev => applyProduct(pid, prev));
              }}
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
            >
              <option value="">— Select a product —</option>
              {products.map((p: any) => (
                <option key={p.id} value={String(p.id)}>{p.name}{p.sku ? ` (${p.sku})` : ' (no SKU)'}</option>
              ))}
            </select>
            {products.length === 0 && (
              <p className="text-xs text-amber-600 mt-1">No products found. Add products in the Products tab first.</p>
            )}
          </div>

          {selectedProductData && (
            <div className="flex items-center gap-4 p-3 bg-gray-50 rounded-lg text-sm">
              <span className="font-medium text-gray-900">{selectedProductData.name}</span>
              <span className="text-gray-500">SKU: <span className="font-mono">{selectedProductData.sku}</span></span>
              <Badge variant={categoryColor(selectedProductData.category)}>{selectedProductData.category}</Badge>
            </div>
          )}
          {!selectedProduct && editing && form.name && (
            <div className="p-3 bg-amber-50 rounded-lg text-sm text-amber-700">
              Current item: <strong>{form.name}</strong> (SKU: {form.sku}) — select a product above to re-link
            </div>
          )}

          <div className="grid grid-cols-3 gap-4">
            <Input label="Quantity" type="number" value={form.quantity} onChange={e => setForm({ ...form, quantity: e.target.value })} />
            <Select label="Unit" value={form.unit} onChange={e => setForm({ ...form, unit: e.target.value })} options={unitOptions} />
            <Input label="Min Stock Level" type="number" value={form.min_stock_level} onChange={e => setForm({ ...form, min_stock_level: e.target.value })} />
          </div>

          <Select
            label="Supplier"
            value={form.supplier_id}
            onChange={e => setForm({ ...form, supplier_id: e.target.value })}
            options={suppliers.map((s: any) => ({ value: String(s.id), label: s.name }))}
            placeholder="Select supplier..."
          />

          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Notes</label>
            <textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} rows={2} className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" />
          </div>

          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowModal(false)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving}>{saving ? 'Saving...' : editing ? 'Update' : 'Create'}</Button>
          </div>
        </div>
      </Modal>

      <Modal open={adjustModal !== null} onClose={() => setAdjustModal(null)} title={`Adjust Stock: ${adjustModal?.name || ''}`} size="sm">
        <div className="space-y-4">
          <p className="text-sm text-gray-600">Current quantity: <strong>{adjustModal?.quantity} {adjustModal?.unit}</strong></p>
          <Input label="Adjustment (+ or -)" type="number" value={adjustAmount} onChange={e => setAdjustAmount(e.target.value)} placeholder="e.g. 10 or -5" />
          <Input label="Reason" value={adjustReason} onChange={e => setAdjustReason(e.target.value)} placeholder="Reason for adjustment" />
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setAdjustModal(null)}>Cancel</Button>
            <Button onClick={handleAdjust} disabled={!adjustAmount}>Adjust</Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog open={deleteId !== null} onClose={() => setDeleteId(null)} onConfirm={handleDelete} title="Delete Item" message="Are you sure you want to delete this inventory item?" confirmLabel="Delete" />
    </div>
  );
}

// ─── Products Tab ─────────────────────────────────────────────────────────────

const categoryOptions = [
  { value: 'Circulac', label: 'Circulac' },
  { value: 'Naturlac', label: 'Naturlac' },
];

const categoryColors: Record<string, 'blue' | 'green' | 'gray'> = {
  Circulac: 'blue',
  Naturlac: 'green',
};

const emptyProductForm = { name: '', sku: '', category: 'Circulac', notes: '' };

function ProductsTab() {
  const { addToast } = useToast();
  const navigate = useNavigate();
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [search, setSearch] = useState('');
  const [filterCategory, setFilterCategory] = useState('');
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ ...emptyProductForm });
  const [saving, setSaving] = useState(false);
  const [importingSkus, setImportingSkus] = useState(false);

  const fetchItems = () => {
    setLoading(true);
    api.get('/products', { params: { page, limit: 20, search, category: filterCategory } })
      .then(res => {
        setItems(res.data.data);
        setTotal(res.data.total);
        setTotalPages(res.data.totalPages);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchItems(); }, [page, search, filterCategory]);

  const openCreate = () => {
    setEditing(null);
    setForm({ ...emptyProductForm });
    setShowModal(true);
  };

  const openEdit = (item: any) => {
    setEditing(item);
    setForm({
      name: item.name || '',
      sku: item.sku || '',
      category: item.category || 'Circulac',
      notes: item.notes || '',
    });
    setShowModal(true);
  };

  const handleSave = async () => {
    if (!form.name.trim()) {
      addToast('Name is required', 'error');
      return;
    }
    setSaving(true);
    try {
      if (editing) {
        await api.put(`/products/${editing.id}`, form);
        addToast('Product updated', 'success');
      } else {
        await api.post('/products', form);
        addToast('Product created', 'success');
      }
      setShowModal(false);
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    try {
      await api.delete(`/products/${deleteId}`);
      addToast('Product deleted', 'success');
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete', 'error');
    }
    setDeleteId(null);
  };

  return (
    <div className="space-y-4">
      <div className="flex justify-end gap-2">
        <Button variant="secondary" onClick={() => setImportingSkus(true)} title="Fill in the product codes from an Excel list (commercial name + reference)">
          <FileSpreadsheet size={16} /> Import product codes
        </Button>
        <Button onClick={openCreate}><Plus size={16} /> Add Product</Button>
      </div>
      <SkuImportModal open={importingSkus} onClose={() => setImportingSkus(false)} onSaved={fetchItems} />

      <Card>
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex-1 min-w-[200px] max-w-sm">
              <SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search products..." />
            </div>
            <select
              value={filterCategory}
              onChange={e => { setFilterCategory(e.target.value); setPage(1); }}
              className="rounded-lg border border-gray-300 px-3 py-2 text-sm"
            >
              <option value="">All Categories</option>
              {categoryOptions.map(o => <option key={o.value} value={o.value}>{o.label}</option>)}
            </select>
            <span className="text-sm text-gray-500">{total} products</span>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12">
            <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Package size={24} />}
            title="No products"
            description="Get started by adding your first product."
            action={<Button onClick={openCreate} size="sm"><Plus size={14} /> Add Product</Button>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Name</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">SKU</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Category</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Notes</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.map(item => (
                  <tr key={item.id} className="hover:bg-gray-50 cursor-pointer" onClick={() => navigate(`/inventory/products/${item.id}`)}
                    title="Open the product — its documents, batches and COAs">
                    <td className="px-4 py-3 font-medium text-primary-700">{item.name}</td>
                    <td className="px-4 py-3 text-gray-600 font-mono text-xs">
                      {item.sku || (
                        <button type="button" onClick={e => { e.stopPropagation(); openEdit(item); }} title="Fill in the product code"
                          className="font-sans px-1.5 py-0.5 rounded bg-amber-100 text-amber-700 hover:bg-amber-200">Code missing</button>
                      )}
                    </td>
                    <td className="px-4 py-3">
                      <Badge variant={categoryColors[item.category] || 'gray'}>
                        {item.category}
                      </Badge>
                    </td>
                    <td className="px-4 py-3 text-gray-500 max-w-[250px] truncate">{item.notes || '-'}</td>
                    <td className="px-4 py-3" onClick={e => e.stopPropagation()}>
                      <div className="flex items-center justify-end gap-1">
                        <button onClick={() => openEdit(item)} className="p-1.5 text-gray-400 hover:text-primary-600 rounded"><Pencil size={16} /></button>
                        <button onClick={() => setDeleteId(item.id)} className="p-1.5 text-gray-400 hover:text-red-600 rounded"><Trash2 size={16} /></button>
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

      <Modal open={showModal} onClose={() => setShowModal(false)} title={editing ? 'Edit Product' : 'New Product'} size="md">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input label="Name *" value={form.name} onChange={e => setForm({ ...form, name: e.target.value })} />
            <Input label="Product code" value={form.sku} onChange={e => setForm({ ...form, sku: e.target.value })} placeholder="Fill in when known" />
          </div>
          <Select label="Category" value={form.category} onChange={e => setForm({ ...form, category: e.target.value })} options={categoryOptions} />
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Notes</label>
            <textarea
              value={form.notes}
              onChange={e => setForm({ ...form, notes: e.target.value })}
              rows={3}
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
              placeholder="Optional notes..."
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowModal(false)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving}>{saving ? 'Saving...' : editing ? 'Update' : 'Create'}</Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Product"
        message="Are you sure you want to delete this product?"
        confirmLabel="Delete"
      />
    </div>
  );
}

// ─── Packaging Tab ────────────────────────────────────────────────────────────

interface PackagingForm {
  type: string;
  product_mass: string;
  product: string[];
  code: string;
  units_per_pallet: string;
  pallet_label_code: string;
  weight_per_pallet: string;
  weight_packaging: string;
  weight_pallet: string;
  gross_weight: string;
  compatible: string;
  notes: string;
}

const emptyPackagingForm: PackagingForm = {
  type: '',
  product_mass: '',
  product: [],
  code: '',
  units_per_pallet: '',
  pallet_label_code: '',
  weight_per_pallet: '',
  weight_packaging: '',
  weight_pallet: '',
  gross_weight: '',
  compatible: 'Food',
  notes: '',
};

function PackagingTab() {
  const { addToast } = useToast();
  const [items, setItems] = useState<any[]>([]);
  const [total, setTotal] = useState(0);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [search, setSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState<PackagingForm>({ ...emptyPackagingForm });
  const [saving, setSaving] = useState(false);
  const [products, setProducts] = useState<{ id: number; name: string }[]>([]);

  useEffect(() => {
    api.get('/products', { params: { limit: 500 } })
      .then(res => setProducts(res.data.data || []))
      .catch(() => {});
  }, []);

  const fetchItems = () => {
    setLoading(true);
    api.get('/packaging', { params: { page, limit: 50, search } })
      .then(res => {
        setItems(res.data.data);
        setTotal(res.data.total);
        setTotalPages(res.data.totalPages);
      })
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchItems(); }, [page, search]);

  const openCreate = () => {
    setEditing(null);
    setForm({ ...emptyPackagingForm });
    setShowModal(true);
  };

  const openEdit = (item: any) => {
    setEditing(item);
    setForm({
      type: item.type || '',
      product_mass: item.product_mass ?? '',
      product: item.product ? item.product.split(',').map((s: string) => s.trim()).filter(Boolean) : [],
      code: item.code || '',
      units_per_pallet: item.units_per_pallet ?? '',
      pallet_label_code: item.pallet_label_code || '',
      weight_per_pallet: item.weight_per_pallet ?? '',
      weight_packaging: item.weight_packaging ?? '',
      weight_pallet: item.weight_pallet ?? '',
      gross_weight: item.gross_weight ?? '',
      compatible: item.compatible || 'Food',
      notes: item.notes || '',
    });
    setShowModal(true);
  };

  const handleSave = async () => {
    if (!form.type.trim() || !form.code.trim()) {
      addToast('Type and Packaging Code are required', 'error');
      return;
    }
    setSaving(true);
    try {
      const payload = {
        ...form,
        product: form.product.join(', '),
        product_mass: form.product_mass !== '' ? Number(form.product_mass) : null,
        units_per_pallet: form.units_per_pallet !== '' ? Number(form.units_per_pallet) : null,
        weight_per_pallet: form.weight_per_pallet !== '' ? Number(form.weight_per_pallet) : null,
        weight_packaging: form.weight_packaging !== '' ? Number(form.weight_packaging) : null,
        weight_pallet: form.weight_pallet !== '' ? Number(form.weight_pallet) : null,
        gross_weight: form.gross_weight !== '' ? Number(form.gross_weight) : null,
      };
      if (editing) {
        await api.put(`/packaging/${editing.id}`, payload);
        addToast('Packaging updated', 'success');
      } else {
        await api.post('/packaging', payload);
        addToast('Packaging created', 'success');
      }
      setShowModal(false);
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save', 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    try {
      await api.delete(`/packaging/${deleteId}`);
      addToast('Packaging deleted', 'success');
      fetchItems();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete', 'error');
    }
    setDeleteId(null);
  };

  const fmt = (v: number | null | undefined, decimals = 2) =>
    v != null ? Number(v).toLocaleString(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals }) : '—';

  return (
    <div className="space-y-4">
      <div className="flex justify-end">
        <Button onClick={openCreate}><Plus size={16} /> Add Packaging</Button>
      </div>

      <Card>
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center gap-4 flex-wrap">
            <div className="flex-1 min-w-[200px] max-w-sm">
              <SearchBar value={search} onChange={v => { setSearch(v); setPage(1); }} placeholder="Search by type, product or code..." />
            </div>
            <span className="text-sm text-gray-500">{total} packaging type{total !== 1 ? 's' : ''}</span>
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12">
            <div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" />
          </div>
        ) : items.length === 0 ? (
          <EmptyState
            icon={<Box size={24} />}
            title="No packaging types"
            description="Add your first packaging type."
            action={<Button onClick={openCreate} size="sm"><Plus size={14} /> Add Packaging</Button>}
          />
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="text-left px-3 py-3 font-medium text-gray-600">Type</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Product mass</th>
                  <th className="text-left px-3 py-3 font-medium text-gray-600">Product</th>
                  <th className="text-left px-3 py-3 font-medium text-gray-600">Packaging code</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600"># per pal</th>
                  <th className="text-left px-3 py-3 font-medium text-gray-600">Code on pallet label</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Product weight per pal</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Weight packaging</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Weight pallet</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Gross weight</th>
                  <th className="text-left px-3 py-3 font-medium text-gray-600">Compatible</th>
                  <th className="text-right px-3 py-3 font-medium text-gray-600">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {items.map(item => (
                  <tr key={item.id} className="hover:bg-gray-50">
                    <td className="px-3 py-2.5 font-medium text-gray-900 whitespace-nowrap">{item.type}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700">{fmt(item.product_mass, 3)}</td>
                    <td className="px-3 py-2.5 text-gray-600 max-w-[160px] truncate">{item.product || '—'}</td>
                    <td className="px-3 py-2.5 text-gray-700 font-mono text-xs">{item.code}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700">{item.units_per_pallet ?? '—'}</td>
                    <td className="px-3 py-2.5 text-gray-500 font-mono text-xs">{item.pallet_label_code || '—'}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700">{fmt(item.weight_per_pallet)}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700">{fmt(item.weight_packaging)}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700">{fmt(item.weight_pallet)}</td>
                    <td className="px-3 py-2.5 text-right text-gray-700 font-medium">{fmt(item.gross_weight)}</td>
                    <td className="px-3 py-2.5">
                      {item.compatible ? (
                        <span className="inline-flex px-2 py-0.5 rounded-full text-xs font-medium bg-green-100 text-green-800">
                          {item.compatible}
                        </span>
                      ) : '—'}
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center justify-end gap-1">
                        <button onClick={() => openEdit(item)} className="p-1.5 text-gray-400 hover:text-primary-600 rounded"><Pencil size={15} /></button>
                        <button onClick={() => setDeleteId(item.id)} className="p-1.5 text-gray-400 hover:text-red-600 rounded"><Trash2 size={15} /></button>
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

      <Modal open={showModal} onClose={() => setShowModal(false)} title={editing ? 'Edit Packaging' : 'New Packaging'} size="lg">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-4">
            <Input label="Type *" value={form.type} onChange={e => setForm({ ...form, type: e.target.value })} placeholder="e.g. 15l short blue pails" />
            <Input label="Product mass" type="number" value={form.product_mass} onChange={e => setForm({ ...form, product_mass: e.target.value })} placeholder="e.g. 18" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <div className="space-y-1">
              <label className="block text-sm font-medium text-gray-700">
                Product
                {form.product.length > 0 && (
                  <span className="ml-2 text-xs font-normal text-primary-600">{form.product.length} selected</span>
                )}
              </label>
              <select
                multiple
                value={form.product}
                onChange={e => {
                  const selected = Array.from(e.target.selectedOptions).map(o => o.value);
                  setForm({ ...form, product: selected });
                }}
                size={Math.min(products.length + 1, 8)}
                className="block w-full rounded-lg border border-gray-300 px-3 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
              >
                {products.map(p => (
                  <option key={p.id} value={p.name}>{p.name}</option>
                ))}
              </select>
              <p className="text-xs text-gray-400">Hold Ctrl / Cmd to select multiple</p>
            </div>
            <Input label="Packaging code *" value={form.code} onChange={e => setForm({ ...form, code: e.target.value })} placeholder="e.g. PU18" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label="# per pal" type="number" value={form.units_per_pallet} onChange={e => setForm({ ...form, units_per_pallet: e.target.value })} placeholder="e.g. 32" />
            <Input label="Code on pallet label" value={form.pallet_label_code} onChange={e => setForm({ ...form, pallet_label_code: e.target.value })} placeholder="e.g. PU18032" />
          </div>
          <div className="grid grid-cols-2 gap-4">
            <Input label="Product weight per pal" type="number" value={form.weight_per_pallet} onChange={e => setForm({ ...form, weight_per_pallet: e.target.value })} />
            <Input label="Weight packaging" type="number" value={form.weight_packaging} onChange={e => setForm({ ...form, weight_packaging: e.target.value })} />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <Input label="Weight pallet" type="number" value={form.weight_pallet} onChange={e => setForm({ ...form, weight_pallet: e.target.value })} />
            <Input label="Gross weight" type="number" value={form.gross_weight} onChange={e => setForm({ ...form, gross_weight: e.target.value })} />
            <div className="space-y-1">
              <label className="block text-sm font-medium text-gray-700">Compatible</label>
              <input
                value={form.compatible}
                onChange={e => setForm({ ...form, compatible: e.target.value })}
                className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
                placeholder="e.g. Food"
              />
            </div>
          </div>
          <div className="space-y-1">
            <label className="block text-sm font-medium text-gray-700">Notes</label>
            <input
              value={form.notes}
              onChange={e => setForm({ ...form, notes: e.target.value })}
              className="block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500"
              placeholder="Optional notes"
            />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button variant="secondary" onClick={() => setShowModal(false)}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving}>{saving ? 'Saving...' : editing ? 'Update' : 'Create'}</Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Packaging"
        message="Are you sure you want to delete this packaging type?"
        confirmLabel="Delete"
      />
    </div>
  );
}

// ─── Warehouse Stock Tab ──────────────────────────────────────────────────────

function WarehouseStockTab() {
  const { addToast } = useToast();
  const [rows, setRows] = useState<any[]>([]);
  const [history, setHistory] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [uploading, setUploading] = useState(false);
  const [checkingEmail, setCheckingEmail] = useState(false);
  const [search, setSearch] = useState('');
  const [grouped, setGrouped] = useState(false);
  const [emailConfig, setEmailConfig] = useState<{ configured: boolean; address: string | null }>({ configured: false, address: null });
  const [expandedArticles, setExpandedArticles] = useState<Set<string>>(new Set());
  const [batchLinksByArticle, setBatchLinksByArticle] = useState<Record<string, string[]>>({});
  // Warehouses: All sums every warehouse; an upload goes into the one picked
  const [warehouses, setWarehouses] = useState<Array<{ id: number; name: string; rows_count: number; last_upload: string | null }>>([]);
  const [warehouse, setWarehouse] = useState<string>(() => {
    try { return localStorage.getItem('inventory.warehouse') || 'all'; } catch { return 'all'; }
  });
  const [missingBatches, setMissingBatches] = useState<Array<{ batch_number: string; description: string | null; warehouses: string }>>([]);
  const [addingBatches, setAddingBatches] = useState(false);
  const [newWarehouse, setNewWarehouse] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  const currentWarehouse = warehouses.find(w => String(w.id) === warehouse) || null;

  const pickWarehouse = (key: string) => {
    setWarehouse(key);
    try { localStorage.setItem('inventory.warehouse', key); } catch { /* not remembered */ }
  };

  const fetchWarehouses = () =>
    api.get('/warehouse-stock/warehouses').then(res => {
      setWarehouses(res.data || []);
      // A remembered warehouse that is gone falls back to All
      if (warehouse !== 'all' && !(res.data || []).some((w: any) => String(w.id) === warehouse)) pickWarehouse('all');
    }).catch(() => {});

  const fetchData = () => {
    setLoading(true);
    api.get('/warehouse-stock', { params: { warehouse } })
      .then(res => { setRows(res.data.data); setHistory(res.data.history ?? []); setMissingBatches(res.data.missing_batches ?? []); })
      .finally(() => setLoading(false));
  };

  useEffect(() => { fetchData(); }, [warehouse]);

  const addWarehouse = async () => {
    const name = (newWarehouse || '').trim();
    if (!name) return;
    try {
      const { data } = await api.post('/warehouse-stock/warehouses', { name });
      setNewWarehouse(null);
      await fetchWarehouses();
      pickWarehouse(String(data.id));
      addToast(`Warehouse ${data.name} added — upload its stock file`, 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not add the warehouse', 'error');
    }
  };

  const renameWarehouse = async () => {
    if (!currentWarehouse || !renaming?.trim()) { setRenaming(null); return; }
    try {
      await api.put(`/warehouse-stock/warehouses/${currentWarehouse.id}`, { name: renaming.trim() });
      setRenaming(null);
      fetchWarehouses();
      fetchData();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not rename the warehouse', 'error');
    }
  };

  const deleteWarehouse = async () => {
    if (!currentWarehouse) return;
    if (!confirm(`Delete warehouse ${currentWarehouse.name}? Its stock (${currentWarehouse.rows_count} rows) and upload history are removed.`)) return;
    try {
      await api.delete(`/warehouse-stock/warehouses/${currentWarehouse.id}`);
      addToast(`Warehouse ${currentWarehouse.name} deleted`, 'success');
      pickWarehouse('all');
      fetchWarehouses();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not delete the warehouse', 'error');
    }
  };

  /** Adds flagged batch numbers to Batches — only when the user asks. */
  const addMissingBatches = async (numbers: string[]) => {
    setAddingBatches(true);
    try {
      const { data } = await api.post('/warehouse-stock/missing-batches/add', { batch_numbers: numbers });
      addToast(`${data.added.length} batch${data.added.length === 1 ? '' : 'es'} added to Batches`, 'success');
      fetchData();
      fetchBatchLinks();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not add the batches', 'error');
    } finally {
      setAddingBatches(false);
    }
  };

  const fetchBatchLinks = () => {
    api.get('/inventory/batches').then(res => {
      const map: Record<string, string[]> = {};
      for (const batch of res.data) {
        for (const link of (batch.articles || [])) {
          if (!map[link.article]) map[link.article] = [];
          map[link.article].push(batch.batch_number);
        }
      }
      setBatchLinksByArticle(map);
    }).catch(() => {});
  };

  useEffect(() => {
    fetchWarehouses();
    fetchBatchLinks();
    api.get('/warehouse-stock/email-config').then(res => setEmailConfig(res.data)).catch(() => {});
  }, []);

  const handleUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!currentWarehouse) { addToast('Pick the warehouse this stock belongs to first', 'error'); e.target.value = ''; return; }
    setUploading(true);
    const formData = new FormData();
    formData.append('file', file);
    formData.append('warehouse_id', String(currentWarehouse.id));
    try {
      const res = await api.post('/warehouse-stock/upload', formData, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      addToast(`${res.data.warehouse} stock updated — ${res.data.inserted} rows imported`, 'success');
      const missing: string[] = res.data.missingBatches || [];
      if (missing.length > 0) {
        addToast(`${missing.length} batch${missing.length === 1 ? '' : 'es'} in this file ${missing.length === 1 ? 'is' : 'are'} not in Batches — see the list above the stock`, 'info');
      }
      fetchData();
      fetchWarehouses();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Upload failed', 'error');
    } finally {
      setUploading(false);
      e.target.value = '';
    }
  };

  const handleCheckEmail = async () => {
    setCheckingEmail(true);
    try {
      const res = await api.post('/warehouse-stock/check-email');
      addToast(res.data?.message || 'Email check complete', 'success');
      fetchData();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Email check failed', 'error');
    } finally {
      setCheckingEmail(false);
    }
  };

  const fmtNum = (n: number | null) =>
    n != null ? n.toLocaleString(undefined, { maximumFractionDigits: 0 }) : '—';

  const fmtDateTime = (iso: string) => {
    const d = new Date(iso);
    return `${formatDate(iso)} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
  };

  const lastUpload = history[0] ?? null;

  // Apply search filter
  const afterSearch = search
    ? rows.filter(r =>
        r.article?.toLowerCase().includes(search.toLowerCase()) ||
        r.description?.toLowerCase().includes(search.toLowerCase()) ||
        r.searchname?.toLowerCase().includes(search.toLowerCase()))
    : rows;

  // Build grouped view client-side
  const groupedRows = (() => {
    const map = new Map<string, any>();
    for (const r of afterSearch) {
      const key = `${r.article}||${r.pc}`;
      if (!map.has(key)) {
        map.set(key, {
          key,
          principal: r.principal,
          article: r.article,
          searchname: r.searchname,
          description: r.description,
          pc: r.pc,
          stock: 0,
          gross_weight: 0,
          nett_weight: 0,
          pallets: 0,
          items: [] as any[],
        });
      }
      const g = map.get(key)!;
      g.stock        += r.stock        ?? 0;
      g.gross_weight += r.gross_weight ?? 0;
      g.nett_weight  += r.nett_weight  ?? 0;
      g.pallets      += 1;
      g.items.push(r);
    }
    return Array.from(map.values()).sort((a, b) =>
      (a.description ?? '').localeCompare(b.description ?? ''));
  })();

  const displayRows = grouped ? groupedRows : afterSearch;
  const rowCount    = displayRows.length;

  // Totals of what is shown (search + warehouse applied), weights in metric tons
  const stockTotals = afterSearch.reduce((acc, r) => ({
    pallets: acc.pallets + 1,
    gross: acc.gross + (Number(r.gross_weight) || 0),
    nett: acc.nett + (Number(r.nett_weight) || 0),
  }), { pallets: 0, gross: 0, nett: 0 });
  const tons = (kg: number) => (kg / 1000).toLocaleString('en-US', { minimumFractionDigits: 3, maximumFractionDigits: 3 });
  const totalsRow = (leadCols: number, palletsCol: boolean) => (
    <tfoot>
      <tr className="border-t-2 border-gray-200 bg-gray-50 font-semibold text-gray-900">
        <td className="px-4 py-3" colSpan={leadCols}>
          Total{search ? ' (filtered)' : ''}
          {!palletsCol && <span className="ml-2 text-xs font-normal text-gray-500">{stockTotals.pallets} pallets</span>}
        </td>
        {palletsCol && <td className="px-4 py-3 text-right">{stockTotals.pallets}</td>}
        <td className="px-4 py-3" colSpan={palletsCol ? 2 : 2} />
        <td className="px-4 py-3 text-right whitespace-nowrap" data-testid="stock-total-gross">
          {tons(stockTotals.gross)} t
          <div className="text-[11px] font-normal text-gray-500">{fmtNum(stockTotals.gross)} kg</div>
        </td>
        <td className="px-4 py-3 text-right whitespace-nowrap" data-testid="stock-total-nett">
          {tons(stockTotals.nett)} t
          <div className="text-[11px] font-normal text-gray-500">{fmtNum(stockTotals.nett)} kg</div>
        </td>
      </tr>
    </tfoot>
  );

  return (
    <div className="space-y-4">
      {/* Warehouses: All sums every warehouse's stock; uploads go into the one picked */}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex flex-wrap gap-1 bg-gray-100 p-1 rounded-lg">
          {[{ key: 'all', label: 'All' }, ...warehouses.map(w => ({ key: String(w.id), label: w.name }))].map(t => (
            <button key={t.key} onClick={() => { pickWarehouse(t.key); setRenaming(null); }}
              className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${warehouse === t.key ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
              {t.label}
            </button>
          ))}
        </div>
        {newWarehouse === null ? (
          <button onClick={() => setNewWarehouse('')} className="inline-flex items-center gap-1 text-sm text-primary-600 hover:text-primary-700 px-2 py-1">
            <Plus size={14} /> Add warehouse
          </button>
        ) : (
          <span className="inline-flex items-center gap-1.5">
            <input value={newWarehouse} onChange={e => setNewWarehouse(e.target.value)} autoFocus placeholder="Warehouse name"
              onKeyDown={e => { if (e.key === 'Enter') addWarehouse(); if (e.key === 'Escape') setNewWarehouse(null); }}
              className="rounded-lg border border-gray-300 px-2.5 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" />
            <Button size="sm" onClick={addWarehouse} disabled={!newWarehouse.trim()}>Add</Button>
            <button onClick={() => setNewWarehouse(null)} className="text-gray-400 hover:text-gray-600 p-1"><X size={14} /></button>
          </span>
        )}
        {currentWarehouse && (
          renaming === null ? (
            <span className="ml-auto inline-flex items-center gap-1 text-xs">
              <button onClick={() => setRenaming(currentWarehouse.name)} className="px-2 py-1 rounded text-gray-500 hover:text-primary-600" title="Rename this warehouse">
                <Pencil size={13} className="inline -mt-0.5" /> Rename
              </button>
              {warehouses.length > 1 && (
                <button onClick={deleteWarehouse} className="px-2 py-1 rounded text-gray-500 hover:text-red-600" title="Delete this warehouse and its stock">
                  <Trash2 size={13} className="inline -mt-0.5" /> Delete
                </button>
              )}
            </span>
          ) : (
            <span className="ml-auto inline-flex items-center gap-1.5">
              <input value={renaming} onChange={e => setRenaming(e.target.value)} autoFocus
                onKeyDown={e => { if (e.key === 'Enter') renameWarehouse(); if (e.key === 'Escape') setRenaming(null); }}
                className="rounded-lg border border-gray-300 px-2.5 py-1 text-sm focus:outline-none focus:ring-2 focus:ring-primary-500" />
              <Button size="sm" onClick={renameWarehouse}>Save</Button>
              <button onClick={() => setRenaming(null)} className="text-gray-400 hover:text-gray-600 p-1"><X size={14} /></button>
            </span>
          )
        )}
      </div>
      {warehouse === 'all' && warehouses.length > 0 && (
        <p className="text-xs text-gray-500 -mt-2">
          All warehouses together ({warehouses.map(w => w.name).join(', ')}) — pick a warehouse to upload its stock.
        </p>
      )}

      {/* Batch numbers in this stock that are not in Batches: flagged, never added on upload */}
      {missingBatches.length > 0 && (
        <div className="rounded-xl border border-amber-200 bg-amber-50 px-4 py-3 space-y-2">
          <div className="flex flex-wrap items-start justify-between gap-2">
            <p className="text-sm text-amber-800 flex items-start gap-2">
              <AlertTriangle size={16} className="mt-0.5 shrink-0" />
              <span>
                <strong>{missingBatches.length} batch{missingBatches.length === 1 ? '' : 'es'} in this stock {missingBatches.length === 1 ? 'is' : 'are'} not in Batches.</strong>{' '}
                Uploads never change your batches — add them here if they should be there.
              </span>
            </p>
            <Button size="sm" variant="secondary" disabled={addingBatches}
              onClick={() => confirm(`Add all ${missingBatches.length} to Batches (as ongoing, product = the stock description)?`) && addMissingBatches(missingBatches.map(m => m.batch_number))}>
              {addingBatches ? <Loader2 size={13} className="animate-spin" /> : <Plus size={13} />} Add all to Batches
            </Button>
          </div>
          <div className="flex flex-wrap gap-1.5">
            {missingBatches.map(m => (
              <span key={m.batch_number} className="inline-flex items-center gap-1 rounded-full bg-white border border-amber-200 pl-2 pr-1 py-0.5 text-xs text-amber-900"
                title={`${m.description || 'No description'}${warehouse === 'all' ? ` — ${m.warehouses}` : ''}`}>
                <span className="font-mono">{m.batch_number}</span>
                {m.description && <span className="text-amber-700/70 max-w-[180px] truncate">· {m.description}</span>}
                <button onClick={() => addMissingBatches([m.batch_number])} disabled={addingBatches}
                  className="ml-0.5 rounded-full p-0.5 text-amber-600 hover:bg-amber-100 disabled:opacity-50" title="Add this batch to Batches">
                  <Plus size={11} />
                </button>
              </span>
            ))}
          </div>
        </div>
      )}

      {/* Email info box */}
      {emailConfig.configured && (
        <div className="flex items-center gap-3 px-4 py-3 bg-blue-50 border border-blue-100 rounded-lg text-sm">
          <Mail size={16} className="text-blue-500 shrink-0" />
          <div className="flex-1 min-w-0">
            <span className="text-blue-800 font-medium">Send CSV by email</span>
            <span className="text-blue-600 ml-2">Attach the CSV file and send to </span>
            <span className="font-mono text-blue-900 font-semibold">{emailConfig.address}</span>
            <span className="text-blue-500 ml-2 text-xs">(checked every 15 min — goes into NTG)</span>
          </div>
          <button
            onClick={handleCheckEmail}
            disabled={checkingEmail}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-blue-600 text-white hover:bg-blue-700 disabled:opacity-50 transition-colors shrink-0"
          >
            <RefreshCw size={13} className={checkingEmail ? 'animate-spin' : ''} />
            {checkingEmail ? 'Checking...' : 'Check Now'}
          </button>
        </div>
      )}

      {/* Upload history log */}
      {history.length > 0 && (
        <Card>
          <div className="px-5 py-3 border-b border-gray-100 flex items-center justify-between">
            <h3 className="text-sm font-semibold text-gray-700">Update History</h3>
            {currentWarehouse && (
            <label className={`inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-lg cursor-pointer transition-colors ${uploading ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-primary-600 text-white hover:bg-primary-700'}`}>
                <Upload size={15} />
                {uploading ? 'Uploading...' : `Upload ${currentWarehouse?.name || ''} stock`}
                <input type="file" accept=".csv,.xlsx" className="hidden" disabled={uploading} onChange={handleUpload} />
              </label>
            )}
          </div>
          <div className="divide-y divide-gray-50">
            {history.map((h: any, i: number) => (
              <div key={h.id} className={`flex items-center gap-3 px-5 py-2.5 ${i === 0 ? 'bg-green-50' : ''}`}>
                <div className={`w-2 h-2 rounded-full shrink-0 ${i === 0 ? 'bg-green-500' : 'bg-gray-300'}`} />
                <div className="flex-1 min-w-0">
                  <span className={`text-sm font-medium ${i === 0 ? 'text-green-800' : 'text-gray-700'}`}>
                    {fmtDateTime(h.uploaded_at)}
                  </span>
                  {warehouse === 'all' && h.warehouse_name && (
                    <span className="ml-2 text-xs font-medium text-gray-600 bg-gray-100 px-1.5 py-0.5 rounded">{h.warehouse_name}</span>
                  )}
                  {h.filename && (
                    <span className="ml-2 text-xs text-gray-400 font-mono truncate">{h.filename}</span>
                  )}
                </div>
                <span className="text-xs text-gray-500 shrink-0">{h.rows_imported.toLocaleString()} rows</span>
                {h.source === 'email' ? (
                  <span className="inline-flex items-center gap-1 text-xs font-medium text-blue-700 bg-blue-100 px-2 py-0.5 rounded-full shrink-0">
                    <Mail size={11} /> via email
                  </span>
                ) : (
                  h.uploaded_by && h.uploaded_by !== 'Unknown' && (
                    <span className="text-xs text-gray-400 shrink-0">by {h.uploaded_by}</span>
                  )
                )}
                {i === 0 && warehouse !== 'all' && (
                  <span className="text-xs font-medium text-green-700 bg-green-100 px-2 py-0.5 rounded-full shrink-0">current</span>
                )}
              </div>
            ))}
          </div>
        </Card>
      )}

      {/* Upload button when no history yet */}
      {history.length === 0 && currentWarehouse && (
        <div className="flex justify-end">
          <label className={`inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-lg cursor-pointer transition-colors ${uploading ? 'bg-gray-100 text-gray-400 cursor-not-allowed' : 'bg-primary-600 text-white hover:bg-primary-700'}`}>
            <Upload size={15} />
            {uploading ? 'Uploading...' : `Upload ${currentWarehouse?.name || ''} stock`}
            <input type="file" accept=".csv,.xlsx" className="hidden" disabled={uploading} onChange={handleUpload} />
          </label>
        </div>
      )}

      <Card>
        <div className="p-4 border-b border-gray-100">
          <div className="flex items-center gap-3 flex-wrap">
            <div className="flex-1 min-w-[200px] max-w-sm">
              <SearchBar value={search} onChange={v => setSearch(v)} placeholder="Search article or description..." />
            </div>

            {/* Grouped / Ungrouped toggle */}
            <div className="flex items-center gap-1 bg-gray-100 p-1 rounded-lg text-sm">
              <button
                onClick={() => setGrouped(false)}
                className={`px-3 py-1 rounded-md font-medium transition-colors ${!grouped ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
              >
                Ungrouped
              </button>
              <button
                onClick={() => setGrouped(true)}
                className={`px-3 py-1 rounded-md font-medium transition-colors ${grouped ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}
              >
                Grouped
              </button>
            </div>

            <span className="text-sm text-gray-500">{rowCount} {grouped ? 'articles' : 'rows'}</span>
            {lastUpload && (
              <span className="text-xs text-gray-400">Data as of {fmtDateTime(lastUpload.uploaded_at)}</span>
            )}
          </div>
        </div>

        {loading ? (
          <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" /></div>
        ) : displayRows.length === 0 ? (
          <EmptyState
            icon={<Warehouse size={24} />}
            title="No warehouse stock data"
            description={currentWarehouse ? `Upload ${currentWarehouse.name}'s stock file (CSV or Excel) to view its stock levels.` : 'Pick a warehouse above and upload its stock file (CSV or Excel).'}
            action={currentWarehouse &&
              <label className="inline-flex items-center gap-2 px-3 py-1.5 text-sm font-medium rounded-lg bg-primary-600 text-white hover:bg-primary-700 cursor-pointer">
                <Upload size={14} /> Upload {currentWarehouse?.name || ''} stock
                <input type="file" accept=".csv,.xlsx" className="hidden" onChange={handleUpload} />
              </label>
            }
          />
        ) : grouped ? (
          /* ── Grouped view ── */
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="text-left px-4 py-3 font-medium text-gray-600 w-8"></th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Principal</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Article</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Name</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Description</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Pallets</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Total Stock</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Pkg</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Gross Wt (kg)</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Nett Wt (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {(displayRows as any[]).map((row) => {
                  const isExpanded = expandedArticles.has(row.key);
                  const batches = batchLinksByArticle[row.article] || [];
                  return (
                    <>
                      <tr
                        key={row.key}
                        className="hover:bg-gray-50 cursor-pointer"
                        onClick={() => setExpandedArticles(prev => {
                          const next = new Set(prev);
                          if (next.has(row.key)) next.delete(row.key); else next.add(row.key);
                          return next;
                        })}
                      >
                        <td className="px-4 py-3 text-gray-400">
                          {isExpanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                        </td>
                        <td className="px-4 py-3 text-xs text-gray-400">{row.principal || '—'}</td>
                        <td className="px-4 py-3 font-mono text-xs text-gray-900">{row.article}</td>
                        <td className="px-4 py-3 text-gray-600">{row.searchname || '—'}</td>
                        <td className="px-4 py-3">
                          <span className="font-medium text-gray-900">{row.description || '—'}</span>
                          {batches.length > 0 && batches.map(bn => (
                            <span key={bn} className="ml-2 inline-flex items-center gap-1 px-1.5 py-0.5 rounded text-xs font-medium bg-indigo-100 text-indigo-700">
                              <Tag size={10} />{bn}
                            </span>
                          ))}
                        </td>
                        <td className="px-4 py-3 text-right text-gray-700">{row.pallets}</td>
                        <td className="px-4 py-3 text-right font-bold text-gray-900">{fmtNum(row.stock)}</td>
                        <td className="px-4 py-3"><span className="font-mono text-xs uppercase text-gray-500">{row.pc || '—'}</span></td>
                        <td className="px-4 py-3 text-right text-gray-700">{fmtNum(row.gross_weight)}</td>
                        <td className="px-4 py-3 text-right text-gray-700">{fmtNum(row.nett_weight)}</td>
                      </tr>
                      {isExpanded && row.items.map((item: any, idx: number) => (
                        <tr key={`${row.key}-sub-${idx}`} className="bg-indigo-50/40 text-xs border-b border-indigo-100/50">
                          <td className="px-4 py-2" />
                          <td className="px-4 py-2 font-mono text-indigo-600">{item.batch_number || '—'}{warehouse === 'all' && item.warehouse_name && <span className="ml-1 font-sans text-gray-500">· {item.warehouse_name}</span>}</td>
                          <td className="px-4 py-2 font-mono text-gray-900">{item.article}</td>
                          <td className="px-4 py-2 text-gray-500">{item.searchname || '—'}</td>
                          <td className="px-4 py-2 text-gray-600 italic">{item.description || '—'}</td>
                          <td className="px-4 py-2 text-right text-gray-400">1</td>
                          <td className="px-4 py-2 text-right font-medium text-gray-800">{fmtNum(item.stock)}</td>
                          <td className="px-4 py-2"><span className="font-mono uppercase text-gray-400">{item.pc || '—'}</span></td>
                          <td className="px-4 py-2 text-right text-gray-500">{fmtNum(item.gross_weight)}</td>
                          <td className="px-4 py-2 text-right text-gray-500">{fmtNum(item.nett_weight)}</td>
                        </tr>
                      ))}
                    </>
                  );
                })}
              </tbody>
              {totalsRow(5, true)}
            </table>
          </div>
        ) : (
          /* ── Ungrouped view ── */
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b border-gray-100 bg-gray-50">
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Batch</th>
                  {warehouse === 'all' && <th className="text-left px-4 py-3 font-medium text-gray-600">Warehouse</th>}
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Principal</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Article</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Name</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Description</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Stock</th>
                  <th className="text-left px-4 py-3 font-medium text-gray-600">Pkg</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Gross Wt (kg)</th>
                  <th className="text-right px-4 py-3 font-medium text-gray-600">Nett Wt (kg)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-100">
                {(displayRows as any[]).map((row, i) => (
                  <tr key={i} className="hover:bg-gray-50">
                    <td className="px-4 py-3 text-xs font-mono text-indigo-700">{row.batch_number || '—'}</td>
                    {warehouse === 'all' && <td className="px-4 py-3 text-xs font-medium text-gray-700">{row.warehouse_name || '—'}</td>}
                    <td className="px-4 py-3 text-xs text-gray-400">{row.principal || '—'}</td>
                    <td className="px-4 py-3 font-mono text-xs text-gray-900">{row.article}</td>
                    <td className="px-4 py-3 text-gray-600">{row.searchname || '—'}</td>
                    <td className="px-4 py-3 font-medium text-gray-900">{row.description || '—'}</td>
                    <td className="px-4 py-3 text-right font-bold text-gray-900">{fmtNum(row.stock)}</td>
                    <td className="px-4 py-3"><span className="font-mono text-xs uppercase text-gray-500">{row.pc || '—'}</span></td>
                    <td className="px-4 py-3 text-right text-gray-700">{fmtNum(row.gross_weight)}</td>
                    <td className="px-4 py-3 text-right text-gray-700">{fmtNum(row.nett_weight)}</td>
                  </tr>
                ))}
              </tbody>
              {totalsRow(warehouse === 'all' ? 6 : 5, false)}
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

// ─── Batches Tab ──────────────────────────────────────────────────────────────

const BATCH_CATEGORIES = ['TripleW Product', 'Ingredient', 'Sample', 'Other'] as const;
type BatchSortKey = 'batch_number' | 'product' | 'category' | 'documents' | 'notes' | 'created_at';

const fieldCls = 'block w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 shadow-sm focus:outline-none focus:ring-2 focus:ring-primary-500 focus:border-primary-500';

/** Pill buttons, as on the New NCO window. */
function ChoicePills<T extends string>({ value, options, onChange }: {
  value: T; options: ReadonlyArray<readonly [T, string]>; onChange: (v: T) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      {options.map(([code, label]) => (
        <button key={label} type="button" onClick={() => onChange(code)}
          className={`px-3 py-1 text-xs font-medium rounded-full border transition-colors ${
            value === code ? 'bg-primary-600 text-white border-primary-600' : 'bg-white text-gray-600 border-gray-300 hover:bg-gray-50'
          }`}>
          {label}
        </button>
      ))}
    </div>
  );
}

function BatchesTab() {
  const { addToast } = useToast();
  const [batches, setBatches] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [showModal, setShowModal] = useState(false);
  const [editing, setEditing] = useState<any>(null);
  const [deleteId, setDeleteId] = useState<number | null>(null);
  const [form, setForm] = useState({ batch_number: '', product: '', category: '', notes: '', is_finished: false });
  // New batch window: a COA to attach on create, and a product added on the spot
  const [coaFile, setCoaFile] = useState<File | null>(null);
  const [newProduct, setNewProduct] = useState<{ name: string; sku: string } | null>(null);
  const [savingProduct, setSavingProduct] = useState(false);
  // Search, filters and sorting of the list
  const [search, setSearch] = useState('');
  const [catFilter, setCatFilter] = useState('');
  const [coaFilter, setCoaFilter] = useState<'' | 'with' | 'without'>('');
  const [sort, setSort] = useState<{ key: BatchSortKey; dir: 'asc' | 'desc' }>({ key: 'batch_number', dir: 'asc' });
  const toggleSort = (key: BatchSortKey) => setSort(prev => ({ key, dir: prev.key === key && prev.dir === 'asc' ? 'desc' : 'asc' }));
  const [saving, setSaving] = useState(false);
  const [productNames, setProductNames] = useState<string[]>([]);
  // Document management
  const [addingDocBatchId, setAddingDocBatchId] = useState<number | null>(null);
  const [docName, setDocName] = useState('');
  const [docUploading, setDocUploading] = useState<number | null>(null);
  const [docDeleting, setDocDeleting] = useState<number | null>(null);

  const fetchBatches = () => {
    setLoading(true);
    api.get('/inventory/batches')
      .then(res => setBatches(res.data))
      .finally(() => setLoading(false));
  };

  useEffect(() => {
    fetchBatches();
    api.get('/products', { params: { limit: 10000 } })
      .then(res => setProductNames((res.data.data || []).map((p: any) => p.name).filter(Boolean)))
      .catch(() => {});
  }, []);

  const openCreate = () => {
    setEditing(null);
    setForm({ batch_number: '', product: '', category: '', notes: '', is_finished: false });
    setCoaFile(null);
    setNewProduct(null);
    setShowModal(true);
  };

  const openEdit = (batch: any) => {
    setEditing(batch);
    setForm({ batch_number: batch.batch_number || '', product: batch.product || '', category: batch.category || '', notes: batch.notes || '', is_finished: !!batch.is_finished });
    setCoaFile(null);
    setNewProduct(null);
    setShowModal(true);
  };

  const handleSave = async () => {
    if (!form.batch_number.trim()) { addToast('Batch number is required', 'error'); return; }
    setSaving(true);
    try {
      if (editing) {
        await api.put(`/inventory/batches/${editing.id}`, form);
        addToast('Batch updated', 'success');
      } else {
        const { data } = await api.post('/inventory/batches', form);
        if (coaFile) {
          const fd = new FormData();
          fd.append('file', coaFile);
          fd.append('document_type', 'coa');
          fd.append('document_name', 'COA');
          try {
            await api.post(`/inventory/batches/${data.id}/documents`, fd, { headers: { 'Content-Type': 'multipart/form-data' } });
          } catch (err: any) {
            addToast(`Batch created, but the COA didn't upload: ${err.response?.data?.error || 'try again from the list'}`, 'error');
          }
        }
        addToast(`Batch ${data.batch_number} created`, 'success');
        if (form.is_finished !== (batchTab === 'finished')) setBatchTab(form.is_finished ? 'finished' : 'ongoing');
      }
      setShowModal(false);
      fetchBatches();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to save', 'error');
    } finally { setSaving(false); }
  };

  /** A product typed in the window is added to Products and chosen for the batch. */
  const addProduct = async () => {
    if (!newProduct?.name.trim()) return;
    setSavingProduct(true);
    try {
      const { data } = await api.post('/products', { name: newProduct.name.trim(), sku: newProduct.sku.trim() || null });
      setProductNames(prev => [...prev, data.name].sort((a, b) => a.localeCompare(b)));
      setForm(f => ({ ...f, product: data.name }));
      setNewProduct(null);
      addToast(`${data.name} added to Products`, 'success');
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Could not add the product', 'error');
    } finally {
      setSavingProduct(false);
    }
  };

  const handleDelete = async () => {
    if (!deleteId) return;
    try {
      await api.delete(`/inventory/batches/${deleteId}`);
      addToast('Batch deleted', 'success');
      fetchBatches();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete', 'error');
    }
    setDeleteId(null);
  };

  const handleUploadDoc = async (batchId: number, type: 'coa' | 'other', name: string, file: File) => {
    setDocUploading(batchId);
    try {
      const fd = new FormData();
      fd.append('file', file);
      fd.append('document_type', type);
      if (name) fd.append('document_name', name);
      await api.post(`/inventory/batches/${batchId}/documents`, fd, {
        headers: { 'Content-Type': 'multipart/form-data' },
      });
      addToast('Document uploaded', 'success');
      fetchBatches();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Upload failed', 'error');
    } finally {
      setDocUploading(null);
      setAddingDocBatchId(null);
      setDocName('');
    }
  };

  const handleDeleteDoc = async (docId: number) => {
    setDocDeleting(docId);
    try {
      await api.delete(`/inventory/batches/documents/${docId}`);
      addToast('Document removed', 'success');
      fetchBatches();
    } catch (err: any) {
      addToast(err.response?.data?.error || 'Failed to delete document', 'error');
    } finally { setDocDeleting(null); }
  };

  const downloadDoc = async (filePath: string, fileName: string) => {
    try {
      const resp = await api.get(`/files/batch-documents/${filePath}`, { responseType: 'blob' });
      const url = URL.createObjectURL(new Blob([resp.data]));
      const a = document.createElement('a');
      a.href = url; a.download = fileName; a.click();
      URL.revokeObjectURL(url);
    } catch { addToast('Failed to download file', 'error'); }
  };

  const toggleFinished = async (batchId: number) => {
    try {
      const { data } = await api.patch(`/inventory/batches/${batchId}/toggle-finished`);
      setBatches(prev => prev.map(b => b.id === batchId ? { ...b, is_finished: data.is_finished } : b));
      addToast(data.is_finished ? 'Batch marked as finished' : 'Batch moved back to ongoing', 'success');
    } catch { addToast('Failed to update batch', 'error'); }
  };

  const [batchTab, setBatchTab] = useState<'ongoing' | 'finished'>('ongoing');

  const ongoingBatches = batches.filter(b => !b.is_finished);
  const finishedBatches = batches.filter(b => b.is_finished);
  const term = search.trim().toLowerCase();
  const hasCoa = (b: any) => (b.documents || []).some((d: any) => d.document_type === 'coa');
  const visibleBatches = (batchTab === 'ongoing' ? ongoingBatches : finishedBatches)
    .filter(b => !term || [b.batch_number, b.product, b.category, b.notes, ...(b.documents || []).map((d: any) => d.document_name || d.file_name)]
      .some(v => String(v || '').toLowerCase().includes(term)))
    .filter(b => !catFilter || (catFilter === '__none' ? !b.category : b.category === catFilter))
    .filter(b => !coaFilter || (coaFilter === 'with' ? hasCoa(b) : !hasCoa(b)))
    .sort((a, b) => {
      const val = (x: any): string | number => sort.key === 'documents' ? (x.documents || []).length : String(x[sort.key] || '').toLowerCase();
      const x = val(a), y = val(b);
      if (x === '' && y !== '') return 1;
      if (y === '' && x !== '') return -1;
      const c = typeof x === 'number' && typeof y === 'number' ? x - y : String(x).localeCompare(String(y), undefined, { numeric: true });
      return sort.dir === 'asc' ? c : -c;
    });
  const filtersOn = !!(term || catFilter || coaFilter);

  const SortTh = ({ k, label, className = '' }: { k: BatchSortKey; label: string; className?: string }) => (
    <th className={`text-left px-3 sm:px-4 py-3 font-medium text-gray-600 ${className}`}>
      <button type="button" onClick={() => toggleSort(k)} className="inline-flex items-center gap-1 hover:text-gray-900">
        {label}
        {sort.key === k ? (sort.dir === 'asc' ? <ChevronUp size={12} /> : <ChevronDown size={12} />) : <ChevronsUpDown size={12} className="text-gray-300" />}
      </button>
    </th>
  );

  const renderBatchTable = (items: any[], isFinished: boolean) => (
    <div className="overflow-x-auto">
      <table className="w-full text-sm">
        <thead>
          <tr className="border-b border-gray-100 bg-gray-50">
            <SortTh k="batch_number" label="Batch #" className="w-32 sm:w-40" />
            <SortTh k="product" label="Product" />
            <SortTh k="category" label="Category" className="w-36 sm:w-44 hidden sm:table-cell" />
            <SortTh k="documents" label="Documents" className="hidden md:table-cell" />
            <SortTh k="notes" label="Comment" className="hidden lg:table-cell" />
            <th className="text-right px-3 sm:px-4 py-3 font-medium text-gray-600 w-24 sm:w-28">Actions</th>
          </tr>
        </thead>
        <tbody className="divide-y divide-gray-100">
          {items.map(batch => (
            <tr key={batch.id} className="hover:bg-gray-50 align-top">
              <td className="px-3 sm:px-4 py-3 font-semibold text-gray-900 font-mono text-xs">{batch.batch_number}</td>
              <td className="px-3 sm:px-4 py-3 text-gray-700">
                {batch.product || <span className="text-gray-400">—</span>}
                {/* Show category on mobile under product */}
                <span className="block sm:hidden text-xs text-gray-400 mt-0.5">{batch.category || ''}</span>
              </td>
              <td className="px-3 sm:px-4 py-3 hidden sm:table-cell">
                <select
                  value={batch.category || ''}
                  onChange={async e => {
                    const category = e.target.value;
                    try {
                      await api.put(`/inventory/batches/${batch.id}`, { category });
                      setBatches(prev => prev.map(b => b.id === batch.id ? { ...b, category } : b));
                    } catch { addToast('Failed to update category', 'error'); }
                  }}
                  className="text-sm border border-gray-200 rounded-lg px-2 py-1 bg-white focus:outline-none focus:ring-2 focus:ring-primary-500 text-gray-700"
                >
                  <option value="">— select —</option>
                  {BATCH_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
                  {batch.category && !(BATCH_CATEGORIES as readonly string[]).includes(batch.category) && <option value={batch.category}>{batch.category}</option>}
                </select>
              </td>
              <td className="px-3 sm:px-4 py-3 hidden md:table-cell">
                <div className="flex flex-wrap gap-1.5 items-center">
                  {(batch.documents || []).map((doc: any) => (
                    <span key={doc.id} className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full text-xs font-medium bg-sky-50 text-sky-700 border border-sky-200">
                      <Tag size={10} className="shrink-0" />
                      {doc.document_type === 'coa' ? 'COA' : (doc.document_name || 'Document')}
                      <button
                        onClick={() => downloadDoc(doc.file_path, doc.file_name)}
                        className="text-sky-400 hover:text-sky-700 p-0.5"
                        title="Download"
                      ><Download size={11} /></button>
                      <button
                        onClick={() => handleDeleteDoc(doc.id)}
                        disabled={docDeleting === doc.id}
                        className="text-sky-300 hover:text-red-500 p-0.5 leading-none disabled:opacity-50"
                        title="Remove"
                      >{docDeleting === doc.id ? <Loader2 size={10} className="animate-spin" /> : '×'}</button>
                    </span>
                  ))}
                  <label className={`cursor-pointer text-xs px-2 py-0.5 border border-dashed rounded-full transition-colors ${
                    docUploading === batch.id ? 'border-sky-300 text-sky-400 cursor-not-allowed' : 'border-blue-300 text-blue-600 hover:bg-blue-50'
                  }`}>
                    {docUploading === batch.id ? <Loader2 size={12} className="animate-spin inline" /> : '+ COA'}
                    <input
                      type="file"
                      className="hidden"
                      disabled={docUploading === batch.id}
                      onChange={e => {
                        if (e.target.files?.[0]) handleUploadDoc(batch.id, 'coa', 'COA', e.target.files[0]);
                        e.target.value = '';
                      }}
                    />
                  </label>
                  {addingDocBatchId === batch.id ? (
                    <span className="inline-flex items-center gap-1.5 bg-gray-50 border border-gray-200 rounded-lg px-2 py-1">
                      <input
                        type="text"
                        value={docName}
                        onChange={e => setDocName(e.target.value)}
                        placeholder="Document name"
                        className="text-xs border border-gray-300 rounded px-1.5 py-0.5 w-28 focus:outline-none focus:ring-1 focus:ring-primary-500"
                        autoFocus
                      />
                      <label className={`cursor-pointer text-xs px-2 py-0.5 rounded transition-colors ${
                        docName.trim() ? 'bg-gray-700 text-white hover:bg-gray-800 cursor-pointer' : 'bg-gray-200 text-gray-400 cursor-not-allowed'
                      }`}>
                        Choose file
                        <input
                          type="file"
                          className="hidden"
                          disabled={!docName.trim()}
                          onChange={e => {
                            if (e.target.files?.[0] && docName.trim()) {
                              handleUploadDoc(batch.id, 'other', docName.trim(), e.target.files[0]);
                            }
                            e.target.value = '';
                          }}
                        />
                      </label>
                      <button
                        onClick={() => { setAddingDocBatchId(null); setDocName(''); }}
                        className="text-xs text-gray-400 hover:text-gray-600"
                      >✕</button>
                    </span>
                  ) : (
                    <button
                      onClick={() => { setAddingDocBatchId(batch.id); setDocName(''); }}
                      className="text-xs px-2 py-0.5 border border-dashed border-gray-300 rounded-full text-gray-400 hover:text-gray-600 hover:border-gray-400"
                    >+ Document</button>
                  )}
                </div>
              </td>
              <td className="px-3 sm:px-4 py-3 hidden lg:table-cell text-xs text-gray-600 whitespace-pre-line max-w-xs">
                {batch.notes || <span className="text-gray-400">—</span>}
              </td>
              <td className="px-3 sm:px-4 py-3">
                <div className="flex items-center justify-end gap-1">
                  <button
                    onClick={() => toggleFinished(batch.id)}
                    className={`p-1.5 rounded ${isFinished ? 'text-gray-400 hover:text-blue-600' : 'text-gray-400 hover:text-green-600'}`}
                    title={isFinished ? 'Move to ongoing' : 'Mark as finished'}
                  >
                    {isFinished ? <ArchiveRestore size={15} /> : <CheckCircle2 size={15} />}
                  </button>
                  <button onClick={() => openEdit(batch)} className="p-1.5 text-gray-400 hover:text-primary-600 rounded"><Pencil size={15} /></button>
                  <button onClick={() => setDeleteId(batch.id)} className="p-1.5 text-gray-400 hover:text-red-600 rounded"><Trash2 size={15} /></button>
                </div>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <div className="flex border-b border-gray-200">
          {(['ongoing', 'finished'] as const).map(tab => (
            <button
              key={tab}
              onClick={() => setBatchTab(tab)}
              className={`px-5 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors ${
                batchTab === tab
                  ? 'border-primary-600 text-primary-700'
                  : 'border-transparent text-gray-500 hover:text-gray-700 hover:border-gray-300'
              }`}
            >
              {tab === 'ongoing' ? 'Ongoing Batches' : 'Finished Batches'}
              <span className="ml-1.5 text-xs text-gray-400">
                ({tab === 'ongoing' ? ongoingBatches.length : finishedBatches.length})
              </span>
            </button>
          ))}
        </div>
        <Button onClick={openCreate}><Plus size={16} /> Add Batch</Button>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <div className="flex-1 min-w-[200px] max-w-sm">
          <SearchBar value={search} onChange={v => setSearch(v)} placeholder="Search batch, product, comment, document…" />
        </div>
        <select value={catFilter} onChange={e => setCatFilter(e.target.value)}
          className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-primary-500">
          <option value="">All categories</option>
          {BATCH_CATEGORIES.map(c => <option key={c} value={c}>{c}</option>)}
          <option value="__none">No category</option>
        </select>
        <select value={coaFilter} onChange={e => setCoaFilter(e.target.value as any)}
          className="rounded-lg border border-gray-300 bg-white px-3 py-2 text-sm text-gray-700 focus:outline-none focus:ring-2 focus:ring-primary-500">
          <option value="">With or without COA</option>
          <option value="with">With a COA</option>
          <option value="without">Without a COA</option>
        </select>
        {filtersOn && (
          <button onClick={() => { setSearch(''); setCatFilter(''); setCoaFilter(''); }} className="text-sm text-gray-500 hover:text-gray-700">Clear</button>
        )}
        <span className="text-sm text-gray-500 ml-auto">{visibleBatches.length} batch{visibleBatches.length === 1 ? '' : 'es'}</span>
      </div>

      {loading ? (
        <div className="flex justify-center py-12"><div className="animate-spin rounded-full h-6 w-6 border-b-2 border-primary-600" /></div>
      ) : batches.length === 0 ? (
        <Card>
          <EmptyState
            icon={<Package size={24} />}
            title="No batches"
            description="Batches are created automatically when warehouse stock is uploaded, or add them manually."
            action={<Button onClick={openCreate} size="sm"><Plus size={14} /> Add Batch</Button>}
          />
        </Card>
      ) : (
        <Card>
          {visibleBatches.length === 0 ? (
            <p className="px-4 py-12 text-center text-sm text-gray-400">
              {filtersOn ? 'No batches match the search / filters' : batchTab === 'ongoing' ? 'No ongoing batches' : 'No finished batches'}
            </p>
          ) : renderBatchTable(visibleBatches, batchTab === 'finished')}
        </Card>
      )}

      <Modal open={showModal} onClose={() => !saving && setShowModal(false)} title={editing ? `Edit batch ${editing.batch_number}` : 'New batch'} size="md">
        <div className="space-y-4">
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1">
              <label className="block text-xs font-medium text-gray-500">Batch number</label>
              <input value={form.batch_number} onChange={e => setForm({ ...form, batch_number: e.target.value })}
                placeholder="e.g. B-2026-001" autoFocus={!editing} className={`${fieldCls} font-semibold`} />
              <p className="text-[11px] text-gray-400">The lot number as printed on the goods and the COA.</p>
            </div>
            <div className="space-y-1">
              <label className="block text-xs font-medium text-gray-500">Status</label>
              <ChoicePills value={form.is_finished ? 'finished' : 'ongoing'} onChange={v => setForm({ ...form, is_finished: v === 'finished' })}
                options={[['ongoing', 'Ongoing'], ['finished', 'Finished']] as const} />
            </div>
          </div>

          <div className="space-y-1">
            <label className="block text-xs font-medium text-gray-500">Category</label>
            <ChoicePills value={form.category} onChange={v => setForm({ ...form, category: v })}
              options={BATCH_CATEGORIES.map(c => [c, c] as const)} />
          </div>

          <div className="space-y-1">
            <div className="flex items-center justify-between">
              <label className="block text-xs font-medium text-gray-500">Product</label>
              {!newProduct && (
                <button type="button" onClick={() => setNewProduct({ name: '', sku: '' })}
                  className="inline-flex items-center gap-1 text-xs text-primary-600 hover:text-primary-700">
                  <PackagePlus size={12} /> New product
                </button>
              )}
            </div>
            {!newProduct ? (
              <select value={form.product} onChange={e => setForm({ ...form, product: e.target.value })} className={fieldCls}>
                <option value="">Choose the product…</option>
                {form.product && !productNames.includes(form.product) && (
                  <option value={form.product}>{form.product} (not in Products)</option>
                )}
                {productNames.map(name => <option key={name} value={name}>{name}</option>)}
              </select>
            ) : (
              <div className="space-y-2 rounded-lg border border-primary-200 bg-primary-50/40 p-3">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-semibold text-gray-700">New product</span>
                  <button type="button" onClick={() => setNewProduct(null)} className="text-gray-400 hover:text-gray-600" title="Cancel"><X size={14} /></button>
                </div>
                <div className="grid grid-cols-2 gap-2">
                  <input value={newProduct.name} onChange={e => setNewProduct({ ...newProduct, name: e.target.value })} placeholder="Name *" className={fieldCls} autoFocus />
                  <input value={newProduct.sku} onChange={e => setNewProduct({ ...newProduct, sku: e.target.value })} placeholder="Product code" className={fieldCls} />
                </div>
                <div className="flex justify-end">
                  <Button size="sm" onClick={addProduct} disabled={savingProduct || !newProduct.name.trim()}>
                    {savingProduct ? <Loader2 size={14} className="animate-spin" /> : <PackagePlus size={14} />} Add product
                  </Button>
                </div>
              </div>
            )}
          </div>

          {!editing && (
            <div className="space-y-1">
              <label className="block text-xs font-medium text-gray-500">COA (optional)</label>
              <label className="flex items-center gap-2 rounded-lg border border-dashed border-gray-300 px-3 py-2 text-sm text-gray-600 cursor-pointer hover:bg-gray-50">
                <Upload size={14} className="text-gray-400" />
                <span className="truncate">{coaFile ? coaFile.name : 'Choose the certificate of analysis…'}</span>
                {coaFile && <button type="button" onClick={e => { e.preventDefault(); setCoaFile(null); }} className="ml-auto text-gray-400 hover:text-gray-600"><X size={14} /></button>}
                <input type="file" className="hidden" accept=".pdf,.jpg,.jpeg,.png,.webp,.doc,.docx,.xls,.xlsx"
                  onChange={e => { setCoaFile(e.target.files?.[0] || null); e.target.value = ''; }} />
              </label>
              <p className="text-[11px] text-gray-400">More documents can be added from the list afterwards.</p>
            </div>
          )}

          <div className="space-y-1">
            <label className="block text-xs font-medium text-gray-500">Comment</label>
            <textarea value={form.notes} onChange={e => setForm({ ...form, notes: e.target.value })} rows={3}
              placeholder="Anything worth knowing about this batch" className={fieldCls} />
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <Button variant="secondary" onClick={() => setShowModal(false)} disabled={saving}>Cancel</Button>
            <Button onClick={handleSave} disabled={saving || !form.batch_number.trim() || !!newProduct}>
              {saving && <Loader2 size={14} className="animate-spin" />} {editing ? 'Save' : 'Create'}
            </Button>
          </div>
        </div>
      </Modal>

      <ConfirmDialog
        open={deleteId !== null}
        onClose={() => setDeleteId(null)}
        onConfirm={handleDelete}
        title="Delete Batch"
        message="Are you sure you want to delete this batch? All documents will also be removed."
        confirmLabel="Delete"
      />
    </div>
  );
}

// ─── Main Page ────────────────────────────────────────────────────────────────

type InventoryTabId = 'warehouse' | 'products' | 'packaging' | 'batches' | 'documents';

const tabs: { id: InventoryTabId; label: string }[] = [
  { id: 'warehouse', label: 'Warehouse Stock' },
  { id: 'products', label: 'Products' },
  { id: 'packaging', label: 'Packaging' },
  { id: 'batches', label: 'Batches' },
  { id: 'documents', label: 'Documents' },
];

export default function InventoryPage() {
  // ?tab=documents opens a tab directly (e.g. from an operation's Add from library)
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab') as InventoryTabId | null;
  const activeTab: InventoryTabId = tabs.some(t => t.id === tabParam) ? tabParam! : 'warehouse';
  const setActiveTab = (id: InventoryTabId) => setParams(id === 'warehouse' ? {} : { tab: id }, { replace: true });

  return (
    <div className="space-y-4">
      <h1 className="text-xl sm:text-2xl font-bold text-gray-900">Inventory</h1>
      <div className="flex gap-1 bg-gray-100 p-1 rounded-lg w-fit overflow-x-auto max-w-full">
        {tabs.map(t => (
          <button
            key={t.id}
            onClick={() => setActiveTab(t.id)}
            className={`px-3 sm:px-4 py-1.5 rounded-md text-xs sm:text-sm font-medium transition-colors whitespace-nowrap ${
              activeTab === t.id
                ? 'bg-white text-gray-900 shadow-sm'
                : 'text-gray-600 hover:text-gray-900'
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {activeTab === 'warehouse' && <WarehouseStockTab />}
      {activeTab === 'products' && <ProductsTab />}
      {activeTab === 'packaging' && <PackagingTab />}
      {activeTab === 'batches' && <BatchesTab />}
      {activeTab === 'documents' && <ProductDocumentsTab />}
    </div>
  );
}
