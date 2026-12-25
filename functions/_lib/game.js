// D1 版游戏逻辑（与 server/game.js 行为一致）。
//
// D1 没有交互式事务，所以写操作采用「乐观并发 + _guard 断言」：
//   1. 一次 batch 读出 用户 / 像素 / 全局 rev 的快照；
//   2. 在内存里算出结果；
//   3. 再发一个 batch：先用 INSERT INTO _guard 做条件断言（不满足就让 CHECK 约束报错、整个 batch 回滚），
//      然后才写 users / pixels / inventory / kv。断言失败就重新读取并重试。

import { G } from './config.js';
import { HttpError } from './errors.js';

const WRITE_ATTEMPTS = 25;
const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // 每日任务按北京时间 0 点重置
const SHOP_MAP = new Map(G.SHOP_ITEMS.map((it) => [it.id, it]));

function conflictPause(attempt) {
  const ms = 4 + Math.random() * 12 + Math.min(attempt, 8) * 3;
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// ---------------------------------------------------------------------------
// 积分
// ---------------------------------------------------------------------------

export function accruePoints(user, now) {
  if (user.points >= G.POINT_CAP) return false;
  const interval = G.REGEN_INTERVAL_MS;
  const elapsed = now - user.last_regen;
  if (elapsed < interval) return false;
  const gain = Math.floor(elapsed / interval);
  const next = Math.min(G.POINT_CAP, user.points + gain);
  user.points = next;
  user.last_regen = next >= G.POINT_CAP ? now : user.last_regen + gain * interval;
  return true;
}

function chargePoints(user, cost, now) {
  if (user.points < cost) {
    throw new HttpError(402, 'NO_POINTS', '积分不足，稍等片刻会自动恢复');
  }
  if (user.points >= G.POINT_CAP) user.last_regen = now;
  user.points -= cost;
}

export function pointsState(user, now) {
  const nextPointInMs =
    user.points >= G.POINT_CAP ? null : Math.max(0, user.last_regen + G.REGEN_INTERVAL_MS - now);
  return {
    points: user.points,
    pointCap: G.POINT_CAP,
    regenIntervalMs: G.REGEN_INTERVAL_MS,
    nextPointInMs,
  };
}

export function publicUser(user, now) {
  return {
    id: user.id,
    username: user.username,
    createdAt: user.created_at,
    expiresAt: null, // 永久有效
    ...pointsState(user, now),
  };
}

function publicItem(item) {
  return {
    id: item.id,
    name: item.name,
    price: item.price,
    kind: item.kind,
    desc: item.desc,
    repeatable: item.repeatable !== false,
    hits: item.hits || 1,
    durationMs: item.durationMs || 0,
  };
}

export function getMeta() {
  return {
    worldSize: G.WORLD_SIZE,
    chunkSize: G.CHUNK_SIZE,
    chunksPerAxis: G.CHUNKS_PER_AXIS,
    colors: G.COLORS,
    startPoints: G.START_POINTS,
    regenIntervalMs: G.REGEN_INTERVAL_MS,
    pointCap: G.POINT_CAP,
    paintCost: G.PAINT_COST,
    shieldCost: G.SHIELD_COST,
    shopItems: G.SHOP_ITEMS.map(publicItem),
    lineMaxPixels: G.MAX_LINE_PIXELS,
    regionSize: G.REGION_SIZE,
    maxChunkKeys: G.MAX_CHUNK_KEYS,
  };
}

async function loadInventory(db, userId) {
  const { results } = await db.prepare('SELECT item_id, qty FROM inventory WHERE user_id = ?').bind(userId).all();
  const out = {};
  for (const r of results || []) {
    if (Number(r.qty) > 0) out[r.item_id] = Number(r.qty);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 任务系统（全部不消耗积分）
// ---------------------------------------------------------------------------

function dayKey(now) {
  return new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10);
}

function hash32(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function popcount(mask) {
  let n = 0;
  let m = Number(mask) || 0;
  while (m) {
    m &= m - 1;
    n++;
  }
  return n;
}

const DAILY_META = {
  online: {
    unit: 'seconds',
    title: (t) => `每日在线 ${Math.round(t / 60)} 分钟`,
    desc: (t) => `今天在画布停留累计 ${Math.round(t / 60)} 分钟（切到后台不计时，不需要消耗积分）`,
  },
  regions: {
    unit: 'count',
    title: (t) => `每日探索 ${t} 个新区域`,
    desc: (t) => `今天把视野移动到 ${t} 个从未去过的新区域（平移或坐标跳转都算，不需要消耗积分）`,
  },
  inspect: {
    unit: 'count',
    title: (t) => `每日观察 ${t} 个像素`,
    desc: (t) => `今天把鼠标移到 ${t} 个不同像素上查看信息（不需要消耗积分）`,
  },
  palette: {
    unit: 'count',
    title: (t) => `每日调色 ${t} 种颜色`,
    desc: (t) => `今天在调色盘切换 ${t} 种不同的颜色（不需要落笔，不消耗积分）`,
  },
};

function dailyDefsFor(userId, day) {
  return Object.keys(G.DAILY_POOL).map((key) => {
    const tiers = G.DAILY_POOL[key];
    const tier = tiers[hash32(`${userId}:${day}:${key}`) % tiers.length];
    const meta = DAILY_META[key];
    return {
      id: `${key}_${tier.target}`,
      category: 'daily',
      metric: `daily_${key}`,
      target: tier.target,
      reward: tier.reward,
      title: meta.title(tier.target),
      desc: meta.desc(tier.target),
      unit: meta.unit,
    };
  });
}

function tasksFor(userId, day) {
  return [
    {
      id: 'daily_checkin',
      category: 'daily',
      metric: 'checkin',
      target: 1,
      reward: G.CHECKIN_BASE_REWARD,
      title: '每日签到',
      desc: '',
      unit: 'count',
    },
    ...dailyDefsFor(userId, day),
    ...G.ACHIEVEMENTS.map((a) => ({ ...a, category: 'once', unit: a.unit || 'count' })),
  ];
}

function emptyStats(userId) {
  return {
    user_id: userId,
    paint_total: 0,
    placed: 0,
    painted: 0,
    taken: 0,
    broke: 0,
    shields_added: 0,
    color_mask: 0,
    checkin_total: 0,
    max_streak: 0,
    online_total: 0,
    regions_total: 0,
    claims_total: 0,
    palette_mask: 0,
    checkin_streak: 0,
    last_checkin_day: '',
    updated_at: 0,
  };
}

function hydrateStats(row, userId) {
  return { ...emptyStats(userId), ...(row || {}), user_id: userId };
}

function hydrateDaily(row, userId, day) {
  return {
    user_id: userId,
    day,
    paint: 0,
    shields: 0,
    taken: 0,
    broke: 0,
    online: 0,
    regions: 0,
    inspected: 0,
    palette_mask: 0,
    ...(row || {}),
  };
}

function statsStmt(db, stats, now) {
  return db
    .prepare(
      `INSERT INTO user_stats(user_id, paint_total, placed, painted, taken, broke, shields_added, color_mask,
                              checkin_total, max_streak, online_total, regions_total, claims_total, palette_mask,
                              checkin_streak, last_checkin_day, updated_at)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET
         paint_total = excluded.paint_total,
         placed = excluded.placed,
         painted = excluded.painted,
         taken = excluded.taken,
         broke = excluded.broke,
         shields_added = excluded.shields_added,
         color_mask = excluded.color_mask,
         checkin_total = excluded.checkin_total,
         max_streak = excluded.max_streak,
         online_total = excluded.online_total,
         regions_total = excluded.regions_total,
         claims_total = excluded.claims_total,
         palette_mask = excluded.palette_mask,
         checkin_streak = excluded.checkin_streak,
         last_checkin_day = excluded.last_checkin_day,
         updated_at = excluded.updated_at`
    )
    .bind(
      stats.user_id,
      Number(stats.paint_total) || 0,
      Number(stats.placed) || 0,
      Number(stats.painted) || 0,
      Number(stats.taken) || 0,
      Number(stats.broke) || 0,
      Number(stats.shields_added) || 0,
      Number(stats.color_mask) || 0,
      Number(stats.checkin_total) || 0,
      Number(stats.max_streak) || 0,
      Number(stats.online_total) || 0,
      Number(stats.regions_total) || 0,
      Number(stats.claims_total) || 0,
      Number(stats.palette_mask) || 0,
      Number(stats.checkin_streak) || 0,
      stats.last_checkin_day || '',
      now
    );
}

function dailyStmt(db, daily) {
  return db
    .prepare(
      `INSERT INTO user_daily(user_id, day, paint, shields, taken, broke, online, regions, inspected, palette_mask)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         paint = excluded.paint,
         shields = excluded.shields,
         taken = excluded.taken,
         broke = excluded.broke,
         online = excluded.online,
         regions = excluded.regions,
         inspected = excluded.inspected,
         palette_mask = excluded.palette_mask`
    )
    .bind(
      daily.user_id,
      daily.day,
      Number(daily.paint) || 0,
      Number(daily.shields) || 0,
      Number(daily.taken) || 0,
      Number(daily.broke) || 0,
      Number(daily.online) || 0,
      Number(daily.regions) || 0,
      Number(daily.inspected) || 0,
      Number(daily.palette_mask) || 0
    );
}

function metricValue(metric, stats, daily) {
  switch (metric) {
    case 'checkin':
      return 1;
    case 'daily_online':
      return Number(daily && daily.online) || 0;
    case 'daily_regions':
      return Number(daily && daily.regions) || 0;
    case 'daily_inspect':
      return Number(daily && daily.inspected) || 0;
    case 'daily_palette':
      return popcount(daily && daily.palette_mask);
    case 'checkin_total':
      return Number(stats.checkin_total) || 0;
    case 'max_streak':
      return Number(stats.max_streak) || 0;
    case 'online_total':
      return Number(stats.online_total) || 0;
    case 'regions_total':
      return Number(stats.regions_total) || 0;
    case 'claims_total':
      return Number(stats.claims_total) || 0;
    case 'palette_total':
      return popcount(stats.palette_mask);
    default:
      return 0;
  }
}

function checkinReward(streak) {
  return Math.min(
    G.CHECKIN_MAX_REWARD,
    G.CHECKIN_BASE_REWARD + G.CHECKIN_REWARD_STEP * Math.max(0, streak - 1)
  );
}

function checkinInfo(stats, now, claimedToday) {
  const today = dayKey(now);
  const yesterday = dayKey(now - 86_400_000);
  const last = stats.last_checkin_day || '';
  const cur = Math.max(0, Number(stats.checkin_streak) || 0);
  let streak;
  if (claimedToday || last === today) streak = Math.max(1, cur);
  else if (last === yesterday) streak = cur + 1;
  else streak = 1;
  const reward = checkinReward(streak);
  const nextReward = checkinReward(streak + 1);
  return { streak, reward, nextReward, claimedToday };
}

function publicTask(def, stats, daily, claimed, checkin) {
  let raw;
  let reward = def.reward;
  let title = def.title;
  let desc = def.desc;
  let streak;
  if (def.metric === 'checkin') {
    raw = 1;
    streak = checkin.streak;
    reward = checkin.reward;
    title = checkin.streak > 1 ? `每日签到 · 连续 ${checkin.streak} 天` : '每日签到';
    desc = checkin.claimedToday
      ? `今日已连续签到 ${checkin.streak} 天，明天签到可得 ${checkin.nextReward} 积分`
      : `连续签到奖励递增：今天 +${checkin.reward}，明天 +${checkin.nextReward}（最高 +${G.CHECKIN_MAX_REWARD}）`;
  } else {
    raw = metricValue(def.metric, stats, daily);
  }
  const done = raw >= def.target;
  const isClaimed = claimed.has(def.id);
  const out = {
    id: def.id,
    category: def.category,
    title,
    desc,
    target: def.target,
    progress: Math.min(raw, def.target),
    reward,
    unit: def.unit || 'count',
    claimed: isClaimed,
    claimable: done && !isClaimed,
  };
  if (streak !== undefined) out.streak = streak;
  return out;
}

function buildTaskList(user, stats, daily, claims, now, day) {
  const claimed = new Set((claims || []).map((c) => c.task_id));
  const checkin = checkinInfo(stats, now, claimed.has('daily_checkin'));
  const tasks = tasksFor(user.id, day).map((def) => publicTask(def, stats, daily, claimed, checkin));
  return {
    day,
    serverTime: now,
    tasks,
    claimableCount: tasks.filter((t) => t.claimable).length,
    points: user.points,
    pointCap: G.POINT_CAP,
  };
}

async function readTaskState(db, userId, day) {
  const [u, st, dl, cl] = await db.batch([
    db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(userId, day),
    db.prepare("SELECT task_id, day FROM task_claims WHERE user_id = ? AND (day = ? OR day = '')").bind(userId, day),
  ]);
  return {
    user: (u.results || [])[0] || null,
    stats: hydrateStats((st.results || [])[0], userId),
    daily: hydrateDaily((dl.results || [])[0], userId, day),
    claims: cl.results || [],
  };
}

async function listTasksFor(db, user, now, day) {
  const [st, dl, cl] = await db.batch([
    db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(user.id),
    db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(user.id, day),
    db.prepare("SELECT task_id, day FROM task_claims WHERE user_id = ? AND (day = ? OR day = '')").bind(user.id, day),
  ]);
  return buildTaskList(
    user,
    hydrateStats((st.results || [])[0], user.id),
    hydrateDaily((dl.results || [])[0], user.id, day),
    cl.results || [],
    now,
    day
  );
}

export async function listTasks(db, userId, now = Date.now()) {
  const day = dayKey(now);
  const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
  return listTasksFor(db, user, now, day);
}

function claimGuardStatement(db, { userId, expPoints, expLast, taskId, day }) {
  return db
    .prepare(
      `INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN
         EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?)
         AND NOT EXISTS(SELECT 1 FROM task_claims WHERE user_id = ? AND task_id = ? AND day = ?)
       THEN 1 ELSE 0 END`
    )
    .bind(userId, expPoints, expLast, userId, taskId, day);
}

export async function claimTask(db, userId, taskId) {
  const defNow = typeof taskId === 'string' ? tasksFor(userId, dayKey(Date.now())).find((t) => t.id === taskId) : null;
  if (!defNow) throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const dayNow = dayKey(now);
    const claimDay = defNow.category === 'daily' ? dayNow : '';
    const { user, stats, daily, claims } = await readTaskState(db, userId, dayNow);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);

    if ((claims || []).some((c) => c.task_id === defNow.id && c.day === claimDay)) {
      throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');
    }
    const raw = metricValue(defNow.metric, stats, daily);
    if (raw < defNow.target) throw new HttpError(400, 'TASK_NOT_DONE', '任务还没完成，继续加油');
    if (user.points >= G.POINT_CAP) {
      throw new HttpError(400, 'POINTS_FULL', `积分已达上限 ${G.POINT_CAP}，先花掉一些再领取吧`);
    }

    let reward = defNow.reward;
    if (defNow.metric === 'checkin') {
      const info = checkinInfo(stats, now, false);
      reward = info.reward;
      stats.checkin_streak = info.streak;
      stats.last_checkin_day = dayNow;
      stats.checkin_total = (Number(stats.checkin_total) || 0) + 1;
      stats.max_streak = Math.max(Number(stats.max_streak) || 0, info.streak);
    }
    stats.claims_total = (Number(stats.claims_total) || 0) + 1;

    const before = user.points;
    const after = Math.min(G.POINT_CAP, before + reward);
    const gained = after - before;
    user.points = after;
    if (after >= G.POINT_CAP) user.last_regen = now;

    try {
      await db.batch([
        claimGuardStatement(db, { userId, expPoints, expLast, taskId: defNow.id, day: claimDay }),
        db
          .prepare('INSERT INTO task_claims(user_id, task_id, day, reward, claimed_at) VALUES(?, ?, ?, ?, ?)')
          .bind(userId, defNow.id, claimDay, gained, now),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        statsStmt(db, stats, now),
      ]);
    } catch (err) {
      lastErr = err;
      const claimed = await db
        .prepare('SELECT 1 AS x FROM task_claims WHERE user_id = ? AND task_id = ? AND day = ?')
        .bind(userId, defNow.id, claimDay)
        .first();
      if (claimed) throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');
      await conflictPause(attempt);
      continue;
    }

    const list = await listTasksFor(db, user, now, dayNow);
    return {
      task: list.tasks.find((t) => t.id === defNow.id),
      reward,
      gained,
      capped: gained < reward,
      ...pointsState(user, now),
      list,
    };
  }
  console.error('[claim] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

// ---------------------------------------------------------------------------
// 活动上报（免费行为统计：在线 / 探索 / 观察 / 调色）
// ---------------------------------------------------------------------------

function clampInt(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function regionKeyOf(cx, cy) {
  return Math.floor(cx / G.REGION_SIZE) + ',' + Math.floor(cy / G.REGION_SIZE);
}

function userRevGuardStatement(db, { userId, expPoints, expLast, expRev }) {
  return db
    .prepare(
      `INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN
         EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?)
         AND EXISTS(SELECT 1 FROM kv WHERE k = 'rev' AND v = ?)
       THEN 1 ELSE 0 END`
    )
    .bind(userId, expPoints, expLast, String(expRev));
}

function activityGuardStatement(db, { userId, expPoints, expLast, expRev, statsRow, dailyRow, day }) {
  const parts = [
    'EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?)',
    "EXISTS(SELECT 1 FROM kv WHERE k = 'rev' AND v = ?)",
  ];
  const binds = [userId, expPoints, expLast, String(expRev)];
  if (statsRow) {
    parts.push(
      'EXISTS(SELECT 1 FROM user_stats WHERE user_id = ? AND online_total = ? AND palette_mask = ? AND regions_total = ?)'
    );
    binds.push(userId, Number(statsRow.online_total) || 0, Number(statsRow.palette_mask) || 0, Number(statsRow.regions_total) || 0);
  } else {
    parts.push('NOT EXISTS(SELECT 1 FROM user_stats WHERE user_id = ?)');
    binds.push(userId);
  }
  if (dailyRow) {
    parts.push(
      'EXISTS(SELECT 1 FROM user_daily WHERE user_id = ? AND day = ? AND online = ? AND inspected = ? AND palette_mask = ? AND regions = ?)'
    );
    binds.push(
      userId,
      day,
      Number(dailyRow.online) || 0,
      Number(dailyRow.inspected) || 0,
      Number(dailyRow.palette_mask) || 0,
      Number(dailyRow.regions) || 0
    );
  } else {
    parts.push('NOT EXISTS(SELECT 1 FROM user_daily WHERE user_id = ? AND day = ?)');
    binds.push(userId, day);
  }
  return db
    .prepare(`INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN ${parts.join(' AND ')} THEN 1 ELSE 0 END`)
    .bind(...binds);
}

export async function touchActivity(db, userId, input) {
  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const day = dayKey(now);
    const online = clampInt(input.online, 0, 60);
    const inspected = clampInt(input.inspected, 0, 100000);
    const paletteMask = clampInt(input.paletteMask, 0, 0xffff);
    let region = null;
    if (Number.isFinite(input.cx) && Number.isFinite(input.cy)) {
      const cx = Math.min(Math.max(Number(input.cx), 0), G.WORLD_SIZE - 1);
      const cy = Math.min(Math.max(Number(input.cy), 0), G.WORLD_SIZE - 1);
      region = regionKeyOf(cx, cy);
    }

    const reads = [
      db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
      db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(userId),
      db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(userId, day),
      db.prepare("SELECT v FROM kv WHERE k = 'rev'"),
    ];
    if (region) {
      reads.push(db.prepare('SELECT 1 AS x FROM user_regions WHERE user_id = ? AND region = ?').bind(userId, region));
    }
    const res = await db.batch(reads);
    const user = (res[0].results || [])[0];
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    const expRev = res[3].results && res[3].results[0] ? Number(res[3].results[0].v) || 0 : 0;
    const statsRow = (res[1].results || [])[0] || null;
    const dailyRow = (res[2].results || [])[0] || null;
    const stats = hydrateStats(statsRow, userId);
    const daily = hydrateDaily(dailyRow, userId, day);
    const newRegion = !!region && !((res[4] && res[4].results) || []).length;

    stats.online_total = (Number(stats.online_total) || 0) + online;
    stats.palette_mask = (Number(stats.palette_mask) || 0) | paletteMask;
    daily.online = (Number(daily.online) || 0) + online;
    daily.palette_mask = (Number(daily.palette_mask) || 0) | paletteMask;
    daily.inspected = Math.max(Number(daily.inspected) || 0, inspected);
    if (newRegion) {
      stats.regions_total = (Number(stats.regions_total) || 0) + 1;
      daily.regions = (Number(daily.regions) || 0) + 1;
    }

    const stmts = [
      activityGuardStatement(db, {
        userId,
        expPoints,
        expLast,
        expRev,
        statsRow,
        dailyRow,
        day,
      }),
    ];
    if (region) {
      stmts.push(
        db
          .prepare('INSERT OR IGNORE INTO user_regions(user_id, region, day, created_at) VALUES(?, ?, ?, ?)')
          .bind(userId, region, day, now)
      );
    }
    stmts.push(statsStmt(db, stats, now), dailyStmt(db, daily));
    try {
      await db.batch(stmts);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }
    return {
      ok: true,
      newRegion,
      day,
      daily: {
        online: Number(daily.online) || 0,
        regions: Number(daily.regions) || 0,
        inspected: Number(daily.inspected) || 0,
        palette: popcount(daily.palette_mask),
      },
    };
  }
  console.error('[activity] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

// ---------------------------------------------------------------------------
// 商店
// ---------------------------------------------------------------------------

function buyGuardStatement(db, { userId, expPoints, expLast, itemId, had }) {
  const invCond = had > 0
    ? 'EXISTS(SELECT 1 FROM inventory WHERE user_id = ? AND item_id = ? AND qty = ?)'
    : 'NOT EXISTS(SELECT 1 FROM inventory WHERE user_id = ? AND item_id = ?)';
  const binds = [userId, expPoints, expLast, userId, itemId];
  if (had > 0) binds.push(had);
  return db
    .prepare(
      `INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN
         EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?) AND ${invCond}
       THEN 1 ELSE 0 END`
    )
    .bind(...binds);
}

export async function buyItem(db, userId, itemId) {
  const item = typeof itemId === 'string' ? SHOP_MAP.get(itemId) : null;
  if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', '道具不存在');

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const [u, inv] = await db.batch([
      db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
      db.prepare('SELECT qty FROM inventory WHERE user_id = ? AND item_id = ?').bind(userId, item.id),
    ]);
    const user = (u.results || [])[0];
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);
    const row = (inv.results || [])[0];
    const had = row ? Number(row.qty) || 0 : 0;
    if (!item.repeatable && had > 0) {
      throw new HttpError(409, 'ALREADY_OWNED', '这个道具只能购买一次，你已经拥有了');
    }
    chargePoints(user, item.price, now);
    const qty = had + 1;
    try {
      await db.batch([
        buyGuardStatement(db, { userId, expPoints, expLast, itemId: item.id, had }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        db
          .prepare(
            `INSERT INTO inventory(user_id, item_id, qty, updated_at) VALUES(?, ?, ?, ?)
             ON CONFLICT(user_id, item_id) DO UPDATE SET qty = excluded.qty, updated_at = excluded.updated_at`
          )
          .bind(userId, item.id, qty, now),
      ]);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }
    return {
      item: publicItem(item),
      qty,
      inventory: await loadInventory(db, userId),
      ...pointsState(user, now),
    };
  }
  console.error('[buy] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

function useGuardStatement(db, { userId, expPoints, expLast, x, y, pixelRev, expRev, itemId, expQty }) {
  return db
    .prepare(
      `INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN
         EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?)
         AND EXISTS(SELECT 1 FROM pixels WHERE x = ? AND y = ? AND rev = ?)
         AND EXISTS(SELECT 1 FROM kv WHERE k = 'rev' AND v = ?)
         AND EXISTS(SELECT 1 FROM inventory WHERE user_id = ? AND item_id = ? AND qty = ?)
       THEN 1 ELSE 0 END`
    )
    .bind(userId, expPoints, expLast, x, y, pixelRev, String(expRev), userId, itemId, expQty);
}

export async function useItem(db, userId, itemId, x, y) {
  const item = typeof itemId === 'string' ? SHOP_MAP.get(itemId) : null;
  if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', '道具不存在');
  if (item.kind === 'tool') throw new HttpError(400, 'NOT_USABLE', '这个道具在工具栏中使用，不需要点像素');
  validatePixelCoords(x, y);

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const [u, p, inv, r] = await db.batch([
      db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
      db
        .prepare(
          `SELECT p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, p.rev, u.username AS owner_name
           FROM pixels p JOIN users u ON u.id = p.owner_id
           WHERE p.x = ? AND p.y = ?`
        )
        .bind(x, y),
      db.prepare('SELECT qty FROM inventory WHERE user_id = ? AND item_id = ?').bind(userId, item.id),
      db.prepare("SELECT v FROM kv WHERE k = 'rev'"),
    ]);
    const user = (u.results || [])[0];
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);
    const qty = inv.results && inv.results[0] ? Number(inv.results[0].qty) || 0 : 0;
    if (qty <= 0) throw new HttpError(400, 'NO_ITEM', `背包里没有「${item.name}」，先去商店购买`);
    const existing = (p.results || [])[0];
    if (!existing) throw new HttpError(400, 'NOT_PAINTED', '这里还没有像素，先绘制一个再使用道具吧');
    if (existing.owner_id !== userId) throw new HttpError(403, 'NOT_OWNER', '只能给自己的像素使用道具');

    let shields = Number(existing.shields) || 0;
    let barrier = Number(existing.barrier) || 0;
    let barrierExpires = Number(existing.barrier_expires) || 0;
    if (item.kind === 'shield') {
      shields += item.hits;
    } else {
      const active = barrier > 0 && barrierExpires > now ? barrier : 0;
      barrier = Math.min(50000, active + item.hits);
      barrierExpires = now + item.durationMs;
    }
    const expRev = r.results && r.results[0] ? Number(r.results[0].v) || 0 : 0;
    const newRev = expRev + 1;
    const stmts = [
      useGuardStatement(db, {
        userId,
        expPoints,
        expLast,
        x,
        y,
        pixelRev: existing.rev,
        expRev,
        itemId: item.id,
        expQty: qty,
      }),
      db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
      db
        .prepare(
          'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
        )
        .bind(shields, barrier, barrierExpires, now, newRev, x, y),
      db.prepare('UPDATE inventory SET qty = ?, updated_at = ? WHERE user_id = ? AND item_id = ?').bind(qty - 1, now, userId, item.id),
      ...chunkIndexStmts(db, chunkTouchAt(x, y, newRev), now),
      db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(newRev)),
    ];
    if (item.kind === 'shield') {
      stmts.push(
        db
          .prepare(
            `INSERT INTO user_stats(user_id, shields_added, updated_at) VALUES(?, ?, ?)
             ON CONFLICT(user_id) DO UPDATE SET
               shields_added = user_stats.shields_added + excluded.shields_added,
               updated_at = excluded.updated_at`
          )
          .bind(userId, item.hits, now)
      );
    }
    try {
      await db.batch(stmts);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }
    const activeBarrierNow = barrier > 0 && barrierExpires > now ? barrier : 0;
    return {
      type: 'item_used',
      itemId: item.id,
      item: publicItem(item),
      used: 1,
      pixel: {
        x,
        y,
        color: existing.color,
        shields,
        barrier: activeBarrierNow,
        barrierExpires: activeBarrierNow ? barrierExpires : 0,
        ownerId: userId,
        ownerName: user.username,
      },
      chunkRev: newRev,
      inventory: await loadInventory(db, userId),
      ...pointsState(user, now),
    };
  }
  console.error('[useItem] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

// ---------------------------------------------------------------------------
// 画布 / 像素
// ---------------------------------------------------------------------------

function validatePixelCoords(x, y) {
  if (
    !Number.isInteger(x) ||
    !Number.isInteger(y) ||
    x < 0 ||
    y < 0 ||
    x >= G.WORLD_SIZE ||
    y >= G.WORLD_SIZE
  ) {
    throw new HttpError(400, 'INVALID_COORDS', `坐标必须是 0 ~ ${G.WORLD_SIZE - 1} 之间的整数`);
  }
}

function pixelsOfChunk(x, y) {
  return [Math.floor(x / G.CHUNK_SIZE), Math.floor(y / G.CHUNK_SIZE)];
}

// ---------------------------------------------------------------------------
// 画布索引（chunks / sectors）：让同步轮询不再扫描 pixels 表
//   chunks  : 每个非空区块一行 (cx, cy, rev, updated_at)
//   sectors : 每 16×16 个区块（1024×1024 像素）一行 (sx, sy, rev)
// 写入像素时在同一个 batch 里顺手更新这两张表；读的时候：
//   - 全局 rev 没变 → 只读 kv 一行就返回 unchanged
//   - 全局 rev 变了 → 先读视野内的扇区（1~9 行）判断视野内是否有改动，没有就还是 unchanged
//   - 确认有改动 → 只读视野内的区块行（而非视野内全部像素行）
// ---------------------------------------------------------------------------

function chunkTouchMap(entries) {
  const map = new Map();
  for (const [cx, cy, rev] of entries) {
    const k = cx + ',' + cy;
    const prev = map.get(k);
    if (!prev || rev > prev.rev) map.set(k, { cx, cy, rev });
  }
  return map;
}

function chunkTouchAt(x, y, rev) {
  return chunkTouchMap([[Math.floor(x / G.CHUNK_SIZE), Math.floor(y / G.CHUNK_SIZE), rev]]);
}

/** 生成「更新 chunks + sectors」的语句（跟随像素写入放在同一个 batch 里） */
function chunkIndexStmts(db, touched, now) {
  const stmts = [];
  const sectors = new Map();
  for (const t of touched.values()) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO chunks(cx, cy, rev, updated_at) VALUES(?, ?, ?, ?)
           ON CONFLICT(cx, cy) DO UPDATE SET rev = MAX(chunks.rev, excluded.rev), updated_at = excluded.updated_at`
        )
        .bind(t.cx, t.cy, t.rev, now)
    );
    const sx = Math.floor(t.cx / G.SECTOR_CHUNKS);
    const sy = Math.floor(t.cy / G.SECTOR_CHUNKS);
    const sk = sx + ',' + sy;
    const prev = sectors.get(sk);
    if (!prev || t.rev > prev.rev) sectors.set(sk, { sx, sy, rev: t.rev });
  }
  for (const s of sectors.values()) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO sectors(sx, sy, rev) VALUES(?, ?, ?)
           ON CONFLICT(sx, sy) DO UPDATE SET rev = MAX(sectors.rev, excluded.rev)`
        )
        .bind(s.sx, s.sy, s.rev)
    );
  }
  return stmts;
}

const CANVAS_SCHEMA = [
  `CREATE TABLE IF NOT EXISTS chunks (
    cx INTEGER NOT NULL,
    cy INTEGER NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (cx, cy)
  )`,
  `CREATE TABLE IF NOT EXISTS sectors (
    sx INTEGER NOT NULL,
    sy INTEGER NOT NULL,
    rev INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (sx, sy)
  )`,
];

let canvasTablesReady = false;

/**
 * 自动补建 chunks / sectors 并从 pixels 回填（幂等；每个 Worker 实例只检查一次）。
 * 用 kv['canvas_index']='1' 标记「已建表且已回填完成」：
 *   - 未标记：建表（IF NOT EXISTS）→ 回填（INSERT OR IGNORE）→ 写标记；中途失败下次会整段重跑（幂等）。
 *   - 已标记：只读这一行就返回。手工执行迁移 SQL 成功后会顺手写入这个标记。
 */
export async function ensureCanvasTables(db) {
  if (canvasTablesReady) return;
  const marker = await db.prepare("SELECT v FROM kv WHERE k = 'canvas_index'").first();
  if (marker && String(marker.v) === '1') {
    canvasTablesReady = true;
    return;
  }
  for (const ddl of CANVAS_SCHEMA) await db.prepare(ddl).run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO chunks(cx, cy, rev, updated_at)
       SELECT cx, cy, MAX(rev), MAX(updated_at) FROM pixels GROUP BY cx, cy`
    )
    .run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO sectors(sx, sy, rev)
       SELECT CAST(cx / ? AS INTEGER), CAST(cy / ? AS INTEGER), MAX(rev)
       FROM chunks GROUP BY CAST(cx / ? AS INTEGER), CAST(cy / ? AS INTEGER)`
    )
    .bind(G.SECTOR_CHUNKS, G.SECTOR_CHUNKS, G.SECTOR_CHUNKS, G.SECTOR_CHUNKS)
    .run();
  await db
    .prepare("INSERT INTO kv(k, v) VALUES('canvas_index', '1') ON CONFLICT(k) DO UPDATE SET v = '1'")
    .run();
  canvasTablesReady = true;
}

function activeBarrier(row, now) {
  const b = Number(row.barrier) || 0;
  const exp = Number(row.barrier_expires) || 0;
  return b > 0 && exp > now ? b : 0;
}

/**
 * 一次落笔的状态转移（规则与 server/game.js 一致）。同色返回 null（noop）。
 */
function paintTransition(existing, userId, color, now) {
  if (existing && existing.color === color) return null;
  const active = existing ? activeBarrier(existing, now) : 0;
  if (!existing) {
    return { type: 'placed', shields: 0, barrier: 0, barrierExpires: 0, tookOver: false, blockedBy: null };
  }
  if (existing.owner_id !== userId && active > 0) {
    return {
      type: 'blocked',
      shields: Number(existing.shields) || 0,
      barrier: active - 1,
      barrierExpires: Number(existing.barrier_expires) || 0,
      tookOver: false,
      blockedBy: 'barrier',
    };
  }
  if (existing.owner_id !== userId && (Number(existing.shields) || 0) > 0) {
    return {
      type: 'blocked',
      shields: (Number(existing.shields) || 0) - 1,
      barrier: 0,
      barrierExpires: 0,
      tookOver: false,
      blockedBy: 'shield',
    };
  }
  if (existing.owner_id !== userId) {
    return { type: 'painted', shields: 0, barrier: 0, barrierExpires: 0, tookOver: true, blockedBy: null };
  }
  return {
    type: 'painted',
    shields: Number(existing.shields) || 0,
    barrier: active,
    barrierExpires: active ? Number(existing.barrier_expires) || 0 : 0,
    tookOver: false,
    blockedBy: null,
  };
}

function applyPaintStats(stats, daily, tr, color) {
  stats.paint_total = (Number(stats.paint_total) || 0) + 1;
  if (tr.type === 'placed') stats.placed = (Number(stats.placed) || 0) + 1;
  else if (tr.type === 'painted') stats.painted = (Number(stats.painted) || 0) + 1;
  if (tr.type === 'blocked') stats.broke = (Number(stats.broke) || 0) + 1;
  if (tr.tookOver) stats.taken = (Number(stats.taken) || 0) + 1;
  if (tr.type === 'placed' || tr.type === 'painted') {
    stats.color_mask = (Number(stats.color_mask) || 0) | (1 << color);
  }
  daily.paint = (Number(daily.paint) || 0) + 1;
  if (tr.type === 'blocked') daily.broke = (Number(daily.broke) || 0) + 1;
  if (tr.tookOver) daily.taken = (Number(daily.taken) || 0) + 1;
}

async function currentChunkRev(db, x, y) {
  const [cx, cy] = pixelsOfChunk(x, y);
  const row = await db
    .prepare('SELECT MAX(rev) AS rev FROM pixels WHERE cx = ? AND cy = ?')
    .bind(cx, cy)
    .first();
  return Number(row && row.rev) || 0;
}

async function readWriteState(db, userId, x, y, day) {
  const [u, p, r, st, dl] = await db.batch([
    db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
    db
      .prepare(
        `SELECT p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, p.rev, u.username AS owner_name
         FROM pixels p JOIN users u ON u.id = p.owner_id
         WHERE p.x = ? AND p.y = ?`
      )
      .bind(x, y),
    db.prepare("SELECT v FROM kv WHERE k = 'rev'"),
    db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(userId, day),
  ]);
  return {
    user: (u.results || [])[0] || null,
    pixel: (p.results || [])[0] || null,
    rev: r.results && r.results[0] ? Number(r.results[0].v) || 0 : 0,
    stats: hydrateStats((st.results || [])[0], userId),
    daily: hydrateDaily((dl.results || [])[0], userId, day),
  };
}

function guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }) {
  const conds = [
    'EXISTS(SELECT 1 FROM users WHERE id = ? AND points = ? AND last_regen = ?)',
    existing
      ? 'EXISTS(SELECT 1 FROM pixels WHERE x = ? AND y = ? AND rev = ?)'
      : 'NOT EXISTS(SELECT 1 FROM pixels WHERE x = ? AND y = ?)',
    "EXISTS(SELECT 1 FROM kv WHERE k = 'rev' AND v = ?)",
  ];
  const binds = [userId, expPoints, expLast, x, y];
  if (existing) binds.push(existing.rev);
  binds.push(String(rev));
  return db
    .prepare(`INSERT OR REPLACE INTO _guard(id, ok) SELECT 0, CASE WHEN ${conds.join(' AND ')} THEN 1 ELSE 0 END`)
    .bind(...binds);
}

