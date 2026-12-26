'use strict';

const G = require('./config');
const { HttpError } = require('./errors');
const { tx } = require('./db');

const SHOP_MAP = new Map(G.SHOP_ITEMS.map((it) => [it.id, it]));
const PROTECT_ID = G.PROTECT.id;

// ---------------------------------------------------------------------------
// 积分系统（支持小数：擦除奖励 0.05/格，统一保留 2 位小数）
// ---------------------------------------------------------------------------

/** 积分统一保留两位小数，避免浮点误差累积 */
function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

/** 区域保护价格 = n × max(0.5, 1 - 0.5 × sqrt(n / 676767))，保留两位小数 */
function protectionPrice(n) {
  const P = G.PROTECT;
  const rate = Math.max(P.minRate, P.baseRate - P.rateSlope * Math.sqrt(n / P.divisor));
  return round2(n * rate);
}

function loadUserById(db, id) {
  return db.prepare('SELECT * FROM users WHERE id = ?').get(id);
}

/** 积分永久锁定的账号（站长 CCief / UID 0000000001）：积分恒为 LOCKED_POINTS，不扣分也不加分，且永不算「积分不足」 */
function isPointsLocked(user) {
  if (!user) return false;
  const name = String(user.username || '').toLowerCase();
  for (const n of G.LOCKED_POINTS_USERNAMES || []) {
    if (String(n).toLowerCase() === name) return true;
  }
  return false;
}

/**
 * 按离线/在线时间结算自动恢复的积分（原地修改 user 对象）。
 * 规则：每 REGEN_INTERVAL_MS +1，最多到 POINT_CAP；到上限后多余时间不结转。
 */
function accruePoints(user, now) {
  if (isPointsLocked(user)) {
    const changed = round2(user.points) !== G.LOCKED_POINTS;
    user.points = G.LOCKED_POINTS;
    user.last_regen = now;
    return changed;
  }
  if (user.points >= G.POINT_CAP) return false;
  const interval = G.REGEN_INTERVAL_MS;
  const elapsed = now - user.last_regen;
  if (elapsed < interval) return false;
  const gain = Math.floor(elapsed / interval);
  const next = Math.min(G.POINT_CAP, round2(user.points + gain));
  user.points = next;
  user.last_regen = next >= G.POINT_CAP ? now : user.last_regen + gain * interval;
  return true;
}

function chargePoints(user, cost, now) {
  if (isPointsLocked(user)) {
    // 积分锁定：照常执行操作，但不扣分、不报积分不足
    user.points = G.LOCKED_POINTS;
    user.last_regen = now;
    return;
  }
  if (round2(user.points) < cost) {
    throw new HttpError(402, 'NO_POINTS', '积分不足，稍等片刻会自动恢复');
  }
  // 从满仓状态开始消费时，从此刻重新计算下一个恢复周期
  if (user.points >= G.POINT_CAP) user.last_regen = now;
  user.points = round2(user.points - cost);
}

/** 加积分（受上限截断），返回实际到账数额 */
function addPoints(user, amount, now) {
  if (isPointsLocked(user)) {
    // 积分锁定：奖励不再叠加，保持固定值
    user.points = G.LOCKED_POINTS;
    user.last_regen = now;
    return 0;
  }
  const before = round2(user.points);
  const after = Math.min(G.POINT_CAP, round2(before + amount));
  user.points = after;
  if (after >= G.POINT_CAP) user.last_regen = now;
  return round2(after - before);
}

function savePoints(db, user) {
  db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').run(user.points, user.last_regen, user.id);
}

function pointsState(user, now) {
  if (isPointsLocked(user)) {
    return {
      points: G.LOCKED_POINTS,
      pointCap: G.POINT_CAP,
      regenIntervalMs: G.REGEN_INTERVAL_MS,
      nextPointInMs: null,
      pointsLocked: true,
    };
  }
  const nextPointInMs =
    user.points >= G.POINT_CAP ? null : Math.max(0, user.last_regen + G.REGEN_INTERVAL_MS - now);
  return {
    points: round2(user.points),
    pointCap: G.POINT_CAP,
    regenIntervalMs: G.REGEN_INTERVAL_MS,
    nextPointInMs,
  };
}

/** 把 UID 数字格式化成展示用的 UID0000000001（固定 10 位，不足补零） */
function formatUid(uid) {
  const n = Number(uid);
  if (!Number.isFinite(n) || n <= 0) return '';
  return 'UID' + String(Math.trunc(n)).padStart(10, '0');
}

/**
 * 给新注册账号分配下一个 UID（1 ~ 2147483647），号只增不减、不复用。
 * 调用方需放在事务里（和插入 users 同一事务）。
 */
