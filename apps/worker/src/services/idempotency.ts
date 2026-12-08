import type { MessageSummary } from '@hpc-mail/shared';
import { and, eq, isNull, lt, or, sql } from 'drizzle-orm';
import { createDb, type Db } from '../db/client.js';
import { idempotencyRecords, messages } from '../db/schema.js';
import { sha256Hex } from '../lib/crypto.js';
import { AppError } from '../lib/errors.js';
import { loadMessageSummary } from './message.js';
import type { Env } from '../types.js';

/** draft：服务端草稿发送占用的幂等记录（id 为草稿 id，key 为第几次发送），与调用方自己的 Idempotency-Key 互不干扰 */
export type IdempotencyActor = { type: 'user' | 'api_key' | 'draft'; id: number };

export interface IdempotencyHandle {
  actor: IdempotencyActor;
  key: string;
  requestHash: string;
  /**
   * 本次执行占用记录时写入的 created_at（执行代次）：占位超时被回收、又被同 Key 的新请求收回后，
   * 旧执行迟到的绑定、完成与失败处理都按它对不上而落空，不会写到新执行的记录上
   */
  claimedAt: Date;
}

/** 占位后超过这么久仍未绑定发件行，视为执行已中断（与草稿发送租约同一时长）：一定没有外发，可以回收 */
export const IDEMPOTENCY_PENDING_STALE_MS = 15 * 60 * 1000;
const STALE_DETAIL = `发送中断（超过 ${IDEMPOTENCY_PENDING_STALE_MS / 60_000} 分钟未绑定发件行），未外发`;

export type IdempotencyStart =
  | { kind: 'owner'; handle: IdempotencyHandle | null }
  | { kind: 'replay'; response: MessageSummary };

/** Idempotency-Key 头：空白视为未给；其余必须是 1-128 位可见 ASCII（发信与创建草稿共用） */
export function normalizeIdempotencyKey(value: string | undefined): string | null {
  const key = value?.trim();
  if (!key) return null;
  if (key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) {
    throw new AppError('validation_failed', 'Idempotency-Key 必须是 1-128 位可见 ASCII 字符');
  }
  return key;
}

function keyOf(actor: IdempotencyActor, key: string) {
  return and(eq(idempotencyRecords.actorType, actor.type), eq(idempotencyRecords.actorId, actor.id), eq(idempotencyRecords.key, key));
}

function recordOf(handle: IdempotencyHandle) {
  return and(keyOf(handle.actor, handle.key), eq(idempotencyRecords.requestHash, handle.requestHash),
    eq(idempotencyRecords.createdAt, handle.claimedAt));
}

/** 占位超时且未绑定：执行已中断，一定没有外发（cron 批量回收与同 Key 重试的原子收回共用） */
function stalePending(now: number) {
  return and(eq(idempotencyRecords.status, 'pending'), isNull(idempotencyRecords.messageId),
    lt(idempotencyRecords.updatedAt, new Date(now - IDEMPOTENCY_PENDING_STALE_MS)));
}

/**
 * 原子占用幂等键。pending 与已绑定发件行的记录不自动重发，避免外部副作用结果不明时重复投递；
 * failed 且未绑定发件行的记录一定没有外发，同内容重试时原子收回继续发送。
 * pending 却超过 15 分钟仍未绑定的占位（进程在绑定前被终止，没走到失败处理）同样一定没有外发，按 failed 收回。
 */
