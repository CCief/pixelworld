'use strict';

const G = require('./config');
const { HttpError } = require('./errors');
const { tx } = require('./db');

const SHOP_MAP = new Map(G.SHOP_ITEMS.map((it) => [it.id, it]));

// ---------------------------------------------------------------------------
// 积分系统
// ---------------------------------------------------------------------------

function loadUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

/**
 * 按离线/在线时间结算自动恢复的积分（原地修改 user 对象）。
 * 规则：每 REGEN_INTERVAL_MS +1，最多到 POINT_CAP；到上限后多余时间不结转。
 */
function accruePoints(user, now) {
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
  // 从满仓状态开始消费时，从此刻重新计算下一个恢复周期
  if (user.points >= G.POINT_CAP) user.last_regen = now;
  user.points -= cost;
}

function savePoints(db, user) {
  db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').run(user.points, user.last_regen, user.id);
}

function pointsState(user, now) {
  const nextPointInMs =
    user.points >= G.POINT_CAP ? null : Math.max(0, user.last_regen + G.REGEN_INTERVAL_MS - now);
  return {
    points: user.points,
    pointCap: G.POINT_CAP,
    regenIntervalMs: G.REGEN_INTERVAL_MS,
    nextPointInMs,
  };
}

function publicUser(user, now) {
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

function getMeta() {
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

function loadInventory(db, userId) {
  const out = {};
  for (const r of db.prepare('SELECT item_id, qty FROM inventory WHERE user_id = ?').all(userId)) {
    if (Number(r.qty) > 0) out[r.item_id] = Number(r.qty);
  }
  return out;
}

/**
 * /api/me 使用：结算积分 + 统计我的像素/护盾 + 背包。
 */
function getMe(db, userId) {
  const now = Date.now();
  const user = loadUserById(db, userId);
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
  if (accruePoints(user, now)) savePoints(db, user);
  const stats = db
    .prepare('SELECT COUNT(*) AS pixels, COALESCE(SUM(shields), 0) AS shields FROM pixels WHERE owner_id = ?')
    .get(userId);
  return {
    ...publicUser(user, now),
    stats: { pixels: Number(stats.pixels) || 0, shields: Number(stats.shields) || 0 },
    inventory: loadInventory(db, userId),
  };
}

// ---------------------------------------------------------------------------
// 任务系统
//   全部任务都不需要消耗积分：
//     - 每日签到（连续签到奖励递增）
//     - 每日随机任务：在线时长 / 探索新区域 / 观察像素 / 调色盘颜色
//     - 成就任务：签到、连续签到、累计在线、探索、调色、领取奖励次数
// ---------------------------------------------------------------------------

const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // 每日任务按北京时间 0 点重置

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

function loadStats(db, userId) {
  return db.prepare('SELECT * FROM user_stats WHERE user_id = ?').get(userId) || emptyStats(userId);
}

function saveStats(db, stats, now) {
  db.prepare(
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
  ).run(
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

function emptyDaily(userId, day) {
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
  };
}

function loadDaily(db, userId, day) {
  return db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').get(userId, day) || emptyDaily(userId, day);
}

function saveDaily(db, daily) {
  db.prepare(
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
  ).run(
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

function buildTaskList(db, userId, now, user) {
  const day = dayKey(now);
  const stats = loadStats(db, userId);
  const daily = loadDaily(db, userId, day);
  const claimed = new Set(
    db
      .prepare("SELECT task_id FROM task_claims WHERE user_id = ? AND (day = ? OR day = '')")
      .all(userId, day)
      .map((r) => r.task_id)
  );
  const checkin = checkinInfo(stats, now, claimed.has('daily_checkin'));
  const tasks = tasksFor(userId, day).map((def) => publicTask(def, stats, daily, claimed, checkin));
  return {
    day,
    serverTime: now,
    tasks,
    claimableCount: tasks.filter((t) => t.claimable).length,
    points: user.points,
    pointCap: G.POINT_CAP,
  };
}

function listTasks(db, userId, now = Date.now()) {
  const user = loadUserById(db, userId);
  if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
  return buildTaskList(db, userId, now, user);
}

function claimTask(db, userId, taskId) {
  return tx(db, () => {
    const now = Date.now();
    const today = dayKey(now);
    const def = typeof taskId === 'string' ? tasksFor(userId, today).find((t) => t.id === taskId) : null;
    if (!def) throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');

    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);

    const claimDay = def.category === 'daily' ? today : '';
    const existing = db
      .prepare('SELECT 1 AS x FROM task_claims WHERE user_id = ? AND task_id = ? AND day = ?')
      .get(userId, def.id, claimDay);
    if (existing) throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');

    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, today);
    const raw = metricValue(def.metric, stats, daily);
    if (raw < def.target) throw new HttpError(400, 'TASK_NOT_DONE', '任务还没完成，继续加油');
    if (user.points >= G.POINT_CAP) {
      throw new HttpError(400, 'POINTS_FULL', `积分已达上限 ${G.POINT_CAP}，先花掉一些再领取吧`);
    }

    let reward = def.reward;
    if (def.metric === 'checkin') {
      const info = checkinInfo(stats, now, false);
      reward = info.reward;
      stats.checkin_streak = info.streak;
      stats.last_checkin_day = today;
      stats.checkin_total = (Number(stats.checkin_total) || 0) + 1;
      stats.max_streak = Math.max(Number(stats.max_streak) || 0, info.streak);
    }
    stats.claims_total = (Number(stats.claims_total) || 0) + 1;

    const before = user.points;
    const after = Math.min(G.POINT_CAP, before + reward);
    const gained = after - before;
    user.points = after;
    if (after >= G.POINT_CAP) user.last_regen = now;
    savePoints(db, user);
    saveStats(db, stats, now);
    db.prepare('INSERT INTO task_claims(user_id, task_id, day, reward, claimed_at) VALUES(?, ?, ?, ?, ?)').run(
      userId,
      def.id,
      claimDay,
      gained,
      now
    );

    const list = buildTaskList(db, userId, now, user);
    return {
      task: list.tasks.find((t) => t.id === def.id),
      reward,
      gained,
      capped: gained < reward,
      ...pointsState(user, now),
      list,
    };
  });
}

// ---------------------------------------------------------------------------
// 活动上报（在线时长 / 探索区域 / 观察像素 / 调色盘；全部免费）
// ---------------------------------------------------------------------------

function clampInt(v, min, max) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 0;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function regionKeyOf(cx, cy) {
  return Math.floor(cx / G.REGION_SIZE) + ',' + Math.floor(cy / G.REGION_SIZE);
}

function touchActivity(db, userId, input) {
  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const day = dayKey(now);
    const online = clampInt(input.online, 0, 60);
    const inspected = clampInt(input.inspected, 0, 100000);
    const paletteMask = clampInt(input.paletteMask, 0, 0xffff);

    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, day);
    const sOnline = Number(stats.online_total) || 0;
    const sMask = Number(stats.palette_mask) || 0;
    const dOnline = Number(daily.online) || 0;
    const dMask = Number(daily.palette_mask) || 0;
    const dInspected = Number(daily.inspected) || 0;

    stats.online_total = sOnline + online;
    stats.palette_mask = sMask | paletteMask;
    daily.online = dOnline + online;
    daily.palette_mask = dMask | paletteMask;
    daily.inspected = Math.max(dInspected, inspected);

    let newRegion = false;
    if (Number.isFinite(input.cx) && Number.isFinite(input.cy)) {
      const cx = Math.min(Math.max(Number(input.cx), 0), G.WORLD_SIZE - 1);
      const cy = Math.min(Math.max(Number(input.cy), 0), G.WORLD_SIZE - 1);
      const region = regionKeyOf(cx, cy);
      const info = db
        .prepare('INSERT OR IGNORE INTO user_regions(user_id, region, day, created_at) VALUES(?, ?, ?, ?)')
        .run(userId, region, day, now);
      if (Number(info.changes) > 0) {
        newRegion = true;
        stats.regions_total = (Number(stats.regions_total) || 0) + 1;
        daily.regions = (Number(daily.regions) || 0) + 1;
      }
    }
    saveStats(db, stats, now);
    saveDaily(db, daily);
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
  });
}

