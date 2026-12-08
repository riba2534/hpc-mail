import { DEFAULT_USER_NOTIFY_PREFS, type CreatedApiKey, type Draft, type MessageSummary, type SingleUploadResult } from '@hpc-mail/shared';
import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { and, eq } from 'drizzle-orm';
import PostalMime from 'postal-mime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import {
  draftAttachments, drafts, emailDeliveryRefs, idempotencyRecords, mailboxes, messages, notificationJobs, storageCleanupJobs, users,
} from '../src/db/schema.js';
import { AppError } from '../src/lib/errors.js';
import { signToken } from '../src/lib/jwt.js';
import { processDeliveryEvent } from '../src/services/delivery-events.js';
import { DRAFT_SENDING_LEASE_MS, dispatchDueDrafts, purgeSentDrafts } from '../src/services/drafts.js';
import { forwardReceivedMail, type ForwardMail } from '../src/services/forwarding.js';
import {
  IDEMPOTENCY_PENDING_STALE_MS, beginIdempotentSend, bindIdempotentSend, completeIdempotentSend, failIdempotentSend,
  reclaimStaleIdempotency, type IdempotencyActor, type IdempotencyHandle,
} from '../src/services/idempotency.js';
import { processNotificationJobs } from '../src/services/notification-jobs.js';
import { loadNotifyOwners, updateUserNotifyPrefs } from '../src/services/notify-prefs.js';
import { sendMail, type LateAttachments } from '../src/services/outbound.js';
import { OUTBOUND_QUOTA_SCOPE, readCounter } from '../src/services/rate-counter.js';
import { runDraftAttachmentCleanup } from '../src/services/scheduled.js';
import { createSession } from '../src/services/session.js';
import { updateSettings } from '../src/services/setting.js';
import { upsertSuppressionStatement } from '../src/services/suppression.js';
import type { Env } from '../src/types.js';
import { TEST_PASSWORD, testPasswordHash, USER_SCOPES } from './key-helpers.js';
import { collectBackground } from './support/background.js';

vi.mock('cloudflare:email', () => ({
  EmailMessage: class {
    constructor(public from: string, public to: string, public raw: string) {}
  },
}));

/** sendMail、转发等登记的后台任务在每个用例结束前等完 */
const background = collectBackground();
const app = createApp();
const db = createDb(env);
const DOMAIN = 'sp.example.test';
const QUEUE = 'sp-email-events';
const MINUTE = 60_000;
let sequence = 0;
const unique = (prefix: string) => `${prefix}-${++sequence}-${crypto.randomUUID().slice(0, 6)}`;

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// ---------- 公共夹具 ----------

/** mock send_email：记下原文；withId=false 时不返回 Cloudflare 消息 ID */
function mailEnv(extra: Partial<Env> = {}, opts: { withId?: boolean } = {}) {
  const sent: { to: string; raw: string }[] = [];
  const send = vi.fn(async (mail: { to: string; raw: string }) => {
    sent.push({ to: mail.to, raw: mail.raw });
    return opts.withId === false ? undefined : { messageId: `cf-${sent.length}` };
  });
  return { runtime: { ...env, email: { send }, ...extra } as unknown as Env, sent, send };
}

interface DbHooks {
  /** 命中的语句换成执行时报错的语句（与线上 D1 报错同一时机） */
  fail?: (query: string) => boolean;
  /** 给命中的语句打标，含打标语句的 batch 交给 hook 包装 */
  tag?: (query: string) => boolean;
  hook?: (run: () => Promise<D1Result[]>) => Promise<D1Result[]>;
  /** 每条语句绑定参数时回调 */
  onBind?: (query: string, args: unknown[]) => void;
}

