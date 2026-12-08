import { describe, expect, it } from 'vitest';
import {
  adminHostedDomainsLookupSchema,
  adminMailboxesQuerySchema,
  adminUsersQuerySchema,
  MAX_ADMIN_LOOKUP,
  claimMailboxRequestSchema,
  batchMailboxRequestSchema,
  claimPlanQuerySchema,
  createApiKeyRequestSchema,
  createInviteRequestSchema,
  DEFAULT_SETTINGS,
  hostedDomainsSettingSchema,
  feishuSettingSchema,
  listMessagesQuerySchema,
  loginRequestSchema,
  pushdeerSettingSchema,
  registerRequestSchema,
  sendMailRequestSchema,
  SETTING_SCHEMAS,
  aiModelSettingSchema,
  aiModelTestRequestSchema,
  translateMessageRequestSchema,
  translationSettingSchema,
  updateNotifyPrefsRequestSchema,
  updateSettingsRequestSchema,
  userNotifyPrefsSchema,
  usernameSchema,
} from '../src/index.js';

describe('批量邮箱数量边界', () => {
  it('批量请求和随机计划接受 999，拒绝 1000', () => {
    const items = Array.from({ length: 999 }, (_, index) => ({ localPart: `random${index}`, domain: 'example.com' }));
    expect(batchMailboxRequestSchema.safeParse({ items }).success).toBe(true);
    expect(batchMailboxRequestSchema.safeParse({ items: [...items, items[0]] }).success).toBe(false);
    for (const strategy of ['uniform', 'claude']) {
      expect(claimPlanQuerySchema.safeParse({ count: '999', strategy }).success).toBe(true);
      expect(claimPlanQuerySchema.safeParse({ count: '1000', strategy }).success).toBe(false);
      expect(claimPlanQuerySchema.safeParse({ count: '1.5', strategy }).success).toBe(false);
    }
  });
});

describe('usernameSchema', () => {
  it('接受合法用户名并小写化', () => {
    expect(usernameSchema.parse('  Alice42 ')).toBe('alice42');
    expect(usernameSchema.parse('a_b-c1')).toBe('a_b-c1');
  });
  it('拒绝非法用户名', () => {
    for (const bad of ['ab', '-abc', '_abc', 'a'.repeat(33), '中文名', 'a b', 'a@b']) {
      expect(usernameSchema.safeParse(bad).success, bad).toBe(false);
    }
  });
});

describe('registerRequestSchema', () => {
  it('密码短于 8 位被拒', () => {
    const r = registerRequestSchema.safeParse({ username: 'tester', password: '1234567' });
    expect(r.success).toBe(false);
  });
  it('inviteCode 可选', () => {
    expect(
      registerRequestSchema.safeParse({ username: 'tester', password: 'password1' }).success,
    ).toBe(true);
    expect(
      registerRequestSchema.safeParse({
        username: 'tester',
        password: 'password1',
        inviteCode: 'ABC123',
      }).success,
    ).toBe(true);
  });
});

describe('loginRequestSchema', () => {
  it('登录密码只要非空（不套注册位数规则）', () => {
    expect(loginRequestSchema.safeParse({ username: 'tester', password: 'x' }).success).toBe(true);
  });
});

describe('claimMailboxRequestSchema', () => {
  it('单项与批量接受可选策略且拒绝未知策略', () => {
    const item = { localPart: 'zero', domain: 'hpc.email' };
    for (const strategy of ['uniform', 'claude']) {
      expect(claimMailboxRequestSchema.parse({ ...item, strategy })).toEqual({ ...item, strategy });
      expect(batchMailboxRequestSchema.parse({ items: [{ ...item, strategy }] }).items[0]!.strategy).toBe(strategy);
    }
    expect(claimMailboxRequestSchema.safeParse({ ...item, strategy: 'unknown' }).success).toBe(false);
    expect(batchMailboxRequestSchema.safeParse({ items: [{ ...item, strategy: 'unknown' }] }).success).toBe(false);
    expect(SETTING_SCHEMAS.claim_random.parse({ paidSuspendedLimit: 0, suspendedPercent: 0 })).toMatchObject({ paidSuspendedLimit: 0, suspendedPercent: 0 });
  });
  it('接受并归一化', () => {
    const r = claimMailboxRequestSchema.parse({ localPart: ' Test.User+tag ', domain: 'HPC.email' });
    expect(r).toEqual({ localPart: 'test.user+tag', domain: 'hpc.email' });
  });
  it('拒绝非法前缀', () => {
    for (const bad of ['.abc', 'abc.', 'a..b以', 'a b', '', 'a'.repeat(65)]) {
      expect(
        claimMailboxRequestSchema.safeParse({ localPart: bad, domain: 'hpc.email' }).success,
        bad,
      ).toBe(false);
    }
  });
});

