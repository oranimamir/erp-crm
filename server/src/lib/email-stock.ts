import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import db from '../database.js';
import { parseAndInsertStockCsv, emailWarehouseId } from './parse-stock-csv.js';
import { addressOf, allowedSenders, isAllowedSender, failsSenderCheck, hasCsvPart } from './stockSenders.js';
import { maskEmail, notifyAdmin } from './notify.js';
import { securityLog } from './securityLog.js';

const MAX_MESSAGE_BYTES = 25 * 1024 * 1024;

export interface StockEmailResult { imported: number; refused: number }

export function isEmailStockConfigured(): boolean {
  return !!(process.env.STOCK_EMAIL_USER && process.env.STOCK_EMAIL_PASS);
}

/** Who may send stock: STOCK_EMAIL_ALLOWED, else the senders imported before. */
function currentAllowedSenders(): string[] {
  const history = db.prepare(`SELECT DISTINCT uploaded_by FROM warehouse_stock_uploads WHERE source = 'email' AND rows_imported > 0`).all() as any[];
  return allowedSenders(process.env.STOCK_EMAIL_ALLOWED, history.map(r => r.uploaded_by));
}

export async function checkEmailForStockUpdates(): Promise<StockEmailResult> {
  const result: StockEmailResult = { imported: 0, refused: 0 };
  if (!isEmailStockConfigured()) return result;

  const client = new ImapFlow({
    host:   process.env.STOCK_EMAIL_HOST || 'imap.gmail.com',
    port:   parseInt(process.env.STOCK_EMAIL_PORT || '993'),
    secure: true,
    auth: {
      user: process.env.STOCK_EMAIL_USER!,
      pass: process.env.STOCK_EMAIL_PASS!,
    },
    logger: false, // suppress verbose imap logs
  });

  try {
    await client.connect();
    await client.mailboxOpen('INBOX');

    // Fetch all unseen messages
    const messages: Array<{ uid: number; from: string; size: number; csv: boolean }> = [];
    for await (const msg of client.fetch('UNSEEN', { uid: true, envelope: true, size: true, bodyStructure: true })) {
      messages.push({ uid: msg.uid, from: msg.envelope?.from?.[0]?.address || '', size: msg.size || 0, csv: hasCsvPart(msg.bodyStructure) });
    }

    if (messages.length === 0) {
      await client.logout();
      return result;
    }

    const allowed = currentAllowedSenders();
    /** Refused: left unimported, marked read, in the security log; the bell once per check */
    const refuse = async (uid: number, from: string, why: string) => {
      await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
      console.warn(`[Email stock] UID ${uid}: refused (from ${maskEmail(from)}) — ${why}`);
      securityLog('stock_email_refused', `${from || 'no sender'} — ${why}`, { userId: null, userName: 'Stock mailbox' });
      if (result.refused++ === 0) {
        notifyAdmin({ action: 'refused', entity: 'Stock email', label: `${from || 'no sender'} — ${why}`, performedBy: 'Stock mailbox' });
      }
    };

    for (const { uid, from: sender, size, csv } of messages) {
      try {
        // Checked before the message is downloaded or read at all
        if (!isAllowedSender(sender, allowed)) {
          if (csv) await refuse(uid, sender, 'sender not allowed (Railway variable STOCK_EMAIL_ALLOWED)');
          else await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
          continue;
        }
        if (size > MAX_MESSAGE_BYTES) { await refuse(uid, sender, 'message larger than 25 MB'); continue; }

        // Download the full message
        const { content } = await client.download(`${uid}`, undefined, { uid: true }) as any;
        const chunks: Buffer[] = [];
        for await (const chunk of content) chunks.push(chunk);
        const raw = Buffer.concat(chunks);

        const parsed = await simpleParser(raw);
        if (!isAllowedSender(parsed.from?.text, allowed)) { await refuse(uid, addressOf(parsed.from?.text) || sender, 'sender not allowed (Railway variable STOCK_EMAIL_ALLOWED)'); continue; }
        if (failsSenderCheck(parsed.headerLines)) { await refuse(uid, sender, 'the mail server says it was not really sent from this address (DMARC failed)'); continue; }

        // Find first CSV attachment
        const csvAttachment = parsed.attachments?.find(
          a => a.filename?.toLowerCase().endsWith('.csv') ||
               a.contentType === 'text/csv' ||
               a.contentType === 'application/csv' ||
               a.contentType === 'application/octet-stream'
        );

        if (!csvAttachment) {
          // No CSV — mark as seen and skip
          await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
          console.log(`[Email stock] UID ${uid}: no CSV attachment, skipping`);
          continue;
        }

        const csvContent = csvAttachment.content.toString('utf-8');
        const from = parsed.from?.text || 'email';
        const filename = csvAttachment.filename || 'attachment.csv';

        const { inserted, missingBatches } = parseAndInsertStockCsv(csvContent, {
          filename,
          uploadedBy: from,
          source: 'email',
          // Emailed stock is NTG's
          warehouseId: emailWarehouseId() ?? 0,
        });

        await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
        console.log(`[Email stock] UID ${uid}: imported ${inserted} rows from "${filename}" (from: ${maskEmail(sender)})`);
        result.imported++;
        if (missingBatches.length > 0) {
          console.warn(`[Email stock] Missing batches (not in batches table): ${missingBatches.join(', ')}`);
        }
      } catch (err) {
        console.error(`[Email stock] UID ${uid}: failed to process —`, err);
        // Still mark as seen so we don't retry endlessly
        await client.messageFlagsAdd(`${uid}`, ['\\Seen'], { uid: true });
      }
    }

    await client.logout();
  } catch (err) {
    console.error('[Email stock] IMAP connection error:', err);
    try { await client.logout(); } catch (_) {}
  }
  return result;
}
