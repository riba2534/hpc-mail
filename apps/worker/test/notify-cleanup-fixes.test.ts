import { env } from 'cloudflare:test';
import { MAX_ACTIVE_SESSIONS_PER_USER, WEBHOOK_MAX_ATTEMPTS } from '@hpc-mail/shared';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client.js';
import { draftAttachments, drafts, forwardConfirmations, messages, notificationJobs, sessions, users } from '../src/db/schema.js';
import {
  cleanupNotificationJobs, enqueueMailNotifications, processNotificationJobs, repairUnqueuedNotifications,
} from '../src/services/notification-jobs.js';
import { updateUserNotifyPrefs } from '../src/services/notify-prefs.js';
import { createSession } from '../src/services/session.js';
import { deleteUser } from '../src/services/user.js';
import { cleanupWebhookDeliveries, processWebhookDeliveries } from '../src/services/webhooks.js';

const db = createDb(env);
const pd = { enabled: true, endpoint: '', pushkey: 'PDU_SYNTHETIC_TEST' };
const webhook = { enabled: true, url: 'https://notify.example.com/mail', secret: '' };
const DAY = 86_400_000;
let seq = 0;

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

async function seedUser(name: string, role: 'admin' | 'user' = 'user'): Promise<number> {
  const user = await db.insert(users).values({ username: `ncf-${name}-${++seq}`, passwordHash: 'x', role, status: 'active' })
    .returning({ id: users.id }).get();
  return user!.id;
}

async function seedMessage(address: string, extra: Partial<typeof messages.$inferInsert> = {}): Promise<number> {
  const row = await db.insert(messages).values({ direction: 'inbound', address, domain: 'example.test', status: 'received',
    fromAddress: 'sender@example.net', subject: 'secret subject 482913', preview: 'secret', ...extra }).returning({ id: messages.id }).get();
  return row!.id;
}

const notify = (userId: number, id: number, address: string) => enqueueMailNotifications(env, null, { ownerIds: [userId],
  message: { id, address, fromAddress: 'sender@example.net', fromName: 'Sender', subject: 'secret subject 482913',
    verificationCode: '482913', preview: 'secret', createdAt: new Date().toISOString() }, text: 'secret body 482913' });
const jobsOf = (messageId: number) => db.select().from(notificationJobs).where(eq(notificationJobs.messageId, messageId)).all();

describe('通知：永久删除后不入队、不外发', () => {
  it('源邮件正在永久删除或已删除时入队不写任务（不留下主题、验证码与正文）', async () => {
    const user = await seedUser('enqueue-guard');
    await updateUserNotifyPrefs(env, user, { webhook, pushdeer: pd });
    const purging = await seedMessage('purging@example.test', { purgeToken: 'ncf-purging-token' });
    expect(await notify(user, purging, 'purging@example.test')).toEqual([]);
    const gone = await seedMessage('gone@example.test');
    await db.delete(messages).where(eq(messages.id, gone));
    expect(await notify(user, gone, 'gone@example.test')).toEqual([]);
    expect([...await jobsOf(purging), ...await jobsOf(gone)]).toEqual([]);

    // 邮件还在时照常写入，重复入队按去重键跳过
    const live = await seedMessage('live@example.test');
    expect(await notify(user, live, 'live@example.test')).toHaveLength(2);
    expect(await notify(user, live, 'live@example.test')).toEqual([]);
    expect((await jobsOf(live)).map((job) => job.channel).sort()).toEqual(['pushdeer', 'webhook']);
    await db.delete(notificationJobs).where(eq(notificationJobs.messageId, live));
  });

  it('领取时复核源邮件：入队之后进入永久删除或已被删的，跳过并清空载荷，不外发', async () => {
    const user = await seedUser('claim-guard');
    await updateUserNotifyPrefs(env, user, { webhook });
    const purging = await seedMessage('claim-purging@example.test');
    const deleted = await seedMessage('claim-deleted@example.test');
    const live = await seedMessage('claim-live@example.test');
    const ids = [
      ...await notify(user, purging, 'claim-purging@example.test'),
      ...await notify(user, deleted, 'claim-deleted@example.test'),
      ...await notify(user, live, 'claim-live@example.test'),
    ];
    expect(ids).toHaveLength(3);
    await db.update(messages).set({ purgeToken: 'ncf-claim-token' }).where(eq(messages.id, purging));
    await db.delete(messages).where(eq(messages.id, deleted));
    const fetchMock = vi.fn(async () => Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetchMock);
    expect(await processNotificationJobs(env, { jobIds: ids })).toMatchObject({ processed: 3, skipped: 2, succeeded: 1 });
    // 只有仍在的那封外发
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(init.body)).message.address).toBe('claim-live@example.test');
    for (const messageId of [purging, deleted]) {
      const [job] = await jobsOf(messageId);
      expect(job).toMatchObject({ status: 'skipped', payload: {}, lastError: '源邮件已永久删除，不再推送' });
    }
  });
});

