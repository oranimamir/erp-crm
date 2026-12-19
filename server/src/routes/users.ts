import { Router, Request, Response } from 'express';
import { removeBackupRecipientUser } from '../lib/backupEmail.js';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import db from '../database.js';
import { removeMutesForUser, sendTestEmail } from '../lib/notify.js';
import { removePaymentRecipientUser } from '../lib/paymentEmail.js';
import { liveSessionCounts, revokeUserSessions } from '../lib/sessions.js';
import { securityLog, SECURITY_LOG_KEEP_DAYS } from '../lib/securityLog.js';
import { maskEmail } from '../lib/notify.js';
import { cleanTerms, findPersonalData, exportPersonalData, anonymisePersonalData } from '../lib/personalData.js';

const router = Router();

// Admin-only middleware
function requireAdmin(req: Request, res: Response, next: Function) {
  if (req.user?.role !== 'admin') {
    res.status(403).json({ error: 'Admin access required' });
    return;
  }
  next();
}

// List users with pagination, search, role filter
router.get('/', requireAdmin, (req: Request, res: Response) => {
  const page = Math.max(1, parseInt(req.query.page as string) || 1);
  // Exports and pickers ask for everything at once, so the cap is set well above the data size
  const limit = Math.min(10000, Math.max(1, parseInt(req.query.limit as string) || 20));
  const search = (req.query.search as string) || '';
  const role = (req.query.role as string) || '';
  const offset = (page - 1) * limit;

  const conditions: string[] = [];
  const params: any[] = [];

  if (search) {
    conditions.push('(username LIKE ? OR display_name LIKE ?)');
    params.push(`%${search}%`, `%${search}%`);
  }
  if (role) {
    conditions.push('role = ?');
    params.push(role);
  }

  const where = conditions.length ? 'WHERE ' + conditions.join(' AND ') : '';

  const total = (db.prepare(`SELECT COUNT(*) as count FROM users ${where}`).get(...params) as any).count;
  const users = db.prepare(
    `SELECT id, username, display_name, email, role, notify_on_changes, created_at, updated_at FROM users ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`
  ).all(...params, limit, offset) as any[];
  // How many browsers each user is signed in on now
  const live = liveSessionCounts();
  for (const u of users) u.active_sessions = live.get(Number(u.id)) || 0;

  res.json({ data: users, total, page, limit, totalPages: Math.ceil(total / limit) });
});

// Create user
router.post('/', requireAdmin, (req: Request, res: Response) => {
  const { username, display_name, email, password, role } = req.body;

  if (!username || !password) {
    res.status(400).json({ error: 'Username and password are required' });
    return;
  }
  if (typeof password !== 'string' || password.length < 12) {
    res.status(400).json({ error: 'Password must be at least 12 characters' });
    return;
  }
  if (role && !['admin', 'user'].includes(role)) {
    res.status(400).json({ error: 'Role must be admin or user' });
    return;
  }

  const existing = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
  if (existing) {
    res.status(409).json({ error: 'Username already exists' });
    return;
  }

  const password_hash = bcrypt.hashSync(password, 10);
  const result = db.prepare(
    'INSERT INTO users (username, password_hash, display_name, email, role) VALUES (?, ?, ?, ?, ?)'
  ).run(username, password_hash, display_name || username, email || null, role || 'user');

  const user = db.prepare('SELECT id, username, display_name, email, role, notify_on_changes, created_at, updated_at FROM users WHERE id = ?').get(result.lastInsertRowid);
  securityLog('user_created', `"${username}" (role ${role || 'user'})`, { req });
  res.status(201).json(user);
});

