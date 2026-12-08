import { htmlToText } from '../lib/text.js';
import type { Env } from '../types.js';
import { CLAUDE_AUTHENTIC, CLAUDE_OFFICIAL_SENDER, CLAUDE_RECEIPT_SUBJECT } from './claude-facts.js';
import { readMailBody } from './mail-body.js';

/**
 * Anthropic 收据（claude_receipts）：从官方收据来信（主题 `Your receipt from Anthropic…`）解析金额、币种与扣款卡尾号，
 * 供 /v1/admin/claude/addresses 返回收据与 Max 档位。不随邮件删除，同一封邮件只记一次（message_id 唯一，重复采集幂等）。
 *
 * 三条采集路径：
 * - 5 分钟定时任务采最近 1 小时尚未记录的收据（harvestRecentClaudeReceipts），新收据尽快可查；
 * - 同一定时任务按 id 游标分批回填（backfillClaudeReceipts），只扫 1 小时之前的行，追上后继续跟随新行，
 *   定时任务中断超过 1 小时的漏网之鱼也由它补上；
 * - 永久删除前与删除同一个 batch 用纯 SQL 采集（harvestReceiptsPurgeStatement），邮件删掉后收据仍在。
 * 已记录但缺金额或卡尾号、原邮件仍在的收据，由回填之后的补全（fillIncompleteReceipts）按 claude_receipts.id 游标读全文补齐。
 */

/**
 * 0028 迁移（messages.auth）上线的时间：此前收到的邮件都没有认证结果，PR #27 首次部署后曾回滚，
 * 修复版本约 15:56Z 才稳定上线，取 16:00Z 覆盖这段旧版本收信的时间。
 */
export const RECEIPT_LEGACY_AUTH_CUTOFF_MS = Date.UTC(2026, 10, 17, 16);

/**
 * 信任口径与 claude_address_facts 一致：有认证结果的信要求 DKIM 对齐且收件地址在 To 头里；
 * 截止时间之前没有认证结果的历史收据按当时的口径（官方发件域精确白名单 + 主题）接受，与当时归纳的地址事实一致；
 * 截止时间之后仍没有认证结果的不采。
 */
const TRUSTED = `(${CLAUDE_AUTHENTIC} OR (auth IS NULL AND created_at < ${RECEIPT_LEGACY_AUTH_CUTOFF_MS}))`;
/** 可以作为收据采集的来信（未加 messages 别名，列名直接引用） */
const RECEIPT_SQL = `(direction = 'inbound' AND send_channel <> 'internal' AND ${CLAUDE_RECEIPT_SUBJECT}
  AND ${CLAUDE_OFFICIAL_SENDER} AND ${TRUSTED})`;
const NOT_RECORDED = 'NOT EXISTS (SELECT 1 FROM claude_receipts r WHERE r.message_id = messages.id)';

/** 定时任务每轮只采最近这段时间的收据；更早的由游标回填负责 */
const RECEIPT_WINDOW_MS = 60 * 60_000;
/** 最近窗口单轮最多处理的收据数 */
const WINDOW_LIMIT = 50;
/** 回填单轮按 id 检查的行数与最多记录的收据数 */
const RECEIPT_BACKFILL_SCAN_ROWS = 1000;
const BACKFILL_MAX_RECEIPTS = 200;
/**
 * 单轮最多读 R2 全文的次数与时长（正文里缺金额或卡尾号、且全文在 R2 时才读）；超出的收据留给下一轮。
 * 采集、回填与补全各用一份：历史行的预览里多半没有卡尾号，回填会把额度用满，补全共用就永远轮不到
 */
const R2_READS_PER_RUN = 10;
const R2_TIME_PER_RUN_MS = 10_000;

/** 补全单轮按 id 检查的收据行数与最多改写的行数 */
const FILL_SCAN_ROWS = 500;
const FILL_MAX_ROWS = 50;
/** 同一行连续这么多轮读不出全文（对象损坏等持续性错误）就越过它，不让补全永久停在这一行 */
const FILL_MAX_READ_FAILURES = 3;

