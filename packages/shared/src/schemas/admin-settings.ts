import { z } from 'zod';
import {
  DEFAULT_RELAY_DAILY_LIMIT, DEFAULT_RELAY_PER_USER_DAILY_LIMIT, DEFAULT_RELAY_UNCLAIMED_DAILY_LIMIT,
  DEFAULT_RESERVED_LOCAL_PARTS, REGISTRATION_MODES,
} from '../constants.js';
import { emailAddressSchema } from './mail.js';
import { domainSchema } from './mailbox.js';

/** 掩码占位：设置回显时密文一律显示为该值；提交时值等于它则不更新 */
export const SECRET_MASK = '******';

export const registerModeSchema = z.enum(REGISTRATION_MODES);

export const gmailForwardSettingSchema = z.object({
  enabled: z.boolean(),
  contentMode: z.enum(['protected', 'notice']).optional(),
  /** 已确认的转发目标邮箱；发送前按 contentMode 构建邮件 */
  addresses: z.array(emailAddressSchema).max(5),
});

export const feishuSettingSchema = z.object({
  enabled: z.boolean(),
  webhookUrl: z
    .union([z.literal(''), z.url().startsWith('https://')])
    .default(''),
  secret: z.string().max(128).default(''),
  /** 推送内容分级：仅验证码 / 摘要 / 全文原文。default 使旧配置（无此字段）仍能解析 */
  contentLevel: z.enum(['code_only', 'summary', 'full']).default('summary'),
});

export const codeExtractSettingSchema = z.object({
  enabled: z.boolean(),
  /** 正则提不到码时用 ai_model 兜底；ai_model 未配置时只走正则 */
  aiEnabled: z.boolean(),
});

/** 通用 webhook：新邮件时 POST JSON 到自定义 https 端点（带 HMAC 签名），供接收 HPC Mail JSON 的自建服务 */
export const notifyWebhookSettingSchema = z.object({
  enabled: z.boolean(),
  url: z.union([z.literal(''), z.url().startsWith('https://')]).default(''),
  secret: z.string().max(128).default(''),
});

/** PushDeer 消息推送：支持官方 https://api2.pushdeer.com 及自建实例 */
export const pushdeerSettingSchema = z.object({
  enabled: z.boolean(),
  endpoint: z
    .union([z.literal(''), z.url().startsWith('http')])
    .default(''),
  pushkey: z.string().max(128).default(''),
});

export const siteSettingSchema = z.object({
  title: z.string().trim().min(1).max(64),
});

export const apiSettingSchema = z.object({
  enabled: z.boolean(),
});

/** 安全策略 */
export const securitySettingSchema = z.object({
  /** 要求所有用户启用两步验证：未启用者登录后强制引导设置 */
  require2fa: z.boolean(),
});

/**
 * 单个系统域名条目。
 * - `public`：是否对普通用户开放（可见 + 可认领）。默认 false = 仅管理员可用。
 * - `perUserLimit`：普通用户在**该域名**下最多可认领的地址数（0=不限，仅受全局 mailbox_policy.perUserLimit 约束）；管理员豁免。
 * - `random`：是否参与认领弹窗的随机后缀（均匀随机与 Claude 0 封号两种模式）。缺省视为参与；false 时只能手动选择。
 * preprocess：兼容历史存储的纯字符串形态（`"example.com"` → `{ domain: "example.com" }`），
 * 老数据升级后自动落到 public=false（默认仅管理员），不影响存量已认领地址。
 */
export const domainEntrySchema = z.preprocess(
  (v) => (typeof v === 'string' ? { domain: v } : v),
  z.object({
    domain: domainSchema,
    public: z.boolean().default(false),
    perUserLimit: z.number().int().min(0).max(10000).default(0),
    random: z.boolean().optional(),
  }),
);
export type DomainEntry = z.infer<typeof domainEntrySchema>;

/** 系统域名列表：管理端维护，空数组表示未配置任何域名（认领/发件将被拒） */
export const domainsSettingSchema = z.object({
  list: z.array(domainEntrySchema).max(64).refine((entries) => new Set(entries.map((e) => e.domain)).size === entries.length, '域名不能重复'),
  revision: z.number().int().min(0).optional(),
});

