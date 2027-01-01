/**
 * Security log: the events an incident review needs — sign-ins, wrong passwords
 * and codes, lock-outs, sessions ended, full data downloads / exports, user and
 * rights changes. Shown to admins in User Management → Security log. Never
 * throws (logging must not break the action it records). Kept 2 years.
 */
import type { Request } from 'express';
import db from '../database.js';

export type SecurityEvent =
  | 'login' | 'login_failed' | 'code_failed' | 'code_locked' | 'logout_all'
  | 'password_changed' | 'user_created' | 'user_invited' | 'user_updated' | 'user_deleted' | 'user_signed_out'
  | 'backup_download' | 'data_export' | 'service_key_used' | 'archive_purged'
  | 'personal_data_search' | 'personal_data_anonymised' | 'ai_question' | 'stock_email_refused';

export const SECURITY_LOG_KEEP_DAYS = 730;

export function securityLog(
  event: SecurityEvent,
  detail: string | null,
  opts: { req?: Request; userId?: number | null; userName?: string | null } = {},
): void {
  try {
    const u = opts.req?.user;
    const userId = opts.userId !== undefined ? opts.userId : (u?.userId ?? null);
    const userName = opts.userName !== undefined ? opts.userName : (u?.display_name || u?.username || null);
    const ip = opts.req ? String(opts.req.ip || '').slice(0, 64) || null : null;
    db.prepare('INSERT INTO security_events (user_id, user_name, event, detail, ip) VALUES (?, ?, ?, ?, ?)')
      .run(userId, userName, event, detail ? detail.slice(0, 500) : null, ip);
  } catch (err: any) {
    console.error('[security-log] not recorded:', err?.message || err);
  }
}

/** Older than the keep period → gone (run daily) */
export function pruneSecurityLog(): number {
  try {
    return db.prepare(`DELETE FROM security_events WHERE datetime(created_at) < datetime('now', ?)`).run(`-${SECURITY_LOG_KEEP_DAYS} days`).changes;
  } catch { return 0; }
}