function allocateUid(db) {
  const row = db.prepare("SELECT v FROM kv WHERE k = 'next_uid'").get();
  let next = row ? Number(row.v) : 0;
  if (!Number.isFinite(next) || next < G.UID_MIN) {
    const maxRow = db.prepare('SELECT COALESCE(MAX(uid), 0) AS m FROM users').get();
    next = Math.max(G.UID_MIN, (Number(maxRow.m) || 0) + 1);
  }
  if (next > G.UID_MAX) {
    throw new HttpError(507, 'UID_EXHAUSTED', '账号编号已分配完，暂时无法注册新账号');
  }
  db.prepare("INSERT OR REPLACE INTO kv(k, v) VALUES('next_uid', ?)").run(String(next + 1));
  return next;
}

function publicUser(user, now) {
  const uid = Number(user.uid) || 0;
  return {
    id: user.id,
    uid,
    uidText: formatUid(uid),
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
    rectMaxPixels: G.MAX_RECT_PIXELS,
    shapeMaxCells: G.MAX_SHAPE_CELLS,
    maxBrushSize: G.MAX_BRUSH_SIZE,
    eraseReward: G.ERASE_REWARD,
    protect: { ...G.PROTECT },
    regionSize: G.REGION_SIZE,
    maxChunkKeys: G.MAX_CHUNK_KEYS,
    eternalUsers: (G.PERMANENT_PROTECT_USERNAMES || []).slice(),
    newbieGift: G.NEWBIE_GIFT
      ? { cards: G.NEWBIE_GIFT.cards, hours: G.NEWBIE_GIFT.hours, hits: G.NEWBIE_GIFT.hits, name: G.NEWBIE_GIFT.name }
      : null,
  };
}

function loadInventory(db, userId) {
  const out = {};
  for (const r of db.prepare('SELECT item_id, qty FROM inventory WHERE user_id = ?').all(userId)) {
    if (Number(r.qty) > 0) out[r.item_id] = Number(r.qty);
  }
  return out;
}

/** 公开的保护记录（未使用兑换券 mode 为 null；已过期/用尽 active=false） */
function protectionDto(row, now) {
  const kind = row.kind || 'pool';
  const hours = Number(row.hours) || G.PROTECT.hours;
  return {
    id: Number(row.id),
    mode: row.mode || null,
    x1: Number(row.x1) || 0,
    y1: Number(row.y1) || 0,
    x2: Number(row.x2) || 0,
    y2: Number(row.y2) || 0,
    nTotal: Number(row.n_total) || 0,
    nLeft: Number(row.n_left) || 0,
    createdAt: Number(row.created_at) || 0,
    expiresAt: Number(row.expires_at) || 0,
    hours,
    kind,
    name: kind === 'newbie' ? G.NEWBIE_GIFT.name : G.PROTECT.name,
    active: !!row.mode && Number(row.expires_at) > now && Number(row.n_left) > 0,
    used: !!row.mode,
  };
}

/**
 * 新手活动：注册即送 NEWBIE_GIFT.cards 张「新手保护卡」（默认 2 张 24 小时 / 每张 1000 次）。
 * 与区域保护券同一张表，使用方式一致；kind='newbie'、hours=24、n_left=1000。
 * 防刷：同一 IP 每 24 小时最多 maxAccountsPerIp 个账号能领到；全服每 24 小时最多送出 dailyCardCap 张。
 *       超出上限的账号照常注册成功，只是不发卡（返回 0）。
 */
function grantNewbieGift(db, userId, ip, now) {
  const gift = G.NEWBIE_GIFT;
  if (!gift || !gift.cards) return 0;
  const since = now - 24 * 3600 * 1000;
  const ipKey = String(ip || '');
  const ipAccounts =
    Number(db.prepare('SELECT COUNT(DISTINCT user_id) AS n FROM gift_grants WHERE ip = ? AND created_at > ?').get(ipKey, since).n) || 0;
  if (ipAccounts >= (gift.maxAccountsPerIp || 2)) return 0;
  if (gift.dailyCardCap) {
    const cardsToday =
      Number(db.prepare('SELECT COALESCE(SUM(cards), 0) AS n FROM gift_grants WHERE created_at > ?').get(since).n) || 0;
    if (cardsToday + gift.cards > gift.dailyCardCap) return 0;
  }
  const ins = db.prepare(
    "INSERT INTO protections(user_id, mode, n_total, n_left, created_at, expires_at, hours, kind) VALUES(?, NULL, ?, ?, ?, 0, ?, 'newbie')"
  );
  for (let i = 0; i < gift.cards; i++) {
    ins.run(userId, gift.hits, gift.hits, now, gift.hours);
  }
  db.prepare('INSERT INTO gift_grants(ip, user_id, cards, created_at) VALUES(?, ?, ?, ?)').run(ipKey, userId, gift.cards, now);
  return gift.cards;
}