describe('通知补录的最小等待', () => {
  it('收妥不满 90 秒的邮件不补录（收件链路可能还在等 AI 提码），满了才补', async () => {
    const user = await seedUser('repair-age');
    await updateUserNotifyPrefs(env, user, { webhook });
    const fresh = await seedMessage('repair-fresh@example.test', { notifyOwnerIds: [user], createdAt: new Date(Date.now() - 30_000) });
    await repairUnqueuedNotifications(env);
    expect(await jobsOf(fresh)).toEqual([]);
    expect((await db.select().from(messages).where(eq(messages.id, fresh)).get())!.notificationsQueuedAt).toBeNull();

    await repairUnqueuedNotifications(env, { now: Date.now() + 120_000 });
    expect(await jobsOf(fresh)).toHaveLength(1);
    await db.delete(notificationJobs).where(eq(notificationJobs.messageId, fresh));
  });
});

describe('通知重试退避', () => {
  it('手动重试过多次的任务，自动重试按本轮内第几次退避，不按累计次数指数放大', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await seedUser('backoff');
    await updateUserNotifyPrefs(env, user, { pushdeer: pd });
    const source = await seedMessage('backoff@example.test');
    const [id] = await notify(user, source, 'backoff@example.test');
    // 第 4 次手动重试之后：累计已试 12 次，本轮上限 15 次
    await db.update(notificationJobs).set({ attempts: 12, maxAttempts: 15, nextAttemptAt: new Date(0) }).where(eq(notificationJobs.id, id!));
    vi.stubGlobal('fetch', vi.fn(async () => new Response('busy', { status: 502 })));
    const started = Date.now();
    expect(await processNotificationJobs(env, { jobIds: [id!] })).toMatchObject({ deferred: 1 });
    const first = (await db.select().from(notificationJobs).where(eq(notificationJobs.id, id!)).get())!;
    expect(first).toMatchObject({ status: 'pending', attempts: 13 });
    // 本轮第 1 次失败：1 分钟后再试（按累计次数是 2^12 分钟）
    expect(first.nextAttemptAt.getTime() - started).toBeLessThanOrEqual(65_000);

    await db.update(notificationJobs).set({ nextAttemptAt: new Date(0) }).where(eq(notificationJobs.id, id!));
    await processNotificationJobs(env, { jobIds: [id!] });
    const second = (await db.select().from(notificationJobs).where(eq(notificationJobs.id, id!)).get())!;
    expect(second).toMatchObject({ status: 'pending', attempts: 14 });
    expect(second.nextAttemptAt.getTime() - Date.now()).toBeGreaterThan(100_000);
    expect(second.nextAttemptAt.getTime() - Date.now()).toBeLessThanOrEqual(125_000);
    await db.delete(notificationJobs).where(eq(notificationJobs.id, id!));
  });
});