/** 进度行的 key：不在 SETTING_SCHEMAS 中，设置读取与管理接口都不会带出它 */
export const RECEIPT_BACKFILL_PROGRESS_KEY = 'maintenance.claude_receipts';
/** 补全进度：形状同回填进度，cursor 为已检查到的 claude_receipts.id，recorded 为累计补全的行数，另带重试计数 */
export const RECEIPT_FILL_PROGRESS_KEY = 'maintenance.claude_receipts_fill';

export interface ReceiptBackfillProgress {
  /** 已检查到的最大 id */
  cursor: number;
  /** 回填累计写入的收据数 */
  recorded: number;
  /** 游标已追到 1 小时前的最新行：历史收据已回填完，此后每轮只检查新行 */
  caughtUp: boolean;
  updatedAt: number;
}

export interface ReceiptFillProgress extends ReceiptBackfillProgress {
  /** 上一轮停在哪一行（读全文出错）与这一行已连续失败的轮数；没有停住时都为 0，旧进度缺这两个字段按 0 处理 */
  retryId: number;
  retries: number;
}

export interface ParsedReceipt {
  amountCents: number | null;
  currency: string | null;
  cardLast4: string | null;
}

const CURRENCIES: Record<string, string> = { $: 'USD', '€': 'EUR', '£': 'GBP' };
const MONEY = String.raw`([$€£])\s?(\d+(?:,\d{3})*)(?:\.(\d{2}))?(?!\d)`;
/** 先认实付金额，没有时取抬头金额 */
const AMOUNT_PATTERNS = [
  new RegExp(String.raw`Amount paid\s*:?\s*${MONEY}`, 'i'),
  new RegExp(String.raw`Receipt from Anthropic, PBC\s*${MONEY}`, 'i'),
];
/** `Paid on … with - 1234`，卡组织名可能出现在破折号前（`with Visa - 1234`） */
const CARD_PATTERN = /\bwith\s+(?:[A-Za-z][A-Za-z ]{0,20}\s)?-\s*(\d{4})(?!\d)/;

/** 从收据正文解析金额（最小货币单位，美元即美分）、币种与卡尾号；解析不到的为 null */
export function parseClaudeReceipt(text: string): ParsedReceipt {
  let amountCents: number | null = null;
  let currency: string | null = null;
  for (const pattern of AMOUNT_PATTERNS) {
    const match = pattern.exec(text);
    if (!match) continue;
    const cents = Number(match[2]!.replace(/,/g, '')) * 100 + Number(match[3] ?? '0');
    if (!Number.isSafeInteger(cents)) continue;
    amountCents = cents;
    currency = CURRENCIES[match[1]!] ?? null;
    break;
  }
  return { amountCents, currency, cardLast4: CARD_PATTERN.exec(text)?.[1] ?? null };
}

const complete = (parsed: ParsedReceipt) => parsed.amountCents !== null && parsed.cardLast4 !== null;

/** 合并两次解析，先给的优先：金额与币种成对取，卡尾号各自补 */
function mergeParsed(first: ParsedReceipt, second: ParsedReceipt): ParsedReceipt {
  const priced = first.amountCents !== null ? first : second;
  return { amountCents: priced.amountCents, currency: priced.currency, cardLast4: first.cardLast4 ?? second.cardLast4 };
}

/** 解析完整正文：纯文本缺的字段再从 HTML 转出的文本补 */
function parseFullBody(text: string, html: string): ParsedReceipt {
  const fromText = parseClaudeReceipt(text);
  return complete(fromText) || !html ? fromText : mergeParsed(fromText, parseClaudeReceipt(htmlToText(html)));
}

interface ReceiptRow {
  id: number;
  address: string;
  domain: string;
  created_at: number;
  subject: string;
  body_text: string;
  body_r2_key: string | null;
}

interface ReceiptRecord extends ParsedReceipt {
  messageId: number;
  address: string;
  domain: string;
  receivedAt: number;
  subject: string;
}

/** 本轮剩余的 R2 读取次数与截止时间 */
interface Budget { r2: number; until: number }

const newBudget = (): Budget => ({ r2: R2_READS_PER_RUN, until: Date.now() + R2_TIME_PER_RUN_MS });

