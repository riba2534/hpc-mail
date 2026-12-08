import { env } from 'cloudflare:test';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SystemDomainPrecheck, SystemDomainZonesView } from '@hpc-mail/shared';
import { listAccountZones } from '../src/services/cloudflare.js';
import { readCounter } from '../src/services/rate-counter.js';
import {
  cfWindow, MAX_SYSTEM_DOMAIN_CF_CALLS, MAX_ZONE_LIST_CF_CALLS, SYSTEM_DOMAIN_CF_SCOPE, SYSTEM_DOMAIN_CF_WINDOW_MINUTES, ZONE_LIST_CF_SUBJECT,
} from '../src/services/zone-catalog.js';
import { FAKE_ACCOUNT, FAKE_TOKEN, FAKE_WORKER, fakeCloudflare, type FakeCloudflare } from './support/fake-cloudflare.js';
import { actor, call, data, errorOf, resetSystemDomains } from './support/system-domains.js';

const BASE = '/admin/system-domains';
const creds = { token: FAKE_TOKEN, accountId: FAKE_ACCOUNT, workerName: FAKE_WORKER };
let cf: FakeCloudflare | null = null;

afterEach(() => {
  // 列表与预检只读
  if (cf) expect(cf.writes()).toEqual([]);
  cf = null;
  vi.unstubAllGlobals();
});

const listCalls = (fake: FakeCloudflare) => fake.requests.filter((r) => r.method === 'GET' && r.path === '/zones' && !r.query.get('name'));
const zones = async (token: string, query = '') => data<SystemDomainZonesView>(await call('GET', `${BASE}/zones${query}`, token));
const backoffUntil = async () => (await env.db.prepare(`SELECT json_extract(value, '$.until') AS until FROM settings WHERE key = 'cf_backoff'`)
  .first<{ until: number }>())?.until ?? 0;
const pendingZones = (prefix: string, count: number) =>
  Array.from({ length: count }, (_, i) => ({ name: `${prefix}-z${String(i).padStart(4, '0')}.test`, status: 'pending' as const }));

/** 额度按 5 分钟窗口计：离窗口边界太近时等到下一个窗口，用例内的计数不被清零 */
async function awayFromWindowEdge(): Promise<void> {
  const windowMs = SYSTEM_DOMAIN_CF_WINDOW_MINUTES * 60_000;
  const toEdge = windowMs - (Date.now() % windowMs);
  if (toEdge < 5000) await new Promise((resolve) => setTimeout(resolve, toEdge + 50));
}

