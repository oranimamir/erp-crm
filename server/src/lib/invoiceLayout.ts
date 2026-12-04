/**
 * Per-customer Commercial Invoice layout.
 *
 * Every customer receives a slightly different invoice: Faravelli's says
 * "Invoice#" and carries a lot number, La Mesta's says "Commercial Invoice#"
 * and a product reference, Astron's prints the HS code inside the line and
 * totals the quantity, Distribuidora's has an Insurance line, Independent
 * Chemical's columns are priced per lb. Rather than hard-code those, the shape
 * of the document is data: a layout saved on the customer's document profile,
 * seeded from the last invoice they actually received and editable afterwards.
 *
 * A layout only ever *arranges* — every value still comes from the invoice
 * record, so an unknown or partial layout degrades to DEFAULT_LAYOUT.
 */

/** A row in the meta column: a label, and which field fills it. */
export type MetaField =
  | 'doc_date' | 'doc_number' | 'sq_number' | 'po_number' | 'operation_number'
  | 'our_ref' | 'client_code' | 'attention' | 'product_reference';

/** A row in the detail panel under the table. */
export type DetailField =
  | 'delivery' | 'delivery_address' | 'delivery_contact' | 'delivery_date_text'
  | 'payment_terms' | 'incoterm' | 'remarks';

/** A row in the totals block. `total` is always subtotal + freight + insurance + vat. */
export type TotalField = 'subtotal' | 'freight' | 'insurance' | 'vat' | 'total';

const CHARGE_LABELS: Record<'freight' | 'insurance' | 'vat', string> = { freight: 'Freight', insurance: 'Insurance', vat: 'Vat' };

/**
 * The totals rows to print: the layout's, plus a row for any charge that has a
 * value but no row of its own (insurance goes under freight, freight under the
 * subtotal, VAT before the total) — the total always includes them, so the
 * block must show them.
 */
export function totalRowsWithCharges<T extends { label: string; field: TotalField }>(
  rows: T[], amounts: { freight: number; insurance: number; vat: number },
): Array<{ label: string; field: TotalField }> {
  const out: Array<{ label: string; field: TotalField }> = rows.map(r => ({ label: r.label, field: r.field }));
  if (!out.length) return out;
  const has = (f: TotalField) => out.some(r => r.field === f);
  const insertAfter = (field: TotalField, after: TotalField[]) => {
    let at = -1;
    for (const a of after) { const i = out.map(r => r.field).lastIndexOf(a); if (i > at) at = i; }
    if (at < 0) { const t = out.findIndex(r => r.field === 'total'); at = t < 0 ? out.length - 1 : t - 1; }
    out.splice(at + 1, 0, { label: CHARGE_LABELS[field as 'freight' | 'insurance' | 'vat'], field });
  };
  if (amounts.freight && !has('freight')) insertAfter('freight', ['subtotal']);
  if (amounts.insurance && !has('insurance')) insertAfter('insurance', ['subtotal', 'freight']);
  if (amounts.vat && !has('vat')) insertAfter('vat', ['subtotal', 'freight', 'insurance']);
  return out;
}

export type ColumnKey =
  | 'line' | 'reference' | 'commercial_name' | 'packaging' | 'packing_note'
  | 'hs_code' | 'lot' | 'quantity' | 'unit_price' | 'amount';

export interface LayoutRow<F extends string> { label: string; field: F }
export interface LayoutColumn { key: ColumnKey; label: string; width: number }

export interface InvoiceLayout {
  /** Document heading beside the number — "Commercial Invoice", "Invoice", "Factura comercial". */
  title: string;
  /** Right-hand meta column, in print order. */
  meta: Array<LayoutRow<MetaField>>;
  /** Left-hand client block labels. */
  labels: { to: string; contact: string; address: string; tax: string; eori: string };
  /** The line-item table. Widths are points and are normalised to the page. */
  columns: LayoutColumn[];
  /** Where a line's HS code prints: inside its row, in the detail panel, or nowhere. */
  hs_code: 'line' | 'panel' | 'off';
  /** Lot number under the commercial name. */
  show_lot: boolean;
  /** The free note under a line ("80 drums on 20 pallets"). */
  show_line_note: boolean;
  /** Long product description in the detail panel. */
  show_description: boolean;
  /** A totals row across the table summing quantity and amount. */
  show_quantity_total: boolean;
  details: Array<LayoutRow<DetailField>>;
  totals: Array<LayoutRow<TotalField>>;
  /** Manufacturer / country of origin block. */
  origin: boolean;
  terms_heading: string;
  bank_heading: string;
  /**
   * Run IBAN, BIC and the bank address together on one line instead of one per
   * line. The order confirmation is set this way so its footer stays on the
   * first page; the invoices all list them separately.
   */
  bank_inline: boolean;
  /** Print the bank block at all (sample invoices are never paid, so they leave it off). */
  show_bank: boolean;
  /**
   * 2 = the HS code, lot and packing columns exist. Layouts saved before then
   * get those columns added once; after that, removing one sticks.
   */
  columns_version: number;
}