const budgetLeft = (budget: Budget) => budget.r2 > 0 && Date.now() < budget.until;

/**
 * 解析一封收据：先看 D1 里的正文；缺金额或卡尾号、且全文在 R2 时读全文（纯文本，缺的再用 HTML 转出的文本补）。
 * R2 次数或时长用完返回 null（留给下一轮）；R2 读取出错时先按 D1 正文的解析结果记录，不卡住回填，
 * 缺的字段由补全步骤之后重读（它的游标只在读到全文后才越过这一行）。
 */
async function recordOf(env: Env, row: ReceiptRow, budget: Budget): Promise<ReceiptRecord | null> {
  let parsed = parseClaudeReceipt(row.body_text);
  if (!complete(parsed) && row.body_r2_key) {
    if (!budgetLeft(budget)) return null;
    budget.r2--;
    try {
      const full = await readMailBody(env, { bodyText: row.body_text, bodyHtml: '', bodyR2Key: row.body_r2_key });
      parsed = mergeParsed(parseFullBody(full.bodyText, full.bodyHtml), parsed);
    } catch (error) {
      console.error('收据全文读取失败，先按 D1 正文记录，缺的字段留给补全:', row.id, error);
    }
  }
  return { messageId: row.id, address: row.address, domain: row.domain, receivedAt: row.created_at, subject: row.subject, ...parsed };
}

/** 一条语句写入一批收据；已记录的邮件跳过 */
function insertStatement(env: Env, records: ReceiptRecord[]): D1PreparedStatement {
  return env.db.prepare(`INSERT INTO claude_receipts (message_id, address, domain, received_at, subject, amount_cents, currency, card_last4)
    SELECT json_extract(value, '$.messageId'), json_extract(value, '$.address'), json_extract(value, '$.domain'),
      json_extract(value, '$.receivedAt'), json_extract(value, '$.subject'), json_extract(value, '$.amountCents'),
      json_extract(value, '$.currency'), json_extract(value, '$.cardLast4')
    FROM json_each(?1) WHERE true
    ON CONFLICT (message_id) DO NOTHING`).bind(JSON.stringify(records));
}

/** 最近窗口内尚未记录的收据（导出供 EXPLAIN 回归）。?1 起始时间、?2 上限 */
export const RECEIPT_WINDOW_SQL = `SELECT id, address, domain, created_at, subject, body_text, body_r2_key
  FROM messages INDEXED BY idx_messages_created_id
  WHERE created_at >= ?1 AND ${RECEIPT_SQL} AND ${NOT_RECORDED}
  ORDER BY created_at, id LIMIT ?2`;

/** 采集最近 1 小时收到、尚未记录的收据，返回新记录数 */
export async function harvestRecentClaudeReceipts(env: Env, now = Date.now()): Promise<number> {
  const { results } = await env.db.prepare(RECEIPT_WINDOW_SQL).bind(now - RECEIPT_WINDOW_MS, WINDOW_LIMIT).all<ReceiptRow>();
  const budget = newBudget();
  const records: ReceiptRecord[] = [];
  for (const row of results) {
    const record = await recordOf(env, row, budget);
    if (record) records.push(record);
  }
  if (!records.length) return 0;
  return (await insertStatement(env, records).run()).meta.changes ?? 0;
}

/**
 * 游标之后按主键取一批（导出供 EXPLAIN 回归）。?1 游标 id、?2 批量、?3 窗口起点（now - RECEIPT_WINDOW_MS）
 * - stop：游标之后（同一批范围内）第一条落在窗口内的行。外层 LIMIT 1 让按主键顺序的子查询读到它就停，
 *   追上进度后每轮只读这一行，不把最近 1 小时的行重扫一遍；
 * - 只取 stop 之前的行：游标不越过窗口内的行，id 更大但时间更早的行（时钟偏差）留到它之后按顺序处理，不会漏；
 * - 先按主键判定每行是不是待记录的收据（只物化 id、时间与判定结果），只有收据再按主键取回正文等列。
 */
