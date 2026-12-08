import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, lte, sql } from 'drizzle-orm';
import { normalizeEmail, getEmailDomain } from '../lib/email-address.js';
import { DEFAULT_USER_NOTIFY_PREFS } from '@hpc-mail/shared';
import { chunk, d1Statement } from '../lib/d1.js';
import type { NotificationHealth } from '@hpc-mail/shared';
export type { NotificationHealth, NotificationDeliveryView } from '@hpc-mail/shared';
import { createDb } from '../db/client.js';
import { mailboxes, messages, notificationJobs, users } from '../db/schema.js';
import { AppError } from '../lib/errors.js';
import { htmlToText, type MailText } from '../lib/text.js';
import type { Env, ExecCtx } from '../types.js';
import { getDomains } from './domain.js';
import { sendFeishuNotification } from './feishu.js';
import { resolveNotifyOwnerIds } from './mailbox.js';
import { getUserNotifyPrefs, loadNotifyOwners, type NotifyOwner } from './notify-prefs.js';
import { NotificationDeliveryError } from './notification-http.js';
import { sendPushDeerNotification } from './pushdeer.js';
import { dayWindow } from './rate-counter.js';
import { sendNotifyWebhook, type WebhookMailPayload } from './webhook-notify.js';
import { mailReceivedDeliveriesStatement, processWebhookDeliveries } from './webhooks.js';
import { readMailBody } from './mail-body.js';

type Channel = typeof notificationJobs.$inferSelect.channel;
/** 邮箱转发实际走的通道：native 原生 forward()、relay 中转；跳过或失败前未选定通道为空串 */
export type ForwardMode = typeof notificationJobs.$inferSelect.forwardMode;
type DeliveryStatus = typeof notificationJobs.$inferSelect.status;
type Job = typeof notificationJobs.$inferSelect;
export interface MailNotificationInput {
  ownerIds?: number[];
  /** 调用方已读出的归属人状态与偏好；提供时入队与即时投递不再逐个重读 */
  owners?: Map<number, NotifyOwner>;
  message: WebhookMailPayload['message'];
  text?: string;
  html?: string;
  /** 收件链路的正文视图：通知正文复用同一份 HTML → 纯文本转换结果 */
  mailText?: MailText;
}
interface Payload {
  message: WebhookMailPayload['message'];
  body: string;
  bodyTruncated?: boolean;
}
const MAIL_CHANNELS = ['feishu', 'pushdeer', 'webhook'] as const;
const PROCESSING_LEASE_MS = 2 * 60_000;
const SOURCE_PURGED = '源邮件已永久删除，不再推送';
/** 飞书、PushDeer 每轮（入队或手动重试）自动尝试的次数；通用 Webhook 只发一次 */
const AUTO_ATTEMPTS = 3;
/** 补录只看收妥满这么久的邮件：收件链路要等 AI 提码（最长约 10 秒）才入队，过早补录会抢先用空验证码入队并按去重键挡掉正常入队 */
const REPAIR_MIN_AGE_MS = 90_000;

/** 永久删除邮件时载荷被清空（purgeStatements）；这类任务不再推送 */
function payloadPurged(payload: Record<string, unknown>): boolean {
  return Object.keys(payload).length === 0;
}
export const FORWARD_DOMAIN_DAILY_LIMIT = 500;
export const FORWARD_TARGET_DAILY_LIMIT = 200;

