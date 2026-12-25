'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const zlib = require('node:zlib');

const G = require('./config');
const { HttpError } = require('./errors');
const { openDb, tx } = require('./db');
const auth = require('./auth');
const game = require('./game');

const PORT = process.env.PORT !== undefined && process.env.PORT !== '' ? Number(process.env.PORT) : 8787;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, '..', 'data');
const WEB_DIR = path.resolve(__dirname, '..', 'web');
const TRUST_PROXY = process.env.TRUST_PROXY === '1';

const DB_FILE = path.join(DATA_DIR, 'pixelworld.db');
const db = openDb(DB_FILE);

// ---------------------------------------------------------------------------
// 基础工具
// ---------------------------------------------------------------------------

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  'Access-Control-Max-Age': '86400',
};

// 够大的响应才启用 gzip（省穿透流量）；太小的响应压缩没意义
const GZIP_MIN_BYTES = 1024;

function acceptsGzip(req) {
  return /\bgzip\b/i.test(String((req && req.headers && req.headers['accept-encoding']) || ''));
}

function sendJson(res, status, data) {
  const raw = Buffer.from(JSON.stringify(data));
  const compress = raw.length >= GZIP_MIN_BYTES && acceptsGzip(res.req);
  const body = compress ? zlib.gzipSync(raw, { level: 6 }) : raw;
  const headers = {
    ...CORS_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    Vary: 'Accept-Encoding',
  };
  if (compress) headers['Content-Encoding'] = 'gzip';
  res.writeHead(status, headers);
  res.end(body);
}

function sendText(res, status, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function handleError(res, err) {
  if (res.headersSent) {
    try {
      res.end();
    } catch {
      /* ignore */
    }
    return;
  }
  if (err instanceof HttpError) {
    sendJson(res, err.status, { error: { code: err.code, message: err.message } });
    return;
  }
  console.error('[server error]', err);
  sendJson(res, 500, { error: { code: 'INTERNAL', message: '服务器开小差了，请稍后再试' } });
}

function readJson(req, limit = 16 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        reject(new HttpError(413, 'BODY_TOO_LARGE', '请求内容过大'));
        req.resume();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (done) return;
      done = true;
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        reject(new HttpError(400, 'BAD_JSON', '请求格式错误'));
      }
    });
    req.on('error', (err) => {
      if (!done) {
        done = true;
        reject(err);
      }
    });
  });
}

// ---------------------------------------------------------------------------
// 简易内存限流（防止脚本刷临时注册/刷请求；积分本身是主要约束）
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

const limitRegister = createLimiter(
  Number(process.env.REGISTER_BURST || 8), // 注册（防脚本批量注册）：同一 IP 突发 8 个，之后每小时 12 个
  Number(process.env.REGISTER_PER_HOUR || 12) / 3600
);
const limitWrite = createLimiter(240, 6); // 写操作（绘制/商店/任务）：突发 240 次，之后每秒 6 次 / IP
const limitActivity = createLimiter(120, 2); // 活动上报：突发 120 次，之后每秒 2 次 / IP
const limitLogin = createLimiter(20, 20 / 60); // 正式账号登录：突发 20 次，之后每 3 秒 1 次 / IP
const limitSync = createLimiter(300, 6); // 同步轮询：突发 300 次，之后每秒 6 次 / IP

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      // 代理会在末尾追加真实客户端 IP：取最后一段，避免客户端伪造前面的 X-Forwarded-For 绕过限流/发卡限制
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[parts.length - 1];
    }
    const cf = req.headers['cf-connecting-ip'];
    if (typeof cf === 'string' && cf.trim()) return cf.trim();
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------------------------------------------------------------------------
// 认证辅助
// ---------------------------------------------------------------------------

function bearerToken(req) {
  const header = req.headers.authorization;
  if (typeof header !== 'string') return '';
  const m = /^Bearer\s+(.+)$/i.exec(header.trim());
  return m ? m[1].trim() : '';
}

function requireUser(req) {
  const result = auth.findSessionUser(db, bearerToken(req));
  if (!result.user) {
    throw new HttpError(401, result.error || 'UNAUTHORIZED', result.message || '请先登录');
  }
  return result.user;
}

