import {
  MAX_WEBHOOK_ENDPOINTS_PER_USER,
  WEBHOOK_BODY_MAX_CHARS,
  WEBHOOK_MAX_ATTEMPTS,
  WEBHOOK_TEST_EVENT_TYPE,
  type CreatedWebhookEndpoint,
  type CreateWebhookEndpointRequest,
  type MessageRecipients,
  type Page,
  type RecipientOutcome,
  type Role,
  type UpdateWebhookEndpointRequest,
  type WebhookDelivery,
  type WebhookDeliveryStatus,
  type WebhookEndpoint,
  type WebhookEventType,
  type WebhookTestResult,
} from '@hpc-mail/shared';
import { runLimited } from '../lib/concurrency.js';
import { bytesToHex } from '../lib/crypto.js';
import { getEmailDomain, normalizeEmail } from '../lib/email-address.js';
import { AppError } from '../lib/errors.js';
import { decodeCursor, toPage } from '../lib/pagination.js';
import { PREVIEW_LIMIT } from '../lib/text.js';
import type { Env, ExecCtx } from '../types.js';
import { resolveVerificationCode } from './code-extract.js';
import { getDomains, getSystemFromAddress } from './domain.js';
import { sendFeishuNotification } from './feishu.js';
import { NotificationDeliveryError, notificationRequest } from './notification-http.js';
import { readMailBody } from './mail-body.js';
import { getUserNotifyPrefs } from './notify-prefs.js';
import { sendPushDeerNotification } from './pushdeer.js';
import { svixHeaders, validateNotifyWebhookUrl } from './webhook-notify.js';

/** 发给某个用户的 Webhook v2 事件 */
export interface UserEvent {
  type: WebhookEventType;
  /** 去重键：同一用户同一事件只投递一次，如 `mail.sent:123`、`hosted_domain.activated:7:<checkedAt>` */
  key: string;
  /** 事件 data（请求体为 { id, type, timestamp, data }） */
  data: Record<string, unknown>;
  /** 事件涉及的本站地址与域名，用于端点的 addresses / domains 过滤 */
  address?: string;
  domain?: string;
}

/** 第 n 次尝试失败后到下一次尝试的间隔：首次 + 7 次重试共 8 次，跨度约一天半 */
const RETRY_DELAYS_MS = [60_000, 5 * 60_000, 30 * 60_000, 2 * 3_600_000, 5 * 3_600_000, 10 * 3_600_000, 10 * 3_600_000];
/**
 * processing 超过这么久仍未写回结果（Worker 被回收）：放回 pending 重试，接收端按 webhook-id 去重；
 * 已用满 WEBHOOK_MAX_ATTEMPTS 次（含手动重试的那一次）的直接记为失败，不再无限放回
 */
const PROCESSING_LEASE_MS = 2 * 60_000;
const SOURCE_GONE = '源邮件已永久删除，不再投递';
const ENDPOINT_GONE = '端点已停用或删除，不再投递';
const OWNER_DISABLED = '端点所属用户已停用，不再投递';
const ENDPOINT_CHANGED = '端点地址或订阅已修改，之前的投递不再发送';
const PAYLOAD_FAILED = '投递内容生成失败（读取邮件或正文出错）';
const LEASE_EXPIRED = '投递处理超时，结果未确认';
const USER_AGENT = 'HPC-Mail-Webhooks/1.0';

interface EndpointRow {
  id: number;
  user_id: number;
  url: string;
  description: string;
  secret: string;
  events: string;
  addresses: string;
  domains: string;
  include_body: number;
  status: 'active' | 'disabled';
  access_role: Role;
  disabled_reason: string;
  consecutive_failures: number;
  last_success_at: number | null;
  last_failure_at: number | null;
  created_at: number;
  updated_at: number;
}

interface DeliveryRow {
  id: number;
  endpoint_id: number;
  user_id: number;
  event_id: string;
  event_type: string;
  event_key: string;
  payload: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  next_attempt_at: number;
  last_attempt_at: number | null;
  last_error: string;
  last_http_status: number | null;
  created_at: number;
}

const iso = (value: number | null) => (value === null ? null : new Date(Number(value)).toISOString());

function toEndpoint(row: EndpointRow): WebhookEndpoint {
  return {
    id: Number(row.id), url: row.url, description: row.description,
    events: JSON.parse(row.events) as WebhookEventType[],
    addresses: JSON.parse(row.addresses) as string[], domains: JSON.parse(row.domains) as string[],
    includeBody: Boolean(row.include_body), status: row.status, disabledReason: row.disabled_reason,
    consecutiveFailures: Number(row.consecutive_failures),
    lastSuccessAt: iso(row.last_success_at), lastFailureAt: iso(row.last_failure_at),
    secretPrefix: row.secret.slice(0, 10), createdAt: iso(row.created_at)!, updatedAt: iso(row.updated_at)!,
  };
}

