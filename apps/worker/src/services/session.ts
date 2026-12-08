import { MAX_ACTIVE_SESSIONS_PER_USER } from '@hpc-mail/shared';
import { eq } from 'drizzle-orm';
import { createDb } from '../db/client.js';
import { sessions } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { TOKEN_TTL_SECONDS } from '../lib/jwt.js';
import type { Env } from '../types.js';

/**
 * 新会话写入后、同一事务里吊销超出上限的最早会话。外层与保留名单都走 idx_sessions_user_live
 * （未吊销会话的部分索引，按 user_id, created_at, id）：只读这个用户未吊销的会话，保留名单按索引倒序取前 N 个、不另排序；
 * 条件里的 revoked_at IS NULL 是匹配部分索引所必需的。
 * 新会话本身不吊销；新会话没有写入（凭据复核失败）时整条不生效。?1 用户、?2 新会话、?3 当前时间、?4 上限
 */
export const TRIM_SESSIONS_SQL = `UPDATE sessions INDEXED BY idx_sessions_user_live SET revoked_at = ?3
  WHERE user_id = ?1 AND id <> ?2 AND revoked_at IS NULL AND expires_at > ?3
    AND EXISTS (SELECT 1 FROM sessions AS fresh WHERE fresh.id = ?2)
    AND id NOT IN (SELECT id FROM sessions AS kept INDEXED BY idx_sessions_user_live
      WHERE kept.user_id = ?1 AND kept.revoked_at IS NULL AND kept.expires_at > ?3
      ORDER BY kept.created_at DESC, kept.id DESC LIMIT ?4)`;

/**
 * 创建会话：只写 D1（鉴权真源，没有 KV 镜像）。
 * 传入 verified 时用条件 INSERT 原子复核凭据未在校验之后被改掉（并发改密/禁用/重置 2FA）。
 * 同一 batch 里把这个用户的有效会话压到 MAX_ACTIVE_SESSIONS_PER_USER 个以内，不多一次往返。
 */
export async function createSession(env: Env, userId: number, verified?: {
  authVersion: number; passwordHash: string; totpEnabledAt?: Date | null; totpSecret?: string | null;
}): Promise<string> {
  const sid = crypto.randomUUID();
  const now = Date.now();
  // 会话与 JWT 同寿命：会话行比令牌活得久没有意义，只会让撤销前的窗口更长
  const expiresAt = now + TOKEN_TTL_SECONDS * 1000;
  const insert = verified
    ? env.db.prepare(`INSERT INTO sessions (id, user_id, created_at, expires_at)
      SELECT ?, id, ?, ? FROM users
      WHERE id = ? AND status = 'active' AND auth_version = ? AND password_hash = ?
        AND totp_enabled_at IS ? AND totp_secret IS ? RETURNING id`)
      .bind(sid, now, expiresAt, userId, verified.authVersion, verified.passwordHash,
        verified.totpEnabledAt?.getTime() ?? null, verified.totpSecret ?? null)
    : env.db.prepare('INSERT INTO sessions (id, user_id, created_at, expires_at) VALUES (?, ?, ?, ?) RETURNING id')
      .bind(sid, userId, now, expiresAt);
  const [inserted] = await env.db.batch([insert,
    env.db.prepare(TRIM_SESSIONS_SQL).bind(userId, sid, now, MAX_ACTIVE_SESSIONS_PER_USER)]);
  if (!inserted?.results.length) throw new AppError('bad_credentials', '账号凭据已改变，请重新登录');
  return sid;
}

export async function destroySession(env: Env, sid: string): Promise<void> {
  await createDb(env).update(sessions).set({ revokedAt: new Date() }).where(eq(sessions.id, sid));
}