/** env.db 的替身；hook 里用未包装的 env.db，不会再触发自己 */
function hookedDb(hooks: DbHooks): D1Database {
  const tagged = new WeakSet<object>();
  return new Proxy(env.db, { get(target, property) {
    if (property === 'prepare') return (query: string) => {
      if (hooks.fail?.(query)) return target.prepare('SELECT * FROM injected_d1_failure');
      const statement = target.prepare(query);
      const isTagged = hooks.tag?.(query) ?? false;
      if (!isTagged && !hooks.onBind) return statement;
      if (isTagged) tagged.add(statement);
      const bind = statement.bind.bind(statement);
      statement.bind = (...args: unknown[]) => {
        hooks.onBind?.(query, args);
        const bound = bind(...args);
        if (isTagged) tagged.add(bound);
        return bound;
      };
      return statement;
    };
    if (property === 'batch') return (list: D1PreparedStatement[]) => {
      const run = () => target.batch(list);
      return hooks.hook && list.some((statement) => tagged.has(statement)) ? hooks.hook(run) : run();
    };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

async function call(runtime: Env, path: string, init?: RequestInit) {
  const ctx = createExecutionContext();
  const response = await app.request(path, init, runtime, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}
const auth = (key: string) => ({ Authorization: `Bearer ${key}` });
const json = (key: string, method: string, body: unknown, headers: Record<string, string> = {}): RequestInit =>
  ({ method, headers: { ...auth(key), 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
async function data<T>(response: Response, status: number): Promise<T> {
  const body = await response.json() as { data?: T; error?: { code: string; message: string } };
  expect(response.status, JSON.stringify(body)).toBe(status);
  return (body.data ?? body.error) as T;
}
type ErrorBody = { code: string; message: string };

async function account(prefix: string, quota = { dailyOutbound: 0, dailyRecipients: 0 }) {
  await updateSettings(env, {
    domains: { list: [{ domain: DOMAIN, public: true, perUserLimit: 0 }] },
    code_extract: { enabled: false, aiEnabled: false },
    quota,
    security: { require2fa: false },
    api: { enabled: true },
  });
  const name = unique(prefix);
  const [user] = await db.insert(users).values({ username: name, role: 'user', passwordHash: await testPasswordHash(), status: 'active', authVersionMigrated: true }).returning();
  const [box] = await db.insert(mailboxes).values({ address: `${name}@${DOMAIN}`, domain: DOMAIN, userId: user!.id }).returning();
  const sid = await createSession(env, user!.id);
  const jwt = await signToken(env.jwt_secret, { sub: user!.id, sid, epoch: 0, uepoch: 0 });
  const created = await data<CreatedApiKey>(await call(env, '/api/api-keys',
    json(jwt, 'POST', { name: `${name}-key`, scopes: USER_SCOPES, rateLimit: 600, password: TEST_PASSWORD })), 201);
  return { id: user!.id, key: created.key, address: box!.address, localPart: name, sender: { userId: user!.id, role: 'user' as const } };
}

async function upload(key: string, content = 'attachment') {
  const bytes = new TextEncoder().encode(content);
  return data<SingleUploadResult>(await call(env, '/v1/uploads?filename=a.txt&mimeType=text%2Fplain', {
    method: 'POST', headers: { ...auth(key), 'Content-Length': String(bytes.byteLength) }, body: bytes,
  }), 201);
}

const attachmentOf = (token: string) => db.select().from(draftAttachments).where(eq(draftAttachments.token, token)).get();
const draftRow = (id: number) => db.select().from(drafts).where(eq(drafts.id, id)).get();
const recordOf = (actor: IdempotencyActor, key: string) => db.select().from(idempotencyRecords).where(and(
  eq(idempotencyRecords.actorType, actor.type), eq(idempotencyRecords.actorId, actor.id), eq(idempotencyRecords.key, key))).get();

// ---------- 幂等占位 ----------

describe('幂等占位：绑定前中断不再永久 409', () => {
  const request = (subject: string) => ({ to: ['to@example.com'], subject });
  const actor = (): IdempotencyActor => ({ type: 'api_key', id: 970000 + Math.floor(Math.random() * 20000) });
  async function owner(who: IdempotencyActor, key: string, body: unknown): Promise<IdempotencyHandle> {
    const start = await beginIdempotentSend(env, who, key, body);
    if (start.kind !== 'owner' || !start.handle) throw new Error('expected owner');
    return start.handle;
  }
  /** 把占位挪到 ms 之前（占用时 created_at 与 updated_at 同时写入），返回旧执行视角的句柄 */
  async function age(handle: IdempotencyHandle, ms: number): Promise<IdempotencyHandle> {
    const at = new Date(Date.now() - ms);
    await db.update(idempotencyRecords).set({ createdAt: at, updatedAt: at }).where(and(
      eq(idempotencyRecords.actorType, handle.actor.type), eq(idempotencyRecords.actorId, handle.actor.id), eq(idempotencyRecords.key, handle.key)));
    return { ...handle, claimedAt: at };
  }
  async function outboundRow(subject: string) {
    return (await db.insert(messages).values({ direction: 'outbound', address: `idem@${DOMAIN}`, domain: DOMAIN,
      fromAddress: `idem@${DOMAIN}`, subject, preview: '', status: 'pending' }).returning().get())!;
  }

  it('超过 15 分钟仍未绑定：同 Key 同内容只有一个请求原子收回；旧执行迟到的绑定、完成与失败处理都不碰新执行的记录', async () => {
    const who = actor();
    const key = unique('idem-stale');
    const fresh = await owner(who, key, request('a'));
    await expect(beginIdempotentSend(env, who, key, request('a'))).rejects.toMatchObject({ code: 'send_in_progress' });
    const old = await age(fresh, IDEMPOTENCY_PENDING_STALE_MS + MINUTE);
    await expect(beginIdempotentSend(env, who, key, request('b'))).rejects.toMatchObject({ code: 'idempotency_mismatch' });

    const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => beginIdempotentSend(env, who, key, request('a'))));
    const owners = attempts.flatMap((result) => (result.status === 'fulfilled' && result.value.kind === 'owner' && result.value.handle
      ? [result.value.handle] : []));
    expect(owners).toHaveLength(1);
    expect(attempts.filter((result) => result.status === 'rejected')
      .every((result) => ((result as PromiseRejectedResult).reason as AppError).code === 'send_in_progress')).toBe(true);
    const current = owners[0]!;
    expect(current.claimedAt.getTime()).toBeGreaterThan(old.claimedAt.getTime());
    expect(await recordOf(who, key)).toMatchObject({ status: 'pending', messageId: null, createdAt: current.claimedAt });

    // 旧执行迟到：绑定失败并把自己的发件行标 failed，不外发
    const late = await outboundRow('late');
    await expect(bindIdempotentSend(env, old, late.id)).rejects.toMatchObject({ code: 'send_in_progress' });
    expect((await db.select().from(messages).where(eq(messages.id, late.id)).get())!.status).toBe('failed');
    // 旧执行的失败处理与完成都不动新执行的记录
    await failIdempotentSend(env, old, new AppError('internal', 'late failure'));
    await failIdempotentSend(env, old, new AppError('forbidden', 'late 4xx'));
    await completeIdempotentSend(env, old, { id: late.id } as MessageSummary);
    expect(await recordOf(who, key)).toMatchObject({ status: 'pending', messageId: null, createdAt: current.claimedAt });
    // 新执行照常绑定
    const mine = await outboundRow('mine');
    await bindIdempotentSend(env, current, mine.id);
    expect((await recordOf(who, key))!.messageId).toBe(mine.id);
  });

  it('cron 把超时未绑定的占位转 failed：之后旧执行的绑定落空、同 Key 可重试；未超时、已绑定、已完成的不动', async () => {
    const who = actor();
    const stale = await age(await owner(who, unique('cron-stale'), request('s')), IDEMPOTENCY_PENDING_STALE_MS + MINUTE);
    const fresh = await owner(who, unique('cron-fresh'), request('f'));
    const bound = await owner(who, unique('cron-bound'), request('b'));
    const boundRow = await outboundRow('bound');
    await bindIdempotentSend(env, bound, boundRow.id);
    await age(bound, IDEMPOTENCY_PENDING_STALE_MS + MINUTE);
    const done = await owner(who, unique('cron-done'), request('d'));
    await completeIdempotentSend(env, done, { id: 1 } as MessageSummary);
    await age(done, IDEMPOTENCY_PENDING_STALE_MS + MINUTE);

    expect(await reclaimStaleIdempotency(env)).toBeGreaterThanOrEqual(1);
    expect(await recordOf(who, stale.key)).toMatchObject({ status: 'failed', messageId: null, errorDetail: expect.stringContaining('未外发') });
    expect((await recordOf(who, fresh.key))!.status).toBe('pending');
    expect(await recordOf(who, bound.key)).toMatchObject({ status: 'pending', messageId: boundRow.id });
    expect((await recordOf(who, done.key))!.status).toBe('completed');

    const late = await outboundRow('late-after-cron');
    await expect(bindIdempotentSend(env, stale, late.id)).rejects.toMatchObject({ code: 'send_in_progress' });
    expect((await beginIdempotentSend(env, who, stale.key, request('s'))).kind).toBe('owner');
  });

  it('发信前出错、幂等记录收尾也写失败时，返回原始错误而不是收尾的 500', async () => {
    const me = await account('idem-orig');
    const other = await account('idem-other');
    const runtime = { ...env, db: hookedDb({ fail: (query) => query.startsWith('delete from "idempotency_records"') }) } as Env;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const error = await data<ErrorBody>(await call(runtime, '/v1/messages', json(me.key, 'POST',
      { from: other.address, to: ['x@example.com'], subject: 'forbidden', text: 'x' }, { 'Idempotency-Key': unique('orig') })), 403);
    expect(error.code).toBe('forbidden');
  });
});

// ---------- 外发日配额 ----------

describe('外发日配额', () => {
  it('跨 UTC 零点：URL 附件拉取失败时退回占用当天的额度，次日计数不被扣成负数', async () => {
    const me = await account('quota-midnight', { dailyOutbound: 5, dailyRecipients: 20 });
    const { runtime } = mailEnv();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2031-03-04T23:59:58Z'));
    const late: LateAttachments = {
      count: 1,
      load: async () => {
        vi.setSystemTime(new Date('2031-03-05T00:00:03Z'));
        throw new AppError('validation_failed', 'URL 附件拉取失败');
      },
    };
    await expect(sendMail(runtime, background.ctx, me.sender, {
      from: { localPart: me.localPart, domain: DOMAIN }, to: ['far@example.com'], cc: [], bcc: [], subject: 'midnight', text: 'x',
    }, [], 'https://sp.example.test', null, undefined, late)).rejects.toMatchObject({ code: 'validation_failed' });
    expect(await readCounter(env, OUTBOUND_QUOTA_SCOPE, String(me.id), 20310304)).toMatchObject({ count: 0, units: 0 });
    expect(await readCounter(env, OUTBOUND_QUOTA_SCOPE, String(me.id), 20310305)).toMatchObject({ count: 0, units: 0 });
  });

  it('超出日上限的请求什么也不占：不写计数、也不需要另起一次回退', async () => {
    const me = await account('quota-guard', { dailyOutbound: 1, dailyRecipients: 0 });
    const { runtime } = mailEnv();
    await data<MessageSummary>(await call(runtime, '/v1/messages', json(me.key, 'POST',
      { from: me.address, to: ['one@example.com'], subject: 'first', text: 'x' })), 201);
    const deltas: number[] = [];
    const spied = { ...runtime, db: hookedDb({ onBind: (query, args) => {
      if (query.includes('INSERT INTO rate_counters') && args[0] === OUTBOUND_QUOTA_SCOPE) deltas.push(Number(args[3]));
    } }) } as Env;
    const error = await data<ErrorBody>(await call(spied, '/v1/messages', json(me.key, 'POST',
      { from: me.address, to: ['two@example.com'], subject: 'second', text: 'x' })), 429);
    expect(error.message).toContain('每日外发上限');
    expect(deltas.every((delta) => delta >= 0)).toBe(true);
    expect((await readCounter(env, OUTBOUND_QUOTA_SCOPE, String(me.id), Number(new Date().toISOString().slice(0, 10).replace(/-/g, '')))).count).toBe(1);
  });

  it('部分收件人被抑制时只按实际投递的收件人占收件人额度', async () => {
    const me = await account('quota-suppressed', { dailyOutbound: 0, dailyRecipients: 10 });
    const blocked = `${unique('blocked')}@example.com`;
    await upsertSuppressionStatement(env, { address: blocked, sendingDomain: DOMAIN, reason: 'hard_bounce', detail: '550',
      expiresAt: null, eventId: unique('ev'), now: Date.now() }).run();
    const { runtime } = mailEnv({ delivery_events_queue: QUEUE } as Partial<Env>);
    const sent = await data<MessageSummary>(await call(runtime, '/v1/messages', json(me.key, 'POST',
      { from: me.address, to: [blocked, 'open@example.com'], subject: 'partial', text: 'x' })), 201);
    expect(sent.recipientOutcomes?.find((item) => item.address === blocked)).toMatchObject({ code: 'recipient_suppressed' });
    const day = Number(new Date().toISOString().slice(0, 10).replace(/-/g, ''));
    expect(await readCounter(env, OUTBOUND_QUOTA_SCOPE, String(me.id), day)).toMatchObject({ count: 1, units: 1 });
  });
});

// ---------- 草稿 ----------

describe('草稿与附件绑定同一事务', () => {
  it('并发两份草稿引用同一个上传：后提交的整体失败，不建草稿、不留半绑定', async () => {
    const me = await account('draft-race');
    const file = await upload(me.key);
    const winner = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST', { subject: 'winner' })), 201);
    let fired = false;
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('INSERT INTO drafts'),
      // 通过预检之后、提交之前，另一份草稿抢先占用了这个上传
      hook: async (run) => {
        if (!fired) {
          fired = true;
          await env.db.prepare('UPDATE draft_attachments SET draft_id = ? WHERE token = ?').bind(winner.id, file.token).run();
        }
        return run();
      },
    }) } as Env;
    const error = await data<ErrorBody>(await call(runtime, '/v1/drafts', json(me.key, 'POST',
      { subject: 'loser', attachmentTokens: [{ token: file.token }] })), 400);
    expect(fired).toBe(true);
    expect(error).toMatchObject({ code: 'validation_failed', message: expect.stringContaining(`草稿 #${winner.id}`) });
    expect((await db.select({ id: drafts.id }).from(drafts).where(eq(drafts.userId, me.id)).all()).map((row) => row.id)).toEqual([winner.id]);
    expect((await attachmentOf(file.token))!.draftId).toBe(winner.id);
  });

  it('修改草稿：旧附件的释放与草稿行同一事务，不会在之后删掉新版本刚绑定的附件', async () => {
    const me = await account('draft-late');
    const [first, second, third] = [await upload(me.key, '1'), await upload(me.key, '2'), await upload(me.key, '3')];
    const draft = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST',
      { subject: 'v1', attachmentTokens: [{ token: first.token }] })), 201);
    let fired = false;
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('update "drafts"'),
      // 本请求改完草稿行之后，另一个修改紧接着提交并绑定了 third
      hook: async (run) => {
        const results = await run();
        if (!fired) {
          fired = true;
          await env.db.batch([
            env.db.prepare('UPDATE drafts SET version = version + 1 WHERE id = ?').bind(draft.id),
            env.db.prepare('UPDATE draft_attachments SET draft_id = ? WHERE token = ?').bind(draft.id, third.token),
          ]);
        }
        return results;
      },
    }) } as Env;
    await data<Draft>(await call(runtime, `/v1/drafts/${draft.id}`, json(me.key, 'PATCH', { attachmentTokens: [{ token: second.token }] })), 200);
    expect(fired).toBe(true);
    expect((await attachmentOf(second.token))!.draftId).toBe(draft.id);
    expect((await attachmentOf(third.token))?.draftId).toBe(draft.id);
    expect(await attachmentOf(first.token)).toBeUndefined();
  });

  it('附件被别的草稿占用时修改整体不生效：草稿版本、旧附件都保持原样', async () => {
    const me = await account('draft-stuck');
    const [mine, theirs] = [await upload(me.key, 'm'), await upload(me.key, 't')];
    const draft = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST',
      { subject: 'v1', attachmentTokens: [{ token: mine.token }] })), 201);
    const other = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST', { subject: 'other' })), 201);
    let fired = false;
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('update "drafts"'),
      hook: async (run) => {
        if (!fired) {
          fired = true;
          await env.db.prepare('UPDATE draft_attachments SET draft_id = ? WHERE token = ?').bind(other.id, theirs.token).run();
        }
        return run();
      },
    }) } as Env;
    const error = await data<ErrorBody>(await call(runtime, `/v1/drafts/${draft.id}`, json(me.key, 'PATCH',
      { subject: 'v2', attachmentTokens: [{ token: theirs.token }] })), 400);
    expect(error.message).toContain(`草稿 #${other.id}`);
    expect(await draftRow(draft.id)).toMatchObject({ version: 1, content: expect.objectContaining({ subject: 'v1' }) });
    expect((await attachmentOf(mine.token))!.draftId).toBe(draft.id);
    expect((await attachmentOf(theirs.token))!.draftId).toBe(other.id);
  });

  it('同时带新 base64 附件时，报错仍指向被占用的那个上传，本次新转存的附件随后释放', async () => {
    const me = await account('draft-stuck-new');
    const theirs = await upload(me.key, 't');
    const draft = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST', { subject: 'v1' })), 201);
    const other = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST', { subject: 'other' })), 201);
    const before = new Set((await db.select().from(draftAttachments).where(eq(draftAttachments.userId, me.id)).all()).map((row) => row.token));
    let fired = false;
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('update "drafts"'),
      hook: async (run) => {
        if (!fired) {
          fired = true;
          await env.db.prepare('UPDATE draft_attachments SET draft_id = ? WHERE token = ?').bind(other.id, theirs.token).run();
        }
        return run();
      },
    }) } as Env;
    const error = await data<ErrorBody>(await call(runtime, `/v1/drafts/${draft.id}`, json(me.key, 'PATCH', {
      attachments: [{ filename: 'new.txt', contentType: 'text/plain', content: btoa('fresh') }],
      attachmentTokens: [{ token: theirs.token }],
    })), 400);
    expect(fired).toBe(true);
    expect(error.message).toBe(`附件已被草稿 #${other.id} 使用：${theirs.token}`);
    const after = (await db.select().from(draftAttachments).where(eq(draftAttachments.userId, me.id)).all()).map((row) => row.token);
    expect(after.filter((token) => !before.has(token))).toEqual([]);
  });
});