// Update user
router.put('/:id', requireAdmin, (req: Request, res: Response) => {
  const existing = db.prepare('SELECT id, username, role, display_name, email FROM users WHERE id = ?').get(req.params.id) as any;
  if (!existing) {
    res.status(404).json({ error: 'User not found' });
    return;
  }

  const { display_name, email, password } = req.body;
  // A request that leaves role out keeps the current one rather than demoting
  const role = req.body.role || existing.role;
  // Likewise a missing name or email is kept — wiping the email would lock the
  // user out, since the login code is sent there
  const nextName = display_name === undefined ? existing.display_name : (display_name || null);
  const nextEmail = email === undefined ? existing.email : (email || null);

  if (!['admin', 'user'].includes(role)) {
    res.status(400).json({ error: 'Role must be admin or user' });
    return;
  }
  if (existing.id === req.user?.userId && role !== 'admin') {
    res.status(400).json({ error: 'You cannot remove your own admin role' });
    return;
  }
  if (password && (typeof password !== 'string' || password.length < 12)) {
    res.status(400).json({ error: 'Password must be at least 12 characters' });
    return;
  }

  if (password) {
    const password_hash = bcrypt.hashSync(password, 10);
    db.prepare(
      `UPDATE users SET display_name=?, email=?, role=?, password_hash=?, updated_at=datetime('now') WHERE id=?`
    ).run(nextName, nextEmail, role, password_hash, req.params.id);
    // A password set by an admin signs the user out everywhere
    revokeUserSessions(Number(req.params.id));
  } else {
    db.prepare(
      `UPDATE users SET display_name=?, email=?, role=?, updated_at=datetime('now') WHERE id=?`
    ).run(nextName, nextEmail, role, req.params.id);
  }

  const changed: string[] = [];
  if (role !== existing.role) changed.push(`role ${existing.role} → ${role}`);
  if (nextEmail !== existing.email) changed.push('email changed');
  if (nextName !== existing.display_name) changed.push('name changed');
  if (password) changed.push('password reset (signed out everywhere)');
  if (changed.length) securityLog('user_updated', `"${existing.username}": ${changed.join(', ')}`, { req });
  const user = db.prepare('SELECT id, username, display_name, email, role, notify_on_changes, created_at, updated_at FROM users WHERE id = ?').get(req.params.id);
  res.json(user);
});

// Delete user
router.delete('/:id', requireAdmin, (req: Request, res: Response) => {
  const userId = Number(req.params.id);

  if (!req.user || userId === req.user.userId) {
    res.status(400).json({ error: 'Cannot delete your own account' });
    return;
  }

  const gone = db.prepare('SELECT username, role FROM users WHERE id = ?').get(userId) as any;
  const result = db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  if (result.changes === 0) {
    res.status(404).json({ error: 'User not found' });
    return;
  }
  securityLog('user_deleted', `"${gone?.username}" (role ${gone?.role})`, { req });
  revokeUserSessions(userId);
  removeMutesForUser(userId);
  removeBackupRecipientUser(userId);
  removePaymentRecipientUser(userId);
  res.json({ message: 'User deleted' });
});

// POST /:id/logout-all — ends every session of that user (they sign in again)
router.post('/:id/logout-all', requireAdmin, (req: Request, res: Response) => {
  const user = db.prepare('SELECT id FROM users WHERE id = ?').get(req.params.id) as any;
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  const ended = revokeUserSessions(Number(user.id));
  const u = db.prepare('SELECT username FROM users WHERE id = ?').get(user.id) as any;
  securityLog('user_signed_out', `"${u?.username}" signed out everywhere by an admin (${ended} session${ended === 1 ? '' : 's'})`, { req });
  res.json({ ended });
});

// Toggle notify_on_changes for a user
router.patch('/:id/notify', requireAdmin, (req: Request, res: Response) => {
  const existing = db.prepare('SELECT id, notify_on_changes FROM users WHERE id = ?').get(req.params.id) as any;
  if (!existing) { res.status(404).json({ error: 'User not found' }); return; }
  const newValue = existing.notify_on_changes ? 0 : 1;
  db.prepare(`UPDATE users SET notify_on_changes = ?, updated_at = datetime('now') WHERE id = ?`).run(newValue, req.params.id);
  res.json({ notify_on_changes: newValue });
});

// POST /:id/test-email — sends a sample to the user's address and returns Resend's answer
router.post('/:id/test-email', requireAdmin, async (req: Request, res: Response) => {
  const user = db.prepare('SELECT id, email FROM users WHERE id = ?').get(req.params.id) as any;
  if (!user) { res.status(404).json({ error: 'User not found' }); return; }
  if (!user.email) { res.status(400).json({ error: 'This user has no email address' }); return; }
  const result = await sendTestEmail(user.email);
  res.json({ ...result, to: user.email });
});

// ── Invite user ───────────────────────────────────────────────────────────────

