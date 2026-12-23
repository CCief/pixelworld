'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 所有账号都是临时账号：没有密码、没有邮箱，只有昵称、积分、创建/到期时间
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  points INTEGER NOT NULL,
  last_regen INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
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
`;

/**
 * 旧版本（正式账号 + 密码）的数据库结构升级：
 * 如果 users 表还是旧结构且里面没有数据，自动删除旧表并按新结构重建；
 * 如果旧表里已有数据，宁可报错也不擅自迁移，避免丢数据。
 */
function upgradeLegacySchema(db) {
  const cols = db.prepare('PRAGMA table_info(users)').all().map((r) => r.name);
  if (!cols.length) return;
  const legacy = cols.includes('password_hash') || cols.includes('is_guest') || !cols.includes('expires_at');
  if (!legacy) return;
  const count = Number(db.prepare('SELECT COUNT(*) AS n FROM users').get().n);
  if (count === 0) {
    db.exec('DROP TABLE IF EXISTS sessions; DROP TABLE IF EXISTS users;');
    return;
  }
  throw new Error(
    '检测到旧版数据库结构（含正式账号/密码字段）。新版只支持临时账号，请先备份并删除 data/pixelworld.db* 文件后重启。'
  );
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
  // 临时账号现已改为永久有效：把旧库里遗留的到期时间统一归零（0 = 永不过期），保留原有账号与像素数据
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