describe('已发送或已删除草稿遗留的附件', () => {
  it('保留期清理与每日附件清理都释放它们（登记对象清理），未发送草稿与未过期的附件保留', async () => {
    const me = await account('draft-leftover');
    const now = Date.now();
    const insertDraft = async (status: string, sentAt: number | null) => (await env.db.prepare(`INSERT INTO drafts
      (user_id, status, content, created_via, created_at, updated_at, sent_at) VALUES (?, ?, '{}', 'web', ?, ?, ?) RETURNING id`)
      .bind(me.id, status, now, now, sentAt).first<{ id: number }>())!.id;
    const expired = await insertDraft('sent', now - 8 * 86_400_000);
    const recent = await insertDraft('sent', now - 86_400_000);
    const active = await insertDraft('scheduled', null);
    const gone = await insertDraft('draft', null);
    await env.db.prepare('DELETE FROM drafts WHERE id = ?').bind(gone).run();
    const attach = async (draftId: number, ageMs: number) => {
      const token = unique('tok');
      const r2Key = `draft/${me.id}/${token}`;
      await env.db.prepare(`INSERT INTO draft_attachments (user_id, token, filename, size, r2_key, status, draft_id, created_at)
        VALUES (?, ?, 'a.txt', 1, ?, 'ready', ?, ?)`).bind(me.id, token, r2Key, draftId, now - ageMs).run();
      return { token, r2Key };
    };
    const old = 2 * 86_400_000;
    const ofExpired = await attach(expired, MINUTE);
    const ofRecent = await attach(recent, old);
    const ofRecentFresh = await attach(recent, MINUTE);
    const ofActive = await attach(active, old);
    const ofGone = await attach(gone, old);

    expect(await purgeSentDrafts(env)).toBeGreaterThanOrEqual(1);
    expect(await draftRow(expired)).toBeUndefined();
    expect(await attachmentOf(ofExpired.token)).toBeUndefined();

    await runDraftAttachmentCleanup(env);
    expect(await attachmentOf(ofRecent.token)).toBeUndefined();
    expect(await attachmentOf(ofGone.token)).toBeUndefined();
    expect(await attachmentOf(ofRecentFresh.token)).toBeDefined();
    expect(await attachmentOf(ofActive.token)).toBeDefined();
    const jobs = (await db.select().from(storageCleanupJobs).all()).map((job) => job.r2Key);
    expect(jobs).toEqual(expect.arrayContaining([ofExpired.r2Key, ofRecent.r2Key, ofGone.r2Key]));
    expect(jobs).not.toContain(ofActive.r2Key);
  });
});

