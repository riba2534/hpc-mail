import { env } from 'cloudflare:test';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client.js';
import { emailEventSubscriptions, hostedDomains, users } from '../src/db/schema.js';
import {
  syncDeliveryEventSubscriptions, subscribeHostedDomainEvents, SUBSCRIBED_EVENTS, VERIFY_LIMIT,
} from '../src/services/event-subscriptions.js';
import { syncHostedDomain } from '../src/services/hosted-domain.js';
import { runScheduled } from '../src/services/scheduled.js';
import { updateSettings } from '../src/services/setting.js';
import type { Env } from '../src/types.js';

const ACCOUNT = 'acct-events';
const QUEUE = 'hpc-mail-email-events';
const db = createDb(env);
const runtime: Env = { ...env, cf_api_token: 'events-token', cf_account_id: ACCOUNT, worker_name: 'hpc-cloud-mail', delivery_events_queue: QUEUE };

interface FakeSubscription { id: string; name: string; source: { type: string; zone_id: string; domain: string }; events: string[]; destination: { type: string; queue_id: string } }

/**
 * 假 Cloudflare：Queues 与事件订阅接口（按 page / per_page 分页），按名称查 zone，以及托管域名核对用到的少数只读接口。
 * failPage：订阅列表的这一页返回 502；listBarrier：订阅列表的请求先攒够这么多个（最多等 500ms）再一起返回，
 * 两个同步者同时读列表时都读到「没有订阅」，确定性地制造并发交错
 */
