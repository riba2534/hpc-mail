import type { Env } from '../types.js';

/**
 * 投递回执是否启用：部署时设置了 GitHub Variable DELIVERY_EVENTS_QUEUE，CI 才注入 Worker 变量与 Queue consumer。
 * 未启用时外发不查抑制名单、不登记对应关系，定时任务不建订阅——没有任何额外的 D1 往返或 Cloudflare 调用。
 */
export function deliveryEventsQueue(env: Pick<Env, 'delivery_events_queue'>): string | null {
  return env.delivery_events_queue?.trim() || null;
}

export interface DeliveryRefInput {
  kind: 'message' | 'forward';
  messageId: number;
  sender: string;
  /** 本站写进原文的 Message-ID（可带尖括号）；中转转发没有 */
  rfcMessageId: string | null;
  /** forward：结果归属人 */
  ownerIds?: number[];
  targets: { recipient: string; providerMessageId: string | null }[];
}

export const stripBrackets = (value: string): string => value.trim().replace(/^<|>$/g, '');

/**
 * 每个外部收件人一行；调用方把它们并进自己的 batch（发件结果与对应关系同一事务写入，不多一次往返）。
 * 同一封信（本站 Message-ID）同一收件人已有对应关系时不再写：最终结果回填「已提交但调用报错」后会整批重试，
 * 没有 provider ID 的行不受唯一索引约束，重复写入会让兜底匹配（要求恰好一条）失败。
 * 各行放进一个 JSON 参数由 json_each 展开，收件人再多也只占固定个数的绑定参数
 */
export function deliveryRefInserts(env: Pick<Env, 'db'>, input: DeliveryRefInput): D1PreparedStatement[] {
  if (!input.targets.length) return [];
  const rfcMessageId = input.rfcMessageId ? stripBrackets(input.rfcMessageId) : null;
  const rows = JSON.stringify(input.targets.map((row) => ({ p: row.providerMessageId || null, r: row.recipient.toLowerCase() })));
  return [env.db.prepare(`INSERT INTO email_delivery_refs (provider_message_id, rfc_message_id, kind, message_id, sender, recipient,
      owner_ids, created_at)
    SELECT json_extract(r.value, '$.p'), ?1, ?2, ?3, ?4, json_extract(r.value, '$.r'), ?5, ?6
    FROM json_each(?7) AS r
    WHERE NOT EXISTS (SELECT 1 FROM email_delivery_refs WHERE rfc_message_id = ?1 AND recipient = json_extract(r.value, '$.r'))
    ON CONFLICT DO NOTHING`)
    .bind(rfcMessageId, input.kind, input.messageId, input.sender.toLowerCase(), JSON.stringify(input.ownerIds ?? []), Date.now(), rows)];
}

/** 中转转发成功后登记（在 waitUntil 里，失败只记日志）；未启用投递回执时不写 */
export async function saveDeliveryRefs(env: Env, input: DeliveryRefInput): Promise<void> {
  if (!input.targets.length || !deliveryEventsQueue(env)) return;
  try {
    await env.db.batch(deliveryRefInserts(env, input));
  } catch (error) {
    console.error('投递回执对应关系保存失败:', error);
  }
}
