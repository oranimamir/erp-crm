/**
 * Who may send a stock CSV to the stock mailbox. An import replaces a whole
 * warehouse's stock, so a file from anyone else is refused (lib/email-stock.ts).
 * No database / mail imports here: plain functions, tested in test/stock-email.test.ts.
 */

/** The address in "Name <a@b.com>" (or a bare address), lower case; '' when there is none. */
export function addressOf(text: unknown): string {
  const s = String(text || '').trim();
  const angled = s.match(/<([^<>]*)>\s*$/);
  const addr = (angled ? angled[1] : s).trim().toLowerCase();
  return /^[^\s@<>"]+@[^\s@<>"]+$/.test(addr) ? addr : '';
}

/**
 * STOCK_EMAIL_ALLOWED: addresses and whole domains ("@ntg.com"), separated by
 * commas, semicolons or spaces. Not set → the addresses whose stock emails were
 * imported before (`history`), so a mailbox already in use keeps working.
 */
export function allowedSenders(setting: string | undefined, history: unknown[]): string[] {
  const listed = String(setting || '').split(/[\s,;]+/).map(v => v.trim().toLowerCase()).filter(Boolean);
  if (listed.length) return [...new Set(listed)];
  return [...new Set(history.map(addressOf).filter(Boolean))];
}

export function isAllowedSender(from: unknown, allowed: string[]): boolean {
  const addr = addressOf(from);
  if (!addr) return false;
  const domain = addr.slice(addr.lastIndexOf('@')); // whole domain only: "@ntg.com" never matches evil-ntg.com
  return allowed.some(a => (a.startsWith('@') ? a === domain : a === addr));
}

/**
 * The From line of an email can be faked. The mailbox's own mail server writes
 * its verdict in the topmost Authentication-Results header (ones further down
 * may come from the sender): dmarc=fail = not really from that address.
 */
export function failsSenderCheck(headerLines: ReadonlyArray<{ key: string; line: string }> | undefined): boolean {
  const first = headerLines?.find(h => h.key.toLowerCase() === 'authentication-results');
  return !!first && /\bdmarc\s*=\s*fail\b/i.test(first.line);
}

/** True when the message's structure (IMAP BODYSTRUCTURE) holds a file that would be read as stock. */
export function hasCsvPart(node: any): boolean {
  if (!node) return false;
  const name = String(node.dispositionParameters?.filename || node.parameters?.name || '').toLowerCase();
  if (name.endsWith('.csv') || ['text/csv', 'application/csv', 'application/octet-stream'].includes(String(node.type || '').toLowerCase())) return true;
  return (node.childNodes || []).some(hasCsvPart);
}