// ---------------------------------------------------------------------------
// 商店
// ---------------------------------------------------------------------------

function buyItem(db, userId, itemId) {
  const item = typeof itemId === 'string' ? SHOP_MAP.get(itemId) : null;
  if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', '道具不存在');
  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    const row = db.prepare('SELECT qty FROM inventory WHERE user_id = ? AND item_id = ?').get(userId, item.id);
    const had = row ? Number(row.qty) || 0 : 0;
    if (!item.repeatable && had > 0) {
      throw new HttpError(409, 'ALREADY_OWNED', '这个道具只能购买一次，你已经拥有了');
    }
    chargePoints(user, item.price, now);
    const qty = had + 1;
    db.prepare(
      `INSERT INTO inventory(user_id, item_id, qty, updated_at) VALUES(?, ?, ?, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET qty = excluded.qty, updated_at = excluded.updated_at`
    ).run(userId, item.id, qty, now);
    savePoints(db, user);
    return {
      item: publicItem(item),
      qty,
      inventory: loadInventory(db, userId),
      ...pointsState(user, now),
    };
  });
}

function useItem(db, userId, itemId, x, y) {
  const item = typeof itemId === 'string' ? SHOP_MAP.get(itemId) : null;
  if (!item) throw new HttpError(404, 'ITEM_NOT_FOUND', '道具不存在');
  if (item.kind === 'tool') throw new HttpError(400, 'NOT_USABLE', '这个道具在工具栏中使用，不需要点像素');
  validatePixelCoords(x, y);
  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);

    const inv = db.prepare('SELECT qty FROM inventory WHERE user_id = ? AND item_id = ?').get(userId, item.id);
    const qty = inv ? Number(inv.qty) || 0 : 0;
    if (qty <= 0) throw new HttpError(400, 'NO_ITEM', `背包里没有「${item.name}」，先去商店购买`);
    const existing = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?').get(x, y);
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
    const rev = bumpRev(db);
    db.prepare(
      'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
    ).run(shields, barrier, barrierExpires, now, rev, x, y);
    touchChunkIndex(db, [[Math.floor(x / G.CHUNK_SIZE), Math.floor(y / G.CHUNK_SIZE), rev]], now);
    db.prepare('UPDATE inventory SET qty = ?, updated_at = ? WHERE user_id = ? AND item_id = ?').run(
      qty - 1,
      now,
      userId,
      item.id
    );
    savePoints(db, user);
    if (item.kind === 'shield') {
      const stats = loadStats(db, userId);
      stats.shields_added = (Number(stats.shields_added) || 0) + item.hits;
      saveStats(db, stats, now);
    }
    return {
      type: 'item_used',
      itemId: item.id,
      item: publicItem(item),
      used: 1,
      pixel: fetchPixelDto(db, x, y),
      chunkRev: rev,
      inventory: loadInventory(db, userId),
      ...pointsState(user, now),
    };
  });
}

