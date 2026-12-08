import {
  MAX_ATTACHMENTS,
  MAX_ATTACHMENT_TOTAL_BYTES,
} from '@hpc-mail/shared';
import PostalMime, { type Address } from 'postal-mime';
import { and, eq, sql } from 'drizzle-orm';
import { createDb } from '../db/client.js';
import { attachments as attachmentsTable, messages } from '../db/schema.js';
import { inboundAuth, type AuthSource } from '../lib/auth-results.js';
import { d1Statement } from '../lib/d1.js';
import { getEmailDomain, getNameFromEmail, normalizeEmail } from '../lib/email-address.js';
import { sha256Hex } from '../lib/crypto.js';
import { runLimited } from '../lib/concurrency.js';
import { mailText } from '../lib/text.js';
import type { Env, ExecCtx } from '../types.js';
import { isAiModelConfigured } from './ai-provider.js';
import { codeScanBody, extractCodeByAi, extractCodeByRegex, wantsAiCode } from './code-extract.js';
import { extractVerificationLink } from './link-extract.js';
import {
  LEGACY_NOTIFY_KEYS,
  loadNotifyOwners,
  notifyOwnersFromRows,
  type NotifyOwner,
  type NotifyOwnerRawRow,
} from './notify-prefs.js';
import { bumpCounter, dayWindow } from './rate-counter.js';
import { getSettings } from './setting.js';
import { bodyBytes, D1_BODY_LIMIT, storeMailBody } from './mail-body.js';
import { forwardReceivedMail } from './forwarding.js';
import { HOSTED_AUTO_CLAIM_SQL, HOSTED_STATUS_SQL, NOTIFY_OWNER_IDS_SQL, hostedRejectReason } from './mailbox.js';
import { enqueueMailNotifications } from './notification-jobs.js';
import { consumeCanaryMail } from './ops-probe.js';
import { attachmentKey, attemptSuffix, bodyKey, getExt, putObject, sha256Hex16 } from './storage.js';
import { referencedSql } from './storage-cleanup.js';

/** 未认领 catch-all 转发必须按稳定主体限额，不能让随机 local-part 刷新额度。 */
const DAILY_AI_EXTRACT_LIMIT = 500;

const encoder = new TextEncoder();

/** 附件并行写 R2 的并发上限 */
const ATTACHMENT_UPLOAD_CONCURRENCY = 4;

/**
 * 不可信 MIME 的解析上限（postal-mime 缺省分别是 256 层、10000 段、10 层）。超过嵌套或分段上限时
 * 解析抛错，按解析失败落最小记录；内嵌 message/rfc822 超过层数只当附件保存。
 */
export const MIME_LIMITS = { maxNestingDepth: 32, maxPartCount: 500, maxRfc822NestingDepth: 3 };

/** 入站幂等键：收件地址 + Message-ID（截断到 998）+ 原文摘要。pending 自愈据此确认 R2 原文就是该行收下的那一封 */
export function inboundIngestKey(toAddress: string, sourceMessageId: string, rawDigest: string): Promise<string> {
  return sha256Hex(`${toAddress}\n${sourceMessageId.slice(0, 998)}\n${rawDigest}`);
}

interface ParsedAttachment {
  seq: number;
  content: Uint8Array;
  filename: string;
  mimeType: string;
  contentId: string;
  disposition: string;
  size: number;
}

const duplicateColumns = {
  id: messages.id,
  status: messages.status,
  errorDetail: messages.errorDetail,
  rawR2Key: messages.rawR2Key,
  bodyR2Key: messages.bodyR2Key,
  deletedAt: messages.deletedAt,
  notifyOwnerIds: messages.notifyOwnerIds,
};

/** 同一 ingestKey 已落库的那一行（合批读取时按原始列名映射，并发竞争时由 drizzle 重读） */
interface DuplicateRow {
  id: number;
  status: string;
  errorDetail: string;
  rawR2Key: string | null;
  bodyR2Key: string | null;
  deletedAt: unknown;
  notifyOwnerIds: number[] | null;
}

