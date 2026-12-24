// D1 版游戏逻辑（与 server/game.js 行为一致）。
//
// D1 没有交互式事务，所以写操作采用「乐观并发 + _guard 断言」：
//   1. 一次 batch 读出 用户 / 像素 / 全局 rev 的快照；
//   2. 在内存里算出结果；
//   3. 再发一个 batch：先用 INSERT INTO _guard 做条件断言（不满足就让 CHECK 约束报错、整个 batch 回滚），
//      然后才写 users / pixels / kv。断言失败就重新读取并重试。

import { G } from './config.js';
import { HttpError } from './errors.js';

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
    // 没有密码 = 临时账号（凭据只在本浏览器）；有密码 = 正式账号（任意设备可登录）
    isTemp: !user.password_hash,
    createdAt: user.created_at,
    expiresAt: null, // 永久有效
    ...pointsState(user, now),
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
    tempTtlMs: G.TEMP_TTL_MS,
    maxChunkKeys: G.MAX_CHUNK_KEYS,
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

function emptyDaily(userId, day) {
  return { user_id: userId, day, paint: 0, shields: 0, taken: 0, broke: 0 };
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

function buildTaskList(user, stats, daily, claims, now, day) {
  const claimedDay = new Set((claims || []).filter((c) => c.day === day).map((c) => c.task_id));
  const claimedOnce = new Set((claims || []).filter((c) => c.day === '').map((c) => c.task_id));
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

async function readTaskState(db, userId, day) {
  const [u, st, dl, cl] = await db.batch([
    db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
    db.prepare('SELECT * FROM user_stats WHERE user_id = ?').bind(userId),
    db.prepare('SELECT * FROM user_daily WHERE user_id = ? AND day = ?').bind(userId, day),
    db.prepare("SELECT task_id, day FROM task_claims WHERE user_id = ? AND day IN ('', ?)").bind(userId, day),
  ]);
  return {
    user: (u.results || [])[0] || null,
    stats: (st.results || [])[0] || emptyStats(userId),
    daily: (dl.results || [])[0] || emptyDaily(userId, day),
    claims: cl.results || [],
  };
}

function statsStmt(db, stats, now) {
  return db
    .prepare(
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
    )
    .bind(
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

function dailyStmt(db, daily) {
  return db
    .prepare(
      `INSERT INTO user_daily(user_id, day, paint, shields, taken, broke)
       VALUES(?, ?, ?, ?, ?, ?)
       ON CONFLICT(user_id, day) DO UPDATE SET
         paint = excluded.paint,
         shields = excluded.shields,
         taken = excluded.taken,
         broke = excluded.broke`
    )
    .bind(daily.user_id, daily.day, daily.paint, daily.shields, daily.taken, daily.broke);
}

export async function listTasks(db, userId, now = Date.now()) {
  const day = dayKey(now);
  const state = await readTaskState(db, userId, day);
  if (!state.user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
  return buildTaskList(state.user, state.stats, state.daily, state.claims, now, day);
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
  const def = typeof taskId === 'string' ? TASK_MAP.get(taskId) : null;
  if (!def) throw new HttpError(404, 'TASK_NOT_FOUND', '任务不存在');

  let lastErr = null;
  for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt++) {
    const now = Date.now();
    const dayNow = dayKey(now);
    const claimDay = def.category === 'daily' ? dayNow : '';
    const { user, stats, daily, claims } = await readTaskState(db, userId, dayNow);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);

    if ((claims || []).some((c) => c.task_id === def.id && c.day === claimDay)) {
      throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');
    }
    const raw = metricValue(def.metric, stats, daily);
    if (raw < def.target) throw new HttpError(400, 'TASK_NOT_DONE', '任务还没完成，继续加油');
    if (user.points >= G.POINT_CAP) {
      throw new HttpError(400, 'POINTS_FULL', `积分已达上限 ${G.POINT_CAP}，先花掉一些再领取吧`);
    }

    const before = user.points;
    const after = Math.min(G.POINT_CAP, before + def.reward);
    const gained = after - before;
    user.points = after;
    if (after >= G.POINT_CAP) user.last_regen = now;

    try {
      await db.batch([
        claimGuardStatement(db, { userId, expPoints, expLast, taskId: def.id, day: claimDay }),
        db
          .prepare('INSERT INTO task_claims(user_id, task_id, day, reward, claimed_at) VALUES(?, ?, ?, ?, ?)')
          .bind(userId, def.id, claimDay, gained, now),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
      ]);
    } catch (err) {
      lastErr = err;
      // 并发下被别人先领了 → 直接按已领取处理；否则是积分/状态被并发修改，重试
      const claimed = await db
        .prepare('SELECT 1 AS x FROM task_claims WHERE user_id = ? AND task_id = ? AND day = ?')
        .bind(userId, def.id, claimDay)
        .first();
      if (claimed) throw new HttpError(409, 'ALREADY_CLAIMED', '这个奖励已经领取过了');
      await conflictPause(attempt);
      continue;
    }

    const list = await listTasks(db, userId, now);
    return {
      task: list.tasks.find((t) => t.id === def.id),
      reward: def.reward,
      gained,
      capped: gained < def.reward,
      ...pointsState(user, now),
      list,
    };
  }
  console.error('[claim] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

const WRITE_ATTEMPTS = 25;

function conflictPause(attempt) {
  const ms = 4 + Math.random() * 12 + Math.min(attempt, 8) * 3;
  return new Promise((resolve) => setTimeout(resolve, ms));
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
        .bind(userId)
    );
    const results = await db.batch(stmts);
    if (accrued && results[0].meta.changes !== 1) {
      await conflictPause(attempt);
      continue;
    }
    const stats = (results[accrued ? 1 : 0].results || [])[0] || { pixels: 0, shields: 0 };
    return {
      ...publicUser(user, now),
      stats: { pixels: Number(stats.pixels) || 0, shields: Number(stats.shields) || 0 },
    };
  }
  throw new HttpError(503, 'BUSY', '服务器繁忙，请稍后再试');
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
        `SELECT p.x, p.y, p.color, p.shields, p.owner_id, p.rev, u.username AS owner_name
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
    rev: r.results && r.results[0] ? Number(r.results[0].v) : 0,
    stats: (st && st.results && st.results[0]) || emptyStats(userId),
    daily: (dl && dl.results && dl.results[0]) || emptyDaily(userId, day),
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
 * 绘制像素。规则与 server/game.js 完全一致：
 *  - 空像素：花 PAINT_COST 积分落笔，归你，护盾 0。
 *  - 已经是目标颜色：不扣分、无变化（noop）。
 *  - 别人的像素且有护盾：花 PAINT_COST 积分击破 1 层护盾，颜色不变（blocked）。
 *  - 自己的像素：花 PAINT_COST 积分改色，护盾保留。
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

    if (existing && existing.color === color) {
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
      return {
        type: 'noop',
        charged: 0,
        tookOver: false,
        pixel: {
          x,
          y,
          color: existing.color,
          shields: existing.shields,
          ownerId: existing.owner_id,
          ownerName: existing.owner_name,
        },
        chunkRev: await currentChunkRev(db, x, y),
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

    const newRev = rev + 1;
    const [cx, cy] = pixelsOfChunk(x, y);

    let pixelStmt;
    if (type === 'placed') {
      pixelStmt = db
        .prepare(
          'INSERT INTO pixels(x, y, cx, cy, color, owner_id, shields, updated_at, rev) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?)'
        )
        .bind(x, y, cx, cy, color, userId, 0, now, newRev);
    } else if (type === 'blocked') {
      pixelStmt = db
        .prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?')
        .bind(shields, now, newRev, x, y);
    } else {
      pixelStmt = db
        .prepare('UPDATE pixels SET color = ?, owner_id = ?, shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?')
        .bind(color, userId, shields, now, newRev, x, y);
    }

    // 任务统计：落笔次数、占领、破盾、用过的颜色
    stats.user_id = userId;
    stats.paint_total = (Number(stats.paint_total) || 0) + 1;
    if (type === 'placed') stats.placed = (Number(stats.placed) || 0) + 1;
    else if (type === 'painted') stats.painted = (Number(stats.painted) || 0) + 1;
    if (type === 'blocked') stats.broke = (Number(stats.broke) || 0) + 1;
    if (tookOver) stats.taken = (Number(stats.taken) || 0) + 1;
    if (type === 'placed' || type === 'painted') {
      stats.color_mask = (Number(stats.color_mask) || 0) | (1 << color);
    }
    daily.paint = (Number(daily.paint) || 0) + 1;
    if (type === 'blocked') daily.broke = (Number(daily.broke) || 0) + 1;
    if (tookOver) daily.taken = (Number(daily.taken) || 0) + 1;

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        statsStmt(db, stats, now),
        dailyStmt(db, daily),
        pixelStmt,
        db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(newRev)),
      ]);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue; // 断言失败（被别人抢先改过）→ 重新读取再试
    }

    return {
      type,
      charged: G.PAINT_COST,
      tookOver,
      pixel: {
        x,
        y,
        color: type === 'blocked' ? existing.color : color,
        shields,
        ownerId: type === 'blocked' ? existing.owner_id : userId,
        ownerName: type === 'blocked' ? existing.owner_name : user.username,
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
    const { user, pixel: existing, rev, stats, daily } = await readWriteState(db, userId, x, y, day);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);

    if (!existing) throw new HttpError(400, 'NOT_PAINTED', '这里还没有像素，先绘制一个再保护吧');
    if (existing.owner_id !== userId) throw new HttpError(403, 'NOT_OWNER', '只能给自己的像素加护盾');

    chargePoints(user, G.SHIELD_COST, now);
    const shields = existing.shields + 1;
    const newRev = rev + 1;

    // 任务统计：累计/今日护盾层数
    stats.user_id = userId;
    stats.shields_added = (Number(stats.shields_added) || 0) + 1;
    daily.shields = (Number(daily.shields) || 0) + 1;

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
        statsStmt(db, stats, now),
        dailyStmt(db, daily),
        db.prepare('UPDATE pixels SET shields = ?, updated_at = ?, rev = ? WHERE x = ? AND y = ?').bind(shields, now, newRev, x, y),
        db.prepare("UPDATE kv SET v = ? WHERE k = 'rev'").bind(String(newRev)),
      ]);
    } catch (err) {
      lastErr = err;
      await conflictPause(attempt);
      continue;
    }

    return {
      type: 'protected',
      charged: G.SHIELD_COST,
      tookOver: false,
      pixel: { x, y, color: existing.color, shields, ownerId: userId, ownerName: user.username },
      chunkRev: newRev,
      ...pointsState(user, now),
    };
  }
  console.error('[protect] retries exhausted:', lastErr && lastErr.message);
  throw new HttpError(503, 'BUSY', '操作冲突，请再试一次');
}

// ---------------------------------------------------------------------------
// 区块查询
// ---------------------------------------------------------------------------

export async function getChunkMeta(db, x1, y1, x2, y2) {
  const cx1 = Math.floor(x1 / G.CHUNK_SIZE);
  const cy1 = Math.floor(y1 / G.CHUNK_SIZE);
  const cx2 = Math.floor(x2 / G.CHUNK_SIZE);
  const cy2 = Math.floor(y2 / G.CHUNK_SIZE);
  const limit = G.MAX_CHUNK_META + 1;
  const { results } = await db
    .prepare(
      `SELECT cx, cy, MAX(rev) AS rev FROM pixels
       WHERE cx BETWEEN ? AND ? AND cy BETWEEN ? AND ?
       GROUP BY cx, cy ORDER BY cx, cy LIMIT ?`
    )
    .bind(cx1, cx2, cy1, cy2, limit)
    .all();
  const rows = results || [];
  const truncated = rows.length > G.MAX_CHUNK_META;
  const list = truncated ? rows.slice(0, G.MAX_CHUNK_META) : rows;
  return {
    chunks: list.map((r) => [Number(r.cx), Number(r.cy), Number(r.rev)]),
    truncated,
  };
}

export async function getChunkData(db, keys) {
  if (!Array.isArray(keys)) throw new HttpError(400, 'INVALID_KEYS', '区块参数格式错误');
  if (keys.length > G.MAX_CHUNK_KEYS) {
    throw new HttpError(400, 'TOO_MANY_KEYS', `一次最多请求 ${G.MAX_CHUNK_KEYS} 个区块`);
  }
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
          `SELECT p.cx, p.cy, p.x, p.y, p.color, p.shields, p.owner_id, p.rev, u.username AS owner_name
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
      bucket.pixels.push([
        Number(r.x) - cx * G.CHUNK_SIZE,
        Number(r.y) - cy * G.CHUNK_SIZE,
        Number(r.color),
        Number(r.shields),
        Number(r.owner_id),
        r.owner_name,
      ]);
    }
  }
  return { chunks: out };
}

export async function syncView(db, { x1, y1, x2, y2, cx, cy, have }) {
  const metaRes = await getChunkMeta(db, x1, y1, x2, y2);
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
  };
}
