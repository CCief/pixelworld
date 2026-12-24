# PixelWorld · 亿万像素画布

一张 **100,000,000 × 100,000,000** 的公共像素画布（坐标 `0 ~ 99,999,999`，共 16 种颜色）。
不登录也能围观；点一下「临时注册」就能靠积分控制任意像素，还能给像素叠加护盾来抵挡别人的修改。

- **当前架构：全云端** —— 前端静态页面 + 后端接口 + 数据库都在 Cloudflare，免费额度内运行，**不需要开着自己的电脑**，全球玩家就近访问边缘节点。
- **账号模型：全部是临时账号** —— 没有密码、没有邮箱、没有登录接口；可选昵称，留空随机生成 `游客xxxxx`；临时账号 **永久有效、不会过期**。
- **两个前端入口，同一份数据**（都调用同一个后端）：
  - **Cloudflare Pages（推荐，前后端同源）**：<https://pixelworld-canvas.pages.dev/>
  - **GitHub Pages 前端**：<https://ccief.github.io/pixelworld/>（跨域调用同一个后端，已验证 CORS）
  - 源码仓库：<https://github.com/CCief/pixelworld>

```
玩家浏览器
   ├─ 打开页面 ──▶ Cloudflare Pages（web/ 静态文件） 或 GitHub Pages（web/ 静态文件）
   └─ 读写数据 ──▶ Pages Functions：functions/api/[[path]].js（/api/*）
                        │  D1 绑定 env.DB
                        ▼
                   Cloudflare D1 数据库 pixelworld-db（APAC）：users / sessions / pixels / kv
```

> **为什么从「本机 + 免费隧道」迁走了**：免费内网穿透（tunnelmole 等）每次请求约 1.3~2 秒、域名会被服务端悄悄回收（实测撑约 2 小时）、而且后端电脑关机就全站不可用——只适合临时演示，不适合朋友和全球玩家长期玩。迁移前本机的数据已完整导入 D1（7 个账号、169 个像素、2 个会话），`data/pixelworld.db` 仍保留作本地快照。

---

## 数据存在哪？

| 内容 | 存放位置 | 说明 |
| --- | --- | --- |
| 账号、积分、像素、护盾、会话令牌 | **Cloudflare D1** 数据库 `pixelworld-db`（表 `users` / `sessions` / `pixels` / `kv`；`_guard` 仅用于写入并发保护） | 免费额度：每天 500 万行读、10 万行写、5GB 存储；`rev` 记录在 `kv` |
| 当前临时账号的登录凭据 | 浏览器 `localStorage["pw_token"]` | 刷新/重开浏览器自动恢复；清缓存、换设备或退出后无法找回（没有密码） |
| 后端地址（可选覆盖） | `web/config.js` 的 `window.PIXELWORLD_API_BASE`，或浏览器 `localStorage["pw_api_base"]` | 当前指向 `https://pixelworld-canvas.pages.dev`（末尾不要加斜杠） |
| 静态页面（HTML/CSS/JS） | Cloudflare Pages（`web/`）+ GitHub Pages（`web/`） | 只有代码，无玩家数据 |
| 迁移前本机快照（只读） | `data/pixelworld.db`（已 `.gitignore`） | 本地 Node 模式（`npm start`）仍然用它；不再对外提供服务 |

**备份 / 导出 D1 数据**（随时可做，输出一个 SQL 文件）：

```bash
npx wrangler d1 export pixelworld-db --remote --output backup.sql
```

---

## 玩法规则（数值在 `functions/_lib/config.js` 和 `server/config.js`，两边保持一致）

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 画布 | 1 亿 × 1 亿 | 稀疏存储（64×64 区块），只保存被涂过的像素 |
| 颜色 | 16 种 | `COLORS` |
| 临时账号 | 永久有效 | 昵称 2~16 位中文/字母/数字/下划线/短横线；留空随机；无密码无邮箱 |
| 初始积分 | 20 | 每次临时注册都送 |
| 积分恢复 | 每 15 秒 +1，上限 100 | 离线时间也会累积，到上限为止 |
| 绘制 / 改色 | 1 积分 / 次 | 颜色和当前一样时不扣分 |
| 占领 | — | 覆盖别人**没有护盾**的像素后，该像素归你 |
| 加护盾 | 1 积分 / 层 | 只能给自己的已有像素加，可无限叠加；自己改色时护盾保留 |
| 护盾阻挡 | 1 层挡 1 次 | 别人改带护盾的像素：消耗对方 1 积分 + 该像素 1 层护盾，**颜色不变**；护盾耗尽才能覆盖 |
| 退出账号 | 需二次确认 | 退出即丢弃浏览器里的凭据，之后无法再登录这个临时账号 |

---

## 日常维护（Cloudflare）