function toDelivery(row: DeliveryRow): WebhookDelivery {
  return {
    id: Number(row.id), endpointId: Number(row.endpoint_id), eventId: row.event_id, eventType: row.event_type as WebhookEventType,
    status: row.status, attempts: Number(row.attempts), maxAttempts: Math.max(WEBHOOK_MAX_ATTEMPTS, Number(row.attempts)),
    nextAttemptAt: row.status === 'pending' ? iso(row.next_attempt_at) : null, lastAttemptAt: iso(row.last_attempt_at),
    lastError: row.last_error, lastHttpStatus: row.last_http_status === null ? null : Number(row.last_http_status),
    createdAt: iso(row.created_at)!,
  };
}

function newSecret(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `whsec_${btoa(String.fromCharCode(...bytes))}`;
}

export function newEventId(): string {
  const bytes = new Uint8Array(12);
  crypto.getRandomValues(bytes);
  return `evt_${bytesToHex(bytes)}`;
}

/**
 * 端点 URL：必须 https、不带用户名密码、不是内网/保留地址/元数据地址（与通用 Webhook 同一规则），
 * 也不能指向本站：请求来源的主机、site_origin 与系统域名（含子域名）。
 */
export async function validateWebhookEndpointUrl(env: Env, raw: string, requestOrigin?: string): Promise<string> {
  const url = validateNotifyWebhookUrl(raw);
  if (!url) throw new AppError('validation_failed', 'Webhook 地址必须是 https 公网地址，不能是内网、保留或元数据地址，也不能带用户名密码');
  const host = url.hostname.replace(/\.$/, '').toLowerCase();
  const own = [requestOrigin, env.site_origin].flatMap((value) => {
    try { return value ? [new URL(value).hostname.toLowerCase()] : []; } catch { return []; }
  });
  const domains = await getDomains(env);
  if (own.includes(host) || domains.some((domain) => host === domain || host.endsWith(`.${domain}`))) {
    throw new AppError('validation_failed', 'Webhook 地址不能指向本站');
  }
  return url.toString();
}

// ———————————————————————— 端点管理 ————————————————————————

async function loadEndpoint(env: Env, userId: number, id: number): Promise<EndpointRow> {
  const row = await env.db.prepare('SELECT * FROM webhook_endpoints WHERE id = ? AND user_id = ?').bind(id, userId).first<EndpointRow>();
  if (!row) throw new AppError('not_found', 'Webhook 端点不存在');
  return row;
}

export async function listWebhookEndpoints(env: Env, userId: number): Promise<WebhookEndpoint[]> {
  const { results } = await env.db.prepare('SELECT * FROM webhook_endpoints WHERE user_id = ? ORDER BY id').bind(userId).all<EndpointRow>();
  return results.map(toEndpoint);
}

export async function getWebhookEndpoint(env: Env, userId: number, id: number): Promise<WebhookEndpoint> {
  return toEndpoint(await loadEndpoint(env, userId, id));
}

/** 写端点的凭据：requestOrigin 用来拦指向本站的地址；accessRole 是凭据的有效角色（存为端点的 access_role） */
export interface EndpointWriter {
  requestOrigin?: string;
  accessRole: Role;
}

export async function createWebhookEndpoint(env: Env, userId: number, req: CreateWebhookEndpointRequest, writer: EndpointWriter): Promise<CreatedWebhookEndpoint> {
  const url = await validateWebhookEndpointUrl(env, req.url, writer.requestOrigin);
  const secret = newSecret();
  const now = Date.now();
  const row = await env.db.prepare(`INSERT INTO webhook_endpoints
      (user_id, url, description, secret, events, addresses, domains, include_body, status, access_role, created_at, updated_at)
    SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?
    WHERE (SELECT COUNT(*) FROM webhook_endpoints WHERE user_id = ?) < ?
    RETURNING *`).bind(userId, url, req.description, secret, JSON.stringify(req.events), JSON.stringify(req.addresses),
    JSON.stringify(req.domains), req.includeBody ? 1 : 0, writer.accessRole, now, now, userId, MAX_WEBHOOK_ENDPOINTS_PER_USER).first<EndpointRow>();
  if (!row) throw new AppError('forbidden', `每个用户最多 ${MAX_WEBHOOK_ENDPOINTS_PER_USER} 个 Webhook 端点`);
  return { ...toEndpoint(row), secret };
}

/**
 * 修改端点。check 拿到修改后的订阅与是否带正文，在写入前校验（如 Key 另需 mail.read），不多一次读取；
 * access_role 记为这次写入的凭据的有效角色：端点能收到的邮件范围跟随最近一次写入它的凭据
 */
