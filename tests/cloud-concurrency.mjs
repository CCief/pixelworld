// 临时并发/边界测试：针对本地或线上 Pages 后端
const base = (process.env.SMOKE_BASE || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const call = async (method, p, { token, body } = {}) => {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
};
let pass = 0;
const ok = (name, cond, detail) => {
  console.log((cond ? '  ok  ' : '  FAIL ') + name + (cond ? '' : ' -> ' + JSON.stringify(detail)));
  if (cond) pass++; else process.exitCode = 1;
};

// 1) 并发消费：新账号 20 分，同时发 30 个落笔请求，必须恰好 20 个成功、5 个像素、积分不为负
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await call('POST', '/api/register', { body: { username: `Race_${suffix}` } });
  const token = reg.data.token;
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => call('POST', '/api/paint', { token, body: { x: 9_000_000 + i, y: 9_000_000, color: (i % 15) + 1 } }))
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const noPoints = results.filter((r) => r.status === 402).length;
  const other = results.filter((r) => r.status !== 200 && r.status !== 402);
  ok('concurrent: exactly 20 paints succeed', okCount === 20, { okCount, noPoints, other: other.map((r) => [r.status, r.data]) });
  ok('concurrent: remaining 10 rejected with 402 NO_POINTS', noPoints === 10 && other.length === 0, { noPoints, other: other.length });
  const me = await call('GET', '/api/me', { token });
  ok('concurrent: points never go negative', me.data.user.points === 0 && me.data.user.stats.pixels === 20, me.data.user && { points: me.data.user.points, stats: me.data.user.stats });
  const meta = await call('GET', `/api/chunks/meta?x1=${9_000_000}&y1=${9_000_000}&x2=${9_000_000 + 29}&y2=${9_000_000}`);
  ok('concurrent: chunk rev matches number of successful writes', meta.data.chunks.length === 1 && meta.data.chunks[0][2] >= 20, meta.data);
}

// 2) 两个账号同时抢同一格：只有一个 placed，另一个 painted 覆盖或 blocked 依结果而定；rev 递增无跳号丢失
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const [ra, rb] = await Promise.all([
    call('POST', '/api/register', { body: { username: `TugA_${suffix}` } }),
    call('POST', '/api/register', { body: { username: `TugB_${suffix}` } }),
  ]);
  const px = 8_000_000, py = 8_000_000;
  const [a, b] = await Promise.all([
    call('POST', '/api/paint', { token: ra.data.token, body: { x: px, y: py, color: 5 } }),
    call('POST', '/api/paint', { token: rb.data.token, body: { x: px, y: py, color: 6 } }),
  ]);
  ok('tug-of-war: both requests succeed', a.status === 200 && b.status === 200, { a: a.status, b: b.status, da: a.data && a.data.error, db: b.data && b.data.error });
  const data = await call('GET', `/api/chunks/data?keys=${Math.floor(px / 64)},${Math.floor(py / 64)}`);
  const chunk = data.data.chunks[`${Math.floor(px / 64)},${Math.floor(py / 64)}`];
  ok('tug-of-war: exactly one pixel in chunk with consistent rev', chunk && chunk.pixels.length === 1 && chunk.rev === Math.max(a.data.chunkRev, b.data.chunkRev), chunk);
}

// 3) 大量区块 key（接近上限 64）与非法 key
{
  const keys = Array.from({ length: 64 }, (_, i) => `${i},${i}`).join(';');
  const res = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(keys));
  ok('64 chunk keys accepted', res.status === 200 && typeof res.data.chunks === 'object', res.status);
  const tooMany = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(Array.from({ length: 65 }, (_, i) => `${i},${i}`).join(';')));
  ok('65 chunk keys rejected', tooMany.status === 400 && tooMany.data.error.code === 'TOO_MANY_KEYS', tooMany.data);
  const badKey = await call('GET', '/api/chunks/data?keys=99999999,0');
  ok('out-of-range chunk key rejected', badKey.status === 400 && badKey.data.error.code === 'INVALID_KEYS', badKey.data);
}

// 4) 64 个区块里确实有像素（>40 跨两个分组查询）
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await call('POST', '/api/register', { body: { username: `Many_${suffix}` } });
  const token = reg.data.token;
  // 一个像素落在 chunk (45,45) 内：超过 40 个 key 的第二组
  const x = 45 * 64 + 3, y = 45 * 64 + 7;
  await call('POST', '/api/paint', { token, body: { x, y, color: 3 } });
  const keys = Array.from({ length: 50 }, (_, i) => `${40 + i},${i === 5 ? 45 : 0}`); // 第 6 个 key 是 45,45
  const res = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(keys.join(';')));
  const chunk = res.data.chunks['45,45'];
  ok('second batch group returns pixel data', res.status === 200 && chunk && chunk.pixels.length === 1 && chunk.pixels[0][0] === 3 && chunk.pixels[0][1] === 7, chunk);
}

// 5) 同一账号并发领取同一个任务：只能成功一次，积分只加一次
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await call('POST', '/api/register', { body: { username: `Claim_${suffix}` } });
  const token = reg.data.token;
  const results = await Promise.all(
    Array.from({ length: 5 }, () => call('POST', '/api/tasks/claim', { token, body: { id: 'daily_checkin' } }))
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const dup = results.filter((r) => r.status === 409 && r.data && r.data.error && r.data.error.code === 'ALREADY_CLAIMED').length;
  const other = results.filter((r) => r.status !== 200 && r.status !== 409);
  ok('concurrent claim: exactly one succeeds, rest ALREADY_CLAIMED', okCount === 1 && dup === 4 && other.length === 0, {
    okCount,
    dup,
    other: other.map((r) => [r.status, r.data]),
  });
  const me = await call('GET', '/api/me', { token });
  ok('concurrent claim: points granted exactly once (20 + 30 = 50)', me.data.user.points === 50, me.data.user && me.data.user.points);
}

// 6) 同一账号并发落笔：统计与任务进度不丢失（20 次成功 -> paint_total / daily_paint = 20）
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await call('POST', '/api/register', { body: { username: `Stat_${suffix}` } });
  const token = reg.data.token;
  await Promise.all(
    Array.from({ length: 20 }, (_, i) =>
      call('POST', '/api/paint', { token, body: { x: 9_100_000 + i, y: 9_100_000, color: (i % 15) + 1 } })
    )
  );
  const tasks = await call('GET', '/api/tasks', { token });
  const byId = Object.fromEntries((tasks.data.tasks || []).map((t) => [t.id, t]));
  ok(
    'concurrent paints keep task progress consistent',
    tasks.status === 200 &&
      byId.once_paint_10.progress === 10 &&
      byId.once_paint_10.claimable === true &&
      byId.daily_paint_20.progress === 20 &&
      byId.daily_paint_20.claimable === true &&
      byId.once_colors_16.progress >= 8,
    { once10: byId.once_paint_10, daily20: byId.daily_paint_20, colors: byId.once_colors_16 }
  );
}

console.log(`\n${pass} checks passed`);
