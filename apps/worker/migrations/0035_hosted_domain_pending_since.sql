ALTER TABLE `hosted_domains` ADD `pending_since` integer;--> statement-breakpoint
-- 回填现有的 pending 行：从未生效的仍按创建时间（与之前的到期口径相同）；曾生效的不知道何时回到等待，
-- 从本次迁移起算，宁可晚撤回也不让它们上线后立刻满足到期条件
UPDATE `hosted_domains`
SET `pending_since` = CASE WHEN `activated_at` IS NULL THEN `created_at` ELSE unixepoch() * 1000 END
WHERE `status` = 'pending' AND `pending_since` IS NULL;
