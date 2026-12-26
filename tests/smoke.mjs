import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
// SMOKE_BASE=http://127.0.0.1:8788 可对已启动的服务（例如 wrangler pages dev 或线上 Pages）跑同一套测试
const externalBase = (process.env.SMOKE_BASE || '').replace(/\/+$/, '');
const dataDir = externalBase ? '' : mkdtempSync(path.join(os.tmpdir(), 'pixelworld-test-'));
const port = 0;

const child = externalBase
  ? null
  : spawn(process.execPath, ['--no-warnings', path.join(root, 'server', 'index.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, REGISTER_BURST: '10000', REGISTER_PER_HOUR: '1000000' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

let base = externalBase;
let serverErr = '';
if (child) {
  child.stderr.on('data', (d) => {
    serverErr += d.toString();
  });
}

function waitForServer() {
  if (externalBase) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server start timeout\n${out}\n${serverErr}`)), 10000);
    child.stdout.on('data', (d) => {
      out += d.toString();
      const m = /Local:\s+http:\/\/localhost:(\d+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        base = `http://127.0.0.1:${m[1]}`;
        resolve();
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited early (${code})\n${out}\n${serverErr}`));
    });
  });
}

async function call(method, p, { token, body } = {}) {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + p, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try {
    data = await res.json();
  } catch {
    /* non-JSON */
  }
  return { status: res.status, data, headers: res.headers };
}

let passed = 0;
function ok(name, cond, detail) {
  assert.ok(cond, `${name}${detail !== undefined ? ` -> ${JSON.stringify(detail)}` : ''}`);
  passed++;
  console.log(`  ok  ${name}`);
}

const PASSWORD = 'pass1234';
const suffix = Math.random().toString(36).slice(2, 7);

async function register(name, password = PASSWORD) {
  return call('POST', '/api/account/register', { body: { username: name, password } });
}

async function pointsNow(token) {
  const r = await call('GET', '/api/me', { token });
  assert.equal(r.status, 200, 'pointsNow failed');
  return r.data.user.points;
}

/** 仅 Node 本地模式可用：直接改测试库（模拟时间流逝 / 给测试号发积分） */
function withDb(fn) {
  const db = new DatabaseSync(path.join(dataDir, 'pixelworld.db'));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

const dayKeyOf = (ms) => new Date(ms + 8 * 3600 * 1000).toISOString().slice(0, 10);

try {
  await waitForServer();
  console.log(`server ready at ${base} (temp data: ${dataDir || 'external'})`);

  // =========================================================================
  // meta & static
  // =========================================================================
  {
    const { status, data, headers } = await call('GET', '/api/meta');
    ok('meta 200', status === 200);
    ok('CORS enabled', headers.get('access-control-allow-origin') === '*');
    ok('world is 1e8 x 1e8', data.worldSize === 100000000 && data.chunksPerAxis === 100000000 / data.chunkSize);
    ok(
      '32 colors (16 pure + 16 light)',
      Array.isArray(data.colors) && data.colors.length === 32 && data.colors.every((c) => c && c.name && /^#[0-9A-Fa-f]{6}$/.test(c.hex)),
      data.colors && data.colors.length
    );
    ok('economy defaults', data.startPoints === 20 && data.paintCost === 1 && data.shieldCost === 1 && data.pointCap === 50000, data.pointCap);
    ok('temp login config removed', data.tempTtlMs === undefined && data.guestTtlMs === undefined);
    const items = Object.fromEntries((data.shopItems || []).map((it) => [it.id, it]));
    ok(
      'shop items exposed with prices',
      data.shopItems.length === 5 &&
        items.shield.price === 1 &&
        items.shield.hits === 1 &&
        items.thick_shield.price === 98 &&
        items.thick_shield.hits === 100 &&
        items.barrier.price === 4750 &&
        items.barrier.hits === 5000 &&
        items.barrier.durationMs === 3600000 &&
        items.line_brush.price === 200 &&
        items.line_brush.repeatable === false &&
        items.rect_brush.price === 400 &&
        items.rect_brush.repeatable === false,
      data.shopItems
    );
    ok(
      'shape/erase/protect config exposed',
      data.lineMaxPixels === 300000 &&
        data.rectMaxPixels === 300000 &&
        data.shapeMaxCells === 300000 &&
        data.maxBrushSize === 16 &&
        data.eraseReward === 0.05 &&
        data.protect &&
        data.protect.id === 'protect_pool' &&
        data.protect.hours === 5 &&
        data.protect.minN === 1 &&
        data.protect.maxN === 100000000 &&
        data.protect.divisor === 676767 &&
        data.regionSize === 1000,
      { eraseReward: data.eraseReward, protect: data.protect }
    );
  }

  // =========================================================================
  // 临时登录已删除
  // =========================================================================
  {
    const reg = await call('POST', '/api/register', { body: { username: `Tmp_${suffix}` } });
    ok('POST /api/register removed -> 404', reg.status === 404 && reg.data.error.code === 'NOT_FOUND', reg.data);
    const guest = await call('POST', '/api/guest', { body: {} });
    ok('old /api/guest removed', guest.status === 404 && guest.data.error.code === 'NOT_FOUND', guest.data);
    const oldLogin = await call('POST', '/api/login', { body: { username: 'x', password: 'y' } });
    ok('old /api/login removed', oldLogin.status === 404 && oldLogin.data.error.code === 'NOT_FOUND', oldLogin.data);
    const unauthPaint = await call('POST', '/api/paint', { body: { x: 0, y: 0, color: 1 } });
    ok('paint without login -> 401', unauthPaint.status === 401 && unauthPaint.data.error.code === 'UNAUTHORIZED', unauthPaint.data);
  }

  // =========================================================================
  // 注册 / 登录 / 会话
  // =========================================================================
  const regA = await register(`A_${suffix}`);
  const tokenA = regA.data.token;
  const idA = regA.data.user.id;
  const regB = await register(`B_${suffix}`);
  const tokenB = regB.data.token;
  const idB = regB.data.user.id;
  {
    ok('register 201 with token & user', regA.status === 201 && typeof tokenA === 'string' && regA.data.user.username === `A_${suffix}`, regA.data);
    ok('new account: 20 points, no isTemp field, empty inventory', regA.data.user.points === 20 && regA.data.user.isTemp === undefined && regA.data.user.expiresAt === null && JSON.stringify(regA.data.user.inventory) === '{}', regA.data.user);
    ok('register response leaks no password data', !('password_hash' in regA.data.user) && !JSON.stringify(regA.data).includes('pbkdf2'));

    // UID：新账号从 0000000001 起顺序分配，10 位补零且全局唯一
    const uidA = regA.data.user.uid;
    const uidB = regB.data.user.uid;
    ok('register assigns numeric uid in 1..2147483647', Number.isInteger(uidA) && uidA >= 1 && uidA <= 2147483647, regA.data.user);
    ok('uidText is UID + 10 digits', regA.data.user.uidText === 'UID' + String(uidA).padStart(10, '0') && /^UID\d{10}$/.test(regA.data.user.uidText), regA.data.user.uidText);
    ok('uid increments per new account', uidB > uidA, { uidA, uidB });
    const meA = await call('GET', '/api/me', { token: tokenA });
    ok('/api/me returns same uid', meA.status === 200 && meA.data.user.uid === uidA && meA.data.user.uidText === regA.data.user.uidText, meA.data.user);
    const loginUid = await call('POST', '/api/account/login', { body: { username: `B_${suffix}`, password: PASSWORD } });
    ok('login returns same uid', loginUid.status === 200 && loginUid.data.user.uid === uidB, loginUid.data.user);

    // 新手活动：注册送 2 张 24 小时新手保护卡（每张可抵挡 1000 次）
    const giftA = (regA.data.user.protections || []).filter((p) => p.kind === 'newbie');
    ok(
      'new account gets 2 newbie protection cards (24h / 1000 hits each)',
      regA.data.user.protections.length === 2 &&
        giftA.length === 2 &&
        giftA.every((p) => p.hours === 24 && p.nTotal === 1000 && p.nLeft === 1000 && p.used === false && p.expiresAt === 0 && p.name === '新手保护卡'),
      regA.data.user.protections
    );
    const giftB = (regB.data.user.protections || []).filter((p) => p.kind === 'newbie');
    ok('second account from the same IP still gets the 2 cards (cap = 2 accounts / IP / 24h)', giftB.length === 2, giftB);

    const missName = await call('POST', '/api/account/register', { body: { username: '', password: PASSWORD } });
    ok('register requires nickname', missName.status === 400 && missName.data.error.code === 'INVALID_USERNAME', missName.data);
    const shortName = await call('POST', '/api/account/register', { body: { username: 'a', password: PASSWORD } });
    ok('register rejects short nickname', shortName.status === 400 && shortName.data.error.code === 'INVALID_USERNAME', shortName.data);
    const shortPass = await call('POST', '/api/account/register', { body: { username: `U2_${suffix}`, password: '12345' } });
    ok('register rejects password < 6', shortPass.status === 400 && shortPass.data.error.code === 'INVALID_PASSWORD', shortPass.data);
    const longPass = await call('POST', '/api/account/register', { body: { username: `U2_${suffix}`, password: 'x'.repeat(65) } });
    ok('register rejects password > 64', longPass.status === 400 && longPass.data.error.code === 'INVALID_PASSWORD', longPass.data);
    const dupName = await call('POST', '/api/account/register', { body: { username: `a_${suffix}`, password: PASSWORD } });
    ok('duplicate nickname rejected (case-insensitive)', dupName.status === 409 && dupName.data.error.code === 'USERNAME_TAKEN', dupName.data);

    const wrongPass = await call('POST', '/api/account/login', { body: { username: `A_${suffix}`, password: 'wrongpass' } });
    ok('login wrong password -> 401 INVALID_CREDENTIALS', wrongPass.status === 401 && wrongPass.data.error.code === 'INVALID_CREDENTIALS', wrongPass.data);
    const noUser = await call('POST', '/api/account/login', { body: { username: `Ghost_${suffix}`, password: PASSWORD } });
    ok('login unknown nickname -> 401 INVALID_CREDENTIALS', noUser.status === 401 && noUser.data.error.code === 'INVALID_CREDENTIALS', noUser.data);
    const missing = await call('POST', '/api/account/login', { body: { username: `A_${suffix}`, password: '' } });
    ok('login missing password -> 400 MISSING_FIELDS', missing.status === 400 && missing.data.error.code === 'MISSING_FIELDS', missing.data);

    const login1 = await call('POST', '/api/account/login', { body: { username: `A_${suffix}`.toUpperCase(), password: PASSWORD } });
    ok('login succeeds (case-insensitive nickname)', login1.status === 200 && typeof login1.data.token === 'string' && login1.data.token !== tokenA && login1.data.user.id === idA, login1.data);
    const tokenA2 = login1.data.token;
    ok('second session works', (await call('GET', '/api/me', { token: tokenA2 })).status === 200);
    await call('POST', '/api/logout', { token: tokenA2, body: {} });
    ok('logout revokes only that session', (await call('GET', '/api/me', { token: tokenA2 })).status === 401 && (await call('GET', '/api/me', { token: tokenA })).status === 200);
  }

  // 旧临时账号（password_hash 为空）的会话一律失效（仅本地模式可直接造数据）
  if (!externalBase) {
    const legacyToken = 'legacy-temp-token-' + suffix;
    const legacyId = withDb((db) => {
      const now = Date.now();
      const info = db
        .prepare('INSERT INTO users(username, points, last_regen, created_at, expires_at, password_hash) VALUES(?, ?, ?, ?, 0, NULL)')
        .run(`Legacy_${suffix}`, 20, now, now);
      const id = Number(info.lastInsertRowid);
      const hash = crypto.createHash('sha256').update(legacyToken).digest('hex');
      db.prepare('INSERT INTO sessions(token_hash, user_id, created_at, expires_at) VALUES(?, ?, ?, 0)').run(hash, id, now);
      return id;
    });
    ok('legacy temp id created', legacyId > 0);
    const legacyMe = await call('GET', '/api/me', { token: legacyToken });
    ok('legacy temp account session rejected -> 401', legacyMe.status === 401 && legacyMe.data.error.code === 'UNAUTHORIZED', legacyMe.data);
    const legacyLogin = await call('POST', '/api/account/login', { body: { username: `Legacy_${suffix}`, password: 'whatever1' } });
    ok('legacy temp account cannot password-login', legacyLogin.status === 401 && legacyLogin.data.error.code === 'INVALID_CREDENTIALS', legacyLogin.data);
  }

  // =========================================================================
  // 绘制 / 占领 / 护盾
  // =========================================================================
  const X = 30_000_000 + Math.floor(Math.random() * 10_000) * 1000;
  const Y = 30_000_000 + Math.floor(Math.random() * 10_000) * 1000;
  const CHUNK = 64;
  const cx = Math.floor(X / CHUNK);
  const cy = Math.floor(Y / CHUNK);
  {
    const outOfRange = await call('POST', '/api/paint', { token: tokenA, body: { x: 100_000_000, y: 0, color: 5 } });
    ok('x = 1e8 rejected', outOfRange.status === 400 && outOfRange.data.error.code === 'INVALID_COORDS', outOfRange.data);
    const negative = await call('POST', '/api/paint', { token: tokenA, body: { x: -1, y: 0, color: 5 } });
    ok('negative coord rejected', negative.status === 400 && negative.data.error.code === 'INVALID_COORDS', negative.data);
    const badColor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 32 } });
    ok('color 32 rejected', badColor.status === 400 && badColor.data.error.code === 'INVALID_COLOR', badColor.data);
    const frac = await call('POST', '/api/paint', { token: tokenA, body: { x: 1.5, y: 0, color: 5 } });
    ok('fractional coord rejected', frac.status === 400 && frac.data.error.code === 'INVALID_COORDS', frac.data);
  }

  const first = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 5 } });
  ok('A places first pixel', first.status === 200 && first.data.type === 'placed' && first.data.charged === 1, first.data);
  ok('A points 19', first.data.points === 19);
  const firstRev = first.data.chunkRev;
  ok('first paint bumps chunk rev to a positive number', Number.isInteger(firstRev) && firstRev >= 1, firstRev);
  const firstPixel = first.data.pixel;
  ok(
    'pixel DTO has barrier fields',
    firstPixel.x === X && firstPixel.y === Y && firstPixel.color === 5 && firstPixel.shields === 0 && firstPixel.barrier === 0 && firstPixel.barrierExpires === 0 && firstPixel.ownerId === idA && firstPixel.ownerName === `A_${suffix}`,
    firstPixel
  );

  {
    const meta = await call('GET', `/api/chunks/meta?x1=${X - 10}&y1=${Y - 10}&x2=${X + 10}&y2=${Y + 10}`);
    ok('chunk meta lists 1 chunk', meta.status === 200 && meta.data.chunks.length === 1 && meta.data.truncated === false && meta.data.chunks[0][0] === cx && meta.data.chunks[0][1] === cy && meta.data.chunks[0][2] === firstRev, meta.data);
    const data = await call('GET', `/api/chunks/data?keys=${cx},${cy}`);
    const key = `${cx},${cy}`;
    const chunk = data.data.chunks[key];
    ok('chunk data returns pixels with barrier columns', data.status === 200 && chunk && chunk.rev === firstRev && chunk.pixels.length === 1, data.data);
    const p = chunk.pixels[0];
    ok('chunk pixel tuple: coords/color/shields/owner/barrier', p[0] === X - cx * CHUNK && p[1] === Y - cy * CHUNK && p[2] === 5 && p[3] === 0 && p[4] === idA && p[5] === `A_${suffix}` && p[6] === 0 && p[7] === 0, p);
    const emptyMeta = await call('GET', '/api/chunks/meta?x1=0&y1=0&x2=100&y2=100');
    ok('empty area returns no chunks', emptyMeta.status === 200 && emptyMeta.data.chunks.length === 0, emptyMeta.data);
    const badMeta = await call('GET', '/api/chunks/meta?x1=5&x2=1&y1=0&y2=10');
    ok('reversed bbox rejected', badMeta.status === 400 && badMeta.data.error.code === 'INVALID_BBOX', badMeta.data);

    const syncBox = { x1: X - 10, y1: Y - 10, x2: X + 10, y2: Y + 10, cx: X, cy: Y };
    const sync1 = await call('POST', '/api/sync', { token: tokenA, body: { ...syncBox, bootstrap: true, have: {} } });
    ok(
      'sync bootstrap returns meta + user + inventory + tasks + chunk',
      sync1.status === 200 &&
        sync1.data.meta.worldSize === 100000000 &&
        Array.isArray(sync1.data.meta.shopItems) &&
        sync1.data.user.username === `A_${suffix}` &&
        sync1.data.user.points === 19 &&
        typeof sync1.data.user.inventory === 'object' &&
        Array.isArray(sync1.data.tasks.tasks) &&
        sync1.data.chunkMeta.length === 1 &&
        sync1.data.chunks[key].pixels.length === 1,
      sync1.data && { user: sync1.data.user && sync1.data.user.username, tasks: !!sync1.data.tasks }
    );
    const syncNoAuth = await call('POST', '/api/sync', { body: { ...syncBox, bootstrap: true, have: {} } });
    ok('sync bootstrap without token has no user', syncNoAuth.status === 200 && syncNoAuth.data.user === undefined && syncNoAuth.data.meta.worldSize === 100000000 && syncNoAuth.data.sessionInvalid === undefined);
    const syncInvalid = await call('POST', '/api/sync', { token: 'bogus-token', body: { ...syncBox, bootstrap: true, have: {} } });
    ok('sync bootstrap reports invalid token', syncInvalid.status === 200 && syncInvalid.data.sessionInvalid === true && syncInvalid.data.user === undefined, syncInvalid.data);
    const syncHave = await call('POST', '/api/sync', { body: { ...syncBox, have: { [key]: firstRev } } });
    ok('sync skips data for chunks with matching rev', syncHave.status === 200 && Object.keys(syncHave.data.chunks).length === 0 && syncHave.data.chunkMeta.length === 1 && syncHave.data.more === false, syncHave.data);
    const syncStale = await call('POST', '/api/sync', { body: { ...syncBox, have: { [key]: firstRev - 1 } } });
    ok('sync resends data for stale chunks', syncStale.status === 200 && syncStale.data.chunks[key].rev === firstRev && syncStale.data.chunks[key].pixels.length === 1, syncStale.data);
    const syncBad = await call('POST', '/api/sync', { body: { x1: 5, x2: 1, y1: 0, y2: 10 } });
    ok('sync rejects reversed bbox', syncBad.status === 400 && syncBad.data.error.code === 'INVALID_BBOX', syncBad.data);
  }

  // =========================================================================
  // 同步省额度快路径（chunks / sectors 索引 + unchanged）
  // =========================================================================
  {
    // 对齐到区块中心，保证 sx±2 仍在同一区块内
    const ccx = Math.floor((70_000_000 + Math.floor(Math.random() * 1_000_000)) / CHUNK);
    const ccy = Math.floor((70_000_000 + Math.floor(Math.random() * 1_000_000)) / CHUNK);
    const sx = ccx * CHUNK + 32;
    const sy = ccy * CHUNK + 32;
    const box = { x1: sx - 100, y1: sy - 100, x2: sx + 100, y2: sy + 100, cx: sx, cy: sy };
    const viewKey = [Math.floor(box.x1 / CHUNK), Math.floor(box.y1 / CHUNK), Math.floor(box.x2 / CHUNK), Math.floor(box.y2 / CHUNK)].join(',');
    const key = `${ccx},${ccy}`;
    const reg = await register(`Sync_${suffix}`);
    ok('sync fast-path account registered', reg.status === 201, reg.data);
    const tSync = reg.data.token;

    const p1 = await call('POST', '/api/paint', { token: tSync, body: { x: sx, y: sy, color: 3 } });
    ok('sync fast-path anchor pixel placed', p1.status === 200 && p1.data.type === 'placed' && p1.data.chunkRev > 0, p1.data);
    const rev1 = p1.data.chunkRev;

    const s1 = await call('POST', '/api/sync', { token: tSync, body: { ...box, have: {}, rev: 0, sig: null, view: viewKey } });
    const meta1 = s1.data && Array.isArray(s1.data.chunkMeta) ? s1.data.chunkMeta.find((c) => c[0] === ccx && c[1] === ccy) : null;
    ok(
      'full sync returns rev, sig and the anchored chunk with its rev',
      s1.status === 200 && !s1.data.unchanged && typeof s1.data.rev === 'number' && s1.data.rev >= rev1 && typeof s1.data.sig === 'number' && s1.data.sig >= rev1 && !!meta1 && meta1[2] === rev1 && !!s1.data.chunks[key] && s1.data.chunks[key].pixels.length >= 1,
      s1.data
    );

    // 1) 同一视野、全局 rev 也没变 → 只读 kv 一行，直接 unchanged
    const s2 = await call('POST', '/api/sync', { token: tSync, body: { ...box, have: { [key]: rev1 }, rev: s1.data.rev, sig: s1.data.sig, view: viewKey } });
    ok(
      'same view + same rev + same sig -> unchanged (nothing changed anywhere)',
      s2.status === 200 && s2.data.unchanged === true && s2.data.rev === s1.data.rev && s2.data.sig === s1.data.sig && s2.data.chunkMeta === undefined && s2.data.chunks === undefined,
      s2.data
    );

    // 2) 别处（另一个扇区）有改动：全局 rev 变了但视野扇区签名没变 → 仍返回 unchanged（只是 rev 更新）
    const far = await call('POST', '/api/paint', { token: tSync, body: { x: sx + 5000, y: sy, color: 4 } });
    ok('far paint succeeds', far.status === 200 && far.data.type === 'placed', far.data);
    const s3 = await call('POST', '/api/sync', { token: tSync, body: { ...box, have: { [key]: rev1 }, rev: s1.data.rev, sig: s1.data.sig, view: viewKey } });
    ok(
      'change outside the view: sector sig unchanged -> unchanged with newer rev',
      s3.status === 200 && s3.data.unchanged === true && s3.data.rev > s1.data.rev && s3.data.sig === s1.data.sig,
      s3.data
    );

    // 3) 视野内真的有改动 → 返回完整快照（新 sig、新区块 rev、新像素）
    const near = await call('POST', '/api/paint', { token: tSync, body: { x: sx + 2, y: sy, color: 7 } });
    ok('near paint succeeds', near.status === 200 && near.data.type === 'placed', near.data);
    const s4 = await call('POST', '/api/sync', { token: tSync, body: { ...box, have: { [key]: rev1 }, rev: s3.data.rev, sig: s3.data.sig, view: viewKey } });
    const meta4 = s4.data && Array.isArray(s4.data.chunkMeta) ? s4.data.chunkMeta.find((c) => c[0] === ccx && c[1] === ccy) : null;
    ok(
      'change inside the view -> full snapshot with newer sig and both pixels',
      s4.status === 200 &&
        !s4.data.unchanged &&
        s4.data.sig > s3.data.sig &&
        s4.data.rev >= near.data.chunkRev &&
        !!meta4 &&
        meta4[2] === near.data.chunkRev &&
        !!s4.data.chunks[key] &&
        s4.data.chunks[key].pixels.length >= 2 &&
        s4.data.more === false,
      s4.data
    );

    // 4) rev 相同但视野换了（view 键对不上）→ 不能走 unchanged，要返回新区块列表
    const s5 = await call('POST', '/api/sync', { token: tSync, body: { ...box, cx: sx + 20, have: {}, rev: s4.data.rev, sig: s4.data.sig, view: '0,0,0,0' } });
    ok(
      'different view key forces a full snapshot even when rev matches',
      s5.status === 200 && s5.data.unchanged === undefined && Array.isArray(s5.data.chunkMeta) && s5.data.sig === s4.data.sig,
      s5.data
    );

    // 5) 超大视野会被服务器收敛到中心 32×32 区块内（防止修改客户端一次扫描全世界）
    const hugeBox = await call('POST', '/api/sync', { body: { x1: 0, y1: 0, x2: 99_999_999, y2: 99_999_999, cx: 50_000_000, cy: 50_000_000, have: {} } });
    ok('huge view is clamped server-side (truncated)', hugeBox.status === 200 && hugeBox.data.truncated === true && Array.isArray(hugeBox.data.chunkMeta), hugeBox.data);
    const hugeMeta = await call('GET', '/api/chunks/meta?x1=0&y1=0&x2=99999999&y2=99999999');
    const hugeHasOurs = hugeMeta.data && Array.isArray(hugeMeta.data.chunks) && hugeMeta.data.chunks.some((c) => c[0] === ccx && c[1] === ccy);
    ok('huge meta is clamped and does not include far-away chunks', hugeMeta.status === 200 && hugeMeta.data.truncated === true && !hugeHasOurs, { n: hugeMeta.data && hugeMeta.data.chunks && hugeMeta.data.chunks.length, hugeHasOurs });

    // 6) 护盾 / 道具类写入也要同步推进 chunk rev（否则加了护盾别人看不到）
    const prot = await call('POST', '/api/protect', { token: tSync, body: { x: sx, y: sy } });
    ok('protect bumps chunk rev', prot.status === 200 && prot.data.chunkRev > near.data.chunkRev, prot.data);
    const s6 = await call('POST', '/api/sync', { token: tSync, body: { ...box, have: { [key]: near.data.chunkRev }, rev: s4.data.rev, sig: s4.data.sig, view: viewKey } });
    const meta6 = s6.data && Array.isArray(s6.data.chunkMeta) ? s6.data.chunkMeta.find((c) => c[0] === ccx && c[1] === ccy) : null;
    ok(
      'sync after protect delivers the shielded pixel (chunk rev advanced)',
      s6.status === 200 && !s6.data.unchanged && s6.data.sig > s4.data.sig && !!meta6 && meta6[2] === prot.data.chunkRev && !!s6.data.chunks[key] && s6.data.chunks[key].pixels.some((p) => p[0] === sx - ccx * CHUNK && p[1] === sy - ccy * CHUNK && p[3] === 1),
      s6.data
    );
  }

  {
    const noopB = await call('POST', '/api/paint', { token: tokenB, body: { x: X, y: Y, color: 5 } });
    ok('B paints same color -> noop, free', noopB.status === 200 && noopB.data.type === 'noop' && noopB.data.charged === 0 && noopB.data.points === 20, noopB.data);
    const takeB = await call('POST', '/api/paint', { token: tokenB, body: { x: X, y: Y, color: 6 } });
    ok(
      'B takes over unprotected pixel',
      takeB.status === 200 && takeB.data.type === 'painted' && takeB.data.tookOver === true && takeB.data.pixel.ownerId === idB && takeB.data.pixel.color === 6 && takeB.data.pixel.shields === 0,
      takeB.data
    );
    ok('B points 19', takeB.data.points === 19);

    const notOwner = await call('POST', '/api/protect', { token: tokenA, body: { x: X, y: Y } });
    ok('A cannot protect B pixel', notOwner.status === 403 && notOwner.data.error.code === 'NOT_OWNER', notOwner.data);
    const emptyProtect = await call('POST', '/api/protect', { token: tokenA, body: { x: X + 5, y: Y + 5 } });
    ok('cannot protect empty pixel', emptyProtect.status === 400 && emptyProtect.data.error.code === 'NOT_PAINTED', emptyProtect.data);
    const s1 = await call('POST', '/api/protect', { token: tokenB, body: { x: X, y: Y } });
    ok('B adds shield #1 (1 point)', s1.status === 200 && s1.data.type === 'protected' && s1.data.pixel.shields === 1 && s1.data.points === 18 && s1.data.charged === 1, s1.data);
    const s2 = await call('POST', '/api/protect', { token: tokenB, body: { x: X, y: Y } });
    ok('B stacks shield #2', s2.status === 200 && s2.data.pixel.shields === 2 && s2.data.points === 17, s2.data);

    const a1 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok('A attack blocked by shield, 2 -> 1', a1.status === 200 && a1.data.type === 'blocked' && a1.data.blockedBy === 'shield' && a1.data.pixel.shields === 1 && a1.data.pixel.color === 6 && a1.data.pixel.ownerId === idB && a1.data.charged === 1, a1.data);
    const sameColor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 6 } });
    ok('same color attack is noop (no shield lost)', sameColor.status === 200 && sameColor.data.type === 'noop' && sameColor.data.pixel.shields === 1, sameColor.data);
    const a2 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok('A attack #2 blocked, shield 1 -> 0', a2.status === 200 && a2.data.type === 'blocked' && a2.data.blockedBy === 'shield' && a2.data.pixel.shields === 0, a2.data);
    const a3 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok('A attack #3 takes over now-unshielded pixel', a3.status === 200 && a3.data.type === 'painted' && a3.data.tookOver === true && a3.data.pixel.ownerId === idA && a3.data.pixel.color === 8 && a3.data.pixel.shields === 0, a3.data);
    const ownShield = await call('POST', '/api/protect', { token: tokenA, body: { x: X, y: Y } });
    ok('A adds shield to own pixel', ownShield.status === 200 && ownShield.data.pixel.shields === 1, ownShield.data);
    const recolor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 9 } });
    ok('A recolors own shielded pixel, shield kept', recolor.status === 200 && recolor.data.type === 'painted' && recolor.data.tookOver === false && recolor.data.pixel.color === 9 && recolor.data.pixel.shields === 1, recolor.data);
    const ownSame = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 9 } });
    ok('owner same-color is noop', ownSame.status === 200 && ownSame.data.type === 'noop' && ownSame.data.charged === 0, ownSame.data);
  }

  // 积分不会变成负数
  {
    const regC = await register(`C_${suffix}`);
    const tC = regC.data.token;
    const giftC = (regC.data.user.protections || []).filter((p) => p.kind === 'newbie');
    ok('third account from the same IP gets no newbie cards (anti-farm per-IP cap)', giftC.length === 0, regC.data.user.protections);
    let last;
    const cbx = 1_000_000 + Math.floor(Math.random() * 10_000) * 1000;
    const cby = 1_000_000 + Math.floor(Math.random() * 10_000) * 1000;
    for (let i = 0; i < 20; i++) {
      last = await call('POST', '/api/paint', { token: tC, body: { x: cbx + i, y: cby, color: i % 16 } });
      assert.equal(last.status, 200);
    }
    ok('C spent all 20 points', last.data.points === 0, last.data.points);
    const broke = await call('POST', '/api/paint', { token: tC, body: { x: cbx + 100, y: cby, color: 1 } });
    ok('paint with 0 points -> 402 NO_POINTS', broke.status === 402 && broke.data.error.code === 'NO_POINTS', broke.data);
    const brokeProtect = await call('POST', '/api/protect', { token: tC, body: { x: cbx, y: cby } });
    ok('protect with 0 points -> 402 NO_POINTS', brokeProtect.status === 402 && brokeProtect.data.error.code === 'NO_POINTS', brokeProtect.data);
  }

  // =========================================================================
  // 任务系统：签到连续奖励 / 随机日常 / 免费活动统计
  // =========================================================================
  {
    const regT = await register(`Task_${suffix}`);
    const tk = regT.data.token;
    const idT = regT.data.user.id;

    const unauthTasks = await call('GET', '/api/tasks');
    ok('tasks require login -> 401', unauthTasks.status === 401, unauthTasks.data);
    const unauthClaim = await call('POST', '/api/tasks/claim', { body: { id: 'daily_checkin' } });
    ok('claim without login -> 401', unauthClaim.status === 401, unauthClaim.data);

    const list0 = await call('GET', '/api/tasks', { token: tk });
    ok(
      'tasks list: 5 daily (checkin + 4 random) + 16 achievements',
      list0.status === 200 &&
        /^\d{4}-\d{2}-\d{2}$/.test(list0.data.day) &&
        list0.data.tasks.length === 21 &&
        list0.data.tasks.filter((t) => t.category === 'daily').length === 5 &&
        list0.data.tasks.filter((t) => t.category === 'once').length === 16 &&
        list0.data.pointCap === 50000,
      list0.data && { n: list0.data.tasks.length, daily: list0.data.tasks.filter((t) => t.category === 'daily').map((t) => t.id) }
    );
    const findT = (res, id) => res.data.tasks.find((t) => t.id === id);
    const dailyIds = list0.data.tasks.filter((t) => t.category === 'daily').map((t) => t.id);
    ok(
      'daily tasks = checkin + one random tier per free activity',
      dailyIds.includes('daily_checkin') &&
        ['online_', 'regions_', 'inspect_', 'palette_'].every((p) => dailyIds.filter((id) => id.startsWith(p)).length === 1),
      dailyIds
    );
    const checkin0 = findT(list0, 'daily_checkin');
    ok(
      'check-in starts claimable with streak reward 30',
      checkin0.claimable === true && checkin0.reward === 30 && checkin0.streak === 1 && checkin0.progress === 1 && checkin0.desc.includes('递增'),
      checkin0
    );
    ok('achievement not done yet', findT(list0, 'once_checkin_1').claimable === false && findT(list0, 'once_checkin_1').progress === 0, findT(list0, 'once_checkin_1'));
    ok('tasks claimableCount is 1', list0.data.claimableCount === 1, list0.data.claimableCount);

    const claimUnknown = await call('POST', '/api/tasks/claim', { token: tk, body: { id: 'no_such_task' } });
    ok('unknown task -> 404 TASK_NOT_FOUND', claimUnknown.status === 404 && claimUnknown.data.error.code === 'TASK_NOT_FOUND', claimUnknown.data);
    const claimNotDone = await call('POST', '/api/tasks/claim', { token: tk, body: { id: 'once_checkin_1' } });
    ok('incomplete task -> 400 TASK_NOT_DONE', claimNotDone.status === 400 && claimNotDone.data.error.code === 'TASK_NOT_DONE', claimNotDone.data);

    const claimCheckin = await call('POST', '/api/tasks/claim', { token: tk, body: { id: 'daily_checkin' } });
    ok(
      'claim check-in day 1 grants 30 points',
      claimCheckin.status === 200 && claimCheckin.data.reward === 30 && claimCheckin.data.gained === 30 && claimCheckin.data.capped === false && claimCheckin.data.points === 50 && claimCheckin.data.task.claimed === true && claimCheckin.data.task.streak === 1,
      claimCheckin.data
    );
    const claimAgain = await call('POST', '/api/tasks/claim', { token: tk, body: { id: 'daily_checkin' } });
    ok('claiming same task twice -> 409 ALREADY_CLAIMED', claimAgain.status === 409 && claimAgain.data.error.code === 'ALREADY_CLAIMED', claimAgain.data);

    const list1 = await call('GET', '/api/tasks', { token: tk });
    ok(
      'after check-in: claimed, tomorrow reward preview 40, claims_total=1',
      findT(list1, 'daily_checkin').claimed === true && findT(list1, 'daily_checkin').reward === 30 && findT(list1, 'daily_checkin').desc.includes('明天签到可得 40') && findT(list1, 'once_checkin_1').claimable === true && findT(list1, 'once_claims_10').progress === 1 && findT(list1, 'once_palette_16').progress === 0,
      { checkin: findT(list1, 'daily_checkin'), c1: findT(list1, 'once_checkin_1'), claims: findT(list1, 'once_claims_10') }
    );
    ok('daily random tasks stable within same day', ['online_', 'regions_', 'inspect_', 'palette_'].every((p) => dailyIds.some((id) => id.startsWith(p) && findT(list1, id))));

    // 活动上报（全部免费）：验证「不消耗积分」——全程积分只增不减
    const ptsBeforeAct = await pointsNow(tk);
    const actUnauth = await call('POST', '/api/activity', { body: { online: 5 } });
    ok('activity requires login -> 401', actUnauth.status === 401, actUnauth.data);
    const act1 = await call('POST', '/api/activity', { token: tk, body: { online: 30, cx: 50000000, cy: 50000000 } });
    ok('activity #1: 30s online + new region', act1.status === 200 && act1.data.ok === true && act1.data.newRegion === true && act1.data.daily.online === 30 && act1.data.daily.regions === 1, act1.data);
    const act2 = await call('POST', '/api/activity', { token: tk, body: { online: 30, cx: 50000000, cy: 50000000 } });
    ok('activity #2: same region not counted twice, online accumulates', act2.status === 200 && act2.data.newRegion === false && act2.data.daily.online === 60 && act2.data.daily.regions === 1, act2.data);
    const act3 = await call('POST', '/api/activity', { token: tk, body: { online: 20, cx: 50005000, cy: 50000000 } });
    ok('activity #3: moving to a new region counts', act3.status === 200 && act3.data.newRegion === true && act3.data.daily.online === 80 && act3.data.daily.regions === 2, act3.data);
    const act4 = await call('POST', '/api/activity', { token: tk, body: { online: 0, cx: 50005000, cy: 50000000, inspected: 5, paletteMask: 0b111 } });
    ok('activity #4: inspected + palette (OR mask) recorded', act4.status === 200 && act4.data.daily.inspected === 5 && act4.data.daily.palette === 3 && act4.data.daily.online === 80, act4.data);
    const act5 = await call('POST', '/api/activity', { token: tk, body: { online: 9999, cx: 50005000, cy: 50000000, inspected: 2, paletteMask: 0b1000 } });
    ok('activity clamps online per report (<=60), keeps max inspected, ORs palette', act5.status === 200 && act5.data.daily.online === 140 && act5.data.daily.inspected === 5 && act5.data.daily.palette === 4, act5.data);
    ok('activity never touches points', (await pointsNow(tk)) >= ptsBeforeAct, { before: ptsBeforeAct });

    for (let i = 0; i < 9; i++) {
      await call('POST', '/api/activity', { token: tk, body: { online: 60, cx: 50005000, cy: 50000000 } });
    }
    for (let i = 0; i < 13; i++) {
      await call('POST', '/api/activity', { token: tk, body: { online: 0, cx: 50000000 + (10 + i) * 1000, cy: 50000000 } });
    }
    const actBig = await call('POST', '/api/activity', { token: tk, body: { online: 0, cx: 50005000, cy: 50000000, inspected: 80, paletteMask: 0xffffffff } });
    ok(
      'activity totals: online 680s, 15 regions, 80 inspected, 32 palette colors',
      actBig.status === 200 && actBig.data.daily.online === 680 && actBig.data.daily.regions === 15 && actBig.data.daily.inspected === 80 && actBig.data.daily.palette === 32,
      actBig.data
    );

    const list2 = await call('GET', '/api/tasks', { token: tk });
    const dailyRand = list2.data.tasks.filter((t) => t.category === 'daily' && t.id !== 'daily_checkin');
    ok(
      'all 4 random daily tasks complete without spending points',
      dailyRand.length === 4 && dailyRand.every((t) => t.progress === t.target && t.claimable === true),
      dailyRand
    );
    const secTask = dailyRand.find((t) => t.unit === 'seconds');
    ok('online daily task reports seconds unit', !!secTask && secTask.target >= 60, secTask);
    ok(
      'achievements unlocked by free activity',
      ['once_checkin_1', 'once_online_10', 'once_regions_10', 'once_palette_8', 'once_palette_16'].every((id) => findT(list2, id).claimable === true) &&
        findT(list2, 'once_online_60').claimable === false &&
        findT(list2, 'once_palette_16').progress === 16,
      ['once_checkin_1', 'once_online_10', 'once_regions_10', 'once_palette_8', 'once_palette_16'].map((id) => [id, findT(list2, id).progress, findT(list2, id).claimable])
    );

    // 领取 4 个随机日常 + 2 个成就，积分只增不减
    let expected = await pointsNow(tk);
    let claimsSoFar = 1;
    for (const t of dailyRand) {
      const r = await call('POST', '/api/tasks/claim', { token: tk, body: { id: t.id } });
      expected += t.reward;
      claimsSoFar += 1;
      ok(`claim daily "${t.id}" +${t.reward}`, r.status === 200 && r.data.gained === t.reward && r.data.reward === t.reward && r.data.points >= expected && r.data.task.claimed === true, r.data);
    }
    for (const [id, reward] of [['once_checkin_1', 30], ['once_palette_8', 60]]) {
      const r = await call('POST', '/api/tasks/claim', { token: tk, body: { id } });
      expected += reward;
      claimsSoFar += 1;
      ok(`claim achievement ${id} +${reward}`, r.status === 200 && r.data.gained === reward && r.data.points >= expected && r.data.task.claimed === true, r.data);
    }
    const list3 = await call('GET', '/api/tasks', { token: tk });
    ok('claims_total tracks every claim (7)', findT(list3, 'once_claims_10').progress === claimsSoFar && claimsSoFar === 7, { claims: findT(list3, 'once_claims_10'), claimsSoFar });
    const dupAch = await call('POST', '/api/tasks/claim', { token: tk, body: { id: 'once_checkin_1' } });
    ok('achievement cannot be claimed twice', dupAch.status === 409 && dupAch.data.error.code === 'ALREADY_CLAIMED', dupAch.data);
    const theme = findT(list3, 'once_online_60');
    ok('once_online_60 progress reflects 680s', theme.progress === 680 && theme.target === 3600 && theme.claimable === false, theme);
  }

  // 不同账号的随机日常不同（确定性哈希，同 userId+day 固定）
  {
    const sigs = new Set();
    for (let i = 0; i < 8; i++) {
      const r = await register(`Roll${i}_${suffix}`);
      const list = await call('GET', '/api/tasks', { token: r.data.token });
      const sig = list.data.tasks
        .filter((t) => t.category === 'daily' && t.id !== 'daily_checkin')
        .map((t) => t.id)
        .sort()
        .join(',');
      sigs.add(sig);
    }
    ok('random daily tasks differ across accounts', sigs.size >= 2, [...sigs]);
  }

  // 连续签到递增 & 断签重置 & 连续成就（需要直接改库模拟跨天，仅本地模式）
  if (!externalBase) {
    const regS = await register(`Streak_${suffix}`);
    const tS = regS.data.token;
    const idS = regS.data.user.id;
    const now = Date.now();
    const today = dayKeyOf(now);
    const yesterday = dayKeyOf(now - 86400000);
    const gapDay = dayKeyOf(now - 2 * 86400000);
    const resetDaily = (last, streak) => {
      withDb((db) => {
        db.prepare("DELETE FROM task_claims WHERE user_id = ? AND task_id = 'daily_checkin' AND day = ?").run(idS, today);
        db.prepare('UPDATE user_stats SET last_checkin_day = ?, checkin_streak = ? WHERE user_id = ?').run(last, streak, idS);
      });
    };

    const c1 = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'daily_checkin' } });
    ok('streak day 1: +30', c1.status === 200 && c1.data.reward === 30 && c1.data.task.streak === 1, c1.data);

    resetDaily(yesterday, 1);
    const preview2 = await call('GET', '/api/tasks', { token: tS });
    const p2 = preview2.data.tasks.find((t) => t.id === 'daily_checkin');
    ok('next day preview: consecutive day 2, reward 40, tomorrow 50', p2.reward === 40 && p2.streak === 2 && p2.title.includes('连续 2 天') && p2.desc.includes('明天 +50'), p2);
    const c2 = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'daily_checkin' } });
    ok('streak day 2: +40 (increasing)', c2.status === 200 && c2.data.reward === 40 && c2.data.task.streak === 2, c2.data);

    resetDaily(yesterday, 7);
    const c8 = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'daily_checkin' } });
    ok('streak day 8: reward capped at 100', c8.status === 200 && c8.data.reward === 100 && c8.data.task.streak === 8, c8.data);

    resetDaily(gapDay, 9);
    const gp = await call('GET', '/api/tasks', { token: tS });
    ok('after missing a day, streak resets to 1 (preview reward 30)', gp.data.tasks.find((t) => t.id === 'daily_checkin').streak === 1 && gp.data.tasks.find((t) => t.id === 'daily_checkin').reward === 30, gp.data.tasks.find((t) => t.id === 'daily_checkin'));
    const cg = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'daily_checkin' } });
    ok('after gap: claim grants 30 again', cg.status === 200 && cg.data.reward === 30 && cg.data.task.streak === 1, cg.data);

    resetDaily(yesterday, 2);
    const c3 = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'daily_checkin' } });
    const listS = await call('GET', '/api/tasks', { token: tS });
    const streakAch = listS.data.tasks.find((t) => t.id === 'once_streak_3');
    ok('streak day 3 unlocks 三日之约', c3.status === 200 && c3.data.reward === 50 && streakAch.progress === 3 && streakAch.claimable === true, { c3: c3.data.reward, streakAch });
    const claimStreakAch = await call('POST', '/api/tasks/claim', { token: tS, body: { id: 'once_streak_3' } });
    ok('claim 三日之约 +60', claimStreakAch.status === 200 && claimStreakAch.data.gained === 60 && claimStreakAch.data.task.claimed === true, claimStreakAch.data);
  }

  // 积分上限截断 & 每日重置（仅本地模式）
  if (!externalBase) {
    const regCap = await register(`Cap_${suffix}`);
    const tCap = regCap.data.token;
    const idCap = regCap.data.user.id;
    withDb((db) => db.prepare('UPDATE users SET points = 50000 WHERE id = ?').run(idCap));
    const fullClaim = await call('POST', '/api/tasks/claim', { token: tCap, body: { id: 'daily_checkin' } });
    ok('claim at point cap -> 400 POINTS_FULL', fullClaim.status === 400 && fullClaim.data.error.code === 'POINTS_FULL', fullClaim.data);
    withDb((db) => db.prepare('UPDATE users SET points = 49990 WHERE id = ?').run(idCap));
    const cappedClaim = await call('POST', '/api/tasks/claim', { token: tCap, body: { id: 'daily_checkin' } });
    ok('claim near cap is truncated and reports gained/capped', cappedClaim.status === 200 && cappedClaim.data.gained === 10 && cappedClaim.data.reward === 30 && cappedClaim.data.capped === true && cappedClaim.data.points === 50000, cappedClaim.data);
    const fullAch = await call('POST', '/api/tasks/claim', { token: tCap, body: { id: 'once_checkin_1' } });
    ok('another claim while at cap -> 400 POINTS_FULL', fullAch.status === 400 && fullAch.data.error.code === 'POINTS_FULL', fullAch.data);

    // 每日重置：把今天的领取/进度挪到旧日期，签到与日常进度重新可领
    const regDay = await register(`Day_${suffix}`);
    const tDay = regDay.data.token;
    const idDay = regDay.data.user.id;
    await call('POST', '/api/tasks/claim', { token: tDay, body: { id: 'daily_checkin' } });
    await call('POST', '/api/activity', { token: tDay, body: { online: 60, cx: 1000, cy: 1000, inspected: 80, paletteMask: 0xffffffff } });
    withDb((db) => {
      db.prepare("UPDATE task_claims SET day = '2000-01-01' WHERE user_id = ?").run(idDay);
      db.prepare("UPDATE user_daily SET day = '2000-01-01' WHERE user_id = ?").run(idDay);
      db.prepare("UPDATE user_stats SET last_checkin_day = '2000-01-01' WHERE user_id = ?").run(idDay);
    });
    const dayList = await call('GET', '/api/tasks', { token: tDay });
    const dayDaily = dayList.data.tasks.filter((t) => t.category === 'daily' && t.id !== 'daily_checkin');
    ok(
      'daily progress resets on a new day; check-in claimable again',
      dayList.data.tasks.find((t) => t.id === 'daily_checkin').claimable === true &&
        dayList.data.tasks.find((t) => t.id === 'daily_checkin').reward === 30 &&
        dayDaily.every((t) => t.progress === 0 && t.claimable === false),
      dayDaily.map((t) => [t.id, t.progress])
    );
    const dayClaim2 = await call('POST', '/api/tasks/claim', { token: tDay, body: { id: 'daily_checkin' } });
    ok('next day allows claiming daily check-in again', dayClaim2.status === 200 && dayClaim2.data.gained === 30, dayClaim2.data);
  }

  // =========================================================================
  // 商店 & 道具（护盾 / 厚护盾 / 屏障 / 线画笔）
  // =========================================================================
  const SX = 60_000_000;
  const SY = 60_000_000;
  {
    const shopReg = await register(`Shop_${suffix}`);
    const st = shopReg.data.token;
    const sid = shopReg.data.user.id;
    ok('register response includes empty inventory', shopReg.data.user.inventory && Object.keys(shopReg.data.user.inventory).length === 0, shopReg.data.user.inventory);

    const buyUnauth = await call('POST', '/api/shop/buy', { body: { itemId: 'shield' } });
    ok('buy without login -> 401', buyUnauth.status === 401, buyUnauth.data);
    const buyUnknown = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'nope' } });
    ok('buy unknown item -> 404 ITEM_NOT_FOUND', buyUnknown.status === 404 && buyUnknown.data.error.code === 'ITEM_NOT_FOUND', buyUnknown.data);

    const b1 = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'shield' } });
    ok('buy shield x1: -1 point, qty 1', b1.status === 200 && b1.data.qty === 1 && b1.data.item.id === 'shield' && b1.data.points === 19 && b1.data.inventory.shield === 1, b1.data);
    const b2 = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'shield' } });
    ok('buy shield stacks (qty 2, points 18)', b2.status === 200 && b2.data.qty === 2 && b2.data.points === 18 && b2.data.inventory.shield === 2, b2.data);
    const poorThick = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'thick_shield' } });
    ok('buy thick shield without points -> 402 NO_POINTS', poorThick.status === 402 && poorThick.data.error.code === 'NO_POINTS', poorThick.data);
    const poorBarrier = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'barrier' } });
    ok('buy barrier without points -> 402 NO_POINTS', poorBarrier.status === 402 && poorBarrier.data.error.code === 'NO_POINTS', poorBarrier.data);

    let brushOwned = false;
    if (!externalBase) {
      withDb((db) => db.prepare('UPDATE users SET points = 20000, last_regen = ? WHERE id = ?').run(Date.now(), sid));
      const b3 = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'thick_shield' } });
      ok('buy thick shield: -98 points, qty 1', b3.status === 200 && b3.data.qty === 1 && b3.data.points === 19902 && b3.data.inventory.thick_shield === 1, b3.data);
      const b4 = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'barrier' } });
      ok('buy barrier: -4750 points, qty 1', b4.status === 200 && b4.data.qty === 1 && b4.data.points === 15152 && b4.data.inventory.barrier === 1, b4.data);
      const b5 = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'line_brush' } });
      ok('buy line brush: -200 points, owned once', b5.status === 200 && b5.data.qty === 1 && b5.data.points === 14952 && b5.data.inventory.line_brush === 1, b5.data);
      const b5dup = await call('POST', '/api/shop/buy', { token: st, body: { itemId: 'line_brush' } });
      ok('line brush can only be bought once -> 409 ALREADY_OWNED', b5dup.status === 409 && b5dup.data.error.code === 'ALREADY_OWNED', b5dup.data);
      ok('points unchanged after rejected repurchase', (await pointsNow(st)) === 14952);
      brushOwned = true;

      // ---- 道具使用 ----
      const P1 = { x: SX, y: SY };
      const paintShop = await call('POST', '/api/paint', { token: st, body: { x: P1.x, y: P1.y, color: 3 } });
      ok('shop user paints a pixel', paintShop.status === 200 && paintShop.data.type === 'placed', paintShop.data);
      // B 的像素用来测 NOT_OWNER
      const paintB = await call('POST', '/api/paint', { token: tokenB, body: { x: SX + 1, y: SY, color: 4 } });
      assert.equal(paintB.status, 200);

      const useEmpty = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'shield', x: SX + 5, y: SY } });
      ok('use item on empty pixel -> 400 NOT_PAINTED', useEmpty.status === 400 && useEmpty.data.error.code === 'NOT_PAINTED', useEmpty.data);
      const useOther = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'shield', x: SX + 1, y: SY } });
      ok('use item on someone else pixel -> 403 NOT_OWNER', useOther.status === 403 && useOther.data.error.code === 'NOT_OWNER', useOther.data);
      const useTool = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'line_brush', x: SX, y: SY } });
      ok('line brush cannot be used via /api/shop/use -> 400 NOT_USABLE', useTool.status === 400 && useTool.data.error.code === 'NOT_USABLE', useTool.data);
      const useNone = await call('POST', '/api/shop/use', { token: tokenA, body: { itemId: 'shield', x: SX, y: SY } });
      ok('use item with none owned -> 400 NO_ITEM', useNone.status === 400 && useNone.data.error.code === 'NO_ITEM', useNone.data);

      const pBefore = await pointsNow(st);
      const u1 = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'shield', x: P1.x, y: P1.y } });
      ok('use shield: pixel shields 1, qty 2 -> 1, no points charged', u1.status === 200 && u1.data.type === 'item_used' && u1.data.pixel.shields === 1 && u1.data.pixel.barrier === 0 && u1.data.inventory.shield === 1 && u1.data.points === pBefore, u1.data);
      const u2 = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'thick_shield', x: P1.x, y: P1.y } });
      ok('use thick shield: +100 shields (101 total), depleted from inventory', u2.status === 200 && u2.data.pixel.shields === 101 && !u2.data.inventory.thick_shield, u2.data);
      const u3 = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'barrier', x: P1.x, y: P1.y } });
      ok(
        'use barrier: 5000 protections for 1 hour, no points charged',
        u3.status === 200 && u3.data.pixel.barrier === 5000 && u3.data.pixel.barrierExpires > Date.now() + 3500000 && u3.data.pixel.shields === 101 && !u3.data.inventory.barrier && u3.data.points === pBefore,
        u3.data
      );
      ok('barrier did not change shields or points', (await pointsNow(st)) === pBefore);

      // 区块数据里也能看到屏障
      const chunkRes = await call('GET', `/api/chunks/data?keys=${Math.floor(P1.x / CHUNK)},${Math.floor(P1.y / CHUNK)}`);
      const tuple = chunkRes.data.chunks[`${Math.floor(P1.x / CHUNK)},${Math.floor(P1.y / CHUNK)}`].pixels.find((p) => p[0] === P1.x % CHUNK && p[1] === P1.y % CHUNK);
      ok('chunk pixel tuple carries barrier count + expiry', tuple && tuple[2] === 3 && tuple[3] === 101 && tuple[6] === 5000 && tuple[7] > Date.now() + 3500000, tuple);

      // 屏障优先于护盾消耗
      const atk1 = await call('POST', '/api/paint', { token: tokenB, body: { x: P1.x, y: P1.y, color: 9 } });
      ok('attack on barrier -> blocked by barrier, 5000 -> 4999', atk1.status === 200 && atk1.data.type === 'blocked' && atk1.data.blockedBy === 'barrier' && atk1.data.pixel.barrier === 4999 && atk1.data.pixel.shields === 101 && atk1.data.pixel.color === 3 && atk1.data.pixel.ownerId === sid, atk1.data);
      const atk2 = await call('POST', '/api/paint', { token: tokenB, body: { x: P1.x, y: P1.y, color: 9 } });
      ok('second attack barrier 4999 -> 4998', atk2.status === 200 && atk2.data.blockedBy === 'barrier' && atk2.data.pixel.barrier === 4998 && atk2.data.pixel.shields === 101, atk2.data);

      // 屏障过期后失效，轮到护盾挡；护盾被打完后可被占领
      withDb((db) => db.prepare('UPDATE pixels SET barrier_expires = ? WHERE x = ? AND y = ?').run(Date.now() - 1000, P1.x, P1.y));
      const afterExp = await call('GET', `/api/chunks/data?keys=${Math.floor(P1.x / CHUNK)},${Math.floor(P1.y / CHUNK)}`);
      const tupleExp = afterExp.data.chunks[`${Math.floor(P1.x / CHUNK)},${Math.floor(P1.y / CHUNK)}`].pixels.find((p) => p[0] === P1.x % CHUNK && p[1] === P1.y % CHUNK);
      ok('expired barrier is reported as 0 in chunk data', tupleExp && tupleExp[6] === 0 && tupleExp[7] === 0, tupleExp);
      const atk3 = await call('POST', '/api/paint', { token: tokenB, body: { x: P1.x, y: P1.y, color: 9 } });
      ok('after barrier expiry, shield takes the hit (101 -> 100, barrier cleared)', atk3.status === 200 && atk3.data.type === 'blocked' && atk3.data.blockedBy === 'shield' && atk3.data.pixel.shields === 100 && atk3.data.pixel.barrier === 0, atk3.data);
      withDb((db) => db.prepare('UPDATE pixels SET shields = 0 WHERE x = ? AND y = ?').run(P1.x, P1.y));
      const atk4 = await call('POST', '/api/paint', { token: tokenB, body: { x: P1.x, y: P1.y, color: 9 } });
      ok('with no barrier/shield left, pixel is taken over and defenses cleared', atk4.status === 200 && atk4.data.type === 'painted' && atk4.data.tookOver === true && atk4.data.pixel.ownerId === idB && atk4.data.pixel.color === 9 && atk4.data.pixel.shields === 0 && atk4.data.pixel.barrier === 0, atk4.data);

      // 背包用完后再次使用 -> NO_ITEM
      const useAfterGone = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'barrier', x: P1.x, y: P1.y } });
      ok('barrier inventory empty (and pixel no longer owned) -> 400 NO_ITEM', useAfterGone.status === 400 && useAfterGone.data.error.code === 'NO_ITEM', useAfterGone.data);
      const meShop = await call('GET', '/api/me', { token: st });
      ok('me exposes inventory after use', meShop.data.user.inventory.shield === 1 && meShop.data.user.inventory.line_brush === 1 && !meShop.data.user.inventory.barrier, meShop.data.user.inventory);
    } else {
      // 外部环境没有直接改库：只验证买到的护盾可用
      const u1 = await call('POST', '/api/shop/use', { token: st, body: { itemId: 'shield', x: 0, y: 0 } });
      ok('external: using item on empty pixel is rejected', u1.status === 400 || u1.status === 403, u1.data);
    }

    // =======================================================================
    // 线画笔（需要已拥有，仅本地模式设置了积分并购买）
    // =======================================================================
    if (!externalBase && brushOwned) {
      const LX = 70_000_000;
      const LY = 70_000_000;
      const key = `${Math.floor(LX / CHUNK)},${Math.floor(LY / CHUNK)}`;

      const lineUnauth = await call('POST', '/api/line', { body: { x1: LX, y1: LY, x2: LX + 3, y2: LY, color: 5 } });
      ok('line without login -> 401', lineUnauth.status === 401, lineUnauth.data);
      const lineNoBrush = await call('POST', '/api/line', { token: tokenA, body: { x1: LX, y1: LY, x2: LX + 3, y2: LY, color: 5 } });
      ok('line without owning line brush -> 403 LINE_BRUSH_REQUIRED', lineNoBrush.status === 403 && lineNoBrush.data.error.code === 'LINE_BRUSH_REQUIRED', lineNoBrush.data);
      const lineBadCoord = await call('POST', '/api/line', { token: st, body: { x1: -1, y1: 0, x2: 0, y2: 0, color: 5 } });
      ok('line invalid coords -> 400 INVALID_COORDS', lineBadCoord.status === 400 && lineBadCoord.data.error.code === 'INVALID_COORDS', lineBadCoord.data);
      const lineBadColor = await call('POST', '/api/line', { token: st, body: { x1: LX, y1: LY, x2: LX + 1, y2: LY, color: 99 } });
      ok('line invalid color -> 400 INVALID_COLOR', lineBadColor.status === 400 && lineBadColor.data.error.code === 'INVALID_COLOR', lineBadColor.data);
      const lineTooLong = await call('POST', '/api/line', { token: st, body: { x1: 0, y1: 0, x2: 300000, y2: 0, color: 5 } });
      ok('line > 300000 cells -> 400 LINE_TOO_LONG', lineTooLong.status === 400 && lineTooLong.data.error.code === 'LINE_TOO_LONG', lineTooLong.data);

      const before = await pointsNow(st);
      const h1 = await call('POST', '/api/line', { token: st, body: { x1: LX, y1: LY, x2: LX + 4, y2: LY, color: 5 } });
      ok(
        'horizontal line 5 cells: placed, charged 5',
        h1.status === 200 &&
          h1.data.type === 'line' &&
          h1.data.cells === 5 &&
          h1.data.changed === 5 &&
          h1.data.skipped === 0 &&
          h1.data.charged === 5 &&
          h1.data.pixels.length === 5 &&
          h1.data.pixels.every((p, i) => p.x === LX + i && p.y === LY && p.color === 5 && p.ownerId === sid) &&
          typeof h1.data.chunkRevs[key] === 'number' &&
          h1.data.points === before - 5,
        h1.data
      );
      const chunkAfter = await call('GET', `/api/chunks/data?keys=${key}`);
      ok('line pixels visible in chunk data', chunkAfter.data.chunks[key].pixels.filter((p) => p[1] === LY - Math.floor(LY / CHUNK) * CHUNK).length === 5, chunkAfter.data.chunks[key].pixels.length);

      const beforeDiag = await pointsNow(st);
      const d1 = await call('POST', '/api/line', { token: st, body: { x1: LX + 10, y1: LY + 10, x2: LX + 13, y2: LY + 13, color: 7 } });
      ok(
        'diagonal 45° line 4 cells',
        d1.status === 200 && d1.data.cells === 4 && d1.data.changed === 4 && d1.data.charged === 4 && d1.data.pixels.every((p, i) => p.x === LX + 10 + i && p.y === LY + 10 + i && p.color === 7) && d1.data.points === beforeDiag - 4,
        d1.data
      );
      const d2 = await call('POST', '/api/line', { token: st, body: { x1: LX + 30, y1: LY + 30, x2: LX + 26, y2: LY + 28, color: 6 } });
      ok(
        'sloped line (dx=-4, dy=-2) is 5 cells with both endpoints',
        d2.status === 200 && d2.data.cells === 5 && d2.data.changed === 5 && d2.data.pixels[0].x === LX + 30 && d2.data.pixels[0].y === LY + 30 && d2.data.pixels[4].x === LX + 26 && d2.data.pixels[4].y === LY + 28,
        d2.data
      );

      const sameBefore = await pointsNow(st);
      const h2 = await call('POST', '/api/line', { token: st, body: { x1: LX, y1: LY, x2: LX + 4, y2: LY, color: 5 } });
      ok('redrawing same-color line is free (skipped 5, charged 0)', h2.status === 200 && h2.data.changed === 0 && h2.data.skipped === 5 && h2.data.charged === 0 && h2.data.pixels.length === 0 && h2.data.points === sameBefore, h2.data);

      const mix = await call('POST', '/api/line', { token: st, body: { x1: LX - 2, y1: LY, x2: LX + 1, y2: LY, color: 5 } });
      ok(
        'line skips cells already in target color (2 skipped, 2 charged)',
        mix.status === 200 && mix.data.cells === 4 && mix.data.changed === 2 && mix.data.skipped === 2 && mix.data.charged === 2 && mix.data.pixels.map((p) => p.x).sort((a, b) => a - b).join(',') === `${LX - 2},${LX - 1}`,
        mix.data
      );

      // 直线经过别人的带护盾像素：击破 1 层护盾，颜色和归属不变
      await call('POST', '/api/paint', { token: tokenB, body: { x: LX + 20, y: LY, color: 2 } });
      await call('POST', '/api/protect', { token: tokenB, body: { x: LX + 20, y: LY } });
      const hitLine = await call('POST', '/api/line', { token: st, body: { x1: LX + 19, y1: LY, x2: LX + 21, y2: LY, color: 8 } });
      const mid = hitLine.data.pixels && hitLine.data.pixels.find((p) => p.x === LX + 20);
      const sides = (hitLine.data.pixels || []).filter((p) => p.x !== LX + 20);
      ok(
        'line hitting a shielded pixel: blocked 1, color/owner unchanged, shield -1, still charged 3',
        hitLine.status === 200 &&
          hitLine.data.cells === 3 &&
          hitLine.data.changed === 3 &&
          hitLine.data.blocked === 1 &&
          hitLine.data.charged === 3 &&
          mid &&
          mid.color === 2 &&
          mid.shields === 0 &&
          mid.ownerId === idB &&
          sides.length === 2 &&
          sides.every((p) => p.color === 8 && p.ownerId === sid),
        { summary: hitLine.data && { changed: hitLine.data.changed, blocked: hitLine.data.blocked, charged: hitLine.data.charged }, mid, sides }
      );

      // 积分不足：整条线拒绝、不扣分、不落任何像素
      const regPoor = await register(`Poor_${suffix}`);
      const tPoor = regPoor.data.token;
      const idPoor = regPoor.data.user.id;
      withDb((db) => db.prepare('UPDATE users SET points = 200, last_regen = ? WHERE id = ?').run(Date.now(), idPoor));
      const poorBuy = await call('POST', '/api/shop/buy', { token: tPoor, body: { itemId: 'line_brush' } });
      assert.equal(poorBuy.status, 200);
      withDb((db) => db.prepare('UPDATE users SET points = 3, last_regen = ? WHERE id = ?').run(Date.now(), idPoor));
      const QX = 80_000_000;
      const QY = 80_000_000;
      const poorLine = await call('POST', '/api/line', { token: tPoor, body: { x1: QX, y1: QY, x2: QX + 4, y2: QY, color: 1 } });
      ok('line with insufficient points -> 402 NO_POINTS with needed cost', poorLine.status === 402 && poorLine.data.error.code === 'NO_POINTS' && /5 积分/.test(poorLine.data.error.message), poorLine.data);
      const poorChunk = await call('GET', `/api/chunks/data?keys=${Math.floor(QX / CHUNK)},${Math.floor(QY / CHUNK)}`);
      ok('failed line wrote no pixels and charged nothing', !poorChunk.data.chunks[`${Math.floor(QX / CHUNK)},${Math.floor(QY / CHUNK)}`] && (await pointsNow(tPoor)) === 3, poorChunk.data);
    }

    // =======================================================================
    // 面画笔 / 粗细 / 擦除 / 区域保护（本地模式：需要直接设积分与改库）
    // =======================================================================
    if (!externalBase) {
      const RX = 90_000_000;
      const RY = 90_000_000;
      const rkey = (x, y) => `${Math.floor(x / CHUNK)},${Math.floor(y / CHUNK)}`;
      const fmt2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
      const expectProtectPrice = (n) => fmt2(n * Math.max(0.5, 1 - 0.5 * Math.sqrt(n / 676767)));
      const featReg = await register(`Feat_${suffix}`);
      const ft = featReg.data.token;
      const fid = featReg.data.user.id;
      const eraReg = await register(`Era_${suffix}`);
      const et = eraReg.data.token;
      const eid = eraReg.data.user.id;
      const setPts = (id, pts) =>
        withDb((db) => db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').run(pts, Date.now(), id));
      const getProts = async (tk) => ((await call('GET', '/api/me', { token: tk })).data.user.protections || []);

      // ---- 面画笔 ----
      const rectNoBrush = await call('POST', '/api/rect', { token: ft, body: { x1: RX, y1: RY, x2: RX + 2, y2: RY + 1, color: 3 } });
      ok('rect without owning rect brush -> 403 RECT_BRUSH_REQUIRED', rectNoBrush.status === 403 && rectNoBrush.data.error.code === 'RECT_BRUSH_REQUIRED', rectNoBrush.data);
      setPts(fid, 50000);
      const buyRect = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'rect_brush' } });
      ok('buy rect brush: -400 points, owned once', buyRect.status === 200 && buyRect.data.qty === 1 && buyRect.data.points === 49600 && buyRect.data.inventory.rect_brush === 1, buyRect.data);
      const buyRectDup = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'rect_brush' } });
      ok('rect brush can only be bought once -> 409', buyRectDup.status === 409 && buyRectDup.data.error.code === 'ALREADY_OWNED', buyRectDup.data);
      const buyLineForFeat = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'line_brush' } });
      ok('feat user also buys line brush (-200)', buyLineForFeat.status === 200 && buyLineForFeat.data.points === 49400, buyLineForFeat.data);
      const rectUnauth = await call('POST', '/api/rect', { body: { x1: RX, y1: RY, x2: RX, y2: RY, color: 1 } });
      ok('rect without login -> 401', rectUnauth.status === 401, rectUnauth.data);
      const badThick = await call('POST', '/api/line', { token: ft, body: { x1: RX, y1: RY, x2: RX + 1, y2: RY, color: 1, thickness: 17 } });
      ok('line invalid thickness -> 400 INVALID_THICKNESS', badThick.status === 400 && badThick.data.error.code === 'INVALID_THICKNESS', badThick.data);
      const badThick2 = await call('POST', '/api/line', { token: ft, body: { x1: RX, y1: RY, x2: RX + 1, y2: RY, color: 1, thickness: 1.5 } });
      ok('line fractional thickness -> 400 INVALID_THICKNESS', badThick2.status === 400 && badThick2.data.error.code === 'INVALID_THICKNESS', badThick2.data);
      const rectBig = await call('POST', '/api/rect', { token: ft, body: { x1: RX, y1: RY, x2: RX + 600, y2: RY + 600, color: 3 } });
      ok('rect > 300000 cells -> 400 RECT_TOO_LARGE', rectBig.status === 400 && rectBig.data.error.code === 'RECT_TOO_LARGE', rectBig.data);

      const beforeRect = await pointsNow(ft);
      const rect1 = await call('POST', '/api/rect', { token: ft, body: { x1: RX + 2, y1: RY + 1, x2: RX, y2: RY, color: 3 } });
      ok(
        'rect 3x2 (reversed corners): 6 cells placed, charged 6, points -6',
        rect1.status === 200 &&
          rect1.data.type === 'rect' &&
          rect1.data.cells === 6 &&
          rect1.data.changed === 6 &&
          rect1.data.skipped === 0 &&
          rect1.data.charged === 6 &&
          rect1.data.pixels.length === 6 &&
          rect1.data.points === fmt2(beforeRect - 6) &&
          rect1.data.pixels.every((p) => p.color === 3 && p.ownerId === fid && p.x >= RX && p.x <= RX + 2 && p.y >= RY && p.y <= RY + 1),
        { summary: rect1.data && { cells: rect1.data.cells, changed: rect1.data.changed, charged: rect1.data.charged, points: rect1.data.points }, beforeRect }
      );
      const rectSame = await call('POST', '/api/rect', { token: ft, body: { x1: RX, y1: RY, x2: RX + 2, y2: RY + 1, color: 3 } });
      ok('rect repaint same color: skipped 6, charged 0', rectSame.status === 200 && rectSame.data.changed === 0 && rectSame.data.skipped === 6 && rectSame.data.charged === 0, rectSame.data);

      // ---- 粗细直线 ----
      const beforeThick = await pointsNow(ft);
      const thick2 = await call('POST', '/api/line', { token: ft, body: { x1: RX + 10, y1: RY + 20, x2: RX + 14, y2: RY + 20, color: 5, thickness: 2 } });
      const thickPts = thick2.data && thick2.data.pixels ? new Set(thick2.data.pixels.map((p) => p.x + ',' + p.y)) : new Set();
      ok(
        'line thickness 2 over 5 cells -> 6x2=12 cells, charged 12',
        thick2.status === 200 &&
          thick2.data.type === 'line' &&
          thick2.data.thickness === 2 &&
          thick2.data.cells === 12 &&
          thick2.data.changed === 12 &&
          thick2.data.charged === 12 &&
          thickPts.size === 12 &&
          thick2.data.points === fmt2(beforeThick - 12),
        { summary: thick2.data && { cells: thick2.data.cells, changed: thick2.data.changed, charged: thick2.data.charged }, size: thickPts.size }
      );
      const thick3 = await call('POST', '/api/line', { token: ft, body: { x1: RX + 10, y1: RY + 30, x2: RX + 10, y2: RY + 30, color: 6, thickness: 3 } });
      ok('single point with thickness 3 -> 9-cell square', thick3.status === 200 && thick3.data.cells === 9 && thick3.data.changed === 9 && thick3.data.charged === 9, thick3.data);
      const thickTooMany = await call('POST', '/api/line', { token: ft, body: { x1: RX + 100, y1: RY + 100, x2: RX + 20099, y2: RY + 100, color: 6, thickness: 16 } });
      ok('thick long line over shape cell cap -> 400 SHAPE_TOO_LARGE', thickTooMany.status === 400 && thickTooMany.data.error.code === 'SHAPE_TOO_LARGE', thickTooMany.data);

      // ---- 擦除：别人的无保护像素 → 赚 0.05/格 ----
      const beforeErase = await pointsNow(et);
      const eraRect = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: RX, y1: RY, x2: RX + 2, y2: RY + 1 } });
      ok(
        'erase rect erases 6 pixels of another player: +0.30 points',
        eraRect.status === 200 &&
          eraRect.data.type === 'erase' &&
          eraRect.data.erased === 6 &&
          eraRect.data.blocked === 0 &&
          eraRect.data.gained === 0.3 &&
          eraRect.data.erasedCells.length === 6 &&
          eraRect.data.points === fmt2(beforeErase + 0.3),
        { summary: eraRect.data && { erased: eraRect.data.erased, gained: eraRect.data.gained, points: eraRect.data.points }, beforeErase }
      );
      const chunkAfterErase = await call('GET', `/api/chunks/data?keys=${rkey(RX, RY)}`);
      const leftAfterErase = new Set(
        ((chunkAfterErase.data.chunks[rkey(RX, RY)] || {}).pixels || []).map(
          (p) => Math.floor(RX / CHUNK) * CHUNK + p[0] + ',' + (Math.floor(RY / CHUNK) * CHUNK + p[1])
        )
      );
      ok(
        'erased 6 pixels removed from chunk data',
        [...leftAfterErase].every((k) => {
          const [x, y] = k.split(',').map(Number);
          return !(x >= RX && x <= RX + 2 && y >= RY && y <= RY + 1);
        }),
        [...leftAfterErase]
      );
      const eraEmpty = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: RX, y1: RY, x2: RX + 2, y2: RY + 1 } });
      ok('erasing empty cells: erased 0, skipped 6, no points', eraEmpty.status === 200 && eraEmpty.data.erased === 0 && eraEmpty.data.skipped === 6 && eraEmpty.data.gained === 0 && (await pointsNow(et)) === fmt2(beforeErase + 0.3), eraEmpty.data);
      // 独立区块被擦空后应从索引消失
      const EX0 = RX + 1000;
      const EY0 = RY + 1000;
      await call('POST', '/api/paint', { token: ft, body: { x: EX0, y: EY0, color: 7 } });
      const eraSolo = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: EX0, y1: EY0, x2: EX0, y2: EY0 } });
      const metadata = await call('GET', `/api/chunks/meta?x1=${EX0 - 64}&y1=${EY0 - 64}&x2=${EX0 + 64}&y2=${EY0 + 64}`);
      const chunksData = await call('GET', `/api/chunks/data?keys=${rkey(EX0, EY0)}`);
      ok(
        'erasing the last pixel of a chunk removes it from chunks index/meta',
        eraSolo.status === 200 && eraSolo.data.erased === 1 && eraSolo.data.gained === 0.05 && !chunksData.data.chunks[rkey(EX0, EY0)] && !(metadata.data.chunks || []).some((c) => c[0] === Math.floor(EX0 / CHUNK) && c[1] === Math.floor(EY0 / CHUNK)),
        { era: eraSolo.data, meta: metadata.data, data: chunksData.data }
      );

      // 线擦除（带粗细）擦掉 5 格直线
      const beforeLineErase = await pointsNow(et);
      const eraLine = await call('POST', '/api/erase', { token: et, body: { shape: 'line', x1: RX + 10, y1: RY + 20, x2: RX + 14, y2: RY + 20, thickness: 2 } });
      ok('line erase thickness 2 erases 12 pixels: +0.60 points', eraLine.status === 200 && eraLine.data.erased === 12 && eraLine.data.gained === 0.6 && eraLine.data.points === fmt2(beforeLineErase + 0.6), eraLine.data);

      // ---- 受保护像素无法被擦除 ----
      const PX = RX + 30;
      const PY = RY + 30;
      await call('POST', '/api/paint', { token: ft, body: { x: PX, y: PY, color: 2 } });
      await call('POST', '/api/protect', { token: ft, body: { x: PX, y: PY } });
      const beforeShieldErase = await pointsNow(et);
      const eraShield = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: PX, y1: PY, x2: PX, y2: PY } });
      ok('pixel with shield is skipped by eraser (blocked 1, no points)', eraShield.status === 200 && eraShield.data.erased === 0 && eraShield.data.blocked === 1 && eraShield.data.gained === 0 && (await pointsNow(et)) === beforeShieldErase, eraShield.data);

      // ---- 区域保护：价格、购买、激活 ----
      setPts(fid, 50000);
      for (const bad of [0, 100000001, 1.5, -3]) {
        const r = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'protect_pool', n: bad } });
        ok(`protect n=${bad} rejected -> 400 INVALID_N`, r.status === 400 && r.data.error.code === 'INVALID_N', r.data);
      }
      const poorProtect = await call('POST', '/api/shop/buy', { token: et, body: { itemId: 'protect_pool', n: 1000 } });
      ok('protect with insufficient points -> 402 NO_POINTS', poorProtect.status === 402 && poorProtect.data.error.code === 'NO_POINTS', poorProtect.data);
      const pBeforeBuy = await pointsNow(ft);
      const buyP1 = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'protect_pool', n: 100 } });
      const expPrice100 = expectProtectPrice(100);
      ok(
        'buy protect n=100: charged formula price, voucher unused',
        buyP1.status === 200 &&
          buyP1.data.type === 'protection_bought' &&
          buyP1.data.protection.nTotal === 100 &&
          buyP1.data.protection.nLeft === 100 &&
          !buyP1.data.protection.used &&
          !buyP1.data.protection.active &&
          buyP1.data.charged === expPrice100 &&
          buyP1.data.points === fmt2(pBeforeBuy - expPrice100) &&
          buyP1.data.protections.length === 1,
        { expPrice100, data: buyP1.data && { charged: buyP1.data.charged, points: buyP1.data.points, protection: buyP1.data.protection } }
      );
      const buyP1id = buyP1.data.protection.id;
      const beforeUse = await pointsNow(ft);
      const useP1 = await call('POST', '/api/shop/use', { token: ft, body: { itemId: 'protect_pool', id: buyP1id, mode: 'area', x1: PX - 2, y1: PY - 2, x2: PX + 2, y2: PY + 2 } });
      ok(
        'activate area protection: 5h expiry, active, no extra points',
        useP1.status === 200 &&
          useP1.data.type === 'protection_activated' &&
          useP1.data.protection.active &&
          useP1.data.protection.mode === 'area' &&
          useP1.data.protection.expiresAt > Date.now() + 5 * 3600 * 1000 - 60000 &&
          useP1.data.protection.expiresAt <= Date.now() + 5 * 3600 * 1000 + 5000 &&
          useP1.data.protection.nLeft === 100 &&
          (await pointsNow(ft)) === beforeUse,
        useP1.data
      );
      const useAgain = await call('POST', '/api/shop/use', { token: ft, body: { itemId: 'protect_pool', id: buyP1id, mode: 'all' } });
      ok('reusing a used protection voucher -> 409 ALREADY_USED', useAgain.status === 409 && useAgain.data.error.code === 'ALREADY_USED', useAgain.data);
      const useOtherVoucher = await call('POST', '/api/shop/use', { token: et, body: { itemId: 'protect_pool', id: buyP1id, mode: 'all' } });
      ok('activating someone else voucher -> 404 PROTECTION_NOT_FOUND', useOtherVoucher.status === 404 && useOtherVoucher.data.error.code === 'PROTECTION_NOT_FOUND', useOtherVoucher.data);

      // 同步里能看到公开的保护区域
      const syncP = await call('POST', '/api/sync', { body: { x1: PX - 200, y1: PY - 200, x2: PX + 200, y2: PY + 200, cx: PX, cy: PY, have: {} } });
      const syncArea = syncP.data.protections && syncP.data.protections.areas.find((a) => a.id === buyP1id);
      ok('sync exposes active area protection', !!syncArea && syncArea.x1 === PX - 2 && syncArea.x2 === PX + 2 && syncArea.nLeft === 100 && syncArea.userId === fid, syncP.data.protections);

      // 攻击被区域保护挡下（消耗 1 次，颜色不变，仍扣攻击者 1 积分）
      await call('POST', '/api/paint', { token: ft, body: { x: PX, y: PY, color: 2 } }); // 同色 noop 不影响
      const atkBefore = await pointsNow(et);
      const atkP1 = await call('POST', '/api/paint', { token: et, body: { x: PX, y: PY, color: 7 } });
      ok(
        'paint on area-protected pixel: blocked by protection, nLeft 99, color unchanged, attacker charged 1',
        atkP1.status === 200 &&
          atkP1.data.type === 'blocked' &&
          atkP1.data.blockedBy === 'protection' &&
          atkP1.data.protection &&
          atkP1.data.protection.nLeft === 99 &&
          atkP1.data.protection.mode === 'area' &&
          atkP1.data.pixel.color === 2 &&
          atkP1.data.pixel.ownerId === fid &&
          atkP1.data.points === fmt2(atkBefore - 1),
        atkP1.data
      );
      const prots1 = await getProts(ft);
      ok('area protection nLeft persisted = 99', prots1.some((p) => p.id === buyP1id && p.nLeft === 99 && p.active), prots1);

      // 区域内的其他玩家像素同样受保护（包括擦除无法擦掉）
      const QX2 = PX + 1;
      const QY2 = PY + 1;
      await call('POST', '/api/paint', { token: ft, body: { x: QX2, y: QY2, color: 4 } });
      const eraProt = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: QX2, y1: QY2, x2: QX2, y2: QY2 } });
      const protsAfterErase = await getProts(ft);
      ok(
        'eraser skips area-protected pixel and does not consume protection',
        eraProt.status === 200 && eraProt.data.blocked === 1 && eraProt.data.erased === 0 && protsAfterErase.find((p) => p.id === buyP1id).nLeft === 99,
        { era: eraProt.data, prots: protsAfterErase }
      );

      // 保护只防别人：自己的像素即使有保护，自己也能擦掉（且不消耗保护次数）
      await call('POST', '/api/paint', { token: ft, body: { x: PX - 2, y: PY - 2, color: 6 } });
      const ownProtBefore = await pointsNow(ft);
      const eraOwnProt = await call('POST', '/api/erase', { token: ft, body: { shape: 'rect', x1: PX - 2, y1: PY - 2, x2: PX - 2, y2: PY - 2 } });
      const protsAfterOwn = await getProts(ft);
      ok(
        'owner can erase own pixel even inside own area protection (nLeft unchanged)',
        eraOwnProt.status === 200 && eraOwnProt.data.erased === 1 && eraOwnProt.data.blocked === 0 && eraOwnProt.data.gained === 0.05 && eraOwnProt.data.points === fmt2(ownProtBefore + 0.05) && protsAfterOwn.find((p) => p.id === buyP1id).nLeft === 99,
        { era: eraOwnProt.data, prots: protsAfterOwn }
      );
      const OSX = RX + 45;
      const OSY = RY + 45;
      await call('POST', '/api/paint', { token: et, body: { x: OSX, y: OSY, color: 5 } });
      await call('POST', '/api/protect', { token: et, body: { x: OSX, y: OSY } });
      const ownShieldBefore = await pointsNow(et);
      const eraOwnShield = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: OSX, y1: OSY, x2: OSX, y2: OSY } });
      ok(
        'owner can erase own pixel even with shield on it',
        eraOwnShield.status === 200 && eraOwnShield.data.erased === 1 && eraOwnShield.data.blocked === 0 && eraOwnShield.data.gained === 0.05 && eraOwnShield.data.points === fmt2(ownShieldBefore + 0.05),
        eraOwnShield.data
      );

      // ---- 全体保护（保护自己当前拥有的所有像素） ----
      const buyP2 = await call('POST', '/api/shop/buy', { token: ft, body: { itemId: 'protect_pool', n: 50 } });
      ok('buy second protection n=50 with formula price', buyP2.status === 200 && buyP2.data.charged === expectProtectPrice(50) && buyP2.data.protection.nLeft === 50, buyP2.data);
      const buyP2id = buyP2.data.protection.id;
      const useP2 = await call('POST', '/api/shop/use', { token: ft, body: { itemId: 'protect_pool', id: buyP2id, mode: 'all' } });
      ok('activate all-pixels protection', useP2.status === 200 && useP2.data.protection.mode === 'all' && useP2.data.protection.active, useP2.data);
      const OUTX = RX + 60;
      const OUTY = RY + 60; // 区域保护范围外
      await call('POST', '/api/paint', { token: ft, body: { x: OUTX, y: OUTY, color: 8 } });
      const atkAll = await call('POST', '/api/paint', { token: et, body: { x: OUTX, y: OUTY, color: 1 } });
      ok(
        'paint on pixel outside any area but owned by all-protected user -> blocked by protection (nLeft 49)',
        atkAll.status === 200 && atkAll.data.type === 'blocked' && atkAll.data.blockedBy === 'protection' && atkAll.data.protection.nLeft === 49 && atkAll.data.pixel.color === 8,
        atkAll.data
      );
      const syncAll = await call('POST', '/api/sync', { body: { x1: OUTX - 100, y1: OUTY - 100, x2: OUTX + 100, y2: OUTY + 100, cx: OUTX, cy: OUTY, have: {} } });
      ok('sync exposes active all-protection owner', (syncAll.data.protections.all || []).some((a) => a.userId === fid && a.id === buyP2id), syncAll.data.protections);

      // 保护过期后失效：可被正常占领
      withDb((db) => db.prepare('UPDATE protections SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, buyP2id));
      const atkAfterExp = await call('POST', '/api/paint', { token: et, body: { x: OUTX, y: OUTY, color: 1 } });
      ok('expired all-protection no longer blocks: pixel taken over', atkAfterExp.status === 200 && atkAfterExp.data.type === 'painted' && atkAfterExp.data.tookOver === true && atkAfterExp.data.pixel.ownerId === eid, atkAfterExp.data);

      // 积分上限截断擦除奖励
      await call('POST', '/api/paint', { token: ft, body: { x: RX + 70, y: RY + 70, color: 6 } });
      await call('POST', '/api/paint', { token: ft, body: { x: RX + 71, y: RY + 70, color: 6 } });
      setPts(eid, 49999.98);
      const nearCap = await call('POST', '/api/erase', { token: et, body: { shape: 'rect', x1: RX + 70, y1: RY + 70, x2: RX + 71, y2: RY + 70 } });
      ok(
        'erase reward capped at POINT_CAP (0.10 nominal -> 0.02 gained)',
        nearCap.status === 200 && nearCap.data.erased === 2 && nearCap.data.fullReward === 0.1 && nearCap.data.gained === 0.02 && nearCap.data.capped === true && nearCap.data.points === 50000,
        nearCap.data
      );
      const eraUnauth = await call('POST', '/api/erase', { body: { shape: 'rect', x1: 0, y1: 0, x2: 0, y2: 0 } });
      ok('erase without login -> 401', eraUnauth.status === 401, eraUnauth.data);
      const eraBadShape = await call('POST', '/api/erase', { token: et, body: { shape: 'circle', x1: 0, y1: 0, x2: 0, y2: 0 } });
      ok('erase invalid shape -> 400 INVALID_SHAPE', eraBadShape.status === 400 && eraBadShape.data.error.code === 'INVALID_SHAPE', eraBadShape.data);
    }
  }

  // =========================================================================
  // 积分锁定账号（站长 CCief）：积分恒为 1，任何操作都不扣不增、不报积分不足
  // =========================================================================
  if (!externalBase) {
    const regLocked = await register('CCief');
    const lockedToken = regLocked.data.token;
    const lockedId = regLocked.data.user.id;
    ok(
      'locked account: points fixed at 1 right after register',
      regLocked.status === 201 && regLocked.data.user.points === 1 && regLocked.data.user.pointsLocked === true,
      regLocked.data.user
    );
    const lockedMe = await call('GET', '/api/me', { token: lockedToken });
    ok('locked account: /api/me stays 1 with no regen countdown', lockedMe.status === 200 && lockedMe.data.user.points === 1 && lockedMe.data.user.nextPointInMs === null && lockedMe.data.user.pointsLocked === true, lockedMe.data.user);

    // 即使库里被手动改成别的值，下一次请求也会回到 1
    withDb((db) => db.prepare('UPDATE users SET points = 12345, last_regen = ? WHERE id = ?').run(Date.now() - 999999, lockedId));
    const lockedReset = await call('GET', '/api/me', { token: lockedToken });
    ok('locked account: external point change is reset to 1', lockedReset.data.user.points === 1, lockedReset.data.user);

    const LX = 75_000_000;
    const LY = 75_000_000;
    const lockedPaint = await call('POST', '/api/paint', { token: lockedToken, body: { x: LX, y: LY, color: 4 } });
    ok('locked account paints with 1 point and stays at 1', lockedPaint.status === 200 && lockedPaint.data.type === 'placed' && lockedPaint.data.points === 1, lockedPaint.data);
    const lockedShield = await call('POST', '/api/protect', { token: lockedToken, body: { x: LX, y: LY } });
    ok('locked account adds shield without losing its last point', lockedShield.status === 200 && lockedShield.data.points === 1 && lockedShield.data.pixel.shields === 1, lockedShield.data);
    const lockedBuy = await call('POST', '/api/shop/buy', { token: lockedToken, body: { itemId: 'barrier' } });
    ok('locked account buys 4750-point barrier while showing 1 point', lockedBuy.status === 200 && lockedBuy.data.points === 1 && lockedBuy.data.inventory.barrier === 1, lockedBuy.data);
    const lockedBrush = await call('POST', '/api/shop/buy', { token: lockedToken, body: { itemId: 'line_brush' } });
    ok('locked account buys line brush with 1 point shown', lockedBrush.status === 200 && lockedBrush.data.points === 1 && lockedBrush.data.inventory.line_brush === 1, lockedBrush.data);
    const lockedLine = await call('POST', '/api/line', { token: lockedToken, body: { x1: LX + 1, y1: LY, x2: LX + 3, y2: LY, color: 5 } });
    ok('locked account draws a line and stays at 1', lockedLine.status === 200 && lockedLine.data.points === 1, lockedLine.data);
    const lockedErase = await call('POST', '/api/erase', { token: lockedToken, body: { shape: 'rect', x1: LX + 1, y1: LY, x2: LX + 3, y2: LY } });
    ok('locked account erases: no reward added, still 1 point', lockedErase.status === 200 && lockedErase.data.gained === 0 && lockedErase.data.points === 1, lockedErase.data);
    // ---- 永久保护：CCief 的像素别人永远改不了、擦不掉（自己照常） ----
    const bPtsBefore = await pointsNow(tokenB);
    const atkEternal = await call('POST', '/api/paint', { token: tokenB, body: { x: LX, y: LY, color: 9 } });
    ok(
      'attacking permanent-protected pixel is blocked for free',
      atkEternal.status === 200 && atkEternal.data.type === 'blocked' && atkEternal.data.blockedBy === 'eternal' && atkEternal.data.charged === 0 && atkEternal.data.pixel.ownerId === lockedId && atkEternal.data.pixel.color === 4 && atkEternal.data.pixel.shields === 1 && atkEternal.data.points === bPtsBefore && (await pointsNow(tokenB)) === bPtsBefore,
      atkEternal.data
    );
    const eraEternal = await call('POST', '/api/erase', { token: tokenB, body: { shape: 'rect', x1: LX, y1: LY, x2: LX, y2: LY } });
    ok('others cannot erase permanent-protected pixel', eraEternal.status === 200 && eraEternal.data.erased === 0 && eraEternal.data.blocked === 1, eraEternal.data);
    // 面画笔跨过永久保护像素：跳过该格且不计费，只画其余格子
    withDb((db) => db.prepare('UPDATE users SET points = 2000, last_regen = ? WHERE id = ?').run(Date.now(), idB));
    await call('POST', '/api/shop/buy', { token: tokenB, body: { itemId: 'rect_brush' } });
    const rectEternal = await call('POST', '/api/rect', { token: tokenB, body: { x1: LX, y1: LY, x2: LX, y2: LY + 1, color: 9 } });
    ok(
      'rect brush skips permanent-protected cell without charging it',
      rectEternal.status === 200 && rectEternal.data.changed === 1 && rectEternal.data.blocked === 1 && rectEternal.data.eternalBlocked === 1 && rectEternal.data.charged === 1,
      rectEternal.data
    );
    const afterRectA = await call('GET', `/api/chunks/data?keys=${Math.floor(LX / CHUNK)},${Math.floor(LY / CHUNK)}`);
    const rectTuple = afterRectA.data.chunks[`${Math.floor(LX / CHUNK)},${Math.floor(LY / CHUNK)}`].pixels.find((p) => p[0] === LX % CHUNK && p[1] === LY % CHUNK);
    ok('permanent-protected pixel still owned by CCief after rect attempt', rectTuple && rectTuple[4] === lockedId && rectTuple[2] === 4, rectTuple);
    // 自己可以正常改色、擦除
    const ownPaint = await call('POST', '/api/paint', { token: lockedToken, body: { x: LX, y: LY, color: 7 } });
    ok('owner can still repaint own permanent-protected pixel', ownPaint.status === 200 && ownPaint.data.type === 'painted' && ownPaint.data.pixel.ownerId === lockedId && ownPaint.data.pixel.color === 7 && ownPaint.data.points === 1, ownPaint.data);
    const ownErase = await call('POST', '/api/erase', { token: lockedToken, body: { shape: 'rect', x1: LX, y1: LY, x2: LX, y2: LY } });
    ok('owner can still erase own permanent-protected pixel', ownErase.status === 200 && ownErase.data.erased === 1 && ownErase.data.blocked === 0 && ownErase.data.points === 1, ownErase.data);
    const lockedDb = withDb((db) => db.prepare('SELECT points FROM users WHERE id = ?').get(lockedId));
    ok('locked account: database keeps points = 1', Number(lockedDb.points) === 1, lockedDb);
    // 超贵保护也能买（不出现 402 NO_POINTS）
    const lockedProt = await call('POST', '/api/shop/buy', { token: lockedToken, body: { itemId: 'protect_pool', n: 100000000 } });
    ok('locked account buys 1e8 protection with 1 point shown', lockedProt.status === 200 && lockedProt.data.points === 1, lockedProt.data);
  }

  // =========================================================================
  // 新手保护卡：24 小时 / 1000 次（激活、抵挡、到期失效）
  // =========================================================================
  if (!externalBase) {
    withDb((db) => db.prepare('UPDATE users SET points = 500, last_regen = ? WHERE id = ?').run(Date.now(), idA));
    const meAnow = await call('GET', '/api/me', { token: tokenA });
    const card = (meAnow.data.user.protections || []).find((p) => p.kind === 'newbie' && !p.used);
    ok('newbie card available for activation', !!card && card.hours === 24 && card.nLeft === 1000, card);
    const EX = 95_000_000;
    const EY = 95_000_000;
    const beforeAct = Date.now();
    const actRes = await call('POST', '/api/shop/use', { token: tokenA, body: { itemId: 'protect_pool', id: card.id, mode: 'area', x1: EX, y1: EY, x2: EX + 2, y2: EY + 2 } });
    const exp = actRes.data && actRes.data.protection;
    ok(
      'activating newbie card gives 24h protection with 1000 hits',
      actRes.status === 200 &&
        exp &&
        exp.hours === 24 &&
        exp.nLeft === 1000 &&
        exp.kind === 'newbie' &&
        exp.expiresAt >= beforeAct + 24 * 3600 * 1000 - 2000 &&
        exp.expiresAt <= Date.now() + 24 * 3600 * 1000 + 2000,
      exp
    );
    const paintA = await call('POST', '/api/paint', { token: tokenA, body: { x: EX + 1, y: EY + 1, color: 6 } });
    assert.equal(paintA.status, 200);
    const atkCard = await call('POST', '/api/paint', { token: tokenB, body: { x: EX + 1, y: EY + 1, color: 9 } });
    ok(
      '24h newbie protection blocks attack and consumes 1 hit (1000 -> 999)',
      atkCard.status === 200 &&
        atkCard.data.type === 'blocked' &&
        atkCard.data.blockedBy === 'protection' &&
        atkCard.data.protection &&
        atkCard.data.protection.id === card.id &&
        atkCard.data.protection.nLeft === 999 &&
        atkCard.data.pixel.ownerId === idA &&
        atkCard.data.pixel.color === 6,
      atkCard.data
    );
    withDb((db) => db.prepare('UPDATE protections SET expires_at = ? WHERE id = ?').run(Date.now() - 1000, card.id));
    const atkCardAfter = await call('POST', '/api/paint', { token: tokenB, body: { x: EX + 1, y: EY + 1, color: 9 } });
    ok('expired newbie card no longer blocks', atkCardAfter.status === 200 && atkCardAfter.data.type === 'painted' && atkCardAfter.data.tookOver === true, atkCardAfter.data);
  }

  // 区块 key 上限（兼容保留）
  {
    const keys = Array.from({ length: 64 }, (_, i) => `${i},${i}`).join(';');
    const res = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(keys));
    ok('64 chunk keys accepted', res.status === 200 && typeof res.data.chunks === 'object', res.status);
    const tooMany = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(Array.from({ length: 65 }, (_, i) => `${i},${i}`).join(';')));
    ok('65 chunk keys rejected', tooMany.status === 400 && tooMany.data.error.code === 'TOO_MANY_KEYS', tooMany.data);
    const badKey = await call('GET', '/api/chunks/data?keys=99999999,0');
    ok('out-of-range chunk key rejected', badKey.status === 400 && badKey.data.error.code === 'INVALID_KEYS', badKey.data);
  }

  // =========================================================================
  // 静态文件
  // =========================================================================
  {
    const res = await fetch(base + '/');
    const html = await res.text();
    ok('serves index.html', res.status === 200 && /text\/html/.test(res.headers.get('content-type') || '') && html.includes('PIXEL WORLD') && html.includes('id="authModal"'), res.status);
    ok('index.html has login form and no temp-login button', html.includes('type="password"') && html.includes('id="authForm"') && !html.includes('id="guestBtn"') && !html.includes('临时体验'));
    ok('index.html has task drawer, shop drawer, line brush tool', html.includes('id="taskDrawer"') && html.includes('id="shopDrawer"') && html.includes('data-tool="line"') && html.includes('id="useChip"'));
    ok('index.html loads i18n.js before app.js (English language pack)', html.includes('i18n.js') && html.indexOf('i18n.js') < html.indexOf('app.js'));
    const i18nRes = await fetch(base + '/i18n.js');
    const i18nText = await i18nRes.text();
    ok(
      'serves i18n.js with English dictionary and language switch',
      i18nRes.status === 200 && /javascript/.test(i18nRes.headers.get('content-type') || '') &&
        i18nText.includes('PW_I18N') &&
        i18nText.includes('PixelWorld · Infinite Pixel Canvas') &&
        i18nText.includes('Switch to English') &&
        i18nText.includes("lang === 'en'")
    );
    const css = await fetch(base + '/style.css');
    ok('serves style.css', css.status === 200 && /text\/css/.test(css.headers.get('content-type') || ''));
    const js = await fetch(base + '/app.js');
    const jsText = await js.text();
    ok(
      'app.js uses account/shop/line/activity endpoints and no temp register',
      js.status === 200 &&
        jsText.includes("'/api/account/login'") &&
        jsText.includes("'/api/account/register'") &&
        jsText.includes("'/api/shop/buy'") &&
        jsText.includes("'/api/shop/use'") &&
        jsText.includes("'/api/line'") &&
        jsText.includes("'/api/activity'") &&
        jsText.includes("'/api/tasks'") &&
        jsText.includes("'/api/tasks/claim'") &&
        !jsText.includes("'/api/register'") &&
        !jsText.includes("'/api/login'") &&
        !jsText.includes("'/api/guest'")
    );
    const traversal = await fetch(base + '/..%2f..%2fserver%2findex.js');
    const traversalText = await traversal.text();
    const traversalSafe =
      traversal.status === 400 ||
      traversal.status === 403 ||
      traversal.status === 404 ||
      (traversal.status === 200 && traversalText.includes('PIXEL WORLD') && !/createServer|node:sqlite|DatabaseSync/.test(traversalText));
    ok('blocks path traversal', traversalSafe, traversal.status);
    // gzip 压缩、ETag/304、版本化资源长期缓存：避免每次刷新重复下载几百 KB 静态资源 / 接口响应
    const gzApp = await fetch(base + '/app.js?v=smoke', { headers: { 'Accept-Encoding': 'gzip' } });
    const gzAppText = await gzApp.text();
    const etag = gzApp.headers.get('etag');
    ok(
      'versioned app.js is gzipped, immutable-cached and carries an ETag',
      gzApp.status === 200 &&
        gzApp.headers.get('content-encoding') === 'gzip' &&
        /immutable/.test(gzApp.headers.get('cache-control') || '') &&
        !!etag &&
        gzAppText.length > 10000 &&
        gzApp.headers.get('vary') === 'Accept-Encoding',
      { status: gzApp.status, enc: gzApp.headers.get('content-encoding'), cc: gzApp.headers.get('cache-control'), etag }
    );
    const notMod = etag
      ? await fetch(base + '/app.js?v=smoke', { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': etag } })
      : null;
    ok('matching ETag returns 304 without body', !!notMod && notMod.status === 304 && (await notMod.text()) === '', notMod && notMod.status);
    const gzMeta = await fetch(base + '/api/meta', { headers: { 'Accept-Encoding': 'gzip' } });
    const gzMetaJson = await gzMeta.json();
    ok(
      'large JSON API response is gzipped',
      gzMeta.status === 200 && gzMeta.headers.get('content-encoding') === 'gzip' && gzMetaJson.colors.length === 32,
      { enc: gzMeta.headers.get('content-encoding'), colors: gzMetaJson.colors && gzMetaJson.colors.length }
    );
    // 前端：最大缩小到 0.2 倍 + 轮询放慢到 6s/20s
    const jsNow = await fetch(base + '/app.js');
    const jsNowText = await jsNow.text();
    ok('frontend zoom-out limit is 0.2x and polling is throttled', /MIN_ZOOM = 0\.2\b/.test(jsNowText) && jsNowText.includes('POLL_IDLE_MS = 20000'), true);
    const notFound = await call('GET', '/api/does-not-exist');
    ok('unknown API -> 404 JSON', notFound.status === 404 && notFound.data.error.code === 'NOT_FOUND', notFound.data);
  }

  console.log(`\nAll ${passed} smoke tests passed.`);
} catch (err) {
  console.error('\nSMOKE TEST FAILED:', err && err.stack ? err.stack : err);
  if (serverErr) console.error('--- server stderr ---\n' + serverErr);
  process.exitCode = 1;
} finally {
  if (child) child.kill();
}
