// Cloudflare Pages Functions 入口：/api/* 全部走这里，数据存 D1（绑定变量 env.DB）。
// 路由与响应格式与本地 Node 版 server/index.js 完全一致，前端不需要改动。

import { G } from '../_lib/config.js';
import { HttpError } from '../_lib/errors.js';
import * as auth from '../_lib/auth.js';
import * as game from '../_lib/game.js';

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

function json(status, data) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    },
  });
}

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

async function readJson(request, limit = 16 * 1024) {
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, 'BODY_TOO_LARGE', '请求内容过大');
  if (!text) return {};
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    throw new HttpError(400, 'BAD_JSON', '请求格式错误');
  }
}

function bearerToken(request) {
  const header = request.headers.get('authorization');
  if (typeof header !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : '';
}

async function requireUserId(db, request) {
  const result = await auth.findSessionUser(db, bearerToken(request));
  if (!result.user) {
    throw new HttpError(401, result.error || 'UNAUTHORIZED', result.message || '请先临时注册');
  }
  return result.user.id;
}

// ---------------------------------------------------------------------------
// 简易内存限流（每个 Worker 实例独立计数；D1 写入本身由积分经济约束）
// ---------------------------------------------------------------------------

function createLimiter(capacity, refillPerSecond) {
  const buckets = new Map();
  let lastSweep = Date.now();
  return function take(key) {
    const now = Date.now();
    if (now - lastSweep > 10 * 60 * 1000) {
      lastSweep = now;
      for (const [k, b] of buckets) {
        if (now - b.updated > 60 * 60 * 1000) buckets.delete(k);
      }
    }
    let b = buckets.get(key);
    if (!b) {
      b = { tokens: capacity, updated: now };
      buckets.set(key, b);
    }
    b.tokens = Math.min(capacity, b.tokens + ((now - b.updated) / 1000) * refillPerSecond);
    b.updated = now;
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  };
}

const limitRegister = createLimiter(60, 60 / 3600); // 注册（临时或正式）：每小时 60 个 / IP
const limitWrite = createLimiter(90, 3); // 写下像素：突发 90 次，之后每秒 3 次 / IP
const limitLogin = createLimiter(20, 20 / 60); // 正式账号登录：突发 20 次，之后每 3 秒 1 次 / IP

// ---------------------------------------------------------------------------
// 临时账号
// ---------------------------------------------------------------------------

const USERNAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,16}$/;

function generateTempUsername() {
  const bytes = new Uint8Array(3);
  crypto.getRandomValues(bytes);
  let hex = '';
  for (const b of bytes) hex += b.toString(16).padStart(2, '0');
  return '游客' + hex.slice(0, 5);
}

async function createTempAccount(db, username) {
  const now = Date.now();
  const expiresAt = G.TEMP_TTL_MS > 0 ? now + G.TEMP_TTL_MS : 0;
  const insert = db.prepare(
    'INSERT INTO users(username, points, last_regen, created_at, expires_at) VALUES(?, ?, ?, ?, ?)'
  );

  if (username) {
    try {
      const info = await insert.bind(username, G.START_POINTS, now, now, expiresAt).run();
      return { id: Number(info.meta.last_row_id), now };
    } catch (err) {
      if (/UNIQUE/i.test(String(err && err.message))) {
        throw new HttpError(409, 'USERNAME_TAKEN', '这个昵称刚被别人用了，换一个或者留空随机生成吧');
      }
      throw err;
    }
  }

  for (let attempt = 0; attempt < 10; attempt++) {
    try {
      const info = await insert.bind(generateTempUsername(), G.START_POINTS, now, now, expiresAt).run();
      return { id: Number(info.meta.last_row_id), now };
    } catch (err) {
      if (!/UNIQUE/i.test(String(err && err.message))) throw err;
    }
  }
  throw new HttpError(500, 'REGISTER_FAILED', '创建临时账号失败，请重试');
}

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new HttpError(400, 'INVALID_PASSWORD', '密码至少 6 位');
  }
  if (password.length > 64) {
    throw new HttpError(400, 'INVALID_PASSWORD', '密码最多 64 位');
  }
}