export const RECEIPT_BACKFILL_SCAN_SQL = `WITH stop AS (
    SELECT id FROM (SELECT id, created_at FROM messages WHERE id > ?1 ORDER BY id LIMIT ?2) WHERE created_at >= ?3 LIMIT 1),
  scanned AS MATERIALIZED (
    SELECT id, created_at, (${RECEIPT_SQL} AND ${NOT_RECORDED}) AS receipt FROM messages
    WHERE id > ?1 AND id < coalesce((SELECT id FROM stop), 9223372036854775807) AND created_at < ?3
    ORDER BY id LIMIT ?2)
  SELECT s.id, s.created_at, s.receipt, m.address, m.domain, m.subject, m.body_text, m.body_r2_key
  FROM scanned s LEFT JOIN messages m ON s.receipt AND m.id = s.id
  ORDER BY s.id`;

const EMPTY_PROGRESS: ReceiptBackfillProgress = { cursor: 0, recorded: 0, caughtUp: false, updatedAt: 0 };

/** 进度行缺失、损坏或游标不合法时从头开始 */
function parseProgress(raw: string | undefined): ReceiptBackfillProgress {
  try {
    const value = JSON.parse(raw ?? '{}') as Partial<ReceiptBackfillProgress>;
    return Number.isSafeInteger(value.cursor) && value.cursor! >= 0 ? { ...EMPTY_PROGRESS, ...value } : EMPTY_PROGRESS;
  } catch {
    return EMPTY_PROGRESS;
  }
}

/**
 * 历史回填一批（每 5 分钟的定时任务调用），返回本轮新记录的收据数；之后用补全自己的 R2 额度补全缺字段的收据。
 * 只检查创建满 1 小时的行（更新的由最近窗口采集负责）；碰到更新的行或取不满一批即 caughtUp，之后每轮从游标继续检查新行。
 * D1 往返：读进度 1 次、取行 1 次、写收据与进度 1 次（同一事务），补全另见 fillIncompleteReceipts。
 */
export async function backfillClaudeReceipts(env: Env, now = Date.now(), scanRows = RECEIPT_BACKFILL_SCAN_ROWS): Promise<number> {
  const inserted = await backfillBatch(env, now, scanRows, newBudget());
  await fillIncompleteReceipts(env, now);
  return inserted;
}

