import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import { eq, inArray } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDb } from '../src/db/client.js';
import { attachments, hostedDomains, mailboxes, messages, storageCleanupJobs, users } from '../src/db/schema.js';
import { BODY_OFFLOAD_PROGRESS_KEY, offloadMailBodies } from '../src/services/body-offload.js';
import { handleInbound } from '../src/services/inbound.js';
import { readMailBody } from '../src/services/mail-body.js';
import { sendMail } from '../src/services/outbound.js';
import { processStorageCleanup } from '../src/services/storage-cleanup.js';
import type { Env } from '../src/types.js';
import { collectBackground } from './support/background.js';

vi.mock('cloudflare:email', () => ({
  EmailMessage: class {
    constructor(public from: string, public to: string, public raw: string) {}
  },
}));

afterEach(() => { vi.restoreAllMocks(); });
const background = collectBackground();

const db = createDb(env);
const HOUR = 60 * 60_000;
const DOMAIN = 'storage-fix.test';
let sequence = 0;

async function seedOwner(prefix: string) {
  const name = `${prefix}-${++sequence}`;
  const [user] = await db.insert(users).values({ username: name, passwordHash: 'x', role: 'user', status: 'active' }).returning({ id: users.id });
  const address = `${name}@${DOMAIN}`;
  await db.insert(mailboxes).values({ address, domain: DOMAIN, userId: user!.id, displayName: '' });
  return { userId: user!.id, address };
}

/** 带 HTML 正文（正文写 R2）与 count 个附件的原文 */
function mime(to: string, subject: string, count = 1, from = 'Sender <sender@example.net>') {
  const parts = ['--b1', 'Content-Type: text/html; charset=UTF-8', '', `<p>${subject} full body</p>${'<p>filler paragraph</p>'.repeat(50)}`];
  for (let index = 0; index < count; index++) {
    parts.push('--b1', `Content-Type: application/pdf; name="f${index}.pdf"`, `Content-Disposition: attachment; filename="f${index}.pdf"`,
      'Content-Transfer-Encoding: base64', '', btoa(`${subject}-attachment-${index}`));
  }
  return [`From: ${from}`, `To: ${to}`, `Subject: ${subject}`, `Message-ID: <${subject}@example.net>`, 'MIME-Version: 1.0',
    `Content-Type: multipart/mixed; boundary="b1"`, '', ...parts, '--b1--', ''].join('\r\n');
}

const incoming = (to: string, raw: string) => ({
  raw: new Response(raw).body!, headers: new Headers(), to, from: 'sender@example.net',
  forward: vi.fn(async () => {}), setReject: vi.fn(),
}) as unknown as ForwardableEmailMessage & { setReject: ReturnType<typeof vi.fn> };

async function deliver(message: ForwardableEmailMessage, target: Env = env) {
  const ctx = createExecutionContext();
  try { await handleInbound(message, target, ctx); }
  finally { await waitOnExecutionContext(ctx); }
}

