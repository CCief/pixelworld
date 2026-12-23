'use strict';

const crypto = require('node:crypto');

// ---------------------------------------------------------------------------
// 令牌与会话（所有账号都是临时账号：无密码，凭浏览器本地保存的令牌自动登录）
// ---------------------------------------------------------------------------

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function createSession(db, userId, ttlMs, now = Date.now()) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expiresAt = now + ttlMs;
  db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, ?)').run(
    hashToken(token),
    userId,
    now,
    expiresAt
  );
  return { token, expiresAt };
}

/**
 * @returns {{ user?: object, error?: string, message?: string }}
 */
function findSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) {
    return { error: 'UNAUTHORIZED', message: '请先点右上角「临时注册」' };
  }
  const key = hashToken(token);
  const now = Date.now();
  const row = db
    .prepare(
      `SELECT s.expires_at AS session_expires,
              u.id, u.username, u.points, u.last_regen, u.created_at, u.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .get(key);
  if (!row) return { error: 'UNAUTHORIZED', message: '登录凭据无效，请重新临时注册' };

  if (row.session_expires <= now) {
    db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(key);
    return { error: 'TEMP_EXPIRED', message: '临时账号已过期，请重新注册' };
  }
  if (row.expires_at && row.expires_at <= now) {
    return { error: 'TEMP_EXPIRED', message: '临时账号已过期，请重新注册' };
  }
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