interface InboundLookup {
  /** 托管域名未生效或已停用时的拒收原因 */
  rejected: string | null;
  /** 收件域名是托管域名时，读到的那条记录的 id（落库时原子复核它仍在、未进入删除） */
  hostedId: number | null;
  duplicate: DuplicateRow | undefined;
  ownerIds: number[];
  ownerRows: NotifyOwnerRawRow[];
  legacyRows: { key: string; value: string }[];
}

/**
 * Ack 前唯一一次 D1 读：去重行、收信当时的归属人、归属人的状态与偏好、旧全局通知设置，
 * 合成一个 batch 往返。偏好行只在邮件完整落库后才解析。
 * 全部是原生 SQL、各自显式绑定：归属人子查询复用 NOTIFY_OWNER_IDS_SQL（?1 = 收件地址），
 * 不能与 drizzle 生成的匿名 ? 混在同一条语句里，否则新增条件会和 ?1 撞到同一槽位而静默绑错。
 * 托管域名的未认领地址在归属结算前认领给域名所有者（同一事务），暂停或删除中的托管域名拒收。
 */
async function lookupInbound(env: Env, ingestKey: string, address: string, domain: string): Promise<InboundLookup> {
  const [dup, , hosted, owners, ownerUserRows, legacy] = await env.db.batch([
    env.db.prepare(`SELECT id, status, error_detail, raw_r2_key, body_r2_key, deleted_at, notify_owner_ids
      FROM messages WHERE ingest_key = ?1`).bind(ingestKey),
    env.db.prepare(HOSTED_AUTO_CLAIM_SQL).bind(address, domain),
    env.db.prepare(HOSTED_STATUS_SQL).bind(address, domain),
    env.db.prepare(NOTIFY_OWNER_IDS_SQL).bind(address),
    env.db.prepare(`select "id", "status", "role", "notify_prefs" from "users" where "id" in (${NOTIFY_OWNER_IDS_SQL})`).bind(address),
    env.db.prepare(`SELECT key, value FROM settings WHERE key IN (${LEGACY_NOTIFY_KEYS.map((_, i) => `?${i + 1}`).join(', ')})`)
      .bind(...LEGACY_NOTIFY_KEYS),
  ]);
  const row = dup?.results[0] as {
    id: number; status: string; error_detail: string; raw_r2_key: string | null; body_r2_key: string | null;
    deleted_at: number | null; notify_owner_ids: string | null;
  } | undefined;
  const hostedRow = hosted?.results[0] as { id: number } | undefined;
  return {
    rejected: hostedRejectReason(hosted),
    hostedId: hostedRow ? Number(hostedRow.id) : null,
    duplicate: row && {
      id: Number(row.id), status: row.status, errorDetail: row.error_detail ?? '',
      rawR2Key: row.raw_r2_key, bodyR2Key: row.body_r2_key, deletedAt: row.deleted_at,
      notifyOwnerIds: row.notify_owner_ids === null ? null : JSON.parse(row.notify_owner_ids) as number[],
    },
    ownerIds: (owners?.results ?? []).map((item) => Number((item as { id: number }).id)),
    ownerRows: (ownerUserRows?.results ?? []) as NotifyOwnerRawRow[],
    legacyRows: (legacy?.results ?? []) as { key: string; value: string }[],
  };
}

/** 收件结果；抛错（触发 SMTP 重投）时为 error */
type InboundResult = 'new' | 'degraded' | 'parse_failed' | 'duplicate' | 'repair' | 'rejected';

/**
 * 每封入站结束时输出的一行结构化日志：只记收件域名、大小、计数与各段耗时，不含邮件内容与地址明文。
 * Workers 的 Date.now() 只在 I/O 完成时前进，解析、提码这类纯 CPU 段计为 0，ms 里有意义的是 I/O 段。
 */
