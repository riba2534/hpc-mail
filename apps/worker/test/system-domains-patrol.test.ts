import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readCounter } from '../src/services/rate-counter.js';
import { cfWindow, inspectSystemDomains, SYSTEM_DOMAIN_CF_SCOPE, SYSTEM_DOMAIN_CF_WINDOW_MINUTES } from '../src/services/zone-catalog.js';
import { FAKE_WORKER, fakeCloudflare, type FakeCloudflare, type FakeZoneSeed } from './support/fake-cloudflare.js';
import { resetSystemDomains, runtime } from './support/system-domains.js';

let cf: FakeCloudflare | null = null;

afterEach(() => {
  // 巡检只读
  if (cf) expect(cf.writes()).toEqual([]);
  cf = null;
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 按本站要求配好的 zone：收件路由开启且就绪、catch-all 指向本站 Worker、发信接入且 DNS 就绪 */
function healthy(name: string, extra: Partial<FakeZoneSeed> = {}): FakeZoneSeed {
  const sending = { sending: true, read_only: true };
  return {
    name,
    routingEnabled: true,
    catchAll: { enabled: true, actions: [{ type: 'worker', value: [FAKE_WORKER] }] },
    sending: {},
    records: [
      ...[1, 2, 3].map((n) => ({ type: 'MX', name, content: `route${n}.mx.cloudflare.net`, priority: n * 10 })),
      { type: 'TXT', name, content: '"v=spf1 include:_spf.mx.cloudflare.net ~all"' },
      { type: 'MX', name: `cf-bounce.${name}`, content: 'route1.mx.cloudflare.net', priority: 10, meta: sending },
      { type: 'TXT', name: `cf-bounce._domainkey.${name}`, content: '"v=DKIM1; p=MIIB"', meta: sending },
    ],
    ...extra,
  };
}

/** 捕获结构化日志 */
function captureLogs() {
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const events = (spy: typeof error, event: string) => spy.mock.calls
    .map(([line]) => (typeof line === 'string' && line.startsWith('{') ? JSON.parse(line) as Record<string, unknown> : null))
    .filter((entry): entry is Record<string, unknown> => entry?.event === event);
  return {
    drifts: () => events(error, 'system_domain.drift'),
    failed: () => events(warn, 'system_domain.inspect_failed'),
    aborted: () => events(warn, 'system_domain.inspect_aborted'),
  };
}

const backoffUntil = async () => (await env.db.prepare(`SELECT json_extract(value, '$.until') AS until FROM settings WHERE key = 'cf_backoff'`)
  .first<{ until: number }>())?.until ?? 0;

describe('系统域名每日只读巡检', () => {
  it('配置正常的不记日志；zone 失踪或未激活、路由关闭、catch-all 改投他处、发信未接入的逐项记漂移；子域只看发信', async () => {
    // 调用额度按 5 分钟窗口计：离窗口边界太近时等到下一个窗口
    const windowMs = SYSTEM_DOMAIN_CF_WINDOW_MINUTES * 60_000;
    const toEdge = windowMs - (Date.now() % windowMs);
    if (toEdge < 5000) await new Promise((resolve) => setTimeout(resolve, toEdge + 50));
    const f = await resetSystemDomains();
    const d = f.domain;
    const sub = `mail.${d('parent')}`;
    await resetSystemDomains({ system: [d('ok'), d('routing'), d('worker'), d('nosend'), d('pending'), d('gone'), sub] });
    cf = fakeCloudflare({ zones: [
      healthy(d('ok')),
      healthy(d('routing'), { routingEnabled: false }),
      healthy(d('worker'), { catchAll: { enabled: true, actions: [{ type: 'worker', value: ['someone-else'] }] } }),
      healthy(d('nosend'), { sending: null }),
      healthy(d('pending'), { status: 'pending' }),
      // 子域的系统域名：所在 zone 的路由关着也不算漂移（zone 级配置），只看它自己的发信接入
      healthy(d('parent'), { routingEnabled: false, sending: { name: sub } }),
    ] });
    const logs = captureLogs();
    expect(await inspectSystemDomains(runtime)).toBe(7);
    const byDomain = Object.fromEntries(logs.drifts().map((entry) => [entry.domain, entry.drifts]));
    expect(byDomain).toEqual({
      [d('routing')]: [{ check: 'routing', expected: 'enabled ready', actual: 'disabled' }],
      [d('worker')]: [{ check: 'catchAll', expected: `enabled worker:${FAKE_WORKER}`, actual: 'enabled worker:someone-else' }],
      [d('nosend')]: [{ check: 'sending', expected: 'ready', actual: 'missing' }],
      [d('pending')]: [{ check: 'zone', expected: 'active', actual: 'pending' }],
      [d('gone')]: [{ check: 'zone', expected: 'active', actual: 'missing' }],
    });
    expect(logs.drifts().find((entry) => entry.domain === d('routing'))).toMatchObject({ zoneId: cf.zoneByName(d('routing'))!.id });
    expect(logs.failed()).toEqual([]);
    // 实际调用数补记到系统域名的调用额度
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, 'all', cfWindow())).count).toBe(cf.calls.length);
  }, 30_000);

  it('读取失败不算漂移，记 inspect_failed；没有凭据或没有系统域名时不调用 Cloudflare', async () => {
    const f = await resetSystemDomains();
    await resetSystemDomains({ system: [f.domain('flaky')] });
    cf = fakeCloudflare({ zones: [healthy(f.domain('flaky'))] });
    cf.fail({ method: 'GET', path: /\/catch_all$/, status: 502 });
    const logs = captureLogs();
    expect(await inspectSystemDomains(runtime)).toBe(1);
    expect(logs.drifts()).toEqual([]);
    expect(logs.failed()).toMatchObject([{ domain: f.domain('flaky'), unread: [{ check: 'catchAll' }] }]);

    const before = cf.calls.length;
    expect(await inspectSystemDomains(env)).toBe(0);
    await resetSystemDomains();
    expect(await inspectSystemDomains(runtime)).toBe(0);
    expect(cf.calls).toHaveLength(before);
  });

  it('读到 429 立即中止本轮并设置全局退避；退避期内的下一轮直接跳过', async () => {
    const f = await resetSystemDomains();
    const names = Array.from({ length: 12 }, (_, i) => f.domain(`t${i}`));
    await resetSystemDomains({ system: names });
    cf = fakeCloudflare({ zones: names.map((name) => healthy(name)) });
    cf.fail({ method: 'GET', path: /\/email\/routing$/, status: 429, retryAfter: 600 });
    const logs = captureLogs();
    const inspected = await inspectSystemDomains(runtime);
    expect(inspected).toBeLessThan(names.length);
    expect(logs.aborted()).toMatchObject([{ reason: 'cloudflare_429', inspected, total: names.length }]);
    expect(logs.drifts()).toEqual([]);
    expect(await backoffUntil()).toBeGreaterThan(Date.now() + 500_000);
    // 中止后不再发起新的读取：远少于全部巡检所需的调用
    expect(cf.calls.length).toBeLessThan(names.length * 5);
    const before = cf.calls.length;
    expect(await inspectSystemDomains(runtime)).toBe(0);
    expect(cf.calls).toHaveLength(before);
  });
});