/** 邮件已收妥之后才调用。队列写入/推送失败不能把一次成功收件变成 SMTP 重投。 */
export async function enqueueMailNotifications(
  env: Env,
  ctx: ExecCtx | null,
  input: MailNotificationInput,
): Promise<number[]> {
  const ids: number[] = [];
  const webhookIds: number[] = [];
  try {
    const ownerIds = [...new Set(input.ownerIds ?? await resolveNotifyOwnerIds(env, input.message.address))];
    // 单个用户偏好读取失败不应压制其他管理员的正常通知。
    const owners = input.owners;
    const prefs: PromiseSettledResult<NotifyOwner['prefs']>[] = owners
      ? ownerIds.map((id) => ({ status: 'fulfilled', value: owners.get(id)?.prefs ?? DEFAULT_USER_NOTIFY_PREFS }))
      : await Promise.allSettled(ownerIds.map(id => getUserNotifyPrefs(env, id)));
    const now = new Date();
    // 正文只在确有通道启用时才转换（未开通知的收件不必整段转换大 HTML）
    let payload: Payload | undefined;
    const payloadOf = (): Payload => {
      if (payload) return payload;
      const fullBody = input.mailText?.plain ?? (input.text || htmlToText(input.html || ''));
      return payload = { message: input.message, body: fullBody.slice(0, 4000), bodyTruncated: fullBody.length > 4000 };
    };
    const rows: { userId: number; channel: Channel; maxAttempts: number; dedupeKey: string }[] = [];
    for (let i = 0; i < ownerIds.length; i++) {
      const result = prefs[i]!;
      if (result.status !== 'fulfilled') {
        console.error('通知偏好读取失败，跳过该用户:', ownerIds[i]);
        continue;
      }
      for (const channel of MAIL_CHANNELS) {
        if (!result.value[channel].enabled) continue;
        rows.push({
          userId: ownerIds[i]!, channel, maxAttempts: channel === 'webhook' ? 1 : AUTO_ATTEMPTS,
          dedupeKey: `mail:${input.message.id}:${ownerIds[i]}:${channel}`,
        });
      }
    }
    // 全部任务一条语句写入（行放进 json_each，绑定参数个数与行数无关），与「已入队」标记合成一个事务往返。
    // 源邮件已永久删除或正在删除（purge_token）时不写：否则晚到的入队会在 purgeStatements 清空载荷之后重新留下主题、验证码与正文摘录
    const db = createDb(env);
    const statements: D1PreparedStatement[] = [];
    if (rows.length) {
      statements.push(env.db.prepare(`INSERT INTO notification_jobs
          (user_id, message_id, channel, payload, max_attempts, next_attempt_at, created_at, updated_at, dedupe_key)
        SELECT json_extract(value, '$.userId'), ?1, json_extract(value, '$.channel'), ?2, json_extract(value, '$.maxAttempts'), ?3, ?3, ?3,
          json_extract(value, '$.dedupeKey')
        FROM json_each(?4) WHERE EXISTS (SELECT 1 FROM messages WHERE messages.id = ?1 AND messages.purge_token IS NULL)
        ON CONFLICT (dedupe_key) DO NOTHING RETURNING id`)
        .bind(input.message.id, JSON.stringify(payloadOf()), now.getTime(), JSON.stringify(rows)));
    }
    const insertCount = statements.length;
    // Webhook v2 的 mail.received 投递在同一事务里入队（不多一次往返），载荷在首次投递时构造
    if (ownerIds.length) statements.push(mailReceivedDeliveriesStatement(env, ownerIds, input.message, now.getTime()));
    // 只有全部偏好读取和任务写入成功才标记；部分任务可由 cron 按快照补齐，已有 dedupe 不重复发。
    if (prefs.every(result => result.status === 'fulfilled')) {
      statements.push(d1Statement(env, db.update(messages).set({ notificationsQueuedAt: now })
        .where(and(eq(messages.id, input.message.id), isNotNull(messages.notifyOwnerIds)))));
    }
    if (statements.length) {
      const results = await env.db.batch<{ id: number }>(statements);
      for (const result of results.slice(0, insertCount)) ids.push(...result.results.map(row => Number(row.id)));
      if (ownerIds.length) webhookIds.push(...(results[insertCount]?.results ?? []).map(row => Number(row.id)));
    }
  } catch {
    console.error('邮件通知任务保存失败（邮件已入库）');
  }
  if (ctx && ids.length) {
    ctx.waitUntil(processNotificationJobs(env, { jobIds: ids, owners: input.owners })
      .catch(() => console.error('通知队列处理失败')));
  }
  if (ctx && webhookIds.length) {
    ctx.waitUntil(processWebhookDeliveries(env, { ids: webhookIds }).catch(() => console.error('Webhook 投递处理失败')));
  }
  return ids;
}