describe('定时重试次数按本次安排计', () => {
  async function dispatch(runtime: Env = env) {
    const ctx = createExecutionContext();
    const report = await dispatchDueDrafts(runtime, ctx);
    await waitOnExecutionContext(ctx);
    return report;
  }
  async function scheduled(prefix: string) {
    const me = await account(prefix);
    const draft = await data<Draft>(await call(env, '/v1/drafts', json(me.key, 'POST', {
      from: me.address, to: [`${prefix}-to@example.com`], subject: 's', text: 'x', sendAt: new Date(Date.now() + 5 * MINUTE).toISOString(),
    })), 201);
    return { me, id: draft.id };
  }
  const stale = (id: number, values: Partial<typeof drafts.$inferInsert>) => db.update(drafts)
    .set({ status: 'sending', claimedAt: new Date(Date.now() - DRAFT_SENDING_LEASE_MS - MINUTE), ...values }).where(eq(drafts.id, id));

  it('重新安排时从当前 attempt 起算：之前的失败不累计，本次安排内仍最多 3 次', async () => {
    const { me, id } = await scheduled('draft-rebase');
    await db.update(drafts).set({ status: 'failed', attempt: 4 }).where(eq(drafts.id, id));
    await data<Draft>(await call(env, `/v1/drafts/${id}`, json(me.key, 'PATCH', { sendAt: new Date(Date.now() + 5 * MINUTE).toISOString() })), 200);
    expect(await draftRow(id)).toMatchObject({ status: 'scheduled', attempt: 4, scheduleAttemptBase: 4 });
    // 本次安排的第一次尝试中断：重排
    await stale(id, { attempt: 5 });
    expect(await dispatch()).toMatchObject({ recovered: 1 });
    expect(await draftRow(id)).toMatchObject({ status: 'scheduled', attempt: 5 });
    // 本次安排的第三次尝试中断：标失败
    await stale(id, { attempt: 7 });
    await dispatch();
    expect(await draftRow(id)).toMatchObject({ status: 'failed' });
  });

  it('立即发送失败、草稿回到定时：这一次不计入定时重试', async () => {
    const { me, id } = await scheduled('draft-now-fail');
    const other = await account('draft-now-other');
    await db.update(drafts).set({ content: withFrom(other.address, (await draftRow(id))!.content) }).where(eq(drafts.id, id));
    await data<ErrorBody>(await call(env, `/v1/drafts/${id}/send`, { method: 'POST', headers: auth(me.key) }), 403);
    expect(await draftRow(id)).toMatchObject({ status: 'scheduled', attempt: 1, scheduleAttemptBase: 1 });
  });

  it('租约恢复：重读时草稿已结束并进入新一轮，不误伤新一轮的幂等记录与状态', async () => {
    const { id } = await scheduled('draft-new-round');
    await stale(id, { attempt: 1 });
    await db.insert(idempotencyRecords).values({ actorType: 'draft', actorId: id, key: '1', requestHash: 'h', status: 'pending', updatedAt: new Date() });
    let fired = false;
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('UPDATE drafts SET status = \'sending\''),
      // 到期查询之后、重读之前：上一轮结束，草稿被立即发送重新认领
      hook: async (run) => {
        const results = await run();
        if (!fired) {
          fired = true;
          await db.update(drafts).set({ attempt: 2, claimedAt: new Date() }).where(eq(drafts.id, id));
          await db.insert(idempotencyRecords).values({ actorType: 'draft', actorId: id, key: '2', requestHash: 'h', status: 'pending', updatedAt: new Date() });
        }
        return results;
      },
    }) } as Env;
    expect(await dispatch(runtime)).toMatchObject({ recovered: 0 });
    expect(fired).toBe(true);
    expect(await draftRow(id)).toMatchObject({ status: 'sending', attempt: 2 });
    expect((await recordOf({ type: 'draft', id }, '2'))!.status).toBe('pending');
  });
});