// ---------------------------------------------------------------------------
// 画布 / 像素
// ---------------------------------------------------------------------------

function bumpRev(db) {
  const row = db.prepare("SELECT v FROM kv WHERE k = 'rev'").get();
  const next = (Number(row.v) || 0) + 1;
  db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(next));
  return next;
}

/**
 * 更新画布索引 chunks / sectors（与像素写入在同一事务里）。
 * entries: [[cx, cy, rev], ...]；rev 是这次写入用的（递增的）全局 rev。
 * 同步轮询靠它避免扫描 pixels 表（D1 免费额度保护）。
 */
function touchChunkIndex(db, entries, now) {
  const chunks = new Map();
  const sectors = new Map();
  for (const [cx, cy, rev] of entries) {
    const ck = cx + ',' + cy;
    const pc = chunks.get(ck);
    if (!pc || rev > pc.rev) chunks.set(ck, { cx, cy, rev });
    const sx = Math.floor(cx / G.SECTOR_CHUNKS);
    const sy = Math.floor(cy / G.SECTOR_CHUNKS);
    const sk = sx + ',' + sy;
    const ps = sectors.get(sk);
    if (!ps || rev > ps.rev) sectors.set(sk, { sx, sy, rev });
  }
  const upChunk = db.prepare(
    `INSERT INTO chunks(cx, cy, rev, updated_at) VALUES(?, ?, ?, ?)
     ON CONFLICT(cx, cy) DO UPDATE SET rev = MAX(chunks.rev, excluded.rev), updated_at = excluded.updated_at`
  );
  for (const c of chunks.values()) upChunk.run(c.cx, c.cy, c.rev, now);
  const upSector = db.prepare(
    `INSERT INTO sectors(sx, sy, rev) VALUES(?, ?, ?)
     ON CONFLICT(sx, sy) DO UPDATE SET rev = MAX(sectors.rev, excluded.rev)`
  );
  for (const s of sectors.values()) upSector.run(s.sx, s.sy, s.rev);
}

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