function listUserProtections(db, userId, now = Date.now()) {
  const rows = db
    .prepare('SELECT * FROM protections WHERE user_id = ? AND (expires_at = 0 OR (expires_at > ? AND n_left > 0)) ORDER BY id DESC LIMIT 100')
    .all(userId, now);
  return rows.map((r) => protectionDto(r, now));
}

/** 所有人可见的生效中保护：区域矩形 + 全体保护所有者（用于前端预览/叠加层） */
function publicProtections(db, now = Date.now()) {
  const areas = db
    .prepare(
      `SELECT p.id, p.user_id, p.x1, p.y1, p.x2, p.y2, p.n_left, p.expires_at, u.username AS owner_name
       FROM protections p JOIN users u ON u.id = p.user_id
       WHERE p.mode = 'area' AND p.expires_at > ? AND p.n_left > 0
       ORDER BY p.expires_at ASC, p.id ASC LIMIT 200`
    )
    .all(now)
    .map((r) => ({
      id: Number(r.id),
      userId: Number(r.user_id),
      ownerName: r.owner_name,
      x1: Number(r.x1),
      y1: Number(r.y1),
      x2: Number(r.x2),
      y2: Number(r.y2),
      nLeft: Number(r.n_left),
      expiresAt: Number(r.expires_at),
    }));
  const all = db
    .prepare(
      `SELECT p.id, p.user_id, p.n_left, p.expires_at, u.username AS owner_name
       FROM protections p JOIN users u ON u.id = p.user_id
       WHERE p.mode = 'all' AND p.expires_at > ? AND p.n_left > 0
       ORDER BY p.expires_at ASC, p.id ASC LIMIT 200`
    )
    .all(now)
    .map((r) => ({
      id: Number(r.id),
      userId: Number(r.user_id),
      ownerName: r.owner_name,
      nLeft: Number(r.n_left),
      expiresAt: Number(r.expires_at),
    }));
  return { areas, all };
}

/**
 * /api/me 使用：结算积分 + 统计我的像素/护盾 + 背包 + 保护。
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
    protections: listUserProtections(db, userId, now),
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
    const gained = addPoints(user, reward, now);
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
    const paletteMask = clampInt(input.paletteMask, 0, 0xffffffff); // 32 种颜色 → 32 位 bitmask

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

function buyItem(db, userId, itemId, extra) {
  if (itemId === PROTECT_ID) return buyProtection(db, userId, extra);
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

/** 购买区域保护：n 自选（1 ~ 100000000），价格按公式计算，生成一张未使用的保护券 */
function buyProtection(db, userId, rawN) {
  const P = G.PROTECT;
  const n = Number(rawN);
  if (!Number.isInteger(n) || n < P.minN || n > P.maxN) {
    throw new HttpError(400, 'INVALID_N', `保护次数 n 必须是 ${P.minN} ~ ${formatIntServer(P.maxN)} 之间的整数`);
  }
  const price = protectionPrice(n);
  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    if (!isPointsLocked(user) && round2(user.points) < price) {
      throw new HttpError(
        402,
        'NO_POINTS',
        `积分不足：「${P.name}」n=${n} 需要 ${formatNumServer(price)} 积分，当前只有 ${formatNumServer(user.points)} 积分`
      );
    }
    chargePoints(user, price, now);
    const info = db
      .prepare('INSERT INTO protections(user_id, mode, n_total, n_left, created_at, expires_at) VALUES(?, NULL, ?, ?, ?, 0)')
      .run(userId, n, n, now);
    savePoints(db, user);
    const row = db.prepare('SELECT * FROM protections WHERE id = ?').get(Number(info.lastInsertRowid));
    return {
      type: 'protection_bought',
      item: { id: P.id, name: P.name, kind: 'protection', repeatable: true, hours: P.hours },
      protection: protectionDto(row, now),
      protections: listUserProtections(db, userId, now),
      charged: price,
      n,
      inventory: loadInventory(db, userId),
      ...pointsState(user, now),
    };
  });
}

function formatIntServer(n) {
  return Math.round(Number(n) || 0).toLocaleString('en-US');
}

function formatNumServer(n) {
  const v = round2(n);
  if (Number.isInteger(v)) return String(v);
  return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
}

