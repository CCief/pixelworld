#!/usr/bin/env node
'use strict';

/**
 * 把本机 data/pixelworld.db 的全部数据导出成 D1 可导入的 SQL：
 *   node scripts/make-d1-seed.cjs [输出文件，默认 cloudflare/seed.sql]
 * 然后：npx wrangler d1 execute pixelworld-db --remote --file=cloudflare/seed.sql
 *
 * 按每张表实际存在的列动态导出，兼容新旧本地库结构。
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

const hasTable = (name) =>
  !!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
const colsOf = (table) => db.prepare(`PRAGMA table_info(${table})`).all().map((r) => r.name);

const DATA_TABLES = ['pixels', 'sessions', 'users', 'task_claims', 'user_daily', 'user_stats', 'user_regions', 'inventory'];
const tables = DATA_TABLES.filter(hasTable);

const lines = [];
lines.push('-- PixelWorld D1 seed generated from ' + path.basename(dbFile) + ' at ' + new Date().toISOString());
lines.push(tables.map((t) => `DELETE FROM ${t};`).join(' '));

const counts = {};
for (const table of tables) {
  const cols = colsOf(table);
  const order = cols.includes('id') ? 'id' : cols.includes('user_id') ? 'user_id' : cols[0];
  const rows = db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all();
  counts[table] = rows.length;
  for (const row of rows) {
    lines.push(
      `INSERT INTO ${table}(${cols.join(', ')}) VALUES(${cols.map((c) => q(row[c])).join(', ')});`
    );
  }
}

const revRow = hasTable('kv') ? db.prepare("SELECT v FROM kv WHERE k = 'rev'").get() : null;
const rev = revRow ? String(revRow.v) : '0';
lines.push(`UPDATE kv SET v = ${q(rev)} WHERE k = 'rev';`);
lines.push(`INSERT OR IGNORE INTO kv(k, v) VALUES('rev', ${q(rev)});`);
lines.push('DELETE FROM sqlite_sequence;');
lines.push("INSERT INTO sqlite_sequence(name, seq) SELECT 'users', COALESCE(MAX(id), 0) FROM users;");

fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, lines.join('\n') + '\n', 'utf8');
db.close();

console.log(
  `已导出 ${counts.users || 0} 个账号、${counts.sessions || 0} 个会话、${counts.pixels || 0} 个像素（rev=${rev}）→ ${outFile}`
);
console.log(
  `其余表：user_stats ${counts.user_stats || 0}、user_daily ${counts.user_daily || 0}、task_claims ${counts.task_claims || 0}、user_regions ${counts.user_regions || 0}、inventory ${counts.inventory || 0}`
);
