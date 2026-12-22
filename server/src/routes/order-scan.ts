import { Router, Request, Response } from 'express';
import multer from 'multer';
import Anthropic from '@anthropic-ai/sdk';
import { MODELS, forcedToolOk, strictSchema, replyJson, logUsage, isPdf } from '../lib/supplierInvoiceReader.js';
import { assertAiBudget, AiBudgetError } from '../lib/aiBudget.js';
import db from '../database.js';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uploadsBase = process.env.UPLOADS_PATH || path.join(__dirname, '..', '..', 'uploads');

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const allowed = ['.pdf', '.jpg', '.jpeg', '.png', '.webp'];
    const ext = file.originalname.toLowerCase().slice(file.originalname.lastIndexOf('.'));
    if (allowed.includes(ext)) cb(null, true);
    else cb(new Error('Only PDF, JPEG, PNG, and WebP files are allowed'));
  },
});

function getMediaType(originalname: string): 'image/jpeg' | 'image/png' | 'image/webp' {
  const ext = originalname.toLowerCase().slice(originalname.lastIndexOf('.'));
  if (ext === '.png') return 'image/png';
  if (ext === '.webp') return 'image/webp';
  return 'image/jpeg';
}

// Plain types only (blank "" / 0 = not printed): structured output allows at most 16 nullable fields
const S = (d?: string) => ({ type: 'string', ...(d ? { description: d } : {}) });
const ORDER_SCHEMA = {
  type: 'object',
  required: ['operation_number', 'order_number', 'customer_or_supplier_name', 'customer_entity_name', 'customer_tax_id',
    'order_date', 'inco_terms', 'destination', 'transport', 'delivery_date', 'payment_terms', 'items', 'notes'],
  properties: {
    operation_number: S('TripleW operation / reference number (SO…) if printed'),
    order_number: S("The order / PO number (the buyer's purchase order number)"),
    customer_or_supplier_name: S('Company name of the buyer (or seller when TripleW buys)'),
    customer_entity_name: S("The buyer's full legal entity name exactly as written"),
    customer_tax_id: S("The buyer's tax ID / VAT / NIT / EORI as written"),
    order_date: S('YYYY-MM-DD'),
    inco_terms: S('FOB, CIF, CFR, DAP, DDP, EXW, FCA…'),
    destination: S('Delivery port, city or country'),
    transport: S('Sea, Air, Road, Rail or Multimodal'),
    delivery_date: S('YYYY-MM-DD, requested / due / estimated delivery'),
    payment_terms: S('e.g. Net 45 Days'),
    notes: S('Relevant remarks or instructions, short'),
    items: {
      type: 'array',
      items: {
        type: 'object',
        required: ['product_name', 'client_product_name', 'quantity', 'unit', 'unit_price', 'currency', 'packaging'],
        properties: {
          product_name: { type: 'string', description: 'The TripleW catalogue / trade name if printed (e.g. "Circulac - LACLF88" → "Circulac LF88"), else the product as written' },
          client_product_name: S("The buyer's own product name as written, if different"),
          quantity: { type: 'number', description: 'Total quantity of the line in the unit below (0 if not printed)' },
          unit: { type: 'string', enum: ['tons', 'kg', 'lbs'], description: 'tons = metric tons; lb / lbs → lbs' },
          unit_price: { type: 'number', description: 'Price per that unit (0 if not printed)' },
          currency: S('USD or EUR'),
          packaging: S('e.g. 16 x 2640 lb IBC, 25 kg bags, bulk'),
        },
      },
    },
  },
};

const ORDER_INSTRUCTIONS = `You read purchase orders and sales orders sent to TripleW (a seller of lactic acid / lactates — trade names Circulac, Naturlac, Midas…). Record the order as JSON in the given schema.
- Look at the whole page: product lines are often in a table with columns like Product, Number of packages, Packaging, Total quantity, UM, Unit price, Amount.
- Every product line is an item. Quantity = the line's total quantity (not the number of packages); unit from the unit of measure (lb → lbs, kg → kg, MT / t → tons); unit_price = the price per that unit (e.g. "0.80/lb" → 0.80).
- European number format is common: "1.234,56" = 1234.56.
- Freight / transport lines are not items.
- A field that is not printed is an empty string (numbers: 0).
- Copy dates as YYYY-MM-DD (US orders write M/D/YY: 7/18/25 = 2025-07-18).`;

async function extractWithClaude(file: Express.Multer.File): Promise<Record<string, any>> {
  if (!process.env.ANTHROPIC_API_KEY) throw new Error('NO_API_KEY');
  // The page itself goes to the model that reads invoice PDFs, so tables, scans and pictures are read too
  const data = file.buffer.toString('base64');
  const content: any[] = isPdf(file.buffer)
    ? [{ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }]
    : [{ type: 'image', source: { type: 'base64', media_type: getMediaType(file.originalname), data } }];
  content.push({ type: 'text', text: 'Record this order.' });
  const model = MODELS['sonnet-pdf'];
  const params: any = forcedToolOk(model)
    ? { model, max_tokens: 3000, system: ORDER_INSTRUCTIONS.replace('as JSON in the given schema', 'with the record_order tool'),
        tools: [{ name: 'record_order', description: 'Record the order', input_schema: ORDER_SCHEMA }], tool_choice: { type: 'tool', name: 'record_order' },
        messages: [{ role: 'user', content }] }
    : { model, max_tokens: 3000, system: ORDER_INSTRUCTIONS,
        output_config: { format: { type: 'json_schema', schema: strictSchema(ORDER_SCHEMA) } },
        messages: [{ role: 'user', content }] };
  assertAiBudget(0.05);
  const client = new Anthropic();
  let res: any;
  try {
    res = await client.messages.create(params);
  } catch (e: any) {
    // The service refused the structured request (400) — ask again for plain JSON, so the order is still read
    if (e?.status !== 400) throw e;
    console.warn('[order-scan] structured reading refused, retrying as plain JSON:', String(e?.message || e).slice(0, 200));
    res = await client.messages.create({
      model, max_tokens: 3000,
      system: `${ORDER_INSTRUCTIONS}\nAnswer with ONLY one JSON object (no text around it) with these keys: ${JSON.stringify(Object.keys(ORDER_SCHEMA.properties))}; items = array of {product_name, client_product_name, quantity, unit ("tons" | "kg" | "lbs"), unit_price, currency, packaging}.`,
      messages: [{ role: 'user', content }],
    });
  }
  logUsage('order read', 'sonnet-pdf', res.usage, false);
  const json = replyJson(res);
  if (!json || typeof json !== 'object') throw new Error('the reading could not be used');
  return json;
}