/** docx gridCol twips / 20 -> points (766, 1744, 2430, 1440, 1440, 1620, 1350). */
export const ORIGINAL_COLUMNS: LayoutColumn[] = [
  { key: 'line', label: 'Line', width: 38.3 },
  { key: 'reference', label: 'Reference', width: 87.2 },
  { key: 'commercial_name', label: 'Commercial name', width: 121.5 },
  { key: 'packaging', label: 'Packaging', width: 72 },
  { key: 'quantity', label: 'Quantity', width: 72 },
  { key: 'unit_price', label: 'Unit price', width: 81 },
  { key: 'amount', label: 'Amount', width: 67.5 },
];

/** The per-line details every invoice lists in their own columns. */
const DETAIL_COLUMNS: LayoutColumn[] = [
  { key: 'packing_note', label: 'Packing', width: 60 },
  { key: 'hs_code', label: 'HS code', width: 52 },
  { key: 'lot', label: 'Lot', width: 58 },
];

/** Ten columns on an A4 width — narrower than the docx seven, and set smaller. */
export const DEFAULT_COLUMNS: LayoutColumn[] = [
  { key: 'line', label: 'Line', width: 30 },
  { key: 'reference', label: 'Reference', width: 54 },
  { key: 'commercial_name', label: 'Commercial name', width: 80 },
  { key: 'packaging', label: 'Packaging', width: 58 },
  ...DETAIL_COLUMNS,
  { key: 'quantity', label: 'Quantity', width: 50 },
  { key: 'unit_price', label: 'Unit price', width: 56 },
  { key: 'amount', label: 'Amount', width: 58 },
];

/**
 * Adds the packaging, packing, HS code and lot columns to a layout saved before
 * they existed: after the product name, keeping whatever else it had.
 */
function withDetailColumns(cols: LayoutColumn[]): LayoutColumn[] {
  const wanted = [DEFAULT_COLUMNS.find(c => c.key === 'packaging')!, ...DETAIL_COLUMNS];
  const missing = wanted.filter(w => !cols.some(c => c.key === w.key));
  if (!missing.length) return cols;
  const anchor = Math.max(cols.findIndex(c => c.key === 'packaging'), cols.findIndex(c => c.key === 'commercial_name'));
  const at = anchor >= 0 ? anchor + 1 : cols.length;
  return [...cols.slice(0, at), ...missing, ...cols.slice(at)];
}

export const DEFAULT_LAYOUT: InvoiceLayout = {
  title: 'Commercial Invoice',
  meta: [
    { label: 'Date :', field: 'doc_date' },
    { label: 'Invoice# :', field: 'doc_number' },
    { label: 'SQ :', field: 'sq_number' },
    { label: 'Your order# :', field: 'po_number' },
    { label: 'Our order# :', field: 'operation_number' },
    { label: 'Client :', field: 'client_code' },
    { label: 'Attention :', field: 'attention' },
  ],
  labels: { to: 'To:', contact: 'Contact Person:', address: 'Address:', tax: 'Tax ID:', eori: 'EORI# :' },
  columns: DEFAULT_COLUMNS,
  hs_code: 'line',
  show_lot: true,
  show_line_note: true,
  show_description: true,
  show_quantity_total: false,
  details: [
    { label: 'Delivery :', field: 'delivery' },
    { label: 'Delivery address:', field: 'delivery_address' },
    { label: 'Contact', field: 'delivery_contact' },
    { label: 'Delivery date :', field: 'delivery_date_text' },
  ],
  totals: [
    { label: 'Subtotal', field: 'subtotal' },
    { label: 'Freight', field: 'freight' },
    { label: 'Vat', field: 'vat' },
    { label: 'Total Order', field: 'total' },
  ],
  origin: false,
  terms_heading: 'Terms & Conditions',
  bank_heading: 'Bank Transfer',
  bank_inline: false,
  show_bank: true,
  columns_version: 2,
};

/**
 * Sample invoices (non-commercial operations), after TripleW's sample invoice
 * (SIBE20260813001): "Sample Invoice", client / billing / delivery, the line
 * table with the sample quantity in words ("1 * 0.25KG sample bag") and the HS
 * code under the name, Delivery / Delivery date / Documents, the
 * no-commercial-value terms, and no bank block.
 */