/** 使用区域保护券：mode = 'all'（自己的全部像素）或 'area'（矩形选区） */
function activateProtection(db, userId, input) {
  const P = G.PROTECT;
  const id = Number(input.id);
  if (!Number.isInteger(id) || id <= 0) throw new HttpError(400, 'INVALID_ID', '保护道具参数无效');
  const mode = input.mode === 'all' || input.mode === 'area' ? input.mode : null;
  if (!mode) throw new HttpError(400, 'INVALID_MODE', '请选择保护方式：自己全部像素或选定区域');
  let x1 = 0;
  let y1 = 0;
  let x2 = 0;
  let y2 = 0;
  if (mode === 'area') {
    validatePixelCoords(input.x1, input.y1);
    validatePixelCoords(input.x2, input.y2);
    x1 = Math.min(input.x1, input.x2);
    x2 = Math.max(input.x1, input.x2);
    y1 = Math.min(input.y1, input.y2);
    y2 = Math.max(input.y1, input.y2);
  }
  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    const row = db.prepare('SELECT * FROM protections WHERE id = ? AND user_id = ?').get(id, userId);
    if (!row) throw new HttpError(404, 'PROTECTION_NOT_FOUND', '没有找到这个保护道具');
    if (row.mode || Number(row.expires_at) > 0) {
      throw new HttpError(409, 'ALREADY_USED', '这个保护道具已经使用过了');
    }
    const hours = Number(row.hours) || P.hours;
    const expiresAt = now + hours * 3600 * 1000;
    db.prepare('UPDATE protections SET mode = ?, x1 = ?, y1 = ?, x2 = ?, y2 = ?, expires_at = ? WHERE id = ?').run(
      mode,
      x1,
      y1,
      x2,
      y2,
      expiresAt,
      id
    );
    bumpRev(db);
    savePoints(db, user);
    const updated = { ...row, mode, x1, y1, x2, y2, expires_at: expiresAt };
    return {
      type: 'protection_activated',
      protection: protectionDto(updated, now),
      protections: listUserProtections(db, userId, now),
      publicProtections: publicProtections(db, now),
      ...pointsState(user, now),
    };
  });
}