export async function beginIdempotentSend(
  env: Env,
  actor: IdempotencyActor,
  rawKey: string | undefined,
  request: unknown,
): Promise<IdempotencyStart> {
  const key = normalizeIdempotencyKey(rawKey);
  if (!key) return { kind: 'owner', handle: null };
  const requestHash = await sha256Hex(JSON.stringify(request));
  const db = createDb(env);
  // 冲突后记录可能恰好被删除（外发前 4xx 的请求会删掉自己的记录），再试一次插入
  for (let attempt = 0; attempt < 2; attempt++) {
    // created_at 按毫秒写入，作为本次执行的代次
    const now = new Date();
    const handle = { actor, key, requestHash, claimedAt: now } satisfies IdempotencyHandle;
    const inserted = await db
      .insert(idempotencyRecords)
      .values({
        actorType: actor.type,
        actorId: actor.id,
        key,
        requestHash,
        status: 'pending',
        updatedAt: now,
        createdAt: now,
      })
      .onConflictDoNothing()
      .returning({ key: idempotencyRecords.key })
      .get();
    if (inserted) return { kind: 'owner', handle };

    const existing = await db.select().from(idempotencyRecords).where(keyOf(actor, key)).get();
    if (!existing) continue;
    if (existing.requestHash !== requestHash) {
      throw new AppError('idempotency_mismatch', '相同 Idempotency-Key 不能用于不同的发信内容，请使用新的 Key');
    }
    if (existing.status === 'completed' && existing.responseJson) {
      try {
        return { kind: 'replay', response: JSON.parse(existing.responseJson) as MessageSummary };
      } catch {
        throw new AppError('send_in_progress', '原发送已完成，但缓存结果损坏，请查询已发送邮件');
      }
    }
    if (existing.messageId) {
      const response = await loadMessageSummary(env, existing.messageId);
      if (response && response.status !== 'pending') {
        // 代为完成的是这条已绑定的记录，代次沿用它的
        try { await completeIdempotentSend(env, { ...handle, claimedAt: existing.createdAt }, response); }
        catch (error) { console.error('Idempotency recovery persistence deferred:', error); }
        return { kind: 'replay', response };
      }
    } else if (existing.status === 'failed' || existing.updatedAt.getTime() < now.getTime() - IDEMPOTENCY_PENDING_STALE_MS) {
      // 条件更新只有一个请求能收回；并发的另一方落到下面的「处理中」。超时的 pending 占位与 failed 同一条语句收回
      // （等同先转 failed 再收回）。createdAt 一并刷新：它是执行代次，旧执行迟到的绑定会落空；清理也按 createdAt
      // 计保留期，沿用旧值会让收回后完成的结果当天被删，响应丢失后同 Key 重试就会重复发信
      const reclaimed = await db
        .update(idempotencyRecords)
        .set({ status: 'pending', errorDetail: '', updatedAt: now, createdAt: now })
        .where(and(keyOf(actor, key), eq(idempotencyRecords.requestHash, requestHash), isNull(idempotencyRecords.messageId),
          or(eq(idempotencyRecords.status, 'failed'), stalePending(now.getTime()))))
        .returning({ key: idempotencyRecords.key })
        .get();
      if (reclaimed) return { kind: 'owner', handle };
    }
    throw new AppError('send_in_progress', '该发信请求正在处理或结果待确认，请查询发送结果，不要换 Key 重发');
  }
  throw new AppError('send_in_progress', '幂等状态暂不可用，请稍后查询发送结果');
}

/**
 * 把幂等键绑定到刚创建的发件行（外发之前调用）。绑定与「绑定失败则把发件行标为 failed」
 * 在同一个 batch 事务里完成：失败说明记录已不归本请求所有（含占位超时被回收、或已被新请求收回），
 * 此时尚未外发，发件行不能永久停在 pending。
 */
export async function bindIdempotentSend(
  env: Env,
  handle: IdempotencyHandle | null | undefined,
  messageId: number,
): Promise<void> {
  if (!handle) return;
  const db = createDb(env);
  const detail = '发送幂等状态已变化，本次未外发';
  const [bound] = await db.batch([
    db.update(idempotencyRecords)
      .set({ messageId, updatedAt: new Date() })
      .where(and(recordOf(handle), eq(idempotencyRecords.status, 'pending'), isNull(idempotencyRecords.messageId)))
      .returning({ messageId: idempotencyRecords.messageId }),
    db.update(messages)
      .set({ status: 'failed', errorDetail: detail })
      .where(and(eq(messages.id, messageId), eq(messages.status, 'pending'),
        // 按主键复核上一条是否绑定成功
        sql`NOT EXISTS (SELECT 1 FROM ${idempotencyRecords} WHERE ${recordOf(handle)} AND ${idempotencyRecords.messageId} = ${messageId})`)),
  ]);
  if (!bound.length) throw new AppError('send_in_progress', `${detail}，请查询发送记录`);
}

