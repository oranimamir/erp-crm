// Who may replace the warehouse stock by email (src/lib/stockSenders.ts, email-stock.ts)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { simpleParser } from 'mailparser';
import { addressOf, allowedSenders, isAllowedSender, failsSenderCheck, hasCsvPart } from '../src/lib/stockSenders.js';

test('the address is the real one, not what the name pretends', () => {
  assert.equal(addressOf('"NTG" <Stock@NTG.com>'), 'stock@ntg.com');
  assert.equal(addressOf('"stock@ntg.com" <x@evil.test>'), 'x@evil.test');
  assert.equal(addressOf('email'), '');
});

test('STOCK_EMAIL_ALLOWED: addresses and whole domains only', () => {
  const allowed = allowedSenders('planner@wh.com; @NTG.com', ['old@before.com']);
  assert.ok(isAllowedSender('Planner@wh.com', allowed));
  assert.ok(isAllowedSender('"A" <a@ntg.com>', allowed));
  for (const bad of ['other@wh.com', 'a@evil-ntg.com', 'a@ntg.com.evil.test', 'a@sub.ntg.com', 'old@before.com', '', undefined]) {
    assert.equal(isAllowedSender(bad, allowed), false, String(bad));
  }
});

test('not set → only senders imported before; nobody yet → nobody', () => {
  const allowed = allowedSenders('', ['"NTG" <stock@ntg.com>', 'email', null]);
  assert.deepEqual(allowed, ['stock@ntg.com']);
  assert.equal(isAllowedSender('a@ntg.com', allowed), false);
  assert.equal(isAllowedSender('a@ntg.com', allowedSenders(undefined, [])), false);
});

test('a faked From is seen in the mailbox server\'s own verdict (the topmost one)', async () => {
  const mail = (...auth: string[]) => simpleParser(Buffer.from([
    ...auth.map(a => `Authentication-Results: ${a}`), 'From: NTG <stock@ntg.com>', 'Subject: stock', '', 'hi'].join('\r\n')));
  assert.equal(failsSenderCheck((await mail('mx.google.com; spf=pass;\r\n dmarc=fail (p=NONE) header.from=ntg.com')).headerLines), true);
  assert.equal(failsSenderCheck((await mail('mx.google.com; dmarc=pass')).headerLines), false);
  assert.equal(failsSenderCheck((await mail('mx.google.com; dmarc=fail', 'mine; dmarc=pass')).headerLines), true);
  assert.equal(failsSenderCheck((await mail()).headerLines), false);
});

test('a CSV is found anywhere in the message structure', () => {
  const plain = { type: 'text/plain' };
  assert.equal(hasCsvPart({ type: 'multipart/mixed', childNodes: [plain, { type: 'application/vnd.ms-excel', dispositionParameters: { filename: 'Stock.CSV' } }] }), true);
  assert.equal(hasCsvPart({ type: 'multipart/mixed', childNodes: [plain, { type: 'application/pdf', parameters: { name: 'a.pdf' } }] }), false);
});
