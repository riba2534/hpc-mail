import { AppError } from '../lib/errors.js';
import type { Env } from '../types.js';

const CF_API = 'https://api.cloudflare.com/client/v4';
const CF_TIMEOUT_MS = 10_000;
/** 建 zone 时 Cloudflare 偶尔要十几秒才返回（2026-12 线上实测 11–16 秒），单独放宽，避免 zone 已建好却按超时处理 */
const CF_CREATE_ZONE_TIMEOUT_MS = 30_000;

/** 托管域名使用的站长 Cloudflare 凭据；Worker 未配置 cf_api_token / cf_account_id 时为 null（功能关闭） */
export interface CloudflareCredentials {
  token: string;
  accountId: string;
  /** catch-all 投递目标：本 Worker 的脚本名 */
  workerName: string;
  /**
   * 判定 zone 不存在前的可见性参照：另一个最近核对为 active 的托管 zone。Token 可见范围变窄时它也会读不到，
   * 据此避免把全部托管域名一起误判为失踪；没有参照时改为确认账户里仍能列出 zone。
   */
  probeZone?: { id: string } | null;
}

export function cloudflareCredentials(env: Env): CloudflareCredentials | null {
  const token = env.cf_api_token?.trim();
  const accountId = env.cf_account_id?.trim();
  if (!token || !accountId) return null;
  return { token, accountId, workerName: env.worker_name?.trim() || 'hpc-cloud-mail' };
}

/** Cloudflare API 失败：status 为 HTTP 状态（0 表示网络错误或超时），codes 为响应里的错误码 */
export class CloudflareApiError extends Error {
  /** 429 时响应头 retry-after 的秒数（没有该头为 undefined） */
  readonly retryAfter?: number;

  constructor(readonly status: number, readonly codes: number[], message: string, retryAfter?: number) {
    super(message);
    this.name = 'CloudflareApiError';
    if (retryAfter !== undefined) this.retryAfter = retryAfter;
  }

  has(...codes: number[]): boolean {
    return codes.some((code) => this.codes.includes(code));
  }
}

interface CfEnvelope<T> {
  success: boolean;
  errors?: { code: number; message: string }[];
  result: T;
  result_info?: { total_count?: number; page?: number; total_pages?: number };
}

