// 并发/边界测试：针对本地 Node 后端、wrangler pages dev 或线上 Pages 后端
const base = (process.env.SMOKE_BASE || 'http://127.0.0.1:8788').replace(/\/+$/, '');
const call = async (method, p, { token, body } = {}) => {
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
  let data = null;
  try {
    data = await res.json();
  } catch {}
  return { status: res.status, data };
};
let pass = 0;
const ok = (name, cond, detail) => {
  console.log((cond ? '  ok  ' : '  FAIL ') + name + (cond ? '' : ' -> ' + JSON.stringify(detail)));
  if (cond) pass++;
  else process.exitCode = 1;
};
const PASSWORD = 'pass1234';
const register = async (username) => call('POST', '/api/account/register', { body: { username, password: PASSWORD } });

// 1) 并发消费：新账号 20 分，同时发 30 个落笔请求，必须恰好 20 个成功、积分不为负
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await register(`Race_${suffix}`);
  const token = reg.data.token;
  const rx = Math.floor((9_000_000 + Math.floor(Math.random() * 800_000)) / 64) * 64;
  const ry = Math.floor((9_000_000 + Math.floor(Math.random() * 800_000)) / 64) * 64;
  const results = await Promise.all(
    Array.from({ length: 30 }, (_, i) => call('POST', '/api/paint', { token, body: { x: rx + i, y: ry, color: (i % 15) + 1 } }))
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const noPoints = results.filter((r) => r.status === 402).length;
  const other = results.filter((r) => r.status !== 200 && r.status !== 402);
  ok('concurrent: exactly 20 paints succeed', okCount === 20, { okCount, noPoints, other: other.map((r) => [r.status, r.data]) });
  ok('concurrent: remaining 10 rejected with 402 NO_POINTS', noPoints === 10 && other.length === 0, { noPoints, other: other.length });
  const me = await call('GET', '/api/me', { token });
  ok('concurrent: points never go negative', me.data.user.points === 0 && me.data.user.stats.pixels === 20, me.data.user && { points: me.data.user.points, stats: me.data.user.stats });
  const meta = await call('GET', `/api/chunks/meta?x1=${rx}&y1=${ry}&x2=${rx + 29}&y2=${ry}`);
  ok('concurrent: chunk rev matches number of successful writes', meta.data.chunks.length === 1 && meta.data.chunks[0][2] >= 20, meta.data);
}

// 2) 两个账号同时抢同一格：都成功且区块最终只有一个像素、rev 一致
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const [ra, rb] = await Promise.all([register(`TugA_${suffix}`), register(`TugB_${suffix}`)]);
  const px = 8_000_000 + Math.floor(Math.random() * 800_000);
  const py = 8_000_000 + Math.floor(Math.random() * 800_000);
  const [a, b] = await Promise.all([
    call('POST', '/api/paint', { token: ra.data.token, body: { x: px, y: py, color: 5 } }),
    call('POST', '/api/paint', { token: rb.data.token, body: { x: px, y: py, color: 6 } }),
  ]);
  ok('tug-of-war: both requests succeed', a.status === 200 && b.status === 200, { a: a.status, b: b.status, da: a.data && a.data.error, db: b.data && b.data.error });
  const data = await call('GET', `/api/chunks/data?keys=${Math.floor(px / 64)},${Math.floor(py / 64)}`);
  const chunk = data.data.chunks[`${Math.floor(px / 64)},${Math.floor(py / 64)}`];
  const finalRev = Math.max(a.data.chunkRev, b.data.chunkRev);
  ok('tug-of-war: exactly one pixel in chunk with consistent rev', chunk && chunk.pixels.length === 1 && chunk.rev === finalRev, chunk);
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
  const reg = await register(`Many_${suffix}`);
  const token = reg.data.token;
  const x = 45 * 64 + 3;
  const y = 45 * 64 + 7;
  await call('POST', '/api/paint', { token, body: { x, y, color: 3 } });
  const keys = Array.from({ length: 50 }, (_, i) => `${40 + i},${i === 5 ? 45 : 0}`);
  const res = await call('GET', '/api/chunks/data?keys=' + encodeURIComponent(keys.join(';')));
  const chunk = res.data.chunks['45,45'];
  ok('second batch group returns pixel data', res.status === 200 && chunk && chunk.pixels.length === 1 && chunk.pixels[0][0] === 3 && chunk.pixels[0][1] === 7, chunk);
}