/** 草稿内容换一个发件地址（别人认领的，发信鉴权会拒绝） */
function withFrom(address: string, content: NonNullable<Awaited<ReturnType<typeof draftRow>>>['content']) {
  const [localPart, domain] = address.split('@') as [string, string];
  return { ...content, from: { localPart, domain } };
}

// ---------- 转发 ----------

describe('转发的交出标记', () => {
  async function forwardSetup(prefix: string) {
    await updateSettings(env, { quota: { dailyOutbound: 0, dailyRecipients: 0, relayDaily: 0, relayPerUserDaily: 0, relayUnclaimedDaily: 0 } });
    const [user] = await db.insert(users).values({ username: unique(prefix), passwordHash: 'x', role: 'user', status: 'active' }).returning({ id: users.id });
    const target = `${unique(prefix)}@example.com`;
    await updateUserNotifyPrefs(env, user!.id, { forward: { ...DEFAULT_USER_NOTIFY_PREFS.forward, enabled: true, addresses: [target] } });
    const toAddress = `${unique(prefix)}@${DOMAIN}`;
    const [row] = await db.insert(messages).values({ address: toAddress, domain: DOMAIN, direction: 'inbound', status: 'received',
      notifyOwnerIds: [user!.id] }).returning({ id: messages.id });
    await db.insert(mailboxes).values({ address: toAddress, domain: DOMAIN, userId: user!.id });
    const mail: ForwardMail = { messageId: row!.id, ownerIds: [user!.id], fromAddress: 'sender@example.net', fromName: 'Sender', toAddress,
      domain: DOMAIN, subject: 'fwd', text: 'body', html: '', replyTo: [], attachments: [] };
    return { userId: user!.id, mail, owners: await loadNotifyOwners(env, [user!.id]) };
  }
  const jobOf = (messageId: number) => db.select().from(notificationJobs)
    .where(and(eq(notificationJobs.messageId, messageId), eq(notificationJobs.channel, 'forward'))).get();

  it('交给 send_email 时任务已标 relay；生成或交出之前中断的任务停在空的 forward_mode，巡检标 failed 且不外发', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const ok = await forwardSetup('fwd-ok');
    const seen: unknown[] = [];
    const { runtime, send } = mailEnv({ site_origin: 'https://sp.example.test' } as Partial<Env>);
    send.mockImplementationOnce(async () => {
      seen.push(await jobOf(ok.mail.messageId).then((job) => ({ status: job!.status, mode: job!.forwardMode })));
      return { messageId: 'cf-1' };
    });
    await forwardReceivedMail(runtime, ok.mail, ok.owners);
    expect(seen).toEqual([{ status: 'processing', mode: 'relay' }]);
    expect(await jobOf(ok.mail.messageId)).toMatchObject({ status: 'succeeded', forwardMode: 'relay' });

    // 交出标记与结果写回都失败（模拟进程在交出前被终止）：不外发，任务停在 processing、forward_mode 为空
    const killed = await forwardSetup('fwd-killed');
    const dead = mailEnv({ site_origin: 'https://sp.example.test', db: hookedDb({
      fail: (query) => query.includes("SET forward_mode = 'relay'") || query.startsWith('update "notification_jobs"'),
    }) } as Partial<Env>);
    await forwardReceivedMail(dead.runtime, killed.mail, killed.owners);
    expect(dead.send).not.toHaveBeenCalled();
    expect(await jobOf(killed.mail.messageId)).toMatchObject({ status: 'processing', forwardMode: '' });
    await db.update(notificationJobs).set({ updatedAt: new Date(Date.now() - 5 * MINUTE) }).where(eq(notificationJobs.messageId, killed.mail.messageId));
    await processNotificationJobs(env, { jobIds: [] });
    expect(await jobOf(killed.mail.messageId)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('未交给发信服务') });
  });

  it('巡检超时：未交出的转发标 failed，已交出（relay）的转发与其他通道标 unknown', async () => {
    const [user] = await db.insert(users).values({ username: unique('fwd-expire'), passwordHash: 'x', role: 'user', status: 'active' }).returning({ id: users.id });
    const old = new Date(Date.now() - 5 * MINUTE);
    const insert = async (channel: 'forward' | 'feishu', forwardMode: '' | 'relay') => (await db.insert(notificationJobs).values({
      messageId: 900000 + sequence, userId: user!.id, channel, target: 'x@example.com', payload: {}, status: 'processing', attempts: 1,
      maxAttempts: 1, nextAttemptAt: old, updatedAt: old, forwardMode, dedupeKey: unique('dedupe'),
    }).returning({ id: notificationJobs.id }).get())!.id;
    const [notHanded, handed, other] = [await insert('forward', ''), await insert('forward', 'relay'), await insert('feishu', '')];
    await processNotificationJobs(env, { jobIds: [] });
    const statusOf = async (id: number) => (await db.select().from(notificationJobs).where(eq(notificationJobs.id, id)).get())!;
    expect(await statusOf(notHanded)).toMatchObject({ status: 'failed', lastError: expect.stringContaining('可重新转发原邮件') });
    expect(await statusOf(handed)).toMatchObject({ status: 'unknown', lastError: expect.stringContaining('投递结果未确认') });
    expect(await statusOf(other)).toMatchObject({ status: 'unknown' });
  });
});