/** R2 包一层：写入前后、删除前各有钩子，可注入故障 */
function withR2(hooks: {
  put?: (key: string) => Promise<void> | void;
  delete?: (keys: string[]) => Promise<void> | void;
}): Env {
  const r2 = new Proxy(env.r2, { get(target, property) {
    if (property === 'put') return async (key: string, ...rest: unknown[]) => {
      await hooks.put?.(key);
      return (target.put as (...args: unknown[]) => Promise<unknown>)(key, ...rest);
    };
    if (property === 'delete') return async (keys: string | string[]) => {
      await hooks.delete?.([keys].flat());
      return target.delete(keys);
    };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { ...env, r2 } as Env;
}

const rowBySubject = (subject: string) => db.select().from(messages).where(eq(messages.subject, subject)).get();
const listKeys = async (prefix: string) => (await env.r2.list({ prefix })).objects.map((object) => object.key).sort();
const jobsFor = async (keys: string[]) => (await db.select().from(storageCleanupJobs).where(inArray(storageCleanupJobs.r2Key, keys)).all())
  .map((job) => job.r2Key).sort();
/** 附件对象全部可读且被附件行引用 */
async function attachmentObjects(messageId: number) {
  const rows = await db.select().from(attachments).where(eq(attachments.messageId, messageId)).all();
  return { rows: rows.length, stored: (await Promise.all(rows.map((row) => env.r2.head(row.r2Key)))).filter(Boolean).length };
}

describe('正文回填与 R2 清理的竞态', () => {
  it('旧台账的清理正在删除时，回填重试写入并提交了新指针：新正文不受影响', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const max = await env.db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM messages').first<{ id: number }>();
    await env.db.prepare('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value')
      .bind(BODY_OFFLOAD_PROGRESS_KEY, JSON.stringify({ cursor: max!.id, moved: 0, shrunk: 0, failed: [], failedTotal: 0, caughtUp: false, updatedAt: 0 }))
      .run();
    const html = `<p>OFFLOAD-RACE</p>${'<p>legacy inline paragraph</p>'.repeat(80)}`;
    const row = (await db.insert(messages).values({ direction: 'inbound', address: `legacy@${DOMAIN}`, domain: DOMAIN, status: 'received',
      subject: 'offload-race', bodyText: '', bodyHtml: html, createdAt: new Date(Date.now() - 2 * HOUR) }).returning().get())!;

    // 第一轮：回读不一致，刚写入的对象登记清理，失败记录等重试
    let first = '';
    const corrupted = { text: async () => 'corrupted' } as unknown as R2ObjectBody;
    const readback = { ...withR2({ put: (key) => { first = key; } }) };
    readback.r2 = new Proxy(readback.r2, { get(target, property) {
      if (property === 'get') return async (key: string) => (key === first ? corrupted : target.get(key));
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(await offloadMailBodies(readback)).toBe(0);
    expect(await jobsFor([first])).toEqual([first]);

    // 清理已判定 first 可删、R2 删除尚未完成时，回填重试写入、回读并提交了指针
    const cleaning = withR2({ delete: async (keys) => {
      if (keys.includes(first)) expect(await offloadMailBodies(env, Date.now() + 7 * HOUR)).toBe(1);
    } });
    await processStorageCleanup(cleaning, 1000);

    const after = (await db.select().from(messages).where(eq(messages.id, row.id)).get())!;
    expect(after).toMatchObject({ bodyHtml: '' });
    expect(after.bodyR2Key).not.toBe(first);
    expect(await env.r2.head(after.bodyR2Key!)).not.toBeNull();
    expect((await readMailBody(env, after)).bodyHtml).toBe(html);
    expect(await env.r2.head(first)).toBeNull();
  });
});

describe('入站对象名按尝试区分', () => {
  it('落库失败登记了本次对象；清理正在删除它们时重投落库：新邮件的原文与正文都在', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('relanded');
    const raw = mime(owner.address, `relanded-${sequence}`, 0);
    // 去重 batch 之后的第一个 batch（插入）失败
    let batches = 0;
    const written: string[] = [];
    const failing = { ...withR2({ put: (key) => { written.push(key); } }), db: new Proxy(env.db, { get(target, property) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        if (++batches === 2) throw new Error('D1 insert unavailable');
        return target.batch(statements);
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } }) } as Env;
    await expect(deliver(incoming(owner.address, raw), failing)).rejects.toThrow('D1 insert unavailable');
    const firstKeys = written.sort();
    expect(firstKeys.map((key) => key.split('/')[0])).toEqual(['body', 'raw']);
    expect(await jobsFor(firstKeys)).toEqual(firstKeys);

    const cleaning = withR2({ delete: async (keys) => {
      if (keys.some((key) => firstKeys.includes(key))) await deliver(incoming(owner.address, raw));
    } });
    await processStorageCleanup(cleaning, 1000);

    const row = (await rowBySubject(`relanded-${sequence}`))!;
    expect(row.status).toBe('received');
    expect(firstKeys).not.toContain(row.rawR2Key);
    expect(firstKeys).not.toContain(row.bodyR2Key);
    expect(await env.r2.head(row.rawR2Key!)).not.toBeNull();
    expect((await readMailBody(env, row)).bodyHtml).toContain('full body');
    for (const key of firstKeys) expect(await env.r2.head(key)).toBeNull();
  });

  it('并发重复投递：后落库的一方登记自己的原文与正文，清理后只剩被引用的那份', async () => {
    const owner = await seedOwner('raced');
    const subject = `raced-${sequence}`;
    const raw = mime(owner.address, subject, 0);
    // 后一方写完原文时，前一方整封落库
    let raced = false;
    const racing = withR2({ put: async (key) => {
      if (raced || !key.startsWith('raw/')) return;
      raced = true;
      await deliver(incoming(owner.address, raw));
    } });
    await deliver(incoming(owner.address, raw), racing);
    const row = (await rowBySubject(subject))!;
    const ingest = row.ingestKey!;
    expect(await listKeys(`raw/${ingest}.`)).toHaveLength(2);
    await processStorageCleanup(env, 1000);
    expect(await listKeys(`raw/${ingest}.`)).toEqual([row.rawR2Key]);
    expect(await listKeys(`body/${ingest}.`)).toEqual([row.bodyR2Key]);
  });

  it('修复改写原文与正文指针：被替换下来的旧对象登记清理，新对象与附件完整可读', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('replaced');
    const subject = `replaced-${sequence}`;
    const raw = mime(owner.address, subject, 3);
    await expect(deliver(incoming(owner.address, raw), withR2({ put: (key) => { if (key.startsWith('att/')) throw new Error('att down'); } })))
      .rejects.toThrow('att down');
    const pending = (await rowBySubject(subject))!;
    expect(pending.status).toBe('pending');

    await deliver(incoming(owner.address, raw));
    const repaired = (await rowBySubject(subject))!;
    expect(repaired.status).toBe('received');
    expect(repaired.rawR2Key).not.toBe(pending.rawR2Key);
    expect(await jobsFor([pending.rawR2Key!, pending.bodyR2Key!])).toEqual([pending.rawR2Key!, pending.bodyR2Key!].sort());
    await processStorageCleanup(env, 1000);
    expect(await env.r2.head(pending.rawR2Key!)).toBeNull();
    expect(await env.r2.head(pending.bodyR2Key!)).toBeNull();
    expect(await env.r2.head(repaired.rawR2Key!)).not.toBeNull();
    expect((await readMailBody(env, repaired)).bodyHtml).toContain('full body');
    // 一条语句写入多个附件行（INSERT … SELECT 自身引用 attachments 表）
    expect(await attachmentObjects(repaired.id)).toEqual({ rows: 3, stored: 3 });
  });

  it('附件部分上传后失败：已上传的附件登记清理，重投后附件完整', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('partial');
    const subject = `partial-${sequence}`;
    const raw = mime(owner.address, subject, 2);
    // 第一个附件写入成功后，第二个失败
    let uploads = 0;
    await expect(deliver(incoming(owner.address, raw), withR2({ put: (key) => {
      if (key.startsWith('att/') && ++uploads === 2) throw new Error('second attachment down');
    } }))).rejects.toThrow('second attachment down');
    const pending = (await rowBySubject(subject))!;
    expect(pending.status).toBe('pending');
    const uploaded = await listKeys(`att/${pending.id}/`);
    expect(uploaded).toHaveLength(1);
    expect(await jobsFor(uploaded)).toEqual(uploaded);
    await processStorageCleanup(env, 1000);
    expect(await listKeys(`att/${pending.id}/`)).toEqual([]);

    await deliver(incoming(owner.address, raw));
    expect((await rowBySubject(subject))?.status).toBe('received');
    expect(await attachmentObjects(pending.id)).toEqual({ rows: 2, stored: 2 });
  });
});

describe('入站并发守卫', () => {
  it('附件失败的回退只改仍是 pending 的行：并发的另一次投递已完成时不退回 pending', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('no-revert');
    const subject = `no-revert-${sequence}`;
    const raw = mime(owner.address, subject, 1);
    await expect(deliver(incoming(owner.address, raw), withR2({ put: (key) => { if (key.startsWith('att/')) throw new Error('att down'); } })))
      .rejects.toThrow('att down');
    // 这次修复上传附件时，另一次投递把这一行修好了；随后这次的附件写入失败
    let done = false;
    const losing = withR2({ put: async (key) => {
      if (!key.startsWith('att/') || done) return;
      done = true;
      await deliver(incoming(owner.address, raw));
      throw new Error('late attachment failure');
    } });
    await expect(deliver(incoming(owner.address, raw), losing)).rejects.toThrow('late attachment failure');
    const row = (await rowBySubject(subject))!;
    expect(row).toMatchObject({ status: 'received', errorDetail: '' });
    expect(await attachmentObjects(row.id)).toEqual({ rows: 1, stored: 1 });
  });

  it('修复途中自愈把行放弃为「保存失败」的 degraded：本次补齐附件后照样原子完成', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('given-up');
    const subject = `given-up-${sequence}`;
    const raw = mime(owner.address, subject, 1);
    await expect(deliver(incoming(owner.address, raw), withR2({ put: (key) => { if (key.startsWith('att/')) throw new Error('att down'); } })))
      .rejects.toThrow('att down');
    const pending = (await rowBySubject(subject))!;
    // 去重读到 pending 之后、完成之前，定时自愈达到上限把它转为 degraded（与 GIVE_UP_SQL 同样的说明）
    let gaveUp = false;
    const racing = withR2({ put: async (key) => {
      if (!key.startsWith('att/') || gaveUp) return;
      gaveUp = true;
      await env.db.prepare(`UPDATE messages SET status = 'degraded',
        error_detail = '附件保存失败，自动修复已达 6 次上限（最后一次：修复未完成），请下载原始邮件查看' WHERE id = ?`).bind(pending.id).run();
    } });
    await deliver(incoming(owner.address, raw), racing);
    expect(gaveUp).toBe(true);
    expect(await rowBySubject(subject)).toMatchObject({ status: 'received', errorDetail: '' });
    expect(await attachmentObjects(pending.id)).toEqual({ rows: 1, stored: 1 });
  });

  it('其他原因的 degraded（附件超限）不会被修复投递改写，附件行也不写入', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const owner = await seedOwner('other-degraded');
    const subject = `other-degraded-${sequence}`;
    const raw = mime(owner.address, subject, 1);
    await expect(deliver(incoming(owner.address, raw), withR2({ put: (key) => { if (key.startsWith('att/')) throw new Error('att down'); } })))
      .rejects.toThrow('att down');
    const pending = (await rowBySubject(subject))!;
    const detail = '部分附件超过数量或总大小上限，请下载原始邮件查看';
    let flipped = false;
    const racing = withR2({ put: async (key) => {
      if (!key.startsWith('att/') || flipped) return;
      flipped = true;
      await env.db.prepare(`UPDATE messages SET status = 'degraded', error_detail = ? WHERE id = ?`).bind(detail, pending.id).run();
    } });
    await deliver(incoming(owner.address, raw), racing);
    expect(await rowBySubject(subject)).toMatchObject({ status: 'degraded', errorDetail: detail });
    expect(await attachmentObjects(pending.id)).toEqual({ rows: 0, stored: 0 });
    // 本次上传的附件没被引用，已登记清理
    const uploaded = await listKeys(`att/${pending.id}/`);
    expect(uploaded).toHaveLength(1);
    expect(await jobsFor(uploaded)).toEqual(uploaded);
  });
});