export const SAMPLE_INVOICE_LAYOUT: InvoiceLayout = {
  ...DEFAULT_LAYOUT,
  title: 'Sample Invoice',
  meta: [
    { label: 'Date :', field: 'doc_date' },
    { label: 'Invoice# :', field: 'doc_number' },
    { label: 'Your order# :', field: 'po_number' },
    { label: 'Our order# :', field: 'operation_number' },
    { label: 'Client :', field: 'client_code' },
    { label: 'Attention :', field: 'attention' },
  ],
  labels: { ...DEFAULT_LAYOUT.labels, to: 'Client:', address: 'Billing address:' },
  columns: [
    { key: 'line', label: 'Line', width: 34 },
    { key: 'reference', label: 'Reference', width: 70 },
    { key: 'commercial_name', label: 'Commercial name', width: 128 },
    { key: 'packaging', label: 'Packaging', width: 72 },
    { key: 'packing_note', label: 'Quantity', width: 90 },
    { key: 'unit_price', label: 'Unit price', width: 72 },
    { key: 'amount', label: 'Amount', width: 64 },
  ],
  hs_code: 'line',
  show_lot: true,
  show_line_note: false,
  show_description: false,
  details: [
    { label: 'Delivery :', field: 'delivery' },
    { label: 'Delivery address:', field: 'delivery_address' },
    { label: 'Delivery date :', field: 'delivery_date_text' },
    { label: 'Documents :', field: 'remarks' },
  ],
  totals: [{ label: 'Total value (customs)', field: 'total' }],
  show_bank: false,
};

/**
 * Technology invoices (TI…, technology operations): the expenses re-invoiced at
 * cost, one line each (supplier's invoice no., what it was), plus any fee line.
 */
export const TECHNOLOGY_INVOICE_LAYOUT: InvoiceLayout = {
  ...DEFAULT_LAYOUT,
  title: 'Invoice',
  meta: [
    { label: 'Date :', field: 'doc_date' },
    { label: 'Invoice# :', field: 'doc_number' },
    { label: 'Your ref# :', field: 'po_number' },
    { label: 'Our ref# :', field: 'operation_number' },
    { label: 'Client :', field: 'client_code' },
    { label: 'Attention :', field: 'attention' },
  ],
  // Category | what it covers | its total (the line's reference / name / amount)
  columns: [
    { key: 'reference', label: 'Category', width: 120 },
    { key: 'commercial_name', label: 'Description', width: 290 },
    { key: 'amount', label: 'Total amount', width: 96 },
  ],
  // 'line' so a line's note (how many expenses, the period) prints under it
  hs_code: 'line',
  show_lot: false,
  show_line_note: true,
  show_description: false,
  details: [
    { label: 'Payment terms :', field: 'payment_terms' },
    { label: 'Remarks :', field: 'remarks' },
  ],
  totals: [
    { label: 'Subtotal', field: 'subtotal' },
    { label: 'Vat', field: 'vat' },
    { label: 'Total', field: 'total' },
  ],
};

export const SAMPLE_INVOICE_TERMS ='Sample without commercial value – value quoted for customs purpose only';

const META_FIELDS: MetaField[] = [
  'doc_date', 'doc_number', 'sq_number', 'po_number', 'operation_number',
  'our_ref', 'client_code', 'attention', 'product_reference',
];
const DETAIL_FIELDS: DetailField[] = [
  'delivery', 'delivery_address', 'delivery_contact', 'delivery_date_text',
  'payment_terms', 'incoterm', 'remarks',
];
const TOTAL_FIELDS: TotalField[] = ['subtotal', 'freight', 'insurance', 'vat', 'total'];
const COLUMN_KEYS: ColumnKey[] = [
  'line', 'reference', 'commercial_name', 'packaging', 'packing_note', 'hs_code', 'lot',
  'quantity', 'unit_price', 'amount',
];

/** Friendly names for the layout editor - kept here so both ends agree. */
export const FIELD_LABELS: Record<string, string> = {
  doc_date: 'Date', doc_number: 'Invoice number', sq_number: 'SQ',
  po_number: "Customer's order number", operation_number: 'Our operation number',
  our_ref: 'Our reference', client_code: 'Client code', attention: 'Attention',
  product_reference: 'Product reference',
  delivery: 'Delivery terms', delivery_address: 'Delivery address',
  delivery_contact: 'Delivery contact', delivery_date_text: 'Delivery date',
  payment_terms: 'Payment terms', incoterm: 'Incoterm and destination', remarks: 'Remarks',
  subtotal: 'Subtotal', freight: 'Freight', insurance: 'Insurance', vat: 'VAT', total: 'Total',
  packing_note: 'Packing', hs_code: 'HS code', lot: 'Lot',
};