function activeBarrier(row, now) {
  const b = Number(row.barrier) || 0;
  const exp = Number(row.barrier_expires) || 0;
  return b > 0 && exp > now ? b : 0;
}

function pixelDto(row, now = Date.now()) {
  const barrier = activeBarrier(row, now);
  return {
    x: row.x,
    y: row.y,
    color: row.color,
    shields: row.shields,
    barrier,
    barrierExpires: barrier ? Number(row.barrier_expires) : 0,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
  };
}

function fetchPixelDto(db, x, y) {
  const row = db
    .prepare(
      `SELECT p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, u.username AS owner_name
       FROM pixels p JOIN users u ON u.id = p.owner_id
       WHERE p.x = ? AND p.y = ?`
    )
    .get(x, y);
  return row ? pixelDto(row) : null;
}

function currentChunkRev(db, x, y) {
  const cx = Math.floor(x / G.CHUNK_SIZE);
  const cy = Math.floor(y / G.CHUNK_SIZE);
  const row = db.prepare('SELECT MAX(rev) AS rev FROM pixels WHERE cx = ? AND cy = ?').get(cx, cy);
  return Number(row.rev) || 0;
}

/**
 * 一次落笔的状态转移（不改库）。同色返回 null（noop，不扣分）。
 * 规则：
 *  - 空像素 → placed（归你，护盾 0）
 *  - 别人的像素且屏障生效 → blocked（屏障剩余次数 -1，颜色不变）
 *  - 别人的像素且有护盾 → blocked（1 层护盾被击破，颜色不变）
 *  - 别人的无护盾像素 → painted + tookOver（归你）
 *  - 自己的像素 → painted（护盾/屏障保留）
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
  stats.paint_total += 1;
  if (tr.type === 'placed') stats.placed += 1;
  else if (tr.type === 'painted') stats.painted += 1;
  if (tr.type === 'blocked') stats.broke += 1;
  if (tr.tookOver) stats.taken += 1;
  if (tr.type === 'placed' || tr.type === 'painted') {
    stats.color_mask = (Number(stats.color_mask) || 0) | (1 << color);
  }
  daily.paint += 1;
  if (tr.type === 'blocked') daily.broke += 1;
  if (tr.tookOver) daily.taken += 1;
}

/**
 * 绘制像素（消耗 PAINT_COST 积分）。
 */
