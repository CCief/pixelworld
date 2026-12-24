import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import assert from 'node:assert/strict';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
// SMOKE_BASE=http://127.0.0.1:8788 可对已启动的服务（例如 wrangler pages dev 或线上 Pages）跑同一套测试，不再自己拉起 Node 后端
const externalBase = (process.env.SMOKE_BASE || '').replace(/\/+$/, '');
const dataDir = externalBase ? '' : mkdtempSync(path.join(os.tmpdir(), 'pixelworld-test-'));
const port = 0;

const child = externalBase
  ? null
  : spawn(process.execPath, ['--no-warnings', path.join(root, 'server', 'index.js')], {
      env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir },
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

try {
  await waitForServer();
  console.log(`server ready at ${base} (temp data: ${dataDir})`);

  // ---- meta & static ----
  {
    const { status, data, headers } = await call('GET', '/api/meta');
    ok('meta 200', status === 200);
    ok('CORS enabled', headers.get('access-control-allow-origin') === '*');
    ok('world is 1e8 x 1e8', data.worldSize === 100000000 && data.chunksPerAxis === 100000000 / data.chunkSize);
    ok('16 colors', Array.isArray(data.colors) && data.colors.length === 16);
    ok('economy defaults', data.startPoints === 20 && data.paintCost === 1 && data.shieldCost === 1 && data.pointCap === 100);
    ok('temp accounts never expire (ttl = 0)', data.tempTtlMs === 0 && data.guestTtlMs === undefined, data.tempTtlMs);
  }

  // ---- temp registration (no password, username optional) ----
  const suffix = Math.random().toString(36).slice(2, 7);
  const regA = await call('POST', '/api/register', { body: { username: `A_${suffix}` } });
  ok('temp register A 201 (no password needed)', regA.status === 201, regA.data);
  const tokenA = regA.data.token;
  const idA = regA.data.user.id;
  ok('A starts with 20 points', regA.data.user.points === 20);
  ok('A is marked as temp account', regA.data.user.isTemp === true && regA.data.user.isGuest === undefined);
  ok('A never expires (expiresAt = null)', regA.data.user.expiresAt === null, regA.data.user.expiresAt);
  ok('register response has token & stats', typeof tokenA === 'string' && regA.data.user.stats.pixels === 0);

  const regB = await call('POST', '/api/register', { body: { username: `B_${suffix}` } });
  ok('temp register B 201', regB.status === 201, regB.data);
  const tokenB = regB.data.token;
  const idB = regB.data.user.id;

  {
    const auto1 = await call('POST', '/api/register', { body: { username: '' } });
    ok('blank username -> random temp username', auto1.status === 201 && /^游客[0-9a-f]{5}$/.test(auto1.data.user.username) && auto1.data.user.isTemp === true, auto1.data && auto1.data.user);
    const auto2 = await call('POST', '/api/register', { body: {} });
    ok('missing username -> random temp username', auto2.status === 201 && /^游客[0-9a-f]{5}$/.test(auto2.data.user.username), auto2.data && auto2.data.user);
    ok('two random registrations get different names', auto1.data.user.username !== auto2.data.user.username);

    const dup = await call('POST', '/api/register', { body: { username: `a_${suffix}` } });
    ok('duplicate nickname rejected (case-insensitive)', dup.status === 409 && dup.data.error.code === 'USERNAME_TAKEN', dup.data);
    const shortName = await call('POST', '/api/register', { body: { username: 'a' } });
    ok('too-short nickname rejected', shortName.status === 400 && shortName.data.error.code === 'INVALID_USERNAME', shortName.data);
    const longName = await call('POST', '/api/register', { body: { username: 'x'.repeat(17) } });
    ok('too-long nickname rejected', longName.status === 400 && longName.data.error.code === 'INVALID_USERNAME', longName.data);
    const badName = await call('POST', '/api/register', { body: { username: 'bad name!' } });
    ok('invalid chars nickname rejected', badName.status === 400 && badName.data.error.code === 'INVALID_USERNAME', badName.data);

    const oldLogin = await call('POST', '/api/login', { body: { username: `A_${suffix}`, password: 'secret123' } });
    ok('old /api/login endpoint removed', oldLogin.status === 404 && oldLogin.data.error.code === 'NOT_FOUND', oldLogin.data);
    const oldGuest = await call('POST', '/api/guest', { body: {} });
    ok('old /api/guest endpoint removed', oldGuest.status === 404 && oldGuest.data.error.code === 'NOT_FOUND', oldGuest.data);
  }

  // ---- regular accounts (username + password), while temp accounts stay ----
  {
    const acctName = `User_${suffix}`;
    const reg1 = await call('POST', '/api/account/register', { body: { username: acctName, password: 'secret123' } });
    ok('regular register 201', reg1.status === 201 && typeof reg1.data.token === 'string', reg1.data);
    const token1 = reg1.data.token;
    const acctId = reg1.data.user.id;
    ok(
      'regular account isTemp=false, 20 points, never expires',
      reg1.data.user.isTemp === false && reg1.data.user.points === 20 && reg1.data.user.expiresAt === null,
      reg1.data.user
    );
    ok(
      'regular account response leaks no password data',
      !('password_hash' in reg1.data.user) && !('has_password' in reg1.data.user) && !JSON.stringify(reg1.data).includes('pbkdf2'),
      reg1.data.user
    );

    const missName = await call('POST', '/api/account/register', { body: { username: '', password: 'secret123' } });
    ok('regular register requires nickname', missName.status === 400 && missName.data.error.code === 'INVALID_USERNAME', missName.data);
    const shortName = await call('POST', '/api/account/register', { body: { username: 'a', password: 'secret123' } });
    ok('regular register rejects short nickname', shortName.status === 400 && shortName.data.error.code === 'INVALID_USERNAME', shortName.data);
    const shortPass = await call('POST', '/api/account/register', { body: { username: `User2_${suffix}`, password: '12345' } });
    ok('regular register rejects password < 6 chars', shortPass.status === 400 && shortPass.data.error.code === 'INVALID_PASSWORD', shortPass.data);
    const longPass = await call('POST', '/api/account/register', { body: { username: `User2_${suffix}`, password: 'x'.repeat(65) } });
    ok('regular register rejects password > 64 chars', longPass.status === 400 && longPass.data.error.code === 'INVALID_PASSWORD', longPass.data);
    const dupName = await call('POST', '/api/account/register', { body: { username: acctName.toLowerCase(), password: 'secret456' } });
    ok('regular register rejects duplicate nickname (case-insensitive)', dupName.status === 409 && dupName.data.error.code === 'USERNAME_TAKEN', dupName.data);

    const tempName = `Tmp_${suffix}`;
    const tmp = await call('POST', '/api/register', { body: { username: tempName } });
    ok('temp register still works alongside regular accounts', tmp.status === 201 && tmp.data.user.isTemp === true, tmp.data && tmp.data.user);
    const clashTemp = await call('POST', '/api/account/register', { body: { username: tempName, password: 'secret123' } });
    ok('regular register cannot take a temp account nickname', clashTemp.status === 409 && clashTemp.data.error.code === 'USERNAME_TAKEN', clashTemp.data);
    const tempLogin = await call('POST', '/api/account/login', { body: { username: tempName, password: 'whatever1' } });
    ok('temp account cannot password-login', tempLogin.status === 401 && tempLogin.data.error.code === 'INVALID_CREDENTIALS', tempLogin.data);

    const wrongPass = await call('POST', '/api/account/login', { body: { username: acctName, password: 'wrongpass' } });
    ok('login wrong password -> 401 INVALID_CREDENTIALS', wrongPass.status === 401 && wrongPass.data.error.code === 'INVALID_CREDENTIALS', wrongPass.data);
    const noUser = await call('POST', '/api/account/login', { body: { username: `Ghost_${suffix}`, password: 'secret123' } });
    ok('login unknown nickname -> 401 INVALID_CREDENTIALS', noUser.status === 401 && noUser.data.error.code === 'INVALID_CREDENTIALS', noUser.data);
    const missing = await call('POST', '/api/account/login', { body: { username: acctName, password: '' } });
    ok('login missing password -> 400 MISSING_FIELDS', missing.status === 400 && missing.data.error.code === 'MISSING_FIELDS', missing.data);

    const login1 = await call('POST', '/api/account/login', { body: { username: acctName.toUpperCase(), password: 'secret123' } });
    ok(
      'login succeeds (case-insensitive nickname) on a new session token',
      login1.status === 200 && typeof login1.data.token === 'string' && login1.data.token !== token1 && login1.data.user.id === acctId && login1.data.user.isTemp === false,
      login1.data && { token: typeof login1.data.token, user: login1.data.user }
    );
    const token2 = login1.data.token;
    const me2 = await call('GET', '/api/me', { token: token2 });
    ok('session from login works on /api/me', me2.status === 200 && me2.data.user.id === acctId && me2.data.user.isTemp === false, me2.data && me2.data.user);
    const me1 = await call('GET', '/api/me', { token: token1 });
    ok('original session still valid (multi-device)', me1.status === 200 && me1.data.user.id === acctId, me1.status);

    const out2 = await call('POST', '/api/logout', { token: token2, body: {} });
    ok('logout one session ok', out2.status === 200 && out2.data.ok === true);
    ok('logged-out login session revoked', (await call('GET', '/api/me', { token: token2 })).status === 401);
    ok('other device session survives logout', (await call('GET', '/api/me', { token: token1 })).status === 200);

    // 退出后重新登录，账号数据都还在
    await call('POST', '/api/logout', { token: token1, body: {} });
    ok('logout revokes the original session too', (await call('GET', '/api/me', { token: token1 })).status === 401);
  }

  // ---- paint ----
  const X = 50_000_000;
  const Y = 50_000_000;
  const CHUNK = 64;
  const cx = Math.floor(X / CHUNK);
  const cy = Math.floor(Y / CHUNK);

  {
    const unauth = await call('POST', '/api/paint', { body: { x: X, y: Y, color: 5 } });
    ok('paint without temp account -> 401', unauth.status === 401 && unauth.data.error.code === 'UNAUTHORIZED', unauth.data);
    const outOfRange = await call('POST', '/api/paint', { token: tokenA, body: { x: 100_000_000, y: 0, color: 5 } });
    ok('x = 1e8 rejected', outOfRange.status === 400 && outOfRange.data.error.code === 'INVALID_COORDS', outOfRange.data);
    const negative = await call('POST', '/api/paint', { token: tokenA, body: { x: -1, y: 0, color: 5 } });
    ok('negative coord rejected', negative.status === 400 && negative.data.error.code === 'INVALID_COORDS', negative.data);
    const badColor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 16 } });
    ok('color 16 rejected', badColor.status === 400 && badColor.data.error.code === 'INVALID_COLOR', badColor.data);
    const frac = await call('POST', '/api/paint', { token: tokenA, body: { x: 1.5, y: 0, color: 5 } });
    ok('fractional coord rejected', frac.status === 400 && frac.data.error.code === 'INVALID_COORDS', frac.data);
  }

  const first = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 5 } });
  ok('A places first pixel', first.status === 200 && first.data.type === 'placed' && first.data.charged === 1, first.data);
  ok('A points 19', first.data.points === 19);
  ok('first rev is 1', first.data.chunkRev === 1, first.data.chunkRev);
  const firstPixel = first.data.pixel;
  ok(
    'pixel DTO',
    firstPixel.x === X && firstPixel.y === Y && firstPixel.color === 5 && firstPixel.shields === 0 && firstPixel.ownerId === idA && firstPixel.ownerName === `A_${suffix}`,
    firstPixel
  );

  {
    const meta = await call('GET', `/api/chunks/meta?x1=${X - 10}&y1=${Y - 10}&x2=${X + 10}&y2=${Y + 10}`);
    ok('chunk meta lists 1 chunk', meta.status === 200 && meta.data.chunks.length === 1 && meta.data.truncated === false, meta.data);
    ok('chunk meta coords & rev', meta.data.chunks[0][0] === cx && meta.data.chunks[0][1] === cy && meta.data.chunks[0][2] === 1, meta.data.chunks[0]);

    const data = await call('GET', `/api/chunks/data?keys=${cx},${cy}`);
    const key = `${cx},${cy}`;
    const chunk = data.data.chunks[key];
    ok('chunk data returns pixels', data.status === 200 && chunk && chunk.rev === 1 && chunk.pixels.length === 1, data.data);
    const p = chunk.pixels[0];
    ok('chunk pixel local coords & owner', p[0] === X - cx * CHUNK && p[1] === Y - cy * CHUNK && p[2] === 5 && p[3] === 0 && p[4] === idA && p[5] === `A_${suffix}`, p);

    const emptyMeta = await call('GET', '/api/chunks/meta?x1=0&y1=0&x2=100&y2=100');
    ok('empty area returns no chunks', emptyMeta.status === 200 && emptyMeta.data.chunks.length === 0, emptyMeta.data);
    const badMeta = await call('GET', '/api/chunks/meta?x1=5&x2=1&y1=0&y2=10');
    ok('reversed bbox rejected', badMeta.status === 400 && badMeta.data.error.code === 'INVALID_BBOX', badMeta.data);

    // ---- combined /api/sync (one tunnel roundtrip) ----
    const syncBox = { x1: X - 10, y1: Y - 10, x2: X + 10, y2: Y + 10, cx: X, cy: Y };
    const sync1 = await call('POST', '/api/sync', { token: tokenA, body: { ...syncBox, bootstrap: true, have: {} } });
    ok(
      'sync bootstrap returns meta + user + chunk',
      sync1.status === 200 && sync1.data.meta.worldSize === 100000000 && sync1.data.user.username === `A_${suffix}` && sync1.data.user.points === 19 && sync1.data.chunkMeta.length === 1 && sync1.data.chunks[key].pixels.length === 1,
      sync1.data && { meta: !!sync1.data.meta, user: sync1.data.user && sync1.data.user.username, chunks: Object.keys(sync1.data.chunks || {}) }
    );
    const syncNoAuth = await call('POST', '/api/sync', { body: { ...syncBox, bootstrap: true, have: {} } });
    ok('sync bootstrap without token has no user', syncNoAuth.status === 200 && syncNoAuth.data.user === undefined && syncNoAuth.data.meta.worldSize === 100000000 && syncNoAuth.data.sessionInvalid === undefined);
    const syncInvalid = await call('POST', '/api/sync', { token: 'bogus-token', body: { ...syncBox, bootstrap: true, have: {} } });
    ok('sync bootstrap reports invalid token without 401', syncInvalid.status === 200 && syncInvalid.data.sessionInvalid === true && syncInvalid.data.user === undefined, syncInvalid.data);
    const syncHave = await call('POST', '/api/sync', { body: { ...syncBox, have: { [key]: 1 } } });
    ok('sync skips data for chunks with matching rev', syncHave.status === 200 && Object.keys(syncHave.data.chunks).length === 0 && syncHave.data.chunkMeta.length === 1 && syncHave.data.more === false, syncHave.data);
    const syncStale = await call('POST', '/api/sync', { body: { ...syncBox, have: { [key]: 0 } } });
    ok('sync resends data for stale chunks', syncStale.status === 200 && syncStale.data.chunks[key].rev === 1 && syncStale.data.chunks[key].pixels.length === 1, syncStale.data);
    const syncEmpty = await call('POST', '/api/sync', { body: { x1: 0, y1: 0, x2: 100, y2: 100, have: {} } });
    ok('sync returns no chunks for empty region', syncEmpty.status === 200 && syncEmpty.data.chunkMeta.length === 0 && Object.keys(syncEmpty.data.chunks).length === 0);
    const syncBad = await call('POST', '/api/sync', { body: { x1: 5, x2: 1, y1: 0, y2: 10 } });
    ok('sync rejects reversed bbox', syncBad.status === 400 && syncBad.data.error.code === 'INVALID_BBOX', syncBad.data);
  }

  // ---- same color noop / takeover ----
  {
    const noopB = await call('POST', '/api/paint', { token: tokenB, body: { x: X, y: Y, color: 5 } });
    ok('B paints same color -> noop, free', noopB.status === 200 && noopB.data.type === 'noop' && noopB.data.charged === 0 && noopB.data.points === 20, noopB.data);
    ok('noop keeps owner A', noopB.data.pixel.ownerId === idA);

    const takeB = await call('POST', '/api/paint', { token: tokenB, body: { x: X, y: Y, color: 6 } });
    ok(
      'B takes over unprotected pixel',
      takeB.status === 200 && takeB.data.type === 'painted' && takeB.data.tookOver === true && takeB.data.pixel.ownerId === idB && takeB.data.pixel.color === 6 && takeB.data.pixel.shields === 0,
      takeB.data
    );
    ok('B points 19', takeB.data.points === 19);
  }

  // ---- protection ----
  {
    const notOwner = await call('POST', '/api/protect', { token: tokenA, body: { x: X, y: Y } });
    ok('A cannot protect B pixel', notOwner.status === 403 && notOwner.data.error.code === 'NOT_OWNER', notOwner.data);

    const emptyProtect = await call('POST', '/api/protect', { token: tokenA, body: { x: X + 5, y: Y + 5 } });
    ok('cannot protect empty pixel', emptyProtect.status === 400 && emptyProtect.data.error.code === 'NOT_PAINTED', emptyProtect.data);

    const s1 = await call('POST', '/api/protect', { token: tokenB, body: { x: X, y: Y } });
    ok('B adds shield #1', s1.status === 200 && s1.data.type === 'protected' && s1.data.pixel.shields === 1 && s1.data.points === 18 && s1.data.charged === 1, s1.data);
    const s2 = await call('POST', '/api/protect', { token: tokenB, body: { x: X, y: Y } });
    ok('B stacks shield #2', s2.status === 200 && s2.data.pixel.shields === 2 && s2.data.points === 17, s2.data);

    const a1 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok(
      'A attack #1 blocked, shield 2 -> 1',
      a1.status === 200 && a1.data.type === 'blocked' && a1.data.pixel.shields === 1 && a1.data.pixel.color === 6 && a1.data.pixel.ownerId === idB && a1.data.charged === 1 && a1.data.points === 18,
      a1.data
    );
    const sameColor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 6 } });
    ok('same color attack is noop (no shield lost)', sameColor.status === 200 && sameColor.data.type === 'noop' && sameColor.data.pixel.shields === 1 && sameColor.data.points === 18, sameColor.data);

    const a2 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok('A attack #2 blocked, shield 1 -> 0', a2.status === 200 && a2.data.type === 'blocked' && a2.data.pixel.shields === 0 && a2.data.points === 17, a2.data);

    const a3 = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 8 } });
    ok(
      'A attack #3 takes over now-unshielded pixel',
      a3.status === 200 && a3.data.type === 'painted' && a3.data.tookOver === true && a3.data.pixel.ownerId === idA && a3.data.pixel.color === 8 && a3.data.pixel.shields === 0 && a3.data.points === 16,
      a3.data
    );

    const ownShield = await call('POST', '/api/protect', { token: tokenA, body: { x: X, y: Y } });
    ok('A adds shield to own pixel', ownShield.status === 200 && ownShield.data.pixel.shields === 1 && ownShield.data.points === 15, ownShield.data);
    const recolor = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 9 } });
    ok(
      'A recolors own shielded pixel, shield kept',
      recolor.status === 200 && recolor.data.type === 'painted' && recolor.data.tookOver === false && recolor.data.pixel.ownerId === idA && recolor.data.pixel.color === 9 && recolor.data.pixel.shields === 1 && recolor.data.points === 14,
      recolor.data
    );

    const ownSame = await call('POST', '/api/paint', { token: tokenA, body: { x: X, y: Y, color: 9 } });
    ok('owner same-color is noop', ownSame.status === 200 && ownSame.data.type === 'noop' && ownSame.data.charged === 0 && ownSame.data.pixel.shields === 1 && ownSame.data.points === 14, ownSame.data);
  }

  // ---- points cannot go below zero ----
  {
    const regC = await call('POST', '/api/register', { body: { username: `C_${suffix}` } });
    const tC = regC.data.token;
    let last;
    for (let i = 0; i < 20; i++) {
      last = await call('POST', '/api/paint', { token: tC, body: { x: 1000 + i, y: 1000, color: i % 16 } });
      assert.equal(last.status, 200);
    }
    ok('C spent all 20 points', last.data.points === 0, last.data.points);
    const broke = await call('POST', '/api/paint', { token: tC, body: { x: 2000, y: 1000, color: 1 } });
    ok('paint with 0 points -> 402 NO_POINTS', broke.status === 402 && broke.data.error.code === 'NO_POINTS', broke.data);
    const brokeProtect = await call('POST', '/api/protect', { token: tC, body: { x: 1000, y: 1000 } });
    ok('protect with 0 points -> 402 NO_POINTS', brokeProtect.status === 402 && brokeProtect.data.error.code === 'NO_POINTS', brokeProtect.data);
  }

  // ---- /api/me & logout ----
  {
    const me = await call('GET', '/api/me', { token: tokenA });
    ok('/api/me returns stats', me.status === 200 && me.data.user.stats.pixels === 1 && me.data.user.stats.shields === 1, me.data);
    ok('/api/me reports regen info', typeof me.data.user.regenIntervalMs === 'number' && typeof me.data.user.nextPointInMs === 'number', me.data.user);
    ok('/api/me marks temp account', me.data.user.isTemp === true && me.data.user.expiresAt === null);

    const regE = await call('POST', '/api/register', { body: { username: `E_${suffix}` } });
    const out = await call('POST', '/api/logout', { token: regE.data.token, body: {} });
    ok('logout ok', out.status === 200 && out.data.ok === true);
    const afterOut = await call('GET', '/api/me', { token: regE.data.token });
    ok('token revoked after logout', afterOut.status === 401 && afterOut.data.error.code === 'UNAUTHORIZED', afterOut.data);
  }

  // ---- temp accounts never expire (even if legacy expiry columns hold a past timestamp) ----
  if (!externalBase) {
    const regD = await call('POST', '/api/register', { body: { username: `D_${suffix}` } });
    const tD = regD.data.token;
    const idD = regD.data.user.id;
    const before = await call('GET', '/api/me', { token: tD });
    ok('D works before time-travel', before.status === 200);

    const db = new DatabaseSync(path.join(dataDir, 'pixelworld.db'));
    const past = Date.now() - 1000;
    db.prepare('UPDATE users SET expires_at = ? WHERE id = ?').run(past, idD);
    db.prepare('UPDATE sessions SET expires_at = ? WHERE user_id = ?').run(past, idD);
    db.close();

    const meStill = await call('GET', '/api/me', { token: tD });
    ok('temp account never expires on /api/me', meStill.status === 200 && meStill.data.user.expiresAt === null, meStill.data);
    const paintStill = await call('POST', '/api/paint', { token: tD, body: { x: 3000, y: 3000, color: 2 } });
    ok('temp account never expires on /api/paint', paintStill.status === 200 && paintStill.data.type === 'placed', paintStill.data);
    const protectStill = await call('POST', '/api/protect', { token: tD, body: { x: 3000, y: 3000 } });
    ok('temp account never expires on /api/protect', protectStill.status === 200 && protectStill.data.type === 'protected', protectStill.data);
  }

  // ---- regular account: paint + logout + password login restores the account ----
  {
    // 放在最后：这组会写一个像素并让全局 rev 递增，不能影响前面「first rev is 1」的断言
    const regP = await call('POST', '/api/account/register', { body: { username: `PaintU_${suffix}`, password: 'paint123' } });
    const pToken = regP.data.token;
    const acctPaint = await call('POST', '/api/paint', { token: pToken, body: { x: 123456, y: 654321, color: 3 } });
    ok('regular account can paint and pay points', acctPaint.status === 200 && acctPaint.data.type === 'placed' && acctPaint.data.points === 19, acctPaint.data);

    await call('POST', '/api/logout', { token: pToken, body: {} });
    const loginAgain = await call('POST', '/api/account/login', { body: { username: `PaintU_${suffix}`, password: 'paint123' } });
    ok(
      'after logout, password login restores the same account and points',
      loginAgain.status === 200 && loginAgain.data.user.id === regP.data.user.id && loginAgain.data.user.points >= 19 && loginAgain.data.user.points <= 100 && loginAgain.data.user.isTemp === false,
      loginAgain.data && loginAgain.data.user
    );
  }

  // ---- static files ----
  {
    const res = await fetch(base + '/');
    const html = await res.text();
    ok('serves index.html', res.status === 200 && /text\/html/.test(res.headers.get('content-type') || '') && html.includes('PIXEL WORLD') && html.includes('临时体验') && html.includes('id="authModal"'), res.status);
    ok('index.html has regular login form + temp button', html.includes('type="password"') && html.includes('id="authForm"') && html.includes('id="guestBtn"'));
    const css = await fetch(base + '/style.css');
    ok('serves style.css', css.status === 200 && /text\/css/.test(css.headers.get('content-type') || ''));
    const js = await fetch(base + '/app.js');
    const jsText = await js.text();
    ok('serves app.js', js.status === 200 && /javascript/.test(js.headers.get('content-type') || ''));
    ok(
      'app.js uses account endpoints and keeps temp register',
      jsText.includes("'/api/account/login'") &&
        jsText.includes("'/api/account/register'") &&
        jsText.includes("'/api/register'") &&
        !jsText.includes("'/api/login'") &&
        !jsText.includes("'/api/guest'")
    );
    const traversal = await fetch(base + '/..%2f..%2fserver%2findex.js');
    const traversalText = await traversal.text();
    // Cloudflare Pages 对未知路径会回退到 index.html（200）；关键是绝不能吐出后端源码
    const traversalSafe =
      traversal.status === 403 ||
      traversal.status === 404 ||
      (traversal.status === 200 && traversalText.includes('PIXEL WORLD') && !/createServer|node:sqlite|DatabaseSync/.test(traversalText));
    ok('blocks path traversal', traversalSafe, traversal.status);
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
