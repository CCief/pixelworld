'use strict';

const G = require('./config');
const { HttpError } = require('./errors');
const { tx } = require('./db');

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
    // 没有密码 = 临时账号（凭据只在本浏览器）；有密码 = 正式账号（任意设备可登录）
    isTemp: !user.password_hash,
    createdAt: user.created_at,
    expiresAt: null, // 永久有效
    ...pointsState(user, now),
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
    tempTtlMs: G.TEMP_TTL_MS,
    maxChunkKeys: G.MAX_CHUNK_KEYS,
  };
}

/**
 * /api/me 使用：结算积分 + 统计我的像素/护盾。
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
  };
}

// ---------------------------------------------------------------------------
// 任务系统
// ---------------------------------------------------------------------------

const TZ_OFFSET_MS = 8 * 60 * 60 * 1000; // 每日任务按北京时间 0 点重置
const TASK_MAP = new Map(G.TASKS.map((t) => [t.id, t]));

function dayKey(now) {
  return new Date(now + TZ_OFFSET_MS).toISOString().slice(0, 10);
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
    updated_at: 0,
  };
}

function loadStats(db, userId) {
  return db.prepare('SELECT * FROM user_stats WHERE user_id = ?').get(userId) || emptyStats(userId);
}

function saveStats(db, stats, now) {
  db.prepare(
    `INSERT INTO user_stats(user_id, paint_total, placed, painted, taken, broke, shields_added, color_mask, updated_at)
     VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       paint_total = excluded.paint_total,
       placed = excluded.placed,
       painted = excluded.painted,
       taken = excluded.taken,
       broke = excluded.broke,
       shields_added = excluded.shields_added,
       color_mask = excluded.color_mask,
       updated_at = excluded.updated_at`
  ).run(
    stats.user_id,
    stats.paint_total,
    stats.placed,
    stats.painted,
    stats.taken,
    stats.broke,
    stats.shields_added,
    stats.color_mask,
    now
  );
}

function emptyDaily(userId, day) {
  return { user_id: userId, day, paint: 0, shields: 0, taken: 0, broke: 0 };
}

function loadDaily(db, userId, day) {
  return db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').get(userId, day) || emptyDaily(userId, day);
}

function saveDaily(db, daily) {
  db.prepare(
    `INSERT INTO user_daily(user_id, day, paint, shields, taken, broke)
     VALUES(?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, day) DO UPDATE SET
       paint = excluded.paint,
       shields = excluded.shields,
       taken = excluded.taken,
       broke = excluded.broke`
  ).run(daily.user_id, daily.day, daily.paint, daily.shields, daily.taken, daily.broke);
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

function metricValue(metric, stats, daily) {
  switch (metric) {
    case 'checkin':
      return 1;
    case 'daily_paint':
      return Number(daily && daily.paint) || 0;
    case 'daily_shield':
      return Number(daily && daily.shields) || 0;
    case 'daily_taken':
      return Number(daily && daily.taken) || 0;
    case 'daily_broke':
      return Number(daily && daily.broke) || 0;
    case 'paint_total':
      return Number(stats.paint_total) || 0;
    case 'shields_added':
      return Number(stats.shields_added) || 0;
    case 'taken':
      return Number(stats.taken) || 0;
    case 'broke':
      return Number(stats.broke) || 0;
    case 'colors':
      return popcount(stats.color_mask);
    default:
      return 0;
  }
}

function publicTask(def, stats, daily, claimedDay, claimedOnce) {
  const raw = metricValue(def.metric, stats, daily);
  const done = raw >= def.target;
  const claimed = def.category === 'daily' ? claimedDay.has(def.id) : claimedOnce.has(def.id);
  return {
    id: def.id,
    category: def.category,
    title: def.title,
    desc: def.desc,
    target: def.target,
    progress: Math.min(raw, def.target),
    reward: def.reward,
    claimed,
    claimable: done && !claimed,
  };
}

function buildTaskList(db, userId, now, user) {
  const day = dayKey(now);
  const stats = loadStats(db, userId);
  const daily = loadDaily(db, userId, day);
  const claimedDay = new Set(
    db.prepare('SELECT task_id FROM task_claims WHERE user_id = ? AND day = ?').all(userId, day).map((r) => r.task_id)
  );
  const claimedOnce = new Set(
    db.prepare("SELECT task_id FROM task_claims WHERE user_id = ? AND day = ''").all(userId).map((r) => r.task_id)
  );
  const tasks = G.TASKS.map((def) => publicTask(def, stats, daily, claimedDay, claimedOnce));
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
  const def = typeof taskId === 'string' ? TASK_MAP.get(taskId) : null;
  if (!def) throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');

  return tx(db, () => {
    const now = Date.now();
    const user = loadUserById(db, userId);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    accruePoints(user, now);

    const day = def.category === 'daily' ? dayKey(now) : '';
    const existing = db
      .prepare('SELECT 1 AS x FROM task_claims WHERE user_id = ? AND task_id = ? AND day = ?')
      .get(userId, def.id, day);
    if (existing) throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');

    const stats = loadStats(db, userId);
    const daily = def.category === 'daily' ? loadDaily(db, userId, day) : null;
    const raw = metricValue(def.metric, stats, daily || {});
    if (raw < def.target) throw new HttpError(400, 'TASK_NOT_DONE', '任务还没完成，继续加油');
    if (user.points >= G.POINT_CAP) {
      throw new HttpError(400, 'POINTS_FULL', `积分已达上限 ${G.POINT_CAP}，先花掉一些再领取吧`);
    }

    const before = user.points;
    const after = Math.min(G.POINT_CAP, before + def.reward);
    const gained = after - before;
    user.points = after;
    if (after >= G.POINT_CAP) user.last_regen = now;
    savePoints(db, user);
    db.prepare('INSERT INTO task_claims(user_id, task_id, day, reward, claimed_at) VALUES(?, ?, ?, ?, ?)').run(
      userId,
      def.id,
      day,
      gained,
      now
    );

    const list = buildTaskList(db, userId, now, user);
    return {
      task: list.tasks.find((t) => t.id === def.id),
      reward: def.reward,
      gained,
      capped: gained < def.reward,
      ...pointsState(user, now),
      list,
    };
  });
}

// ---------------------------------------------------------------------------
// 画布 / 像素
// ---------------------------------------------------------------------------

function bumpRev(db) {
  const row = db.prepare("SELECT v FROM kv WHERE k = 'rev'").get();
  const next = Number(row.v) + 1;
  db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").run(String(next));
  return next;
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

function pixelDto(row) {
  return {
    x: row.x,
    y: row.y,
    color: row.color,
    shields: row.shields,
    ownerId: row.owner_id,
    ownerName: row.owner_name,
  };
}

function fetchPixelDto(db, x, y) {
  const row = db
    .prepare(
      `SELECT p.x, p.y, p.color, p.shields, p.owner_id, u.username AS owner_name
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
 * 绘制像素。规则：
 *  - 空像素：花 PAINT_COST 积分落笔，归你，护盾 0。
 *  - 已经是目标颜色：不扣分、无变化（noop）。
 *  - 别人的像素且有护盾：花 PAINT_COST 积分击破 1 层护盾，颜色不变（blocked）。
 *  - 自己的像素：花 PAINT_COST 积分改色，护盾保留。
 *  - 别人的无护盾像素：花 PAINT_COST 积分覆盖，像素归你（原护盾本来就是 0）。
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

    // 同色：不扣分、不改归属（也避免误触打掉别人的护盾）
    if (existing && existing.color === color) {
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

    let type;
    let shields;
    let tookOver = false;
    if (!existing) {
      type = 'placed';
      shields = 0;
    } else if (existing.owner_id !== userId && existing.shields > 0) {
      type = 'blocked';
      shields = existing.shields - 1;
    } else if (existing.owner_id !== userId) {
      type = 'painted';
      shields = 0;
      tookOver = true;
    } else {
      type = 'painted';
      shields = existing.shields;
    }

    const rev = bumpRev(db);
    const cx = Math.floor(x / G.CHUNK_SIZE);
    const cy = Math.floor(y / G.CHUNK_SIZE);

    if (type === 'placed') {
      db.prepare(
        'INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, updated_at, rev) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'
      ).run(x, y, cx, cy, color, userId, 0, now, rev);
    } else if (type === 'blocked') {
      db.prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?').run(
        shields,
        now,
        rev,
        x,
        y
      );
    } else {
      db.prepare(
        'UPDATE pixels SET color = ?, owner_id = ?, shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?'
      ).run(color, userId, shields, now, rev, x, y);
    }

    savePoints(db, user);

    // 任务统计：落笔次数、占领、破盾、用过的颜色
    const stats = loadStats(db, userId);
    stats.paint_total += 1;
    if (type === 'placed') stats.placed += 1;
    else if (type === 'painted') stats.painted += 1;
    if (type === 'blocked') stats.broke += 1;
    if (tookOver) stats.taken += 1;
    if (type === 'placed' || type === 'painted') {
      stats.color_mask = (Number(stats.color_mask) || 0) | (1 << color);
    }
    saveStats(db, stats, now);

    const daily = loadDaily(db, userId, dayKey(now));
    daily.paint += 1;
    if (type === 'blocked') daily.broke += 1;
    if (tookOver) daily.taken += 1;
    saveDaily(db, daily);

    return {
      type,
      charged: G.PAINT_COST,
      tookOver,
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
    const shields = existing.shields + 1;
    const rev = bumpRev(db);
    db.prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?').run(
      shields,
      now,
      rev,
      x,
      y
    );
    savePoints(db, user);

    // 任务统计：累计/今日护盾层数
    const stats = loadStats(db, userId);
    stats.shields_added += 1;
    saveStats(db, stats, now);
    const daily = loadDaily(db, userId, dayKey(now));
    daily.shields += 1;
    saveDaily(db, daily);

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

// ---------------------------------------------------------------------------
// 区块查询（前端只拉取视野内非空区块，天然支持稀疏的亿级画布）
// ---------------------------------------------------------------------------

function getChunkMeta(db, x1, y1, x2, y2) {
  const cx1 = Math.floor(x1 / G.CHUNK_SIZE);
  const cy1 = Math.floor(y1 / G.CHUNK_SIZE);
  const cx2 = Math.floor(x2 / G.CHUNK_SIZE);
  const cy2 = Math.floor(y2 / G.CHUNK_SIZE);
  const limit = G.MAX_CHUNK_META + 1;
  const rows = db
    .prepare(
      `SELECT cx, cy, MAX(rev) AS rev FROM pixels
       WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?
       GROUP BY cx, cy ORDER BY cx, cy LIMIT ?`
    )
    .all(cx1, cx2, cy1, cy2, limit);
  const truncated = rows.length > G.MAX_CHUNK_META;
  const list = truncated ? rows.slice(0, G.MAX_CHUNK_META) : rows;
  return {
    chunks: list.map((r) => [r.cx, r.cy, r.rev]),
    truncated,
  };
}

function getChunkData(db, keys) {
  if (!Array.isArray(keys)) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
  if (keys.length > G.MAX_CHUNK_KEYS) {
    throw new HttpError(400, 'TOO_MANY_KEYS', `一次最多请求 ${G.MAX_CHUNK_KEYS} 个区块`);
  }
  const out = {};
  const stmt = db.prepare(
    `SELECT p.x, p.y, p.color, p.shields, p.owner_id, p.rev, u.username AS owner_name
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
      return [
        r.x - cx * G.CHUNK_SIZE,
        r.y - cy * G.CHUNK_SIZE,
        r.color,
        r.shields,
        r.owner_id,
        r.owner_name,
      ];
    });
    out[`${cx},${cy}`] = { rev: maxRev, pixels };
  }
  return { chunks: out };
}

/**
 * 一次请求返回「视野内区块 meta + 客户端缺少或过期的区块数据」。
 * have 为 { "cx,cy": rev }：客户端已有的区块版本；命中相同 rev 的区块不再下发像素。
 * 过期区块按距离视野中心由近到远取前 MAX_CHUNK_KEYS 个，减少穿透隧道的往返次数。
 */
function syncView(db, { x1, y1, x2, y2, cx, cy, have }) {
  const metaRes = getChunkMeta(db, x1, y1, x2, y2);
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
  };
}

module.exports = {
  getMeta,
  getMe,
  paintPixel,
  protectPixel,
  getChunkMeta,
  getChunkData,
  syncView,
  listTasks,
  claimTask,
  publicUser,
  pointsState,
  accruePoints,
};