export async function updateWebhookEndpoint(
  env: Env, userId: number, id: number, req: UpdateWebhookEndpointRequest,
  writer: EndpointWriter & { check?: (next: { events: WebhookEventType[]; includeBody: boolean }) => void },
): Promise<WebhookEndpoint> {
  const current = await loadEndpoint(env, userId, id);
  writer.check?.({ events: req.events ?? JSON.parse(current.events) as WebhookEventType[], includeBody: req.includeBody ?? Boolean(current.include_body) });
  const sets: string[] = [];
  const values: unknown[] = [];
  const set = (column: string, value: unknown) => { sets.push(`${column} = ?`); values.push(value); };
  const url = req.url === undefined ? undefined : await validateWebhookEndpointUrl(env, req.url, writer.requestOrigin);
  if (url !== undefined) set('url', url);
  if (req.description !== undefined) set('description', req.description);
  if (req.events !== undefined) set('events', JSON.stringify(req.events));
  if (req.addresses !== undefined) set('addresses', JSON.stringify(req.addresses));
  if (req.domains !== undefined) set('domains', JSON.stringify(req.domains));
  if (req.includeBody !== undefined) set('include_body', req.includeBody ? 1 : 0);
  if (req.enabled === true) {
    set('status', 'active'); set('disabled_reason', ''); set('consecutive_failures', 0);
  } else if (req.enabled === false) {
    set('status', 'disabled'); set('disabled_reason', '');
  }
  set('access_role', writer.accessRole);
  const now = Date.now();
  set('updated_at', now);
  const update = env.db.prepare(`UPDATE webhook_endpoints SET ${sets.join(', ')} WHERE id = ? AND user_id = ? RETURNING *`)
    .bind(...values, current.id, userId);
  // 地址或订阅变了：已入队、未成功的投递（含待重试与可手动重试的失败）可能带着按旧订阅构造的邮件内容，
  // 同一事务里作废并清空载荷，不会发往新地址；原样提交同样的值不算修改
  const currentEvents = JSON.parse(current.events) as string[];
  const eventsChanged = req.events !== undefined
    && (req.events.length !== currentEvents.length || req.events.some((event) => !currentEvents.includes(event)));
  if ((url !== undefined && url !== current.url) || eventsChanged) {
    const [updated] = await env.db.batch([update, env.db.prepare(`UPDATE webhook_deliveries
      SET status = 'failed', payload = '', last_error = ?, updated_at = ?
      WHERE endpoint_id = ? AND status IN ('pending', 'processing', 'failed')`).bind(ENDPOINT_CHANGED, now, current.id)]);
    const row = updated?.results?.[0] as EndpointRow | undefined;
    if (!row) throw new AppError('not_found', 'Webhook 端点不存在');
    return toEndpoint(row);
  }
  const row = await update.first<EndpointRow>();
  if (!row) throw new AppError('not_found', 'Webhook 端点不存在');
  return toEndpoint(row);
}

export async function deleteWebhookEndpoint(env: Env, userId: number, id: number): Promise<void> {
  await loadEndpoint(env, userId, id);
  await env.db.batch([
    env.db.prepare('DELETE FROM webhook_deliveries WHERE endpoint_id = ? AND user_id = ?').bind(id, userId),
    env.db.prepare('DELETE FROM webhook_endpoints WHERE id = ? AND user_id = ?').bind(id, userId),
  ]);
}

/** 换新签名密钥，立即生效；完整密钥只在这次返回 */
export async function rotateWebhookSecret(env: Env, userId: number, id: number): Promise<CreatedWebhookEndpoint> {
  const secret = newSecret();
  const row = await env.db.prepare('UPDATE webhook_endpoints SET secret = ?, updated_at = ? WHERE id = ? AND user_id = ? RETURNING *')
    .bind(secret, Date.now(), id, userId).first<EndpointRow>();
  if (!row) throw new AppError('not_found', 'Webhook 端点不存在');
  return { ...toEndpoint(row), secret };
}

export async function listWebhookDeliveries(
  env: Env, userId: number, id: number, cursor: string | undefined, limit: number,
): Promise<Page<WebhookDelivery>> {
  const before = decodeCursor(cursor);
  // 归属检查与列表同一往返
  const [owned, list] = await env.db.batch([
    env.db.prepare('SELECT 1 FROM webhook_endpoints WHERE id = ? AND user_id = ?').bind(id, userId),
    env.db.prepare(`SELECT * FROM webhook_deliveries WHERE endpoint_id = ? ${before ? 'AND id < ?' : ''}
      ORDER BY id DESC LIMIT ?`).bind(id, ...(before ? [before] : []), limit + 1),
  ]);
  if (!owned?.results?.length) throw new AppError('not_found', 'Webhook 端点不存在');
  const results = (list?.results ?? []) as DeliveryRow[];
  const page = toPage(results, limit, (row) => Number(row.id));
  return { items: page.items.map(toDelivery), nextCursor: page.nextCursor };
}

/** 邮件事件的去重键是 `<type>:<邮件 id>`，这里取出邮件 id（SQL 表达式，列名由调用方给出） */
const MAIL_EVENT_TYPES_SQL = `('mail.received', 'mail.sent', 'mail.failed')`;
const eventMessageIdSql = (column: string) => `CAST(substr(${column}, instr(${column}, ':') + 1) AS INTEGER)`;

/**
 * 永久删除邮件（purgeStatements，与删除同一事务）时作废它的事件投递：载荷含主题、收件人、验证码与正文，是邮件的派生副本。
 * 未完成与已失败的投递清空载荷、记为 SOURCE_GONE，自动重试与手动重试都不再发；已成功的投递载荷本来就是空的。
 * 只扫未成功的投递（idx_webhook_deliveries_due 的 status 前缀），按 purge_token 取要删的邮件 id
 */