// ---------------------------------------------------------------------------
// 账号：只保留正式账号（昵称 + 密码）
// ---------------------------------------------------------------------------

const USERNAME_RE = /^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,16}$/;

function validatePassword(password) {
  if (typeof password !== 'string' || password.length < 6) {
    throw new HttpError(400, 'INVALID_PASSWORD', '密码至少 6 位');
  }
  if (password.length > 64) {
    throw new HttpError(400, 'INVALID_PASSWORD', '密码最多 64 位');
  }
}

/** 正式账号：昵称 + 密码（PBKDF2 加盐哈希存进 users.password_hash），永久有效；同时分配唯一 UID */
function createRegularAccount(username, password, ip = '') {
  const now = Date.now();
  const passwordHash = auth.hashPassword(password);
  try {
    return tx(db, () => {
      const uid = game.allocateUid(db);
      const info = db
        .prepare(
          'INSERT INTO users(username, uid, points, last_regen, created_at, expires_at, password_hash) VALUES(?, ?, ?, ?, ?, ?, ?)'
        )
        .run(username, uid, G.START_POINTS, now, now, 0, passwordHash);
      const id = Number(info.lastInsertRowid);
      // 新手活动：送新手保护卡（同一 IP / 全服有 24 小时上限，防脚本批量注册刷卡）
      const giftCards = game.grantNewbieGift(db, id, ip, now);
      return { id, uid, now, giftCards };
    });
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
// API 路由
// ---------------------------------------------------------------------------

async function handleApi(req, res, url, pathname) {
  const method = req.method || 'GET';
  if (method === 'OPTIONS') {
    res.writeHead(204, CORS_HEADERS);
    res.end();
    return;
  }
  const route = `${method} ${pathname}`;
  const ip = clientIp(req);

  if (route === 'GET /api/health') {
    return sendJson(res, 200, { ok: true, time: Date.now() });
  }

  if (route === 'GET /api/meta') {
    return sendJson(res, 200, game.getMeta());
  }

  // 账号注册（昵称 + 密码，之后可在任意设备登录）；临时登录已移除
  if (route === 'POST /api/account/register') {
    const body = await readJson(req);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !USERNAME_RE.test(username)) {
      throw new HttpError(400, 'INVALID_USERNAME', '昵称需为 2~16 位中文、字母、数字、下划线或短横线');
    }
    validatePassword(password);
    if (!limitRegister(ip)) throw new HttpError(429, 'RATE_LIMITED', '注册太频繁，请稍后再试');
    const created = createRegularAccount(username, password, ip);
    const session = auth.createSession(db, created.id, created.now);
    return sendJson(res, 201, { token: session.token, user: game.getMe(db, created.id) });
  }

  // 正式账号：登录（昵称 + 密码）
  if (route === 'POST /api/account/login') {
    const body = await readJson(req);
    const username = typeof body.username === 'string' ? body.username.trim() : '';
    const password = typeof body.password === 'string' ? body.password : '';
    if (!username || !password) throw new HttpError(400, 'MISSING_FIELDS', '请输入昵称和密码');
    if (!limitLogin(ip)) throw new HttpError(429, 'RATE_LIMITED', '尝试太频繁，请稍后再试');
    const row = db.prepare('SELECT * FROM users WHERE username = ?').get(username);
    if (!row || !row.password_hash) {
      auth.dummyVerify(password); // 与正常校验耗时一致，不泄露昵称是否存在
      throw new HttpError(401, 'INVALID_CREDENTIALS', '昵称或密码不正确');
    }
    if (!auth.verifyPassword(password, row.password_hash)) {
      throw new HttpError(401, 'INVALID_CREDENTIALS', '昵称或密码不正确');
    }
    const session = auth.createSession(db, row.id, Date.now());
    return sendJson(res, 200, { token: session.token, user: game.getMe(db, row.id) });
  }

  if (route === 'POST /api/paint') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.paintPixel(db, user.id, body.x, body.y, body.color);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/line') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.paintLine(db, user.id, body.x1, body.y1, body.x2, body.y2, body.color, body.thickness);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/rect') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.paintRect(db, user.id, body.x1, body.y1, body.x2, body.y2, body.color);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/erase') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.eraseShape(db, user.id, body);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/activity') {
    const user = requireUser(req);
    if (!limitActivity(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.touchActivity(db, user.id, {
      online: body.online,
      cx: body.cx,
      cy: body.cy,
      inspected: body.inspected,
      paletteMask: body.paletteMask,
    });
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/shop/buy') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.buyItem(db, user.id, body.itemId, body.n);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/shop/use') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.useItem(db, user.id, body);
    return sendJson(res, 200, result);
  }

  if (route === 'POST /api/logout') {
    const token = bearerToken(req);
    if (token) auth.deleteSession(db, token);
    return sendJson(res, 200, { ok: true });
  }

  if (route === 'GET /api/me') {
    const user = requireUser(req);
    return sendJson(res, 200, { user: game.getMe(db, user.id) });
  }

  if (route === 'POST /api/protect') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    const result = game.protectPixel(db, user.id, body.x, body.y);
    return sendJson(res, 200, result);
  }

  if (route === 'GET /api/tasks') {
    const user = requireUser(req);
    return sendJson(res, 200, game.listTasks(db, user.id));
  }

  if (route === 'POST /api/tasks/claim') {
    const user = requireUser(req);
    if (!limitWrite(ip)) throw new HttpError(429, 'RATE_LIMITED', '操作有点快，请稍后再试');
    const body = await readJson(req);
    return sendJson(res, 200, game.claimTask(db, user.id, body.id));
  }

  if (route === 'POST /api/sync') {
    if (!limitSync(ip)) throw new HttpError(429, 'RATE_LIMITED', '刷新太频繁，请稍后再试');
    const body = await readJson(req, 64 * 1024);
    const bbox = parseBBoxValues(body);
    const sync = game.syncView(db, {
      ...bbox,
      cx: typeof body.cx === 'number' && Number.isFinite(body.cx) ? body.cx : undefined,
      cy: typeof body.cy === 'number' && Number.isFinite(body.cy) ? body.cy : undefined,
      have: body.have,
      rev: typeof body.rev === 'number' && Number.isFinite(body.rev) ? body.rev : undefined,
      sig: typeof body.sig === 'number' && Number.isFinite(body.sig) ? body.sig : undefined,
      view: typeof body.view === 'string' ? body.view : undefined,
      bootstrap: body.bootstrap === true,
    });
    // sync 可能是 { unchanged:true, rev, sig }（省额度快路径），也可能是完整快照
    const out = { ...sync };
    if (body.bootstrap) {
      out.meta = game.getMeta();
      const token = bearerToken(req);
      if (token) {
        const found = auth.findSessionUser(db, token);
        if (found.user) {
          out.user = game.getMe(db, found.user.id);
          out.tasks = game.listTasks(db, found.user.id);
        } else out.sessionInvalid = true;
      }
    }
    return sendJson(res, 200, out);
  }

  if (route === 'GET /api/chunks/meta') {
    const bbox = parseBBox(url);
    return sendJson(res, 200, game.getChunkMeta(db, bbox.x1, bbox.y1, bbox.x2, bbox.y2));
  }

  if (route === 'GET /api/chunks/data') {
    const keys = parseKeys(url);
    return sendJson(res, 200, game.getChunkData(db, keys));
  }

  throw new HttpError(404, 'NOT_FOUND', '接口不存在');
}