/**
 * 待补录的收件（导出供 EXPLAIN 回归）。?1 收件时间上限（now - REPAIR_MIN_AGE_MS）、?2 上限。
 * 规划器在无统计信息时会选 direction/deleted_at 类索引扫遍全部收件，必须 INDEXED BY
 * 部分索引 idx_messages_notification_outbox（只含待补录行，(created_at, id) 有序，时间上限是索引上的区间）。
 */
export const NOTIFICATION_REPAIR_SQL = `SELECT id, address, from_address, from_name, subject, verification_code,
    verification_link, preview, created_at, notify_owner_ids
  FROM messages INDEXED BY idx_messages_notification_outbox
  WHERE notify_owner_ids IS NOT NULL AND notifications_queued_at IS NULL AND deleted_at IS NULL AND created_at < ?1
    AND direction = 'inbound' AND status IN ('received', 'degraded')
  ORDER BY created_at, id LIMIT ?2`;

/**
 * 只恢复新收件快照；历史无快照邮件不重新归属，也不会在用户认领后补推给新主人。
 * 只补收妥满 REPAIR_MIN_AGE_MS 的邮件，不与收件链路自己的入队竞争。先取元数据，正文逐条再读，
 * 避免一次把多封大正文拉进内存。
 */
export async function repairUnqueuedNotifications(env: Env, options: { limit?: number; now?: number } = {}): Promise<number> {
  const limit = Math.max(1, Math.min(100, options.limit ?? 30));
  const { results } = await env.db.prepare(NOTIFICATION_REPAIR_SQL)
    .bind((options.now ?? Date.now()) - REPAIR_MIN_AGE_MS, limit).all<{
      id: number; address: string; from_address: string; from_name: string; subject: string;
      verification_code: string; verification_link: string; preview: string; created_at: number; notify_owner_ids: string;
    }>();
  let queued = 0;
  for (const row of results) {
    let ownerIds: unknown;
    try { ownerIds = JSON.parse(row.notify_owner_ids); } catch { continue; }
    if (!Array.isArray(ownerIds) || ownerIds.some(id => !Number.isInteger(id) || id <= 0)) continue;
    try {
      const body = await env.db.prepare('SELECT body_text, body_html, body_r2_key FROM messages WHERE id = ?')
        .bind(row.id).first<{ body_text: string; body_html: string; body_r2_key: string | null }>();
      if (!body) continue;
      const { bodyText: text, bodyHtml: html } = await readMailBody(env, { bodyText: body.body_text, bodyHtml: body.body_html, bodyR2Key: body.body_r2_key });
      queued += (await enqueueMailNotifications(env, null, { ownerIds: ownerIds as number[],
        message: { id: row.id, address: row.address, fromAddress: row.from_address, fromName: row.from_name,
          subject: row.subject, verificationCode: row.verification_code, verificationLink: row.verification_link ?? '', preview: row.preview,
          createdAt: new Date(Number(row.created_at)).toISOString() },
        text, html,
      })).length;
    } catch {
      console.error('收件通知任务补录失败:', row.id);
    }
  }
  return queued;
}

async function deliver(env: Env, job: Job, owners?: Map<number, NotifyOwner>): Promise<boolean> {
  const owner = owners?.get(job.userId) ?? (await loadNotifyOwners(env, [job.userId])).get(job.userId);
  if (!owner || !owner.active) return false;
  const prefs = owner.prefs;
  if (job.channel === 'forward' || !prefs[job.channel].enabled) return false;
  const payload = job.payload as unknown as Payload;
  if (!payload.message || typeof payload.body !== 'string') {
    throw new NotificationDeliveryError('通知任务格式无效', null, false);
  }
  const message = payload.message;
  const info = {
    subject: message.subject, fromAddress: message.fromAddress, fromName: message.fromName,
    toAddress: message.address, code: message.verificationCode,
    body: payload.body + (payload.bodyTruncated ? '\n…（正文过长，已截断）' : ''),
    link: env.site_origin ? `${env.site_origin.replace(/\/+$/, '')}/mail/${message.id}` : undefined,
  };
  if (job.channel === 'feishu') {
    await sendFeishuNotification(prefs.feishu, info, { throwOnError: true, attempts: 1 });
  } else if (job.channel === 'pushdeer') {
    await sendPushDeerNotification(prefs.pushdeer, info, { throwOnError: true });
  } else {
    // 升级前入队的任务载荷没有 verificationLink，补空串保持字段齐全
    await sendNotifyWebhook(prefs.webhook, { event: 'mail.received', message: { ...message, verificationLink: message.verificationLink ?? '' } }, { throwOnError: true });
  }
  return true;
}