export function purgeWebhookDeliveriesStatement(env: Env, token: string): D1PreparedStatement {
  return env.db.prepare(`UPDATE webhook_deliveries SET payload = '', status = 'failed', last_error = ?, updated_at = ?
    WHERE status IN ('pending', 'processing', 'failed') AND event_type IN ${MAIL_EVENT_TYPES_SQL}
      AND ${eventMessageIdSql('event_key')} IN (SELECT id FROM messages WHERE purge_token = ?)`)
    .bind(SOURCE_GONE, Date.now(), token);
}

/** 手动重试一条已失败的投递：只发一次，端点必须是启用状态；邮件事件的源邮件已删除（含回收站）时拒绝 */
export async function retryWebhookDelivery(env: Env, userId: number, endpointId: number, deliveryId: number, ctx?: ExecCtx | null): Promise<WebhookDelivery> {
  const endpoint = await loadEndpoint(env, userId, endpointId);
  if (endpoint.status !== 'active') throw new AppError('conflict', '端点已停用，先重新启用再重试');
  const row = await env.db.prepare(`UPDATE webhook_deliveries SET status = 'pending', next_attempt_at = ?, updated_at = ?
    WHERE id = ? AND endpoint_id = ? AND status = 'failed' AND last_error NOT IN (?, ?)
      AND (event_type NOT IN ${MAIL_EVENT_TYPES_SQL} OR EXISTS (SELECT 1 FROM messages AS source
        WHERE source.id = ${eventMessageIdSql('webhook_deliveries.event_key')} AND source.deleted_at IS NULL))
    RETURNING *`)
    .bind(Date.now(), Date.now(), deliveryId, endpointId, SOURCE_GONE, ENDPOINT_CHANGED).first<DeliveryRow>();
  if (!row) throw new AppError('conflict', '只有投递失败、且源邮件未删除的记录可以重试');
  runDetached(ctx, processWebhookDeliveries(env, { ids: [Number(row.id)] }));
  return toDelivery(row);
}

/** 同步发一条 webhook.test 事件，返回对方的响应情况；不记入投递记录，也不计入连续失败 */
export async function testWebhookEndpoint(env: Env, userId: number, id: number): Promise<WebhookTestResult> {
  const endpoint = await loadEndpoint(env, userId, id);
  const eventId = newEventId();
  const body = JSON.stringify({ id: eventId, type: WEBHOOK_TEST_EVENT_TYPE, timestamp: new Date().toISOString(),
    data: { endpointId: Number(endpoint.id), message: 'HPC Mail Webhook 测试事件' } });
  const started = Date.now();
  try {
    const response = await send(env, endpoint, eventId, body);
    return { ok: true, httpStatus: response.status, error: '', durationMs: Date.now() - started };
  } catch (error) {
    return { ok: false, httpStatus: error instanceof NotificationDeliveryError ? error.httpStatus : null,
      error: error instanceof AppError ? error.message : '请求失败', durationMs: Date.now() - started };
  }
}

// ———————————————————————— 事件入队 ————————————————————————

/**
 * 端点是否订阅该事件、过滤是否命中：addresses 与 domains 都为空不过滤，否则命中其一即可。
 * 所属用户停用后不再产生新投递（与其他通知渠道一致）
 */
const MATCH_SQL = `status = 'active' AND EXISTS (SELECT 1 FROM json_each(events) WHERE value = ?)
  AND EXISTS (SELECT 1 FROM users AS hook_owner WHERE hook_owner.id = webhook_endpoints.user_id AND hook_owner.status = 'active')
  AND ((json_array_length(addresses) = 0 AND json_array_length(domains) = 0)
    OR EXISTS (SELECT 1 FROM json_each(addresses) WHERE value = ?)
    OR EXISTS (SELECT 1 FROM json_each(domains) WHERE value = ?))`;

const INSERT_COLUMNS = `INSERT INTO webhook_deliveries
  (endpoint_id, user_id, event_id, event_type, event_key, payload, status, attempts, next_attempt_at, created_at, updated_at)`;

/**
 * mail.received 入队语句：给归属人们订阅了它、过滤命中的端点各插一条投递。载荷在首次投递时按端点是否要正文构造，
 * 这里只记邮件 id；去重键保证补录重复入队时不会多发。供收件通知入队时合进同一个 batch。
 * 未认领地址的来信归全部管理员；access_role 为 user 的端点（由没有 admin scope 的管理员 Key 写入）只收所有者自己认领的地址
 */
