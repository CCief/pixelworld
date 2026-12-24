-- 2026-12-24 线上 D1 增量迁移：
--   * 删除临时登录（旧临时账号数据保留在库里但无法再登录）
--   * 任务系统改为不消耗积分的统计（签到连续奖励 / 随机日常 / 在线 / 探索 / 观察 / 调色）
--   * 商店背包 + 像素屏障
-- 只执行一次；schema.sql 已同步为完整建表语句。

ALTER TABLE pixels ADD COLUMN barrier INTEGER NOT NULL DEFAULT 0;
ALTER TABLE pixels ADD COLUMN barrier_expires INTEGER NOT NULL DEFAULT 0;

ALTER TABLE user_stats ADD COLUMN checkin_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN max_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN online_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN regions_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN claims_total INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN palette_mask INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN checkin_streak INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_stats ADD COLUMN last_checkin_day TEXT NOT NULL DEFAULT '';

ALTER TABLE user_daily ADD COLUMN online INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_daily ADD COLUMN regions INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_daily ADD COLUMN inspected INTEGER NOT NULL DEFAULT 0;
ALTER TABLE user_daily ADD COLUMN palette_mask INTEGER NOT NULL DEFAULT 0;

CREATE TABLE IF NOT EXISTS user_regions (
  user_id INTEGER NOT NULL,
  region TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, region)
);

CREATE TABLE IF NOT EXISTS inventory (
  user_id INTEGER NOT NULL,
  item_id TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_id)
);

-- 旧临时账号的会话立即失效（密码为空 = 临时账号）
DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE password_hash IS NULL);
