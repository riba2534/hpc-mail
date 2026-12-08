import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { eq } from 'drizzle-orm';
import { RESERVED_USERNAMES, type UserSearchResults } from '@hpc-mail/shared';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import { hostedDomainMembers, hostedDomains, mailboxShares, mailboxes, users } from '../src/db/schema.js';
import { signToken } from '../src/lib/jwt.js';
import { createSession } from '../src/services/session.js';
import { updateSettings } from '../src/services/setting.js';

// 共享给 CI 冒烟账号会干扰部署流水线：选人搜索不返回它，三条共享入口都拒绝它作为成员
const app = createApp();
const db = createDb(env);
const [RESERVED] = RESERVED_USERNAMES;

async function actor(username: string, role: 'admin' | 'user' = 'user') {
  // 直接落库：保留名在注册与管理员创建时已被拒绝，这里模拟 seed 脚本建出的冒烟账号
  const user = (await db.insert(users).values({ username, role, passwordHash: 'test', authVersionMigrated: true }).returning().get())!;
  const sid = await createSession(env, user.id);
  return { ...user, jwt: await signToken(env.jwt_secret, { sub: user.id, sid, epoch: 0, uepoch: 0 }) };
}

async function request(path: string, jwt: string, method = 'GET', body?: unknown) {
  const ctx = createExecutionContext();
  const response = await app.request(`/api${path}`, { method,
    headers: { Authorization: `Bearer ${jwt}`, 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }, env, ctx);
  await waitOnExecutionContext(ctx);
  return response;
}

async function fixture() {
  await updateSettings(env, { security: { require2fa: false } });
  const reserved = await actor(RESERVED!);
  const owner = await actor('rs-owner');
  const admin = await actor('rs-admin', 'admin');
  const peer = await actor('smoke-peer');
  const box = (await db.insert(mailboxes).values({ address: 'rs-owner@reserved.test', domain: 'reserved.test', userId: owner.id })
    .returning().get())!;
  return { reserved, owner, admin, peer, box };
}

describe('系统保留用户不能作为共享成员', () => {
  let s: Awaited<ReturnType<typeof fixture>>;
  beforeAll(async () => { s = await fixture(); });

  it('共享选人与管理员选人搜索不返回保留用户名', async () => {
    for (const [path, jwt] of [['/mailboxes/share-users', s.owner.jwt], ['/admin/users/search', s.admin.jwt]] as const) {
      const response = await request(`${path}?q=smoke`, jwt);
      expect(response.status).toBe(200);
      const { items } = (await response.json() as { data: UserSearchResults }).data;
      // 对照：同样命中关键词的普通用户照常返回
      expect(items.map((item) => item.username), path).toEqual(['smoke-peer']);
    }
  });

  it('所有者共享、批量共享、管理员共享把保留用户作为接收人时 400，不写入名单', async () => {
    const attempts = [
      request('/mailboxes/shares', s.owner.jwt, 'PUT', { mailboxId: s.box.id, userIds: [s.peer.id, s.reserved.id] }),
      request('/mailboxes/shares/batch', s.owner.jwt, 'POST', { mailboxIds: [s.box.id], userIds: [s.reserved.id] }),
      request('/admin/mailbox-shares', s.admin.jwt, 'PUT', { mailboxId: s.box.id, userIds: [s.reserved.id] }),
      request('/admin/mailboxes/batch/share', s.admin.jwt, 'POST', { items: [{ address: s.box.address }], userIds: [s.reserved.id] }),
    ];
    for (const response of await Promise.all(attempts)) {
      expect(response.status).toBe(400);
      expect((await response.json() as { error: unknown }).error).toEqual({ code: 'validation_failed', message: '系统保留用户不能作为共享成员' });
    }
    expect(await db.select().from(mailboxShares).where(eq(mailboxShares.mailboxId, s.box.id)).all()).toHaveLength(0);

    // 对照：普通用户照常共享
    expect((await request('/mailboxes/shares', s.owner.jwt, 'PUT', { mailboxId: s.box.id, userIds: [s.peer.id] })).status).toBe(200);
    expect((await request('/mailboxes/shares/batch', s.owner.jwt, 'POST', { mailboxIds: [s.box.id], userIds: [s.admin.id] })).status).toBe(200);
    expect((await db.select().from(mailboxShares).where(eq(mailboxShares.mailboxId, s.box.id)).all()).map((row) => row.userId).sort())
      .toEqual([s.peer.id, s.admin.id].sort());
  });

  // 冒烟账号拥有托管域名或邮箱时 seed-smoke.mjs 拒绝继续部署：任何人都不能把资源转给它
  it('托管域名过户、托管域名成员、管理员邮箱过户与批量认领/过户以保留用户为目标时 400，不改动归属', async () => {
    const hosted = (await db.insert(hostedDomains).values({ domain: 'rs-hosted.test', userId: s.owner.id, status: 'active', zoneId: 'zone-rs' })
      .returning().get())!;
    const hostedBox = (await db.insert(mailboxes).values({ address: 'keep@rs-hosted.test', domain: 'rs-hosted.test', userId: s.owner.id })
      .returning().get())!;
    const invalid = (message: string) => ({ code: 'validation_failed', message });
    const attempts: [Promise<Response>, string][] = [
      [request(`/hosted-domains/${hosted.id}/transfer`, s.owner.jwt, 'POST', { userId: s.reserved.id, expectedOwnerId: s.owner.id, includeMailboxes: true }),
        '不能过户给系统保留用户'],
      [request(`/hosted-domains/${hosted.id}/transfer`, s.admin.jwt, 'POST', { userId: s.reserved.id, expectedOwnerId: s.owner.id, includeMailboxes: false }),
        '不能过户给系统保留用户'],
      [request(`/hosted-domains/${hosted.id}/members`, s.owner.jwt, 'PUT', { userIds: [s.peer.id, s.reserved.id], expectedOwnerId: s.owner.id }),
        '系统保留用户不能作为域名成员'],
      [request(`/admin/mailboxes/${hostedBox.id}/transfer`, s.admin.jwt, 'POST', { userId: s.reserved.id, expectedOwnerId: s.owner.id }),
        '不能过户给系统保留用户'],
      [request('/admin/mailboxes/batch/transfer', s.admin.jwt, 'POST', { userId: s.reserved.id, items: [{ address: hostedBox.address, expectedOwnerId: s.owner.id }] }),
        '系统保留用户不能认领或接收邮箱'],
      [request('/admin/mailboxes/batch/claim', s.admin.jwt, 'POST', { userId: s.reserved.id, items: [{ localPart: 'smoke', domain: 'rs-hosted.test' }] }),
        '系统保留用户不能认领或接收邮箱'],
    ];
    for (const [pending, message] of attempts) {
      const response = await pending;
      const body = await response.json() as { error: unknown };
      expect(response.status, message).toBe(400);
      expect(body.error).toEqual(invalid(message));
    }
    expect((await db.select().from(hostedDomains).where(eq(hostedDomains.id, hosted.id)).get())!.userId).toBe(s.owner.id);
    expect(await db.select().from(hostedDomainMembers).where(eq(hostedDomainMembers.domainId, hosted.id)).all()).toHaveLength(0);
    expect(await db.select().from(mailboxes).where(eq(mailboxes.userId, s.reserved.id)).all()).toHaveLength(0);

    // 对照：普通用户照常成为成员、接收过户
    expect((await request(`/hosted-domains/${hosted.id}/members`, s.owner.jwt, 'PUT', { userIds: [s.peer.id], expectedOwnerId: s.owner.id })).status).toBe(200);
    expect((await request(`/admin/mailboxes/${hostedBox.id}/transfer`, s.admin.jwt, 'POST', { userId: s.peer.id, expectedOwnerId: s.owner.id })).status).toBe(200);
    expect((await request(`/hosted-domains/${hosted.id}/transfer`, s.owner.jwt, 'POST', { userId: s.admin.id, expectedOwnerId: s.owner.id, includeMailboxes: false })).status)
      .toBe(200);
  });
});