/** 邮件保留策略：catch-all 全量落库，需定期清理防止无限膨胀撑爆 D1（0=不清理） */
export const retentionSettingSchema = z.object({
  /** 未被任何用户认领的地址收到的 inbound 邮件保留天数（这些是 catch-all 垃圾的主要来源） */
  unclaimedDays: z.number().int().min(0).max(3650),
  /** 全局所有邮件（含已认领）保留天数，作为总上限兜底；0=不限 */
  allMessagesDays: z.number().int().min(0).max(3650),
});

/** 外发配额：防被盗账号/恶意用户脚本化群发 spam 烧域名信誉（admin 豁免，0=不限） */
export const quotaSettingSchema = z.object({
  /** 普通用户每日外发邮件条数上限 */
  dailyOutbound: z.number().int().min(0).max(100000),
  /** 普通用户每日外发唯一收件人（站内 + 站外）总数上限 */
  dailyRecipients: z.number().int().min(0).max(1000000),
  /** 转发中转（no-reply@收件域名 重发）全站每日上限，含管理员（0=不限） */
  relayDaily: z.number().int().min(0).max(100000).default(DEFAULT_RELAY_DAILY_LIMIT),
  /** 转发中转按归属人每日上限，含管理员（0=不限） */
  relayPerUserDaily: z.number().int().min(0).max(100000).default(DEFAULT_RELAY_PER_USER_DAILY_LIMIT),
  /**
   * 未认领地址（归管理员）的来信中转全站共用的每日上限（0=不限）。catch-all 地址谁都能灌信，
   * 不按管理员人数叠加，免得外部来信把全站中转额度耗尽。
   */
  relayUnclaimedDaily: z.number().int().min(0).max(100000).default(DEFAULT_RELAY_UNCLAIMED_DAILY_LIMIT),
});

/** 邮箱认领策略：保留前缀防身份冒充 + 每用户认领上限防囤积（admin 豁免） */
export const mailboxPolicySettingSchema = z.object({
  /** 普通用户最多可认领地址数（0=不限） */
  perUserLimit: z.number().int().min(0).max(10000),
  /** 保留前缀：普通用户禁止认领（大小写不敏感），admin 不受限 */
  reservedLocalParts: z.array(z.string().trim().toLowerCase().max(64)).max(200),
});

/**
 * 随机认领规则（Claude 0 封号模式）：仅在没有历史封号记录的域名中按账号负载分配。
 * 任意封号记录始终排除；哪些域名参与随机由 domains.list[].random 决定。
 */
export const claimRandomSettingSchema = z.object({
  /** @deprecated 仅保留配置解析与存储兼容，不影响零封号准入 */
  paidSuspendedLimit: z.number().int().min(0).max(1000).default(2),
  /** 近 N 天认领、尚未收到 Claude 来信的邮箱计入后缀账号负载（0=不计） */
  pendingDays: z.number().int().min(0).max(90).default(7),
  /** @deprecated 仅保留配置解析与存储兼容，不影响零封号准入 */
  suspendedPercent: z.number().int().min(0).max(100).default(50),
  /** 每个后缀近 24 小时新增（新注册的 Claude 账号 + 新认领的未注册邮箱）达到该数后当天不再分配（0=不限） */
  dailyLimit: z.number().int().min(0).max(1000).default(3),
});

/**
 * 全站统一的 AI 模型：OpenAI 兼容的 Chat Completions 接口（如 DeepSeek：baseUrl=https://api.deepseek.com，
 * model=deepseek-flash）。AI 翻译与入站验证码的 AI 兜底识别都用它；三项任一为空视为未配置。
 * apiKey 回显一律为 SECRET_MASK；提交 SECRET_MASK 表示保持原值。
 */
export const aiModelSettingSchema = z.object({
  /** 接口根地址，不含 /chat/completions；只接受 https */
  baseUrl: z.union([z.literal(''), z.url().startsWith('https://')]).default(''),
  apiKey: z.string().trim().max(512).default(''),
  model: z.string().trim().max(128).default(''),
});

/**
 * AI 翻译开关与额度（模型见 ai_model）。启用后，用户在邮件详情点「翻译」时，
 * 邮件主题与正文的文字片段会发送到 ai_model 配置的服务；启用要求 ai_model 配置完整。
 */
export const translationSettingSchema = z.object({
  enabled: z.boolean(),
  /** 每个用户每天可翻译的字符数上限（0=不限） */
  dailyCharsPerUser: z.number().int().min(0).max(10_000_000).default(200_000),
});

