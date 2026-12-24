-- PixelWorld · Cloudflare D1 schema
-- 与本地 Node 版 server/db.js 的表结构一致，额外加了一张仅用于写入并发保护的 _guard 表。

CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 账号：
--   password_hash IS NULL  → 临时账号（无密码，凭浏览器本地令牌自动登录）
--   password_hash 非 NULL  → 正式账号（昵称 + 密码，任意设备可登录）
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  points INTEGER NOT NULL,
  last_regen INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  password_hash TEXT
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pixels (
  x INTEGER NOT NULL,
  y INTEGER NOT NULL,
  cx INTEGER NOT NULL,
  cy INTEGER NOT NULL,
  color INTEGER NOT NULL,
  owner_id INTEGER NOT NULL,
  shields INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (x, y)
);

CREATE INDEX IF NOT EXISTS idx_pixels_chunk ON pixels(cx, cy);
CREATE INDEX IF NOT EXISTS idx_pixels_owner ON pixels(owner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 并发保护：D1 没有交互式事务，写入时先在同一个 batch 里插入 _guard(0, 1)。
-- 如果读取到的用户积分/像素版本/全局 rev 已被别人改动，CHECK 约束会失败并让整个 batch 回滚。
CREATE TABLE IF NOT EXISTS _guard (
  id INTEGER PRIMARY KEY CHECK (id = 0),
  ok INTEGER NOT NULL CHECK (ok = 1)
);

INSERT OR IGNORE INTO kv(k, v) VALUES('rev', '0');