describe('listMessagesQuerySchema', () => {
  it('默认 limit 且 unread 字符串转布尔', () => {
    const r = listMessagesQuerySchema.parse({ unread: '1' });
    expect(r.limit).toBe(30);
    expect(r.unread).toBe(true);
  });
  it('limit 超上限被拒', () => {
    expect(listMessagesQuerySchema.safeParse({ limit: '101' }).success).toBe(false);
  });
  it('scope=user 必须带 userId，不再接受 all', () => {
    expect(listMessagesQuerySchema.safeParse({ scope: 'user' }).success).toBe(false);
    expect(listMessagesQuerySchema.safeParse({ scope: 'user', userId: '3' }).success).toBe(true);
    expect(listMessagesQuerySchema.safeParse({ scope: 'unclaimed' }).success).toBe(true);
    expect(listMessagesQuerySchema.safeParse({ scope: 'all' }).success).toBe(false);
  });
});

describe('sendMailRequestSchema', () => {
  const base = {
    from: { mailboxId: 1 },
    to: ['a@example.com'],
    subject: 'Hi',
    text: 'hello',
  };
  it('接受 mailboxId 形式的 from', () => {
    expect(sendMailRequestSchema.safeParse(base).success).toBe(true);
  });
  it('接受 localPart+domain 形式的 from', () => {
    expect(
      sendMailRequestSchema.safeParse({ ...base, from: { localPart: 'me', domain: 'hpc.email' } })
        .success,
    ).toBe(true);
  });
  it('拒绝 from 两种形式混用或都缺', () => {
    expect(
      sendMailRequestSchema.safeParse({ ...base, from: { mailboxId: 1, localPart: 'x', domain: 'y.com' } })
        .success,
    ).toBe(false);
    expect(sendMailRequestSchema.safeParse({ ...base, from: {} }).success).toBe(false);
  });
  it('拒绝空正文', () => {
    expect(sendMailRequestSchema.safeParse({ ...base, text: undefined }).success).toBe(false);
  });
  it('拒绝超 100 收件人', () => {
    const to = Array.from({ length: 101 }, (_, i) => `u${i}@example.com`);
    expect(sendMailRequestSchema.safeParse({ ...base, to }).success).toBe(false);
  });
  it('拒绝非法 base64 附件与路径穿越文件名', () => {
    expect(
      sendMailRequestSchema.safeParse({
        ...base,
        attachments: [{ filename: 'a.txt', contentType: 'text/plain', content: '!!!' }],
      }).success,
    ).toBe(false);
    expect(
      sendMailRequestSchema.safeParse({
        ...base,
        attachments: [{ filename: '../a.txt', contentType: 'text/plain', content: 'aGk=' }],
      }).success,
    ).toBe(false);
  });
});

describe('settings', () => {
  it('DEFAULT_SETTINGS 全部通过各自 schema', () => {
    for (const [key, schema] of Object.entries(SETTING_SCHEMAS)) {
      expect(
        schema.safeParse(DEFAULT_SETTINGS[key as keyof typeof DEFAULT_SETTINGS]).success,
        key,
      ).toBe(true);
    }
  });
  it('register_mode 默认 closed', () => {
    expect(DEFAULT_SETTINGS.register_mode).toBe('closed');
  });
  it('feishu webhook 只接受 https 或空（个人偏好复用同一 schema）', () => {
    const s = feishuSettingSchema;
    expect(s.safeParse({ enabled: true, webhookUrl: 'http://x.com/hook', secret: '' }).success).toBe(false);
    expect(s.safeParse({ enabled: false, webhookUrl: '', secret: '' }).success).toBe(true);
  });
  it('updateSettings 空对象被拒', () => {
    expect(updateSettingsRequestSchema.safeParse({}).success).toBe(false);
  });
});

