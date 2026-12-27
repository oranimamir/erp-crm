/**
 * Ask AI — admins only. POST /api/ask {question, email?} → answer (+ Excel files);
 * GET /api/ask/history; GET /api/ask/:id/files/:n (download); DELETE /api/ask/:id.
 */
import { Router, Request, Response } from 'express';
import fs from 'fs';
import path from 'path';
import { Resend } from 'resend';
import db from '../database.js';
import { askQuestion, ASK_DIR, AskFile } from '../lib/askAi.js';
import { AiBudgetError } from '../lib/aiBudget.js';
import { isCreditError } from '../lib/supplierInvoiceReader.js';
import { securityLog } from '../lib/securityLog.js';
import { maskEmail } from '../lib/notify.js';

const router = Router();

router.use((req: Request, res: Response, next) => {
  if (req.user?.role !== 'admin') { res.status(403).json({ error: 'Admin access required' }); return; }
  next();
});

const parse = (s: any, fallback: any) => { try { return s ? JSON.parse(s) : fallback; } catch { return fallback; } };
const shape = (r: any) => ({
  id: r.id, question: r.question, answer: r.answer, error: r.error, created_at: r.created_at,
  files: (parse(r.files, []) as AskFile[]).map((f, i) => ({ name: f.name, url: `/ask/${r.id}/files/${i + 1}` })),
  queries: parse(r.queries, []), cost_usd: r.cost_usd, emailed_to: r.emailed_to ? maskEmail(r.emailed_to) : null,
});

const esc = (s: string) => s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

/** The answer by email (files attached ≤ 20 MB in all); returns the address or throws */
async function emailAnswer(userId: number, question: string, answer: string, files: AskFile[]): Promise<string> {
  if (!process.env.RESEND_API_KEY) throw new Error('email is not set up (RESEND_API_KEY)');
  const u = db.prepare('SELECT email FROM users WHERE id = ?').get(userId) as any;
  if (!u?.email) throw new Error('your account has no email address');
  const attachments: any[] = [];
  let total = 0;
  for (const f of files) {
    const buf = fs.readFileSync(path.join(ASK_DIR, f.stored));
    total += buf.length;
    if (total > 20 * 1024 * 1024) break;
    attachments.push({ filename: f.name, content: buf.toString('base64') });
  }
  const html = `<div style="font-family:Lato,Arial,sans-serif;color:#1e293b;max-width:640px">
    <p style="font-size:13px;color:#64748b;margin:0 0 4px">You asked</p>
    <p style="font-size:15px;margin:0 0 16px"><b>${esc(question)}</b></p>
    <div style="font-size:14px;white-space:pre-wrap;line-height:1.5">${esc(answer)}</div>
    ${attachments.length ? `<p style="font-size:13px;color:#64748b">Attached: ${attachments.map(a => esc(a.filename)).join(', ')}</p>` : ''}
    <p style="font-size:12px;color:#94a3b8;margin-top:24px">Prepared by Ask AI in the TripleW ERP from the app's data — check important figures before using them.</p>
  </div>`;
  const resend = new Resend(process.env.RESEND_API_KEY);
  const from = process.env.RESEND_FROM_EMAIL || 'CirculERP <onboarding@resend.dev>';
  const { error } = await resend.emails.send({ from, to: [u.email], subject: `Ask AI: ${question.slice(0, 80)}`, html, attachments });
  if (error) throw new Error(error.message || 'the email service refused the message');
  return u.email;
}

