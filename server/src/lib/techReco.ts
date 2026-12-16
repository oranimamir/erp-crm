import ExcelJS from 'exceljs';

/**
 * Reconciliation sheet of one technology invoice (after TripleW's Reco_TIBE20260001.xlsx):
 * Date | Supplier | Reference | Category | Net | VAT | Total | Cur. | EUR (Net) | Invoice,
 * a header row per month whose EUR cell sums its expenses, TOTAL, "Totals by Category"
 * (SUMIF) and "FX rates used" — a foreign expense's EUR cell is a formula on its rate row,
 * so the sheet can be checked and adjusted in Excel.
 */
export interface RecoExpense {
  expense_date: string | null;
  supplier_name: string | null;
  reference: string | null;
  expense_category: string | null;
  net_amount: number | null;
  vat_amount: number | null;
  total_amount: number | null;
  currency: string | null;
  fx_rate: number | null;     // EUR per 1 unit of the currency
  eur_amount: number | null;
}

const MONTHS = ['JANUARY', 'FEBRUARY', 'MARCH', 'APRIL', 'MAY', 'JUNE', 'JULY', 'AUGUST', 'SEPTEMBER', 'OCTOBER', 'NOVEMBER', 'DECEMBER'];
const NUM = '#,##0.00;(#,##0.00);-';
const EUR = '€#,##0.00;(€#,##0.00);-';
const DARK = 'FF424B5A', LIGHT = 'FFEEF0F3', TOTAL = 'FFD9DCE1';
const fill = (argb: string) => ({ type: 'pattern' as const, pattern: 'solid' as const, fgColor: { argb } });
const iso = (d: string | null) => (d && /^\d{4}-\d{2}-\d{2}/.test(d) ? d.slice(0, 10) : null);
const dmy = (d: string) => `${d.slice(8, 10)}/${d.slice(5, 7)}/${d.slice(0, 4)}`;
const round = (n: number, p = 2) => Math.round(n * 10 ** p) / 10 ** p;
/** The category an expense is totalled under (blank = Other). */
export const recoCategory = (e: RecoExpense) => String(e.expense_category || '').trim() || 'Other';

