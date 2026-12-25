// UID 迁移测试：旧库（users 无 uid 列）打开后自动回填，站长 CCief 固定拿 1 号，其余按注册先后递增
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { openDb, tx } = require('../server/db.js');
const game = require('../server/game.js');

let passed = 0;
function ok(name, cond, extra) {
  if (cond) {
    passed += 1;
    return;
  }
  console.error(`FAIL: ${name}`, extra === undefined ? '' : extra);
  assert.fail(name);
}

const dir = mkdtempSync(path.join(os.tmpdir(), 'pixelworld-uid-'));
const file = path.join(dir, 'pixelworld.db');

// 1) 造一个 16 色时代的老库：users 表没有 uid 列
{
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
    CREATE TABLE users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL COLLATE NOCASE UNIQUE,
      points INTEGER NOT NULL,
      last_regen INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      password_hash TEXT
    );
  `);
  const ins = db.prepare(
    'INSERT INTO users(username, points, last_regen, created_at, expires_at, password_hash) VALUES(?, 20, ?, ?, 0, NULL)'
  );
  // 站长账号不是 id 最小的，验证它依然拿 0000000001
  ins.run('alice', 1, 1000);
  ins.run('bob', 1, 2000);
  ins.run('CCief', 1, 3000);
  ins.run('carol', 1, 4000);
  db.close();
}

const db = openDb(file);
const users = db.prepare('SELECT id, username, uid FROM users ORDER BY id').all();
const byName = Object.fromEntries(users.map((u) => [u.username, Number(u.uid)]));
ok('legacy users all got a uid', users.every((u) => Number.isInteger(Number(u.uid)) && Number(u.uid) >= 1), users);
ok('CCief owns UID 0000000001', byName.CCief === 1, byName);
ok('other legacy accounts backfilled from 2 in id order', byName.alice === 2 && byName.bob === 3 && byName.carol === 4, byName);
ok('formatUid pads to 10 digits', game.formatUid(1) === 'UID0000000001' && game.formatUid(2147483647) === 'UID2147483647', game.formatUid(1));

// 2) 新账号从 5 开始顺序取号
const next1 = tx(db, () => {
  const uid = game.allocateUid(db);
  db.prepare(
    'INSERT INTO users(username, uid, points, last_regen, created_at, expires_at, password_hash) VALUES(?, ?, 20, ?, ?, 0, NULL)'
  ).run('dave', uid, 5000, 5000);
  return uid;
});
const next2 = tx(db, () => {
  const uid = game.allocateUid(db);
  db.prepare(
    'INSERT INTO users(username, uid, points, last_regen, created_at, expires_at, password_hash) VALUES(?, ?, 20, ?, ?, 0, NULL)'
  ).run('erin', uid, 6000, 6000);
  return uid;
});
ok('new account continues from 5', next1 === 5 && next2 === 6, { next1, next2 });

// 3) 再次打开同一个库：不会重复回填 / 不重复发号
db.close();
const db2 = openDb(file);
const erin = db2.prepare("SELECT uid FROM users WHERE username = 'erin'").get();
ok('reopen keeps existing uids', Number(erin.uid) === 6, erin);
const next3 = tx(db2, () => game.allocateUid(db2));
ok('reopen does not reuse issued uids', next3 === 7, next3);

// 4) 号段上限：2147483647 之后拒绝发号
db2.prepare("UPDATE kv SET v = '2147483647' WHERE k = 'next_uid'").run();
const last = tx(db2, () => game.allocateUid(db2));
ok('last available uid is 2147483647', last === 2147483647, last);
let exhausted = false;
try {
  tx(db2, () => game.allocateUid(db2));
} catch (err) {
  exhausted = err && err.code === 'UID_EXHAUSTED';
}
ok('allocating past 2147483647 is rejected', exhausted);
// 唯一索引存在
const idx = db2.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_users_uid'").get();
ok('uid has a unique index', !!idx);

db2.close();
console.log(`\nAll ${passed} uid migration tests passed.`);