/**
 * 管理员测试 AI 模型（POST /api/admin/settings/ai-model-test，body 可省略）：
 * 缺省或空字段用已保存的 ai_model，apiKey 为 SECRET_MASK 时同样用已保存值；不要求任何功能已启用。
 */
export const aiModelTestRequestSchema = z.object({
  baseUrl: z.union([z.literal(''), z.url().startsWith('https://')]).optional(),
  apiKey: z.string().trim().max(512).optional(),
  model: z.string().trim().max(128).optional(),
});
export type AiModelTestRequest = z.infer<typeof aiModelTestRequestSchema>;

/** 测试成功：sample 为固定示例句的译文；失败走错误信封（message 含 HTTP 状态码或超时等原因） */
export interface AiModelTestResult {
  ok: true;
  latencyMs: number;
  sample: string;
}

/**
 * 用户托管域名：Worker 配置了 Cloudflare 凭据（cf_api_token / cf_account_id）时才可用。
 * pending 额度保护站长账户：Cloudflare 在账户超过 50 个 zone 且 pending 多于 active 时禁止新增。
 * 数量类额度没有本站自定的上限，能托管多少以站长 Cloudflare 账户为准（zod 4 的 int 只接受安全整数）。
 */
export const hostedDomainsSettingSchema = z.object({
  enabled: z.boolean(),
  /** 普通用户最多拥有的托管域名数（0=不限；管理员不受限） */
  maxPerUser: z.number().int().min(0),
  /** 普通用户同时处于等待 NS 生效的域名数 */
  maxPendingPerUser: z.number().int().min(1),
  /** 全站同时处于等待 NS 生效的域名数（含管理员） */
  maxPendingTotal: z.number().int().min(1),
  /** 等待 NS 生效的天数，到期自动删除 zone（Cloudflare Free 计划 28 天后也会删除） */
  pendingDays: z.number().int().min(1).max(28),
  /** 未认领地址的来信自动认领给域名所有者。0（默认）不限；设为正数时，域内地址达到该数后不再自动认领、新地址来信拒收（手动认领始终不受限） */
  autoClaimLimit: z.number().int().min(0).default(0),
});

/**
 * 外发投递回执：开启且 Worker 配置了 Cloudflare 凭据时，定时任务为每个系统域名与已开通发信的托管域名
 * 建立 Email Sending 事件订阅；送达、退信、投诉写回逐收件人结果，退信与投诉进入抑制名单。
 * 关闭只停止新建订阅，已有订阅的事件仍会回写。
 */
export const deliveryEventsSettingSchema = z.object({
  enabled: z.boolean(),
});

// gmail_forward / feishu / notify_webhook 已从系统设置下放为「每用户的个人转发与通知偏好」
// （见 schemas/notify-prefs.ts）；下面三个 schema 定义保留、被个人偏好复用。
export const SETTING_SCHEMAS = {
  register_mode: registerModeSchema,
  code_extract: codeExtractSettingSchema,
  site: siteSettingSchema,
  api: apiSettingSchema,
  domains: domainsSettingSchema,
  retention: retentionSettingSchema,
  quota: quotaSettingSchema,
  mailbox_policy: mailboxPolicySettingSchema,
  security: securitySettingSchema,
  ai_model: aiModelSettingSchema,
  translation: translationSettingSchema,
  claim_random: claimRandomSettingSchema,
  hosted_domains: hostedDomainsSettingSchema,
  delivery_events: deliveryEventsSettingSchema,
} as const;
export type SettingKey = keyof typeof SETTING_SCHEMAS;

export type Settings = {
  [K in SettingKey]: z.infer<(typeof SETTING_SCHEMAS)[K]>;
};

export const DEFAULT_SETTINGS: Settings = {
  register_mode: 'closed',
  code_extract: { enabled: true, aiEnabled: false },
  site: { title: 'HPC Mail' },
  api: { enabled: true },
  domains: { list: [] },
  // 保留策略默认关闭（0），避免升级即意外删除历史邮件；管理员按需开启（建议未认领 90 天）
  retention: { unclaimedDays: 0, allMessagesDays: 0 },
  // 外发配额默认对普通用户生效（admin 豁免），防脚本群发
  quota: {
    dailyOutbound: 200, dailyRecipients: 500,
    relayDaily: DEFAULT_RELAY_DAILY_LIMIT, relayPerUserDaily: DEFAULT_RELAY_PER_USER_DAILY_LIMIT,
    relayUnclaimedDaily: DEFAULT_RELAY_UNCLAIMED_DAILY_LIMIT,
  },
  mailbox_policy: {
    perUserLimit: 50,
    reservedLocalParts: [...DEFAULT_RESERVED_LOCAL_PARTS],
  },
  security: { require2fa: false },
  ai_model: { baseUrl: '', apiKey: '', model: '' },
  translation: { enabled: false, dailyCharsPerUser: 200_000 },
  claim_random: { paidSuspendedLimit: 2, pendingDays: 7, suspendedPercent: 50, dailyLimit: 3 },
  hosted_domains: { enabled: true, maxPerUser: 3, maxPendingPerUser: 1, maxPendingTotal: 10, pendingDays: 7, autoClaimLimit: 0 },
  delivery_events: { enabled: true },
};