describe('每日终态清理', () => {
  it('通知任务：一轮分批删完超过一批的到期终态，被重排为 pending 的旧任务不删', async () => {
    const user = await seedUser('cleanup-jobs');
    const old = Date.now() - 40 * DAY;
    await env.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1200)
      INSERT INTO notification_jobs (user_id, message_id, channel, payload, status, attempts, max_attempts, next_attempt_at,
        created_at, updated_at, dedupe_key)
      SELECT ?1, NULL, 'webhook', '{}', CASE i % 4 WHEN 0 THEN 'succeeded' WHEN 1 THEN 'failed' WHEN 2 THEN 'skipped' ELSE 'unknown' END,
        1, 1, ?2, ?2, ?2, 'ncf-cleanup:' || ?1 || ':' || i FROM n`).bind(user, old).run();
    // 手动重试把旧任务重排为 pending：仍在保留期外，但不是终态
    await env.db.prepare(`INSERT INTO notification_jobs (user_id, message_id, channel, payload, status, attempts, max_attempts,
        next_attempt_at, created_at, updated_at, dedupe_key) VALUES (?1, NULL, 'pushdeer', '{}', 'pending', 3, 6, ?2, ?2, ?2, ?3)`)
      .bind(user, old, `ncf-cleanup-pending:${user}`).run();
    expect(await cleanupNotificationJobs(env)).toBeGreaterThanOrEqual(1200);
    const left = await db.select({ status: notificationJobs.status }).from(notificationJobs).where(eq(notificationJobs.userId, user)).all();
    expect(left).toEqual([{ status: 'pending' }]);
  });

  it('Webhook 投递：一轮分批删完超过一批的到期终态，未完成的不删', async () => {
    const endpoint = 990_000 + (++seq);
    const old = Date.now() - 40 * DAY;
    await env.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 2500)
      INSERT INTO webhook_deliveries (endpoint_id, user_id, event_id, event_type, event_key, payload, status, attempts, next_attempt_at,
        created_at, updated_at)
      SELECT ?1, 1, 'evt_ncf_' || i, 'mail.sent', 'mail.sent:' || i, '', CASE i % 2 WHEN 0 THEN 'succeeded' ELSE 'failed' END, 1, ?2, ?2, ?2
      FROM n`).bind(endpoint, old).run();
    await env.db.prepare(`INSERT INTO webhook_deliveries (endpoint_id, user_id, event_id, event_type, event_key, payload, status, attempts,
        next_attempt_at, created_at, updated_at) VALUES (?1, 1, 'evt_ncf_pending', 'mail.sent', 'mail.sent:pending', '{}', 'pending', 2, ?2, ?2, ?2)`)
      .bind(endpoint, old).run();
    expect(await cleanupWebhookDeliveries(env)).toBeGreaterThanOrEqual(2500);
    const left = await env.db.prepare('SELECT status FROM webhook_deliveries WHERE endpoint_id = ?').bind(endpoint).all<{ status: string }>();
    expect(left.results).toEqual([{ status: 'pending' }]);
  });
});

describe('Webhook v2 投递内容生成失败与租约回收', () => {
  async function endpointFor(userId: number): Promise<number> {
    const row = await env.db.prepare(`INSERT INTO webhook_endpoints (user_id, url, secret, events, include_body, status, access_role, created_at, updated_at)
      VALUES (?1, 'https://hooks.example.com/ncf', 'whsec_ncf', '["mail.received"]', 1, 'active', 'admin', ?2, ?2) RETURNING id`)
      .bind(userId, Date.now()).first<{ id: number }>();
    return row!.id;
  }
  async function delivery(endpointId: number, userId: number, key: string, fields: { status?: string; attempts?: number; updatedAt?: number } = {}) {
    const now = Date.now();
    const row = await env.db.prepare(`INSERT INTO webhook_deliveries (endpoint_id, user_id, event_id, event_type, event_key, payload, status, attempts,
        next_attempt_at, created_at, updated_at) VALUES (?1, ?2, ?3, 'mail.received', ?4, '', ?5, ?6, 0, ?7, ?8) RETURNING id`)
      .bind(endpointId, userId, `evt_ncf_${++seq}`, key, fields.status ?? 'pending', fields.attempts ?? 0, now, fields.updatedAt ?? now)
      .first<{ id: number }>();
    return row!.id;
  }
  const rowOf = (id: number) => env.db.prepare('SELECT status, attempts, last_error, next_attempt_at FROM webhook_deliveries WHERE id = ?')
    .bind(id).first<{ status: string; attempts: number; last_error: string; next_attempt_at: number }>();

  it('读正文出错计入尝试次数并按退避重试，用满后失败；不外发，也不算端点连续失败', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const user = await seedUser('wh-payload');
    const endpoint = await endpointFor(user);
    await env.r2.put('body/ncf-corrupt.json', 'not json');
    const source = await seedMessage('wh-payload@example.test', { bodyText: 'preview', bodyR2Key: 'body/ncf-corrupt.json' });
    const id = await delivery(endpoint, user, `mail.received:${source}`);
    const fetchMock = vi.fn(async () => new Response('ok'));
    vi.stubGlobal('fetch', fetchMock);

    expect(await processWebhookDeliveries(env, { ids: [id] })).toMatchObject({ processed: 1, deferred: 1 });
    const first = (await rowOf(id))!;
    expect(first).toMatchObject({ status: 'pending', attempts: 1, last_error: '投递内容生成失败（读取邮件或正文出错）' });
    expect(first.next_attempt_at).toBeGreaterThan(Date.now());

    // 最后一次自动尝试仍失败：终态 failed，不再被放回
    await env.db.prepare('UPDATE webhook_deliveries SET attempts = ?, next_attempt_at = 0 WHERE id = ?').bind(WEBHOOK_MAX_ATTEMPTS - 1, id).run();
    expect(await processWebhookDeliveries(env, { ids: [id] })).toMatchObject({ processed: 1, failed: 1 });
    expect(await rowOf(id)).toMatchObject({ status: 'failed', attempts: WEBHOOK_MAX_ATTEMPTS });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(await env.db.prepare('SELECT status, consecutive_failures FROM webhook_endpoints WHERE id = ?').bind(endpoint).first())
      .toEqual({ status: 'active', consecutive_failures: 0 });
  });

  it('租约过期：已用满次数的直接失败，其余放回 pending', async () => {
    const user = await seedUser('wh-lease');
    const endpoint = await endpointFor(user);
    const stale = Date.now() - 10 * 60_000;
    const spent = await delivery(endpoint, user, 'mail.received:ncf-lease-spent', { status: 'processing', attempts: WEBHOOK_MAX_ATTEMPTS, updatedAt: stale });
    const manual = await delivery(endpoint, user, 'mail.received:ncf-lease-manual', { status: 'processing', attempts: WEBHOOK_MAX_ATTEMPTS + 1, updatedAt: stale });
    const retry = await delivery(endpoint, user, 'mail.received:ncf-lease-retry', { status: 'processing', attempts: 3, updatedAt: stale });
    // 只做租约回收，不投递
    await processWebhookDeliveries(env, { ids: [-1] });
    expect(await rowOf(spent)).toMatchObject({ status: 'failed', last_error: '投递处理超时，结果未确认' });
    expect(await rowOf(manual)).toMatchObject({ status: 'failed' });
    expect(await rowOf(retry)).toMatchObject({ status: 'pending', last_error: '' });
  });
});