describe('账户 zone 列表不设上限，与 Cloudflare 一致', () => {
  it('879 个 zone 分 18 页全部取回，complete=true，按实际请求页数记调用额度；取全的结果缓存 60 秒', async () => {
    await awayFromWindowEdge();
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: pendingZones(f.prefix, 879) });
    const admin = await actor('zu-admin');
    const view = await zones(admin.jwt);
    expect(view.complete).toBe(true);
    expect(view.counts.available).toBe(879);
    expect(view.zones.map((zone) => zone.name)).toContain(`${f.prefix}-z0878.test`);
    expect(listCalls(cf)).toHaveLength(18);
    expect(new Set(listCalls(cf).map((r) => r.query.get('page')))).toEqual(new Set(Array.from({ length: 18 }, (_, i) => String(i + 1))));
    expect(listCalls(cf).every((r) => r.query.get('per_page') === '50' && r.query.get('account.id') === FAKE_ACCOUNT)).toBe(true);
    // 记在列表自己的额度上：预占 1 页 + 补记 17 页；接入任务的额度不动（未激活的 zone 预检不调用 Cloudflare）
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, ZONE_LIST_CF_SUBJECT, cfWindow())).count).toBe(18);
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, 'all', cfWindow())).count).toBe(0);
    await zones(admin.jwt);
    expect(listCalls(cf)).toHaveLength(18);
  }, 30_000);

  it('6500 个 zone（130 页）：记下总数后刷新仍能预占并取全；列表额度不挤占随后的接入预检', async () => {
    await awayFromWindowEdge();
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: [...pendingZones(f.prefix, 6499), { name: `${f.prefix}-zz-last.test` }] });
    const admin = await actor('zu-admin');
    expect((await zones(admin.jwt)).counts.available).toBe(6500);
    // 第二次按记下的 130 页预占（超过接入任务的 120 次上限，但列表有自己的额度）
    const again = await zones(admin.jwt, '?refresh=1');
    expect(again).toMatchObject({ complete: true, counts: { available: 6500 } });
    expect(listCalls(cf)).toHaveLength(260);
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, ZONE_LIST_CF_SUBJECT, cfWindow())).count).toBe(260);
    const last = cf.zoneByName(`${f.prefix}-zz-last.test`)!;
    expect((await call('GET', `${BASE}/precheck?mode=existing_zone&zoneId=${last.id}`, admin.jwt)).status).toBe(200);
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, 'all', cfWindow())).count).toBeLessThanOrEqual(MAX_SYSTEM_DOMAIN_CF_CALLS);
  }, 30_000);

  it(`预占最多一个窗口的上限（${MAX_ZONE_LIST_CF_CALLS} 次）：账户再大也不会因为预占永远失败`, async () => {
    await awayFromWindowEdge();
    const f = await resetSystemDomains();
    // 只让列表请求返回一个很大的 total，不真的造这么多 zone
    cf = fakeCloudflare({ zones: pendingZones(f.prefix, 3) });
    // 列表响应报告 10 万个 zone（对应 2000 页），只返回 1 页，不真的造这么多
    const original = cf.fetchMock.getMockImplementation()!;
    cf.fetchMock.mockImplementation(async (input, init) => {
      const response = await original(input, init);
      const url = new URL(String(input));
      if (url.pathname !== '/client/v4/zones' || url.searchParams.get('name')) return response;
      const body = await response.json() as { result_info: Record<string, number> };
      return new Response(JSON.stringify({ ...body, result_info: { ...body.result_info, total_count: 100_000, total_pages: 1 } }), { status: 200 });
    });
    const admin = await actor('zu-admin');
    await zones(admin.jwt);
    // 下一个窗口（清掉本窗口计数）：按记下的总数要预占 2000 次，截到上限后仍能发出请求
    await env.db.prepare(`DELETE FROM rate_counters WHERE scope = ?`).bind(SYSTEM_DOMAIN_CF_SCOPE).run();
    expect((await call('GET', `${BASE}/zones?refresh=1`, admin.jwt)).status).toBe(200);
    expect((await readCounter(env, SYSTEM_DOMAIN_CF_SCOPE, ZONE_LIST_CF_SUBJECT, cfWindow())).count).toBe(MAX_ZONE_LIST_CF_CALLS);
  }, 30_000);

  it('其余页并发拉取，最多同时 4 个请求', async () => {
    let inFlight = 0;
    let peak = 0;
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const page = Number(url.searchParams.get('page'));
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 5));
      inFlight -= 1;
      const result = Array.from({ length: page < 12 ? 50 : 10 }, (_, i) => ({ id: `z${page}-${i}`, name: `p${page}-${i}.test`, status: 'active' }));
      return json({ success: true, errors: [], result, result_info: { page, per_page: 50, total_count: 560, total_pages: 12 } });
    }));
    const list = await listAccountZones(creds);
    expect(list).toMatchObject({ complete: true, total: 560, calls: 12 });
    expect(list.items).toHaveLength(560);
    expect(peak).toBe(4);
  });

  it('没有分页信息时逐页取到不满一页为止', async () => {
    const pages: number[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const page = Number(url.searchParams.get('page'));
      pages.push(page);
      const result = Array.from({ length: page < 3 ? 50 : 7 }, (_, i) => ({ id: `z${page}-${i}`, name: `n${page}-${i}.test`, status: 'active' }));
      return new Response(JSON.stringify({ success: true, errors: [], result }), { status: 200 });
    }));
    const list = await listAccountZones(creds);
    expect(list).toMatchObject({ complete: true, calls: 3 });
    expect(list.items).toHaveLength(107);
    expect(pages).toEqual([1, 2, 3]);
  });

  it('某一页失败：complete=false，不缓存，下次请求重新拉取', async () => {
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: pendingZones(f.prefix, 120) });
    cf.fail({ method: 'GET', path: /^\/zones$/, query: { page: '2' }, status: 502 });
    const admin = await actor('zu-admin');
    const partial = await zones(admin.jwt);
    expect(partial.complete).toBe(false);
    expect(partial.counts.available).toBeLessThan(120);
    expect(await backoffUntil()).toBe(0);
    const before = listCalls(cf).length;
    const full = await zones(admin.jwt);
    expect(listCalls(cf).length).toBe(before + 3);
    expect(full).toMatchObject({ complete: true, counts: { available: 120 } });
  });

  it('某一页 429：complete=false 并设置全局退避，之后的请求不再调用 Cloudflare', async () => {
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: pendingZones(f.prefix, 120) });
    cf.fail({ method: 'GET', path: /^\/zones$/, query: { page: '3' }, status: 429, retryAfter: 60 });
    const admin = await actor('zu-admin');
    expect((await zones(admin.jwt)).complete).toBe(false);
    expect(await backoffUntil()).toBeGreaterThan(Date.now() + 250_000);
    const before = cf.calls.length;
    await errorOf(await call('GET', `${BASE}/zones?refresh=1`, admin.jwt), 429);
    expect(cf.calls).toHaveLength(before);
  });
});