// ---------------------------------------------------------------------------
// 静态文件（web/ 同时可直接部署到 GitHub Pages）
// ---------------------------------------------------------------------------

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

// 静态文件 gzip 缓存：文件没改就复用压缩结果
const gzipStaticCache = new Map(); // filePath -> { mtimeMs, size, buf }
const COMPRESSIBLE_EXT = new Set(['.html', '.htm', '.css', '.js', '.mjs', '.json', '.svg', '.txt', '.map']);

function gzipBufferFor(filePath, stat) {
  const hit = gzipStaticCache.get(filePath);
  if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit.buf;
  const buf = zlib.gzipSync(fs.readFileSync(filePath), { level: 6 });
  if (gzipStaticCache.size > 64) gzipStaticCache.clear();
  gzipStaticCache.set(filePath, { mtimeMs: stat.mtimeMs, size: stat.size, buf });
  return buf;
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let filePath = path.resolve(WEB_DIR, rel);
  const relCheck = path.relative(WEB_DIR, filePath);
  if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
    return sendText(res, 403, 'Forbidden');
  }
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return sendText(res, 404, 'Not Found');
  }
  if (stat.isDirectory()) {
    filePath = path.join(filePath, 'index.html');
    try {
      stat = fs.statSync(filePath);
    } catch {
      return sendText(res, 404, 'Not Found');
    }
  }
  const ext = path.extname(filePath).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  // 带 ?v=xxx 的静态资源换了 URL 才换内容：让浏览器长期缓存（刷新页面、重开标签都不再下载）
  // index.html 不缓存，确保能拿到新的资源版本号
  const versioned = /[?&]v=/.test(req.url || '') && path.basename(filePath) !== 'index.html';
  const cacheControl = versioned ? 'public, max-age=31536000, immutable' : 'no-cache';
  const etag = 'W/"' + stat.size.toString(16) + '-' + Math.floor(stat.mtimeMs).toString(16) + '"';

  // 条件请求：本地缓存还有效时只回 304（几百字节响应头，不传正文）
  const inm = req.headers['if-none-match'];
  if (inm && String(inm).split(',').some((t) => t.trim() === etag || t.trim() === '*')) {
    res.writeHead(304, {
      'Cache-Control': cacheControl,
      ETag: etag,
      Vary: 'Accept-Encoding',
    });
    res.end();
    return;
  }

  const headOnly = req.method === 'HEAD';
  const canGzip = COMPRESSIBLE_EXT.has(ext) && stat.size >= GZIP_MIN_BYTES && acceptsGzip(req);
  const headers = {
    'Content-Type': type,
    'Cache-Control': cacheControl,
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
    Vary: 'Accept-Encoding',
  };

  if (canGzip) {
    let body;
    try {
      body = gzipBufferFor(filePath, stat);
    } catch {
      return sendText(res, 404, 'Not Found');
    }
    res.writeHead(200, {
      ...headers,
      'Content-Encoding': 'gzip',
      'Content-Length': body.length,
    });
    res.end(headOnly ? undefined : body);
    return;
  }

  res.writeHead(200, { ...headers, 'Content-Length': stat.size });
  if (headOnly) {
    res.end();
    return;
  }
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => {
    try {
      res.destroy();
    } catch {
      /* ignore */
    }
  });
  stream.pipe(res);
}