async function backfillBatch(env: Env, now: number, scanRows: number, budget: Budget): Promise<number> {
  const stored = await env.db.prepare('SELECT value FROM settings WHERE key = ?1')
    .bind(RECEIPT_BACKFILL_PROGRESS_KEY).first<{ value: string }>();
  const progress = parseProgress(stored?.value);
  const { results } = await env.db.prepare(RECEIPT_BACKFILL_SCAN_SQL).bind(progress.cursor, scanRows, now - RECEIPT_WINDOW_MS)
    .all<ReceiptRow & { receipt: number }>();

  const records: ReceiptRecord[] = [];
  let cursor = progress.cursor;
  // 取不满一批：游标之后要么已到最新一行，要么下一行就在窗口内
  let caughtUp = results.length < scanRows;
  for (const row of results) {
    if (row.receipt) {
      // 收据数或 R2 额度到上限：游标停在这一行之前，下一轮接着处理
      if (records.length >= BACKFILL_MAX_RECEIPTS) {
        caughtUp = false;
        break;
      }
      const record = await recordOf(env, row, budget);
      if (!record) {
        caughtUp = false;
        break;
      }
      records.push(record);
    }
    cursor = row.id;
  }

  if (!records.length && cursor === progress.cursor && caughtUp === progress.caughtUp) return 0;
  const statements: D1PreparedStatement[] = records.length ? [insertStatement(env, records)] : [];
  const next: ReceiptBackfillProgress = { cursor, caughtUp, recorded: progress.recorded + records.length, updatedAt: now };
  // 收据与进度同一事务提交；进度按读到的原值比较后写入，并发的另一轮已推进时不覆盖（收据写入本身幂等）
  statements.push(env.db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2)
    ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE settings.value IS ?3`)
    .bind(RECEIPT_BACKFILL_PROGRESS_KEY, JSON.stringify(next), stored?.value ?? null));
  const batch = await env.db.batch(statements);
  const inserted = records.length ? batch[0]?.meta.changes ?? 0 : 0;
  if (inserted || cursor !== progress.cursor) {
    console.log(JSON.stringify({ event: 'claude_receipts_backfill', cursor, inserted, caughtUp }));
  }
  return inserted;
}

/**
 * 补全扫描（导出供 EXPLAIN 回归）：游标之后按主键取一批收据，只有缺金额或卡尾号的才按主键连原邮件取正文；
 * 原邮件已删除的 source_id 为 null（补不了，直接越过）。?1 游标 id、?2 批量
 */
export const RECEIPT_FILL_SCAN_SQL = `WITH scanned AS MATERIALIZED (
    SELECT id, message_id, amount_cents, currency, card_last4 FROM claude_receipts WHERE id > ?1 ORDER BY id LIMIT ?2)
  SELECT s.id, s.amount_cents, s.currency, s.card_last4, m.id AS source_id, m.body_text, m.body_html, m.body_r2_key
  FROM scanned s LEFT JOIN messages m ON (s.amount_cents IS NULL OR s.card_last4 IS NULL) AND m.id = s.message_id
  ORDER BY s.id`;

interface FillRow {
  id: number;
  amount_cents: number | null;
  currency: string | null;
  card_last4: string | null;
  source_id: number | null;
  body_text: string | null;
  body_html: string | null;
  body_r2_key: string | null;
}

/** 旧进度没有重试字段、或字段不合法时按 0 处理 */
function parseFillProgress(raw: string | undefined): ReceiptFillProgress {
  const progress = parseProgress(raw) as Partial<ReceiptFillProgress> & ReceiptBackfillProgress;
  const count = (value: unknown) => (Number.isSafeInteger(value) && (value as number) > 0 ? value as number : 0);
  return { ...progress, retryId: count(progress.retryId), retries: count(progress.retries) };
}

/**
 * 补全已记录的收据：缺金额或卡尾号、原邮件仍在的，读完整正文（R2 或 D1 里的全文，含 HTML）重新解析，只填空着的字段，
 * 已有的值不改，幂等。按 claude_receipts.id 游标推进，每行读到全文后才越过它；R2 读取出错或额度用完就停，留给下一轮。
 * 同一行连续 FILL_MAX_READ_FAILURES 轮读取出错（对象损坏等）才放弃并越过它，计数记在进度里。
 * 返回本轮改写的行数。D1 往返：读进度 1 次、取行 1 次、写字段与进度 1 次（同一事务）。
 */
export async function fillIncompleteReceipts(env: Env, now = Date.now(), budget: Budget = newBudget()): Promise<number> {
  const stored = await env.db.prepare('SELECT value FROM settings WHERE key = ?1')
    .bind(RECEIPT_FILL_PROGRESS_KEY).first<{ value: string }>();
  const progress = parseFillProgress(stored?.value);
  const { results } = await env.db.prepare(RECEIPT_FILL_SCAN_SQL).bind(progress.cursor, FILL_SCAN_ROWS).all<FillRow>();

  const fills: (ParsedReceipt & { id: number })[] = [];
  let cursor = progress.cursor;
  // 本轮停在读取出错的行时记下它与连续失败的轮数；越过之后清零
  let retryId = 0;
  let retries = 0;
  for (const row of results) {
    if (row.source_id !== null) {
      if (fills.length >= FILL_MAX_ROWS) break;
      let full: { bodyText: string; bodyHtml: string };
      if (row.body_r2_key) {
        if (!budgetLeft(budget)) break;
        budget.r2--;
        try {
          full = await readMailBody(env, { bodyText: row.body_text ?? '', bodyHtml: '', bodyR2Key: row.body_r2_key });
        } catch (error) {
          const failures = progress.retryId === row.id ? progress.retries + 1 : 1;
          if (failures < FILL_MAX_READ_FAILURES) {
            console.error('收据全文读取失败，留给下一轮补全:', row.id, failures, error);
            retryId = row.id;
            retries = failures;
            break;
          }
          console.error('收据全文连续读取失败，放弃补全这一行:', row.id, failures, error);
          cursor = row.id;
          continue;
        }
      } else {
        full = { bodyText: row.body_text ?? '', bodyHtml: row.body_html ?? '' };
      }
      const current = { amountCents: row.amount_cents, currency: row.currency, cardLast4: row.card_last4 };
      const merged = mergeParsed(current, parseFullBody(full.bodyText, full.bodyHtml));
      if (merged.amountCents !== current.amountCents || merged.cardLast4 !== current.cardLast4) fills.push({ id: row.id, ...merged });
    }
    cursor = row.id;
  }

  // 游标没动但重试计数变了也要写回，否则持续出错的行每轮都从第 1 次算起
  if (cursor === progress.cursor && retryId === progress.retryId && retries === progress.retries) return 0;
  const next: ReceiptFillProgress = { cursor, recorded: progress.recorded + fills.length,
    caughtUp: results.length < FILL_SCAN_ROWS && cursor === (results.at(-1)?.id ?? cursor), updatedAt: now, retryId, retries };
  // 只填空着的字段（金额与币种成对）；进度按读到的原值比较后写入，并发的另一轮已推进时不覆盖（填字段本身幂等）
  const batch = await env.db.batch([
    ...fills.map((fill) => env.db.prepare(`UPDATE claude_receipts SET amount_cents = coalesce(amount_cents, ?2),
        currency = CASE WHEN amount_cents IS NULL THEN ?3 ELSE currency END, card_last4 = coalesce(card_last4, ?4) WHERE id = ?1`)
      .bind(fill.id, fill.amountCents, fill.currency, fill.cardLast4)),
    env.db.prepare(`INSERT INTO settings (key, value) VALUES (?1, ?2)
      ON CONFLICT (key) DO UPDATE SET value = excluded.value WHERE settings.value IS ?3`)
      .bind(RECEIPT_FILL_PROGRESS_KEY, JSON.stringify(next), stored?.value ?? null),
  ]);
  const filled = batch.slice(0, fills.length).reduce((sum, result) => sum + (result.meta.changes ?? 0), 0);
  if (filled) console.log(JSON.stringify({ event: 'claude_receipts_fill', cursor, filled }));
  return filled;
}

/**
 * 永久删除前采集即将删除的收据，与删除同一个 batch 提交（纯 SQL，口径同上）。
 * 金额取 `Amount paid $` 或 `Receipt from Anthropic, PBC $` 之后的数字，卡尾号取 `with - ` 之后的 4 位数字，解析不到的列留空；
 * 已由定时任务记录过的邮件保持原记录。
 */
const PURGE_AMOUNT = `CASE WHEN instr(body_text, 'Amount paid $') > 0 THEN substr(body_text, instr(body_text, 'Amount paid $') + 13, 20)
  WHEN instr(body_text, 'Receipt from Anthropic, PBC $') > 0 THEN substr(body_text, instr(body_text, 'Receipt from Anthropic, PBC $') + 29, 20) END`;
const PURGE_CARD = `CASE WHEN instr(body_text, 'with - ') > 0 THEN substr(body_text, instr(body_text, 'with - ') + 7, 5) END`;
export const RECEIPT_PURGE_SQL = `INSERT INTO claude_receipts (message_id, address, domain, received_at, subject, amount_cents, currency, card_last4)
  SELECT id, address, domain, created_at, subject,
    CASE WHEN amount GLOB '[0-9]*' THEN CAST(round(CAST(replace(amount, ',', '') AS REAL) * 100) AS INTEGER) END,
    CASE WHEN amount GLOB '[0-9]*' THEN 'USD' END,
    CASE WHEN card GLOB '[0-9][0-9][0-9][0-9]' OR card GLOB '[0-9][0-9][0-9][0-9][^0-9]' THEN substr(card, 1, 4) END
  FROM (SELECT id, address, domain, created_at, subject, ${PURGE_AMOUNT} AS amount, ${PURGE_CARD} AS card
    FROM messages INDEXED BY idx_messages_purge_token WHERE purge_token = ?1 AND ${RECEIPT_SQL})
  WHERE true
  ON CONFLICT (message_id) DO NOTHING`;

export function harvestReceiptsPurgeStatement(env: Env, token: string): D1PreparedStatement {
  return env.db.prepare(RECEIPT_PURGE_SQL).bind(token);
}