function fuzzyMatchEntity(name: string): { customer_id?: number; supplier_id?: number; type?: string } {
  if (!name) return {};
  const term = `%${name}%`;
  const customer = db.prepare('SELECT id FROM customers WHERE name LIKE ? LIMIT 1').get(term) as any;
  if (customer) return { customer_id: customer.id, type: 'customer' };
  const supplier = db.prepare('SELECT id FROM suppliers WHERE name LIKE ? LIMIT 1').get(term) as any;
  if (supplier) return { supplier_id: supplier.id, type: 'supplier' };
  return {};
}

function fuzzyMatchProduct(name: string): { product_id?: number; description: string } {
  if (!name) return { description: name };
  const term = `%${name}%`;
  const product = db.prepare('SELECT id, name FROM products WHERE name LIKE ? OR sku LIKE ? LIMIT 1').get(term, term) as any;
  if (product) return { product_id: product.id, description: product.name };
  return { description: name };
}

// Saves the uploaded order under uploads/orders; null when it could not be written.
function saveOrderFile(file: Express.Multer.File): string | null {
  try {
    const ordersDir = path.join(uploadsBase, 'orders');
    fs.mkdirSync(ordersDir, { recursive: true });
    const fileExt = path.extname(file.originalname).toLowerCase();
    const savedFilename = `order-${Date.now()}${fileExt}`;
    fs.writeFileSync(path.join(ordersDir, savedFilename), file.buffer);
    return savedFilename;
  } catch {
    return null;
  }
}

// The file is kept even when it can't be read (no API key, no credit, an AI
// error): the answer then carries `scan_error` and no fields, so an updated
// order can still replace the attached one and be filled in by hand.
router.post('/', upload.single('file'), async (req: Request, res: Response) => {
  if (!req.file) {
    res.status(400).json({ error: 'No file uploaded' });
    return;
  }
  const scan_file_path = saveOrderFile(req.file);
  const scan_file_name = scan_file_path ? req.file.originalname : null;
  if (!scan_file_path) {
    res.status(500).json({ error: 'Could not save the order file' });
    return;
  }
  try {
    if (!process.env.ANTHROPIC_API_KEY) throw new Error('NO_API_KEY');

    const extracted = await extractWithClaude(req.file);
    const entityMatch = fuzzyMatchEntity(extracted.customer_or_supplier_name || '');

    const items = Array.isArray(extracted.items)
      ? extracted.items.map((item: any) => ({
          ...fuzzyMatchProduct(item.product_name || ''),
          client_product_name: item.client_product_name || item.product_name || null,
          quantity: item.quantity != null ? Number(item.quantity) : 1,
          unit: ['tons', 'kg', 'lbs'].includes(item.unit) ? item.unit : /^lbs?$/i.test(String(item.unit || '')) ? 'lbs' : 'tons',
          unit_price: item.unit_price != null ? Number(item.unit_price) : 0,
          currency: item.currency || 'USD',
          packaging: item.packaging || null,
        }))
      : [];

    res.json({
      operation_number:         extracted.operation_number          || null,
      order_number:             extracted.order_number              || null,
      order_date:               extracted.order_date                || null,
      inco_terms:               extracted.inco_terms                || null,
      destination:              extracted.destination               || null,
      transport:                extracted.transport                 || null,
      delivery_date:            extracted.delivery_date             || null,
      payment_terms:            extracted.payment_terms             || null,
      notes:                    extracted.notes                     || null,
      customer_or_supplier_name: extracted.customer_or_supplier_name || null,
      // Identifies which of a customer's legal arms the order belongs to
      client_entity_name:       extracted.customer_entity_name      || extracted.customer_or_supplier_name || null,
      client_tax_id:            extracted.customer_tax_id           || null,
      scan_file_path,
      scan_file_name,
      ...entityMatch,
      items,
    });
  } catch (err: any) {
    const msg = String(err?.message || err || 'Unknown error');
    if (msg !== 'NO_API_KEY') console.error('Order scan error:', msg);
    res.json({
      scan_file_path,
      scan_file_name,
      items: [],
      scan_error: msg === 'NO_API_KEY' ? 'Order reading is not configured (no API key)'
        : /credit balance/i.test(msg) ? 'AI reading unavailable: Anthropic API credits depleted'
        : err instanceof AiBudgetError ? msg
        : `Could not read the order automatically (${msg})`,
    });
  }
});

export default router;
