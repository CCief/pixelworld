'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const G = require('./config');

const SCHEMA = `
CREATE TABLE IF NOT EXISTS kv (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL
);

-- 账号：昵称 + 密码（正式账号，永久有效）
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  username TEXT NOT NULL COLLATE NOCASE UNIQUE,
  uid INTEGER,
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
  barrier INTEGER NOT NULL DEFAULT 0,
  barrier_expires INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  rev INTEGER NOT NULL,
  PRIMARY KEY (x, y)
) WITHOUT ROWID;

CREATE INDEX IF NOT EXISTS idx_pixels_chunk ON pixels(cx, cy);
CREATE INDEX IF NOT EXISTS idx_pixels_owner ON pixels(owner_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

-- 任务系统：每个账号的累计统计
CREATE TABLE IF NOT EXISTS user_stats (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  paint_total INTEGER NOT NULL DEFAULT 0,
  placed INTEGER NOT NULL DEFAULT 0,
  painted INTEGER NOT NULL DEFAULT 0,
  taken INTEGER NOT NULL DEFAULT 0,
  broke INTEGER NOT NULL DEFAULT 0,
  shields_added INTEGER NOT NULL DEFAULT 0,
  color_mask INTEGER NOT NULL DEFAULT 0,
  checkin_total INTEGER NOT NULL DEFAULT 0,
  max_streak INTEGER NOT NULL DEFAULT 0,
  online_total INTEGER NOT NULL DEFAULT 0,
  regions_total INTEGER NOT NULL DEFAULT 0,
  claims_total INTEGER NOT NULL DEFAULT 0,
  palette_mask INTEGER NOT NULL DEFAULT 0,
  checkin_streak INTEGER NOT NULL DEFAULT 0,
  last_checkin_day TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

-- 任务系统：每日进度（day 为北京时间 YYYY-MM-DD）
CREATE TABLE IF NOT EXISTS user_daily (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  day TEXT NOT NULL,
  paint INTEGER NOT NULL DEFAULT 0,
  shields INTEGER NOT NULL DEFAULT 0,
  taken INTEGER NOT NULL DEFAULT 0,
  broke INTEGER NOT NULL DEFAULT 0,
  online INTEGER NOT NULL DEFAULT 0,
  regions INTEGER NOT NULL DEFAULT 0,
  inspected INTEGER NOT NULL DEFAULT 0,
  palette_mask INTEGER NOT NULL DEFAULT 0,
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

-- 探索过的区域（每 1000×1000 世界坐标为一格，每个账号只记一次）
CREATE TABLE IF NOT EXISTS user_regions (
  user_id INTEGER NOT NULL,
  region TEXT NOT NULL,
  day TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, region)
);

-- 商店背包：可叠加道具记数量，一次性道具（线画笔/面画笔）记 1
CREATE TABLE IF NOT EXISTS inventory (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  item_id TEXT NOT NULL,
  qty INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, item_id)
);

-- 区域保护：每次购买记一条，mode 为 NULL / expires_at = 0 表示尚未使用的兑换券
--   mode = 'all'  保护该用户拥有的所有像素；mode = 'area' 保护矩形区域 x1..x2, y1..y2
--   使用后 expires_at = 使用时刻 + 5 小时，n_left 为还能抵挡的攻击次数
CREATE TABLE IF NOT EXISTS protections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  mode TEXT,
  x1 INTEGER NOT NULL DEFAULT 0,
  y1 INTEGER NOT NULL DEFAULT 0,
  x2 INTEGER NOT NULL DEFAULT 0,
  y2 INTEGER NOT NULL DEFAULT 0,
  n_total INTEGER NOT NULL,
  n_left INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL DEFAULT 0,
  hours INTEGER NOT NULL DEFAULT 5,
  kind TEXT NOT NULL DEFAULT 'pool'
);

CREATE INDEX IF NOT EXISTS idx_protections_user ON protections(user_id);
CREATE INDEX IF NOT EXISTS idx_protections_active ON protections(expires_at, n_left);

-- 新手活动发卡记录（防刷）：统计每个 IP / 全服每 24 小时送出多少张新手保护卡
CREATE TABLE IF NOT EXISTS gift_grants (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ip TEXT NOT NULL DEFAULT '',
  user_id INTEGER NOT NULL,
  cards INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_gift_grants_ip ON gift_grants(ip, created_at);
CREATE INDEX IF NOT EXISTS idx_gift_grants_time ON gift_grants(created_at);

-- 画布索引：让同步轮询不再扫描 pixels 表
--   chunks  : 每个非空区块一行；sectors : 每 16×16 个区块（1024×1024 像素）一行
CREATE TABLE IF NOT EXISTS chunks (
  cx INTEGER NOT NULL,
  cy INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cx, cy)
) WITHOUT ROWID;

CREATE TABLE IF NOT EXISTS sectors (
  sx INTEGER NOT NULL,
  sy INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sx, sy)
) WITHOUT ROWID;
`;