function str(value: unknown, fallback: string): string {
  const s = typeof value === 'string' ? value.trim() : '';
  return s || fallback;
}

function bool(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

/** Keeps only rows naming a field this build understands; drops the rest. */
function rows<F extends string>(value: unknown, allowed: F[], fallback: Array<LayoutRow<F>>): Array<LayoutRow<F>> {
  if (!Array.isArray(value)) return fallback;
  const kept = value
    .filter((r: any) => r && allowed.includes(r.field))
    .map((r: any) => ({ label: String(r.label ?? ''), field: r.field as F }));
  return kept.length ? kept : fallback;
}

function columns(value: unknown, fallback: LayoutColumn[]): LayoutColumn[] {
  if (!Array.isArray(value)) return fallback;
  const seen = new Set<string>();
  const kept: LayoutColumn[] = [];
  for (const col of value as any[]) {
    if (!col || !COLUMN_KEYS.includes(col.key) || seen.has(col.key)) continue;
    seen.add(col.key);
    const width = Number(col.width);
    const preset = [...DEFAULT_COLUMNS, ...ORIGINAL_COLUMNS].find(c => c.key === col.key)!;
    kept.push({
      key: col.key,
      label: String(col.label ?? preset.label),
      width: Number.isFinite(width) && width > 10 ? width : preset.width,
    });
  }
  return kept.length ? kept : fallback;
}

/**
 * Anything saved on a profile, from an older build, or hand-edited becomes a
 * complete layout here — the renderer never has to defend itself.
 */
export function normalizeLayout(raw: unknown): InvoiceLayout {
  const l = (raw && typeof raw === 'object' ? raw : {}) as any;
  const d = DEFAULT_LAYOUT;
  const labels = (l.labels && typeof l.labels === 'object' ? l.labels : {}) as any;

  return {
    title: str(l.title, d.title),
    meta: rows<MetaField>(l.meta, META_FIELDS, d.meta),
    labels: {
      to: str(labels.to, d.labels.to),
      contact: str(labels.contact, d.labels.contact),
      address: str(labels.address, d.labels.address),
      tax: str(labels.tax, d.labels.tax),
      eori: str(labels.eori, d.labels.eori),
    },
    columns: Number(l.columns_version) >= 2
      ? columns(l.columns, d.columns)
      : withDetailColumns(columns(l.columns, d.columns)),
    hs_code: ['line', 'panel', 'off'].includes(l.hs_code) ? l.hs_code : d.hs_code,
    show_lot: bool(l.show_lot, d.show_lot),
    show_line_note: bool(l.show_line_note, d.show_line_note),
    show_description: bool(l.show_description, d.show_description),
    show_quantity_total: bool(l.show_quantity_total, d.show_quantity_total),
    details: rows<DetailField>(l.details, DETAIL_FIELDS, d.details),
    totals: rows<TotalField>(l.totals, TOTAL_FIELDS, d.totals),
    origin: bool(l.origin, d.origin),
    terms_heading: str(l.terms_heading, d.terms_heading),
    bank_heading: str(l.bank_heading, d.bank_heading),
    bank_inline: bool(l.bank_inline, d.bank_inline),
    show_bank: bool(l.show_bank, d.show_bank),
    columns_version: 2,
  };
}

/**
 * A technology invoice's layout saved before the Category | Description | Total amount
 * table (Line, Reference, Description, Quantity, Unit price, Amount) gets the new columns.
 */
export function upgradeTechnologyLayout<T extends { columns?: Array<{ key: string }> } | null | undefined>(layout: T): T {
  const keys = Array.isArray(layout?.columns) ? layout!.columns!.map(c => c.key).join(',') : '';
  if (keys !== 'line,reference,commercial_name,quantity,unit_price,amount') return layout;
  return { ...(layout as any), columns: TECHNOLOGY_INVOICE_LAYOUT.columns.map(c => ({ ...c })) };
}

/** A technology invoice (TI…) line is one amount: a line with no quantity counts once. */
export function techInvoiceData<T extends { doc_number?: any; items?: any[]; layout?: any }>(data: T): T {
  if (!data || !/^TI/i.test(String(data.doc_number || ''))) return data;
  return {
    ...data,
    layout: upgradeTechnologyLayout(data.layout),
    items: Array.isArray(data.items)
      ? data.items.map(i => (Number(i?.quantity) > 0 ? i : { ...i, quantity: 1 }))
      : data.items,
  };
}