/** 记下本次发送的响应（含全部失败的 422 结果），同 Key 重放直接返回它；可与发件行的最终结果合进同一个 batch */
export function completeIdempotentStatement(db: Db, handle: IdempotencyHandle, response: MessageSummary) {
  return db
    .update(idempotencyRecords)
    .set({ status: 'completed', responseJson: JSON.stringify(response), errorDetail: '', updatedAt: new Date() })
    .where(and(recordOf(handle), eq(idempotencyRecords.status, 'pending')));
}

export async function completeIdempotentSend(
  env: Env,
  handle: IdempotencyHandle | null,
  response: MessageSummary,
): Promise<void> {
  if (!handle) return;
  await completeIdempotentStatement(createDb(env), handle, response);
}

/**
 * 发送失败时处理本请求持有的幂等记录。条件都带「未绑定发件行」：一旦绑定就可能已外发，
 * 结果不明，保留原键供查询，绝不授权重发。
 * - 外发前的 4xx 业务错误（校验、权限、限流、配额等）：删除记录，调用方修正后可用同一 Key 重试；
 * - 其余错误：标 failed，同内容重试时由 beginIdempotentSend 收回。
 * 幂等自身的 409 表示记录不归本请求所有，不动它。
 */
export async function failIdempotentSend(
  env: Env,
  handle: IdempotencyHandle | null,
  error: unknown,
): Promise<void> {
  if (!handle) return;
  if (error instanceof AppError && (error.code === 'send_in_progress' || error.code === 'idempotency_mismatch')) return;
  const db = createDb(env);
  const owned = and(recordOf(handle), eq(idempotencyRecords.status, 'pending'), isNull(idempotencyRecords.messageId));
  if (error instanceof AppError && error.status < 500) {
    await db.delete(idempotencyRecords).where(owned);
    return;
  }
  const detail = error instanceof Error ? error.message : String(error);
  await db
    .update(idempotencyRecords)
    .set({ status: 'failed', errorDetail: detail.slice(0, 2000), updatedAt: new Date() })
    .where(owned);
}

/**
 * 超时未绑定的占位转 failed（导出供 EXPLAIN 回归）。?1 说明、?2 当前时间、?3 超时界限。
 * 走 idx_idempotency_pending_unbound（pending 且未绑定的部分索引，按 updated_at），正常时读 0 行；
 * 状态写成字面量才能匹配部分索引。created_at 不晚于 updated_at（占位时同时写入），条件保留
 */
export const RECLAIM_STALE_IDEMPOTENCY_SQL = `UPDATE idempotency_records INDEXED BY idx_idempotency_pending_unbound
  SET status = 'failed', error_detail = ?1, updated_at = ?2
  WHERE status = 'pending' AND message_id IS NULL AND updated_at < ?3 AND created_at < ?3`;

/**
 * 每 5 分钟回收超时未绑定的占位：进程在绑定发件行之前被终止（内存或 CPU 超限、请求取消）时没走到 failIdempotentSend，
 * 记录会一直是 pending，同 Key 重试永远 409。条件带「未绑定」，一定没有外发；转 failed 后同内容重试照常收回，
 * 旧执行迟到的绑定按 status 落空
 */
export async function reclaimStaleIdempotency(env: Env, now = Date.now()): Promise<number> {
  const result = await env.db.prepare(RECLAIM_STALE_IDEMPOTENCY_SQL).bind(STALE_DETAIL, now, now - IDEMPOTENCY_PENDING_STALE_MS).run();
  return result.meta.changes ?? 0;
}
