// 账号与会话令牌（只保留正式账号：昵称 + 密码）
// 密码用 PBKDF2-SHA256 加盐哈希存在 users.password_hash；可在任意设备用密码重新登录。
// 只把令牌的 SHA-256 存进 D1，明文只在注册/登录响应里出现一次。

const encoder = new TextEncoder();

/** 与 server/auth.js 保持一致，密码哈希格式因此两边通用 */
const PBKDF2_ITERATIONS = 30000;
const PBKDF2_KEYLEN = 32;

// 一个真实结构的假哈希：当昵称不存在时也跑一次同样耗时的校验，避免时序泄露账号是否存在
const DUMMY_PASSWORD_HASH =
  'pbkdf2$30000$RJwjaRpXUik0brRVpi6uwA==$Grf7WTWE6/rY3qN30fParX8uRtj7w1Z5Pb3ZsWaoXnI=';

export async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(String(token)));
  let hex = '';
  for (const b of new Uint8Array(digest)) hex += b.toString(16).padStart(2, '0');
  return hex;
}

function bytesToBase64(bytes) {
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function base64ToBytes(str) {
  const bin = atob(str);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function derivePassword(password, salt, iterations, bits) {
  const key = await crypto.subtle.importKey('raw', encoder.encode(String(password)), 'PBKDF2', false, ['deriveBits']);
  const buf = await crypto.subtle.deriveBits({ name: 'PBKDF2', salt, iterations, hash: 'SHA-256' }, key, bits);
  return new Uint8Array(buf);
}

export async function hashPassword(password) {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const hash = await derivePassword(password, salt, PBKDF2_ITERATIONS, PBKDF2_KEYLEN * 8);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(hash)}`;
}

export async function verifyPassword(password, stored) {
  if (!stored || typeof stored !== 'string') return false;
  const parts = stored.split('$');
  if (parts.length !== 4 || parts[0] !== 'pbkdf2') return false;
  const iterations = Number(parts[1]);
  if (!Number.isInteger(iterations) || iterations < 1000 || iterations > 1000000) return false;
  let salt;
  let expected;
  try {
    salt = base64ToBytes(parts[2]);
    expected = base64ToBytes(parts[3]);
  } catch {
    return false;
  }
  if (!salt.length || expected.length !== PBKDF2_KEYLEN) return false;
  const actual = await derivePassword(password, salt, iterations, expected.length * 8);
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

/** 对不存在的账号做一次等价耗时的校验，结果恒为 false */
export async function dummyVerify(password) {
  await verifyPassword(password, DUMMY_PASSWORD_HASH);
  return false;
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
  // expires_at 固定写 0：登录凭据永久有效，不过期
  await db
    .prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, 0)')
    .bind(await hashToken(token), userId, now)
    .run();
  return { token };
}

/**
 * 只认有密码的正式账号；旧版本遗留的临时账号（password_hash 为空）会话一律失效。
 * @returns {Promise<{ user?: object, error?: string, message?: string }>}
 */
export async function findSessionUser(db, token) {
  if (!token || typeof token !== 'string' || token.length > 200) {
    return { error: 'UNAUTHORIZED', message: '请先登录' };
  }
  const key = await hashToken(token);
  const row = await db
    .prepare(
      `SELECT u.id, u.username, u.points, u.last_regen, u.created_at, u.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.token_hash = ? AND u.password_hash IS NOT NULL`
    )
    .bind(key)
    .first();
  if (!row) return { error: 'UNAUTHORIZED', message: '登录已失效，请重新登录' };
  // 登录凭据永久有效：不检查 expires_at
  return { user: row };
}

export async function deleteSession(db, token) {
  if (!token) return;
  await db.prepare('DELETE FROM sessions WHERE token_hash = ?').bind(await hashToken(token)).run();
}
