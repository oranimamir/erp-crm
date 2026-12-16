import crypto from 'crypto';
import type { Request, Response } from 'express';
import db from '../database.js';

/**
 * Sign-in sessions. The browser holds a signed token in an httpOnly cookie
 * (page scripts can't read it, so injected script can't steal it); the token
 * names a row here, so a logout really ends the session and "log out
 * everywhere" ends all of a user's sessions.
 *
 * A session ends after 12 hours without use (renewed while someone works) and
 * at the latest 7 days after sign-in.
 */
export const SESSION_COOKIE = 'erp_session';
export const IDLE_MS = 12 * 60 * 60 * 1000;
export const MAX_MS = 7 * 24 * 60 * 60 * 1000;
/** last_seen is written at most this often per session (each write saves the database) */
const TOUCH_EVERY_MS = 10 * 60 * 1000;

const iso = (ms: number) => new Date(ms).toISOString();

export function createSession(userId: number, req: Request): string {
  const id = crypto.randomBytes(24).toString('base64url');
  const now = Date.now();
  db.prepare(`INSERT INTO user_sessions (id, user_id, created_at, last_seen_at, idle_expires_at, expires_at, user_agent, ip)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, userId, iso(now), iso(now), iso(now + IDLE_MS), iso(now + MAX_MS),
      String(req.headers['user-agent'] || '').slice(0, 300), String(req.ip || '').slice(0, 64));
  // Old ended sessions are of no use; keep the table small
  db.prepare(`DELETE FROM user_sessions WHERE datetime(expires_at) < datetime('now', '-1 day') OR datetime(revoked_at) < datetime('now', '-30 days')`).run();
  return id;
}

/**
 * The live session with this id for this user, renewed (idle timer pushed
 * forward) when it was last renewed more than 10 minutes ago; null when it is
 * unknown, revoked, idle too long or past its 7 days.
 */
export function useSession(id: unknown, userId: number): boolean {
  if (typeof id !== 'string' || !id) return false;
  const row = db.prepare('SELECT * FROM user_sessions WHERE id = ? AND user_id = ?').get(id, userId) as any;
  if (!row || row.revoked_at) return false;
  const now = Date.now();
  if (Date.parse(row.idle_expires_at) <= now || Date.parse(row.expires_at) <= now) return false;
  if (now - Date.parse(row.last_seen_at) > TOUCH_EVERY_MS) {
    db.prepare('UPDATE user_sessions SET last_seen_at = ?, idle_expires_at = ? WHERE id = ?')
      .run(iso(now), iso(Math.min(now + IDLE_MS, Date.parse(row.expires_at))), id);
  }
  return true;
}

export function revokeSession(id: unknown): void {
  if (typeof id !== 'string' || !id) return;
  db.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL`).run(iso(Date.now()), id);
}

/** Ends every session of a user (but `keep`, the caller's own, when given); returns how many. */
export function revokeUserSessions(userId: number, keep?: string): number {
  const r = db.prepare(`UPDATE user_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND id != ?`)
    .run(iso(Date.now()), userId, keep || '');
  return Number((r as any)?.changes) || 0;
}

/** Live sessions per user (for User Management). */
export function liveSessionCounts(): Map<number, number> {
  const rows = db.prepare(`SELECT user_id, COUNT(*) AS n FROM user_sessions
    WHERE revoked_at IS NULL AND datetime(idle_expires_at) > datetime('now') AND datetime(expires_at) > datetime('now')
    GROUP BY user_id`).all() as any[];
  return new Map(rows.map(r => [Number(r.user_id), Number(r.n)]));
}

/** The value of one cookie of the request (no cookie-parser needed for one cookie). */
export function readCookie(req: Request, name: string): string | null {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at < 0) continue;
    if (part.slice(0, at).trim() === name) {
      try { return decodeURIComponent(part.slice(at + 1).trim()); } catch { return null; }
    }
  }
  return null;
}

function cookieOptions(req: Request) {
  return {
    httpOnly: true,
    // Secure whenever the site is reached over https (Railway: behind its proxy, trust proxy set)
    secure: req.secure || process.env.NODE_ENV === 'production',
    sameSite: 'lax' as const,
    path: '/',
  };
}

export function setSessionCookie(req: Request, res: Response, token: string): void {
  res.cookie(SESSION_COOKIE, token, { ...cookieOptions(req), maxAge: MAX_MS });
}

export function clearSessionCookie(req: Request, res: Response): void {
  res.clearCookie(SESSION_COOKIE, cookieOptions(req));
}
