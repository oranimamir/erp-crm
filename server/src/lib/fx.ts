import db from '../database.js';

const cache = new Map<string, number>();
const latestCache = new Map<string, { rate: number; fetchedAt: number }>();
const LATEST_TTL_MS = 60 * 60 * 1000; // 1 hour
// An upload waits on this call, so a hung FX service must not hang the request
const FETCH_TIMEOUT_MS = 8000;
const FAIL_RETRY_MS = 10 * 60 * 1000;
const failedUntil = new Map<string, number>();

async function fetchRate(url: string): Promise<number> {
  const response = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const data = await response.json() as { rates: { EUR: number } };
  const rate = data?.rates?.EUR;
  if (typeof rate !== 'number' || !(rate > 0)) throw new Error('No EUR rate in response');
  return rate;
}

/** No service answered: a saved rate within a week of the date, else (for 'latest' only) any rate seen this run */
function fallbackRate(currency: string, date: string): number | null {
  return nearestSavedRate(currency, date) ?? (date === 'latest' ? lastKnownRate(currency) : undefined) ?? null;
}

/** Any rate already seen for this currency — far closer than 1.0 when the service is down */
function lastKnownRate(currency: string): number | undefined {
  const latest = latestCache.get(currency);
  if (latest) return latest.rate;
  let found: number | undefined;
  for (const [key, rate] of cache) if (key.startsWith(`${currency}-`)) found = rate;
  return found;
}

/** The EUR rate from the services, in order: Frankfurter (two hosts), then open.er-api (latest only — approximate for a past date). */
async function fetchFromServices(currency: string, date: string): Promise<number> {
  const path = date === 'latest' ? 'latest' : date;
  const tries: Array<() => Promise<number>> = [
    () => fetchRate(`https://api.frankfurter.app/${path}?from=${currency}&to=EUR`),
    () => fetchRate(`https://api.frankfurter.dev/v1/${path}?from=${currency}&to=EUR`),
    async () => {
      const r = await fetch(`https://open.er-api.com/v6/latest/${currency}`, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const d = await r.json() as any;
      const rate = d?.rates?.EUR;
      if (typeof rate !== 'number' || !(rate > 0)) throw new Error('No EUR rate in response');
      return rate;
    },
  ];
  let last: unknown;
  for (const t of tries) {
    try { return await t(); } catch (err) { last = err; }
  }
  throw last;
}

// ── Saved rates (table fx_rates) — never throw: the module also runs without a database (unit tests)
function savedRate(currency: string, date: string): number | undefined {
  try {
    const r = date === 'latest'
      ? db.prepare(`SELECT rate FROM fx_rates WHERE currency = ? AND date = 'latest' AND datetime(fetched_at) > datetime('now', '-1 hour')`).get(currency) as any
      : db.prepare('SELECT rate FROM fx_rates WHERE currency = ? AND date = ?').get(currency, date) as any;
    return r?.rate > 0 ? r.rate : undefined;
  } catch { return undefined; }
}
function saveRate(currency: string, date: string, rate: number): void {
  try { db.prepare(`INSERT OR REPLACE INTO fx_rates (currency, date, rate, fetched_at) VALUES (?, ?, ?, datetime('now'))`).run(currency, date, rate); } catch { /* no database */ }
}
/**
 * The saved rate closest to the date, only within NEAR_DAYS of it (rates move ~1–2 % a
 * week, against the 8 % error of USD 1:1); for 'latest' the newest saved rate (≤ 7 days).
 */
const NEAR_DAYS = 7;
function nearestSavedRate(currency: string, date: string): number | undefined {
  try {
    const target = date === 'latest' ? new Date().toISOString().slice(0, 10) : date;
    const r = db.prepare(`
      SELECT rate, ABS(julianday(CASE WHEN date = 'latest' THEN substr(fetched_at, 1, 10) ELSE date END) - julianday(?)) AS gap
      FROM fx_rates WHERE currency = ? ORDER BY gap LIMIT 1`).get(target, currency) as any;
    return r && r.rate > 0 && r.gap <= NEAR_DAYS ? r.rate : undefined;
  } catch { return undefined; }
}

/** The rate, or null when no service answers and none was seen before (never a made-up 1.0). */
export async function getEurRateOrNull(currency: string, date: string): Promise<number | null> {
  currency = String(currency || '').trim().toUpperCase();
  if (currency === 'EUR') return 1.0;
  if (!/^[A-Z]{3}$/.test(currency)) return null;
  if (date !== 'latest' && !/^\d{4}-\d{2}-\d{2}$/.test(String(date))) {
    const d = String(date || '').slice(0, 10);
    date = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : 'latest';
  }
  if (date === 'latest') {
    const cached = latestCache.get(currency);
    if (cached && Date.now() - cached.fetchedAt < LATEST_TTL_MS) return cached.rate;
  } else if (cache.has(`${currency}-${date}`)) {
    return cache.get(`${currency}-${date}`)!;
  }
  const saved = savedRate(currency, date);
  if (saved) {
    if (date === 'latest') latestCache.set(currency, { rate: saved, fetchedAt: Date.now() });
    else cache.set(`${currency}-${date}`, saved);
    return saved;
  }
  // A lookup that just failed is not tried again for a while (each try waits on the services' timeouts)
  const failKey = `${currency}-${date}`;
  if ((failedUntil.get(failKey) || 0) > Date.now()) return fallbackRate(currency, date);
  try {
    const rate = await fetchFromServices(currency, date);
    if (date === 'latest') latestCache.set(currency, { rate, fetchedAt: Date.now() });
    else cache.set(`${currency}-${date}`, rate);
    saveRate(currency, date, rate);
    return rate;
  } catch (err) {
    console.warn(`FX rate fetch failed for ${currency} on ${date}:`, (err as any)?.message || err);
    failedUntil.set(failKey, Date.now() + FAIL_RETRY_MS);
    return fallbackRate(currency, date);
  }
}

/**
 * Fetch EUR exchange rate for a given currency on a given date.
 * Uses the Frankfurter API (https://api.frankfurter.app).
 *
 * Pass date = 'latest' to get the most recent available rate (cached 1 h).
 * Historical dates are cached for the lifetime of the process.
 *
 * @param currency - ISO 4217 code (e.g. "USD", "GBP")
 * @param date     - YYYY-MM-DD or 'latest'
 * @returns EUR rate (e.g. 0.92 means 1 USD = 0.92 EUR)
 */
export async function getEurRate(currency: string, date: string): Promise<number> {
  // Older callers expect a number: 1.0 when no rate can be had (they treat 1.0 as "unknown")
  return (await getEurRateOrNull(currency, date)) ?? 1.0;
}