async function cfFetch<T>(
  creds: CloudflareCredentials, method: string, path: string, body?: unknown, timeoutMs = CF_TIMEOUT_MS,
): Promise<CfEnvelope<T>> {
  let res: Response;
  try {
    // workerd 不支持 redirect: 'error'，用 manual 并把 3xx 当失败；凭据只发往 api.cloudflare.com
    res = await fetch(`${CF_API}${path}`, {
      method,
      headers: { Authorization: `Bearer ${creds.token}`, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    throw new CloudflareApiError(0, [], `Cloudflare API 请求失败：${error instanceof Error ? error.message : String(error)}`);
  }
  let payload: CfEnvelope<T> | undefined;
  try {
    payload = await res.json() as CfEnvelope<T>;
  } catch {
    payload = undefined;
  }
  if (!res.ok || !payload?.success) {
    const errors = payload?.errors ?? [];
    const detail = errors.map((e) => `${e.code} ${e.message}`).join('; ');
    const retryAfter = Number(res.headers.get('retry-after'));
    throw new CloudflareApiError(res.status, errors.map((e) => Number(e.code)), detail || `HTTP ${res.status}`,
      Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
  }
  return payload;
}

async function cf<T>(creds: CloudflareCredentials, method: string, path: string, body?: unknown, timeoutMs?: number): Promise<T> {
  return (await cfFetch<T>(creds, method, path, body, timeoutMs)).result;
}

export interface CfZone {
  id: string;
  name: string;
  status: 'initializing' | 'pending' | 'active' | 'moved';
  /** full / partial / secondary / internal；Email Routing 需要 full */
  type?: string;
  paused?: boolean;
  account?: { id: string; name?: string };
  name_servers?: string[];
  original_name_servers?: string[] | null;
  original_registrar?: string | null;
  activated_on?: string | null;
  created_on?: string;
}

export interface CfRouting {
  enabled: boolean;
  status: 'ready' | 'unconfigured' | 'misconfigured' | 'misconfigured/locked' | 'unlocked';
  name?: string;
  support_subaddress?: boolean;
}

export interface CfCatchAll {
  id?: string;
  name?: string;
  enabled?: boolean;
  matchers?: { type: string }[];
  actions?: { type: string; value?: string[] }[];
  /** api：经 API 或控制台配置；wrangler：由某个 Worker 的 wrangler `addresses` 管理 */
  source?: 'api' | 'wrangler' | string;
}

/** Email Routing 规则（专用地址规则；catch-all 另有接口） */
export interface CfRoutingRule {
  id: string;
  name?: string;
  enabled: boolean;
  priority?: number;
  matchers: { type: string; field?: string; value?: string }[];
  actions: { type: string; value?: string[] }[];
  source?: string;
}

export interface CfSendingSubdomain {
  tag: string;
  name: string;
  enabled?: boolean;
  dkim_selector?: string;
  return_path_domain?: string;
}

export interface CfSendingDnsStatus {
  status: 'ready' | 'unconfigured' | 'unlocked' | 'misconfigured';
  errors?: { code: string }[];
}

/**
 * zone 可能不存在时的错误码：403/9109（与无权限难以区分）、404/7003，或 400/1001（已被删除的 zone，
 * 2026-12 线上实测，含 Cloudflare 自动删除的已迁走 zone）
 */
export const ZONE_MISSING_CODES = [1001, 7003, 9109] as const;

/**
 * 「可能不存在」：上面这几个错误码或 404。其他 403（Token 无权限等）一律当作失败；
 * 即便如此也要再按名称列一次账户里的 zone 并做可见性自检，不凭单次报错做破坏性判断。
 */
const maybeMissing = (error: unknown) => error instanceof CloudflareApiError
  && (error.status === 404 || error.has(...ZONE_MISSING_CODES));

/**
 * 超时、网络错误、5xx、限流，以及 2xx/3xx 但响应体解析失败或 success:false：结果不确定（请求可能已生效），
 * 调用方应保留原状态稍后重试
 */
export function isTransientCloudflareError(error: unknown): boolean {
  return !(error instanceof CloudflareApiError) || error.status < 400 || error.status === 429 || error.status >= 500;
}

/** 自检没通过时抛出：status 0 让调用方按结果不确定处理（保留原状态、只记 lastError） */
const unconfirmed = (detail: string) => new CloudflareApiError(0, [], `无法确认 zone 已不存在：${detail}`);

/** Cloudflare 接口限流（429）：请求没有被处理 */
export const isThrottled = (error: unknown): error is CloudflareApiError => error instanceof CloudflareApiError && error.status === 429;

/** 用户操作遇到 Cloudflare 限流时返回的 429 */
export const cfBusyError = (): AppError => new AppError('rate_limited', 'Cloudflare 接口繁忙，请稍后再试');

/**
 * 按名称列不到之后、下「zone 不存在」结论之前，确认 Token 仍看得到账户里的 zone：优先读参照 zone（不能是被判定的这个），
 * 没有参照时要求账户 zone 总数至少为 1。可见范围变窄时两者都会失败，避免把全部托管域名判为失踪或把删除当作成功。
 * 自检请求被限流时原样抛出 429（调用方据此中止本轮或返回繁忙），其余失败包成结果不确定
 */
export async function assertZonesVisible(creds: CloudflareCredentials, zoneId: string): Promise<void> {
  const probe = creds.probeZone && creds.probeZone.id !== zoneId ? creds.probeZone : null;
  let visible: boolean;
  try {
    if (probe) {
      visible = (await cf<CfZone>(creds, 'GET', `/zones/${probe.id}`)).id === probe.id;
    } else {
      // Cloudflare 的 per_page 最小为 5
      const query = new URLSearchParams({ 'account.id': creds.accountId, per_page: '5' });
      visible = ((await cfFetch<unknown[]>(creds, 'GET', `/zones?${query}`)).result_info?.total_count ?? 0) >= 1;
    }
  } catch (error) {
    if (isThrottled(error)) throw error;
    throw unconfirmed(`可见性自检失败（${error instanceof Error ? error.message : String(error)}）`);
  }
  if (!visible) throw unconfirmed(probe ? '可见性自检读到的参照 zone 不符' : '可见性自检列不到账户里的任何 zone');
}

/**
 * 写请求的结果不明：超时、网络错误、5xx，或 2xx/3xx 但响应体不可解析。写入可能已经生效，调用方必须先读远端再决定。
 * 429 表示请求未被处理，不算结果不明。
 */
export function isOutcomeUnknown(error: unknown): boolean {
  return isTransientCloudflareError(error) && !isThrottled(error);
}

async function confirmMissing(creds: CloudflareCredentials, zoneId: string, name: string, error: unknown): Promise<void> {
  if (!maybeMissing(error)) throw error;
  if ((await findZone(creds, name))?.id === zoneId) throw error;
  await assertZonesVisible(creds, zoneId);
}

/** 账户内同名 zone（含 pending）；不存在返回 null */
export async function findZone(creds: CloudflareCredentials, name: string): Promise<CfZone | null> {
  const query = new URLSearchParams({ name, 'account.id': creds.accountId, per_page: '5' });
  const zones = await cf<CfZone[]>(creds, 'GET', `/zones?${query}`);
  return zones.find((zone) => zone.name === name) ?? null;
}

/** 发起一次 Cloudflare 调用的包装：调用方用它计数或在限流后停止发起；默认直接调用 */
export type CfCall = <T>(request: () => Promise<T>) => Promise<T>;
export const directCall: CfCall = (request) => request();

/**
 * 域名所在的 zone：先按同名找，找不到再逐级向上（系统域名可能是某个 zone 的子域，如已验证的发信子域）；
 * 都找不到返回 null。每一级是一次按名称查找，经 call 发起
 */
export async function findEnclosingZone(creds: CloudflareCredentials, domain: string, call: CfCall = directCall): Promise<CfZone | null> {
  const labels = domain.split('.');
  for (let start = 0; start <= labels.length - 2; start++) {
    const zone = await call(() => findZone(creds, labels.slice(start).join('.')));
    if (zone) return zone;
  }
  return null;
}

export function createZone(creds: CloudflareCredentials, name: string): Promise<CfZone> {
  return cf<CfZone>(creds, 'POST', '/zones', { name, account: { id: creds.accountId }, type: 'full' }, CF_CREATE_ZONE_TIMEOUT_MS);
}

/**
 * 建 zone 的确定性失败中与调用场景无关的几种（未注册、填了子域名、查不到注册信息、不允许添加、尝试过多），
 * 映射为可读原因；其余错误码返回 null，由调用方按自己的场景处理
 */
export function zoneCreateRejection(error: CloudflareApiError): AppError | null {
  if (error.has(1049)) return new AppError('validation_failed', '该域名尚未注册，请先在注册商完成注册');
  if (error.has(1099, 1093, 1116)) return new AppError('validation_failed', '请填写已注册的根域名（例如 example.com，而不是 mail.example.com）');
  if (error.has(1110)) return new AppError('validation_failed', '暂时查不到该域名的注册信息，请稍后重试');
  if (error.has(1097)) return new AppError('validation_failed', 'Cloudflare 不允许添加该域名');
  if (error.has(1105)) return new AppError('rate_limited', 'Cloudflare 提示该域名尝试次数过多，请 3 小时后再试');
  return null;
}

/** zone 创建于 since 之后（留 1 分钟时钟误差），即本站这次创建的；没有 created_on 时为 false */
export function zoneCreatedSince(zone: Pick<CfZone, 'created_on'> | null | undefined, since: Date): boolean {
  return Boolean(zone?.created_on && new Date(zone.created_on).getTime() >= since.getTime() - 60_000);
}

/**
 * 按 ID 读本账户的 zone，不依赖列表（账户里有多少 zone 都能直接找到）。不存在（403/9109、404/7003、400/1001）
 * 或属于其他账户时返回 null；超时、5xx、429 与其他 4xx 原样抛出，调用方按结果不明处理，不当作不存在。
 * 只用于只读判定，不做名称复核与可见性自检；要据此做破坏性判断时用 getZone。
 */
export async function getAccountZone(creds: CloudflareCredentials, zoneId: string): Promise<CfZone | null> {
  let zone: CfZone;
  try {
    zone = await cf<CfZone>(creds, 'GET', `/zones/${zoneId}`);
  } catch (error) {
    if (maybeMissing(error)) return null;
    throw error;
  }
  return zone.account?.id === creds.accountId ? zone : null;
}

/** zone 已被删除（账户里按名称也找不到该 id，且通过可见性自检）时返回 null */
export async function getZone(creds: CloudflareCredentials, zoneId: string, name: string): Promise<CfZone | null> {
  try {
    return await cf<CfZone>(creds, 'GET', `/zones/${zoneId}`);
  } catch (error) {
    await confirmMissing(creds, zoneId, name, error);
    return null;
  }
}

/** 删除前核对的 zone 身份：不能是系统域名；创建时间不早于本站记录（留 1 分钟时钟误差） */
export interface ZoneDeleteGuard {
  notBefore?: Date | null;
  protectedNames?: readonly string[];
}

/**
 * 先读出 zone 核对身份再删除：名称须与记录一致，身份不符时抛错且不删除（D1 里的 zone_id 被人工改错时
 * 不会删到别的 zone）。已不存在视为成功。
 */
export async function deleteZone(creds: CloudflareCredentials, zoneId: string, name: string, guard: ZoneDeleteGuard = {}): Promise<void> {
  if (guard.protectedNames?.includes(name)) throw new Error(`拒绝删除：${name} 是本站的系统域名`);
  const zone = await getZone(creds, zoneId, name);
  if (!zone) return;
  if (zone.name !== name) throw new Error(`拒绝删除：zone ${zoneId} 的名称为 ${zone.name}，与记录的 ${name} 不符`);
  if (guard.notBefore && zone.created_on && !zoneCreatedSince(zone, guard.notBefore)) {
    throw new Error(`拒绝删除：zone ${zoneId} 创建于 ${zone.created_on}，早于本站记录`);
  }
  try {
    await cf(creds, 'DELETE', `/zones/${zoneId}`);
  } catch (error) {
    await confirmMissing(creds, zoneId, name, error);
  }
}

/**
 * 请 Cloudflare 立即复查 NS（Free 计划每小时限一次），失败不影响后续状态核对。
 * 接口限流（429）原样抛出，调用方据此中止本轮或返回繁忙；1224 是这个 zone 复查过于频繁的冷却，不是接口限流，照常忽略
 */
export async function requestActivationCheck(creds: CloudflareCredentials, zoneId: string): Promise<void> {
  try {
    await cf(creds, 'PUT', `/zones/${zoneId}/activation_check`);
  } catch (error) {
    if (isThrottled(error) && !error.has(1224)) throw error;
    console.warn('activation_check 未执行:', error instanceof Error ? error.message : error);
  }
}

export function getRouting(creds: CloudflareCredentials, zoneId: string): Promise<CfRouting> {
  return cf<CfRouting>(creds, 'GET', `/zones/${zoneId}/email/routing`);
}

/**
 * 在 zone 根域开启 Email Routing 并写入锁定的 MX / SPF / DKIM（替代已弃用的 /email/routing/enable）。
 * 请求体的 name 只用于子域，传根域名会返回 2007「must be a subdomains of …」，根域必须传空对象。
 */
export function enableRouting(creds: CloudflareCredentials, zoneId: string): Promise<CfRouting> {
  return cf<CfRouting>(creds, 'POST', `/zones/${zoneId}/email/routing/dns`, {});
}

export function getCatchAll(creds: CloudflareCredentials, zoneId: string): Promise<CfCatchAll> {
  return cf<CfCatchAll>(creds, 'GET', `/zones/${zoneId}/email/routing/rules/catch_all`);
}

export function putCatchAll(creds: CloudflareCredentials, zoneId: string): Promise<CfCatchAll> {
  return putCatchAllWorker(creds, zoneId, creds.workerName);
}

/** catch-all 整体替换为投递到指定 Worker（PUT 本身幂等） */
export function putCatchAllWorker(creds: CloudflareCredentials, zoneId: string, workerName: string): Promise<CfCatchAll> {
  return cf<CfCatchAll>(creds, 'PUT', `/zones/${zoneId}/email/routing/rules/catch_all`, {
    name: `Catch-all → ${workerName}`,
    enabled: true,
    matchers: [{ type: 'all' }],
    actions: [{ type: 'worker', value: [workerName] }],
  });
}

export function catchAllTargetsWorker(rule: CfCatchAll | undefined, workerName: string): boolean {
  const action = rule?.actions?.[0];
  return rule?.enabled === true && action?.type === 'worker' && action.value?.[0] === workerName;
}

export function listSendingSubdomains(creds: CloudflareCredentials, zoneId: string): Promise<CfSendingSubdomain[]> {
  return cf<CfSendingSubdomain[]>(creds, 'GET', `/zones/${zoneId}/email/sending/subdomains`);
}

/** 接入 Email Sending（创建或重新启用），平台自动写入 cf-bounce 与 DKIM / DMARC 记录 */
export function createSendingSubdomain(creds: CloudflareCredentials, zoneId: string, name: string): Promise<CfSendingSubdomain> {
  return cf<CfSendingSubdomain>(creds, 'POST', `/zones/${zoneId}/email/sending/subdomains`, { name });
}

export function getSendingDnsStatus(creds: CloudflareCredentials, zoneId: string, tag: string): Promise<CfSendingDnsStatus> {
  return cf<CfSendingDnsStatus>(creds, 'GET', `/zones/${zoneId}/email/sending/subdomains/${tag}/dns/status`);
}

/** 补写缺失的发信记录（幂等）；遇到外来冲突记录时 Cloudflare 返回 409 */
export function repairSendingDns(creds: CloudflareCredentials, zoneId: string, tag: string): Promise<CfSendingDnsStatus> {
  return cf<CfSendingDnsStatus>(creds, 'POST', `/zones/${zoneId}/email/sending/subdomains/${tag}/dns`);
}

export async function deleteSendingSubdomain(creds: CloudflareCredentials, zoneId: string, tag: string): Promise<void> {
  await cf(creds, 'DELETE', `/zones/${zoneId}/email/sending/subdomains/${tag}`);
}

/** 发信接入标签失效（被删除或重建）：清掉标签，下次重新接入，不涉及破坏性操作 */
export function isCloudflareNotFound(error: unknown): boolean {
  return error instanceof CloudflareApiError && (error.status === 404 || error.has(1001, 7003));
}

/** 校验凭据：账户级 Token 走账户接口，用户级 Token 走用户接口 */
export async function verifyToken(creds: CloudflareCredentials): Promise<void> {
  try {
    await cf(creds, 'GET', `/accounts/${creds.accountId}/tokens/verify`);
  } catch (accountError) {
    try {
      await cf(creds, 'GET', '/user/tokens/verify');
    } catch {
      throw accountError;
    }
  }
}

/** 账户 zone 总数与其中 pending 的数量 */
export async function countZones(creds: CloudflareCredentials): Promise<{ total: number; pending: number }> {
  const count = async (extra: Record<string, string>) => {
    const query = new URLSearchParams({ 'account.id': creds.accountId, per_page: '5', ...extra });
    return (await cfFetch<unknown[]>(creds, 'GET', `/zones?${query}`)).result_info?.total_count ?? 0;
  };
  const [total, pending] = await Promise.all([count({}), count({ status: 'pending' })]);
  return { total, pending };
}

// ---------------------------------------------------------------------------
// 分页列表：complete=false 表示没有取全，调用方不能据此判定「不存在」

export interface CfPage<T> {
  items: T[];
  complete: boolean;
  total: number | null;
}

async function listPages<T>(creds: CloudflareCredentials, path: string, params: Record<string, string>, perPage: number, maxPages: number): Promise<CfPage<T>> {
  const items: T[] = [];
  let total: number | null = null;
  for (let page = 1; page <= maxPages; page++) {
    const query = new URLSearchParams({ ...params, page: String(page), per_page: String(perPage) });
    const res = await cfFetch<T[]>(creds, 'GET', `${path}?${query}`);
    const batch = res.result ?? [];
    items.push(...batch);
    total = res.result_info?.total_count ?? total;
    const pages = res.result_info?.total_pages;
    if (batch.length < perPage || (pages !== undefined && page >= pages)) return { items, complete: true, total };
  }
  return { items, complete: false, total };
}

/** 全量列表：calls 为实际发出的请求数（含失败的页），error 为没取全的原因（第 1 页失败时直接抛出） */
export interface CfList<T> extends CfPage<T> {
  calls: number;
  error?: unknown;
}

/** 全量翻页时其余页的并发数 */
const PAGE_CONCURRENCY = 4;
/**
 * 只防 result_info 异常（缺页数或页数离谱）时无休止地翻页，远大于 Cloudflare 实际可达（每页 50 个时为 50 万条）；
 * 超出时返回 complete=false，不截断当完整
 */
const PAGE_GUARD = 10_000;

/**
 * 取全部条目，与 Cloudflare 上的实际数量一致：先取第 1 页拿到 total_pages，其余页按 4 个并发取。
 * 任一页失败（含 429）即停止发起新请求并返回 complete=false，调用方不能据此判定「不存在」。
 * 没有分页信息时逐页取到不满一页为止。翻页期间有增删时按 id 去重。
 */
async function listAllPages<T extends { id: string }>(
  creds: CloudflareCredentials, path: string, params: Record<string, string>, perPage: number,
): Promise<CfList<T>> {
  const pathOf = (page: number) => `${path}?${new URLSearchParams({ ...params, page: String(page), per_page: String(perPage) })}`;
  const first = await cfFetch<T[]>(creds, 'GET', pathOf(1));
  const pages: T[][] = [first.result ?? []];
  const total = first.result_info?.total_count ?? null;
  const declared = first.result_info?.total_pages ?? (total === null ? null : Math.ceil(total / perPage));
  // 不知道总页数时只能逐页取，第 1 页不满即为全部
  let last = declared ?? (pages[0]!.length < perPage ? 1 : Number.POSITIVE_INFINITY);
  let next = 2;
  let calls = 1;
  let error: unknown;
  const worker = async () => {
    while (error === undefined && next <= Math.min(last, PAGE_GUARD)) {
      const page = next++;
      calls += 1;
      try {
        const batch = (await cfFetch<T[]>(creds, 'GET', pathOf(page))).result ?? [];
        pages[page - 1] = batch;
        if (declared === null && batch.length < perPage) last = page;
      } catch (pageError) {
        error ??= pageError;
      }
    }
  };
  await Promise.all(Array.from({ length: declared === null ? 1 : PAGE_CONCURRENCY }, worker));
  const items = new Map<string, T>();
  for (const batch of pages) for (const item of batch ?? []) items.set(item.id, item);
  const complete = error === undefined && last <= PAGE_GUARD;
  return { items: [...items.values()], complete, total, calls, error };
}

/** /zones 每页最多 50 个（Cloudflare 上限） */
export const ZONE_PAGE_SIZE = 50;

/** CfZone 声明的字段（Record 保证与接口一致） */
const ZONE_KEYS = Object.keys({
  id: true, name: true, status: true, type: true, paused: true, account: true, name_servers: true, original_name_servers: true,
  original_registrar: true, activated_on: true, created_on: true,
} satisfies Record<keyof CfZone, true>) as (keyof CfZone)[];

/** 只保留 CfZone 声明的字段：列表结果会在 isolate 内缓存，不常驻 Cloudflare 返回的完整对象 */
function pickZone(zone: CfZone): CfZone {
  const picked: Partial<Record<keyof CfZone, unknown>> = {};
  for (const key of ZONE_KEYS) if (zone[key] !== undefined) picked[key] = zone[key];
  return picked as CfZone;
}

/** 账户中 Token 可见的全部 zone（按名称排序，只含 CfZone 声明的字段），数量与 Cloudflare 一致；搜索在本地进行 */
export async function listAccountZones(creds: CloudflareCredentials, opts: { status?: CfZone['status'] } = {}): Promise<CfList<CfZone>> {
  const list = await listAllPages<CfZone>(creds, '/zones', {
    'account.id': creds.accountId, order: 'name', direction: 'asc', ...(opts.status ? { status: opts.status } : {}),
  }, ZONE_PAGE_SIZE);
  return { ...list, items: list.items.map(pickZone) };
}

/** Email Routing 专用地址规则；每个域名最多 200 条，加上子域的规则，默认最多读 6 页 */
export function listRoutingRules(creds: CloudflareCredentials, zoneId: string, maxPages = 6): Promise<CfPage<CfRoutingRule>> {
  return listPages<CfRoutingRule>(creds, `/zones/${zoneId}/email/routing/rules`, {}, 50, maxPages);
}

/**
 * 预检用的精确 DNS 查询（name.exact / name.endswith 不区分大小写），必须看 complete：
 * 取不全时视为未知，不要用会静默截断的 listDnsRecords。
 */
export function queryDnsRecords(
  creds: CloudflareCredentials, zoneId: string, filter: { exact?: string; endsWith?: string; type?: string }, maxPages = 5,
): Promise<CfPage<CfDnsRecord>> {
  const params: Record<string, string> = {};
  if (filter.exact) params['name.exact'] = filter.exact;
  if (filter.endsWith) params['name.endswith'] = filter.endsWith;
  if (filter.type) params.type = filter.type;
  return listPages<CfDnsRecord>(creds, `/zones/${zoneId}/dns_records`, params, 100, maxPages);
}

// ---------------------------------------------------------------------------
// DNS 记录

export interface CfDnsRecord {
  id: string;
  type: string;
  /** 完整域名 */
  name: string;
  content: string;
  priority?: number;
  proxied?: boolean;
  proxiable?: boolean;
  ttl: number;
  /** 邮件服务写入的记录带 read_only / email_routing 标记 */
  meta?: { read_only?: boolean; email_routing?: boolean } & Record<string, unknown>;
  comment?: string | null;
  tags?: string[];
  modified_on?: string;
  /** SRV、CAA 等结构化记录的字段 */
  data?: Record<string, unknown>;
}

const DNS_PAGE_SIZE = 100;
/** 分页上限，防止 result_info 异常时死循环 */
const DNS_MAX_PAGES = 20;

export async function listDnsRecords(creds: CloudflareCredentials, zoneId: string): Promise<CfDnsRecord[]> {
  const records: CfDnsRecord[] = [];
  for (let page = 1; page <= DNS_MAX_PAGES; page++) {
    const query = new URLSearchParams({ page: String(page), per_page: String(DNS_PAGE_SIZE) });
    const res = await cfFetch<CfDnsRecord[]>(creds, 'GET', `/zones/${zoneId}/dns_records?${query}`);
    records.push(...(res.result ?? []));
    if (!res.result?.length || page >= (res.result_info?.total_pages ?? 1)) break;
  }
  return records;
}

export function getDnsRecord(creds: CloudflareCredentials, zoneId: string, recordId: string): Promise<CfDnsRecord> {
  return cf<CfDnsRecord>(creds, 'GET', `/zones/${zoneId}/dns_records/${recordId}`);
}

export function createDnsRecord(creds: CloudflareCredentials, zoneId: string, body: Record<string, unknown>): Promise<CfDnsRecord> {
  return cf<CfDnsRecord>(creds, 'POST', `/zones/${zoneId}/dns_records`, body);
}

/** PATCH 只改传入的字段 */
export function updateDnsRecord(
  creds: CloudflareCredentials, zoneId: string, recordId: string, body: Record<string, unknown>,
): Promise<CfDnsRecord> {
  return cf<CfDnsRecord>(creds, 'PATCH', `/zones/${zoneId}/dns_records/${recordId}`, body);
}

export async function deleteDnsRecord(creds: CloudflareCredentials, zoneId: string, recordId: string): Promise<void> {
  await cf(creds, 'DELETE', `/zones/${zoneId}/dns_records/${recordId}`);
}

// ---------------------------------------------------------------------------
// Queues 事件订阅（外发投递回执）。接口与 wrangler queues subscription create 相同，
// 需要 Token 有 Account → Queues:Edit（或 Workers Scripts:Edit）。

export interface CfEmailSendingSource {
  type: 'email.sending';
  zone_id: string;
  domain: string;
}

export interface CfEventSubscription {
  id: string;
  name: string;
  enabled: boolean;
  source: { type: string; zone_id?: string; domain?: string };
  destination: { type: 'queues.queue'; queue_id: string };
  events: string[];
}

/** 按名称取账户里的 Queue；不存在返回 null */
export async function findQueue(creds: CloudflareCredentials, name: string): Promise<{ queue_id: string; queue_name: string } | null> {
  const query = new URLSearchParams({ name });
  const queues = await cf<{ queue_id: string; queue_name: string }[]>(creds, 'GET', `/accounts/${creds.accountId}/queues?${query}`);
  return queues.find((queue) => queue.queue_name === name) ?? null;
}

/** 投递到某个 Queue 的全部事件订阅；complete=false 时调用方不能据此判定某个域名没有订阅 */
export function listQueueSubscriptions(creds: CloudflareCredentials, queueId: string): Promise<CfList<CfEventSubscription>> {
  return listAllPages<CfEventSubscription>(creds, `/accounts/${creds.accountId}/event_subscriptions/subscriptions`,
    { queue_id: queueId }, 50);
}

export function createEventSubscription(creds: CloudflareCredentials, body: {
  name: string; source: CfEmailSendingSource; queueId: string; events: readonly string[];
}): Promise<CfEventSubscription> {
  return cf<CfEventSubscription>(creds, 'POST', `/accounts/${creds.accountId}/event_subscriptions/subscriptions`, {
    name: body.name, enabled: true, source: body.source,
    destination: { type: 'queues.queue', queue_id: body.queueId }, events: body.events,
  });
}