export function mailReceivedDeliveriesStatement(
  env: Env, ownerIds: readonly number[], message: { id: number; address: string }, now = Date.now(),
): D1PreparedStatement {
  const address = normalizeEmail(message.address);
  return env.db.prepare(`${INSERT_COLUMNS}
    SELECT id, user_id, ?, 'mail.received', ?, '', 'pending', 0, ?, ?, ?
    FROM webhook_endpoints WHERE user_id IN (SELECT value FROM json_each(?)) AND ${MATCH_SQL}
      AND (access_role = 'admin' OR EXISTS (SELECT 1 FROM mailboxes AS hook_box
        WHERE hook_box.address = ? AND hook_box.user_id = webhook_endpoints.user_id))
    ON CONFLICT(endpoint_id, event_key) DO NOTHING RETURNING id`)
    .bind(newEventId(), `mail.received:${message.id}`, now, now, now, JSON.stringify([...new Set(ownerIds)]),
      'mail.received', address, getEmailDomain(address), address);
}

/**
 * 把事件写入该用户订阅了此类型、且过滤命中的启用端点的投递队列，并尽快投递。
 * 有 ctx 时写入与投递都放进 waitUntil，不增加请求延迟；ctx 为 null（定时任务、单测直调）时只等写入完成，
 * 投递由定时任务的 webhook 步骤接着处理。任何失败只记日志，不抛给调用方。
 */
export async function emitUserEvent(env: Env, userId: number, event: UserEvent, ctx?: ExecCtx | null): Promise<void> {
  const task = enqueueUserEvent(env, userId, event);
  if (ctx) {
    ctx.waitUntil(task.then((ids) => (ids.length ? processWebhookDeliveries(env, { ids }) : undefined))
      .catch((error) => console.error('Webhook 事件入队失败:', error instanceof Error ? error.message : error)));
    return;
  }
  await task.catch((error) => console.error('Webhook 事件入队失败:', error instanceof Error ? error.message : error));
}

/** 写入投递队列，返回新插入的投递 id（已有同一去重键的端点跳过） */
async function enqueueUserEvent(env: Env, userId: number, event: UserEvent): Promise<number[]> {
  const eventId = newEventId();
  const now = Date.now();
  const body = JSON.stringify({ id: eventId, type: event.type, timestamp: new Date(now).toISOString(), data: event.data });
  const address = event.address ? normalizeEmail(event.address) : null;
  const domain = (event.domain ?? (address ? getEmailDomain(address) : '')).toLowerCase() || null;
  const { results } = await env.db.prepare(`${INSERT_COLUMNS}
    SELECT id, user_id, ?, ?, ?, ?, 'pending', 0, ?, ?, ?
    FROM webhook_endpoints WHERE user_id = ? AND ${MATCH_SQL}
    ON CONFLICT(endpoint_id, event_key) DO NOTHING RETURNING id`)
    .bind(eventId, event.type, event.key, body, now, now, now, userId, event.type, address, domain).all<{ id: number }>();
  return results.map((row) => Number(row.id));
}

/** 发信结果事件：读发件行，sent/delivered 发 mail.sent，failed 发 mail.failed；pending/unknown 不发 */
export function emitSendResult(env: Env, userId: number, messageId: number, ctx?: ExecCtx | null): Promise<void> {
  const task = (async () => {
    const row = await env.db.prepare(`SELECT id, address, domain, from_name, subject, status, error_detail, recipient_outcomes,
        recipients, created_at FROM messages WHERE id = ? AND direction = 'outbound'`).bind(messageId).first<{
        id: number; address: string; domain: string; from_name: string; subject: string; status: string; error_detail: string | null;
        recipient_outcomes: string; recipients: string; created_at: number;
      }>();
    if (!row) return [];
    const type = row.status === 'failed' ? 'mail.failed' : row.status === 'sent' || row.status === 'delivered' ? 'mail.sent' : null;
    if (!type) return [];
    const recipients = JSON.parse(row.recipients) as MessageRecipients;
    return enqueueUserEvent(env, userId, {
      type, key: `${type}:${row.id}`, address: row.address, domain: row.domain,
      data: { message: {
        id: Number(row.id), direction: 'outbound', address: row.address, domain: row.domain, fromName: row.from_name,
        subject: row.subject, status: row.status, errorDetail: row.error_detail ?? '',
        recipientOutcomes: JSON.parse(row.recipient_outcomes) as RecipientOutcome[],
        recipients: { to: recipients.to ?? [], cc: recipients.cc ?? [], bcc: recipients.bcc ?? [] },
        createdAt: new Date(Number(row.created_at)).toISOString(),
      } },
    });
  })();
  const run = task.then((ids) => (ids.length ? processWebhookDeliveries(env, { ids }) : undefined))
    .then(() => undefined)
    .catch((error) => console.error('发信结果事件失败:', error instanceof Error ? error.message : error));
  if (ctx) {
    ctx.waitUntil(run);
    return Promise.resolve();
  }
  return run;
}