describe('notifyPrefs schemas', () => {
  it('pushdeerSettingSchema 验证合法与默认值', () => {
    const valid = pushdeerSettingSchema.parse({ enabled: true, pushkey: 'PDU123' });
    expect(valid.enabled).toBe(true);
    expect(valid.pushkey).toBe('PDU123');
    expect(valid.endpoint).toBe('');

    const withEndpoint = pushdeerSettingSchema.parse({
      enabled: true,
      endpoint: 'https://pushdeer.example.com',
      pushkey: 'PDU123',
    });
    expect(withEndpoint.endpoint).toBe('https://pushdeer.example.com');
  });

  it('userNotifyPrefsSchema 兼容缺失 pushdeer 字段的历史数据', () => {
    const legacy = {
      feishu: { enabled: false, webhookUrl: '', secret: '', contentLevel: 'summary' },
      webhook: { enabled: false, url: '', secret: '' },
      forward: { enabled: false, addresses: [] },
    };
    const parsed = userNotifyPrefsSchema.parse(legacy);
    expect(parsed.pushdeer).toEqual({ enabled: false, endpoint: '', pushkey: '' });
  });

  it('updateNotifyPrefsRequestSchema 支持单独更新 pushdeer', () => {
    expect(updateNotifyPrefsRequestSchema.safeParse({}).success).toBe(false);
    expect(
      updateNotifyPrefsRequestSchema.safeParse({
        pushdeer: { enabled: true, pushkey: 'PDU123', endpoint: '' },
      }).success,
    ).toBe(true);
  });
});

describe('createApiKeyRequestSchema / createInviteRequestSchema', () => {
  it('api key 默认限流，scope 与当前密码必填', () => {
    const r = createApiKeyRequestSchema.parse({ name: 'script', scopes: ['mail.read'], password: 'pw' });
    expect(r.rateLimit).toBe(120);
    expect(createApiKeyRequestSchema.safeParse({ name: 'x', scopes: [], password: 'pw' }).success).toBe(false);
    expect(createApiKeyRequestSchema.safeParse({ name: 'x', scopes: ['mail.read'] }).success).toBe(false);
  });
  it('邀请码默认单次使用', () => {
    const r = createInviteRequestSchema.parse({});
    expect(r.count).toBe(1);
    expect(r.maxUses).toBe(1);
  });
});

describe('AI 模型与翻译契约', () => {
  it('模型只接受 https 根地址，默认未配置；翻译默认关闭且不含模型字段', () => {
    expect(DEFAULT_SETTINGS.ai_model).toEqual({ baseUrl: '', apiKey: '', model: '' });
    expect(DEFAULT_SETTINGS.translation).toEqual({ enabled: false, dailyCharsPerUser: 200_000 });
    expect(aiModelSettingSchema.safeParse({ baseUrl: 'http://api.deepseek.com', apiKey: 'k', model: 'm' }).success).toBe(false);
    expect(aiModelSettingSchema.parse({})).toEqual({ baseUrl: '', apiKey: '', model: '' });
    expect(translationSettingSchema.parse({ enabled: true, baseUrl: 'https://x.example' })).toEqual({ enabled: true, dailyCharsPerUser: 200_000 });
  });
  it('翻译片段数量、单段与总字符数受限', () => {
    expect(translateMessageRequestSchema.safeParse({ segments: [] }).success).toBe(false);
    expect(translateMessageRequestSchema.safeParse({ segments: Array(61).fill('a') }).success).toBe(false);
    expect(translateMessageRequestSchema.safeParse({ segments: ['a'.repeat(2001)] }).success).toBe(false);
    expect(translateMessageRequestSchema.safeParse({ segments: Array(4).fill('a'.repeat(1600)) }).success).toBe(false);
    expect(translateMessageRequestSchema.safeParse({ segments: Array(3).fill('a'.repeat(2000)) }).success).toBe(true);
  });
  it('测试请求的字段都可省略，不填默认值', () => {
    expect(aiModelTestRequestSchema.parse({})).toEqual({});
    expect(aiModelTestRequestSchema.parse({ apiKey: ' ****** ' })).toEqual({ apiKey: '******' });
    expect(aiModelTestRequestSchema.safeParse({ baseUrl: 'http://x.example' }).success).toBe(false);
  });
});