export interface NotificationProcessResult {
  processed: number;
  succeeded: number;
  failed: number;
  deferred: number;
  skipped: number;
}

/** 原子认领避免并发重复投递；不确定的旧 processing 不自动重发，避免误报/重复通知。 */
export async function processNotificationJobs(
  env: Env,
  options: { limit?: number; concurrency?: number; jobIds?: number[]; owners?: Map<number, NotifyOwner> } = {},
): Promise<NotificationProcessResult> {
  const db = createDb(env);
  const now = new Date();
  // 邮箱转发在交给 send_email 之前才写 forward_mode='relay'：仍为空的一定没发出，标 failed（转发任务不自动重试，
  // 用户可重新转发原邮件）；其余结果不明，标 unknown
  const forwardNotHanded = sql`${notificationJobs.channel} = 'forward' AND ${notificationJobs.forwardMode} = ''`;
  const expireStale = db.update(notificationJobs).set({
    status: sql`CASE WHEN ${forwardNotHanded} THEN 'failed' ELSE 'unknown' END`,
    lastError: sql`CASE WHEN ${forwardNotHanded} THEN '转发中断，邮件未交给发信服务，可重新转发原邮件'
      ELSE '任务处理超时，投递结果未确认，请检查后手动重试' END`,
    updatedAt: now,
  }).where(and(eq(notificationJobs.status, 'processing'), lt(notificationJobs.updatedAt, new Date(now.getTime() - PROCESSING_LEASE_MS))));
  const result: NotificationProcessResult = { processed: 0, succeeded: 0, failed: 0, deferred: 0, skipped: 0 };
  if (options.jobIds && !options.jobIds.length) {
    await expireStale;
    return result;
  }
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 8)));
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 4)));
  // 过期租约标记与候选查询同一往返
  const [, candidates] = await db.batch([expireStale, db.select({ id: notificationJobs.id, messageId: notificationJobs.messageId })
    .from(notificationJobs).where(and(
    eq(notificationJobs.status, 'pending'), lte(notificationJobs.nextAttemptAt, now),
    inArray(notificationJobs.channel, [...MAIL_CHANNELS]),
    options.jobIds ? inArray(notificationJobs.id, options.jobIds.slice(0, 90)) : undefined,
  )).orderBy(asc(notificationJobs.nextAttemptAt), asc(notificationJobs.id)).limit(limit)]);
  let index = 0;
  const workers = await Promise.allSettled(Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
    while (index < candidates.length) {
      const candidate = candidates[index++]!;
      // 逐条认领：轮到投递时才转为 processing，waitUntil 被截断时未开始的任务仍是 pending，由 cron 接着投递。
      // 同一往返复核源邮件仍在、且不在永久删除中：入队之后才删的邮件不再推送（载荷随终态清空）
      const [[claimed], source] = await db.batch([db.update(notificationJobs).set({
        status: 'processing', attempts: sql`${notificationJobs.attempts} + 1`,
        lastAttemptAt: new Date(), updatedAt: new Date(),
      }).where(and(eq(notificationJobs.id, candidate.id), eq(notificationJobs.status, 'pending'),
        lte(notificationJobs.nextAttemptAt, now))).returning(),
      db.select({ id: messages.id }).from(messages)
        .where(and(eq(messages.id, candidate.messageId ?? 0), isNull(messages.purgeToken))).limit(1)]);
      if (!claimed) continue;
      result.processed += 1;
      let status: DeliveryStatus = 'succeeded';
      let lastError = '';
      let lastHttpStatus: number | null = null;
      let nextAttemptAt = new Date();
      try {
        if (payloadPurged(claimed.payload) || !source.length) {
          status = 'skipped';
          lastError = SOURCE_PURGED;
          result.skipped += 1;
        } else if (!await deliver(env, claimed, options.owners)) {
          status = 'skipped';
          lastError = '用户或该通知通道已停用';
          result.skipped += 1;
        } else {
          result.succeeded += 1;
        }
      } catch (error) {
        const retryable = error instanceof NotificationDeliveryError ? error.retryable : !(error instanceof AppError);
        lastHttpStatus = error instanceof NotificationDeliveryError ? error.httpStatus : null;
        lastError = error instanceof AppError ? error.message.slice(0, 300) : '通知任务处理失败';
        if (retryable && claimed.attempts < claimed.maxAttempts && claimed.channel !== 'webhook') {
          status = 'pending';
          // 退避按本轮内第几次算：手动重试不清零 attempts（它兼作租约版本），按累计次数会越退越久直至日期溢出
          const round = Math.min(AUTO_ATTEMPTS, Math.max(1, claimed.attempts - (claimed.maxAttempts - AUTO_ATTEMPTS)));
          nextAttemptAt = new Date(Date.now() + 60_000 * 2 ** (round - 1));
          result.deferred += 1;
        } else {
          status = 'failed';
          result.failed += 1;
        }
      }
      // 若成功外发后状态写入失败，保留 processing，下一轮标记 unknown；不把它当未发自动重试。
      // 成功与跳过是终态，载荷（主题、验证码、正文摘录）不再需要，随状态一起清空；failed/unknown 留作重试
      const terminal = status === 'succeeded' || status === 'skipped';
      await db.update(notificationJobs).set({ status, lastError, lastHttpStatus, nextAttemptAt, updatedAt: new Date(),
        ...(terminal ? { payload: {} } : {}) })
        .where(and(eq(notificationJobs.id, claimed.id), eq(notificationJobs.status, 'processing'), eq(notificationJobs.attempts, claimed.attempts)));
    }
  }));
  if (workers.some(worker => worker.status === 'rejected')) console.error('部分通知任务数据库操作失败，保留待确认状态');
  return result;
}

