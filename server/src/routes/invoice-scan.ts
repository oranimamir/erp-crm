import { MODELS } from '../lib/supplierInvoiceReader.js';
import { Router, Request, Response } from 'express';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
// @ts-ignore — import lib directly to avoid pdf-parse's debug-mode crash in ESM
import pdfParse from 'pdf-parse/lib/pdf-parse.js';
import db from '../database.js';
import { readCustomerInvoice, type CustomerInvoiceReading } from '../lib/customerInvoiceReader.js';
import { AiBudgetError } from '../lib/aiBudget.js';

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['.pdf', '.jpg', '.jpeg', '.png', '.webp'];
    const ext = file.originalname.toLowerCase().slice(file.originalname.lastIndexOf('.'));
    if (allowed.includes(ext)) {
      cb(null, true);
    } else {
      cb(new Error('Only PDF, JPEG, PNG, and WebP files are allowed'));
    }
  },
});

const EXTRACTION_PROMPT = `You are an invoice data extraction assistant. Analyze the provided invoice and extract the following fields. Return ONLY valid JSON with no extra text.

{
  "invoice_number": "string or null",
  "amount": "number or null (total amount due)",
  "currency": "string or null (3-letter ISO code like USD, EUR, GBP)",
  "invoice_date": "string or null (YYYY-MM-DD format, the date the invoice was issued)",
  "due_date": "string or null (YYYY-MM-DD format)",
  "vendor_or_customer_name": "string or null (the company/person who issued or received the invoice)",
  "po_number": "string or null (PO number, purchase order number, or order reference, if present)",
  "notes": "string or null (brief summary of line items or purpose)"
}

Rules:
- Return only the JSON object, no markdown fences or extra text
- For amounts, return the numeric value only (no currency symbols)
- For dates, convert to YYYY-MM-DD format
- If a field cannot be determined, use null
- For notes, summarize the main line items or purpose briefly (max 200 chars)`;

function getMediaType(originalname: string): 'image/jpeg' | 'image/png' | 'image/webp' {
  const ext = originalname.toLowerCase().slice(originalname.lastIndexOf('.'));
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

async function extractWithClaude(file: Express.Multer.File): Promise<Record<string, any>> {
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error('NO_API_KEY');
  }

  const client = new Anthropic({ apiKey });
  const isPdf = file.originalname.toLowerCase().endsWith('.pdf');

  let response;

  if (isPdf) {
    let text = '';
    try {
      const textResult = await (pdfParse as any)(file.buffer);
      text = (textResult.text || '').slice(0, 8000);
    } catch (pdfErr) {
      console.warn('PDF text extraction failed, sending minimal info to Claude:', pdfErr);
      text = `[PDF file: ${file.originalname}, size: ${file.size} bytes. Text extraction failed. Please extract what you can.]`;
    }

    response = await client.messages.create({
      model: MODELS['sonnet-pdf'],
      max_tokens: 1024,
      messages: [
        {
          role: 'user',
          content: `${EXTRACTION_PROMPT}\n\nInvoice text content:\n${text}`,
        },
      ],
    });
  } else {
    const base64 = file.buffer.toString('base64');
    const mediaType = getMediaType(file.originalname);

    response = await client.messages.create({
      model: MODELS['sonnet-pdf'],
      max_tokens: 1024,
      messages: [
        {
          role: 'user',
          content: [
            {
              type: 'image',
              source: { type: 'base64', media_type: mediaType, data: base64 },
            },
            {
              type: 'text',
              text: EXTRACTION_PROMPT,
            },
          ],
        },
      ],
    });
  }

  const textBlock = response.content.find((b: any) => b.type === 'text');
  if (!textBlock || textBlock.type !== 'text') {
    throw new Error('No text response from Claude');
  }

  // Strip markdown code fences that Claude sometimes wraps around JSON
  let rawText = textBlock.text.trim();
  const fenceMatch = rawText.match(/^```(?:json)?\s*\n?([\s\S]*?)\n?\s*```$/);
  if (fenceMatch) {
    rawText = fenceMatch[1].trim();
  }

  return JSON.parse(rawText);
}

function fuzzyMatchEntity(name: string): { customer_id?: number; supplier_id?: number; type?: string } {
  if (!name) return {};

  const searchTerm = `%${name}%`;

  const customer = db.prepare(
    `SELECT id FROM customers WHERE name LIKE ? LIMIT 1`
  ).get(searchTerm) as any;

  if (customer) {
    return { customer_id: customer.id, type: 'customer' };
  }

  const supplier = db.prepare(
    `SELECT id FROM suppliers WHERE name LIKE ? LIMIT 1`
  ).get(searchTerm) as any;

  if (supplier) {
    return { supplier_id: supplier.id, type: 'supplier' };
  }

  return {};
}

router.post('/', upload.single('file'), async (req: Request, res: Response) => {
  try {
    if (!process.env.ANTHROPIC_API_KEY) {
      res.status(501).json({ error: 'Invoice scanning is not configured (missing API key)' });
      return;
    }

    if (!req.file) {
      res.status(400).json({ error: 'No file uploaded' });
      return;
    }

    // The page itself is read (totals can be a picture beside the table, which the
    // text layer misses); the text-only reading is the fallback
    let reading: CustomerInvoiceReading | null = null;
    try {
      reading = await readCustomerInvoice(req.file.buffer, { needTonnage: true });
    } catch (err: any) {
      if (err?.message === 'NO_API_KEY') throw err;
      console.warn('[invoice-scan] page reading failed, falling back to the text:', err instanceof AiBudgetError ? 'AI budget reached' : err?.message || err);
    }
    const extracted: Record<string, any> = reading?.total != null
      ? {
          invoice_number: reading.invoice_number, amount: reading.total, currency: reading.currency,
          invoice_date: reading.invoice_date, due_date: reading.due_date,
          vendor_or_customer_name: reading.customer_name, po_number: reading.po_number, notes: reading.notes,
        }
      : await extractWithClaude(req.file);

    const entityMatch = fuzzyMatchEntity(extracted.vendor_or_customer_name);

    // Strip commas/spaces from amount strings like "2,117.72" or "38 200"
    let parsedAmount: number | null = null;
    if (extracted.amount != null) {
      const raw = String(extracted.amount).replace(/[,\s]/g, '');
      const num = Number(raw);
      parsedAmount = isNaN(num) ? null : num;
    }

    const result = {
      invoice_number: extracted.invoice_number || null,
      amount: parsedAmount,
      currency: extracted.currency || null,
      invoice_date: extracted.invoice_date || null,
      due_date: extracted.due_date || null,
      po_number: extracted.po_number || null,
      notes: extracted.notes || null,
      vendor_or_customer_name: extracted.vendor_or_customer_name || null,
      // How the total is made up, when the page was read
      ...(reading?.total != null ? {
        subtotal: reading.subtotal, freight: reading.freight, insurance: reading.insurance, vat: reading.vat,
        other_charges: reading.other_charges, parts_gap: reading.parts_gap,
      } : {}),
      // Total quantity of the lines in metric tons, when they are weights
      quantity_mt: reading?.quantity_mt ?? null,
      ...entityMatch,
    };

    res.json(result);
  } catch (err: any) {
    if (err.message === 'NO_API_KEY') {
      res.status(501).json({ error: 'Invoice scanning is not configured' });
      return;
    }
    console.error('Invoice scan error:', err.message || err);
    res.status(500).json({ error: `Failed to scan invoice: ${err.message || 'Unknown error'}` });
  }
});

export default router;