function useItem(db, userId, input) {
  if (!input || typeof input !== 'object') throw new HttpError(400, 'INVALID_BODY', '请求参数无效');
  const itemId = input.itemId;
  if (itemId === PROTECT_ID) return activateProtection(db, userId, input);
  const x = input.x;
  const y = input.y;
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

/** 当前所有生效中的保护（按最早到期 / 最小 id 优先消耗） */
function loadActiveProtections(db, now) {
  return db.prepare('SELECT * FROM protections WHERE expires_at > ? AND n_left > 0 ORDER BY expires_at ASC, id ASC').all(now);
}

/** 找出覆盖指定像素的保护：mode='all' 要求像素属于该保护的所有者；mode='area' 只要求坐标在矩形内 */
function pickProtection(protections, x, y, ownerId, now) {
  if (!protections || !protections.length) return null;
  for (const pr of protections) {
    if (Number(pr.n_left) <= 0 || Number(pr.expires_at) <= now) continue;
    if (pr.mode === 'all') {
      if (Number(pr.user_id) === Number(ownerId)) return pr;
    } else if (pr.mode === 'area') {
      if (x >= pr.x1 && x <= pr.x2 && y >= pr.y1 && y <= pr.y2) return pr;
    }
  }
  return null;
}

function persistDirtyProtections(db, protections) {
  if (!protections || !protections.length) return;
  const stmt = db.prepare('UPDATE protections SET n_left = ? WHERE id = ?');
  for (const pr of protections) {
    if (!pr.__dirty) continue;
    stmt.run(Number(pr.n_left) || 0, pr.id);
    pr.__dirty = false;
  }
}

function protectionInfo(pr) {
  return pr ? { id: Number(pr.id), mode: pr.mode, nLeft: Number(pr.n_left) || 0, expiresAt: Number(pr.expires_at) || 0 } : null;
}

/**
 * 一次落笔的状态转移（不改库）。同色返回 null（noop，不扣分）。
 * 规则：
 *  - 空像素 → placed（归你，护盾 0）
 *  - 别人的像素且被区域保护/全体保护覆盖 → blocked（保护次数 -1，颜色不变）
 *  - 别人的像素且屏障生效 → blocked（屏障剩余次数 -1，颜色不变）
 *  - 别人的像素且有护盾 → blocked（1 层护盾被击破，颜色不变）
 *  - 别人的无保护像素 → painted + tookOver（归你）
 *  - 自己的像素 → painted（护盾/屏障保留）
 */
/** 永久保护名单（昵称，忽略大小写）中的账号 id 集合：这些账号的像素别人永远改不了 */
function loadEternalOwnerIds(db) {
  const names = (G.PERMANENT_PROTECT_USERNAMES || []).map((n) => String(n).toLowerCase());
  const out = new Set();
  if (!names.length) return out;
  const rows = db.prepare('SELECT id, username FROM users').all();
  for (const row of rows) {
    if (names.includes(String(row.username || '').toLowerCase())) out.add(Number(row.id));
  }
  return out;
}

/** 该像素是否受「永久保护」（只挡别人，主人自己不受限制） */
function isEternalBlocked(existing, userId, eternalIds) {
  return !!(existing && eternalIds && eternalIds.has(Number(existing.owner_id)) && Number(existing.owner_id) !== Number(userId));
}

function paintTransition(existing, userId, color, now, protections, eternalIds) {
  if (existing && existing.color === color) return null;
  const active = existing ? activeBarrier(existing, now) : 0;
  if (!existing) {
    return { type: 'placed', shields: 0, barrier: 0, barrierExpires: 0, tookOver: false, blockedBy: null, protection: null };
  }
  if (existing.owner_id !== userId) {
    // 永久保护优先：直接挡下，不消耗任何保护次数，也不扣攻击者积分
    if (isEternalBlocked(existing, userId, eternalIds)) {
      return {
        type: 'blocked',
        shields: Number(existing.shields) || 0,
        barrier: active,
        barrierExpires: active ? Number(existing.barrier_expires) || 0 : 0,
        tookOver: false,
        blockedBy: 'eternal',
        protection: null,
      };
    }
    const pr = pickProtection(protections, existing.x, existing.y, existing.owner_id, now);
    if (pr) {
      pr.n_left = Number(pr.n_left) - 1;
      pr.__dirty = true;
      return {
        type: 'blocked',
        shields: Number(existing.shields) || 0,
        barrier: active,
        barrierExpires: active ? Number(existing.barrier_expires) || 0 : 0,
        tookOver: false,
        blockedBy: 'protection',
        protection: pr,
      };
    }
    if (active > 0) {
      return {
        type: 'blocked',
        shields: Number(existing.shields) || 0,
        barrier: active - 1,
        barrierExpires: Number(existing.barrier_expires) || 0,
        tookOver: false,
        blockedBy: 'barrier',
        protection: null,
      };
    }
    if ((Number(existing.shields) || 0) > 0) {
      return {
        type: 'blocked',
        shields: (Number(existing.shields) || 0) - 1,
        barrier: 0,
        barrierExpires: 0,
        tookOver: false,
        blockedBy: 'shield',
        protection: null,
      };
    }
    return { type: 'painted', shields: 0, barrier: 0, barrierExpires: 0, tookOver: true, blockedBy: null, protection: null };
  }
  return {
    type: 'painted',
    shields: Number(existing.shields) || 0,
    barrier: active,
    barrierExpires: active ? Number(existing.barrier_expires) || 0 : 0,
    tookOver: false,
    blockedBy: null,
    protection: null,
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
    const protections = existing ? loadActiveProtections(db, now) : [];
    const eternalIds = existing ? loadEternalOwnerIds(db) : null;
    const tr = paintTransition(existing, userId, color, now, protections, eternalIds);

    // 打别人的永久保护像素：直接挡下，不扣分、不改像素
    if (tr && tr.blockedBy === 'eternal') {
      if (accrued) savePoints(db, user);
      return {
        type: 'blocked',
        blockedBy: 'eternal',
        protection: null,
        charged: 0,
        tookOver: false,
        pixel: fetchPixelDto(db, x, y),
        chunkRev: currentChunkRev(db, x, y),
        ...pointsState(user, now),
      };
    }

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
    persistDirtyProtections(db, protections);

    savePoints(db, user);
    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, dayKey(now));
    applyPaintStats(stats, daily, tr, color);
    saveStats(db, stats, now);
    saveDaily(db, daily);

    return {
      type: tr.type,
      blockedBy: tr.blockedBy,
      protection: protectionInfo(tr.protection),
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

function normalizeThickness(raw) {
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > G.MAX_BRUSH_SIZE) {
    throw new HttpError(400, 'INVALID_THICKNESS', `粗细必须是 1 ~ ${G.MAX_BRUSH_SIZE} 之间的整数`);
  }
  return n;
}

/** 把中心线上的每个点扩展成 thickness×thickness 的方形笔刷，去重后返回全部格子 */
function expandLineCells(baseCells, thickness) {
  const w = thickness;
  if (w <= 1) return baseCells.map(([x, y]) => [x, y]);
  const start = -Math.floor((w - 1) / 2);
  const end = start + w;
  const seen = new Set();
  const out = [];
  for (const [x, y] of baseCells) {
    for (let dy = start; dy < end; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= G.WORLD_SIZE) continue;
      for (let dx = start; dx < end; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= G.WORLD_SIZE) continue;
        const k = nx + ',' + ny;
        if (seen.has(k)) continue;
        seen.add(k);
        out.push([nx, ny]);
      }
    }
  }
  return out;
}

function rectCells(x1, y1, x2, y2) {
  const ax = Math.min(x1, x2);
  const bx = Math.max(x1, x2);
  const ay = Math.min(y1, y2);
  const by = Math.max(y1, y2);
  const out = [];
  for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) out.push([x, y]);
  return out;
}