/**
 * 绘制像素（规则与 server/game.js 一致）：
 *  - 空像素：花 PAINT_COST 积分落笔，归你，护盾 0。
 *  - 已经是目标颜色：不扣分、无变化（noop）。
 *  - 别人的像素且屏障生效：花 PAINT_COST 积分，屏障剩余次数 -1，颜色不变（blocked / barrier）。
 *  - 别人的像素且有护盾：花 PAINT_COST 积分击破 1 层护盾，颜色不变（blocked / shield）。
 *  - 自己的像素：花 PAINT_COST 积分改色，护盾/屏障保留。
 *  - 别人的无护盾像素：花 PAINT_COST 积分覆盖，像素归你。
 */
export async function paintPixel(db, userId, x, y, color) {
  validatePixelCoords(x, y);
  if (!Number.isInteger(color) || color < 0 || color >= G.COLORS.length) {
    throw new HttpError(400, 'INVALID_COLOR', '无效的颜色');
  }

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const day = dayKey(now);
    const { user, pixel: existing, rev, stats, daily } = await readWriteState(db, userId, x, y, day);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    const accrued = accruePoints(user, now);
    const tr = paintTransition(existing, userId, color, now);

    if (!tr) {
      if (accrued) {
        const res = await db
          .prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ? AND points = ? AND last_regen = ?')
          .bind(user.points, user.last_regen, userId, expPoints, expLast)
          .run();
        if (res.meta.changes !== 1) {
          await conflictPause(attempt);
          continue;
        }
      }
      const active = existing ? activeBarrier(existing, now) : 0;
      return {
        type: 'noop',
        charged: 0,
        tookOver: false,
        pixel: existing
          ? {
              x,
              y,
              color: existing.color,
              shields: existing.shields,
              barrier: active,
              barrierExpires: active ? Number(existing.barrier_expires) : 0,
              ownerId: existing.owner_id,
              ownerName: existing.owner_name,
            }
          : null,
        chunkRev: await currentChunkRev(db, x, y),
        ...pointsState(user, now),
      };
    }

    chargePoints(user, G.PAINT_COST, now);
    const newRev = rev + 1;
    const [cx, cy] = pixelsOfChunk(x, y);

    let pixelStmt;
    if (tr.type === 'placed') {
      pixelStmt = db
        .prepare(
          `INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, barrier, barrier_expires, updated_at, rev)
           VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(x, y, cx, cy, color, userId, 0, 0, 0, now, newRev);
    } else if (tr.type === 'blocked') {
      pixelStmt = db
        .prepare(
          'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
        )
        .bind(tr.shields, tr.barrier, tr.barrierExpires, now, newRev, x, y);
    } else {
      pixelStmt = db
        .prepare(
          `UPDATE pixels SET color = ?, owner_id = ?, shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ?
           WHERE x = ? AND y = ?`
        )
        .bind(color, userId, tr.shields, tr.barrier, tr.barrierExpires, now, newRev, x, y);
    }

    applyPaintStats(stats, daily, tr, color);

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        statsStmt(db, stats, now),
        dailyStmt(db, daily),
        pixelStmt,
        ...chunkIndexStmts(db, chunkTouchAt(x, y, newRev), now),
        db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(newRev)),
      ]);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue; // 断言失败（被别人抢先改过）→ 重新读取再试
    }

    const activeNow = tr.barrier > 0 && tr.barrierExpires > now ? tr.barrier : 0;
    const blocked = tr.type === 'blocked';
    return {
      type: tr.type,
      blockedBy: tr.blockedBy,
      charged: G.PAINT_COST,
      tookOver: tr.tookOver,
      pixel: {
        x,
        y,
        color: blocked ? existing.color : color,
        shields: tr.shields,
        barrier: activeNow,
        barrierExpires: activeNow ? tr.barrierExpires : 0,
        ownerId: blocked ? existing.owner_id : userId,
        ownerName: blocked ? existing.owner_name : user.username,
      },
      chunkRev: newRev,
      ...pointsState(user, now),
    };
  }
  console.error('[paint] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

/**
 * 给自己的已有像素加 1 层护盾，消耗 SHIELD_COST 积分，可无限叠加。
 */
export async function protectPixel(db, userId, x, y) {
  validatePixelCoords(x, y);

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const day = dayKey(now);
    const { user, pixel: existing, rev, stats } = await readWriteState(db, userId, x, y, day);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);

    if (!existing) throw new HttpError(400, 'NOT_PAINTED', '这里还没有像素，先绘制一个再保护吧');
    if (existing.owner_id !== userId) throw new HttpError(403, 'NOT_OWNER', '只能给自己的像素加护盾');

    chargePoints(user, G.SHIELD_COST, now);
    const shields = (Number(existing.shields) || 0) + 1;
    const newRev = rev + 1;

    stats.user_id = userId;
    stats.shields_added = (Number(stats.shields_added) || 0) + 1;

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        statsStmt(db, stats, now),
        db
          .prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?')
          .bind(shields, now, newRev, x, y),
        ...chunkIndexStmts(db, chunkTouchAt(x, y, newRev), now),
        db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(newRev)),
      ]);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }

    const active = activeBarrier(existing, now);
    return {
      type: 'protected',
      charged: G.SHIELD_COST,
      tookOver: false,
      pixel: {
        x,
        y,
        color: existing.color,
        shields,
        barrier: active,
        barrierExpires: active ? Number(existing.barrier_expires) : 0,
        ownerId: userId,
        ownerName: user.username,
      },
      chunkRev: newRev,
      ...pointsState(user, now),
    };
  }
  console.error('[protect] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

/** Bresenham 整数直线（含首尾端点，8 连通） */
export function lineCells(x1, y1, x2, y2) {
  const cells = [];
  const dx = Math.abs(x2 - x1);
  const sx = x1 < x2 ? 1 : -1;
  const dy = -Math.abs(y2 - y1);
  const sy = y1 < y2 ? 1 : -1;
  let err = dx + dy;
  let x = x1;
  let y = y1;
  for (;;) {
    cells.push([x, y]);
    if (x === x2 && y === y2) break;
    const e2 = 2 * err;
    if (e2 >= dy) {
      err += dy;
      x += sx;
    }
    if (e2 <= dx) {
      err += dx;
      y += sy;
    }
  }
  return cells;
}

export async function paintLine(db, userId, x1, y1, x2, y2, color) {
  validatePixelCoords(x1, y1);
  validatePixelCoords(x2, y2);
  if (!Number.isInteger(color) || color < 0 || color >= G.COLORS.length) {
    throw new HttpError(400, 'INVALID_COLOR', '无效的颜色');
  }
  const cells = lineCells(x1, y1, x2, y2);
  if (cells.length > G.MAX_LINE_PIXELS) {
    throw new HttpError(400, 'LINE_TOO_LONG', `直线太长（${cells.length} 格），最多 ${G.MAX_LINE_PIXELS} 格`);
  }

  const GROUP = 40;
  const groups = [];
  for (let i = 0; i < cells.length; i += GROUP) groups.push(cells.slice(i, i + GROUP));

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const day = dayKey(now);
    const reads = [
      db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
      db.prepare("SELECT v FROM kv WHERE k = 'rev'"),
      db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(userId),
      db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(userId, day),
      db.prepare('SELECT 1 AS x FROM inventory WHERE user_id = ? AND item_id = ? AND qty > 0').bind(userId, 'line_brush'),
      ...groups.map((g) =>
        db
          .prepare(
            `SELECT p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, p.rev, u.username AS owner_name
             FROM pixels p JOIN users u ON u.id = p.owner_id
             WHERE (p.x, p.y) IN (VALUES ${g.map(() => '(?, ?)').join(', ')})`
          )
          .bind(...g.flat())
      ),
    ];
    const res = await db.batch(reads);
    const user = (res[0].results || [])[0];
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);
    if (!((res[4].results || []).length)) {
      throw new HttpError(403, 'LINE_BRUSH_REQUIRED', '需要先在商店购买线画笔');
    }
    const baseRev = res[1].results && res[1].results[0] ? Number(res[1].results[0].v) || 0 : 0;
    const stats = hydrateStats((res[2].results || [])[0], userId);
    const daily = hydrateDaily((res[3].results || [])[0], userId, day);
    const existingMap = new Map();
    for (const r of res.slice(5)) {
      for (const row of r.results || []) existingMap.set(row.x + ',' + row.y, row);
    }

    const ops = [];
    for (const [x, y] of cells) {
      const existing = existingMap.get(x + ',' + y) || null;
      const tr = paintTransition(existing, userId, color, now);
      if (!tr) continue;
      ops.push({ x, y, existing, tr });
    }
    const skipped = cells.length - ops.length;
    if (!ops.length) {
      return {
        type: 'line',
        charged: 0,
        cells: cells.length,
        changed: 0,
        skipped,
        blocked: 0,
        tookOver: 0,
        pixels: [],
        chunkRevs: {},
        ...pointsState(user, now),
      };
    }
    const cost = ops.length * G.PAINT_COST;
    if (user.points < cost) {
      throw new HttpError(402, 'NO_POINTS', `积分不足：这条直线需要 ${cost} 积分，当前只有 ${user.points} 积分`);
    }
    chargePoints(user, cost, now);

    let rev = baseRev;
    let blockedCount = 0;
    let tookOverCount = 0;
    const chunkRevs = {};
    const indexEntries = [];
    const stmts = [
      userRevGuardStatement(db, { userId, expPoints, expLast, expRev: baseRev }),
      db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
    ];
    for (const op of ops) {
      rev += 1;
      const tr = op.tr;
      const [cx, cy] = pixelsOfChunk(op.x, op.y);
      if (tr.type === 'placed') {
        stmts.push(
          db
            .prepare(
              `INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, barrier, barrier_expires, updated_at, rev)
               VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .bind(op.x, op.y, cx, cy, color, userId, 0, 0, 0, now, rev)
        );
      } else if (tr.type === 'blocked') {
        stmts.push(
          db
            .prepare(
              'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
            )
            .bind(tr.shields, tr.barrier, tr.barrierExpires, now, rev, op.x, op.y)
        );
      } else {
        stmts.push(
          db
            .prepare(
              `UPDATE pixels SET color = ?, owner_id = ?, shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ?
               WHERE x = ? AND y = ?`
            )
            .bind(color, userId, tr.shields, tr.barrier, tr.barrierExpires, now, rev, op.x, op.y)
        );
      }
      const k = cx + ',' + cy;
      chunkRevs[k] = Math.max(chunkRevs[k] || 0, rev);
      indexEntries.push([cx, cy, rev]);
      if (tr.type === 'blocked') blockedCount += 1;
      if (tr.tookOver) tookOverCount += 1;
      applyPaintStats(stats, daily, tr, color);
    }
    stmts.push(
      ...chunkIndexStmts(db, chunkTouchMap(indexEntries), now),
      statsStmt(db, stats, now),
      dailyStmt(db, daily),
      db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(rev))
    );
    try {
      await db.batch(stmts);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }

    const pixels = ops.map((op) => {
      const tr = op.tr;
      const blocked = tr.type === 'blocked';
      const active = tr.barrier > 0 && tr.barrierExpires > now ? tr.barrier : 0;
      return {
        x: op.x,
        y: op.y,
        color: blocked ? op.existing.color : color,
        shields: tr.shields,
        barrier: active,
        barrierExpires: active ? tr.barrierExpires : 0,
        ownerId: blocked ? op.existing.owner_id : userId,
        ownerName: blocked ? op.existing.owner_name : user.username,
      };
    });
    return {
      type: 'line',
      charged: cost,
      cells: cells.length,
      changed: ops.length,
      skipped,
      blocked: blockedCount,
      tookOver: tookOverCount,
      pixels,
      chunkRevs,
      ...pointsState(user, now),
    };
  }
  console.error('[line] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

// ---------------------------------------------------------------------------
// 区块查询（前端只拉取视野内非空区块，天然支持稀疏的亿级画布）
// ---------------------------------------------------------------------------

/** 把视野收敛到最多 MAX_META_SPAN_CHUNKS × MAX_META_SPAN_CHUNKS 个区块（超出时取视野中心区域） */
export function clampChunkBox(x1, y1, x2, y2) {
  const last = G.CHUNKS_PER_AXIS - 1;
  const span = G.MAX_META_SPAN_CHUNKS;
  const fit = (a, b) => {
    let c1 = Math.min(Math.max(Math.floor(a / G.CHUNK_SIZE), 0), last);
    let c2 = Math.min(Math.max(Math.floor(b / G.CHUNK_SIZE), 0), last);
    if (c2 < c1) {
      const t = c1;
      c1 = c2;
      c2 = t;
    }
    let cut = false;
    if (c2 - c1 + 1 > span) {
      cut = true;
      const mid = Math.floor((c1 + c2) / 2);
      c1 = Math.min(Math.max(mid - Math.floor(span / 2), 0), last - span + 1);
      c2 = c1 + span - 1;
    }
    return [c1, c2, cut];
  };
  const [cx1, cx2, cutX] = fit(x1, x2);
  const [cy1, cy2, cutY] = fit(y1, y2);
  return { cx1, cy1, cx2, cy2, truncated: cutX || cutY };
}

export function chunkBoxKey(box) {
  return box.cx1 + ',' + box.cy1 + ',' + box.cx2 + ',' + box.cy2;
}

/** 视野内扇区的最大 rev：任何位于视野内的像素改动都会让这个值变大 */
async function sectorSigOf(db, box) {
  const s = G.SECTOR_CHUNKS;
  const row = await db
    .prepare('SELECT MAX(rev) AS rev FROM sectors WHERE sx BETWEEN ? AND ? AND sy BETWEEN ? AND ?')
    .bind(Math.floor(box.cx1 / s), Math.floor(box.cx2 / s), Math.floor(box.cy1 / s), Math.floor(box.cy2 / s))
    .first();
  return Number(row && row.rev) || 0;
}

async function chunkMetaInBox(db, box) {
  const limit = G.MAX_CHUNK_META + 1;
  const { results } = await db
    .prepare(
      `SELECT cx, cy, rev FROM chunks
       WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?
       ORDER BY cx, cy LIMIT ?`
    )
    .bind(box.cx1, box.cx2, box.cy1, box.cy2, limit)
    .all();
  const rows = results || [];
  const truncated = box.truncated || rows.length > G.MAX_CHUNK_META;
  const list = rows.length > G.MAX_CHUNK_META ? rows.slice(0, G.MAX_CHUNK_META) : rows;
  return {
    chunks: list.map((r) => [Number(r.cx), Number(r.cy), Number(r.rev)]),
    truncated,
  };
}

export async function getChunkMeta(db, x1, y1, x2, y2) {
  return chunkMetaInBox(db, clampChunkBox(x1, y1, x2, y2));
}

export async function getChunkData(db, keys) {
  if (!Array.isArray(keys)) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
  if (keys.length > G.MAX_CHUNK_KEYS) {
    throw new HttpError(400, 'TOO_MANY_KEYS', `一次最多请求 ${G.MAX_CHUNK_KEYS} 个区块`);
  }
  const now = Date.now();
  const out = {};
  if (!keys.length) return { chunks: out };

  const valid = [];
  for (const pair of keys) {
    if (!Array.isArray(pair) || pair.length !== 2) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
    const cx = pair[0];
    const cy = pair[1];
    if (
      !Number.isInteger(cx) ||
      !Number.isInteger(cy) ||
      cx < 0 ||
      cy < 0 ||
      cx >= G.CHUNKS_PER_AXIS ||
      cy >= G.CHUNKS_PER_AXIS
    ) {
      throw new HttpError(400, 'INVALID_KEYS', '区块坐标超出范围');
    }
    valid.push([cx, cy]);
  }

  // 每 40 个区块一条 SQL（80 个绑定参数，低于 D1 每查询 100 个参数的上限）
  const GROUP = 40;
  const stmts = [];
  for (let i = 0; i < valid.length; i += GROUP) {
    const group = valid.slice(i, i + GROUP);
    const values = group.map(() => '(?, ?)').join(', ');
    stmts.push(
      db
        .prepare(
          `SELECT p.cx, p.cy, p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, p.rev, u.username AS owner_name
           FROM pixels p JOIN users u ON u.id = p.owner_id
           WHERE (p.cx, p.cy) IN (VALUES ${values})`
        )
        .bind(...group.flat())
    );
  }
  const results = stmts.length === 1 ? [await stmts[0].all()] : await db.batch(stmts);
  for (const res of results) {
    for (const r of res.results || []) {
      const cx = Number(r.cx);
      const cy = Number(r.cy);
      const key = `${cx},${cy}`;
      let bucket = out[key];
      if (!bucket) bucket = out[key] = { rev: 0, pixels: [] };
      const rev = Number(r.rev);
      if (rev > bucket.rev) bucket.rev = rev;
      const barrier = activeBarrier(r, now);
      bucket.pixels.push([
        Number(r.x) - cx * G.CHUNK_SIZE,
        Number(r.y) - cy * G.CHUNK_SIZE,
        Number(r.color),
        Number(r.shields),
        Number(r.owner_id),
        r.owner_name,
        barrier,
        barrier ? Number(r.barrier_expires) : 0,
      ]);
    }
  }
  return { chunks: out };
}

/**
 * 一次请求返回「视野内区块 meta + 客户端缺少或过期的区块数据」。
 *
 * 省读取额度的快路径（D1 免费额度每天只有 500 万行读取）：
 *   1) 视野没变 + 客户端手里的全局 rev 已是最新 → 只读 kv 一行，直接返回 unchanged；
 *   2) 视野没变 + 视野内扇区签名没变（别处的改动与己无关）→ 读 kv + 扇区几行，返回 unchanged；
 *   3) 只有确认视野内真的有改动，才去读视野内的区块行（每区块 1 行，而不是每像素 1 行）。
 */
export async function syncView(db, { x1, y1, x2, y2, cx, cy, have, rev, sig, view, bootstrap }) {
  const box = clampChunkBox(x1, y1, x2, y2);
  const viewKey = chunkBoxKey(box);
  const kvRow = await db.prepare("SELECT v FROM kv WHERE k = 'rev'").first();
  const kvRev = Number(kvRow && kvRow.v) || 0;
  const clientRev = Number.isFinite(rev) ? rev : null;
  const clientSig = Number.isFinite(sig) ? sig : null;
  const sameView = !bootstrap && typeof view === 'string' && view === viewKey;

  if (sameView && clientRev === kvRev && clientSig !== null) {
    return { unchanged: true, rev: kvRev, sig: clientSig };
  }
  const sigNow = await sectorSigOf(db, box);
  if (sameView && clientSig !== null && clientSig === sigNow) {
    return { unchanged: true, rev: kvRev, sig: sigNow };
  }

  const metaRes = await chunkMetaInBox(db, box);
  const list = metaRes.chunks;
  const known = have && typeof have === 'object' && !Array.isArray(have) ? have : {};
  const centerX = Number.isFinite(cx) ? cx : (x1 + x2) / 2;
  const centerY = Number.isFinite(cy) ? cy : (y1 + y2) / 2;
  const stale = [];
  for (const item of list) {
    const k = item[0] + ',' + item[1];
    if (Number(known[k]) !== item[2]) stale.push(item);
  }
  stale.sort((a, b) => {
    const dax = (a[0] + 0.5) * G.CHUNK_SIZE - centerX;
    const day = (a[1] + 0.5) * G.CHUNK_SIZE - centerY;
    const dbx = (b[0] + 0.5) * G.CHUNK_SIZE - centerX;
    const dby = (b[1] + 0.5) * G.CHUNK_SIZE - centerY;
    return dax * dax + day * day - (dbx * dbx + dby * dby);
  });
  const chosen = stale.slice(0, G.MAX_CHUNK_KEYS);
  const data = chosen.length ? (await getChunkData(db, chosen.map((i) => [i[0], i[1]]))).chunks : {};
  return {
    chunkMeta: list,
    chunks: data,
    truncated: metaRes.truncated,
    more: stale.length > chosen.length,
    rev: kvRev,
    sig: sigNow,
  };
}

export async function getMe(db, userId) {
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const user = await db.prepare('SELECT * FROM users WHERE id = ?').bind(userId).first();
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    const accrued = accruePoints(user, now);

    const stmts = [];
    if (accrued) {
      stmts.push(
        db
          .prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ? AND points = ? AND last_regen = ?')
          .bind(user.points, user.last_regen, userId, expPoints, expLast)
      );
    }
    stmts.push(
      db
        .prepare('SELECT COUNT(*) AS pixels, COALESCE(SUM(shields), 0) AS shields FROM pixels WHERE owner_id = ?')
        .bind(userId),
      db.prepare('SELECT item_id, qty FROM inventory WHERE user_id = ?').bind(userId)
    );
    const results = await db.batch(stmts);
    if (accrued && results[0].meta.changes !== 1) {
      await conflictPause(attempt);
      continue;
    }
    const offset = accrued ? 1 : 0;
    const stats = (results[offset].results || [])[0] || { pixels: 0, shields: 0 };
    const inventory = {};
    for (const r of results[offset + 1].results || []) {
      if (Number(r.qty) > 0) inventory[r.item_id] = Number(r.qty);
    }
    return {
      ...publicUser(user, now),
      stats: { pixels: Number(stats.pixels) || 0, shields: Number(stats.shields) || 0 },
      inventory,
    };
  }
  throw new HttpError(503, 'BUSY', '服务器繁忙，请稍后再试');
}