/** 托管域名状态变化：可以收信、发信就绪、NS 迁走。去重键带上一次核对时间，并发核对同一变化只发一次 */
export async function emitHostedDomainTransitions(
  env: Env,
  before: { id: number; userId: number; domain: string; status: string; routingStatus: string; catchAllReady: boolean;
    sendingStatus: string; checkedAt: Date | null },
  after: { status: string; zoneStatus?: string; routingStatus?: string; catchAllReady?: boolean; sendingStatus?: string },
): Promise<void> {
  const routing = after.routingStatus ?? before.routingStatus;
  const catchAll = after.catchAllReady ?? before.catchAllReady;
  const sending = after.sendingStatus ?? before.sendingStatus;
  const types: WebhookEventType[] = [];
  if (routing === 'ready' && catchAll && !(before.routingStatus === 'ready' && before.catchAllReady)) types.push('hosted_domain.activated');
  if (sending === 'ready' && before.sendingStatus !== 'ready') types.push('hosted_domain.sending_ready');
  if (after.status === 'moved' && before.status !== 'moved') types.push('hosted_domain.moved');
  const since = before.checkedAt?.getTime() ?? 0;
  // 由定时任务的 webhook 步骤投递（同一轮里排在托管域名核对之后）
  for (const type of types) {
    await enqueueUserEvent(env, before.userId, {
      type, key: `${type}:${before.id}:${since}`, domain: before.domain,
      data: { hostedDomain: { id: before.id, domain: before.domain, status: after.status, zoneStatus: after.zoneStatus ?? null,
        receivingReady: routing === 'ready' && catchAll, sendingReady: sending === 'ready' } },
    }).catch((error) => console.error('托管域名事件入队失败:', error instanceof Error ? error.message : error));
  }
}

// ———————————————————————— 投递 ————————————————————————

function runDetached(ctx: ExecCtx | null | undefined, task: Promise<unknown>): void {
  const guarded = task.catch((error) => console.error('Webhook 投递失败:', error instanceof Error ? error.message : error));
  if (ctx) ctx.waitUntil(guarded);
}

async function send(env: Env, endpoint: EndpointRow, eventId: string, body: string) {
  const url = await validateWebhookEndpointUrl(env, endpoint.url);
  return notificationRequest(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...(await svixHeaders(endpoint.secret, eventId, body)) },
    body,
  }, 'Webhook');
}

const clip = (text: string) => (text.length > WEBHOOK_BODY_MAX_CHARS ? text.slice(0, WEBHOOK_BODY_MAX_CHARS) : text);

/** mail.received 的 data：邮件摘要、收件人、附件摘要；端点要求时带正文（各自截断） */
async function mailReceivedData(env: Env, messageId: number, includeBody: boolean): Promise<Record<string, unknown> | null> {
  const [messageResult, attachmentResult] = await env.db.batch([
    env.db.prepare(`SELECT id, address, domain, from_address, from_name, subject, preview, verification_code, verification_link,
        recipients, reply_to, created_at, body_text, body_html, body_r2_key FROM messages WHERE id = ? AND deleted_at IS NULL`).bind(messageId),
    env.db.prepare(`SELECT id, filename, mime_type, size, content_id, disposition FROM attachments WHERE message_id = ? ORDER BY id`).bind(messageId),
  ]);
  const row = messageResult?.results?.[0] as {
    id: number; address: string; domain: string; from_address: string; from_name: string; subject: string; preview: string;
    verification_code: string; verification_link: string | null; recipients: string; reply_to: string; created_at: number;
    body_text: string; body_html: string; body_r2_key: string | null;
  } | undefined;
  if (!row) return null;
  const recipients = JSON.parse(row.recipients) as MessageRecipients;
  const message: Record<string, unknown> = {
    id: Number(row.id), direction: 'inbound', address: row.address, domain: row.domain,
    fromAddress: row.from_address, fromName: row.from_name, subject: row.subject, preview: row.preview,
    verificationCode: resolveVerificationCode(row.subject, row.preview, row.verification_code, { bodyTruncated: row.preview.length >= PREVIEW_LIMIT }),
    verificationLink: row.verification_link ?? '',
    recipients: { to: recipients.to ?? [], cc: recipients.cc ?? [] },
    replyTo: JSON.parse(row.reply_to) as string[],
    attachments: ((attachmentResult?.results ?? []) as { id: number; filename: string; mime_type: string; size: number; content_id: string; disposition: string }[])
      .map((att) => ({ id: Number(att.id), filename: att.filename, mimeType: att.mime_type, size: Number(att.size),
        inline: att.disposition === 'inline' && att.content_id !== '' })),
    createdAt: new Date(Number(row.created_at)).toISOString(),
  };
  if (includeBody) {
    // 完整正文在 R2 时 D1 只有搜索用的截断文本，统一经 readMailBody 读全文
    const { bodyText: text, bodyHtml: html } = await readMailBody(env, { bodyText: row.body_text, bodyHtml: row.body_html, bodyR2Key: row.body_r2_key });
    message.text = clip(text);
    message.html = clip(html);
    message.bodyTruncated = text.length > WEBHOOK_BODY_MAX_CHARS || html.length > WEBHOOK_BODY_MAX_CHARS;
  }
  return { message };
}

export interface WebhookProcessResult {
  processed: number;
  succeeded: number;
  failed: number;
  deferred: number;
}

/**
 * 投递到期的事件：逐条原子认领（pending → processing、attempts+1），发送后写回结果。
 * 失败按 RETRY_DELAYS_MS 退避，共 WEBHOOK_MAX_ATTEMPTS 次；用尽仍失败、且端点自这条投递创建以来没有成功过，
 * 视为连续失败，自动停用端点并通知所有者。成功后清空载荷（可能含验证码与正文）。
 */
