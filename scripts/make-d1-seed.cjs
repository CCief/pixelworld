#!/usr/bin/env node
'use strict';

/**
 * 把本机 data/pixelworld.db 的全部数据导出成 D1 可导入的 SQL：
 *   node scripts/make-d1-seed.cjs [输出文件，默认 cloudflare/seed.sql]
 * 然后：npx wrangler d1 execute pixelworld-db --remote --file=cloudflare/seed.sql
 *
 * 输出文件含用户数据与会话哈希，已在 .gitignore 里，不要提交。
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const ROOT = path.resolve(__dirname, '..');
const dbFile = process.env.DB_FILE || path.join(ROOT, 'data', 'pixelworld.db');
const outFile = path.resolve(process.argv[2] || path.join(ROOT, 'cloudflare', 'seed.sql'));

if (!fs.existsSync(dbFile)) {
  console.error('找不到本机数据库：' + dbFile);
  process.exit(1);
}

const db = new DatabaseSync(dbFile, { readOnly: true });

function q(v) {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (typeof v === 'boolean') return v ? '1' : '0';
  const buf = Buffer.isBuffer(v) ? v : Buffer.from(String(v), 'utf8');
  // 十六进制字面量可以安全处理任意字节（含单引号、换行、中文）
  return "CAST(X'" + buf.toString('hex') + "' AS TEXT)";
}

const lines = [];
lines.push('-- PixelWorld D1 seed generated from ' + path.basename(dbFile) + ' at ' + new Date().toISOString());
const hasTable = (name) =>
  !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const hasColumn = (table, col) =>
  db.prepare(`PRAGMA table_info(${table})`).all().some((r) => r.name === col);
const hasPassword = hasColumn('users', 'password_hash');
const hasTasks = hasTable('user_stats') && hasTable('user_daily') && hasTable('task_claims');
lines.push(
  'DELETE FROM pixels; DELETE FROM sessions; DELETE FROM users;' +
    (hasTasks ? ' DELETE FROM task_claims; DELETE FROM user_daily; DELETE FROM user_stats;' : '')
);

const users = db
  .prepare(
    `SELECT id, username, points, last_regen, created_at, expires_at${hasPassword ? ', password_hash' : ''} FROM users ORDER BY id`
  )
  .all();
for (const u of users) {
  lines.push(
    `INSERT INTO users(id, username, points, last_regen, created_at, expires_at${hasPassword ? ', password_hash' : ''}) VALUES(${q(u.id)}, ${q(u.username)}, ${q(u.points)}, ${q(u.last_regen)}, ${q(u.created_at)}, ${q(u.expires_at)}${hasPassword ? ', ' + q(u.password_hash) : ''});`
  );
}

const sessions = db.prepare('SELECT token_hash, user_id, created_at, expires_at FROM sessions').all();
for (const s of sessions) {
  lines.push(
    `INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(${q(s.token_hash)}, ${q(s.user_id)}, ${q(s.created_at)}, ${q(s.expires_at)});`
  );
}

const pixels = db.prepare('SELECT x, y, cx, cy, color, owner_id, shields, updated_at, rev FROM pixels').all();
for (const p of pixels) {
  lines.push(
    `INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, updated_at, rev) VALUES(${q(p.x)}, ${q(p.y)}, ${q(p.cx)}, ${q(p.cy)}, ${q(p.color)}, ${q(p.owner_id)}, ${q(p.shields)}, ${q(p.updated_at)}, ${q(p.rev)});`
  );
}

if (hasTasks) {
  for (const s of db.prepare('SELECT * FROM user_stats ORDER BY user_id').all()) {
    lines.push(
      `INSERT INTO user_stats(user_id, paint_total, placed, painted, taken, broke, shields_added, color_mask, updated_at) VALUES(${q(s.user_id)}, ${q(s.paint_total)}, ${q(s.placed)}, ${q(s.painted)}, ${q(s.taken)}, ${q(s.broke)}, ${q(s.shields_added)}, ${q(s.color_mask)}, ${q(s.updated_at)});`
    );
  }
  for (const d of db.prepare('SELECT * FROM user_daily ORDER BY user_id, day').all()) {
    lines.push(
      `INSERT INTO user_daily(user_id, day, paint, shields, taken, broke) VALUES(${q(d.user_id)}, ${q(d.day)}, ${q(d.paint)}, ${q(d.shields)}, ${q(d.taken)}, ${q(d.broke)});`
    );
  }
  for (const c of db.prepare('SELECT * FROM task_claims ORDER BY user_id, task_id, day').all()) {
    lines.push(
      `INSERT INTO task_claims(user_id, task_id, day, reward, claimed_at) VALUES(${q(c.user_id)}, ${q(c.task_id)}, ${q(c.day)}, ${q(c.reward)}, ${q(c.claimed_at)});`
    );
  }
}

const revRow = db.prepare("SELECT v FROM kv WHERE k = 'rev'").get();
const rev = revRow ? String(revRow.v) : '0';
lines.push(`UPDATE kv SET v = ${q(rev)} WHERE k = 'rev';`);
lines.push(`INSERT OR IGNORE INTO kv(k, v) VALUES('rev', ${q(rev)});`);
lines.push('DELETE FROM sqlite_sequence;');
lines.push(`INSERT INTO sqlite_sequence(name, seq) SELECT 'users', COALESCE(MAX(id), 0) FROM users;`);

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, lines.join('\n') + '\n', 'utf8');
db.close();

console.log(
  `已导出 ${users.length} 个账号、${sessions.length} 个会话、${pixels.length} 个像素（rev=${rev}）→ ${outFile}`
);