/** 同步测试/转发也记录结果；调用方不得传完整端点/密钥或未经脱敏的第三方响应。 */
export async function recordDeliveryResult(env: Env, input: {
  userId: number; messageId: number | null; channel: Channel; target?: string;
  status: 'succeeded' | 'failed' | 'skipped' | 'unknown'; error?: string; httpStatus?: number | null;
  forwardMode?: ForwardMode;
}): Promise<void> {
  const now = new Date();
  const target = input.target || '';
  const forwardMode = input.forwardMode ?? '';
  const dedupeKey = input.messageId === null ? `test:${crypto.randomUUID()}` : `mail:${input.messageId}:${input.userId}:${input.channel}:${target}`;
  try {
    await createDb(env).insert(notificationJobs).values({
      userId: input.userId, messageId: input.messageId, channel: input.channel, target,
      payload: {}, status: input.status, attempts: 1, maxAttempts: 1, nextAttemptAt: now,
      createdAt: now, updatedAt: now, lastAttemptAt: now, lastError: (input.error || '').slice(0, 300),
      lastHttpStatus: input.httpStatus ?? null, dedupeKey, forwardMode,
    }).onConflictDoUpdate({ target: notificationJobs.dedupeKey, set: {
      status: input.status, lastError: (input.error || '').slice(0, 300), lastHttpStatus: input.httpStatus ?? null, updatedAt: now,
      forwardMode,
    } });
  } catch {
    console.error('通知/转发结果保存失败');
  }
}