本机已用 `wrangler login` 登录账号 `cciefx@gmail.com`（账号 ID `664d057242de2ddf14f64e905ae09e6a`）；配置在 `wrangler.toml`（项目名 `pixelworld-canvas`，输出目录 `web/`，D1 绑定 `DB` → `pixelworld-db`）。

| 想做什么 | 命令 |
| --- | --- |
| 改了前端或 `functions/` 后发布 | `npm run deploy`（= `wrangler pages deploy`，自动打包 `web/` + `functions/` + D1 绑定） |
| 本地模拟 Cloudflare 环境（含本地 D1） | `npx wrangler d1 execute pixelworld-db --local --file=cloudflare/schema.sql` 然后 `npm run cf:dev`（默认 8788 端口） |
| 查看线上数据 | `npx wrangler d1 execute pixelworld-db --remote --command "SELECT COUNT(*) FROM pixels"` |
| 查看线上表结构 | 见 `cloudflare/schema.sql` |
| 把本机 `data/pixelworld.db` 全量同步到 D1 | `npm run seed` 生成 `cloudflare/seed.sql`，再 `npx wrangler d1 execute pixelworld-db --remote --file=cloudflare/seed.sql`（⚠️ 会先 `DELETE` 三张表再写入，是覆盖操作，先导出备份） |
| 重新登录 Cloudflare | `npx wrangler login` |
| 改账号/换浏览器登录 Cloudflare | `npx wrangler logout` |

### 上线流程（一次性，已做完）

1. `wrangler d1 create pixelworld-db` 创建 D1，把 `database_id` 写进 `wrangler.toml`。
2. `wrangler d1 execute pixelworld-db --remote --file=cloudflare/schema.sql` 建表。
3. `npm run seed` + `wrangler d1 execute pixelworld-db --remote --file=cloudflare/seed.sql` 导入本机旧数据。
4. `wrangler pages project create pixelworld-canvas --production-branch main`。
5. `npm run deploy` 发布；`web/config.js` 指向 `https://pixelworld-canvas.pages.dev`，之后 push 到 GitHub 时 `.github/workflows/pages.yml` 会同步更新 GitHub Pages 那份前端。

> 注意：直接打开 Pages/GitHub Pages 并不会自动把新的 `functions/` 代码发上去（GitHub Actions 只发布 `web/` 静态文件）；改后端要手动跑一次 `npm run deploy`。

### D1 写入并发保护（实现细节）

D1 没有交互式事务，所以绘制/加护盾采用「乐观并发 + `_guard` 断言」：
读出 `users`（积分、last_regen）、`pixels`（rev）、`kv`（全局 rev）快照 → 在内存算结果 → 发一个 `db.batch`：先 `INSERT INTO _guard ... CHECK(ok=1)` 断言三者没被别人改过，再写三张表；断言失败整个 batch 回滚，几十毫秒退避后重试（最多 25 次）。积分永远不会变负或重复花掉。

---

## 本地模式（可选，不依赖 Cloudflare）

要求 **Node.js >= 22.5**（自带 `node:sqlite`，零 npm 依赖；仅 `wrangler` 是 devDependency）。

```bash
npm start            # http://localhost:8787 ，读写 data/pixelworld.db
npm run dev          # 改服务端代码自动重启
npm test             # 73 项 API 冒烟测试（自动起 Node 后端起随机端口 + 临时库）
```

打开 `http://localhost:8787` 时前端会自动走同源后端（忽略 `config.js` 里的云端地址），所以本地调试不会污染线上数据。

### 测试

| 命令 | 说明 |
| --- | --- |
| `npm test` | 对本地 Node 后端跑 73 项 API 测试 |
| `SMOKE_BASE=https://pixelworld-canvas.pages.dev node tests/smoke.mjs` | 对任何已启动的部署（本地 `npm run cf:dev` 或线上）跑同一套 API 测试（会建测试账号，别对生产频繁跑） |
| `SMOKE_BASE=http://127.0.0.1:8788 node tests/cloud-concurrency.mjs` | 并发写测试：同一账号 30 个并发落笔应恰好 20 个成功、10 个 402、余额 0；双账号抢同一格；64 区块 key 等 |

---

## 临时账号说明

- **注册**：`POST /api/register {username?}`，唯一入口；`username` 可省略或留空 → 随机 `游客` + 5 位十六进制；填昵称则校验 2~16 位、全局唯一（不区分大小写）。
- **自动登录**：注册返回的令牌存在浏览器 `localStorage`，刷新/重开浏览器自动继续；库里只存令牌的 SHA-256。
- **不会过期**：`TEMP_TTL_MS = 0`，不检查到期时间。
- **退出**：没密码，退出 = 永久失去这个临时账号（前端二次确认）。
- **旧版数据库**：本地 Node 版仍保留对旧结构的启动检查（无数据自动重建；有数据则报错要求手动处理）。