/** 生成一次笔划涉及的全部格子（含上限校验） */
function shapeCellsOf(shape, x1, y1, x2, y2, thickness) {
  if (shape === 'line') {
    const base = lineCells(x1, y1, x2, y2);
    if (base.length > G.MAX_LINE_PIXELS) {
      throw new HttpError(400, 'LINE_TOO_LONG', `直线太长（${base.length} 格），最多 ${G.MAX_LINE_PIXELS} 格`);
    }
    const cells = expandLineCells(base, thickness);
    if (cells.length > G.MAX_SHAPE_CELLS) {
      throw new HttpError(
        400,
        'SHAPE_TOO_LARGE',
        `这条线（粗细 ${thickness}）覆盖 ${cells.length} 格，最多 ${G.MAX_SHAPE_CELLS} 格，请缩短直线或调小粗细`
      );
    }
    return cells;
  }
  const w = Math.abs(x2 - x1) + 1;
  const h = Math.abs(y2 - y1) + 1;
  const total = w * h;
  if (total > G.MAX_RECT_PIXELS) {
    throw new HttpError(400, 'RECT_TOO_LARGE', `矩形 ${w}×${h} = ${total} 格，最多 ${G.MAX_RECT_PIXELS} 格`);
  }
  return rectCells(x1, y1, x2, y2);
}

/**
 * 线画笔 / 面画笔：按绘制规则批量落笔（需要已购买对应画笔）。
 * 每格消耗 PAINT_COST 积分；已经是目标颜色的格子跳过、不扣分；受保护（区域/全体保护、屏障、护盾）的格子会被挡下。
 * shape: 'line' 直线（支持粗细）| 'rect' 矩形
 */
