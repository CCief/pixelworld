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

async function readWriteState(db, userId, x, y) {
  const [u, p, r] = await db.batch([
    db.prepare('SELECT * FROM users WHERE id = ?').bind(userId),
    db
      .prepare(
        `SELECT p.x, p.y, p.color, p.shields, p.owner_id, p.rev, u.username AS owner_name
         FROM pixels p JOIN users u ON u.id = p.owner_id
         WHERE p.x = ? AND p.y = ?`
      )
      .bind(x, y),
    db.prepare("SELECT v FROM kv WHERE k = 'rev'"),
  ]);
  return {
    user: (u.results || [])[0] || null,
    pixel: (p.results || [])[0] || null,
    rev: r.results && r.results[0] ? Number(r.results[0].v) : 0,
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
    const { user, pixel: existing, rev } = await readWriteState(db, userId, x, y);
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

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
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
    const { user, pixel: existing, rev } = await readWriteState(db, userId, x, y);
    if (!user) throw new HttpError(401, 'UNAUTHORIZED', '请先登录');
    const expPoints = user.points;
    const expLast = user.last_regen;
    accruePoints(user, now);

    if (!existing) throw new HttpError(400, 'NOT_PAINTED', '这里还没有像素，先绘制一个再保护吧');
    if (existing.owner_id !== userId) throw new HttpError(403, 'NOT_OWNER', '只能给自己的像素加护盾');

    chargePoints(user, G.SHIELD_COST, now);
    const shields = existing.shields + 1;
    const newRev = rev + 1;

    try {
      await db.batch([
        guardStatement(db, { userId, expPoints, expLast, x, y, existing, rev }),
        db.prepare('UPDATE users SET points = ?, last_regen = ? WHERE id = ?').bind(user.points, user.last_regen, userId),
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
