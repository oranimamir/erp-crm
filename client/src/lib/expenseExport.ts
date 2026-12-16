/**
 * Technology operation → Excel of its expenses, grouped by the invoice they are on:
 * sheet "Expenses" (one row per expense, a subtotal per invoice, grand total) and
 * sheet "By invoice" (one row per invoice). EUR totals leave out expenses without
 * an exchange rate (never their foreign figure).
 */
export interface ExportExpense {
  expense_date: string | null;
  supplier_name: string | null;
  reference: string | null;
  description: string | null;
  expense_category: string | null;
  net_amount: number;
  vat_amount: number | null;
  total_amount: number | null;
  currency: string;
  fx_rate: number | null;
  eur_amount: number | null;
  file_path: string | null;
  demo_invoice_id: number | null;
  invoice_document_id: number | null;
  invoice_number: string | null;
  invoice_status: 'draft' | 'final' | null;
  billed_invoice_id: number | null;
  billed_invoice_number: string | null;
}

const NOT_INVOICED = 'Not invoiced';

export function invoiceOf(e: ExportExpense): { label: string; status: string } {
  if (e.invoice_document_id) return { label: e.invoice_number || `Invoice ${e.invoice_document_id}`, status: e.invoice_status === 'final' ? 'Generated' : 'Draft' };
  if (e.billed_invoice_id) return { label: e.billed_invoice_number || `Invoice ${e.billed_invoice_id}`, status: 'Uploaded' };
  return { label: NOT_INVOICED, status: '' };
}

const eurOf = (e: ExportExpense): number | null => {
  if (e.eur_amount != null) return Number(e.eur_amount);
  return (e.currency || 'EUR').toUpperCase() === 'EUR' ? Number(e.net_amount) || 0 : null;
};

const toDate = (iso: string | null) => {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(iso)) return null;
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d));
};

export async function exportExpensesExcel(opLabel: string, fileBase: string, expenses: ExportExpense[]): Promise<void> {
  const ExcelJS = (await import('exceljs')).default;
  const wb = new ExcelJS.Workbook();
  const money = '#,##0.00';
  const headFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFE8EEF7' } };
  const subFill = { type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb: 'FFF3F4F6' } };

  // Group by invoice; Not invoiced last, invoices by number
  const groups = new Map<string, { status: string; rows: ExportExpense[] }>();
  for (const e of expenses) {
    const { label, status } = invoiceOf(e);
    if (!groups.has(label)) groups.set(label, { status, rows: [] });
    groups.get(label)!.rows.push(e);
  }
  const order = [...groups.keys()].sort((a, b) => a === NOT_INVOICED ? 1 : b === NOT_INVOICED ? -1 : a.localeCompare(b));
  for (const g of groups.values()) g.rows.sort((a, b) => String(a.expense_date || '9999').localeCompare(String(b.expense_date || '9999')));

  // ── Sheet 1: every expense ──
  const ws = wb.addWorksheet('Expenses', { views: [{ state: 'frozen', ySplit: 3 }] });
  ws.columns = [
    { key: 'invoice', width: 20 }, { key: 'status', width: 11 }, { key: 'date', width: 12 }, { key: 'supplier', width: 30 },
    { key: 'reference', width: 18 }, { key: 'description', width: 30 }, { key: 'category', width: 20 },
    { key: 'net', width: 14 }, { key: 'currency', width: 9 }, { key: 'vat', width: 12 }, { key: 'total', width: 14 },
    { key: 'fx', width: 10 }, { key: 'eur', width: 14 }, { key: 'file', width: 7 },
  ];
  ws.addRow([`${opLabel} — expenses`]).font = { bold: true, size: 13 };
  ws.addRow([]);
  const head = ws.addRow(['Invoice', 'Invoice status', 'Date', 'Supplier', 'Reference', 'Description', 'Category',
    'Amount (original, net)', 'Currency', 'VAT (original)', 'Total (original)', 'FX rate', 'Amount EUR (net)', 'File']);
  head.font = { bold: true };
  head.eachCell(c => { c.fill = headFill; c.alignment = { vertical: 'middle', wrapText: true }; });

  let grand = 0, grandMissing = 0;
  const summary: Array<[string, string, number, number, number, number]> = [];
  for (const label of order) {
    const g = groups.get(label)!;
    let sum = 0, missing = 0;
    for (const e of g.rows) {
      const eur = eurOf(e);
      if (eur == null) missing++; else sum += eur;
      const r = ws.addRow([
        label, g.status, toDate(e.expense_date), e.supplier_name || '', e.reference || '', e.description || '',
        e.expense_category || '', Number(e.net_amount) || 0, (e.currency || 'EUR').toUpperCase(),
        e.vat_amount == null ? null : Number(e.vat_amount), e.total_amount == null ? null : Number(e.total_amount),
        e.fx_rate == null ? null : Number(e.fx_rate), eur, e.file_path || e.demo_invoice_id ? 'Yes' : '',
      ]);
      r.getCell('date').numFmt = 'dd/mm/yyyy';
      for (const k of ['net', 'vat', 'total', 'eur']) r.getCell(k).numFmt = money;
      r.getCell('fx').numFmt = '0.0000';
      if (eur == null) r.getCell('eur').value = 'no rate';
    }
    const sub = ws.addRow([`Subtotal ${label}`, '', '', `${g.rows.length} expense${g.rows.length === 1 ? '' : 's'}`,
      '', missing ? `${missing} without an exchange rate — not counted` : '', '', null, '', null, null, null, Math.round(sum * 100) / 100, '']);
    sub.font = { bold: true };
    sub.getCell('eur').numFmt = money;
    sub.eachCell({ includeEmpty: true }, c => { c.fill = subFill; });
    ws.addRow([]);
    grand += sum; grandMissing += missing;
    summary.push([label, g.status, g.rows.length, Math.round(sum * 100) / 100, missing, 0]);
  }
  const tot = ws.addRow(['Total', '', '', `${expenses.length} expenses`, '', grandMissing ? `${grandMissing} without an exchange rate — not counted` : '',
    '', null, '', null, null, null, Math.round(grand * 100) / 100, '']);
  tot.font = { bold: true, size: 12 };
  tot.getCell('eur').numFmt = money;
  ws.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: 14 } };

  // ── Sheet 2: one row per invoice ──
  const ws2 = wb.addWorksheet('By invoice');
  ws2.columns = [{ width: 22 }, { width: 13 }, { width: 11 }, { width: 18 }, { width: 26 }];
  ws2.addRow([`${opLabel} — expenses per invoice`]).font = { bold: true, size: 13 };
  ws2.addRow([]);
  const h2 = ws2.addRow(['Invoice', 'Status', 'Expenses', 'Amount EUR (net)', 'Without exchange rate']);
  h2.font = { bold: true };
  h2.eachCell(c => { c.fill = headFill; });
  for (const [label, status, count, eur, missing] of summary) {
    const r = ws2.addRow([label, status, count, eur, missing || '']);
    r.getCell(4).numFmt = money;
  }
  const t2 = ws2.addRow(['Total', '', expenses.length, Math.round(grand * 100) / 100, grandMissing || '']);
  t2.font = { bold: true };
  t2.getCell(4).numFmt = money;

  const buffer = await wb.xlsx.writeBuffer();
  const url = URL.createObjectURL(new Blob([buffer], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }));
  const a = document.createElement('a');
  a.href = url; a.download = `${fileBase}.xlsx`;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}
