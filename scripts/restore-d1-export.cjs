#!/usr/bin/env node
'use strict';

/**
 * 把 `wrangler d1 export pixelworld-db --remote --output backup.sql` 导出的 SQL
 * 还原成一个本地 SQLite 数据库（可直接给本地 Node 后端 `DATA_DIR=... npm start` 使用），
 * 并补齐 chunks / sectors 索引表（与 server/db.js 的 openDb 一致）。
 *
 * 用法：
 *   node scripts/restore-d1-export.cjs backup.sql data/pixelworld.db
 *   DATA_DIR="<abs>/data-restored" PORT=8788 npm start   # 用还原出来的库本地起后端
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const [, , input, outputArg] = process.argv;
if (!input) {
  console.error('用法: node scripts/restore-d1-export.cjs <backup.sql> [输出.db，默认 data/pixelworld.db]');
  process.exit(1);
}
const outPath = path.resolve(outputArg || path.join(__dirname, '..', 'data', 'pixelworld.db'));
if (!fs.existsSync(input)) {
  console.error('找不到输入文件:', input);
  process.exit(1);
}

fs.mkdirSync(path.dirname(outPath), { recursive: true });
for (const suffix of ['', '-wal', '-shm']) {
  try {
    fs.rmSync(outPath + suffix, { force: true });
  } catch {
    /* ignore */
  }
}

const sql = fs.readFileSync(input, 'utf8');
const raw = new DatabaseSync(outPath);
raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = OFF;');
raw.exec(sql);
raw.close();

// 用项目自己的 openDb 补齐新列 / 新表（chunks、sectors 等）并回填索引
const { openDb } = require('../server/db');
const db = openDb(outPath);
const count = (t) => Number(db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n) || 0;
const summary = {};
for (const t of ['users', 'sessions', 'pixels', 'chunks', 'sectors', 'user_stats', 'user_daily', 'task_claims', 'user_regions', 'inventory', 'kv']) {
  summary[t] = count(t);
}
// 把 SQLite 自增序列对齐到当前最大 id，避免新注册撞号
db.exec("UPDATE sqlite_sequence SET seq = (SELECT COALESCE(MAX(id), 0) FROM users) WHERE name = 'users'");
// 与线上一致：旧临时账号（password_hash 为空）的会话立即失效
const killed = db.prepare('DELETE FROM sessions WHERE user_id IN (SELECT id FROM users WHERE password_hash IS NULL)').run();
db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
db.close();

console.log('已还原到', outPath);
console.log(JSON.stringify(summary));
console.log('清理旧临时账号会话:', Number(killed.changes) || 0);