interface InboundTrace {
  /** 当前所处步骤；抛错时说明断在哪一步 */
  stage: 'parse' | 'lookup' | 'store' | 'db' | 'attachments' | 'done';
  domain: string;
  rawSize: number;
  bodySize: number;
  attachments: number;
  attachmentBytes: number;
  attachmentsDropped: boolean;
  rawR2: boolean;
  bodyR2: boolean;
  messageId: number | null;
  /** 发件认证结果的来源（不含结果本身）：上线后据此确认 Cloudflare 确实附带了认证头 */
  auth: AuthSource;
  ms: Partial<Record<'parse' | 'lookup' | 'store' | 'db' | 'attachments' | 'total', number>>;
}

/** 收件链路入口：处理一封入站邮件，结束时（含抛错）输出一行 `event: 'inbound'` 日志 */
export async function handleInbound(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecCtx,
): Promise<void> {
  // 部署金丝雀只看 Cloudflare 已解析的信头：签名有效记 KV 后结束，普通来信不多任何 D1 往返
  if (await consumeCanaryMail(message, env)) return;
  const started = Date.now();
  const trace: InboundTrace = {
    stage: 'parse', domain: getEmailDomain(normalizeEmail(message.to)), rawSize: 0, bodySize: 0,
    attachments: 0, attachmentBytes: 0, attachmentsDropped: false, rawR2: false, bodyR2: false, messageId: null,
    auth: 'missing', ms: {},
  };
  let result: InboundResult | 'error' = 'error';
  let errorClass: string | undefined;
  try {
    result = await receiveInbound(message, env, ctx, trace);
    trace.stage = 'done';
  } catch (error) {
    errorClass = error instanceof Error ? error.name : typeof error;
    throw error;
  } finally {
    trace.ms.total = Date.now() - started;
    const { stage, ...fields } = trace;
    console.log(JSON.stringify({ event: 'inbound', result, ...(errorClass ? { stage, errorClass } : {}), ...fields }));
  }
}

/**
 * 本次尝试写入的对象里没被引用的登记清理（引用口径同 storage-cleanup）：落库被拒或失败、并发重复投递、
 * 附件上传期间邮件被永久删除。对象名带本次尝试的后缀，之后的投递与修复不会再写同名对象，登记后不会误删它们。
 */
function releaseStatement(env: Env, keys: (string | null)[]): D1PreparedStatement {
  return env.db.prepare(`INSERT OR IGNORE INTO storage_cleanup_jobs (r2_key)
    SELECT json_each.value FROM json_each(?1) WHERE NOT ${referencedSql('json_each.value')}`)
    .bind(JSON.stringify(keys.filter(Boolean)));
}

/** 失败路径的登记：尽力而为，D1 同样出错时只记日志（对象留在 R2），调用方照常抛出原错误 */
async function releaseAttempt(env: Env, keys: (string | null)[]): Promise<void> {
  try { await releaseStatement(env, keys).run(); }
  catch (error) { console.error('入站对象登记清理失败:', error); }
}

/**
 * 修复改写原文与正文指针之前，行上现有的对象（此前某次尝试写入的）登记清理；与改写同一事务，
 * 登记的是改写那一刻行上的对象名。清理时仍按引用复核。
 */
function replacedObjectsStatement(env: Env, messageId: number): D1PreparedStatement {
  return env.db.prepare(`INSERT OR IGNORE INTO storage_cleanup_jobs (r2_key)
    SELECT key FROM (SELECT raw_r2_key AS key FROM messages WHERE id = ?1 UNION ALL SELECT body_r2_key FROM messages WHERE id = ?1)
    WHERE key IS NOT NULL`).bind(messageId);
}

/**
 * 修复投递可以完成的行：pending，或刚被自愈放弃、标成说明含「保存失败」的 degraded。
 * finalState 的说明不含这几个字，已经完整的行不会被再完成一次。
 */
const REPAIRABLE_SQL = `(status = 'pending' OR (status = 'degraded' AND instr(error_detail, '保存失败') > 0))`;

type AttachmentRow = Omit<typeof attachmentsTable.$inferInsert, 'id' | 'messageId'>;

