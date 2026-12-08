import { createExecutionContext, env, waitOnExecutionContext } from 'cloudflare:test';
import type { ClaudeAddressFacts, ClaudeDomainFacts } from '@hpc-mail/shared';
import { inArray, sql } from 'drizzle-orm';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { createDb } from '../src/db/client.js';
import { claudeAddressFacts, claudeReceipts, mailboxes, messages, users } from '../src/db/schema.js';
import { createApiKey } from '../src/services/api-key.js';
import {
  CLAUDE_DOMAIN_BANS_SQL, CLAUDE_DOMAIN_COUNTS_SQL, CLAUDE_MAIL_STATS_SQL, CLAUDE_RECEIPTS_LOOKUP_SQL, lookupClaudeAddresses, lookupClaudeDomains,
} from '../src/services/admin-lookup.js';
import {
  backfillClaudeReceipts, fillIncompleteReceipts, harvestRecentClaudeReceipts, parseClaudeReceipt, RECEIPT_BACKFILL_PROGRESS_KEY,
  RECEIPT_BACKFILL_SCAN_SQL, RECEIPT_FILL_PROGRESS_KEY, RECEIPT_FILL_SCAN_SQL, RECEIPT_LEGACY_AUTH_CUTOFF_MS, RECEIPT_PURGE_SQL,
  RECEIPT_WINDOW_SQL, type ReceiptBackfillProgress, type ReceiptFillProgress,
} from '../src/services/claude-receipts.js';
import { releaseMailbox } from '../src/services/mailbox.js';
import { purgeMatchingMessages } from '../src/services/message-lifecycle.js';
import { runScheduled } from '../src/services/scheduled.js';
import { updateSettings } from '../src/services/setting.js';
import { receiveSigned, signedBy } from './support/claude-mail.js';

const app = createApp();
const db = createDb(env);
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;
const INVOICE = 'invoice+statements@mail.anthropic.com';
let sequence = 0;

afterEach(() => {
  vi.restoreAllMocks();
});

/** 线上收据正文的形状（数字为测试值） */
const SAMPLE = 'Receipt from Anthropic, PBC $100.00 Paid on November 17, 2026 with - 4242 (invoice illustration [https://example.invalid/i.png]) '
  + 'Receipt #2002-6773-4161 Nov 17–Dec 17, 2026 Claude Max Qty 1 $100.00 Total $100.00 Amount paid $100.00 Download receipt (https://example.invalid/r)';
/** 旧格式：套餐写作 Max plan - 20x，没有 Amount paid 一行，卡组织名在破折号前 */
const LEGACY = 'Receipt from Anthropic, PBC $200.00 Paid on May 3, 2026 with Visa - 1234 Receipt #1111-2222 May 3–Jun 3, 2026 Max plan - 20x Qty 1 $200.00';

/** 同一文件内用例共享 D1：每个用例用独立域名 */
function domainOf() {
  return `receipts-${++sequence}.test`;
}

/** 默认是通过认证、To 头即收件地址的官方收据 */
const receive = (address: string, extra: Partial<typeof messages.$inferInsert> = {}) =>
  receiveSigned(address, extra.fromAddress ?? INVOICE, 'Your receipt from Anthropic, PBC #2002-6773-4161', { bodyText: SAMPLE, ...extra });

async function receiptsOf(messageIds: number[]) {
  const rows = await db.select().from(claudeReceipts).where(inArray(claudeReceipts.messageId, messageIds)).all();
  return new Map(rows.map((row) => [row.messageId, row]));
}

async function setProgress(progress: Partial<ReceiptBackfillProgress> | null) {
  await env.db.prepare('DELETE FROM settings WHERE key = ?').bind(RECEIPT_BACKFILL_PROGRESS_KEY).run();
  if (progress) {
    await env.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind(RECEIPT_BACKFILL_PROGRESS_KEY, JSON.stringify({ cursor: 0, recorded: 0, caughtUp: false, updatedAt: 0, ...progress })).run();
  }
}

async function progress(): Promise<ReceiptBackfillProgress> {
  const row = await env.db.prepare('SELECT value FROM settings WHERE key = ?').bind(RECEIPT_BACKFILL_PROGRESS_KEY).first<{ value: string }>();
  return JSON.parse(row!.value) as ReceiptBackfillProgress;
}

async function planOf(query: string, ...params: unknown[]): Promise<string> {
  const plan = await env.db.prepare(`EXPLAIN QUERY PLAN ${query}`).bind(...params).all<{ detail: string }>();
  return plan.results.map((row) => row.detail).join(' | ');
}

describe('收据解析', () => {
  it('线上样例：取 Amount paid 的金额、$ 推断 USD、with - 后的卡尾号', () => {
    expect(parseClaudeReceipt(SAMPLE)).toEqual({ amountCents: 10_000, currency: 'USD', cardLast4: '4242' });
  });

  it('实付与抬头金额不同时以 Amount paid 为准；千位分隔与其他币种', () => {
    expect(parseClaudeReceipt('Receipt from Anthropic, PBC $200.00 Paid on May 3 with - 9999 Total $200.00 Amount paid $93.33').amountCents).toBe(9333);
    expect(parseClaudeReceipt('Amount paid $1,234.50 with - 0007')).toEqual({ amountCents: 123_450, currency: 'USD', cardLast4: '0007' });
    expect(parseClaudeReceipt('Amount paid €18.00')).toEqual({ amountCents: 1800, currency: 'EUR', cardLast4: null });
    expect(parseClaudeReceipt('Amount paid $100')).toMatchObject({ amountCents: 10_000 });
  });

  it('旧格式（Max plan - 20x、没有 Amount paid）取抬头金额，卡组织名在破折号前也能取到尾号', () => {
    expect(parseClaudeReceipt(LEGACY)).toEqual({ amountCents: 20_000, currency: 'USD', cardLast4: '1234' });
  });

  it('没有卡尾号、金额或尾号不是 4 位时对应字段为 null', () => {
    expect(parseClaudeReceipt('Receipt from Anthropic, PBC $100.00 Paid on November 17, 2026 Receipt #1')).toEqual({ amountCents: 10_000, currency: 'USD', cardLast4: null });
    expect(parseClaudeReceipt('Thanks for your purchase with - 12345')).toEqual({ amountCents: null, currency: null, cardLast4: null });
    expect(parseClaudeReceipt('')).toEqual({ amountCents: null, currency: null, cardLast4: null });
  });
});

