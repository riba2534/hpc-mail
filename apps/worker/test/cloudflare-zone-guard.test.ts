import { afterEach, describe, expect, it, vi } from 'vitest';
import { createZone, deleteZone, getZone, requestActivationCheck, type CloudflareCredentials } from '../src/services/cloudflare.js';

const creds: CloudflareCredentials = { token: 'test-token', accountId: 'acct-test', workerName: 'hpc-cloud-mail' };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** 假 Cloudflare：GET /zones/:id 返回给定 zone，记录每次调用 */
function stubZone(zone: { id: string; name: string; created_on: string } | null) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${url.pathname.replace('/client/v4', '')}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (method === 'GET' && url.pathname.endsWith(`/zones/${zone?.id ?? 'gone'}`) && zone) {
      return json({ success: true, errors: [], result: { ...zone, status: 'active' } });
    }
    // 按名称列不到；不带名称时（可见性自检）账户里还有别的 zone
    if (method === 'GET' && url.pathname.endsWith('/zones')) {
      return json({ success: true, errors: [], result: [], result_info: { total_count: url.searchParams.has('name') ? 0 : 3 } });
    }
    if (method === 'DELETE') return json({ success: true, errors: [], result: { id: zone?.id } });
    return json({ success: false, errors: [{ code: 7003, message: 'Could not route' }], result: null }, 404);
  }));
  return calls;
}

describe('删除 zone 前核对身份', () => {
  it('名称与记录一致、创建时间不早于记录时才删除', async () => {
    const calls = stubZone({ id: 'z1', name: 'ok.example', created_on: new Date().toISOString() });
    await deleteZone(creds, 'z1', 'ok.example', { notBefore: new Date(Date.now() - 1000) });
    expect(calls).toEqual(['GET /zones/z1', 'DELETE /zones/z1']);
  });

  it('zone_id 指向别的域名时拒绝删除', async () => {
    const calls = stubZone({ id: 'z2', name: 'hpc.email', created_on: new Date().toISOString() });
    await expect(deleteZone(creds, 'z2', 'victim.example')).rejects.toThrow(/不符/);
    expect(calls).toEqual(['GET /zones/z2']);
  });

  it('早于本站记录创建的 zone（不是本站建的）拒绝删除', async () => {
    const calls = stubZone({ id: 'z3', name: 'old.example', created_on: '2020-01-01T00:00:00Z' });
    await expect(deleteZone(creds, 'z3', 'old.example', { notBefore: new Date() })).rejects.toThrow(/早于本站记录/);
    expect(calls).toEqual(['GET /zones/z3']);
  });

  it('系统域名一律不删，也不调用 Cloudflare', async () => {
    const calls = stubZone({ id: 'z4', name: 'hpc.email', created_on: new Date().toISOString() });
    await expect(deleteZone(creds, 'z4', 'hpc.email', { protectedNames: ['hpc.email'] })).rejects.toThrow(/系统域名/);
    expect(calls).toEqual([]);
  });

  it('zone 已不存在视为删除成功', async () => {
    const calls = stubZone(null);
    await deleteZone(creds, 'gone', 'gone.example');
    expect(calls).toEqual(['GET /zones/gone', 'GET /zones', 'GET /zones']);
  });
});

/** 假 Cloudflare：GET /zones/:id 一律返回 400/1001（已被删除的 zone，2026-12 线上实测）；listed 为按名称仍能列出的 zone */
function stubDeletedZone(listed: { id: string; name: string } | null = null) {
  const calls: string[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? 'GET').toUpperCase();
    calls.push(`${method} ${url.pathname.replace('/client/v4', '')}`);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (method === 'GET' && url.pathname.endsWith('/zones')) {
      const result = url.searchParams.has('name') && listed ? [{ ...listed, status: 'active' }] : [];
      return json({ success: true, errors: [], result, result_info: { total_count: url.searchParams.has('name') ? result.length : 3 } });
    }
    return json({ success: false, errors: [{ code: 1001, message: 'Invalid zone identifier' }], result: null }, 400);
  }));
  return calls;
}

describe('已被删除的 zone（400/1001）', () => {
  it('按名称查不到且账户可见时视为不存在：getZone 返回 null，deleteZone 视为删除成功', async () => {
    const calls = stubDeletedZone();
    expect(await getZone(creds, 'gone', 'gone.example')).toBeNull();
    await deleteZone(creds, 'gone', 'gone.example');
    expect(calls).toEqual(['GET /zones/gone', 'GET /zones', 'GET /zones', 'GET /zones/gone', 'GET /zones', 'GET /zones']);
  });

  it('按名称仍能列出同一个 zone 时不当作不存在', async () => {
    const calls = stubDeletedZone({ id: 'z5', name: 'still.example' });
    await expect(getZone(creds, 'z5', 'still.example')).rejects.toThrow(/1001/);
    await expect(deleteZone(creds, 'z5', 'still.example')).rejects.toThrow(/1001/);
    expect(calls).not.toContain('DELETE /zones/z5');
  });
});

describe('Cloudflare 请求超时', () => {
  it('建 zone 等待 30 秒，其他请求 10 秒', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      success: true, errors: [], result: { id: 'z6', name: 'new.example', status: 'pending', created_on: new Date().toISOString() },
    }))));
    await createZone(creds, 'new.example');
    expect(timeout).toHaveBeenLastCalledWith(30_000);
    await getZone(creds, 'z6', 'new.example');
    expect(timeout).toHaveBeenLastCalledWith(10_000);
  });
});

describe('请 Cloudflare 复查 NS', () => {
  const respond = (status: number, code: number) => vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
    success: status < 400, errors: status < 400 ? [] : [{ code, message: 'x' }], result: status < 400 ? { id: 'z7' } : null,
  }), { status })));

  it('接口限流（429）原样抛出；单个 zone 复查过于频繁的冷却（1224）与其他失败照常忽略', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    respond(429, 971);
    await expect(requestActivationCheck(creds, 'z7')).rejects.toMatchObject({ status: 429 });
    for (const [status, code] of [[429, 1224], [400, 1224], [500, 0], [403, 10000], [200, 0]] as const) {
      respond(status, code);
      await expect(requestActivationCheck(creds, 'z7')).resolves.toBeUndefined();
    }
    expect(warn).toHaveBeenCalledTimes(4);
  });
});