function paintPixel(db, userId, x, y, color) {
  validatePixelCoords(x, y);
  if (!Number.isInteger(color) || color < 0 || color >= G.COLORS.length) {
    throw new HttpError(400, 'INVALID_COLOR', '无效的颜色');
  }

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');

    const accrued = accruePoints(user, now);
    const existing = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?').get(x, y);
    const tr = paintTransition(existing, userId, color, now);

    if (!tr) {
      if (accrued) savePoints(db, user);
      return {
        type: 'noop',
        charged: 0,
        tookOver: false,
        pixel: fetchPixelDto(db, x, y),
        chunkRev: currentChunkRev(db, x, y),
        ...pointsState(user, now),
      };
    }

    chargePoints(user, G.PAINT_COST, now);
    const rev = bumpRev(db);
    const cx = Math.floor(x / G.CHUNK_SIZE);
    const cy = Math.floor(y / G.CHUNK_SIZE);

    if (tr.type === 'placed') {
      db.prepare(
        `INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, barrier, barrier_expires, updated_at, rev)
         VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(x, y, cx, cy, color, userId, 0, 0, 0, now, rev);
    } else if (tr.type === 'blocked') {
      db.prepare(
        'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
      ).run(tr.shields, tr.barrier, tr.barrierExpires, now, rev, x, y);
    } else {
      db.prepare(
        `UPDATE pixels SET color = ?, owner_id = ?, shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ?
         WHERE x = ? AND y = ?`
      ).run(color, userId, tr.shields, tr.barrier, tr.barrierExpires, now, rev, x, y);
    }
    touchChunkIndex(db, [[cx, cy, rev]], now);

    savePoints(db, user);
    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, dayKey(now));
    applyPaintStats(stats, daily, tr, color);
    saveStats(db, stats, now);
    saveDaily(db, daily);

    return {
      type: tr.type,
      blockedBy: tr.blockedBy,
      charged: G.PAINT_COST,
      tookOver: tr.tookOver,
      pixel: fetchPixelDto(db, x, y),
      chunkRev: rev,
      ...pointsState(user, now),
    };
  });
}

/**
 * 给自己的已有像素加 1 层护盾，消耗 SHIELD_COST 积分，可无限叠加。
 */
function protectPixel(db, userId, x, y) {
  validatePixelCoords(x, y);

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    const existing = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?').get(x, y);
    if (!existing) throw new HttpError(400, 'NOT_PAINTED', '这里还没有像素，先绘制一个再保护吧');
    if (existing.owner_id !== userId) throw new HttpError(403, 'NOT_OWNER', '只能给自己的像素加护盾');

    chargePoints(user, G.SHIELD_COST, now);
    const shields = (Number(existing.shields) || 0) + 1;
    const rev = bumpRev(db);
    db.prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?').run(
      shields,
      now,
      rev,
      x,
      y
    );
    touchChunkIndex(db, [[Math.floor(x / G.CHUNK_SIZE), Math.floor(y / G.CHUNK_SIZE), rev]], now);
    savePoints(db, user);

    const stats = loadStats(db, userId);
    stats.shields_added = (Number(stats.shields_added) || 0) + 1;
    saveStats(db, stats, now);

    return {
      type: 'protected',
      charged: G.SHIELD_COST,
      tookOver: false,
      pixel: fetchPixelDto(db, x, y),
      chunkRev: rev,
      ...pointsState(user, now),
    };
  });
}

/** Bresenham 整数直线（含首尾两端点，8 连通，支持任意斜线） */
function lineCells(x1, y1, x2, y2) {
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

/**
 * 线画笔：沿两点之间的直线逐格执行与绘制相同的规则（需要已购买线画笔）。
 * 每格消耗 PAINT_COST 积分；已经是目标颜色的格子跳过、不扣分。
 */
function paintLine(db, userId, x1, y1, x2, y2, color) {
  validatePixelCoords(x1, y1);
  validatePixelCoords(x2, y2);
  if (!Number.isInteger(color) || color < 0 || color >= G.COLORS.length) {
    throw new HttpError(400, 'INVALID_COLOR', '无效的颜色');
  }
  const cells = lineCells(x1, y1, x2, y2);
  if (cells.length > G.MAX_LINE_PIXELS) {
    throw new HttpError(400, 'LINE_TOO_LONG', `直线太长（${cells.length} 格），最多 ${G.MAX_LINE_PIXELS} 格`);
  }

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    const owned = db
      .prepare('SELECT 1 AS x FROM inventory WHERE user_id = ? AND item_id = ? AND qty > 0')
      .get(userId, 'line_brush');
    if (!owned) throw new HttpError(403, 'LINE_BRUSH_REQUIRED', '需要先在商店购买线画笔');

    const sel = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?');
    const ops = [];
    let blocked = 0;
    let tookOver = 0;
    for (const [x, y] of cells) {
      const existing = sel.get(x, y);
      const tr = paintTransition(existing, userId, color, now);
      if (!tr) continue;
      ops.push({ x, y, tr });
      if (tr.type === 'blocked') blocked += 1;
      if (tr.tookOver) tookOver += 1;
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

    let rev = Number(db.prepare("SELECT v FROM kv WHERE k = 'rev'").get().v) || 0;
    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, dayKey(now));
    const chunkRevs = {};
    const indexEntries = [];
    const insertStmt = db.prepare(
      `INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, barrier, barrier_expires, updated_at, rev)
       VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    const updateStmt = db.prepare(
      `UPDATE pixels SET color = ?, owner_id = ?, shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ?
       WHERE x = ? AND y = ?`
    );
    const blockStmt = db.prepare(
      'UPDATE pixels SET shields = ?, barrier = ?, barrier_expires = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
    );
    for (const op of ops) {
      rev += 1;
      const tr = op.tr;
      const cx = Math.floor(op.x / G.CHUNK_SIZE);
      const cy = Math.floor(op.y / G.CHUNK_SIZE);
      if (tr.type === 'placed') {
        insertStmt.run(op.x, op.y, cx, cy, color, userId, 0, 0, 0, now, rev);
      } else if (tr.type === 'blocked') {
        blockStmt.run(tr.shields, tr.barrier, tr.barrierExpires, now, rev, op.x, op.y);
      } else {
        updateStmt.run(color, userId, tr.shields, tr.barrier, tr.barrierExpires, now, rev, op.x, op.y);
      }
      const k = cx + ',' + cy;
      chunkRevs[k] = Math.max(chunkRevs[k] || 0, rev);
      indexEntries.push([cx, cy, rev]);
      applyPaintStats(stats, daily, tr, color);
    }
    touchChunkIndex(db, indexEntries, now);
    db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(rev));
    savePoints(db, user);
    saveStats(db, stats, now);
    saveDaily(db, daily);

    const pixels = ops.map((op) => fetchPixelDto(db, op.x, op.y));
    return {
      type: 'line',
      charged: cost,
      cells: cells.length,
      changed: ops.length,
      skipped,
      blocked,
      tookOver,
      pixels,
      chunkRevs,
      ...pointsState(user, now),
    };
  });
}