router.post('/', async (req: Request, res: Response) => {
  const question = String(req.body?.question || '').trim();
  if (question.length < 3) { res.status(400).json({ error: 'Type a question' }); return; }
  if (question.length > 2000) { res.status(400).json({ error: 'The question is too long (2,000 characters at most)' }); return; }
  const wantEmail = req.body?.email === true || /\b(send|e-?mail|mail)\b[^.?!]*\bme\b/i.test(question);
  const userId = Number(req.user!.userId);

  const id = Number(db.prepare(`INSERT INTO ask_queries (user_id, question) VALUES (?, ?)`).run(userId, question).lastInsertRowid);
  securityLog('ai_question', question.slice(0, 200), { req });
  // A follow-up question can refer to the last few answers
  const history = (db.prepare(`SELECT question, answer FROM ask_queries WHERE user_id = ? AND id < ? AND answer IS NOT NULL
    AND datetime(created_at) > datetime('now', '-2 hours') ORDER BY id DESC LIMIT 3`).all(userId, id) as any[]).reverse();
  try {
    const result = await askQuestion(question, id, req.body?.follow_up === false ? [] : history);
    let emailedTo: string | null = null;
    let emailError: string | null = null;
    if (wantEmail) {
      try { emailedTo = await emailAnswer(userId, question, result.answer, result.files); }
      catch (e: any) { emailError = String(e?.message || e); }
    }
    db.prepare(`UPDATE ask_queries SET answer = ?, files = ?, queries = ?, cost_usd = ?, emailed_to = ? WHERE id = ?`)
      .run(result.answer, JSON.stringify(result.files), JSON.stringify(result.queries), result.cost_usd, emailedTo, id);
    const row = db.prepare('SELECT * FROM ask_queries WHERE id = ?').get(id);
    res.json({ ...shape(row), email_error: emailError });
  } catch (err: any) {
    const msg = String(err?.message || err);
    const error = msg === 'NO_API_KEY' ? 'Ask AI is not set up (no Anthropic API key)'
      : err instanceof AiBudgetError ? msg
      : isCreditError(err) ? 'AI unavailable: the Anthropic API credit is used up'
      : `The question could not be answered (${msg.slice(0, 200)})`;
    if (msg !== 'NO_API_KEY') console.error('[ask-ai]', msg);
    db.prepare('UPDATE ask_queries SET error = ? WHERE id = ?').run(error, id);
    res.status(err instanceof AiBudgetError || msg === 'NO_API_KEY' ? 400 : 502).json({ error, id });
  }
});

router.get('/history', (req: Request, res: Response) => {
  const rows = db.prepare(`SELECT * FROM ask_queries WHERE user_id = ? ORDER BY id DESC LIMIT 50`).all(Number(req.user!.userId)) as any[];
  res.json(rows.map(shape));
});

router.get('/:id/files/:n', (req: Request, res: Response) => {
  const row = db.prepare('SELECT * FROM ask_queries WHERE id = ? AND user_id = ?').get(Number(req.params.id), Number(req.user!.userId)) as any;
  const f = row ? (parse(row.files, []) as AskFile[])[Number(req.params.n) - 1] : null;
  if (!f || !/^[a-zA-Z0-9._-]+$/.test(f.stored)) { res.status(404).json({ error: 'File not found' }); return; }
  const abs = path.join(ASK_DIR, f.stored);
  if (!fs.existsSync(abs)) { res.status(404).json({ error: 'This file is no longer kept — ask again' }); return; }
  securityLog('data_export', `Ask AI file: ${f.name}`, { req });
  res.download(abs, f.name);
});

router.delete('/:id', (req: Request, res: Response) => {
  const row = db.prepare('SELECT * FROM ask_queries WHERE id = ? AND user_id = ?').get(Number(req.params.id), Number(req.user!.userId)) as any;
  if (!row) { res.status(404).json({ error: 'Not found' }); return; }
  for (const f of parse(row.files, []) as AskFile[]) {
    if (/^[a-zA-Z0-9._-]+$/.test(f.stored)) { try { fs.unlinkSync(path.join(ASK_DIR, f.stored)); } catch { /* gone */ } }
  }
  db.prepare('DELETE FROM ask_queries WHERE id = ?').run(row.id);
  res.json({ ok: true });
});

/** Retention: questions, answers and their files after 3 months */
export function purgeOldAskQueries(): number {
  const old = db.prepare(`SELECT id, files FROM ask_queries WHERE datetime(created_at) < datetime('now', '-3 months')`).all() as any[];
  for (const r of old) {
    for (const f of parse(r.files, []) as AskFile[]) {
      if (/^[a-zA-Z0-9._-]+$/.test(f.stored)) { try { fs.unlinkSync(path.join(ASK_DIR, f.stored)); } catch { /* gone */ } }
    }
    db.prepare('DELETE FROM ask_queries WHERE id = ?').run(r.id);
  }
  return old.length;
}

export default router;
