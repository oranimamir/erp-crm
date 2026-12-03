/**
 * Reads a wire transfer proof (SWIFT MT103, bank confirmation, payment advice,
 * screenshot…) with Claude looking at the PAGE itself — a scanned PDF has no
 * text layer, so reading only the text lost the payer, amount and references.
 * Readings are cached per file (`party_extractions`, "wire:<sha256>").
 */
import crypto from 'crypto';
import Anthropic from '@anthropic-ai/sdk';
// @ts-ignore — import lib directly to avoid pdf-parse's debug-mode crash in ESM
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import db from '../database.js';
import { assertAiBudget } from './aiBudget.js';
import { MODELS, forcedToolOk, strictSchema, replyJson, logUsage, isPdf } from './supplierInvoiceReader.js';

export interface WireReading {
  amount: number | null;
  currency: string | null;
  transfer_date: string | null;
  bank_reference: string | null;
  payer_name: string | null;
  beneficiary_name: string | null;
  payment_reference: string | null;
  references: string[];
  notes: string | null;
  /** The PDF's own text (when it has one), for the matcher's free-text search */
  raw_text: string | null;
}

const SCHEMA = {
  type: 'object',
  required: ['amount', 'currency', 'transfer_date', 'bank_reference', 'payer_name', 'beneficiary_name', 'payment_reference', 'references', 'notes'],
  properties: {
    amount: { type: ['number', 'null'], description: 'The amount actually transferred / credited (not fees, not a balance)' },
    currency: { type: ['string', 'null'], description: '3-letter ISO code of that amount' },
    transfer_date: { type: ['string', 'null'], description: 'YYYY-MM-DD: value date / execution date of the transfer' },
    bank_reference: { type: ['string', 'null'], description: 'The bank reference / transaction / confirmation number' },
    payer_name: { type: ['string', 'null'], description: "The company that SENT the money (ordering customer, remitter, 'by order of', debtor) — never a bank" },
    beneficiary_name: { type: ['string', 'null'], description: 'The company receiving the money' },
    payment_reference: { type: ['string', 'null'], description: "Remittance information / details of payment / 'reference for beneficiary', verbatim" },
    references: { type: 'array', items: { type: 'string' }, description: 'Every document identifier mentioned anywhere (invoice, order, PO, proforma, contract numbers), verbatim; empty when none' },
    notes: { type: ['string', 'null'], description: 'One-line summary: sender, receiver, banks (max 200 characters)' },
  },
};
const TOOL = { name: 'record_wire', description: 'Record the wire transfer', input_schema: SCHEMA };
const INSTRUCTIONS = `You read proofs of payment received by TripleW (TripleW BV / TripleW NL BV) from its customers. Record the transfer with the record_wire tool.
- The payer is the paying customer company (ordering customer / remitter / "by order of" / debtor / from-account holder) — never a bank, never TripleW.
- The amount is the transferred amount, without fees or charges; a number without separators.
- references: copy every invoice / order / PO / proforma / contract number you see, especially in the remittance information. Invoice numbers often look like CIBE20260103, CINL…, SOBE…, INV-…
- A field you can't find is null.`;

const str = (v: unknown, max = 300): string | null => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : null);

function imageType(file: Buffer): 'image/jpeg' | 'image/png' | 'image/webp' | null {
  const head = file.subarray(0, 12);
  if (head[0] === 0x89 && head.subarray(1, 4).toString('latin1') === 'PNG') return 'image/png';
  if (head[0] === 0xff && head[1] === 0xd8) return 'image/jpeg';
  if (head.subarray(0, 4).toString('latin1') === 'RIFF' && head.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

export async function readWireTransfer(file: Buffer): Promise<WireReading | null> {
  const hash = crypto.createHash('sha256').update(file).digest('hex');
  const key = `wire:${hash}`;
  try {
    const hit = db.prepare('SELECT result FROM party_extractions WHERE source_key = ?').get(key) as any;
    if (hit) return JSON.parse(hit.result);
  } catch { /* read again */ }
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('NO_API_KEY');

  let rawText: string | null = null;
  const data = file.toString('base64');
  let content: any[];
  if (isPdf(file)) {
    try { rawText = String((await (pdfParse as any)(file)).text || '').slice(0, 4000) || null; } catch { /* scanned: no text layer */ }
    content = [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }];
  } else {
    const img = imageType(file);
    if (!img) return null;
    content = [{ type: 'image', source: { type: 'base64', media_type: img, data } }];
  }
  content.push({ type: 'text', text: 'Record this wire transfer.' });

  const model = MODELS['sonnet-pdf'];
  const params: any = forcedToolOk(model)
    ? { model, max_tokens: 1200, system: INSTRUCTIONS, tools: [TOOL], tool_choice: { type: 'tool', name: TOOL.name }, messages: [{ role: 'user', content }] }
    : { model, max_tokens: 1200, system: INSTRUCTIONS.replace('with the record_wire tool', 'as JSON in the given schema'),
        output_config: { format: { type: 'json_schema', schema: strictSchema(SCHEMA) } }, messages: [{ role: 'user', content }] };
  assertAiBudget(0.03);
  const res: any = await new Anthropic().messages.create(params);
  logUsage('wire transfer read', 'sonnet-pdf', res.usage, false);
  const x = replyJson(res);
  if (!x || typeof x !== 'object') return null;
  const amount = typeof x.amount === 'number' && isFinite(x.amount) ? Math.round(x.amount * 100) / 100 : null;
  const date = typeof x.transfer_date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(x.transfer_date.trim()) ? x.transfer_date.trim() : null;
  const reading: WireReading = {
    amount,
    currency: str(x.currency)?.toUpperCase().slice(0, 3) ?? null,
    transfer_date: date,
    bank_reference: str(x.bank_reference, 120),
    payer_name: str(x.payer_name, 200),
    beneficiary_name: str(x.beneficiary_name, 200),
    payment_reference: str(x.payment_reference, 500),
    references: Array.isArray(x.references) ? x.references.map((r: any) => String(r).trim()).filter(Boolean).slice(0, 30) : [],
    notes: str(x.notes, 200),
    raw_text: rawText,
  };
  try { db.prepare('INSERT OR REPLACE INTO party_extractions (source_key, result) VALUES (?, ?)').run(key, JSON.stringify(reading)); } catch { /* not cached */ }
  return reading;
}
