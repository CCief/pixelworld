'use strict';

const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// 令牌与会话
//   - 临时账号：没有密码，凭浏览器本地保存的令牌自动登录
//   - 正式账号：昵称 + 密码（PBKDF2-SHA256 加盐哈希），可在任意设备用密码重新登录
// ---------------------------------------------------------------------------

/** 与 functions/_lib/auth.js 保持一致，密码哈希格式因此两边通用 */
const PBKDF2_ITERATIONS = 30000;
const PBKDF2_KEYLEN = 32;

// 一个真实结构的假哈希：当昵称不存在或不是正式账号时也跑一次同样耗时的校验，避免时序泄露账号是否存在
const DUMMY_PASSWORD_HASH =
  'pbkdf2$30000$RJwjaRpXUik0brRVpi6uwA==$Grf7WTWE6/rY3qN30fParX8uRtj7w1Z5Pb3ZsWaoXnI=';

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(String(password), salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN, 'sha256');
  return `pbkdf2$${PBKDF2_ITERATIONS}$${salt.toString('base64')}$${hash.toString('base64')}`;
}

function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1000000) return false;
  let salt;
  let expected;
  try {
    salt = Buffer.from(parts[2], 'base64');
    expected = Buffer.from(parts[3], 'base64');
  } catch {
    return false;
  }
  if (!salt.length || expected.length !== PBKDF2_KEYLEN) return false;
  const actual = crypto.pbkdf2Sync(String(password), salt, iterations, expected.length, 'sha256');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/** 对不存在的账号 / 临时账号做一次等价耗时的校验，结果恒为 false */
function dummyVerify(password) {
  verifyPassword(password, DUMMY_PASSWORD_HASH);
  return false;
}

function createSession(db, userId, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  // expires_at 固定写 0：账号与登录凭据永久有效，不过期
  db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)').run(
    hashToken(token),
    userId,
    now,
    0
  );
  return { token };
}

/**
 * @returns {{ user?: object, error?: string, message?: string }}
 */
function findSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) {
    return { error: 'UNAUTHORIZED', message: '请先登录或点「临时体验」' };
  }
  const key = hashToken(token);
  const row = db
    .prepare(
      `SELECT u.id, u.username, u.points, u.last_regen, u.created_at, u.expires_at,
              (u.password_hash IS NOT NULL) AS has_password
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(key);
  if (!row) return { error: 'UNAUTHORIZED', message: '登录凭据无效，请重新登录或临时体验' };
  // 账号与登录凭据永久有效：不检查 expires_at
  return { user: row };
}

function deleteSession(db, token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

module.exports = {
  hashToken,
  hashPassword,
  verifyPassword,
  dummyVerify,
  createSession,
  findSessionUser,
  deleteSession,
};