function paintShape(db, userId, shape, x1, y1, x2, y2, color, rawThickness) {
  if (shape !== 'line' && shape !== 'rect') throw new HttpError(400, 'INVALID_SHAPE', '画笔形状无效');
  validatePixelCoords(x1, y1);
  validatePixelCoords(x2, y2);
  if (!Number.isInteger(color) || color < 0 || color >= G.COLORS.length) {
    throw new HttpError(400, 'INVALID_COLOR', '无效的颜色');
  }
  const thickness = shape === 'line' ? normalizeThickness(rawThickness) : 1;
  const cells = shapeCellsOf(shape, x1, y1, x2, y2, thickness);
  const brushItem = shape === 'line' ? 'line_brush' : 'rect_brush';
  const brushName = shape === 'line' ? '线画笔' : '面画笔';

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);
    const owned = db
      .prepare('SELECT 1 AS x FROM inventory WHERE user_id = ? AND item_id = ? AND qty > 0')
      .get(userId, brushItem);
    if (!owned) {
      throw new HttpError(
        403,
        shape === 'line' ? 'LINE_BRUSH_REQUIRED' : 'RECT_BRUSH_REQUIRED',
        `需要先在商店购买${brushName}`
      );
    }

    const sel = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?');
    const protections = loadActiveProtections(db, now);
    const eternalIds = loadEternalOwnerIds(db);
    const ops = [];
    let blocked = 0;
    let eternalBlocked = 0;
    let protectionHits = 0;
    let tookOver = 0;
    for (const [x, y] of cells) {
      const existing = sel.get(x, y);
      const tr = paintTransition(existing, userId, color, now, protections, eternalIds);
      if (!tr) continue;
      if (tr.blockedBy === 'eternal') {
        // 别人的永久保护像素：跳过且不计费、不产生任何修改
        blocked += 1;
        eternalBlocked += 1;
        continue;
      }
      ops.push({ x, y, tr, existing });
      if (tr.type === 'blocked') blocked += 1;
      if (tr.blockedBy === 'protection') protectionHits += 1;
      if (tr.tookOver) tookOver += 1;
    }
    const skipped = cells.length - ops.length;
    const emptyResult = {
      type: shape,
      thickness,
      charged: 0,
      cells: cells.length,
      changed: 0,
      skipped,
      blocked: 0,
      eternalBlocked: 0,
      protectionHits: 0,
      tookOver: 0,
      pixels: [],
      chunkRevs: {},
      ...pointsState(user, now),
    };
    if (!ops.length) return emptyResult;

    const cost = round2(ops.length * G.PAINT_COST);
    if (!isPointsLocked(user) && round2(user.points) < cost) {
      throw new HttpError(
        402,
        'NO_POINTS',
        `积分不足：这次${shape === 'line' ? '直线' : '矩形'}需要 ${formatNumServer(cost)} 积分，当前只有 ${formatNumServer(user.points)} 积分`
      );
    }
    chargePoints(user, cost, now);

    let rev = Number(db.prepare("SELECT v FROM kv WHERE k = 'rev'").get().v) || 0;
    const stats = loadStats(db, userId);
    const daily = loadDaily(db, userId, dayKey(now));
    const chunkRevs = {};
    const indexEntries = [];
    const rows = []; // [x, y, cx, cy, color, ownerId, shields, barrier, barrierExpires, updatedAt, rev]
    for (const op of ops) {
      rev += 1;
      const tr = op.tr;
      const cx = Math.floor(op.x / G.CHUNK_SIZE);
      const cy = Math.floor(op.y / G.CHUNK_SIZE);
      const finalColor = tr.type === 'blocked' ? op.existing.color : color;
      const finalOwner = tr.type === 'blocked' ? op.existing.owner_id : userId;
      rows.push([op.x, op.y, cx, cy, finalColor, finalOwner, tr.shields, tr.barrier, tr.barrierExpires, now, rev]);
      const k = cx + ',' + cy;
      chunkRevs[k] = Math.max(chunkRevs[k] || 0, rev);
      indexEntries.push([cx, cy, rev]);
      applyPaintStats(stats, daily, tr, color);
    }
    // 批量 upsert：单次可达 30 万格，逐行写实测要几十秒；这里每 500 行合并成一条语句
    const ROW_PLACEHOLDERS = '(?,?,?,?,?,?,?,?,?,?,?)';
    const UPSERT_TAIL =
      ' ON CONFLICT(x,y) DO UPDATE SET color = excluded.color, owner_id = excluded.owner_id, shields = excluded.shields, barrier = excluded.barrier, barrier_expires = excluded.barrier_expires, updated_at = excluded.updated_at, rev = excluded.rev';
    const BATCH_ROWS = 500;
    const stmtCache = new Map();
    for (let i = 0; i < rows.length; i += BATCH_ROWS) {
      const part = rows.slice(i, i + BATCH_ROWS);
      let stmt = stmtCache.get(part.length);
      if (!stmt) {
        stmt = db.prepare(
          'INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, barrier, barrier_expires, updated_at, rev) VALUES ' +
            new Array(part.length).fill(ROW_PLACEHOLDERS).join(', ') +
            UPSERT_TAIL
        );
        stmtCache.set(part.length, stmt);
      }
      const flat = new Array(part.length * 11);
      for (let j = 0; j < part.length; j++) {
        const r = part[j];
        for (let q = 0; q < 11; q++) flat[j * 11 + q] = r[q];
      }
      stmt.run(...flat);
    }
    persistDirtyProtections(db, protections);
    touchChunkIndex(db, indexEntries, now);
    db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(rev));
    savePoints(db, user);
    saveStats(db, stats, now);
    saveDaily(db, daily);

    // 直接用本次写入结果拼像素 DTO（一次笔划最多 30 万格，避免再逐格查库拖慢响应）
    const nameCache = new Map([[Number(userId), user.username]]);
    const nameStmt = db.prepare('SELECT username FROM users WHERE id = ?');
    const ownerNameOf = (id) => {
      const key = Number(id);
      if (nameCache.has(key)) return nameCache.get(key);
      const r = nameStmt.get(key);
      const name = r ? r.username : '';
      nameCache.set(key, name);
      return name;
    };
    const pixels = ops.map((op) => {
      const tr = op.tr;
      if (tr.type === 'blocked') {
        const ex = op.existing;
        return {
          x: op.x,
          y: op.y,
          color: ex.color,
          shields: tr.shields,
          barrier: tr.barrier,
          barrierExpires: tr.barrierExpires,
          ownerId: Number(ex.owner_id),
          ownerName: ownerNameOf(ex.owner_id),
        };
      }
      return {
        x: op.x,
        y: op.y,
        color,
        shields: tr.shields,
        barrier: tr.barrier,
        barrierExpires: tr.barrierExpires,
        ownerId: Number(userId),
        ownerName: user.username,
      };
    });
    return {
      type: shape,
      thickness,
      charged: cost,
      cells: cells.length,
      changed: ops.length,
      skipped,
      blocked,
      eternalBlocked,
      protectionHits,
      tookOver,
      pixels,
      chunkRevs,
      ...pointsState(user, now),
    };
  });
}

function paintLine(db, userId, x1, y1, x2, y2, color, thickness) {
  return paintShape(db, userId, 'line', x1, y1, x2, y2, color, thickness);
}

function paintRect(db, userId, x1, y1, x2, y2, color) {
  return paintShape(db, userId, 'rect', x1, y1, x2, y2, color, 1);
}

/**
 * 擦除（线擦除 / 面擦除）：
 *   - 不消耗积分；每擦掉 1 个无保护像素奖励 ERASE_REWARD（0.05）积分（受积分上限截断）
 *   - 可以擦除任意玩家（包括自己）的无保护像素；有护盾 / 屏障 / 区域保护 / 全体保护的像素跳过（不被破坏、也不消耗保护次数）
 *   - 空格子跳过
 */