// ---------- 外发回填与投递回执 ----------

function deliveryEvent(type: string, fields: { messageId: string; sender: string; recipient: string; at?: number }) {
  return {
    type: `cf.email.sending.message.${type}`,
    payload: { eventId: crypto.randomUUID(), messageId: fields.messageId, sender: fields.sender, recipient: fields.recipient, delivery: { status: type } },
    metadata: { eventTimestamp: new Date(fields.at ?? Date.now()).toISOString() },
  };
}

describe('外发回填与投递回执', () => {
  it('回填「已提交但调用报错」后重试：不覆盖已经到达的回执，也不重复登记对应关系', async () => {
    const me = await account('backfill');
    const target = `${unique('rcpt')}@example.com`;
    let fired = false;
    const runtime = mailEnv({ delivery_events_queue: QUEUE, db: hookedDb({
      // 最终结果回填（增量回填只写逐收件人结果，不带 error_detail）
      tag: (query) => query.startsWith('update "messages"') && query.includes('"error_detail"') && query.includes('"recipient_outcomes"'),
      hook: async (run) => {
        const results = await run();
        if (fired) return results;
        fired = true;
        // 已提交；返回之前回执先到了，然后调用报错
        const row = (await db.select().from(messages).where(eq(messages.address, me.address)).all()).at(-1)!;
        expect(await processDeliveryEvent(env, deliveryEvent('delivered', { messageId: row.messageId!, sender: me.address, recipient: target })))
          .toBe('applied');
        throw new Error('D1 network connection lost');
      },
    }) } as Partial<Env>, { withId: false }).runtime;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const summary = await sendMail(runtime, background.ctx, me.sender, {
      from: { localPart: me.localPart, domain: DOMAIN }, to: [target], cc: [], bcc: [], subject: 'backfill', text: 'x',
    }, [], 'https://sp.example.test');
    await background.settle();
    expect(fired).toBe(true);
    expect(summary.status).toBe('sent');
    const row = (await db.select().from(messages).where(eq(messages.id, summary.id)).get())!;
    expect(row.status).toBe('delivered');
    expect(row.recipientOutcomes).toEqual([expect.objectContaining({ address: target, status: 'delivered', event: 'delivered' })]);
    expect(await db.select().from(emailDeliveryRefs).where(eq(emailDeliveryRefs.messageId, summary.id)).all()).toHaveLength(1);
  });

  async function outboundWithRef(prefix: string, createdAt = Date.now()) {
    const sender = `${unique(prefix)}@${DOMAIN}`;
    const recipient = `${unique(prefix)}@example.com`;
    const row = (await db.insert(messages).values({ direction: 'outbound', address: sender, domain: DOMAIN, fromAddress: sender,
      status: 'sent', recipientOutcomes: [{ address: recipient, status: 'sent' }], messageId: `<${unique('rfc')}@${DOMAIN}>` }).returning().get())!;
    const ref = (await db.insert(emailDeliveryRefs).values({ providerMessageId: null, rfcMessageId: row.messageId!.slice(1, -1), kind: 'message',
      messageId: row.id, sender, recipient, createdAt: new Date(createdAt) }).returning().get())!;
    return { sender, recipient, row, ref };
  }

  it('兜底匹配有时间上界：旧信重复或迟到的回执不落到事件之后才发出的信上', async () => {
    const { sender, recipient, row } = await outboundWithRef('upper');
    const now = Date.now();
    const result = await processDeliveryEvent(env, deliveryEvent('bounced', { messageId: 'unrelated-provider-id', sender, recipient,
      at: now - 2 * 60 * MINUTE }), { now });
    expect(result).toBe('unmatched');
    expect((await db.select().from(messages).where(eq(messages.id, row.id)).get())!.status).toBe('sent');
  });

  it('发件行回写一直冲突时，对应关系不标已处理，重投时仍能找到', async () => {
    const { sender, recipient, row, ref } = await outboundWithRef('conflict');
    const runtime = { ...env, db: hookedDb({
      tag: (query) => query.startsWith('UPDATE messages SET recipient_outcomes'),
      // 每次回写之前都有并发写入改动了发件行
      hook: async (run) => {
        await env.db.prepare(`UPDATE messages SET recipient_outcomes = recipient_outcomes || ' ' WHERE id = ?`).bind(row.id).run();
        return run();
      },
    }) } as Env;
    expect(await processDeliveryEvent(runtime, deliveryEvent('delivered', { messageId: ref.rfcMessageId!, sender, recipient }))).toBe('retry');
    expect((await db.select().from(emailDeliveryRefs).where(eq(emailDeliveryRefs.id, ref.id)).get())!.resolvedAt).toBeNull();
  });
});