describe('收据采集', () => {
  it('最近窗口：记下金额、币种、卡尾号与主题；重复采集与定时任务都不重复记录', async () => {
    const domain = domainOf();
    const mail = await receive(`a@${domain}`);
    const legacy = await receive(`b@${domain}`, { bodyText: LEGACY, subject: 'Your receipt from Anthropic, PBC #1111-2222' });
    expect(await harvestRecentClaudeReceipts(env)).toBeGreaterThanOrEqual(2);
    const recorded = await receiptsOf([mail.id, legacy.id]);
    expect(recorded.get(mail.id)).toMatchObject({ address: `a@${domain}`, domain, amountCents: 10_000, currency: 'USD', cardLast4: '4242',
      subject: mail.subject, receivedAt: mail.createdAt });
    expect(recorded.get(legacy.id)).toMatchObject({ amountCents: 20_000, cardLast4: '1234' });

    expect(await harvestRecentClaudeReceipts(env)).toBe(0);
    await runScheduled(env, false);
    const count = await env.db.prepare('SELECT COUNT(*) AS n FROM claude_receipts WHERE domain = ?').bind(domain).first<{ n: number }>();
    expect(count).toEqual({ n: 2 });
  });

  it('信任口径同地址事实：DKIM 不通过或不对齐、To 头不是收件地址、仿冒发件域、站内互投与非收据主题都不采', async () => {
    const domain = domainOf();
    const ok = await receive(`ok@${domain}`);
    const parent = await receive(`parent@${domain}`, { auth: signedBy(INVOICE, { dkimDomain: 'anthropic.com' }) });
    const rejected = await Promise.all([
      receive(`fail@${domain}`, { auth: signedBy(INVOICE, { dkim: 'fail' }) }),
      receive(`esp@${domain}`, { auth: signedBy(INVOICE, { dkimDomain: 'sendgrid.net' }) }),
      receive(`dup@${domain}`, { auth: signedBy(INVOICE, { aligned: false }) }),
      receive(`replay@${domain}`, { recipients: { to: [`victim@${domain}.other`], cc: [], bcc: [] } }),
      receive(`fake@${domain}`, { fromAddress: 'invoice@anthropic-billing.example' }),
      receive(`internal@${domain}`, { sendChannel: 'internal' }),
      receive(`welcome@${domain}`, { subject: 'Welcome to Claude' }),
      // 收到时没有认证结果（截止时间之后）
      receive(`noauth@${domain}`, { auth: null }),
    ]);
    await harvestRecentClaudeReceipts(env);
    const recorded = await receiptsOf([ok.id, parent.id, ...rejected.map((mail) => mail.id)]);
    expect([...recorded.keys()].sort((a, b) => a - b)).toEqual([ok.id, parent.id]);
  });

  it('没有认证结果的历史收据：0028 上线（2026-11-17T16:00Z）之前收到的按旧口径回填，之后收到的不采', async () => {
    const domain = domainOf();
    const before = await receive(`before@${domain}`, { auth: null, createdAt: new Date(RECEIPT_LEGACY_AUTH_CUTOFF_MS - 1) });
    const at = await receive(`at@${domain}`, { auth: null, createdAt: new Date(RECEIPT_LEGACY_AUTH_CUTOFF_MS) });
    const spoofed = await receive(`spoof@${domain}`, { auth: null, createdAt: new Date(RECEIPT_LEGACY_AUTH_CUTOFF_MS - DAY),
      fromAddress: 'invoice@mail.anthropic.com.evil.example' });
    await setProgress({ cursor: before.id - 1 });
    await backfillClaudeReceipts(env);
    const recorded = await receiptsOf([before.id, at.id, spoofed.id]);
    expect([...recorded.keys()]).toEqual([before.id]);
    expect(recorded.get(before.id)).toMatchObject({ amountCents: 10_000, cardLast4: '4242' });
    expect(new Date(Date.UTC(2026, 10, 17, 16)).getTime()).toBe(RECEIPT_LEGACY_AUTH_CUTOFF_MS);
  });

  it('历史回填按 id 游标分批：只扫 1 小时前的行，追上后标记 caughtUp，之后从游标继续跟随新行', async () => {
    const domain = domainOf();
    const old = (days: number) => ({ createdAt: new Date(Date.now() - days * DAY) });
    const first = await receive(`r1@${domain}`, old(30));
    await receive(`other@${domain}`, { ...old(29), subject: 'Your Max subscription is confirmed' });
    const second = await receive(`r2@${domain}`, old(28));
    const recent = await receive(`r3@${domain}`);
    await setProgress({ cursor: first.id - 1 });

    expect(await backfillClaudeReceipts(env, Date.now(), 2)).toBe(1);
    expect(await progress()).toMatchObject({ cursor: first.id + 1, caughtUp: false, recorded: 1 });
    expect(await backfillClaudeReceipts(env, Date.now(), 2)).toBe(1);
    // 碰到 1 小时内的行即停：游标不越过它，留给最近窗口采集
    expect(await progress()).toMatchObject({ cursor: second.id, caughtUp: true, recorded: 2 });
    const before = await progress();
    expect(await backfillClaudeReceipts(env, Date.now(), 2)).toBe(0);
    expect(await progress()).toEqual(before);
    expect([...(await receiptsOf([first.id, second.id, recent.id])).keys()].sort((a, b) => a - b)).toEqual([first.id, second.id]);

    // 两小时后（定时任务中断、最近窗口没采到）由回填补上
    await backfillClaudeReceipts(env, Date.now() + 2 * HOUR, 2);
    expect((await receiptsOf([recent.id])).get(recent.id)).toMatchObject({ amountCents: 10_000 });
    expect((await progress()).cursor).toBeGreaterThanOrEqual(recent.id);
  });

  it('回填追上后只读到窗口内的第一行就停：不重扫最近 1 小时，也不越过它先处理 id 更大的旧行', async () => {
    const domain = domainOf();
    const old = (days: number) => ({ createdAt: new Date(Date.now() - days * DAY) });
    const first = await receive(`o1@${domain}`, old(3));
    const recent = await receive(`w@${domain}`);
    // id 更大、时间却更早的行（时钟偏差或补写）：游标停在窗口内的行之前，不能先越过去，否则窗口内的行再也回填不到
    const later = await receive(`o2@${domain}`, old(2));
    for (let i = 0; i < 30; i++) await receive(`n${i}@${domain}`, { subject: 'Welcome to Claude' });
    await setProgress({ cursor: first.id - 1 });

    const statements: { sql: string; params: unknown[] }[] = [];
    const traced = new Proxy(env.db, { get(target, property) {
      if (property === 'prepare') return (query: string) => {
        const statement = target.prepare(query);
        return new Proxy(statement, { get(stmt, key) {
          if (key === 'bind') return (...params: unknown[]) => { statements.push({ sql: query, params }); return stmt.bind(...params); };
          const value = Reflect.get(stmt, key);
          return typeof value === 'function' ? value.bind(stmt) : value;
        } });
      };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const tracedEnv = { ...env, db: traced } as typeof env;

    expect(await backfillClaudeReceipts(tracedEnv)).toBe(1);
    expect(await progress()).toMatchObject({ cursor: first.id, caughtUp: true });
    expect([...(await receiptsOf([first.id, recent.id, later.id])).keys()]).toEqual([first.id]);

    // 追上后再跑一轮：扫描只读到窗口内的第一行，不把最近 1 小时的 30 多行再读一遍
    statements.length = 0;
    expect(await backfillClaudeReceipts(tracedEnv)).toBe(0);
    const scan = statements.find((statement) => statement.sql === RECEIPT_BACKFILL_SCAN_SQL)!;
    const replay = await env.db.prepare(scan.sql).bind(...scan.params).all();
    expect(replay.results).toEqual([]);
    expect(replay.meta.rows_read).toBeLessThan(10);
    expect(await progress()).toMatchObject({ cursor: first.id, caughtUp: true });

    // 两小时后窗口内的行与 id 更大的旧行一并补上
    await backfillClaudeReceipts(env, Date.now() + 2 * HOUR);
    expect([...(await receiptsOf([first.id, recent.id, later.id])).keys()].sort((a, b) => a - b)).toEqual([first.id, recent.id, later.id]);
  });

  it('D1 正文里找不到金额且全文在 R2 时读全文；只有 HTML 时用转换出的文本', async () => {
    const domain = domainOf();
    await env.r2.put('body/receipt-text.json', JSON.stringify({ text: SAMPLE, html: '' }));
    await env.r2.put('body/receipt-html.json', JSON.stringify({ text: '', html: '<p>Receipt from Anthropic, PBC</p><p>Amount paid <b>$200.00</b></p>' }));
    const text = await receive(`text@${domain}`, { bodyText: 'Receipt from Anthropic', bodyR2Key: 'body/receipt-text.json' });
    const html = await receive(`html@${domain}`, { bodyText: '', bodyR2Key: 'body/receipt-html.json' });
    const missing = await receive(`missing@${domain}`, { bodyText: 'Paid with - 5555', bodyR2Key: 'body/receipt-missing.json' });
    await harvestRecentClaudeReceipts(env);
    const recorded = await receiptsOf([text.id, html.id, missing.id]);
    expect(recorded.get(text.id)).toMatchObject({ amountCents: 10_000, cardLast4: '4242' });
    expect(recorded.get(html.id)).toMatchObject({ amountCents: 20_000, currency: 'USD' });
    // R2 对象缺失时按 D1 正文记录，不卡住
    expect(recorded.get(missing.id)).toMatchObject({ amountCents: null, cardLast4: '5555' });

    // 已记录的收据不再取回、不再读 R2
    let reads = 0;
    const r2 = new Proxy(env.r2, { get(target, property) {
      if (property === 'get') return (key: string) => { reads++; return target.get(key); };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(await harvestRecentClaudeReceipts({ ...env, r2 } as typeof env)).toBe(0);
    expect(reads).toBe(0);
  });

  it('永久删除与释放并清空历史：删除前同一批次留存收据（SQL 解析金额与卡尾号），已记录的保持原记录', async () => {
    const domain = domainOf();
    const trashed = await receive(`trash@${domain}`, { deletedAt: new Date(), createdAt: new Date(Date.now() - 5 * HOUR),
      bodyText: 'Receipt from Anthropic, PBC $1,234.50 Paid on May 3 with - 9876 Total $1,234.50 Amount paid $1,234.50 Download' });
    const noCard = await receive(`nocard@${domain}`, { deletedAt: new Date(), bodyText: LEGACY.replace(' with Visa - 1234', '') });
    const untrusted = await receive(`fail@${domain}`, { deletedAt: new Date(), auth: signedBy(INVOICE, { dkim: 'fail' }) });
    const euro = await receive(`euro@${domain}`, { deletedAt: new Date(), bodyText: 'Amount paid €18.00 with - 4321' });
    await harvestRecentClaudeReceipts(env);
    expect((await receiptsOf([euro.id])).get(euro.id)).toMatchObject({ currency: 'EUR' });
    await env.db.prepare('DELETE FROM claude_receipts WHERE message_id IN (?, ?, ?)').bind(trashed.id, noCard.id, untrusted.id).run();

    const ids = [trashed.id, noCard.id, untrusted.id, euro.id];
    expect(await purgeMatchingMessages(env, inArray(messages.id, ids))).toBe(4);
    expect(await db.select().from(messages).where(inArray(messages.id, ids)).all()).toEqual([]);

    const owner = (await db.insert(users).values({ username: `receipts-owner-${sequence}`, role: 'admin', passwordHash: 'x', authVersionMigrated: true }).returning().get())!;
    const box = (await db.insert(mailboxes).values({ userId: owner.id, domain, address: `kept@${domain}` }).returning().get())!;
    const kept = await receive(`kept@${domain}`, { createdAt: new Date(Date.now() - 5 * HOUR), bodyText: 'Receipt from Anthropic, PBC $200.00 with - 1111' });
    expect((await releaseMailbox(env, owner.id, box.id, true, true)).deletedMessages).toBe(1);

    const recorded = await receiptsOf([...ids, kept.id]);
    expect(recorded.get(trashed.id)).toMatchObject({ address: `trash@${domain}`, amountCents: 123_450, currency: 'USD', cardLast4: '9876',
      receivedAt: trashed.createdAt });
    expect(recorded.get(noCard.id)).toMatchObject({ amountCents: 20_000, cardLast4: null });
    expect(recorded.has(untrusted.id)).toBe(false);
    expect(recorded.get(euro.id)).toMatchObject({ amountCents: 1800, currency: 'EUR', cardLast4: '4321' });
    expect(recorded.get(kept.id)).toMatchObject({ amountCents: 20_000, cardLast4: '1111' });
  });

  it('定时任务里收据步骤失败只记日志，其他步骤照常执行', async () => {
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((line: unknown) => { logs.push(String(line)); });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await env.db.prepare('ALTER TABLE claude_receipts RENAME TO claude_receipts_off').run();
    try {
      await runScheduled(env, false);
    } finally {
      await env.db.prepare('ALTER TABLE claude_receipts_off RENAME TO claude_receipts').run();
    }
    const summary = JSON.parse(logs.find((line) => line.includes('"event":"scheduled"'))!) as { steps: { step: string; failed?: true }[] };
    const failed = summary.steps.filter((entry) => entry.failed).map((entry) => entry.step);
    expect(failed).toEqual(expect.arrayContaining(['claude_receipts.harvest']));
    expect(failed.every((name) => name.startsWith('claude_receipts.'))).toBe(true);
    expect(summary.steps.map((entry) => entry.step)).toEqual(expect.arrayContaining(['claude_facts.harvest', 'storage.cleanup', 'webhooks.process']));
  });

  it('采集语句走 created_at、主键与 purge_token 索引，不全表扫描 messages', async () => {
    const window = await planOf(RECEIPT_WINDOW_SQL, 0, 50);
    expect(window).toMatch(/idx_messages_created_id/);
    expect(window).not.toMatch(/SCAN messages\b/);
    const scan = await planOf(RECEIPT_BACKFILL_SCAN_SQL, 0, 1000, Date.now() - HOUR);
    // 主扫描按主键限定在游标与窗口内第一行之间；找那一行的子查询是协程，读到即停
    expect(scan).toMatch(/SEARCH messages USING INTEGER PRIMARY KEY \(rowid>\? AND rowid<\?\)/);
    expect(scan).toMatch(/CO-ROUTINE stop \| CO-ROUTINE \(subquery-\d+\) \| SEARCH messages USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    // 只有收据按主键回表取正文
    expect(scan).toMatch(/SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\) LEFT-JOIN/);
    expect(scan).not.toMatch(/SCAN messages\b/);
    const purge = await planOf(RECEIPT_PURGE_SQL, 't');
    expect(purge).toMatch(/idx_messages_purge_token/);
    expect(purge).not.toMatch(/SCAN messages\b/);
    // 补全：收据按主键从游标往后取一批，只有缺字段的才按主键连原邮件
    const fill = await planOf(RECEIPT_FILL_SCAN_SQL, 0, 500);
    expect(fill).toMatch(/SEARCH claude_receipts USING INTEGER PRIMARY KEY \(rowid>\?\)/);
    expect(fill).toMatch(/SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\) LEFT-JOIN/);
    expect(fill).not.toMatch(/SCAN (claude_receipts|messages|m)\b/);
  });
});

describe('/v1/admin/claude 查询', () => {
  async function adminKey(): Promise<string> {
    await updateSettings(env, { api: { enabled: true } });
    const admin = (await db.insert(users).values({ username: `receipts-admin-${++sequence}`, role: 'admin', passwordHash: 'x', authVersionMigrated: true })
      .returning().get())!;
    return (await createApiKey(env, admin.id, { name: 'ops', scopes: ['mail.read', 'admin'], allowedIps: [], rateLimit: 600 })).key;
  }

  async function get<T>(key: string, path: string, status = 200): Promise<T> {
    const ctx = createExecutionContext();
    const response = await app.request(path, { headers: { Authorization: `Bearer ${key}` } }, env, ctx);
    await waitOnExecutionContext(ctx);
    const body = await response.json() as { data: T };
    expect(response.status, JSON.stringify(body)).toBe(status);
    return body.data;
  }

  async function fact(address: string, values: Partial<typeof claudeAddressFacts.$inferInsert> = {}) {
    await db.insert(claudeAddressFacts).values({ address, domain: address.split('@')[1]!, firstSeenAt: new Date(Date.now() - 10 * DAY), ...values });
  }

  it('domains：按请求顺序返回每个域名，没有事实的计数为 0，封号地址按封号时间排序', async () => {
    const key = await adminKey();
    const [a, b, empty] = [domainOf(), domainOf(), domainOf()];
    await fact(`x@${a}`, { paid: true });
    await fact(`y@${a}`, { paid: true, suspended: true, suspendedAt: new Date(Date.UTC(2026, 10, 10)) });
    await fact(`z@${a}`, { suspended: true, suspendedAt: new Date(Date.UTC(2026, 10, 2)) });
    await fact(`w@${b}`);
    const result = await get<ClaudeDomainFacts[]>(key, `/v1/admin/claude/domains?domains=${empty}, ${b.toUpperCase()},${a},${empty}`);
    expect(result).toEqual([
      { domain: empty, addresses: 0, paid: 0, suspended: 0, suspendedAddresses: [] },
      { domain: b, addresses: 1, paid: 0, suspended: 0, suspendedAddresses: [] },
      { domain: a, addresses: 3, paid: 2, suspended: 2, suspendedAddresses: [
        { address: `z@${a}`, suspendedAt: '2026-11-02T00:00:00.000Z' }, { address: `y@${a}`, suspendedAt: '2026-11-10T00:00:00.000Z' }] },
    ]);
    // 重复参数与逗号分隔等价（与其他 /v1/admin 查询一致），不丢后面的值
    expect(await get<ClaudeDomainFacts[]>(key, `/v1/admin/claude/domains?domains=${empty}&domains=${b.toUpperCase()}&domains=${a},${empty}`)).toEqual(result);
    const [fromRepeated] = await get<ClaudeAddressFacts[]>(key, `/v1/admin/claude/addresses?addresses=nobody@${empty}&addresses=w@${b}`).then((rows) => rows.slice(1));
    expect(fromRepeated?.address).toBe(`w@${b}`);
    expect((await get<unknown>(key, '/v1/admin/claude/domains', 400))).toBeUndefined();
    const tooMany = Array.from({ length: 201 }, (_, index) => `d${index}.test`).join(',');
    await get(key, `/v1/admin/claude/domains?domains=${tooMany}`, 400);
  });

  it('addresses：Anthropic 来信含回收站，登录链接单独计数；收据升序，tier 取最近一张能识别金额的；查不到的 known=false', async () => {
    const key = await adminKey();
    const domain = domainOf();
    const alice = `alice@${domain}`;
    const base = Date.now();
    const t = (days: number) => new Date(base - days * DAY);
    await receive(alice, { fromAddress: 'no-reply@email.claude.com', subject: 'Welcome to Claude. Let’s get you set up.', createdAt: t(9), bodyText: '' });
    await receive(alice, { fromAddress: 'no-reply-1@mail.anthropic.com', subject: 'Secure link to log in to Claude.ai | 2026-11-01', createdAt: t(8), bodyText: '' });
    await receive(alice, { fromAddress: 'no-reply-2@mail.anthropic.com', subject: 'Your secure link to Claude is here | 2026-11-02', createdAt: t(7),
      bodyText: '', deletedAt: new Date() });
    await receive(alice, { fromAddress: 'news@claude.com', subject: 'Product update', createdAt: t(6), bodyText: '' });
    await receive(alice, { fromAddress: 'no-reply@email.anthropic.com', subject: 'Your Max 20x plan is now Ultra', createdAt: t(1), bodyText: '' });
    // 不算 Anthropic 来信：相似域名、多个 @ 的畸形地址、外发与站内互投
    await receive(alice, { fromAddress: 'x@anthropic.com.evil.example', subject: 'Secure link to log in to Claude', bodyText: '' });
    await receive(alice, { fromAddress: 'x@evil.example@mail.anthropic.com', subject: 'Secure link to log in to Claude', bodyText: '' });
    await receive(alice, { fromAddress: 'x@notanthropic.com', subject: 'Secure link to log in to Claude', bodyText: '' });
    await receive(alice, { fromAddress: 'no-reply@mail.anthropic.com', direction: 'outbound', subject: 'x', bodyText: '' });
    await receive(alice, { fromAddress: 'no-reply@mail.anthropic.com', sendChannel: 'internal', subject: 'x', bodyText: '' });
    await fact(alice, { paid: true, firstSeenAt: t(9) });
    // 收据：5x、20x、最近一张金额识别不到
    const insertReceipt = (messageId: number, days: number, amountCents: number | null) => db.insert(claudeReceipts).values({
      messageId, address: alice, domain, receivedAt: t(days), subject: `Your receipt from Anthropic #${messageId}`, amountCents,
      currency: amountCents === null ? null : 'USD', cardLast4: amountCents === null ? null : '4242' });
    await insertReceipt(900_000_000 + sequence * 10 + 1, 5, 20_000);
    await insertReceipt(900_000_000 + sequence * 10 + 2, 30, 10_000);
    await insertReceipt(900_000_000 + sequence * 10 + 3, 2, null);

    const [first, unknown] = await get<ClaudeAddressFacts[]>(key, `/v1/admin/claude/addresses?addresses=${alice.toUpperCase()},nobody@${domain}`);
    expect(first).toMatchObject({ address: alice, domain, known: true, paid: true, suspended: false, suspendedAt: null,
      anthropicMails: 5, loginLinkMails: 2, lastAnthropicMailAt: t(1).toISOString(), firstSeenAt: t(30).toISOString(), tier: '20x' });
    expect(first!.receipts.map((receipt) => [receipt.amountCents, receipt.tier])).toEqual([[10_000, '5x'], [20_000, '20x'], [null, null]]);
    // 收据对应的邮件不存在（测试里直接写入的行）：messageId 为 null
    expect(first!.receipts.every((receipt) => receipt.messageId === null)).toBe(true);
    expect(unknown).toEqual({ address: `nobody@${domain}`, domain, known: false, firstSeenAt: null, paid: false, suspended: false, suspendedAt: null,
      anthropicMails: 0, lastAnthropicMailAt: null, loginLinkMails: 0, receipts: [], tier: null });
  });

  it('addresses：邮件还在时带 messageId，永久删除后收据仍在、messageId 为 null；封号事实照常返回', async () => {
    const key = await adminKey();
    const domain = domainOf();
    const address = `bob@${domain}`;
    const mail = await receive(address);
    await harvestRecentClaudeReceipts(env);
    await fact(address, { paid: true, suspended: true, suspendedAt: new Date(Date.UTC(2026, 10, 12)) });
    const [live] = await get<ClaudeAddressFacts[]>(key, `/v1/admin/claude/addresses?addresses=${address}`);
    expect(live!.receipts).toEqual([{ messageId: mail.id, receivedAt: mail.createdAt.toISOString(), subject: mail.subject, amountCents: 10_000,
      currency: 'USD', tier: '5x', cardLast4: '4242' }]);
    expect(live).toMatchObject({ anthropicMails: 1, suspended: true, suspendedAt: '2026-11-12T00:00:00.000Z', tier: '5x' });

    await purgeMatchingMessages(env, sql`${messages.id} = ${mail.id}`);
    const [after] = await get<ClaudeAddressFacts[]>(key, `/v1/admin/claude/addresses?addresses=${address}`);
    expect(after).toMatchObject({ known: true, anthropicMails: 0, lastAnthropicMailAt: null, tier: '5x' });
    expect(after!.receipts).toEqual([{ ...live!.receipts[0], messageId: null }]);
  });

  it('domains 与 addresses 的 paid 同一口径：事实表没标付费、甚至没有事实但有收据的地址也计入', async () => {
    const key = await adminKey();
    const domain = domainOf();
    await fact(`x@${domain}`, { paid: true });
    await fact(`y@${domain}`, { suspended: true, suspendedAt: new Date(Date.UTC(2026, 10, 3)) });
    await fact(`plain@${domain}`);
    const receipt = (address: string, offset: number) => db.insert(claudeReceipts).values({ messageId: 800_000_000 + sequence * 10 + offset,
      address, domain, receivedAt: new Date(Date.now() - offset * DAY), subject: 'Your receipt from Anthropic', amountCents: 10_000 });
    // y 两张收据只算一个地址；z 只有收据、没有事实
    await receipt(`y@${domain}`, 1);
    await receipt(`y@${domain}`, 2);
    await receipt(`z@${domain}`, 3);

    const [summary] = await get<ClaudeDomainFacts[]>(key, `/v1/admin/claude/domains?domains=${domain}`);
    expect(summary).toMatchObject({ addresses: 4, paid: 3, suspended: 1 });
    const views = await get<ClaudeAddressFacts[]>(key,
      `/v1/admin/claude/addresses?addresses=x@${domain},y@${domain},z@${domain},plain@${domain}`);
    expect(views.map((view) => [view.address.split('@')[0], view.known, view.paid]))
      .toEqual([['x', true, true], ['y', true, true], ['z', true, true], ['plain', true, false]]);
    expect(views.filter((view) => view.paid)).toHaveLength(summary!.paid);
    expect(views.filter((view) => view.suspended)).toHaveLength(summary!.suspended);
  });

  it('两个查询各一次 D1 batch，按索引读取，不全表扫描', async () => {
    // 每条预备的语句都进了同一次 batch：另发的单条查询会多出 prepare
    const calls = { prepared: 0, batches: [] as number[] };
    const counted = new Proxy(env.db, { get(target, property) {
      if (property === 'batch') return (statements: D1PreparedStatement[]) => { calls.batches.push(statements.length); return target.batch(statements); };
      if (property === 'prepare') return (query: string) => { calls.prepared++; return target.prepare(query); };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    await lookupClaudeDomains({ ...env, db: counted } as typeof env, ['a.test', 'b.test']);
    expect(calls).toEqual({ prepared: 2, batches: [2] });
    await lookupClaudeAddresses({ ...env, db: counted } as typeof env, ['x@a.test', 'y@b.test']);
    expect(calls).toEqual({ prepared: 5, batches: [2, 3] });

    const list = JSON.stringify(['x@a.test', 'y@b.test']);
    const stats = await planOf(CLAUDE_MAIL_STATS_SQL, list);
    expect(stats).toMatch(/SEARCH m USING INDEX idx_messages_\w+ \(address=\?/);
    expect(stats).not.toMatch(/SCAN m\b/);
    const receipts = await planOf(CLAUDE_RECEIPTS_LOOKUP_SQL, list);
    expect(receipts).toMatch(/idx_claude_receipts_address \(address=\?\)/);
    expect(receipts).toMatch(/SEARCH m USING INTEGER PRIMARY KEY \(rowid=\?\)/);
    expect(receipts).not.toMatch(/SCAN (r|m|claude_receipts)\b/);
    for (const query of [CLAUDE_DOMAIN_COUNTS_SQL, CLAUDE_DOMAIN_BANS_SQL]) {
      const plan = await planOf(query, JSON.stringify(['a.test']));
      expect(plan).toMatch(/idx_claude_facts_domain \(domain=\?\)/);
      expect(plan).not.toMatch(/SCAN claude_address_facts\b/);
    }
    // 付费数并入收据：claude_receipts 同样按 domain 索引读
    const counts = await planOf(CLAUDE_DOMAIN_COUNTS_SQL, JSON.stringify(['a.test']));
    expect(counts).toMatch(/idx_claude_receipts_domain \(domain=\?\)/);
    expect(counts).not.toMatch(/SCAN claude_receipts\b/);
    // 管理员 Key 之外的调用者由 admin/index.ts 统一拦下（这里只确认路由挂在其后）
    const ctx = createExecutionContext();
    const response = await app.request('/v1/admin/claude/domains?domains=a.test', {}, env, ctx);
    await waitOnExecutionContext(ctx);
    expect(response.status).toBe(401);
  });
});

describe('收据字段补全与币种', () => {
  /** 补全游标停在当前最后一张收据：之前用例留下的收据不参与本用例 */
  async function fillFromNow() {
    const last = await env.db.prepare('SELECT coalesce(max(id), 0) AS id FROM claude_receipts').first<{ id: number }>();
    await env.db.prepare('DELETE FROM settings WHERE key = ?').bind(RECEIPT_FILL_PROGRESS_KEY).run();
    await env.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind(RECEIPT_FILL_PROGRESS_KEY, JSON.stringify({ cursor: last!.id, recorded: 0, caughtUp: false, updatedAt: 0 })).run();
  }
  async function fillCursor(): Promise<number> {
    const row = await env.db.prepare('SELECT value FROM settings WHERE key = ?').bind(RECEIPT_FILL_PROGRESS_KEY).first<{ value: string }>();
    return (JSON.parse(row!.value) as ReceiptBackfillProgress).cursor;
  }
  const brokenR2 = () => ({ ...env, r2: new Proxy(env.r2, { get(target, property) {
    if (property === 'get') return async () => { throw new Error('R2 temporarily unavailable'); };
    const value = Reflect.get(target, property);
    return typeof value === 'function' ? value.bind(target) : value;
  } }) } as typeof env);

  it('D1 正文有金额但缺卡尾号、全文在 R2 时也读全文补上', async () => {
    const domain = domainOf();
    await env.r2.put('body/receipt-card.json', JSON.stringify({ text: SAMPLE, html: '' }));
    const mail = await receive(`card@${domain}`, { bodyText: 'Receipt from Anthropic, PBC $100.00 Paid on November 17, 2026',
      bodyR2Key: 'body/receipt-card.json' });
    await harvestRecentClaudeReceipts(env);
    expect((await receiptsOf([mail.id])).get(mail.id)).toMatchObject({ amountCents: 10_000, currency: 'USD', cardLast4: '4242' });
  });

  it('R2 暂时读不到：先按 D1 正文记录，补全读到全文前游标不越过这一行，之后补齐缺的字段', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const domain = domainOf();
    await fillFromNow();
    await env.r2.put('body/receipt-retry.json', JSON.stringify({ text: SAMPLE.replace('with - 4242', 'with - 7777'), html: '' }));
    const mail = await receive(`retry@${domain}`, { bodyText: 'Receipt from Anthropic, PBC $100.00 Paid on November 17, 2026',
      bodyR2Key: 'body/receipt-retry.json' });
    const before = await fillCursor();
    await harvestRecentClaudeReceipts(brokenR2());
    expect((await receiptsOf([mail.id])).get(mail.id)).toMatchObject({ amountCents: 10_000, cardLast4: null });

    expect(await fillIncompleteReceipts(brokenR2())).toBe(0);
    expect((await receiptsOf([mail.id])).get(mail.id)).toMatchObject({ cardLast4: null });
    expect(await fillCursor()).toBe(before);

    expect(await fillIncompleteReceipts(env)).toBe(1);
    expect((await receiptsOf([mail.id])).get(mail.id)).toMatchObject({ amountCents: 10_000, currency: 'USD', cardLast4: '7777' });
    expect(await fillCursor()).toBeGreaterThan(before);
    // 幂等：再跑一轮不再改写
    expect(await fillIncompleteReceipts(env)).toBe(0);
  });

  it('回填步骤补全已有的缺字段收据：只填空着的字段，原邮件已删除的直接越过', async () => {
    const domain = domainOf();
    await fillFromNow();
    // 回填游标已追上，本轮只做补全
    const lastMessage = await env.db.prepare('SELECT max(id) AS id FROM messages').first<{ id: number }>();
    await setProgress({ cursor: lastMessage!.id, caughtUp: true });
    await env.r2.put('body/receipt-legacy.json', JSON.stringify({ text: '', html: `<p>${SAMPLE}</p>` }));
    const plain = (address: string, extra: Partial<typeof messages.$inferInsert>) => db.insert(messages).values({ address, domain,
      direction: 'inbound', status: 'received', fromAddress: INVOICE, subject: 'Your receipt from Anthropic, PBC', ...extra }).returning().get();
    const inR2 = (await plain(`r2@${domain}`, { bodyText: 'Receipt from Anthropic', bodyR2Key: 'body/receipt-legacy.json' }))!;
    const inline = (await plain(`inline@${domain}`, { bodyText: '', bodyHtml: `<p>${SAMPLE.replace('with - 4242', 'with - 2222')}</p>` }))!;
    const gone = 700_000_000 + sequence;
    const record = (messageId: number, values: { amountCents: number | null; currency: string | null; cardLast4: string | null }) =>
      db.insert(claudeReceipts).values({ messageId, address: `x@${domain}`, domain, receivedAt: new Date(), subject: 'Your receipt', ...values });
    await record(inR2.id, { amountCents: 10_000, currency: 'USD', cardLast4: null });
    // 已有的卡尾号不被全文里的值覆盖
    await record(inline.id, { amountCents: null, currency: null, cardLast4: '1111' });
    await record(gone, { amountCents: null, currency: null, cardLast4: null });

    await backfillClaudeReceipts(env);
    const filled = await receiptsOf([inR2.id, inline.id, gone]);
    expect(filled.get(inR2.id)).toMatchObject({ amountCents: 10_000, currency: 'USD', cardLast4: '4242' });
    expect(filled.get(inline.id)).toMatchObject({ amountCents: 10_000, currency: 'USD', cardLast4: '1111' });
    expect(filled.get(gone)).toMatchObject({ amountCents: null, cardLast4: null });
    const last = await env.db.prepare('SELECT max(id) AS id FROM claude_receipts').first<{ id: number }>();
    expect(await fillCursor()).toBe(last!.id);
  });

  it('非美元收据不推断档位：单张收据与地址的档位都为 null', async () => {
    const domain = domainOf();
    const insert = (address: string, offset: number, amountCents: number, currency: string) => db.insert(claudeReceipts).values({
      messageId: 600_000_000 + sequence * 10 + offset, address, domain, receivedAt: new Date(Date.now() - (10 - offset) * DAY),
      subject: 'Your receipt from Anthropic', amountCents, currency, cardLast4: '4242' });
    await insert(`mixed@${domain}`, 1, 10_000, 'USD');
    await insert(`mixed@${domain}`, 2, 10_000, 'GBP');
    await insert(`euro@${domain}`, 3, 20_000, 'EUR');
    await insert(`usd@${domain}`, 4, 20_000, 'USD');
    const [mixed, euro, usd] = await lookupClaudeAddresses(env, [`mixed@${domain}`, `euro@${domain}`, `usd@${domain}`]);
    expect(mixed!.receipts.map((receipt) => [receipt.currency, receipt.tier])).toEqual([['USD', '5x'], ['GBP', null]]);
    // 最近一张能识别金额的是英镑收据
    expect(mixed!.tier).toBeNull();
    expect(euro).toMatchObject({ tier: null, receipts: [{ amountCents: 20_000, currency: 'EUR', tier: null }] });
    expect(usd).toMatchObject({ tier: '20x' });
  });
});

describe('收据补全遇到持续读不出的全文', () => {
  it('同一行连续失败两轮停住并记下次数，第三轮越过它，补全其后的行', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const domain = domainOf();
    const last = await env.db.prepare('SELECT coalesce(max(id), 0) AS id FROM claude_receipts').first<{ id: number }>();
    // 旧进度没有重试字段
    await env.db.prepare('DELETE FROM settings WHERE key = ?').bind(RECEIPT_FILL_PROGRESS_KEY).run();
    await env.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind(RECEIPT_FILL_PROGRESS_KEY, JSON.stringify({ cursor: last!.id, recorded: 0, caughtUp: false, updatedAt: 0 })).run();
    const fill = async () => {
      const row = await env.db.prepare('SELECT value FROM settings WHERE key = ?').bind(RECEIPT_FILL_PROGRESS_KEY).first<{ value: string }>();
      return JSON.parse(row!.value) as ReceiptFillProgress;
    };
    await env.r2.put('body/receipt-corrupt.json', '{not json');
    await env.r2.put('body/receipt-after.json', JSON.stringify({ text: SAMPLE.replace('with - 4242', 'with - 3333'), html: '' }));
    const plain = (address: string, bodyR2Key: string) => db.insert(messages).values({ address, domain, direction: 'inbound', status: 'received',
      fromAddress: INVOICE, subject: 'Your receipt from Anthropic, PBC', bodyText: 'Receipt from Anthropic', bodyR2Key }).returning().get();
    const corrupt = (await plain(`corrupt@${domain}`, 'body/receipt-corrupt.json'))!;
    const after = (await plain(`after@${domain}`, 'body/receipt-after.json'))!;
    const record = (messageId: number) => db.insert(claudeReceipts).values({ messageId, address: `x@${domain}`, domain, receivedAt: new Date(),
      subject: 'Your receipt', amountCents: 10_000, currency: 'USD', cardLast4: null }).returning({ id: claudeReceipts.id }).get();
    const corruptRow = (await record(corrupt.id))!;
    await record(after.id);

    for (const round of [1, 2]) {
      expect(await fillIncompleteReceipts(env)).toBe(0);
      expect(await fill()).toMatchObject({ cursor: last!.id, retryId: corruptRow.id, retries: round });
      expect((await receiptsOf([after.id])).get(after.id)).toMatchObject({ cardLast4: null });
    }
    expect(await fillIncompleteReceipts(env)).toBe(1);
    expect((await receiptsOf([corrupt.id, after.id])).get(after.id)).toMatchObject({ cardLast4: '3333' });
    expect((await receiptsOf([corrupt.id])).get(corrupt.id)).toMatchObject({ cardLast4: null });
    const progress = await fill();
    expect(progress.cursor).toBeGreaterThan(corruptRow.id);
    expect(progress).toMatchObject({ retryId: 0, retries: 0 });
  });
});

describe('补全有自己的 R2 额度', () => {
  it('回填把本轮 R2 额度用满（历史预览里没有卡尾号）时，补全仍能读全文推进', async () => {
    const domain = domainOf();
    const last = await env.db.prepare('SELECT coalesce(max(id), 0) AS id FROM claude_receipts').first<{ id: number }>();
    await env.db.prepare('DELETE FROM settings WHERE key = ?').bind(RECEIPT_FILL_PROGRESS_KEY).run();
    await env.db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)')
      .bind(RECEIPT_FILL_PROGRESS_KEY, JSON.stringify({ cursor: last!.id, recorded: 0, caughtUp: false, updatedAt: 0 })).run();
    // 待补全的收据：原邮件没有认证结果（回填不采），全文在 R2
    await env.r2.put('body/receipt-own-budget.json', JSON.stringify({ text: SAMPLE.replace('with - 4242', 'with - 5151'), html: '' }));
    const source = (await db.insert(messages).values({ address: `own@${domain}`, domain, direction: 'inbound', status: 'received',
      fromAddress: INVOICE, subject: 'Your receipt from Anthropic, PBC', bodyText: 'Receipt from Anthropic',
      bodyR2Key: 'body/receipt-own-budget.json' }).returning().get())!;
    await db.insert(claudeReceipts).values({ messageId: source.id, address: `own@${domain}`, domain, receivedAt: new Date(),
      subject: 'Your receipt', amountCents: 10_000, currency: 'USD', cardLast4: null });

    // 回填待采的历史收据比单轮 R2 额度多：每封的预览都缺卡尾号，都要读全文
    await env.r2.put('body/receipt-backfill.json', JSON.stringify({ text: SAMPLE, html: '' }));
    const old = new Date(Date.now() - 2 * HOUR);
    const backlog = [];
    for (let i = 0; i < 12; i++) {
      backlog.push(await receive(`backlog${i}@${domain}`, { createdAt: old, bodyText: 'Receipt from Anthropic, PBC $100.00 Paid on November 17, 2026',
        bodyR2Key: 'body/receipt-backfill.json' }));
    }
    await setProgress({ cursor: backlog[0]!.id - 1 });

    await backfillClaudeReceipts(env);
    const recorded = await receiptsOf(backlog.map((mail) => mail.id));
    // 回填照旧受额度限制，没采完的留给下一轮
    expect(recorded.size).toBeGreaterThan(0);
    expect(recorded.size).toBeLessThan(backlog.length);
    expect((await receiptsOf([source.id])).get(source.id)).toMatchObject({ cardLast4: '5151' });
  });
});