describe('按 zone ID 直接读取，与列表脱钩', () => {
  const precheck = (token: string, zoneId: string) => call('GET', `${BASE}/precheck?mode=existing_zone&zoneId=${zoneId}`, token);

  it('按名称排在第 500 个之后的 zone 也能预检，不翻列表', async () => {
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: [...pendingZones(f.prefix, 700), { name: `${f.prefix}-zz-late.test` }] });
    const admin = await actor('zu-admin');
    const late = cf.zoneByName(`${f.prefix}-zz-late.test`)!;
    const result = await data<SystemDomainPrecheck>(await precheck(admin.jwt, late.id));
    expect(result).toMatchObject({ mode: 'existing_zone', domain: late.name, zoneId: late.id, zoneStatus: 'active' });
    expect(listCalls(cf)).toEqual([]);
    expect(cf.calls).toContain(`GET /zones/${late.id}`);
  });

  it('其他账户的 zone 按不存在处理（404）', async () => {
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: [{ name: f.domain('elsewhere'), account: 'acct-other' }] });
    const admin = await actor('zu-admin');
    const other = cf.zoneByName(f.domain('elsewhere'))!;
    const error = await errorOf(await precheck(admin.jwt, other.id), 404);
    expect(error.message).toContain('Cloudflare 账户中没有该 zone');
    // 只读了 zone 本身，没有继续读它的邮件配置
    expect(cf.calls).toEqual([`GET /zones/${other.id}`]);
  });

  it('不存在的几种返回（403/9109、404/7003、400/1001）为 404', async () => {
    await resetSystemDomains();
    cf = fakeCloudflare();
    const admin = await actor('zu-admin');
    const id = 'b'.repeat(32);
    for (const [status, code] of [[403, 9109], [404, 7003], [400, 1001]] as const) {
      cf.fail({ method: 'GET', path: new RegExp(`^/zones/${id}$`), status, code });
      expect((await errorOf(await precheck(admin.jwt, id), 404)).message).toContain('Cloudflare 账户中没有该 zone');
    }
  });

  it('429、超时与 5xx、其他 403 是结果不明：不当作不存在', async () => {
    const f = await resetSystemDomains();
    cf = fakeCloudflare({ zones: [{ name: f.domain('flaky') }] });
    const admin = await actor('zu-admin');
    const zone = cf.zoneByName(f.domain('flaky'))!;
    const path = new RegExp(`^/zones/${zone.id}$`);
    cf.fail({ method: 'GET', path, status: 502 });
    expect((await errorOf(await precheck(admin.jwt, zone.id), 500)).message).toContain('读取 Cloudflare  zone 失败');
    cf.fail({ method: 'GET', path, mode: 'throw' });
    await errorOf(await precheck(admin.jwt, zone.id), 500);
    cf.fail({ method: 'GET', path, status: 403, code: 10000 });
    await errorOf(await precheck(admin.jwt, zone.id), 500);
    cf.fail({ method: 'GET', path, status: 429, retryAfter: 30 });
    expect((await errorOf(await precheck(admin.jwt, zone.id), 429)).message).toBe('Cloudflare 接口繁忙，请稍后再试');
    expect(await backoffUntil()).toBeGreaterThan(Date.now() + 250_000);
  });
});