/**
 * 附件行一条语句写入（json_each 只占一个绑定参数），只在邮件仍在、还没有任何附件行时写入；
 * repairableOnly 时还要求行仍可由本次完成，与状态切换同进同退。
 * 对象名带尝试后缀，不能再靠 (message_id, r2_key) 唯一索引去重：并发的另一次投递先完成时附件行已在，
 * 本次的对象没被引用，同一事务登记清理；上传期间邮件被永久删除时也不留孤儿附件行。
 */
function insertAttachmentsStatement(env: Env, messageId: number, rows: AttachmentRow[], repairableOnly: boolean): D1PreparedStatement {
  return env.db.prepare(`INSERT INTO attachments (message_id, r2_key, filename, mime_type, size, content_id, disposition)
    SELECT ?1, json_extract(value, '$.r2Key'), json_extract(value, '$.filename'), json_extract(value, '$.mimeType'),
      json_extract(value, '$.size'), json_extract(value, '$.contentId'), json_extract(value, '$.disposition')
    FROM json_each(?2)
    WHERE EXISTS (SELECT 1 FROM messages WHERE id = ?1${repairableOnly ? ` AND ${REPAIRABLE_SQL}` : ''})
      AND NOT EXISTS (SELECT 1 FROM attachments WHERE message_id = ?1)`)
    .bind(messageId, JSON.stringify(rows));
}

/** 显示名里的 CR/LF 等控制字符换成空格：入库后会被回复、转发拿去当邮件头的显示名 */
function cleanDisplayName(value: string): string {
  return value.replace(/[\x00-\x1f\x7f\u2028\u2029]+/g, ' ').trim().slice(0, 512);
}

/**
 * 收件链路：解析 → 去重 + 归属人 + 偏好的 D1 batch（往返期间完成提码与摘要）→ 非重复时原文与正文并行写 R2（不带 HTML 的短文本只进 D1）
 * → 落库 → 附件落 R2 → waitUntil(邮箱转发、AI 兜底 + 通知队列)。原文/正文/附件未完整保存则 SMTP 重试。
 */