function tableColumns(db, table) {
  return db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);
}

/** 旧库升级：缺的列补上（默认值与原表一致），旧数据保留 */
function ensureColumns(db) {
  const wanted = [
    ['users', 'password_hash', 'TEXT'],
    ['users', 'uid', 'INTEGER'],
    ['protections', 'hours', 'INTEGER NOT NULL DEFAULT 5'],
    ['protections', 'kind', "TEXT NOT NULL DEFAULT 'pool'"],
    ['pixels', 'barrier', 'INTEGER NOT NULL DEFAULT 0'],
    ['pixels', 'barrier_expires', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'checkin_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'max_streak', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'online_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'regions_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'claims_total', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'palette_mask', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'checkin_streak', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_stats', 'last_checkin_day', "TEXT NOT NULL DEFAULT ''"],
    ['user_daily', 'online', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_daily', 'regions', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_daily', 'inspected', 'INTEGER NOT NULL DEFAULT 0'],
    ['user_daily', 'palette_mask', 'INTEGER NOT NULL DEFAULT 0'],
  ];
  const cache = new Map();
  for (const [table, col, ddl] of wanted) {
    if (!cache.has(table)) cache.set(table, new Set(tableColumns(db, table)));
    const cols = cache.get(table);
    if (cols.size && !cols.has(col)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${ddl}`);
      cols.add(col);
    }
  }
}

/**
 * 打开（或创建）SQLite 数据库。Node >= 22.5 自带 node:sqlite，无需 npm 依赖。
 */
function openDb(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec('PRAGMA foreign_keys = ON');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  ensureColumns(db);
  migrateUids(db);
  // 账号现已永久有效：把旧库里遗留的到期时间统一归零（0 = 永不过期）
  db.exec('UPDATE users SET expires_at = 0 WHERE expires_at <> 0; UPDATE sessions SET expires_at = 0 WHERE expires_at <> 0;');
  db.prepare("INSERT OR IGNORE INTO kv(k, v) VALUES('rev', '0')").run();
  backfillCanvasIndex(db);
  migratePalette32(db);
  return db;
}

/** 旧库升级：chunks / sectors 为空时从 pixels 回填一次（与 D1 迁移等价） */
function backfillCanvasIndex(db) {
  const sectorChunks = G.SECTOR_CHUNKS || 16;
  const chunks = Number(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n) || 0;
  const pixels = Number(db.prepare('SELECT COUNT(*) AS n FROM pixels').get().n) || 0;
  if (chunks === 0 && pixels > 0) {
    db.exec(
      `INSERT OR IGNORE INTO chunks(cx, cy, rev, updated_at)
       SELECT cx, cy, MAX(rev), MAX(updated_at) FROM pixels GROUP BY cx, cy`
    );
  }
  const sectors = Number(db.prepare('SELECT COUNT(*) AS n FROM sectors').get().n) || 0;
  const chunkCount = Number(db.prepare('SELECT COUNT(*) AS n FROM chunks').get().n) || 0;
  if (sectors === 0 && chunkCount > 0) {
    db.prepare(
      `INSERT OR IGNORE INTO sectors(sx, sy, rev)
       SELECT CAST(cx / ? AS INTEGER), CAST(cy / ? AS INTEGER), MAX(rev)
       FROM chunks GROUP BY CAST(cx / ? AS INTEGER), CAST(cy / ? AS INTEGER)`
    ).run(sectorChunks, sectorChunks, sectorChunks, sectorChunks);
  }
}

// 调色板 16 色 → 32 色（0~15 纯色 + 16~31 淡色）的一次性升级：
// 把旧颜色索引换成新调色板里最接近的颜色（尽量保持原来的观感），重映射调色盘 bitmask，
// 并把所有区块/扇区的 rev 置为同一个更大的新值，让在线客户端下次同步时重新拉取颜色。
// 旧 → 新：白 0→0 / 浅灰 1→18 / 中灰 2→2 / 深灰 3→17 / 黑 4→1 / 红 5→4 / 橙 6→5 /
//          黄 7→6 / 草绿 8→7 / 青绿 9→9 / 天蓝 10→10 / 蓝 11→11 / 紫 12→13 /
//          粉 13→14 / 棕 14→3 / 米 15→16
const PALETTE_32_MAP = [0, 18, 2, 17, 1, 4, 5, 6, 7, 9, 10, 11, 13, 14, 3, 16];
const PALETTE_32_MARK = 'palette_32';

function remapLegacyPaletteMask(mask) {
  const m = Number(mask) || 0;
  let out = 0;
  for (let i = 0; i < PALETTE_32_MAP.length; i++) {
    if (m & (1 << i)) out |= 1 << PALETTE_32_MAP[i];
  }
  return out | 0;
}

function migratePalette32(db) {
  if (db.prepare('SELECT v FROM kv WHERE k = ?').get(PALETTE_32_MARK)) return;
  tx(db, () => {
    const setColor = db.prepare('UPDATE pixels SET color = ? WHERE color = ?');
    for (let old = 0; old < PALETTE_32_MAP.length; old++) {
      if (PALETTE_32_MAP[old] !== old) setColor.run(PALETTE_32_MAP[old], old);
    }
    for (const table of ['user_stats', 'user_daily']) {
      const rows = db.prepare(`SELECT rowid AS rid, palette_mask AS mask FROM ${table}`).all();
      const upd = db.prepare(`UPDATE ${table} SET palette_mask = ? WHERE rowid = ?`);
      for (const row of rows) {
        const next = remapLegacyPaletteMask(row.mask);
        if (next !== (Number(row.mask) || 0)) upd.run(next, row.rid);
      }
    }
    // 只有画布上已有像素时才需要推进 rev（全新空库保持 rev = 0，首个像素仍是 1）
    const hasPixels = Number(db.prepare('SELECT COUNT(*) AS n FROM pixels').get().n) > 0;
    if (hasPixels) {
      const revRow = db.prepare("SELECT v FROM kv WHERE k = 'rev'").get();
      const nextRev = (Number(revRow && revRow.v) || 0) + 1;
      db.prepare('UPDATE chunks SET rev = ?').run(nextRev);
      db.prepare('UPDATE sectors SET rev = ?').run(nextRev);
      db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(nextRev));
    }
    db.prepare("INSERT OR REPLACE INTO kv(k, v) VALUES(?, '1')").run(PALETTE_32_MARK);
  });
}

/**
 * 账号 UID：从 1 开始按注册顺序分配，全站唯一（展示为 UID0000000001 ~ UID2147483647）。
 * - 旧库首次升级：按注册先后回填；站长账号固定拿 0000000001，其余从 0000000002 起
 * - 新账号：由 allocateUid 从 kv.next_uid 顺序取号，不复用已发出的号
 */
const UID_MARK = 'uid_v1';

function migrateUids(db) {
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_users_uid ON users(uid)');
  if (db.prepare('SELECT 1 AS x FROM kv WHERE k = ?').get(UID_MARK)) return;
  tx(db, () => {
    const taken = new Set(
      db
        .prepare('SELECT uid FROM users WHERE uid IS NOT NULL')
        .all()
        .map((r) => Number(r.uid))
    );
    const pending = db.prepare('SELECT id, username FROM users WHERE uid IS NULL ORDER BY id').all();
    const setUid = db.prepare('UPDATE users SET uid = ? WHERE id = ?');
    let next = G.UID_MIN;
    const take = () => {
      while (taken.has(next)) next++;
      const value = next;
      taken.add(value);
      next++;
      return value;
    };
    if (pending.length) {
      const ownerName = String(G.UID_OWNER_USERNAME || '').toLowerCase();
      const owner = pending.find((r) => String(r.username || '').toLowerCase() === ownerName);
      // 站长账号优先拿 0000000001（若该号还没被占用）
      if (owner && !taken.has(G.UID_MIN)) {
        setUid.run(G.UID_MIN, owner.id);
        taken.add(G.UID_MIN);
        pending.splice(pending.indexOf(owner), 1);
      }
      for (const row of pending) {
        if (next > G.UID_MAX) break; // 号段用尽（理论上不会发生）
        setUid.run(take(), row.id);
      }
    }
    const maxUid = Number(db.prepare('SELECT COALESCE(MAX(uid), 0) AS m FROM users').get().m) || 0;
    const nextUid = Math.max(maxUid + 1, G.UID_MIN);
    db.prepare("INSERT OR REPLACE INTO kv(k, v) VALUES('next_uid', ?)").run(String(nextUid));
    db.prepare("INSERT OR REPLACE INTO kv(k, v) VALUES(?, '1')").run(UID_MARK);
  });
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