// ---------- 回复 ----------

describe('回复原信的显示名与线程头', () => {
  async function inbound(me: { address: string }, values: Partial<typeof messages.$inferInsert>) {
    return (await db.insert(messages).values({
      direction: 'inbound', address: me.address, domain: DOMAIN, fromAddress: 'boss@example.com', fromName: 'Boss', subject: 'Plan',
      preview: 'p', status: 'received', messageId: `<${crypto.randomUUID()}@example.com>`, recipients: { to: [me.address], cc: [], bcc: [] },
      ...values,
    }).returning().get())!;
  }

  it('显示名带 CR/LF：回复照常外发，收件人显示名折成空格', async () => {
    const me = await account('reply-name');
    const src = await inbound(me, { fromName: 'Evil\r\n Bcc: victim@example.com\u0007' });
    const { runtime, sent } = mailEnv();
    const out = await data<MessageSummary>(await call(runtime, `/v1/messages/${src.id}/reply`, json(me.key, 'POST', { text: 'ok', quote: false })), 201);
    expect(out.status).toBe('sent');
    const parsed = await PostalMime.parse(sent[0]!.raw);
    expect(parsed.to).toEqual([{ address: 'boss@example.com', name: 'Evil Bcc: victim@example.com' }]);
    expect(parsed.bcc ?? []).toEqual([]);
  });

  it('Message-ID 含换行时不建线程头；References 里超过头部片段上限的丢弃，回复照常外发', async () => {
    const me = await account('reply-thread');
    const { runtime, sent } = mailEnv();
    const broken = await inbound(me, { messageId: '<a@example.com>\r\nX-Evil: 1' });
    const first = await data<MessageSummary>(await call(runtime, `/v1/messages/${broken.id}/reply`, json(me.key, 'POST', { text: 'ok', quote: false })), 201);
    expect((await db.select().from(messages).where(eq(messages.id, first.id)).get())!.inReplyTo).toBeNull();
    expect(sent[0]!.raw).not.toMatch(/^In-Reply-To:/m);

    const huge = `<${'h'.repeat(1200)}@example.com>`;
    const src = await inbound(me, { messageId: '<ok@example.com>', references: `${huge} <root@example.com>` });
    const second = await data<MessageSummary>(await call(runtime, `/v1/messages/${src.id}/reply`, json(me.key, 'POST', { text: 'ok', quote: false })), 201);
    expect(second.status).toBe('sent');
    const parsed = await PostalMime.parse(sent[1]!.raw);
    expect(parsed.inReplyTo).toBe('<ok@example.com>');
    expect(parsed.references).toBe('<root@example.com> <ok@example.com>');
  });
});