export async function retryNotificationJob(env: Env, userId: number, id: number): Promise<void> {
  const db = createDb(env);
  const row = await db.select().from(notificationJobs).where(and(eq(notificationJobs.id, id), eq(notificationJobs.userId, userId))).get();
  if (!row) throw new AppError('not_found', '通知任务不存在');
  if (row.channel === 'forward') throw new AppError('validation_failed', '邮箱转发请在确认收件情况后重新转发原邮件');
  if (row.messageId === null) throw new AppError('validation_failed', '请使用发送测试按钮重新验证配置');
  if (!['failed', 'unknown'].includes(row.status)) throw new AppError('conflict', '该通知任务无需重试');
  // 源邮件已永久删除时不再推送它的内容：任务转为 skipped 并清空载荷
  const [source, prefs] = await Promise.all([
    db.select({ id: messages.id }).from(messages).where(eq(messages.id, row.messageId)).get(),
    getUserNotifyPrefs(env, userId),
  ]);
  if (!source) {
    await db.update(notificationJobs).set({ status: 'skipped', payload: {}, lastError: SOURCE_PURGED, updatedAt: new Date() })
      .where(and(eq(notificationJobs.id, id), eq(notificationJobs.userId, userId),
        eq(notificationJobs.attempts, row.attempts), inArray(notificationJobs.status, ['failed', 'unknown'])));
    throw new AppError('not_found', SOURCE_PURGED);
  }
  if (!prefs[row.channel].enabled) throw new AppError('validation_failed', '请先启用该通知通道');
  // Attempts also fence the processor that owns this lease. Keep them monotonic:
  // resetting to zero lets an expired first attempt overwrite a new first attempt.
  const reset = await db.update(notificationJobs).set({
    status: 'pending', maxAttempts: row.attempts + (row.channel === 'webhook' ? 1 : AUTO_ATTEMPTS),
    nextAttemptAt: new Date(), updatedAt: new Date(), lastError: '', lastHttpStatus: null,
  }).where(and(eq(notificationJobs.id, id), eq(notificationJobs.userId, userId),
    eq(notificationJobs.attempts, row.attempts), inArray(notificationJobs.status, ['failed', 'unknown']))).returning({ id: notificationJobs.id });
  if (!reset.length) throw new AppError('conflict', '通知任务状态已改变');
}

/** 每日清理每批删除的条数与单轮时长：一批删满就接着删下一批，直到清完或用完时长 */
const CLEANUP_BATCH = 500;
const CLEANUP_BUDGET_MS = 5_000;
/** 保留期外的终态任务删一批（导出供 EXPLAIN 回归）。?1 创建时间上限、?2 批量 */
export const NOTIFICATION_CLEANUP_SQL = `DELETE FROM notification_jobs WHERE id IN (SELECT id FROM notification_jobs
  WHERE status IN ('succeeded', 'failed', 'skipped', 'unknown') AND created_at < ?1 LIMIT ?2)`;

/**
 * 每日清理保留期外的终态任务。选取与删除是同一条语句，终态与期限在删除时判断：
 * 先读出 id 再按 id 删，会误删其间被手动重试重排为 pending 的任务。
 */
export async function cleanupNotificationJobs(env: Env, retentionDays = 30, budgetMs = CLEANUP_BUDGET_MS): Promise<number> {
  const before = Date.now() - Math.max(1, retentionDays) * 86_400_000;
  const deadline = Date.now() + budgetMs;
  let deleted = 0;
  do {
    const changes = (await env.db.prepare(NOTIFICATION_CLEANUP_SQL).bind(before, CLEANUP_BATCH).run()).meta.changes ?? 0;
    deleted += changes;
    if (changes < CLEANUP_BATCH) break;
  } while (Date.now() < deadline);
  return deleted;
}

/**
 * 通知健康：偏好读取与一个 batch（计数、各通道最新一条、角色、认领地址）并行，
 * 再一次性读出全部转发计数；往返从每通道/每目标一次降到 3 次以内。
 */