// ---------------------------------------------------------------------------
// 区块查询（前端只拉取视野内非空区块，天然支持稀疏的亿级画布）
// ---------------------------------------------------------------------------

/** 把视野收敛到最多 MAX_META_SPAN_CHUNKS × MAX_META_SPAN_CHUNKS 个区块（超出时取视野中心区域） */
function clampChunkBox(x1, y1, x2, y2) {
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

function chunkBoxKey(box) {
  return box.cx1 + ',' + box.cy1 + ',' + box.cx2 + ',' + box.cy2;
}

/** 视野内扇区的最大 rev：任何位于视野内的像素改动都会让这个值变大 */
function sectorSigOf(db, box) {
  const s = G.SECTOR_CHUNKS;
  const row = db
    .prepare('SELECT MAX(rev) AS rev FROM sectors WHERE sx BETWEEN ? AND ? AND sy BETWEEN ? AND ?')
    .get(Math.floor(box.cx1 / s), Math.floor(box.cx2 / s), Math.floor(box.cy1 / s), Math.floor(box.cy2 / s));
  return Number(row && row.rev) || 0;
}

function chunkMetaInBox(db, box) {
  const limit = G.MAX_CHUNK_META + 1;
  const rows = db
    .prepare(
      `SELECT cx, cy, rev FROM chunks
       WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?
       ORDER BY cx, cy LIMIT ?`
    )
    .all(box.cx1, box.cx2, box.cy1, box.cy2, limit);
  const truncated = box.truncated || rows.length > G.MAX_CHUNK_META;
  const list = rows.length > G.MAX_CHUNK_META ? rows.slice(0, G.MAX_CHUNK_META) : rows;
  return {
    chunks: list.map((r) => [Number(r.cx), Number(r.cy), Number(r.rev)]),
    truncated,
  };
}

function getChunkMeta(db, x1, y1, x2, y2) {
  return chunkMetaInBox(db, clampChunkBox(x1, y1, x2, y2));
}

function getChunkData(db, keys) {
  if (!Array.isArray(keys)) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
  if (keys.length > G.MAX_CHUNK_KEYS) {
    throw new HttpError(400, 'TOO_MANY_KEYS', `一次最多请求 ${G.MAX_CHUNK_KEYS} 个区块`);
  }
  const now = Date.now();
  const out = {};
  const stmt = db.prepare(
    `SELECT p.x, p.y, p.color, p.shields, p.barrier, p.barrier_expires, p.owner_id, p.rev, u.username AS owner_name
     FROM pixels p JOIN users u ON u.id = p.owner_id
     WHERE p.cx = ? AND p.cy = ?`
  );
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
    const rows = stmt.all(cx, cy);
    if (!rows.length) continue;
    let maxRev = 0;
    const pixels = rows.map((r) => {
      if (r.rev > maxRev) maxRev = r.rev;
      const barrier = activeBarrier(r, now);
      return [
        r.x - cx * G.CHUNK_SIZE,
        r.y - cy * G.CHUNK_SIZE,
        r.color,
        r.shields,
        r.owner_id,
        r.owner_name,
        barrier,
        barrier ? Number(r.barrier_expires) : 0,
      ];
    });
    out[`${cx},${cy}`] = { rev: maxRev, pixels };
  }
  return { chunks: out };
}