// 5) 同一账号并发领取签到：只能成功一次，积分只加一次
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await register(`Claim_${suffix}`);
  const token = reg.data.token;
  const results = await Promise.all(Array.from({ length: 5 }, () => call('POST', '/api/tasks/claim', { token, body: { id: 'daily_checkin' } })));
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

// 6) 同一账号并发购买 1 积分护盾：20 分最多买 20 个，库存/积分/扣费原子一致
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await register(`Buy_${suffix}`);
  const token = reg.data.token;
  const results = await Promise.all(Array.from({ length: 24 }, () => call('POST', '/api/shop/buy', { token, body: { itemId: 'shield' } })));
  const okCount = results.filter((r) => r.status === 200).length;
  const noPoints = results.filter((r) => r.status === 402 && r.data && r.data.error && r.data.error.code === 'NO_POINTS').length;
  const other = results.filter((r) => r.status !== 200 && r.status !== 402);
  ok('concurrent buys: exactly 20 succeed, 4 rejected NO_POINTS', okCount === 20 && noPoints === 4 && other.length === 0, {
    okCount,
    noPoints,
    other: other.map((r) => [r.status, r.data]),
  });
  const me = await call('GET', '/api/me', { token });
  ok('concurrent buys: points 0 and inventory.shield === 20', me.data.user.points === 0 && me.data.user.inventory.shield === 20, { points: me.data.user.points, inventory: me.data.user.inventory });
}

// 7) 同一账号并发活动上报：在线时长不丢失（多次并发累加）
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await register(`Act_${suffix}`);
  const token = reg.data.token;
  const results = await Promise.all(
    Array.from({ length: 8 }, () => call('POST', '/api/activity', { token, body: { online: 10, cx: 50_000_000, cy: 50_000_000 } }))
  );
  const okCount = results.filter((r) => r.status === 200).length;
  const tasks = await call('GET', '/api/tasks', { token });
  const onlineTask = (tasks.data.tasks || []).find((t) => t.id.startsWith('online_'));
  ok('concurrent activity: all 8 reports succeed (retry on conflict)', okCount === 8, results.map((r) => [r.status, r.data && r.data.error]));
  ok('concurrent activity: online seconds accumulated to 80 without loss', onlineTask && onlineTask.progress === Math.min(onlineTask.target, 80), onlineTask);
}

// 8) 并发活动 + 落笔（不同表写入互相冲突时都能收敛）：先落笔 5 次再并发活动 + 领取
{
  const suffix = Math.random().toString(36).slice(2, 7);
  const reg = await register(`Mix_${suffix}`);
  const token = reg.data.token;
  const mx = 7_000_000 + Math.floor(Math.random() * 800_000);
  const my = 7_000_000 + Math.floor(Math.random() * 800_000);
  const paintRes = await Promise.all(
    Array.from({ length: 5 }, (_, i) => call('POST', '/api/paint', { token, body: { x: mx + i, y: my, color: (i % 15) + 1 } }))
  );
  ok('mixed: 5 paints succeed', paintRes.every((r) => r.status === 200), paintRes.map((r) => r.status));
  const [actRes, claimRes] = await Promise.all([
    call('POST', '/api/activity', { token, body: { online: 30, cx: 61_000_000, cy: 61_000_000 } }),
    call('POST', '/api/tasks/claim', { token, body: { id: 'daily_checkin' } }),
  ]);
  ok('mixed: activity and claim both succeed concurrently', actRes.status === 200 && claimRes.status === 200, { act: actRes.status, claim: claimRes.status, e1: actRes.data && actRes.data.error, e2: claimRes.data && claimRes.data.error });
  const me = await call('GET', '/api/me', { token });
  ok('mixed: points = 20 - 5 + 30 = 45 and region counted', me.data.user.points === 45, me.data.user.points);
  const tasks = await call('GET', '/api/tasks', { token });
  const tasksList = tasks.data.tasks;
  const onlineTask = tasksList.find((t) => t.id.startsWith('online_'));
  ok('mixed: activity stats survived merge with claim stats', onlineTask && onlineTask.progress >= Math.min(onlineTask.target, 30) && tasksList.find((t) => t.id === 'once_checkin_1').claimable === true, { onlineTask, c1: tasksList.find((t) => t.id === 'once_checkin_1') });
}

console.log(`\n${pass} checks passed`);