describe('删除用户的级联清理', () => {
  it('同一事务删掉会话、草稿与附件、Webhook、转发确认与自己的通知任务，对象登记清理，分片上传 abort；不动其他用户', async () => {
    const admin = await seedUser('del-admin', 'admin');
    const target = await seedUser('del-target');
    const other = await seedUser('del-other');
    const now = new Date();
    for (const userId of [target, other]) {
      await db.insert(sessions).values({ id: `ncf-session-${userId}`, userId, createdAt: now, expiresAt: new Date(Date.now() + DAY) });
      await db.insert(forwardConfirmations).values({ userId, address: `fwd-${userId}@example.net`, tokenHash: `ncf-hash-${userId}`, expiresAt: new Date(Date.now() + DAY) });
      const endpoint = await env.db.prepare(`INSERT INTO webhook_endpoints (user_id, url, secret, events, status, created_at, updated_at)
        VALUES (?1, 'https://hooks.example.com/del', 'whsec_del', '["mail.sent"]', 'active', ?2, ?2) RETURNING id`).bind(userId, Date.now()).first<{ id: number }>();
      await env.db.prepare(`INSERT INTO webhook_deliveries (endpoint_id, user_id, event_id, event_type, event_key, payload, status, next_attempt_at, created_at, updated_at)
        VALUES (?1, ?2, ?3, 'mail.sent', 'mail.sent:1', '{}', 'pending', 0, ?4, ?4)`).bind(endpoint!.id, userId, `evt_del_${userId}`, Date.now()).run();
    }
    // 同一封邮件两个归属人各一条通知任务：只删被删用户自己的
    const source = await seedMessage('del-shared@example.test');
    await updateUserNotifyPrefs(env, target, { webhook });
    await updateUserNotifyPrefs(env, other, { webhook });
    await enqueueMailNotifications(env, null, { ownerIds: [target, other], text: 'body', message: { id: source, address: 'del-shared@example.test',
      fromAddress: 'sender@example.net', fromName: '', subject: 's', verificationCode: '', preview: 'body', createdAt: now.toISOString() } });
    const draft = await db.insert(drafts).values({ userId: target, content: {} as never, createdVia: 'web', updatedAt: now, bodyR2Key: `draft-body/ncf-${target}` })
      .returning({ id: drafts.id }).get();
    await db.insert(drafts).values({ userId: other, content: {} as never, createdVia: 'web', updatedAt: now, bodyR2Key: `draft-body/ncf-${other}` });
    await db.insert(draftAttachments).values([
      { userId: target, token: `ncf-att-${target}`, filename: 'a.txt', r2Key: `draft/ncf-${target}/a`, status: 'ready', draftId: draft!.id },
      { userId: target, token: `ncf-up-${target}`, filename: 'b.bin', r2Key: `draft/ncf-${target}/b`, status: 'uploading', uploadId: 'ncf-upload-1' },
      { userId: other, token: `ncf-att-${other}`, filename: 'c.txt', r2Key: `draft/ncf-${other}/c`, status: 'ready' },
    ]);

    const aborted: [string, string][] = [];
    const r2 = new Proxy(env.r2, { get(t, property) {
      if (property === 'resumeMultipartUpload') return (key: string, uploadId: string) => ({ abort: async () => { aborted.push([key, uploadId]); } });
      const value = Reflect.get(t, property);
      return typeof value === 'function' ? value.bind(t) : value;
    } });
    await deleteUser({ ...env, r2 } as typeof env, admin, target);

    const count = async (table: string, column: string, value: number) => (await env.db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`)
      .bind(value).first<{ n: number }>())!.n;
    for (const table of ['sessions', 'drafts', 'draft_attachments', 'webhook_endpoints', 'webhook_deliveries', 'forward_confirmations', 'notification_jobs']) {
      expect(await count(table, 'user_id', target), table).toBe(0);
      expect(await count(table, 'user_id', other), table).toBeGreaterThan(0);
    }
    const cleanup = await env.db.prepare('SELECT r2_key FROM storage_cleanup_jobs WHERE r2_key IN (?, ?, ?, ?)')
      .bind(`draft-body/ncf-${target}`, `draft/ncf-${target}/a`, `draft-body/ncf-${other}`, `draft/ncf-${other}/c`).all<{ r2_key: string }>();
    expect(cleanup.results.map((row) => row.r2_key).sort()).toEqual([`draft-body/ncf-${target}`, `draft/ncf-${target}/a`]);
    expect(aborted).toEqual([[`draft/ncf-${target}/b`, 'ncf-upload-1']]);
    await db.delete(notificationJobs).where(eq(notificationJobs.messageId, source));
  });
});

describe('单用户有效会话上限', () => {
  const active = (userId: number) => db.select({ id: sessions.id }).from(sessions)
    .where(and(eq(sessions.userId, userId), isNull(sessions.revokedAt), gt(sessions.expiresAt, new Date()))).all();

  it('新会话超出上限时同一事务吊销最早创建的会话；已吊销、已过期的不计入也不改；凭据复核失败时不吊销', async () => {
    const user = await seedUser('session-cap');
    const base = Date.now() - 2 * DAY;
    // 上线前已堆积的会话可能超过上限
    const existing = MAX_ACTIVE_SESSIONS_PER_USER + 2;
    await env.db.prepare(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < ?2 - 1)
      INSERT INTO sessions (id, user_id, created_at, expires_at) SELECT ?5 || i, ?1, ?3 + i * 60000, ?4 FROM n`)
      .bind(user, existing, base, Date.now() + DAY, `ncf-cap-${user}-`).run();
    await db.insert(sessions).values([
      { id: `ncf-cap-${user}-revoked`, userId: user, createdAt: new Date(base - DAY), expiresAt: new Date(Date.now() + DAY), revokedAt: new Date(base) },
      { id: `ncf-cap-${user}-expired`, userId: user, createdAt: new Date(base - DAY), expiresAt: new Date(Date.now() - 1000) },
    ]);

    // 凭据复核失败、新会话没写入时，不吊销任何会话
    await expect(createSession(env, user, { authVersion: 999, passwordHash: 'changed' })).rejects.toMatchObject({ code: 'bad_credentials' });
    expect(await active(user)).toHaveLength(existing);

    const sid = await createSession(env, user);
    const ids = (await active(user)).map((row) => row.id);
    expect(ids).toHaveLength(MAX_ACTIVE_SESSIONS_PER_USER);
    expect(ids).toContain(sid);
    for (const i of [0, 1, 2]) expect(ids).not.toContain(`ncf-cap-${user}-${i}`);
    expect(ids).toContain(`ncf-cap-${user}-3`);
    const revokedAt = async (id: string) => (await db.select().from(sessions).where(eq(sessions.id, id)).get())!.revokedAt?.getTime() ?? null;
    expect(await revokedAt(`ncf-cap-${user}-revoked`)).toBe(base);
    expect(await revokedAt(`ncf-cap-${user}-expired`)).toBeNull();
  });
});
