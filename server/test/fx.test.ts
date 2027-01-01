// Exchange rates with the services stubbed: no network, so the result is the same everywhere.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { getEurRate, getEurRateOrNull } from '../src/lib/fx.js';

const realFetch = globalThis.fetch;
after(() => { globalThis.fetch = realFetch; });
let calls: string[] = [];
function stub(answer: (url: string) => number | null) {
  calls = [];
  globalThis.fetch = (async (url: any) => {
    calls.push(String(url));
    const rate = answer(String(url));
    return rate === null ? new Response('no', { status: 503 }) : Response.json({ rates: { EUR: rate } });
  }) as typeof fetch;
}

test('EUR is 1 without asking a service', async () => {
  stub(() => 0.5);
  assert.equal(await getEurRate('EUR', '2025-01-01'), 1);
  assert.equal(calls.length, 0);
});

test('a rate is fetched for its date, then remembered', async () => {
  stub(() => 0.97);
  assert.equal(await getEurRateOrNull('usd', '2025-01-02'), 0.97);
  assert.equal(await getEurRateOrNull('USD', '2025-01-02'), 0.97);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /2025-01-02\?from=USD/);
});

test('the first service down → the next one is asked', async () => {
  stub(url => (url.includes('frankfurter.app') ? null : 1.2));
  assert.equal(await getEurRateOrNull('GBP', '2025-01-02'), 1.2);
  assert.equal(calls.length, 2);
});

test('no service answers → null for stored values, 1.0 for display only', async () => {
  stub(() => null);
  assert.equal(await getEurRateOrNull('CHF', '2025-01-02'), null);
  assert.equal(await getEurRate('CHF', '2025-01-02'), 1);
});