export async function buildRecoWorkbook(invoiceLabel: string, expenses: RecoExpense[]): Promise<Buffer> {
  const rows = [...expenses].sort((a, b) => String(iso(a.expense_date) || '9999').localeCompare(String(iso(b.expense_date) || '9999')));
  const cur = (e: RecoExpense) => String(e.currency || 'EUR').toUpperCase();

  // Months, in date order (undated last)
  const months: Array<{ key: string; label: string; rows: RecoExpense[] }> = [];
  for (const e of rows) {
    const d = iso(e.expense_date);
    const key = d ? d.slice(0, 7) : 'none';
    let m = months.find(x => x.key === key);
    if (!m) { m = { key, label: d ? `${MONTHS[Number(d.slice(5, 7)) - 1]} ${d.slice(0, 4)}` : 'NO DATE', rows: [] }; months.push(m); }
    m.rows.push(e);
  }

  // FX rows: one per foreign currency + date with a rate
  const fxKeys: string[] = [];
  const fxOf = new Map<string, { cur: string; date: string | null; perEur: number }>();
  for (const e of rows) {
    if (cur(e) === 'EUR' || !e.fx_rate || Number(e.fx_rate) <= 0) continue;
    const k = `${cur(e)}|${iso(e.expense_date) || ''}`;
    if (!fxOf.has(k)) { fxKeys.push(k); fxOf.set(k, { cur: cur(e), date: iso(e.expense_date), perEur: 1 / Number(e.fx_rate) }); }
  }
  const categories = [...new Set(rows.map(recoCategory))];

  // Lay out the row numbers first, so the formulas can point at the FX rows
  let r = 2;
  const monthRow: number[] = [];
  const expenseRow = new Map<RecoExpense, number>();
  for (const m of months) { monthRow.push(r++); for (const e of m.rows) expenseRow.set(e, r++); }
  const firstExp = 3, lastExp = r - 1;
  const totalRow = r + 1;
  const catHead = totalRow + 2, catFirst = catHead + 1, catTotal = catFirst + categories.length;
  const fxHead = catTotal + 2, fxFirst = fxHead + 1;
  const fxRowOf = new Map(fxKeys.map((k, i) => [k, fxFirst + i]));

  const wb = new ExcelJS.Workbook();
  const ws = wb.addWorksheet('Sheet1', { views: [{ state: 'frozen', ySplit: 1 }] });
  const widths = [25.7, 52.6, 25.3, 20, 12, 10, 12, 6, 13, 16];
  widths.forEach((w, i) => { ws.getColumn(i + 1).width = w; });
  const darkRow = (row: ExcelJS.Row) => row.eachCell(c => { c.font = { bold: true, color: { argb: 'FFFFFFFF' } }; c.fill = fill(DARK); });

  darkRow(ws.addRow(['Date', 'Supplier', 'Reference', 'Category', 'Net', 'VAT', 'Total', 'Cur.', 'EUR (Net)', 'Invoice']));

  const noRate: number[] = [];
  months.forEach((m, mi) => {
    const mr = ws.getRow(monthRow[mi]);
    const first = monthRow[mi] + 1, last = monthRow[mi] + m.rows.length;
    const sum = m.rows.reduce((t, e) => t + (cur(e) === 'EUR' ? Number(e.net_amount) || 0 : Number(e.eur_amount) || 0), 0);
    mr.getCell(1).value = `${m.label} · ${m.rows.length} expense${m.rows.length === 1 ? '' : 's'}`;
    mr.getCell(9).value = { formula: `SUM(I${first}:I${last})`, result: round(sum) };
    mr.getCell(9).numFmt = EUR;
    for (let c = 1; c <= 10; c++) { mr.getCell(c).fill = fill(LIGHT); mr.getCell(c).font = { bold: true }; }
    for (const e of m.rows) {
      const n = expenseRow.get(e)!;
      const row = ws.getRow(n);
      const d = iso(e.expense_date);
      row.getCell(1).value = d ? new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10))) : null;
      row.getCell(1).numFmt = 'dd/mm/yyyy';
      row.getCell(2).value = e.supplier_name || '';
      row.getCell(3).value = e.reference || '';
      row.getCell(4).value = recoCategory(e);
      const net = Number(e.net_amount) || 0;
      const vat = e.vat_amount == null ? 0 : Number(e.vat_amount);
      const total = e.total_amount == null ? round(net + vat) : Number(e.total_amount);
      row.getCell(5).value = net; row.getCell(6).value = vat; row.getCell(7).value = total;
      for (const c of [5, 6, 7]) row.getCell(c).numFmt = NUM;
      row.getCell(8).value = cur(e);
      const fxRow = fxRowOf.get(`${cur(e)}|${d || ''}`);
      if (cur(e) === 'EUR') row.getCell(9).value = net;
      else if (fxRow && e.eur_amount != null) row.getCell(9).value = { formula: `ROUND(E${n}/$B$${fxRow},2)`, result: Number(e.eur_amount) };
      else { row.getCell(9).value = 'no rate'; noRate.push(n); }
      row.getCell(9).numFmt = EUR;
      row.getCell(10).value = invoiceLabel;
    }
  });

  const grand = rows.reduce((t, e) => t + (cur(e) === 'EUR' ? Number(e.net_amount) || 0 : Number(e.eur_amount) || 0), 0);
  const tr = ws.getRow(totalRow);
  tr.getCell(1).value = 'TOTAL';
  tr.getCell(9).value = { formula: monthRow.length ? monthRow.map(x => `I${x}`).join('+') : '0', result: round(grand) };
  tr.getCell(9).numFmt = '€#,##0.00';
  if (noRate.length) tr.getCell(2).value = `${noRate.length} expense${noRate.length === 1 ? '' : 's'} without an exchange rate — not counted`;
  for (let c = 1; c <= 10; c++) { tr.getCell(c).fill = fill(TOTAL); tr.getCell(c).font = { bold: true }; }

  const ch = ws.getRow(catHead);
  ch.getCell(1).value = 'Totals by Category'; ch.getCell(2).value = 'EUR (Net)';
  for (const c of [1, 2]) { ch.getCell(c).font = { bold: true, color: { argb: 'FFFFFFFF' } }; ch.getCell(c).fill = fill(DARK); }
  categories.forEach((cat, i) => {
    const row = ws.getRow(catFirst + i);
    const sum = rows.filter(e => recoCategory(e) === cat).reduce((t, e) => t + (cur(e) === 'EUR' ? Number(e.net_amount) || 0 : Number(e.eur_amount) || 0), 0);
    row.getCell(1).value = cat;
    row.getCell(2).value = { formula: `SUMIF($D$${firstExp}:$D$${lastExp},A${catFirst + i},$I$${firstExp}:$I$${lastExp})`, result: round(sum) };
    row.getCell(2).numFmt = EUR;
  });
  const ct = ws.getRow(catTotal);
  ct.getCell(1).value = 'TOTAL';
  ct.getCell(2).value = { formula: categories.length ? `SUM(B${catFirst}:B${catTotal - 1})` : '0', result: round(grand) };
  ct.getCell(2).numFmt = '€#,##0.00';
  for (const c of [1, 2]) { ct.getCell(c).fill = fill(TOTAL); ct.getCell(c).font = { bold: true }; }

  const fh = ws.getRow(fxHead);
  fh.getCell(1).value = 'FX rates used';
  fh.getCell(2).value = fxKeys.length ? 'Units per EUR (ECB rate of the expense date)' : 'All expenses in EUR';
  for (const c of [1, 2]) { fh.getCell(c).font = { bold: true, color: { argb: 'FFFFFFFF' } }; fh.getCell(c).fill = fill(DARK); }
  fxKeys.forEach((k, i) => {
    const fx = fxOf.get(k)!;
    const row = ws.getRow(fxFirst + i);
    row.getCell(1).value = `${fx.cur}/EUR rate${fx.date ? ` (${dmy(fx.date)})` : ''}`;
    row.getCell(2).value = fx.perEur;
    row.getCell(2).numFmt = fx.perEur >= 100 ? '#,##0.00' : '0.0000';
  });

  return Buffer.from(await wb.xlsx.writeBuffer());
}
