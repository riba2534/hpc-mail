-- 超时幂等占位回收（reclaimStaleIdempotency）只读 pending 且未绑定发件行的记录，正常时为 0 行
CREATE INDEX IF NOT EXISTS `idx_idempotency_pending_unbound` ON `idempotency_records` (`updated_at`) WHERE "idempotency_records"."status" = 'pending' AND "idempotency_records"."message_id" IS NULL;--> statement-breakpoint
-- 登录时的会话上限裁剪（TRIM_SESSIONS_SQL）只读这个用户未吊销的会话，保留名单按索引倒序取、不另排序
CREATE INDEX IF NOT EXISTS `idx_sessions_user_live` ON `sessions` (`user_id`,`created_at`,`id`) WHERE "sessions"."revoked_at" IS NULL;