router.post('/invite', requireAdmin, (req: Request, res: Response) => {
  const { email, display_name, role } = req.body;

  if (!email) {
    res.status(400).json({ error: 'Email is required' });
    return;
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    res.status(400).json({ error: 'Invalid email format' });
    return;
  }
  if (role && !['admin', 'user'].includes(role)) {
    res.status(400).json({ error: 'Role must be admin or user' });
    return;
  }

  // Check for existing pending invite
  const existingInvite = db.prepare(
    "SELECT id FROM user_invitations WHERE email = ? AND accepted_at IS NULL AND datetime(expires_at) > datetime('now')"
  ).get(email);
  if (existingInvite) {
    res.status(409).json({ error: 'A pending invitation already exists for this email' });
    return;
  }

  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString();

  const result = db.prepare(
    'INSERT INTO user_invitations (email, display_name, role, token, invited_by, expires_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(email, display_name || null, role || 'user', token, req.user!.userId, expiresAt);

  const appUrl = process.env.APP_URL || `http://localhost:${process.env.PORT || 3001}`;
  const inviteLink = `${appUrl}/accept-invite?token=${token}`;

  const invitation = db.prepare('SELECT * FROM user_invitations WHERE id = ?').get(result.lastInsertRowid);
  securityLog('user_invited', `${maskEmail(email)} (role ${role || 'user'})`, { req });
  res.status(201).json({ ...invitation, invite_link: inviteLink });
});

// ── Security log (admin) ─────────────────────────────────────────────────────
// GET /security-log?event=&search=&page= — newest first, 50 a page
router.get('/security-log', requireAdmin, (req: Request, res: Response) => {
  const page = Math.max(1, Math.min(10000, Number(req.query.page) || 1));
  const where: string[] = [];
  const params: any[] = [];
  if (typeof req.query.event === 'string' && /^[a-z_]{1,40}$/.test(req.query.event)) { where.push('event = ?'); params.push(req.query.event); }
  if (typeof req.query.search === 'string' && req.query.search.trim()) {
    const q = `%${req.query.search.trim().slice(0, 100)}%`;
    where.push('(user_name LIKE ? OR detail LIKE ? OR ip LIKE ?)'); params.push(q, q, q);
  }
  const w = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM security_events ${w}`).get(...params) as any)?.n) || 0;
  const rows = db.prepare(`SELECT * FROM security_events ${w} ORDER BY id DESC LIMIT 50 OFFSET ?`).all(...params, (page - 1) * 50);
  const events = db.prepare('SELECT event, COUNT(*) AS n FROM security_events GROUP BY event ORDER BY event').all();
  res.json({ rows, total, page, pages: Math.max(1, Math.ceil(total / 50)), events, keep_days: SECURITY_LOG_KEEP_DAYS });
});

// ── Personal data requests (GDPR access / erasure) ───────────────────────────
// The terms themselves are never written to the logs (that would keep what is erased)
const termsHint = 'Enter at least one name, email or phone of 4 characters or more';
router.post('/personal-data/search', requireAdmin, (req: Request, res: Response) => {
  const terms = cleanTerms(req.body?.terms);
  if (!terms.length) { res.status(400).json({ error: termsHint }); return; }
  const found = findPersonalData(terms, 200);
  securityLog('personal_data_search', `${terms.length} term(s): ${found.reduce((n, f) => n + f.count, 0)} row(s) in ${found.length} place(s)`, { req });
  res.json({ terms, found: found.map(f => ({ ...f, rows: f.rows.slice(0, 50).map(({ row, ...r }) => r) })) });
});
router.post('/personal-data/export', requireAdmin, async (req: Request, res: Response) => {
  const terms = cleanTerms(req.body?.terms);
  if (!terms.length) { res.status(400).json({ error: termsHint }); return; }
  const buf = await exportPersonalData(terms);
  securityLog('data_export', `personal data export (${terms.length} term(s))`, { req });
  res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
  res.setHeader('Content-Disposition', 'attachment; filename="personal-data.xlsx"');
  res.send(buf);
});
router.post('/personal-data/anonymise', requireAdmin, (req: Request, res: Response) => {
  const terms = cleanTerms(req.body?.terms);
  if (!terms.length) { res.status(400).json({ error: termsHint }); return; }
  if (req.body?.confirm !== 'ANONYMISE') { res.status(400).json({ error: 'Type ANONYMISE to confirm' }); return; }
  const r = anonymisePersonalData(terms);
  const n = (o: Record<string, number>) => Object.values(o).reduce((a, b) => a + b, 0);
  securityLog('personal_data_anonymised', `${n(r.changed)} row(s) anonymised, ${n(r.deleted)} saved reading(s) deleted, ${n(r.kept)} accounting row(s) kept`, { req });
  res.json(r);
});

// ── List invitations ──────────────────────────────────────────────────────────

router.get('/invitations', requireAdmin, (_req: Request, res: Response) => {
  const invitations = db.prepare(
    `SELECT ui.*, u.display_name as invited_by_name
     FROM user_invitations ui
     LEFT JOIN users u ON ui.invited_by = u.id
     ORDER BY ui.created_at DESC`
  ).all();
  res.json(invitations);
});

// ── Revoke invitation ─────────────────────────────────────────────────────────

router.delete('/invitations/:id', requireAdmin, (req: Request, res: Response) => {
  const result = db.prepare('DELETE FROM user_invitations WHERE id = ? AND accepted_at IS NULL').run(Number(req.params.id));
  if (result.changes === 0) {
    res.status(404).json({ error: 'Invitation not found or already accepted' });
    return;
  }
  res.json({ message: 'Invitation revoked' });
});

export default router;