function eraseShape(db, userId, input) {
  const shape = input && (input.shape === 'line' || input.shape === 'rect') ? input.shape : null;
  if (!shape) throw new HttpError(400, 'INVALID_SHAPE', '擦除形状无效（line 或 rect）');
  validatePixelCoords(input.x1, input.y1);
  validatePixelCoords(input.x2, input.y2);
  const thickness = shape === 'line' ? normalizeThickness(input.thickness) : 1;
  const cells = shapeCellsOf(shape, input.x1, input.y1, input.x2, input.y2, thickness);

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const accrued = accruePoints(user, now);
    const protections = loadActiveProtections(db, now);
    const eternalIds = loadEternalOwnerIds(db);
    const sel = db.prepare('SELECT * FROM pixels WHERE x = ? AND y = ?');
    const del = db.prepare('DELETE FROM pixels WHERE x = ? AND y = ?');
    let rev = Number(db.prepare("SELECT v FROM kv WHERE k = 'rev'").get().v) || 0;
    let erased = 0;
    let blocked = 0;
    let skipped = 0;
    const erasedCells = [];
    const chunkRevs = {};
    const affected = new Map();
    for (const [x, y] of cells) {
      const existing = sel.get(x, y);
      if (!existing) {
        skipped += 1;
        continue;
      }
      // 保护只防别人：自己的像素即使有护盾 / 屏障 / 区域保护也能自己擦掉（不消耗保护次数）
      // 别人的永久保护像素（站长账号）永远擦不掉
      const protectedBy =
        Number(existing.owner_id) !== userId &&
        (eternalIds.has(Number(existing.owner_id)) ||
          (Number(existing.shields) || 0) > 0 ||
          activeBarrier(existing, now) > 0 ||
          !!pickProtection(protections, x, y, existing.owner_id, now));
      if (protectedBy) {
        blocked += 1;
        continue;
      }
      del.run(x, y);
      erased += 1;
      rev += 1;
      erasedCells.push([x, y]);
      const cx = Math.floor(x / G.CHUNK_SIZE);
      const cy = Math.floor(y / G.CHUNK_SIZE);
      const k = cx + ',' + cy;
      chunkRevs[k] = rev;
      affected.set(k, { cx, cy, rev });
    }
    if (!erased) {
      if (accrued) savePoints(db, user);
      return {
        type: 'erase',
        shape,
        thickness,
        cells: cells.length,
        erased: 0,
        blocked,
        skipped,
        reward: 0,
        fullReward: 0,
        gained: 0,
        capped: false,
        erasedCells: [],
        chunkRevs: {},
        ...pointsState(user, now),
      };
    }
    const upSector = db.prepare(
      `INSERT INTO sectors(sx, sy, rev) VALUES(?, ?, ?)
       ON CONFLICT(sx, sy) DO UPDATE SET rev = MAX(sectors.rev, excluded.rev)`
    );
    const countChunk = db.prepare('SELECT COUNT(*) AS n FROM pixels WHERE cx = ? AND cy = ?');
    for (const info of affected.values()) {
      const rest = Number(countChunk.get(info.cx, info.cy).n) || 0;
      if (rest > 0) {
        touchChunkIndex(db, [[info.cx, info.cy, info.rev]], now);
      } else {
        // 区块被擦空：从索引里移除（客户端下次同步不再拿这个区块），并推进扇区签名
        db.prepare('DELETE FROM chunks WHERE cx = ? AND cy = ?').run(info.cx, info.cy);
        upSector.run(Math.floor(info.cx / G.SECTOR_CHUNKS), Math.floor(info.cy / G.SECTOR_CHUNKS), info.rev);
      }
    }
    db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(rev));
    const fullReward = round2(erased * G.ERASE_REWARD);
    const gained = addPoints(user, fullReward, now);
    savePoints(db, user);
    return {
      type: 'erase',
      shape,
      thickness,
      cells: cells.length,
      erased,
      blocked,
      skipped,
      reward: gained,
      fullReward,
      gained,
      capped: gained < fullReward,
      erasedCells,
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
  const chunkStmt = db.prepare('SELECT rev FROM chunks WHERE cx = ? AND cy = ?');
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
    const chRow = chunkStmt.get(cx, cy);
    let maxRev = Number(chRow && chRow.rev) || 0;
    if (!rows.length) {
      // 空区块（例如像素刚被擦空）：返回空像素列表 + 区块 rev，客户端据此清掉旧缓存
      if (chRow) out[`${cx},${cy}`] = { rev: maxRev, pixels: [] };
      continue;
    }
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
    protections: publicProtections(db, Date.now()),
  };
}

module.exports = {
  getMeta,
  getMe,
  paintPixel,
  protectPixel,
  paintLine,
  paintRect,
  paintShape,
  eraseShape,
  lineCells,
  protectionPrice,
  round2,
  buyItem,
  useItem,
  touchActivity,
  getChunkMeta,
  getChunkData,
  syncView,
  listTasks,
  claimTask,
  grantNewbieGift,
  publicUser,
  allocateUid,
  formatUid,
  pointsState,
  accruePoints,
  loadInventory,
};
