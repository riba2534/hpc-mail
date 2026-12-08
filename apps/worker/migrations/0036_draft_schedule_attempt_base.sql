-- 定时草稿的重试次数按每次安排计：记下安排时的 attempt，attempt 仍作为发送幂等键单调递增
ALTER TABLE `drafts` ADD `schedule_attempt_base` integer DEFAULT 0 NOT NULL;