export async function processWebhookDeliveries(env: Env, options: { ids?: number[]; limit?: number } = {}): Promise<WebhookProcessResult> {
  const result: WebhookProcessResult = { processed: 0, succeeded: 0, failed: 0, deferred: 0 };
  const now = Date.now();
  const limit = Math.max(1, Math.min(100, options.limit ?? 20));
  const ids = options.ids?.slice(0, 90);
  if (ids && !ids.length) return result;
  const [, due] = await env.db.batch([
    env.db.prepare(`UPDATE webhook_deliveries SET status = CASE WHEN attempts >= ?1 THEN 'failed' ELSE 'pending' END,
        last_error = CASE WHEN attempts >= ?1 THEN ?2 ELSE last_error END, next_attempt_at = ?3, updated_at = ?3
      WHERE status = 'processing' AND updated_at < ?4`).bind(WEBHOOK_MAX_ATTEMPTS, LEASE_EXPIRED, now, now - PROCESSING_LEASE_MS),
    env.db.prepare(`SELECT id FROM webhook_deliveries WHERE status = 'pending' AND next_attempt_at <= ?
      ${ids ? 'AND id IN (SELECT value FROM json_each(?))' : ''} ORDER BY next_attempt_at, id LIMIT ?`)
      .bind(now, ...(ids ? [JSON.stringify(ids)] : []), limit),
  ]);
  const candidates = ((due?.results ?? []) as { id: number }[]).map((row) => Number(row.id));
  await runLimited(candidates, 4, async (id) => {
    try {
      const outcome = await deliverOne(env, id);
      if (!outcome) return;
      result.processed += 1;
      result[outcome] += 1;
    } catch (error) {
      console.error('Webhook 投递处理失败:', error instanceof Error ? error.message : error);
    }
  });
  return result;
}

async function deliverOne(env: Env, id: number): Promise<'succeeded' | 'failed' | 'deferred' | null> {
  const startedAt = Date.now();
  // 认领与读端点同一往返
  const [claimResult, endpointResult] = await env.db.batch([
    env.db.prepare(`UPDATE webhook_deliveries SET status = 'processing', attempts = attempts + 1,
        last_attempt_at = ?, updated_at = ? WHERE id = ? AND status = 'pending' AND next_attempt_at <= ? RETURNING *`)
      .bind(startedAt, startedAt, id, startedAt),
    env.db.prepare(`SELECT e.*, u.status AS owner_status FROM webhook_endpoints e LEFT JOIN users u ON u.id = e.user_id
      WHERE e.id = (SELECT endpoint_id FROM webhook_deliveries WHERE id = ?)`).bind(id),
  ]);
  const claimed = claimResult?.results?.[0] as DeliveryRow | undefined;
  if (!claimed) return null;
  const endpoint = endpointResult?.results?.[0] as (EndpointRow & { owner_status: string | null }) | undefined;
  const finish = (status: WebhookDeliveryStatus, fields: { error?: string; httpStatus?: number | null; next?: number; payload?: string }) =>
    env.db.prepare(`UPDATE webhook_deliveries SET status = ?, last_error = ?, last_http_status = ?, next_attempt_at = ?, payload = ?, updated_at = ?
      WHERE id = ? AND status = 'processing' AND attempts = ?`)
      .bind(status, (fields.error ?? '').slice(0, 300), fields.httpStatus ?? null, fields.next ?? Date.now(), fields.payload ?? claimed.payload,
        Date.now(), id, claimed.attempts);
  // 端点停用时保留载荷：重新启用后可以手动重试
  if (!endpoint || endpoint.status !== 'active') {
    await finish('failed', { error: ENDPOINT_GONE }).run();
    return 'failed';
  }
  // 所属用户已停用：自动重试与手动重试都不再外发（停用用户的其他通知渠道同样不投递）
  if (endpoint.owner_status !== 'active') {
    await finish('failed', { error: OWNER_DISABLED }).run();
    return 'failed';
  }
  const final = claimed.attempts >= WEBHOOK_MAX_ATTEMPTS;
  const retryAt = (from: number) => from + (RETRY_DELAYS_MS[claimed.attempts - 1] ?? RETRY_DELAYS_MS[RETRY_DELAYS_MS.length - 1]!);
  let payload = claimed.payload;
  if (!payload) {
    let data: Record<string, unknown> | null;
    try {
      data = claimed.event_type === 'mail.received'
        ? await mailReceivedData(env, Number(claimed.event_key.split(':')[1]), Boolean(endpoint.include_body))
        : null;
    } catch (error) {
      // 读邮件或正文出错（R2 暂时不可用、行数据损坏）：同样计入尝试次数、按退避重试，用尽后失败。
      // 抛出去会留在 processing，租约回收后又从头再来，永远到不了终态。这不是端点的问题，不计入端点连续失败
      console.error('Webhook 投递内容生成失败:', id, error instanceof Error ? error.message : error);
      await finish(final ? 'failed' : 'pending', { error: PAYLOAD_FAILED, next: retryAt(Date.now()) }).run();
      return final ? 'failed' : 'deferred';
    }
    if (!data) {
      await finish('failed', { error: SOURCE_GONE, payload: '' }).run();
      return 'failed';
    }
    payload = JSON.stringify({ id: claimed.event_id, type: claimed.event_type, timestamp: new Date(Number(claimed.created_at)).toISOString(), data });
  }

  try {
    const response = await send(env, endpoint, claimed.event_id, payload);
    const done = Date.now();
    await env.db.batch([
      finish('succeeded', { httpStatus: response.status, payload: '' }),
      env.db.prepare(`UPDATE webhook_endpoints SET consecutive_failures = 0, last_success_at = ? WHERE id = ?`).bind(done, endpoint.id),
    ]);
    return 'succeeded';
  } catch (error) {
    const message = error instanceof AppError ? error.message : '请求失败';
    const httpStatus = error instanceof NotificationDeliveryError ? error.httpStatus : null;
    const done = Date.now();
    // 自动重试用尽（第 WEBHOOK_MAX_ATTEMPTS 次）也失败、且这条投递创建以来端点一次都没成功过：连续失败，自动停用。
    // 手动重试（attempts 超过上限）失败不再停用，用户刚重新启用的端点不会被一次重试又关掉
    const exhausted = claimed.attempts === WEBHOOK_MAX_ATTEMPTS;
    const next = retryAt(done);
    const reason = `连续投递失败，已自动停用（最近一次：${message}）`.slice(0, 300);
    const [, disabled] = await env.db.batch([
      finish(final ? 'failed' : 'pending', { error: message, httpStatus, next, payload }),
      env.db.prepare(`UPDATE webhook_endpoints SET consecutive_failures = consecutive_failures + 1, last_failure_at = ?,
          status = CASE WHEN ? AND status = 'active' AND (last_success_at IS NULL OR last_success_at < ?) THEN 'disabled' ELSE status END,
          disabled_reason = CASE WHEN ? AND status = 'active' AND (last_success_at IS NULL OR last_success_at < ?) THEN ? ELSE disabled_reason END
        WHERE id = ? RETURNING status, disabled_reason`)
        .bind(done, exhausted ? 1 : 0, claimed.created_at, exhausted ? 1 : 0, claimed.created_at, reason, endpoint.id),
    ]);
    const after = disabled?.results?.[0] as { status: string; disabled_reason: string } | undefined;
    if (exhausted && endpoint.status === 'active' && after?.status === 'disabled' && after.disabled_reason === reason) {
      await notifyEndpointDisabled(env, endpoint, message);
    }
    return final ? 'failed' : 'deferred';
  }
}