describe('托管域名删除与收件落库的竞态', () => {
  async function hosted(prefix: string) {
    const name = `${prefix}-${++sequence}`;
    const [user] = await db.insert(users).values({ username: name, passwordHash: 'x', role: 'user', status: 'active' }).returning({ id: users.id });
    const domain = `${name}.example.test`;
    const [row] = await db.insert(hostedDomains).values({ domain, userId: user!.id, status: 'active' }).returning({ id: hostedDomains.id });
    return { domain, id: row!.id, userId: user!.id };
  }

  const races = [
    ['进入删除中', (id: number) => env.db.prepare(`UPDATE hosted_domains SET status = 'deleting' WHERE id = ?`).bind(id).run()],
    ['删除后又重新添加（记录 id 变了）', async (id: number) => {
      const old = (await db.select().from(hostedDomains).where(eq(hostedDomains.id, id)).get())!;
      await db.delete(hostedDomains).where(eq(hostedDomains.id, id));
      await db.insert(hostedDomains).values({ domain: old.domain, userId: old.userId, status: 'active' });
    }],
  ] as const;

  for (const [label, change] of races) {
    it(`写 R2 期间域名${label}：拒收、不落库，本次写入的原文与正文登记清理`, async () => {
      const site = await hosted('race');
      const address = `anyone@${site.domain}`;
      const subject = `hosted-race-${sequence}`;
      let changed = false;
      const written: string[] = [];
      const racing = withR2({ put: async (key) => {
        written.push(key);
        if (changed || !key.startsWith('raw/')) return;
        changed = true;
        await change(site.id);
      } });
      const message = incoming(address, mime(address, subject, 0));
      await deliver(message, racing);
      expect(message.setReject).toHaveBeenCalledWith('收件域名已停用');
      expect(await rowBySubject(subject)).toBeUndefined();
      expect(written.map((key) => key.split('/')[0]).sort()).toEqual(['body', 'raw']);
      expect(await jobsFor(written)).toEqual(written.sort());
      await processStorageCleanup(env, 1000);
      for (const key of written) expect(await env.r2.head(key)).toBeNull();
    });
  }

  /** 站内投递一封带 HTML 正文（正文写 R2）的信；发件人用管理员身份，不受外发配额影响 */
  async function sendInternal(target: Env, to: string, subject: string, withAttachment: boolean) {
    const sender = await seedOwner('internal-sender');
    return sendMail(target, background.ctx, { userId: sender.userId, role: 'admin' }, {
      from: { localPart: sender.address.split('@')[0]!, domain: DOMAIN }, to: [to], cc: [], bcc: [], subject,
      html: `<p>${subject}</p>`,
    }, withAttachment ? [{ filename: 'a.txt', mimeType: 'text/plain', contentId: '', disposition: 'attachment',
      bytes: new TextEncoder().encode(subject) }] : [], 'https://example.test');
  }

  for (const [label, change] of races) {
    for (const withAttachment of [false, true]) {
      it(`站内投递写副本正文期间域名${label}${withAttachment ? '（带附件）' : ''}：该收件人失败、不落库，副本正文登记清理`, async () => {
        const site = await hosted('internal-race');
        const target = `anyone@${site.domain}`;
        const subject = `internal-race-${sequence}`;
        let bodyPuts = 0;
        const copyBody: string[] = [];
        // 第一份正文属于发件行，第二份属于站内副本：写它时收件归属已经解析完
        const racing = withR2({ put: async (key) => {
          if (!key.startsWith('body/') || ++bodyPuts !== 2) return;
          copyBody.push(key);
          await change(site.id);
        } });
        const summary = await sendInternal(racing, target, subject, withAttachment);
        expect(summary.status).toBe('failed');
        expect(summary.recipientOutcomes).toEqual([expect.objectContaining({ address: target, status: 'failed', error: '收件域名已停用' })]);
        const rows = await db.select().from(messages).where(eq(messages.subject, subject)).all();
        expect(rows.map((row) => row.direction)).toEqual(['outbound']);
        // 撤回的副本不留附件行：同一对象只剩发件行引用的那一行
        const sent = await db.select().from(attachments).where(eq(attachments.messageId, rows[0]!.id)).all();
        expect(sent).toHaveLength(withAttachment ? 1 : 0);
        if (withAttachment) expect(await db.select().from(attachments).where(eq(attachments.r2Key, sent[0]!.r2Key)).all()).toHaveLength(1);
        expect(copyBody).toHaveLength(1);
        expect(await jobsFor(copyBody)).toEqual(copyBody);
        await processStorageCleanup(env, 1000);
        expect(await env.r2.head(copyBody[0]!)).toBeNull();
      });
    }
  }

  it('站内投递期间域名保持可用：副本连同附件行照常落库并认领给域名所有者，不登记清理', async () => {
    const site = await hosted('internal-stable');
    const target = `anyone@${site.domain}`;
    const subject = `internal-stable-${sequence}`;
    const summary = await sendInternal(env, target, subject, true);
    expect(summary.status).toBe('delivered');
    const copy = (await db.select().from(messages).where(eq(messages.subject, subject)).all()).find((row) => row.direction === 'inbound')!;
    expect(copy).toMatchObject({ address: target, notifyOwnerIds: [site.userId] });
    expect(await db.select().from(attachments).where(eq(attachments.messageId, copy.id)).all()).toHaveLength(1);
    expect(await jobsFor([copy.bodyR2Key!])).toEqual([]);
  });

  it('域名在整个收件期间保持可用：照常落库并认领给域名所有者，不登记清理', async () => {
    const site = await hosted('stable');
    const address = `anyone@${site.domain}`;
    const subject = `hosted-stable-${sequence}`;
    await deliver(incoming(address, mime(address, subject, 0)));
    const row = (await rowBySubject(subject))!;
    expect(row.status).toBe('received');
    expect(await jobsFor([row.rawR2Key!, row.bodyR2Key!])).toEqual([]);
    expect((await db.select().from(mailboxes).where(eq(mailboxes.address, address)).get())?.userId).toBe(site.userId);
  });
});

describe('入站显示名', () => {
  it('From 显示名里的 CR/LF 等控制字符落库前换成空格', async () => {
    const owner = await seedOwner('display-name');
    const subject = `display-name-${sequence}`;
    // encoded-word 解码后带 CR/LF 与制表符
    const encoded = `=?UTF-8?B?${btoa('Evil\r\nBcc: victim@example.net\tName')}?=`;
    await deliver(incoming(owner.address, mime(owner.address, subject, 0, `${encoded} <sender@example.net>`)));
    const row = (await rowBySubject(subject))!;
    expect(row.fromName).toBe('Evil Bcc: victim@example.net Name');
  });
});
