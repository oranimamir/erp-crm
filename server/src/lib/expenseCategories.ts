/**
 * Categories of technology operation expenses (Employees, Expenses and admin,
 * Consumables, Logistics, Other to start with; users add more). Kept in app_settings
 * 'technology_expense_categories'. A new expense gets a guess from its supplier /
 * description / reference; the user can always change it.
 */
import db from '../database.js';

export const DEFAULT_EXPENSE_CATEGORIES = ['Employees', 'Expenses and admin', 'Consumables', 'Logistics', 'Other'];
const KEY = 'technology_expense_categories';

/** The rows of a technology invoice, in this order; any other category is billed under Other. */
export const INVOICE_CATEGORIES = ['Employees', 'Expenses and admin', 'Consumables', 'Logistics', 'Other'] as const;
export function invoiceCategoryOf(category: string | null | undefined): string {
  const n = String(category || '').trim().toLowerCase();
  if (n === 'admin') return 'Expenses and admin';
  return INVOICE_CATEGORIES.find(c => c.toLowerCase() === n) || 'Other';
}

let migrated = false;
/** "Admin" became "Expenses and admin" and "Other" was added (the invoice's rows): stored list and expenses follow once. */
function migrateCategories() {
  if (migrated) return;
  migrated = true;
  try {
    db.prepare("UPDATE technology_expenses SET expense_category = 'Expenses and admin' WHERE LOWER(expense_category) = 'admin'").run();
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY) as any;
    const list = row ? JSON.parse(row.value) : null;
    if (!Array.isArray(list)) return;
    const extra = list.map(String).filter((c: string) => c.toLowerCase() !== 'admin' && !DEFAULT_EXPENSE_CATEGORIES.some(d => d.toLowerCase() === c.toLowerCase()));
    const next = [...DEFAULT_EXPENSE_CATEGORIES, ...extra];
    if (JSON.stringify(next) !== JSON.stringify(list)) db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(next));
  } catch (err: any) { console.warn('[technology] category update failed:', err?.message || err); }
}

export function expenseCategories(): string[] {
  migrateCategories();
  try {
    const row = db.prepare('SELECT value FROM app_settings WHERE key = ?').get(KEY) as any;
    const list = row ? JSON.parse(row.value) : null;
    if (Array.isArray(list) && list.length) return list.map(String);
  } catch { /* defaults */ }
  return [...DEFAULT_EXPENSE_CATEGORIES];
}

/** Adds a category (kept once, case-insensitively); returns the list. */
export function addExpenseCategory(name: string): string[] {
  const n = String(name || '').trim().slice(0, 40);
  const list = expenseCategories();
  if (!n || list.some(c => c.toLowerCase() === n.toLowerCase())) return list;
  list.push(n);
  db.prepare('INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)').run(KEY, JSON.stringify(list));
  return list;
}

/** The stored spelling of a category, or null when it isn't one. */
export function knownCategory(name: unknown): string | null {
  const n = String(name ?? '').trim().toLowerCase();
  if (!n) return null;
  return expenseCategories().find(c => c.toLowerCase() === n) ?? null;
}

const RULES: Array<[string, RegExp]> = [
  ['Logistics', /\b(dhl|fedex|ups|tnt|gls|dpd|bpost|post\s?nl|courier|freight|shipping|shipment|transport|forward|cargo|kuehne|schenker|maersk|customs|douane|logistic)/i],
  ['Employees', /\b(salar|payroll|wage|acerta|securex|sd\s?worx|hotel|flight|airline|travel|train|taxi|uber|per diem|meal|restaurant|mileage|lodging)/i],
  ['Consumables', /\b(lab|chemical|reagent|sigma|merck|vwr|fisher|consumable|glove|filter|bottle|tube|sample|material|supplies|packag|pail|drum|tool|part)/i],
  ['Expenses and admin', /\b(fee|notary|legal|lawyer|accountant|account|bank|insurance|licen|subscription|software|office|telecom|phone|internet|admin|consult)/i],
];

/** A first guess from the supplier, description and reference (null when nothing fits). */
export function guessExpenseCategory(...texts: Array<string | null | undefined>): string | null {
  const hay = texts.filter(Boolean).join(' ');
  if (!hay.trim()) return null;
  const known = expenseCategories();
  for (const [cat, re] of RULES) {
    if (re.test(hay) && known.some(c => c.toLowerCase() === cat.toLowerCase())) return knownCategory(cat);
  }
  return null;
}
