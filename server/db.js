'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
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
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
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
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_pixels_chunk ON pixels(cx, cy);
CREATE INDEX IF NOT EXISTS idx_pixels_owner ON pixels(owner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 任务系统：每个账号的累计统计（成就任务进度）
CREATE TABLE IF NOT EXISTS user_stats (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  paint_total INTEGER NOT NULL DEFAULT 0,
  placed INTEGER NOT NULL DEFAULT 0,
  painted INTEGER NOT NULL DEFAULT 0,
  taken INTEGER NOT NULL DEFAULT 0,
  broke INTEGER NOT NULL DEFAULT 0,
  shields_added INTEGER NOT NULL DEFAULT 0,
  color_mask INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- 任务系统：每日任务进度（day 为北京时间 YYYY-MM-DD）
CREATE TABLE IF NOT EXISTS user_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  paint INTEGER NOT NULL DEFAULT 0,
  shields INTEGER NOT NULL DEFAULT 0,
  taken INTEGER NOT NULL DEFAULT 0,
  broke INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

-- 任务系统：奖励领取记录（每日任务 day=当天日期；成就任务 day=''）
CREATE TABLE IF NOT EXISTS task_claims (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  task_id TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  reward INTEGER NOT NULL DEFAULT 0,
  claimed_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, task_id, day)
);

CREATE INDEX IF NOT EXISTS idx_task_claims_user ON task_claims(user_id);
`;

/**
 * 旧版本（正式账号 + 密码）的数据库结构升级：
 * 如果 users 表还是旧结构且里面没有数据，自动删除旧表并按新结构重建；
 * 如果旧表里已有数据，宁可报错也不擅自迁移，避免丢数据。
 */
function upgradeLegacySchema(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (!cols.length) return;
  // 最早的版本是「正式账号 + 密码 + is_guest」结构（带 is_guest 列，且没有积分恢复字段）
  const legacy = cols.includes('is_guest') || !cols.includes('expires_at') || !cols.includes('username');
  if (!legacy) return;
  const count = Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
  if (count === 0) {
    db.exec('DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS users;');
    return;
  }
  throw new Error(
    '检测到旧版数据库结构（含 is_guest 字段）。新版只支持临时账号 / 正式账号，请先备份并删除 data/pixelworld.db* 文件后重启。'
  );
}

/**
 * 给旧于 v1.1 的库补上新加的列（v1.0 只有临时账号，没有 password_hash）。
 * 已有的临时账号保持 password_hash = NULL，继续按临时账号工作。
 */
function ensureColumns(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (cols.length && !cols.includes('password_hash')) {
    db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
  }
}

/**
 * 打开（或创建）SQLite 数据库。Node >= 22.5 自带 node:sqlite，无需 npm 依赖。
 * 所有数据（账号、积分、像素、护盾、令牌）都保存在本机这个文件里。
 */
function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  upgradeLegacySchema(db);
  db.exec(SCHEMA);
  ensureColumns(db);
  // 账号现已永久有效：把旧库里遗留的到期时间统一归零（0 = 永不过期），保留原有账号与像素数据
  db.exec('UPDATE users SET expires_at = 0 WHERE expires_at <> 0; UPDATE sessions SET expires_at = 0 WHERE expires_at <> 0;');
  db.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('rev', '0')").run();
  return db;
}

/**
 * 同步事务包装。业务逻辑全部是同步的，配合 Node 单线程天然串行。
 */
function tx(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* ignore */
    }
    throw err;
  }
}

module.exports = { openDb, tx };
