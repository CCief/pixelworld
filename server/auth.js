'use strict';

const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// 令牌与会话（所有账号都是临时账号：无密码，凭浏览器本地保存的令牌自动登录）
// ---------------------------------------------------------------------------

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  // expires_at 固定写 0：临时账号永久有效，不过期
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
    return { error: 'UNAUTHORIZED', message: '请先点右上角「临时注册」' };
  }
  const key = hashToken(token);
  const row = db
    .prepare(
      `SELECT s.expires_at AS session_expires,
              u.id, u.username, u.points, u.last_regen, u.created_at, u.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(key);
  if (!row) return { error: 'UNAUTHORIZED', message: '登录凭据无效，请重新临时注册' };
  // 临时账号与登录凭据永久有效：不再检查 expires_at（旧库里的历史到期时间也一并忽略）
  return { user: row };
}

function deleteSession(db, token) {
  if (!token) return;
  db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(hashToken(token));
}

module.exports = {
  hashToken,
  createSession,
  findSessionUser,
  deleteSession,
};