---

## 目录结构

```
web/                     ★ 纯静态前端（Cloudflare Pages 与 GitHub Pages 的站点根目录）
  index.html / style.css / app.js / config.js / favicon.svg
functions/               ★ Cloudflare Pages Functions 后端（生产环境跑这个）
  api/[[path]].js        路由入口：/api/*（与 server/index.js 的路由、返回格式一致）
  _lib/config.js         数值 / 调色板
  _lib/game.js           D1 版核心逻辑（积分、绘制/护盾/占领、区块查询、_guard 并发重试）
  _lib/auth.js           SHA-256 令牌哈希、会话
  _lib/errors.js         HttpError
server/                  本地 Node 后端（功能等价，可用 npm start 离线/局域网玩）
  index.js / game.js / auth.js / db.js / config.js / errors.js
cloudflare/schema.sql    D1 建表语句（含 _guard）
scripts/make-d1-seed.cjs 把 data/pixelworld.db 导出成 D1 种子 SQL（输出 cloudflare/seed.sql，已 gitignore）
wrangler.toml            Cloudflare Pages 项目 + D1 绑定配置
tests/smoke.mjs          API 冒烟测试
tests/cloud-concurrency.mjs 并发/边界测试
.github/workflows/pages.yml  push 时自动发布 web/ 到 GitHub Pages
data/                    本地 Node 模式与迁移前快照（已 .gitignore）
```

### API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 `{ok:true,time}` |
| GET | `/api/meta` | 世界参数、调色板、经济数值（`tempTtlMs: 0` 表示账号永不过期） |
| POST | `/api/register` | `{username?}` → 创建临时账号，返回 `{token, user}`（唯一注册入口） |
| POST | `/api/logout` | 注销当前令牌 |
| GET | `/api/me` | 当前临时账号、积分、下一点倒计时、像素/护盾统计（`expiresAt: null`） |
| POST | `/api/paint` | `{x, y, color}`，需令牌；返回 `placed / painted / blocked / noop` |
| POST | `/api/protect` | `{x, y}`，需令牌；给自己的像素 +1 层护盾 |
| POST | `/api/sync` | 一次请求完成同步：`{x1,y1,x2,y2,cx,cy,have?}` → 视野区块 meta + 缺失/过期区块像素；`bootstrap:true` 时同时返回 `meta`、`user`（带令牌时） |
| GET | `/api/chunks/meta?x1&y1&x2&y2` | 视野内非空区块及版本号（兼容保留） |
| GET | `/api/chunks/data?keys=cx,cy;cx,cy` | 区块像素数据（兼容保留） |

读接口全部公开；写操作与 `/api/me` 需要 `Authorization: Bearer <token>`。旧的 `/api/login`、`/api/guest` 已移除（404）。CORS 放开（`Access-Control-Allow-Origin: *`），所以 GitHub Pages 前端也能直接调用 Pages 后端。

### 前端同步策略

- **首屏一次请求**：`/api/sync` + `bootstrap:true` 一次返回账号、世界参数和当前视野像素。
- **乐观更新**：点击绘制/加护盾先在本地落色、扣分并重绘，界面立即响应；后端确认后校正，失败回滚并提示。
- **轮询合并 + 写入优先**：每 4 秒只发 1 个 `/api/sync`，有未完成写入时暂停轮询；积分恢复倒计时在本地推进。

---

## 已知限制与安全提示

- **中国大陆直连 Cloudflare** 可能出现 SSL 握手很慢/超时（本机实测直连握手 4~15 秒甚至超时；走代理时一次 API 往返约 0.5 秒）；海外玩家与有代理的玩家体验很好。如果以后要照顾没有代理的国内朋友，可以加一台香港/新加坡的轻量服务器做中转，或把后端迁到 VPS（代码现成，`npm start` 即可）。
- **Cloudflare 免费额度**：Pages Functions 10 万次请求/天，D1 500 万行读/天、10 万行写/天。当前玩法（4 秒一次 sync、每次 1~3 行读）几十人同时在线没问题；人多了需要加大轮询间隔或上付费计划。
- **无限临时注册送 20 分** 公开后可能被脚本刷初始积分；目前限流是每个 Worker 实例内存桶（每 IP 每小时 60 次注册、写像素突发 90 次/每秒 3 次），实例重启会清零，属于「够用但不严谨」。可把 `START_POINTS` 改 `0`，或后续加验证码/邀请码/任务奖励。
- 没有密码意味着**无法跨设备找回账号**；清缓存/退出即丢失。
- 目前是 4 秒轮询同步，不是 WebSocket 实时推送。
- 尚未实现：每日签到/任务、WebSocket、举报/管理员、画布导出图片、Canvas 大图分享。
