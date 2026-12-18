import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import crypto from 'crypto';
import db from '../database.js';
import { requestUser } from '../lib/archive.js';
import { readCookie, SESSION_COOKIE, useSession, MAX_MS } from '../lib/sessions.js';
import { securityLog } from '../lib/securityLog.js';

// If JWT_SECRET isn't set we fall back to an ephemeral random secret for the
// lifetime of this process — never a hardcoded constant. Production is
// guarded by the fail-fast check in index.ts, so this only matters in dev,
// where it means tokens are invalidated on restart (an acceptable tradeoff
// versus a shared default).
const JWT_SECRET = process.env.JWT_SECRET || crypto.randomBytes(32).toString('hex');
const SERVICE_API_KEY = process.env.SERVICE_API_KEY || '';

export interface AuthPayload {
  userId: number;
  username: string;
  display_name: string;
  role: string;
}

declare global {
  namespace Express {
    interface Request {
      user?: AuthPayload;
    }
  }
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** What the SERVICE_API_KEY (budget dashboard) may read — GET only */
export const SERVICE_KEY_PATHS = ['/api/dashboard', '/api/analytics', '/api/demo-expenses', '/api/invoices', '/api/working-capital', '/api/operations', '/api/employee-expenses'];
let lastServiceLog = 0;

export function authenticateToken(req: Request, res: Response, next: NextFunction) {
  // Allow service-to-service calls via API key (for budget dashboard integration)
  const apiKey = req.headers['x-api-key'];
  if (SERVICE_API_KEY && typeof apiKey === 'string' && safeEqual(apiKey, SERVICE_API_KEY)) {
    // Read-only and only the figures the budget dashboard reads — a leaked key
    // can't change or delete anything, nor read users, backups or files
    const path = (req.originalUrl || '').split('?')[0];
    if (req.method !== 'GET' || !SERVICE_KEY_PATHS.some(p => path === p || path.startsWith(p + '/'))) {
      securityLog('service_key_used', `refused: ${req.method} ${path.slice(0, 120)}`, { req, userId: 0, userName: 'Budget Dashboard' });
      res.status(403).json({ error: 'This API key can only read the budget figures' });
      return;
    }
    // One log line per hour is enough to see that (and from where) it is used
    if (Date.now() - lastServiceLog > 3600_000) {
      lastServiceLog = Date.now();
      securityLog('service_key_used', `GET ${path.slice(0, 120)}`, { req, userId: 0, userName: 'Budget Dashboard' });
    }
    req.user = { userId: 0, username: 'service', display_name: 'Budget Dashboard', role: 'admin' };
    next();
    return;
  }

  // The session token lives in an httpOnly cookie (page scripts can't read it)
  const token = readCookie(req, SESSION_COOKIE);

  if (!token) {
    res.status(401).json({ error: 'Authentication required' });
    return;
  }

  let decoded: AuthPayload & { sid?: string };
  try {
    decoded = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as AuthPayload & { sid?: string };
  } catch {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  // A login challenge (password checked, code not yet) is never a session
  if ((decoded as any).purpose) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  // The session must still be open on the server: a logout, "log out
  // everywhere", 12 hours without use or 7 days since sign-in end it
  if (!useSession(decoded.sid, Number(decoded.userId))) {
    res.status(401).json({ error: 'Your session has ended — please sign in again' });
    return;
  }
  (req as any).sessionId = decoded.sid;
  // A cookie goes with every request to this site, also one another site makes
  // the browser send; a custom header can only come from this app's own pages
  // (another site's form or script can't add it), so changes require it
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && req.headers['x-requested-with'] !== 'XMLHttpRequest') {
    res.status(403).json({ error: 'Request refused (missing app header)' });
    return;
  }

  // The token only proves who the caller was when it was issued. A deleted
  // user must lose access at once, and a role change must apply at once, so
  // identity and role are read from the users table on every request.
  const user = db.prepare('SELECT id, username, display_name, role FROM users WHERE id = ?').get(decoded.userId) as any;
  if (!user) {
    res.status(401).json({ error: 'Invalid or expired token' });
    return;
  }
  req.user = { userId: user.id, username: user.username, display_name: user.display_name || user.username, role: user.role };
  // Lets deep helpers (e.g. the archive) know who is acting
  requestUser.run({ id: user.id, name: req.user.display_name }, () => next());
}

/** The signed session token for the cookie: who and which session (lib/sessions.ts). */
export function generateToken(payload: AuthPayload, sid: string): string {
  return jwt.sign({ ...payload, sid }, JWT_SECRET, { expiresIn: Math.floor(MAX_MS / 1000), algorithm: 'HS256' });
}

/** The session id in the request's cookie, if its token is valid (for logout). */
export function sessionIdOf(req: Request): string | null {
  const token = readCookie(req, SESSION_COOKIE);
  if (!token) return null;
  try {
    const d = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    return typeof d?.sid === 'string' ? d.sid : null;
  } catch {
    return null;
  }
}

/**
 * Proof that the password was right, handed out by /login and required by
 * /verify-otp and /resend-otp. Without it the code step could be reached with
 * a bare user id, leaving the 6-digit code as the only factor.
 */
export function generateOtpChallenge(userId: number): string {
  return jwt.sign({ purpose: 'otp', otp_user: userId }, JWT_SECRET, { expiresIn: '15m', algorithm: 'HS256' });
}

export function otpChallengeValid(challenge: unknown, userId: unknown): boolean {
  if (typeof challenge !== 'string' || !challenge) return false;
  try {
    const d = jwt.verify(challenge, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    return d?.purpose === 'otp' && Number(d.otp_user) === Number(userId);
  } catch {
    return false;
  }
}

/**
 * A 5-minute link to download a backup ZIP in the browser itself (a plain
 * link, so the file streams to disk with the browser's progress bar instead
 * of being held in memory). Carries what to download; never a session (it has
 * a `purpose`), and the user is re-checked as an admin when it is used.
 */
export function generateDownloadToken(userId: number, what: unknown): string {
  return jwt.sign({ purpose: 'backup-download', dl_user: userId, what }, JWT_SECRET, { expiresIn: '5m', algorithm: 'HS256' });
}

export function readDownloadToken(token: unknown): { userId: number; what: any } | null {
  if (typeof token !== 'string' || !token) return null;
  try {
    const d = jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] }) as any;
    return d?.purpose === 'backup-download' && Number.isInteger(Number(d.dl_user)) ? { userId: Number(d.dl_user), what: d.what } : null;
  } catch {
    return null;
  }
}