export async function getNotificationHealth(env: Env, userId: number): Promise<NotificationHealth> {
  const db = createDb(env);
  const channelsAll = [...MAIL_CHANNELS, 'forward' as const];
  const latestQuery = (channel: Channel) => db.select({
    id: notificationJobs.id, messageId: notificationJobs.messageId, target: notificationJobs.target,
    status: notificationJobs.status, attempts: notificationJobs.attempts, maxAttempts: notificationJobs.maxAttempts,
    lastError: notificationJobs.lastError, lastHttpStatus: notificationJobs.lastHttpStatus,
    createdAt: notificationJobs.createdAt, updatedAt: notificationJobs.updatedAt,
    nextAttemptAt: notificationJobs.nextAttemptAt, lastAttemptAt: notificationJobs.lastAttemptAt,
  }).from(notificationJobs).where(and(eq(notificationJobs.userId, userId), eq(notificationJobs.channel, channel)))
    .orderBy(desc(notificationJobs.id)).limit(1);
  const [prefs, [counts, latestFeishu, latestPushdeer, latestWebhook, latestForward, user, owned]] = await Promise.all([
    getUserNotifyPrefs(env, userId),
    db.batch([
      db.select({ channel: notificationJobs.channel,
        pendingCount: sql<number>`sum(case when ${notificationJobs.status} in ('pending','processing') then 1 else 0 end)`,
        failedCount: sql<number>`sum(case when ${notificationJobs.status} in ('failed','unknown') then 1 else 0 end)`,
      }).from(notificationJobs).where(eq(notificationJobs.userId, userId)).groupBy(notificationJobs.channel),
      latestQuery('feishu'), latestQuery('pushdeer'), latestQuery('webhook'), latestQuery('forward'),
      db.select({ role: users.role }).from(users).where(eq(users.id, userId)).limit(1),
      db.select({ address: mailboxes.address }).from(mailboxes).where(eq(mailboxes.userId, userId)),
    ]),
  ]);
  const latestByChannel = { feishu: latestFeishu[0], pushdeer: latestPushdeer[0], webhook: latestWebhook[0], forward: latestForward[0] };
  const channels = channelsAll.map(channel => {
    const latest = latestByChannel[channel];
    const count = counts.find(row => row.channel === channel);
    return {
      channel, enabled: prefs[channel].enabled,
      latest: latest ? { ...latest, createdAt: latest.createdAt.toISOString(), updatedAt: latest.updatedAt.toISOString(),
        nextAttemptAt: latest.nextAttemptAt.toISOString(), lastAttemptAt: latest.lastAttemptAt?.toISOString() ?? null } : null,
      pendingCount: Number(count?.pendingCount || 0), failedCount: Number(count?.failedCount || 0),
    };
  });
  const now = new Date();
  const window = dayWindow(now);
  const domains = [...new Set([
    ...owned.map(row => getEmailDomain(row.address)),
    ...(user[0]?.role === 'admin' ? await getDomains(env) : []),
  ])];
  const targets = [...new Set(prefs.forward.addresses.map(normalizeEmail))];
  const counters = await readForwardCounters(env, window, targets, domains);
  return { channels, forward: {
    domainLimit: FORWARD_DOMAIN_DAILY_LIMIT, targetLimit: FORWARD_TARGET_DAILY_LIMIT,
    windowEndsAt: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)).toISOString(),
    targets: targets.map(address => {
      const count = counters.get(`fwd-target\n${address}`) ?? 0;
      return { address, attempts: count, remaining: Math.max(0, FORWARD_TARGET_DAILY_LIMIT - count) };
    }),
    domains: domains.map(domain => {
      const count = counters.get(`fwd-domain\n${domain}`) ?? 0;
      return { domain, attempts: count, remaining: Math.max(0, FORWARD_DOMAIN_DAILY_LIMIT - count) };
    }),
  } };
}

/** 当日转发计数：按 (scope, subject) 一次批量读出，主键查找，键为 `scope\nsubject` */
async function readForwardCounters(env: Env, window: number, targets: string[], domains: string[]): Promise<Map<string, number>> {
  const out = new Map<string, number>();
  const keys = [
    ...targets.map(subject => ['fwd-target', subject] as const),
    ...domains.map(subject => ['fwd-domain', subject] as const),
  ];
  if (!keys.length) return out;
  // 每个键 2 个绑定 + window 1 个，单批 45 个键不超过 D1 的 100 参数上限
  const statements = chunk(keys, 45).map(batch => env.db.prepare(`SELECT scope, subject, count FROM rate_counters
    WHERE "window" = ? AND (${batch.map(() => '(scope = ? AND subject = ?)').join(' OR ')})`)
    .bind(window, ...batch.flat()));
  for (const result of await env.db.batch<{ scope: string; subject: string; count: number }>(statements)) {
    for (const row of result.results) out.set(`${row.scope}\n${row.subject}`, Number(row.count));
  }
  return out;
}