describe('托管域名设置', () => {
  it('自动认领上限默认 0（不限），可设为任意非负整数', () => {
    const base = { enabled: true, maxPerUser: 3, maxPendingPerUser: 1, maxPendingTotal: 10, pendingDays: 7 };
    expect(hostedDomainsSettingSchema.parse(base).autoClaimLimit).toBe(0);
    expect(DEFAULT_SETTINGS.hosted_domains.autoClaimLimit).toBe(0);
    expect(hostedDomainsSettingSchema.parse({ ...base, autoClaimLimit: 0 }).autoClaimLimit).toBe(0);
    expect(hostedDomainsSettingSchema.parse({ ...base, autoClaimLimit: 500 }).autoClaimLimit).toBe(500);
    expect(hostedDomainsSettingSchema.parse({ ...base, autoClaimLimit: 100001 }).autoClaimLimit).toBe(100001);
    for (const bad of [-1, 1.5, 2 ** 53]) expect(hostedDomainsSettingSchema.safeParse({ ...base, autoClaimLimit: bad }).success).toBe(false);
  });

  it('托管数量额度没有本站自定的上限：超过 1000 合法，仍要求整数且不低于下限', () => {
    const base = { enabled: true, maxPerUser: 3, maxPendingPerUser: 1, maxPendingTotal: 10, pendingDays: 7, autoClaimLimit: 0 };
    expect(hostedDomainsSettingSchema.parse({ ...base, maxPerUser: 5000, maxPendingPerUser: 500, maxPendingTotal: 20000 }))
      .toMatchObject({ maxPerUser: 5000, maxPendingPerUser: 500, maxPendingTotal: 20000 });
    expect(hostedDomainsSettingSchema.parse({ ...base, maxPerUser: 0 }).maxPerUser).toBe(0);
    for (const bad of [{ maxPerUser: -1 }, { maxPendingPerUser: 0 }, { maxPendingTotal: 0 }, { maxPerUser: 1.5 }, { pendingDays: 29 }]) {
      expect(hostedDomainsSettingSchema.safeParse({ ...base, ...bad }).success, JSON.stringify(bad)).toBe(false);
    }
  });
});

describe('/v1/admin 查询的列表参数', () => {
  it('按条目 schema 规整（小写、去空白）之后再去重，保持首次出现的顺序', () => {
    expect(adminMailboxesQuerySchema.parse({ addresses: ' Alice@X.org, alice@x.org ,BOB@x.org,bob@X.ORG' }).addresses)
      .toEqual(['alice@x.org', 'bob@x.org']);
    expect(adminUsersQuerySchema.parse({ usernames: 'Alice,alice, ALICE ,bob' }).usernames).toEqual(['alice', 'bob']);
    expect(adminHostedDomainsLookupSchema.parse({ domains: 'Example.ORG,example.org' }).domains).toEqual(['example.org']);
  });

  it('上限按去重后的项数计；空项与非法条目整体失败', () => {
    const names = Array.from({ length: MAX_ADMIN_LOOKUP }, (_, i) => `user-${i}`);
    expect(adminUsersQuerySchema.parse({ usernames: [...names, ...names.map((name) => name.toUpperCase())].join(',') }).usernames).toHaveLength(MAX_ADMIN_LOOKUP);
    expect(adminUsersQuerySchema.safeParse({ usernames: [...names, 'one-more'].join(',') }).success).toBe(false);
    expect(adminUsersQuerySchema.safeParse({ usernames: ',,' }).success).toBe(false);
    expect(adminMailboxesQuerySchema.safeParse({ addresses: 'a@x.org,not-an-address' }).success).toBe(false);
  });
});
