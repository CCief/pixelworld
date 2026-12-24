// 临时账号会话令牌：只把令牌的 SHA-256 存进 D1，明文只在注册响应里出现一次。

const encoder = new TextEncoder();

export async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(token)));
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function randomToken(bytes = 32) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  let bin = '';
  for (const b of arr) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export async function createSession(db, userId, now = Date.now()) {
  const token = randomToken(32);
  // expires_at 固定写 0：临时账号永久有效，不过期
  await db
    .prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, 0)')
    .bind(await hashToken(token), userId, now)
    .run();
  return { token };
}

/**
 * @returns {Promise<{ user?: object, error?: string, message?: string }>}
 */
export async function findSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) {
    return { error: 'UNAUTHORIZED', message: '请先点右上角「临时注册」' };
  }
  const key = await hashToken(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.username, u.points, u.last_regen, u.created_at, u.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ?`
    )
    .bind(key)
    .first();
  if (!row) return { error: 'UNAUTHORIZED', message: '登录凭据无效，请重新临时注册' };
  // 临时账号与登录凭据永久有效：不检查 expires_at
  return { user: row };
}

export async function deleteSession(db, token) {
  if (!token) return;
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
}
