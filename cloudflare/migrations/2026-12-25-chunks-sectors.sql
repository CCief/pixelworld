-- 2026-12-25 线上 D1 增量迁移：
--   新增 chunks / sectors 两张画布索引表，并从 pixels 回填。
--   背景：旧版 /api/sync 每次轮询都要按 (cx, cy) 扫描视野内全部像素行（缩放到很远时一次可达数万行），
--   把 D1 免费版每天 500 万行读取额度打满，导致全部接口 HTTP 500。
--   迁移后在 Worker 内也能自动补建（ensureCanvasTables），这里是等价的纯 SQL 版本，可手工执行：
--     npx wrangler d1 execute pixelworld-db --remote --file=cloudflare/migrations/2026-12-25-chunks-sectors.sql

CREATE TABLE IF NOT EXISTS chunks (
  cx INTEGER NOT NULL,
  cy INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (cx, cy)
);

CREATE TABLE IF NOT EXISTS sectors (
  sx INTEGER NOT NULL,
  sy INTEGER NOT NULL,
  rev INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (sx, sy)
);

-- 回填：每个非空区块一行（取该区块内最大的像素 rev）
INSERT OR IGNORE INTO chunks(cx, cy, rev, updated_at)
SELECT cx, cy, MAX(rev), MAX(updated_at) FROM pixels GROUP BY cx, cy;

-- 回填：每 16×16 个区块（1024×1024 像素）一个扇区，取区块最大 rev
INSERT OR IGNORE INTO sectors(sx, sy, rev)
SELECT CAST(cx / 16 AS INTEGER), CAST(cy / 16 AS INTEGER), MAX(rev)
FROM chunks
GROUP BY CAST(cx / 16 AS INTEGER), CAST(cy / 16 AS INTEGER);

-- 标记「已建表并回填完成」：Worker 里的 ensureCanvasTables() 看到这个标记就不再重复回填
INSERT OR REPLACE INTO kv(k, v) VALUES('canvas_index', '1');