function fakeCloudflare(opts: {
  queue?: boolean; zones?: Record<string, string>; createStatus?: number; subscriptions?: FakeSubscription[];
  failPage?: number; listBarrier?: number;
} = {}) {
  const calls: string[] = [];
  const created: Record<string, unknown>[] = [];
  const listedPages: number[] = [];
  const subscriptions = [...(opts.subscriptions ?? [])];
  let sequence = 0;
  let waiting: (() => void)[] = [];
  const barrier = () => new Promise<void>((resolve) => {
    waiting.push(resolve);
    const release = () => { const ready = waiting; waiting = []; for (const go of ready) go(); };
    if (waiting.length >= (opts.listBarrier ?? 1)) release();
    else setTimeout(release, 500);
  });
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const ok = (result: unknown, extra: Record<string, unknown> = {}) => json({ success: true, errors: [], result, ...extra });
  const fail = (status: number, code: number, message: string) => json({ success: false, errors: [{ code, message }], result: null }, status);
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    expect(new Headers(init?.headers).get('Authorization')).toBe('Bearer events-token');
    const method = (init?.method ?? 'GET').toUpperCase();
    const path = url.pathname.replace('/client/v4', '');
    calls.push(`${method} ${path}`);
    if (path === `/accounts/${ACCOUNT}/queues`) {
      return ok(opts.queue === false || url.searchParams.get('name') !== QUEUE ? [] : [{ queue_id: 'queue-1', queue_name: QUEUE }]);
    }
    if (path === `/accounts/${ACCOUNT}/event_subscriptions/subscriptions` && method === 'GET') {
      expect(url.searchParams.get('queue_id')).toBe('queue-1');
      const perPage = Number(url.searchParams.get('per_page') ?? 20);
      const page = Number(url.searchParams.get('page') ?? 1);
      if (opts.listBarrier) await barrier();
      listedPages.push(page);
      if (page === opts.failPage) return fail(502, 0, 'bad gateway');
      const slice = subscriptions.slice((page - 1) * perPage, page * perPage);
      return ok(slice, { result_info: { page, per_page: perPage, count: slice.length, total_count: subscriptions.length,
        total_pages: Math.max(1, Math.ceil(subscriptions.length / perPage)) } });
    }
    if (path === `/accounts/${ACCOUNT}/event_subscriptions/subscriptions` && method === 'POST') {
      if (opts.createStatus) return fail(opts.createStatus, 10000, 'Authentication error');
      const body = JSON.parse(String(init!.body)) as FakeSubscription & Record<string, unknown>;
      created.push(body);
      const subscription = { ...body, id: `sub-${++sequence}` };
      subscriptions.push(subscription);
      return ok(subscription);
    }
    if (path === '/zones' && method === 'GET') {
      const name = url.searchParams.get('name')!;
      const id = opts.zones?.[name];
      return ok(id ? [{ id, name, status: 'active' }] : [], { result_info: { total_count: id ? 1 : 0 } });
    }
    // 托管域名核对：zone 已激活、收件路由与 catch-all 就绪、发信 DNS 就绪
    if (path === '/zones/zone-hosted') return ok({ id: 'zone-hosted', name: 'hosted-events.test', status: 'active', name_servers: [] });
    if (path === '/zones/zone-hosted/email/routing') return ok({ enabled: true, status: 'ready' });
    if (path === '/zones/zone-hosted/email/routing/rules/catch_all') return ok({ enabled: true, actions: [{ type: 'worker', value: ['hpc-cloud-mail'] }] });
    if (path === '/zones/zone-hosted/email/sending/subdomains/tag-hosted/dns/status') return ok({ status: 'ready', errors: [] });
    return fail(400, 9999, `unexpected ${method} ${path}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return { calls, created, subscriptions, listedPages, fetchMock };
}

async function reset(domains: string[], enabled = true) {
  await db.delete(emailEventSubscriptions);
  await db.delete(hostedDomains);
  await env.db.prepare(`DELETE FROM settings WHERE key = 'delivery_events_sync'`).run();
  await updateSettings(env, {
    domains: { list: domains.map((domain) => ({ domain, public: true, perUserLimit: 0 })) },
    delivery_events: { enabled },
  });
}
const rows = () => db.select().from(emailEventSubscriptions).all();

beforeEach(() => vi.useRealTimers());
afterEach(() => vi.unstubAllGlobals());

describe('投递回执订阅维护', () => {
  it('部署未启用（没有注入 Queue）、没有凭据或开关关闭时不调用 Cloudflare', async () => {
    await reset(['plain.test']);
    const cf = fakeCloudflare({ zones: { 'plain.test': 'zone-plain' } });
    const notEnabled = { ...runtime, delivery_events_queue: undefined } as Env;
    expect(await syncDeliveryEventSubscriptions(notEnabled, { verify: true })).toBe(0);
    await subscribeHostedDomainEvents(notEnabled, { token: 'events-token', accountId: ACCOUNT, workerName: 'hpc-cloud-mail' }, 'plain.test', 'zone-plain');
    await runScheduled(notEnabled, false);
    expect(await syncDeliveryEventSubscriptions({ ...env, delivery_events_queue: QUEUE } as Env)).toBe(0);
    await reset(['plain.test'], false);
    expect(await syncDeliveryEventSubscriptions(runtime, { verify: true })).toBe(0);
    expect(cf.calls).toEqual([]);
    expect(await rows()).toEqual([]);
  });

  it('系统域名逐级找到所在 zone 后建立订阅；已订阅后常规轮次不再调用 Cloudflare', async () => {
    await reset(['send.events-zone.test']);
    const cf = fakeCloudflare({ zones: { 'events-zone.test': 'zone-1' } });
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(1);
    expect(cf.created).toEqual([{
      name: 'hpc-mail-send.events-zone.test', enabled: true,
      source: { type: 'email.sending', zone_id: 'zone-1', domain: 'send.events-zone.test' },
      destination: { type: 'queues.queue', queue_id: 'queue-1' },
      events: ['message.delivered', 'message.bounced', 'message.failed', 'message.rejected', 'message.complained'],
    }]);
    expect(SUBSCRIBED_EVENTS).not.toContain('message.deferred');
    expect(await rows()).toMatchObject([{ domain: 'send.events-zone.test', kind: 'system', zoneId: 'zone-1', subscriptionId: 'sub-1', status: 'active', lastError: '' }]);
    cf.calls.length = 0;
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(0);
    expect(cf.calls).toEqual([]);
  });

  it('已有同域名订阅（包括手动建立的）直接沿用，不重复创建', async () => {
    await reset(['manual.test']);
    const cf = fakeCloudflare({ subscriptions: [{ id: 'manual-1', name: 'by hand', events: [], destination: { type: 'queues.queue', queue_id: 'queue-1' },
      source: { type: 'email.sending', zone_id: 'zone-manual', domain: 'manual.test' } }] });
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(1);
    expect(cf.created).toEqual([]);
    expect(await rows()).toMatchObject([{ domain: 'manual.test', zoneId: 'zone-manual', subscriptionId: 'manual-1', status: 'active' }]);
  });

  it('缺权限时记录失败与权限提示，6 小时内不重试，之后再试', async () => {
    await reset(['denied.test']);
    const cf = fakeCloudflare({ zones: { 'denied.test': 'zone-d' }, createStatus: 403 });
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(0);
    const [row] = await rows();
    expect(row).toMatchObject({ domain: 'denied.test', status: 'error', subscriptionId: null });
    expect(row!.lastError).toContain('Queues:Edit');
    cf.calls.length = 0;
    await syncDeliveryEventSubscriptions(runtime);
    expect(cf.calls).toEqual([]);
    await env.db.prepare('UPDATE email_event_subscriptions SET checked_at = ?').bind(Date.now() - 7 * 3600_000).run();
    await syncDeliveryEventSubscriptions(runtime);
    expect(cf.calls).toContain(`POST /accounts/${ACCOUNT}/event_subscriptions/subscriptions`);
  });

  it('Queue 不存在时给出创建方法，不影响已生效的记录', async () => {
    await reset(['noqueue.test']);
    fakeCloudflare({ queue: false });
    await syncDeliveryEventSubscriptions(runtime);
    const [row] = await rows();
    expect(row).toMatchObject({ status: 'error' });
    expect(row!.lastError).toContain('wrangler queues create hpc-mail-email-events');
  });

  it('每日核对：Cloudflare 上被删除的订阅重建，已移除的域名删掉本地记录', async () => {
    await reset(['keep.test', 'gone.test']);
    const cf = fakeCloudflare({ zones: { 'keep.test': 'zone-k', 'gone.test': 'zone-g' } });
    await syncDeliveryEventSubscriptions(runtime);
    expect((await rows()).map((row) => row.domain).sort()).toEqual(['gone.test', 'keep.test']);
    await updateSettings(env, { domains: { list: [{ domain: 'keep.test', public: true, perUserLimit: 0 }] } });
    cf.subscriptions.splice(0, cf.subscriptions.length);
    cf.created.length = 0;
    await syncDeliveryEventSubscriptions(runtime, { verify: true });
    expect(cf.created.map((item) => (item.source as { domain: string }).domain)).toEqual(['keep.test']);
    expect(await rows()).toMatchObject([{ domain: 'keep.test', status: 'active', subscriptionId: 'sub-3' }]);
  });

  it('托管域名用记录的 zone 建立订阅；开通流程在发信就绪后立即订阅', async () => {
    await reset([]);
    const owner = (await db.insert(users).values({ username: 'events-hosted-owner', passwordHash: 'x' }).returning().get())!;
    const hosted = (await db.insert(hostedDomains).values({ domain: 'hosted-events.test', userId: owner.id, status: 'provisioning',
      zoneId: 'zone-hosted', zoneStatus: 'active', routingStatus: 'ready', catchAllReady: true, sendingStatus: 'ready',
      sendingTag: 'tag-hosted', activatedAt: new Date() }).returning().get())!;
    const cf = fakeCloudflare();
    await syncHostedDomain(runtime, hosted.id);
    expect(cf.created).toMatchObject([{ source: { type: 'email.sending', zone_id: 'zone-hosted', domain: 'hosted-events.test' } }]);
    expect(await rows()).toMatchObject([{ domain: 'hosted-events.test', kind: 'hosted', status: 'active' }]);
    expect(cf.calls.some((call) => call.startsWith('GET /zones?'))).toBe(false);
    // 已订阅：再次开通核对只读本地记录
    cf.calls.length = 0;
    await subscribeHostedDomainEvents(runtime, { token: 'events-token', accountId: ACCOUNT, workerName: 'hpc-cloud-mail' }, 'hosted-events.test', 'zone-hosted');
    expect(cf.calls).toEqual([]);
  });

  it('开通流程里订阅失败后 6 小时内不重复调用 Cloudflare', async () => {
    await reset([]);
    const creds = { token: 'events-token', accountId: ACCOUNT, workerName: 'hpc-cloud-mail' };
    const cf = fakeCloudflare({ createStatus: 403 });
    await subscribeHostedDomainEvents(runtime, creds, 'hosted-denied.test', 'zone-hd');
    expect(await rows()).toMatchObject([{ domain: 'hosted-denied.test', kind: 'hosted', status: 'error' }]);
    cf.calls.length = 0;
    await subscribeHostedDomainEvents(runtime, creds, 'hosted-denied.test', 'zone-hd');
    expect(cf.calls).toEqual([]);
    await env.db.prepare('UPDATE email_event_subscriptions SET checked_at = ?').bind(Date.now() - 7 * 3600_000).run();
    await subscribeHostedDomainEvents(runtime, creds, 'hosted-denied.test', 'zone-hd');
    expect(cf.calls).toContain(`POST /accounts/${ACCOUNT}/event_subscriptions/subscriptions`);
  });

  it('定时任务接入：常规轮次建立订阅，每日维护清理过期的对应关系与抑制条目', async () => {
    await reset(['cron-events.test']);
    const cf = fakeCloudflare({ zones: { 'cron-events.test': 'zone-c' } });
    await runScheduled(runtime, false);
    expect(cf.created).toHaveLength(1);
    const old = Date.now() - 31 * 86_400_000;
    await env.db.prepare(`INSERT INTO email_delivery_refs (kind, message_id, sender, recipient, created_at)
      VALUES ('message', 1, 'cron@x.test', 'old@y.test', ?)`).bind(old).run();
    await env.db.prepare(`INSERT INTO email_suppressions (address, sending_domain, reason, expires_at, updated_at)
      VALUES ('cron-expired@y.test', 'x.test', 'soft_bounce', ?, ?)`).bind(Date.now() - 2 * 86_400_000, old).run();
    await runScheduled(runtime, true);
    expect(await env.db.prepare("SELECT COUNT(*) AS n FROM email_delivery_refs WHERE recipient = 'old@y.test'").first()).toEqual({ n: 0 });
    expect(await env.db.prepare("SELECT COUNT(*) AS n FROM email_suppressions WHERE address = 'cron-expired@y.test'").first()).toEqual({ n: 0 });
  });
});

const creds = { token: 'events-token', accountId: ACCOUNT, workerName: 'hpc-cloud-mail' };
const sub = (domain: string, id: string): FakeSubscription => ({
  id, name: `hpc-mail-${domain}`, events: [], destination: { type: 'queues.queue', queue_id: 'queue-1' },
  source: { type: 'email.sending', zone_id: `zone-${domain}`, domain },
});
const createdDomains = (cf: { created: Record<string, unknown>[] }) => cf.created.map((item) => (item.source as { domain: string }).domain);
const listRuns = (cf: { calls: string[] }) => cf.calls.filter((call) => call === `GET /accounts/${ACCOUNT}/queues`).length;

/** 已开通发信的托管域名（逐行插入，避开单条语句 100 个绑定参数） */
async function hostedTargets(prefix: string, count: number): Promise<string[]> {
  const owner = (await db.insert(users).values({ username: `${prefix}-owner-${Date.now()}`, passwordHash: 'x' }).returning().get())!;
  const domains = Array.from({ length: count }, (_, i) => `${prefix}-${String(i).padStart(3, '0')}.test`);
  await env.db.batch(domains.map((domain) => env.db.prepare(`INSERT INTO hosted_domains (domain, user_id, status, zone_id, sending_status)
    VALUES (?, ?, 'active', ?, 'ready')`).bind(domain, owner.id, `zone-${domain}`)));
  return domains;
}

describe('订阅列表不设上限与每轮上限', () => {
  it('订阅超过 1000 条时全量翻页：排在后面的域名找到已有订阅，不重复创建', async () => {
    await reset(['late-1050.test']);
    const subscriptions = Array.from({ length: 1100 }, (_, i) => sub(`bulk-${i}.test`, `bulk-${i}`));
    subscriptions[1050] = sub('late-1050.test', 'late-sub');
    const cf = fakeCloudflare({ subscriptions });
    expect(await syncDeliveryEventSubscriptions(runtime, { verify: true })).toBe(1);
    expect(cf.created).toEqual([]);
    expect(await rows()).toMatchObject([{ domain: 'late-1050.test', subscriptionId: 'late-sub', status: 'active' }]);
    expect([...cf.listedPages].sort((a, b) => a - b)).toEqual(Array.from({ length: 22 }, (_, i) => i + 1));
  });

  it('订阅列表有一页没取到：不据此判定没有订阅，不新建也不写记录，下一轮取全后沿用', async () => {
    await reset(['partial-110.test']);
    const subscriptions = Array.from({ length: 120 }, (_, i) => sub(`many-${i}.test`, `many-${i}`));
    subscriptions[110] = sub('partial-110.test', 'partial-sub');
    const cf = fakeCloudflare({ subscriptions, failPage: 3 });
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(0);
    expect(cf.created).toEqual([]);
    expect(await rows()).toEqual([]);
    fakeCloudflare({ subscriptions });
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(1);
    expect(await rows()).toMatchObject([{ domain: 'partial-110.test', subscriptionId: 'partial-sub', status: 'active' }]);
  });

  it(`每日核对每轮最多处理 ${VERIFY_LIMIT} 个，没有记录的留给常规轮次；Cloudflare 上已删除而超出上限的转为 error 交给常规轮次`, async () => {
    await reset([]);
    const domains = await hostedTargets('cap', VERIFY_LIMIT + 10);
    const cf = fakeCloudflare();
    expect(await syncDeliveryEventSubscriptions(runtime, { verify: true })).toBe(VERIFY_LIMIT);
    expect(cf.created).toHaveLength(VERIFY_LIMIT);
    expect(await rows()).toHaveLength(VERIFY_LIMIT);
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(5);
    expect(await rows()).toHaveLength(VERIFY_LIMIT + 5);

    // Cloudflare 上的订阅全被删掉：本轮重建 50 个，其余已生效的记录转为 error（checked_at 为空，常规轮次立即接手）
    cf.subscriptions.splice(0, cf.subscriptions.length);
    cf.created.length = 0;
    expect(await syncDeliveryEventSubscriptions(runtime, { verify: true })).toBe(VERIFY_LIMIT);
    const after = await rows();
    const errors = after.filter((row) => row.status === 'error');
    expect(errors).toHaveLength(5);
    expect(errors.every((row) => row.checkedAt === null && row.lastError.includes('已不存在'))).toBe(true);
    expect(after).toHaveLength(VERIFY_LIMIT + 5);
    // 常规轮次：5 个 error + 5 个没有记录的，每轮 5 个
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(5);
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(5);
    expect(new Set(cf.subscriptions.map((item) => item.source.domain))).toEqual(new Set(domains));
    expect((await rows()).every((row) => row.status === 'active')).toBe(true);
  });
});

describe('同一时刻只有一个同步者', () => {
  it('16:00 常规轮次与每日核对同时进入：每个域名只建一个订阅，核对等到租约后沿用', async () => {
    await reset(['race-a.test', 'race-b.test']);
    const cf = fakeCloudflare({ zones: { 'race-a.test': 'zone-a', 'race-b.test': 'zone-b' }, listBarrier: 2 });
    await Promise.all([
      syncDeliveryEventSubscriptions(runtime),
      syncDeliveryEventSubscriptions(runtime, { verify: true, leaseWaitMs: 10_000 }),
    ]);
    expect(createdDomains(cf).sort()).toEqual(['race-a.test', 'race-b.test']);
    expect((await rows()).map((row) => [row.domain, row.status])).toEqual([['race-a.test', 'active'], ['race-b.test', 'active']]);
    // 两边都释放了租约
    const lease = await env.db.prepare(`SELECT json_extract(value, '$.until') AS until FROM settings WHERE key = 'delivery_events_sync'`)
      .first<{ until: number }>();
    expect(lease!.until).toBe(0);
  });

  it('托管域名开通时订阅与每日核对并发：同一个域名不重复创建', async () => {
    await reset([]);
    const [domain] = await hostedTargets('race-hosted', 1);
    const cf = fakeCloudflare({ listBarrier: 2 });
    await Promise.all([
      syncDeliveryEventSubscriptions(runtime, { verify: true, leaseWaitMs: 10_000 }),
      subscribeHostedDomainEvents(runtime, creds, domain!, `zone-${domain}`),
    ]);
    expect(createdDomains(cf)).toEqual([domain]);
  });

  it('租约被占用：常规轮次与开通流程跳过（不调用 Cloudflare），每日核对等到超时后跳过；占用者失效后恢复', async () => {
    await reset(['busy.test']);
    const cf = fakeCloudflare({ zones: { 'busy.test': 'zone-busy' } });
    await env.db.prepare(`INSERT INTO settings (key, value) VALUES ('delivery_events_sync', json_object('token', 'other', 'until', ?, 'gen', 7))`)
      .bind(Date.now() + 600_000).run();
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(0);
    await subscribeHostedDomainEvents(runtime, creds, 'busy-hosted.test', 'zone-bh');
    const started = Date.now();
    expect(await syncDeliveryEventSubscriptions(runtime, { verify: true, leaseWaitMs: 1500 })).toBe(0);
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(cf.calls).toEqual([]);
    expect(await rows()).toEqual([]);
    // 占用者异常退出：租约到期后照常同步
    await env.db.prepare(`UPDATE settings SET value = json_set(value, '$.until', ?) WHERE key = 'delivery_events_sync'`).bind(Date.now() - 1).run();
    expect(await syncDeliveryEventSubscriptions(runtime)).toBe(1);
    expect(createdDomains(cf)).toEqual(['busy.test']);
  });

  it('同一轮里逐个开通的托管域名复用一次拉到的订阅列表', async () => {
    await reset([]);
    const domains = await hostedTargets('reuse', 3);
    const cf = fakeCloudflare({ subscriptions: [sub('other.test', 'other-sub')] });
    for (const domain of domains) await subscribeHostedDomainEvents(runtime, creds, domain, `zone-${domain}`);
    expect(createdDomains(cf)).toEqual(domains);
    expect(listRuns(cf)).toBe(1);
    expect(cf.listedPages).toEqual([1]);
    // 其他执行者持有过租约之后不再复用（它可能新建了订阅）
    await env.db.prepare(`UPDATE settings SET value = json_set(value, '$.gen', json_extract(value, '$.gen') + 1) WHERE key = 'delivery_events_sync'`).run();
    await subscribeHostedDomainEvents(runtime, creds, 'reuse-late.test', 'zone-reuse-late');
    expect(listRuns(cf)).toBe(2);
  });
});