/** 端点被自动停用：通过所有者已配置的飞书 / PushDeer 告知（尽力而为）；网页与 API 上可见 disabledReason */
async function notifyEndpointDisabled(env: Env, endpoint: EndpointRow, lastError: string): Promise<void> {
  try {
    const [prefs, user, fromAddress] = await Promise.all([
      getUserNotifyPrefs(env, Number(endpoint.user_id)),
      env.db.prepare('SELECT username FROM users WHERE id = ?').bind(endpoint.user_id).first<{ username: string }>(),
      getSystemFromAddress(env),
    ]);
    const info = {
      subject: 'Webhook 端点已自动停用', fromAddress, fromName: 'HPC Mail',
      toAddress: user?.username ?? '', code: '',
      body: `端点 ${new URL(endpoint.url).host} 连续投递失败，已自动停用。最近错误：${lastError}\n修复接收端后，在个人设置的 Webhook 里重新启用并重试失败的投递。`,
    };
    await Promise.allSettled([sendFeishuNotification(prefs.feishu, info), sendPushDeerNotification(prefs.pushdeer, info)]);
  } catch (error) {
    console.error('Webhook 停用通知失败:', error instanceof Error ? error.message : error);
  }
}

/** 每日清理每批删除的条数与单轮时长 */
const CLEANUP_BATCH = 1000;
const CLEANUP_BUDGET_MS = 5_000;

/** 定时清理：终态投递保留 30 天；一批删满就接着删下一批，直到清完或用完时长（终态与期限在删除语句里判断） */
export async function cleanupWebhookDeliveries(env: Env, retentionDays = 30, budgetMs = CLEANUP_BUDGET_MS): Promise<number> {
  const before = Date.now() - retentionDays * 86_400_000;
  const deadline = Date.now() + budgetMs;
  let deleted = 0;
  do {
    const changes = (await env.db.prepare(`DELETE FROM webhook_deliveries WHERE id IN (SELECT id FROM webhook_deliveries
      WHERE status IN ('succeeded', 'failed') AND created_at < ? LIMIT ?)`).bind(before, CLEANUP_BATCH).run()).meta.changes ?? 0;
    deleted += changes;
    if (changes < CLEANUP_BATCH) break;
  } while (Date.now() < deadline);
  return deleted;
}