/**
 * 一次请求返回「视野内区块 meta + 客户端缺少或过期的区块数据」。
 * 与云端同步：同一视野且全局 rev / 视野扇区签名没变时直接返回 { unchanged: true, rev, sig }。
 */
function syncView(db, { x1, y1, x2, y2, cx, cy, have, rev, sig, view, bootstrap }) {
  const box = clampChunkBox(x1, y1, x2, y2);
  const viewKey = chunkBoxKey(box);
  const kvRow = db.prepare("SELECT v FROM kv WHERE k = 'rev'").get();
  const kvRev = Number(kvRow && kvRow.v) || 0;
  const clientRev = Number.isFinite(rev) ? rev : null;
  const clientSig = Number.isFinite(sig) ? sig : null;
  const sameView = !bootstrap && typeof view === 'string' && view === viewKey;

  if (sameView && clientRev === kvRev && clientSig !== null) {
    return { unchanged: true, rev: kvRev, sig: clientSig };
  }
  const sigNow = sectorSigOf(db, box);
  if (sameView && clientSig !== null && clientSig === sigNow) {
    return { unchanged: true, rev: kvRev, sig: sigNow };
  }

  const metaRes = chunkMetaInBox(db, box);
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
  const data = chosen.length ? getChunkData(db, chosen.map((i) => [i[0], i[1]])).chunks : {};
  return {
    chunkMeta: list,
    chunks: data,
    truncated: metaRes.truncated,
    more: stale.length > chosen.length,
    rev: kvRev,
    sig: sigNow,
  };
}

module.exports = {
  getMeta,
  getMe,
  paintPixel,
  protectPixel,
  paintLine,
  lineCells,
  buyItem,
  useItem,
  touchActivity,
  getChunkMeta,
  getChunkData,
  syncView,
  listTasks,
  claimTask,
  publicUser,
  pointsState,
  accruePoints,
  loadInventory,
};