export const updateSettingsRequestSchema = z
  .object({
    register_mode: registerModeSchema.optional(),
    code_extract: codeExtractSettingSchema.optional(),
    site: siteSettingSchema.optional(),
    api: apiSettingSchema.optional(),
    domains: domainsSettingSchema.optional(),
    expectedDomainsRevision: z.number().int().min(0).optional(),
    retention: retentionSettingSchema.optional(),
    quota: quotaSettingSchema.optional(),
    mailbox_policy: mailboxPolicySettingSchema.optional(),
    security: securitySettingSchema.optional(),
    ai_model: aiModelSettingSchema.optional(),
    translation: translationSettingSchema.optional(),
    claim_random: claimRandomSettingSchema.optional(),
    hosted_domains: hostedDomainsSettingSchema.optional(),
    delivery_events: deliveryEventsSettingSchema.optional(),
  })
  .refine((v) => Object.keys(SETTING_SCHEMAS).some((key) => v[key as SettingKey] !== undefined), {
    message: '至少提供一个待更新配置',
  });
/** 输入形状：带缺省值的字段可省略（updateSettings 会逐项按 SETTING_SCHEMAS 重新解析补齐） */
export type UpdateSettingsRequest = z.input<typeof updateSettingsRequestSchema>;

/** 管理员查看的每域 Claude 统计（GET /api/admin/settings/domain-claude-stats），根据历史来信判定 */
export interface DomainClaudeStats {
  domain: string;
  /** 收到过欢迎信、收据、订阅确认、封号信或 Claude 产品邮件的地址数 */
  accounts: number;
  suspended: number;
  paid: number;
  paidSuspended: number;
  /** 近 claim_random.pendingDays 天认领、还没收到 Claude 来信的邮箱数 */
  pending: number;
  /** 近 24 小时新增：新注册的 Claude 账号 + 新认领、还没收到 Claude 来信的邮箱；达到 claim_random.dailyLimit 当天不再分配 */
  recent: number;
  /** suspended：存在任意历史封号，Claude 0 封号模式排除；旧值仅为兼容保留 */
  risk: 'suspended' | 'wiped' | 'paid_suspended' | 'suspended_rate' | null;
}

/** 公开配置（无鉴权 GET /api/config） */
export interface PublicConfig {
  siteTitle: string;
  registrationMode: z.infer<typeof registerModeSchema>;
  domains: string[];
  /** 是否强制两步验证（前端据此引导未启用用户设置） */
  require2fa: boolean;
  /** AI 翻译已启用且 ai_model 配置完整（baseUrl、apiKey、model 均非空）；前端据此显示「翻译」按钮 */
  translationEnabled: boolean;
  /** 托管域名可用（开关打开且 Worker 已配置 Cloudflare 凭据）；前端据此显示「我的域名」 */
  hostedDomainsEnabled: boolean;
}

/** 域名接入自检状态：DNS-over-HTTPS 探测 MX/SPF 是否已指向 Cloudflare Email Routing（无需 CF 凭据） */
export interface DomainOnboardingStatus {
  domain: string;
  /** 已加入系统域名列表 */
  inList: boolean;
  /** MX 已指向 Cloudflare Email Routing（*.mx.cloudflare.net）→ 视为该域已开启 Email Routing */
  mxReady: boolean;
  /** SPF TXT 已包含 Cloudflare Email Routing（_spf.mx.cloudflare.net） */
  spfReady: boolean;
  /** 实测到的 MX 目标主机（用于展示与排查） */
  mxRecords: string[];
  /** DNS 查询本身是否成功（false=探测失败，需重试；≠ 域名未接入） */
  resolved: boolean;
}