/** 正式账号：昵称 + 密码（PBKDF2 加盐哈希存进 users.password_hash），永久有效 */
async function createRegularAccount(db, username, password) {
  const now = Date.now();
  const passwordHash = await auth.hashPassword(password);
  try {
    const info = await db
      .prepare(
        'INSERT INTO users(username, points, last_regen, created_at, expires_at, password_hash) VALUES(?, ?, ?, ?, 0, ?)'
      )
      .bind(username, G.START_POINTS, now, now, passwordHash)
      .run();
    return { id: Number(info.meta.last_row_id), now };
  } catch (err) {
    if (/UNIQUE/i.test(String(err && err.message))) {
      throw new HttpError(409, 'USERNAME_TAKEN', '这个昵称已经被使用了，换一个吧');
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// 查询参数解析
// ---------------------------------------------------------------------------

function parseIntParam(url, name) {
  const raw = url.searchParams.get(name);
  if (raw === null || !/^-?\d{1,15}$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

function parseBBox(url) {
  const x1 = parseIntParam(url, 'x1');
  const y1 = parseIntParam(url, 'y1');
  const x2 = parseIntParam(url, 'x2');
  const y2 = parseIntParam(url, 'y2');
  if (x1 === null || y1 === null || x2 === null || y2 === null) {
    throw new HttpError(400, 'INVALID_BBOX', '视野范围参数无效');
  }
  if (x1 > x2 || y1 > y2) throw new HttpError(400, 'INVALID_BBOX', '视野范围参数无效');
  const max = G.WORLD_SIZE - 1;
  return {
    x1: Math.min(Math.max(x1, 0), max),
    y1: Math.min(Math.max(y1, 0), max),
    x2: Math.min(Math.max(x2, 0), max),
    y2: Math.min(Math.max(y2, 0), max),
  };
}

function parseBBoxValues(obj) {
  const raw = ['x1', 'y1', 'x2', 'y2'].map((k) => obj && obj[k]);
  if (raw.some((v) => typeof v !== 'number' || !Number.isSafeInteger(v))) {
    throw new HttpError(400, 'INVALID_BBOX', '视野范围参数无效');
  }
  const [x1, y1, x2, y2] = raw;
  if (x1 > x2 || y1 > y2) throw new HttpError(400, 'INVALID_BBOX', '视野范围参数无效');
  const max = G.WORLD_SIZE - 1;
  return {
    x1: Math.min(Math.max(x1, 0), max),
    y1: Math.min(Math.max(y1, 0), max),
    x2: Math.min(Math.max(x2, 0), max),
    y2: Math.min(Math.max(y2, 0), max),
  };
}

function parseKeys(url) {
  const raw = url.searchParams.get('keys') || '';
  if (!raw.trim()) return [];
  const parts = raw.split(';').map((s) => s.trim()).filter(Boolean);
  if (!parts.length) return [];
  if (parts.length > G.MAX_CHUNK_KEYS) {
    throw new HttpError(400, 'TOO_MANY_KEYS', `一次最多请求 ${G.MAX_CHUNK_KEYS} 个区块`);
  }
  const keys = [];
  for (const part of parts) {
    const m = /^(\d{1,10}),(\d{1,10})$/.exec(part);
    if (!m) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
    keys.push([Number(m[1]), Number(m[2])]);
  }
  return keys;
}

// ---------------------------------------------------------------------------
// 路由
// ---------------------------------------------------------------------------

async function handleRequest(request, env, url) {
  const db = env.DB;
  const method = request.method || 'GET';
  const route = `${method} ${decodeURIComponent(url.pathname)}`;
  const ip = request.headers.get('cf-connecting-ip') || 'unknown';

  if (route === 'GET /api/health') return json(200, { ok: true, time: Date.now() });

  if (route === 'GET /api/meta') return json(200, game.getMeta());

  // 唯一入口：临时注册（可选昵称；无密码、无邮箱、无登录接口）
  if (route === 'POST /api/register') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    if (username && !USERNAME_RE.test(username)) {
      throw new HttpError(400, 'INVALID_USERNAME', '昵称需为 2~16 位中文、字母、数字、下划线或短横线');
    }
    if (!limitRegister(ip)) throw new HttpError(429, 'RATE_LIMITED', '注册太频繁，请稍后再试');
    const created = await createTempAccount(db, username);
    const session = await auth.createSession(db, created.id, created.now);
    return json(201, { token: session.token, user: await game.getMe(db, created.id) });
  }

  // 正式账号：注册（昵称 + 密码，之后可在任意设备登录）
  if (route === 'POST /api/account/register') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !USERNAME_RE.test(username)) {
      throw new HttpError(400, 'INVALID_USERNAME', '昵称需为 2~16 位中文、字母、数字、下划线或短横线');
    }
    validatePassword(password);
    if (!limitRegister(ip)) throw new HttpError(429, 'RATE_LIMITED', '注册太频繁，请稍后再试');
    const created = await createRegularAccount(db, username, password);
    const session = await auth.createSession(db, created.id, created.now);
    return json(201, { token: session.token, user: await game.getMe(db, created.id) });
  }

  // 正式账号：登录（昵称 + 密码）
  if (route === 'POST /api/account/login') {
    const body = await readJson(request);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password) throw new HttpError(400, 'MISSING_FIELDS', '请输入昵称和密码');
    if (!limitLogin(ip)) throw new HttpError(429, 'RATE_LIMITED', '尝试太频繁，请稍后再试');
    const row = await db.prepare('SELECT * FROM users WHERE username = ?').bind(username).first();
    if (!row || !row.password_hash) {
      await auth.dummyVerify(password); // 与正常校验耗时一致，不泄露昵称是否存在
      throw new HttpError(401, 'INVALID_CREDENTIALS', '昵称或密码不正确');
    }
    if (!(await auth.verifyPassword(password, row.password_hash))) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', '昵称或密码不正确');
    }
    const session = await auth.createSession(db, row.id, Date.now());
    return json(200, { token: session.token, user: await game.getMe(db, row.id) });
  }

  if (route === 'POST /api/logout') {
    const token = bearerToken(request);
    if (token) await auth.deleteSession(db, token);
    return json(200, { ok: true });
  }

  if (route === 'GET /api/me') {
    const userId = await requireUserId(db, request);
    return json(200, { user: await game.getMe(db, userId) });
  }

  if (route === 'POST /api/paint') {
    const userId = await requireUserId(db, request);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(request);
    return json(200, await game.paintPixel(db, userId, body.x, body.y, body.color));
  }

  if (route === 'POST /api/protect') {
    const userId = await requireUserId(db, request);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(request);
    return json(200, await game.protectPixel(db, userId, body.x, body.y));
  }

  if (route === 'GET /api/tasks') {
    const userId = await requireUserId(db, request);
    return json(200, await game.listTasks(db, userId));
  }

  if (route === 'POST /api/tasks/claim') {
    const userId = await requireUserId(db, request);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(request);
    return json(200, await game.claimTask(db, userId, body.id));
  }

  if (route === 'POST /api/sync') {
    const body = await readJson(request, 64 * 1024);
    const bbox = parseBBoxValues(body);
    const sync = await game.syncView(db, {
      ...bbox,
      cx: typeof body.cx === 'number' && Number.isFinite(body.cx) ? body.cx : undefined,
      cy: typeof body.cy === 'number' && Number.isFinite(body.cy) ? body.cy : undefined,
      have: body.have,
    });
    const out = {
      chunkMeta: sync.chunkMeta,
      chunks: sync.chunks,
      truncated: sync.truncated,
      more: sync.more,
    };
    if (body.bootstrap) {
      out.meta = game.getMeta();
      const token = bearerToken(request);
      if (token) {
        const found = await auth.findSessionUser(db, token);
        if (found.user) {
          out.user = await game.getMe(db, found.user.id);
          out.tasks = await game.listTasks(db, found.user.id);
        } else out.sessionInvalid = true;
      }
    }
    return json(200, out);
  }

  if (route === 'GET /api/chunks/meta') {
    const bbox = parseBBox(url);
    return json(200, await game.getChunkMeta(db, bbox.x1, bbox.y1, bbox.x2, bbox.y2));
  }

  if (route === 'GET /api/chunks/data') {
    const keys = parseKeys(url);
    return json(200, await game.getChunkData(db, keys));
  }

  throw new HttpError(404, 'NOT_FOUND', '接口不存在');
}

export async function onRequest(context) {
  const { request, env } = context;
  if ((request.method || 'GET') === 'OPTIONS') {
    return new Response(null, { status: 204, headers: CORS_HEADERS });
  }
  try {
    if (!env.DB) throw new Error('D1 binding "DB" is missing');
    return await handleRequest(request, env, new URL(request.url));
  } catch (err) {
    if (err instanceof HttpError) {
      return json(err.status, { error: { code: err.code, message: err.message } });
    }
    console.error('[pixelworld worker error]', err && err.stack ? err.stack : err);
    return json(500, { error: { code: 'INTERNAL', message: '服务器开小差了，请稍后再试' } });
  }
}