// ---------------------------------------------------------------------------
// HTTP 服务
// ---------------------------------------------------------------------------

const server = http.createServer((req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    return sendText(res, 400, 'Bad Request');
  }
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendText(res, 400, 'Bad Request');
  }

  if (pathname === '/api' || pathname.startsWith('/api/')) {
    handleApi(req, res, url, pathname).catch((err) => handleError(res, err));
    return;
  }

  if (req.method === 'GET' || req.method === 'HEAD') {
    serveStatic(req, res, pathname);
    return;
  }
  sendText(res, 405, 'Method Not Allowed');
});

server.on('error', (err) => {
  if (err && err.code === 'EADDRINUSE') {
    console.error(`端口 ${PORT} 已被占用，请换一个 PORT 再启动。`);
    process.exit(1);
  }
  console.error('[server error]', err);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  const addr = server.address();
  const actualPort = addr && typeof addr === 'object' ? addr.port : PORT;
  console.log('PixelWorld server started');
  console.log(`  Local:   http://localhost:${actualPort}`);
  if (HOST === '0.0.0.0' || HOST === '::') {
    const nets = os.networkInterfaces();
    for (const list of Object.values(nets)) {
      for (const net of list || []) {
        if (net.family === 'IPv4' && !net.internal) {
          console.log(`  LAN:     http://${net.address}:${actualPort}`);
        }
      }
    }
  }
  console.log(`  Web dir: ${WEB_DIR}`);
  console.log(`  Data:    ${DB_FILE}`);
  if (!fs.existsSync(WEB_DIR)) console.warn('  [warn] web/ 目录不存在，前端页面将无法访问');
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    server.close();
  } catch {
    /* ignore */
  }
  try {
    db.close();
  } catch {
    /* ignore */
  }
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