async function receiveInbound(
  message: ForwardableEmailMessage,
  env: Env,
  ctx: ExecCtx,
  trace: InboundTrace,
): Promise<InboundResult> {
  const parseStarted = Date.now();
  // 设置读取（isolate 内存缓存未命中时直读 D1）与原文缓冲、解析重叠，提码前才等待
  const settingsReady = getSettings(env);

  // 先缓冲原始 .eml（stream 只能读一次），解析与幂等摘要共用这一份字节。
  const rawBytes = new Uint8Array(await new Response(message.raw).arrayBuffer());
  trace.rawSize = rawBytes.byteLength;
  const rawDigest = await sha256Hex(rawBytes);

  // 解析失败降级为最小记录，不再 throw：抛出去会让 SMTP 一直重投直到超时退信，
  // 这封信一次都进不了库，管理员看不到任何痕迹。原文已在 R2，可下载排查
  let email: Awaited<ReturnType<typeof PostalMime.parse>>;
  let parseFailed = false;
  try {
    email = await PostalMime.parse(rawBytes, MIME_LIMITS);
  } catch (e) {
    console.error('MIME 解析失败，按最小记录落库:', e);
    parseFailed = true;
    email = {
      from: { address: '', name: '' },
      to: [],
      cc: [],
      bcc: [],
      subject: '(邮件解析失败)',
      text: '原始邮件无法解析，请下载 .eml 原文查看。',
      html: '',
      attachments: [],
      headers: [],
    } as unknown as Awaited<ReturnType<typeof PostalMime.parse>>;
  }
  trace.ms.parse = Date.now() - parseStarted;

  const toAddress = normalizeEmail(message.to);
  const domain = getEmailDomain(toAddress);
  const fromAddress = normalizeEmail(email.from?.address);
  const fromName = cleanDisplayName(email.from?.name || getNameFromEmail(fromAddress));
  // 只采信 Cloudflare 加在最上方的 Authentication-Results，纯字符串解析，不增加往返
  const { auth, source: authSource } = inboundAuth(email.headers ?? [], fromAddress);
  trace.auth = authSource;

  const mapAddrs = (list: Address[] | undefined): string[] =>
    [...new Set((list ?? []).flatMap(item => item.group ?? [item])
      .map(item => normalizeEmail(item.address)).filter(Boolean))].slice(0, 200);
  const toList = mapAddrs(email.to);
  const recipients = { to: toList.length ? toList : [toAddress], cc: mapAddrs(email.cc), bcc: mapAddrs(email.bcc) };
  const replyTo = mapAddrs(email.replyTo);

  const subject = (email.subject || '').slice(0, 2048);
  const text = email.text || '';
  const html = email.html || '';
  const sourceMessageId = (email.messageId || '').slice(0, 998);
  const sourceReferences = (email.references || '').slice(0, 4096);
  const ingestKey = await inboundIngestKey(toAddress, sourceMessageId, rawDigest);
  const db = createDb(env);
  const bodySize = bodyBytes(text, html);
  trace.bodySize = bodySize;

  // 去重读先发出，往返期间完成 CPU 部分；R2 写入等去重结果出来、确认不是重复投递之后才开始。
  trace.stage = 'lookup';
  const lookupStarted = Date.now();
  const lookupReady = lookupInbound(env, ingestKey, toAddress, domain).then((lookup) => {
    trace.ms.lookup = Date.now() - lookupStarted;
    return lookup;
  });
  // 下方 CPU 部分若抛错，lookupReady 的失败不能成为未处理的 rejection
  lookupReady.catch(() => {});

  // HTML → 纯文本只转换一次，提码、摘要、AI 兜底、通知与转发共用。
  const settings = await settingsReady;
  const body = mailText(text, html);
  // 纯文本段只是占位时，提码改看 HTML 转出的文本：正则先按原口径提，落空才转换；AI 兜底用同一份
  let codeBody = body.plain;
  // 同步正则提码 + 验证链接识别（同受「自动提取」开关控制）
  let code = '';
  let verificationLink = '';
  if (settings.code_extract.enabled) {
    code = extractCodeByRegex(subject, body.plain);
    if (!code) {
      codeBody = codeScanBody(text, html, body);
      if (codeBody !== body.plain) code = extractCodeByRegex(subject, codeBody);
    }
    verificationLink = extractVerificationLink({ subject, text, html, fromAddress });
  }
  const preview = body.preview();

  // 附件落 R2 前先算内容
  let attachmentBytes = 0;
  let attachmentsDropped = false;
  const parsedAttachments: ParsedAttachment[] = [];
  for (const [seq, att] of (email.attachments ?? []).entries()) {
    const raw = att.content as string | ArrayBuffer;
    const content = typeof raw === 'string' ? encoder.encode(raw) : new Uint8Array(raw);
    if (
      parsedAttachments.length >= MAX_ATTACHMENTS ||
      attachmentBytes + content.byteLength > MAX_ATTACHMENT_TOTAL_BYTES
    ) {
      attachmentsDropped = true;
      continue;
    }
    attachmentBytes += content.byteLength;
    parsedAttachments.push({
      seq,
      content,
      filename: att.filename || 'download',
      mimeType: att.mimeType || 'application/octet-stream',
      contentId: (att.contentId || '').replace(/^<|>$/g, ''),
      disposition: att.disposition === 'inline' ? 'inline' : 'attachment',
      size: content.byteLength,
    });
  }
  const attachmentsSize = parsedAttachments.reduce((sum, a) => sum + a.size, 0);
  const attachmentHashes = await Promise.all(parsedAttachments.map((att) => sha256Hex16(att.content)));
  Object.assign(trace, { attachments: parsedAttachments.length, attachmentBytes: attachmentsSize, attachmentsDropped });

  const lookup = await lookupReady;
  if (lookup.rejected) {
    message.setReject(lookup.rejected);
    return 'rejected';
  }
  let duplicate = lookup.duplicate;
  // 已删除或已完整的重复投递：在任何 R2 写入之前返回
  if (duplicate?.deletedAt || (duplicate && (duplicate.status === 'received' ||
    (duplicate.status === 'degraded' && !duplicate.errorDetail.includes('保存失败'))) && duplicate.rawR2Key &&
    (bodySize <= D1_BODY_LIMIT || duplicate.bodyR2Key))) return 'duplicate';

  // 接受 SMTP 投递前必须保存原文与完整正文；存储故障由 SMTP 重投恢复，不能接受丢失正文。
  // 两次写入并行；rawBytes 只作为实参直接传给 put，不被任何闭包捕获——否则会随 waitUntil
  // 后处理一直持有整封原始 .eml。
  // 对象名 = ingestKey + 本次尝试的后缀：没能被引用的对象登记清理后，重投与修复写的是新对象，清理不会删到它们。
  trace.stage = 'store';
  const storeStarted = Date.now();
  const attempt = attemptSuffix();
  const rawR2Key = `raw/${ingestKey}.${attempt}.eml`;
  const bodySeed = `${ingestKey}.${attempt}`;
  let stored: Awaited<ReturnType<typeof storeMailBody>>;
  try {
    [, stored] = await Promise.all([
      env.r2.put(rawR2Key, rawBytes, { httpMetadata: { contentType: 'message/rfc822' } }),
      storeMailBody(env, text, html, bodySeed, body),
    ]);
  } catch (error) {
    // 两次写入可能已成功一个
    await releaseAttempt(env, [rawR2Key, bodyKey(bodySeed)]);
    throw error;
  }
  const { bodyText, bodyHtml, bodyR2Key } = stored;
  trace.ms.store = Date.now() - storeStarted;
  Object.assign(trace, { rawR2: true, bodyR2: bodyR2Key !== null });

  const size = bodySize + attachmentsSize;
  const ownerIds = duplicate?.notifyOwnerIds ?? lookup.ownerIds;

  const finalState = {
    status: attachmentsDropped ? 'degraded' : 'received',
    errorDetail: attachmentsDropped ? '部分附件超过数量或总大小上限，请下载原始邮件查看' : '',
  };
  // 无附件的新邮件在插入时就已完整（原文/正文已落 R2），直接写最终状态，省掉 pending → 完整的回写；
  // 有附件时仍先写 pending，附件保存成功后再原子转为完整状态。
  const completeOnInsert = !duplicate && parsedAttachments.length === 0;

  // 消息落库：失败向上抛出触发 SMTP 重试，本次写入的原文与正文先登记清理。
  // 补投修复先单独提交字段回写（上传附件之前），附件失败时刚写入的原文/正文也已被这一行引用；
  // 被替换下来的旧对象同一事务登记清理。
  trace.stage = 'db';
  const dbStarted = Date.now();
  let inserted: { id: number } | undefined;
  if (duplicate) {
    try {
      await env.db.batch([replacedObjectsStatement(env, duplicate.id), d1Statement(env, db.update(messages)
        .set({ bodyText, bodyHtml, bodyR2Key, rawR2Key, replyTo, notifyOwnerIds: ownerIds }).where(eq(messages.id, duplicate.id)))]);
    } catch (error) {
      await releaseAttempt(env, [rawR2Key, bodyR2Key]);
      throw error;
    }
    inserted = { id: duplicate.id };
  } else try {
    const insert = d1Statement(env, db.insert(messages).values({
      direction: 'inbound',
      address: toAddress,
      domain,
      fromAddress,
      fromName,
      recipients,
      replyTo,
      notifyOwnerIds: ownerIds,
      subject,
      preview,
      bodyText,
      bodyHtml,
      bodyR2Key,
      rawR2Key,
      ingestKey,
      verificationCode: code,
      verificationLink,
      auth,
      messageId: sourceMessageId || null,
      inReplyTo: (email.inReplyTo || '').slice(0, 998) || null,
      references: sourceReferences,
      status: completeOnInsert ? finalState.status : 'pending',
      errorDetail: attachmentsDropped ? '部分附件超过数量或总大小上限，请下载原始邮件查看' : '',
      isRead: false,
      size,
      createdAt: new Date(),
    }).returning({ id: messages.id }));
    // 托管域名：插入与复核同一事务，前置读取的那条域名记录已不在或进入删除时撤回这一行、拒收，
    // 本次写入的原文与正文一并登记清理。否则删除流程可能已清空该域并删掉记录，晚到的这封信成了没人回收的孤儿
    const results = await env.db.batch(lookup.hostedId === null ? [insert] : [
      insert,
      env.db.prepare(`DELETE FROM messages WHERE ingest_key = ?1 AND NOT EXISTS (SELECT 1 FROM hosted_domains
        WHERE id = ?2 AND domain = ?3 AND status <> 'deleting') RETURNING id`).bind(ingestKey, lookup.hostedId, domain),
      releaseStatement(env, [rawR2Key, bodyR2Key]),
    ]);
    if (results[1]?.results.length) {
      message.setReject('收件域名已停用');
      return 'rejected';
    }
    const row = results[0]?.results[0] as { id: number } | undefined;
    inserted = row && { id: Number(row.id) };
  } catch (error) {
    // 并发重复投递：另一请求已成功落库。本次的对象名只属于本次尝试，没被引用的登记清理。
    const raced = await db
      .select(duplicateColumns)
      .from(messages)
      .where(eq(messages.ingestKey, ingestKey))
      .get();
    if (!raced || raced.status === 'received' || raced.status === 'degraded') {
      await releaseAttempt(env, [rawR2Key, bodyR2Key]);
      if (!raced) throw error;
      return 'duplicate';
    }
    duplicate = raced;
    inserted = { id: raced.id };
  }
  trace.ms.db = Date.now() - dbStarted;
  if (!inserted) throw new Error('入站邮件落库未返回 id');
  const messageId = inserted!.id;
  trace.messageId = messageId;

  // 附件上传 + 落库：失败保留 pending，下次原始邮件重投修复同一条记录。
  // R2 并行写（并发 4）；附件元数据与「pending → 完整」状态切换同一个 D1 事务往返。
  // 本次写入的对象里没被引用的（上传期间邮件被永久删除、并发的另一次投递先完成）同一事务登记清理。
  // 修复中的行可能刚被自愈放弃、标成说明含「保存失败」的 degraded，这样的行照样原子完成（REPAIRABLE_SQL）
  const pendingRecovery = !duplicate || duplicate.status === 'pending';
  const markComplete = () => d1Statement(env, db.update(messages).set(finalState).where(pendingRecovery
    ? and(eq(messages.id, messageId), sql.raw(REPAIRABLE_SQL))
    : eq(messages.id, messageId)).returning({ id: messages.id }));
  let completed: boolean;
  if (completeOnInsert && !duplicate) {
    completed = true;
  } else if (parsedAttachments.length) {
    trace.stage = 'attachments';
    const attachmentsStarted = Date.now();
    const rows: AttachmentRow[] = parsedAttachments.map((att, index) => ({
      r2Key: attachmentKey(messageId, att.seq, attachmentHashes[index]!, getExt(att.filename), attempt),
      filename: att.filename,
      mimeType: att.mimeType,
      size: att.size,
      contentId: att.contentId,
      disposition: att.disposition,
    }));
    const attemptKeys = [rawR2Key, bodyR2Key, ...rows.map((row) => row.r2Key)];
    try {
      await runLimited(rows.map((row, index) => ({ row, att: parsedAttachments[index]! })), ATTACHMENT_UPLOAD_CONCURRENCY,
        ({ row, att }) => putObject(env, row.r2Key, att.content, att.mimeType));
      // batch 是事务：附件行写入失败时状态切换一并回滚，邮件保持 pending
      const [, marked] = await env.db.batch([insertAttachmentsStatement(env, messageId, rows, pendingRecovery), markComplete(),
        releaseStatement(env, attemptKeys)]);
      completed = (marked?.results.length ?? 0) > 0;
    } catch (e) {
      console.error('附件入库失败:', e);
      // 只改仍是 pending 的行：并发的另一次投递或自愈可能已把它转为完整状态，不能退回 pending。
      // 本次已上传的附件没被引用，同一事务登记清理
      try {
        await env.db.batch([
          d1Statement(env, db.update(messages).set({ status: 'pending', errorDetail: '附件保存失败，等待投递重试恢复' })
            .where(and(eq(messages.id, messageId), eq(messages.status, 'pending')))),
          releaseStatement(env, attemptKeys),
        ]);
      } catch (updateError) { console.error('附件降级状态保存失败:', updateError); }
      throw e;
    }
    trace.ms.attachments = Date.now() - attachmentsStarted;
  } else {
    const [marked] = await env.db.batch([markComplete(), releaseStatement(env, [rawR2Key, bodyR2Key])]);
    completed = (marked?.results.length ?? 0) > 0;
  }
  // 并发修复只有将 pending 原子转为完整状态的一方执行转发与通知。
  if (!completed) return 'duplicate';
  // 旧完整消息补存原文时不重复转发；pending 消息从未进入后处理，恢复后正常通知。
  if (duplicate && duplicate.status !== 'pending') return 'repair';

  // 转发偏好来自收件时保存的 owner 快照：状态与偏好已随去重查询读出，转发、入队与即时投递共用；
  // 修复投递的快照里有当时不再是归属人的用户时补读一次。偏好读取失败不影响已经可靠落库的邮件。
  const resolvedOwners = new Set(lookup.ownerIds);
  const ownersReady = (async (): Promise<Map<number, NotifyOwner> | undefined> => {
    try {
      return ownerIds.every((id) => resolvedOwners.has(id))
        ? notifyOwnersFromRows(lookup.ownerRows, lookup.legacyRows)
        : await loadNotifyOwners(env, ownerIds);
    } catch (e) {
      console.error('通知偏好解析失败，跳过转发（邮件与归属快照已入库）:', e);
      return undefined;
    }
  })();

  ctx.waitUntil(ownersReady.then((owners) => forwardReceivedMail(env, {
    messageId, ownerIds,
    fromAddress, fromName, toAddress, domain, subject, text, html, replyTo,
    attachments: parsedAttachments, mailText: body,
  }, owners ?? new Map(), message))
    .catch(error => console.error('入站转发后处理失败:', error)));

  // 异步后处理：AI 兜底提码 + 按 owner 个人偏好的飞书/通用 webhook（各自 try/catch 隔离）
  ctx.waitUntil(
    (async () => {
      let finalCode = code;
      let codeSaved: Promise<void> | undefined;
      // 模型未配置、或邮件里没有验证码相关词时不外发、也不占每域额度
      if (!finalCode && settings.code_extract.enabled && settings.code_extract.aiEnabled
        && isAiModelConfigured(settings.ai_model) && wantsAiCode({ subject, text, html, plain: codeBody })) {
        try {
          const usage = await bumpCounter(env, 'ai-extract', domain, dayWindow(), 1);
          if (usage.count <= DAILY_AI_EXTRACT_LIMIT) {
            const aiCode = await extractCodeByAi(settings.ai_model, { subject, text, html, plain: codeBody });
            if (aiCode) {
              finalCode = aiCode;
              // 回写验证码与通知入队并行，各自失败互不影响
              codeSaved = Promise.resolve(db
                .update(messages)
                .set({ verificationCode: aiCode })
                .where(eq(messages.id, messageId)))
                .then(() => undefined, (e: unknown) => console.error('AI 提码失败:', e));
            }
          } else {
            console.warn(`域名 ${domain} 今日 AI 提码额度已用尽，跳过兜底识别`);
          }
        } catch (e) {
          console.error('AI 提码失败:', e);
        }
      }
      await Promise.all([codeSaved, enqueueMailNotifications(env, ctx, {
        ownerIds,
        owners: await ownersReady,
        message: { id: messageId, address: toAddress, fromAddress, fromName, subject,
          verificationCode: finalCode, verificationLink, preview, createdAt: new Date().toISOString() },
        text, html, mailText: body,
      })]);
    })(),
  );
  if (duplicate) return 'repair';
  if (parseFailed) return 'parse_failed';
  return attachmentsDropped ? 'degraded' : 'new';
}
