# PixelWorld · 亿万像素画布

一张 **100,000,000 × 100,000,000** 的公共像素画布（坐标 `0 ~ 99,999,999`，共 16 种颜色）。
不登录也能围观；点一下「临时注册」就能靠积分控制任意像素，还能给像素叠加护盾来抵挡别人的修改。

- **部署方案：A（已按你的选择调整）** —— 前端静态页面放 **GitHub Pages**，后端跑在**你自己的电脑上**，通过内网穿透暴露一个 HTTPS 地址给前端调用。
- **账号模型：全部是临时账号** —— 没有密码、没有邮箱、没有正式账号，也没有登录接口；可选昵称，留空随机生成 `游客xxxxx`。临时账号 **永久有效、不会过期**。
- **数据全部在本地同一个文件夹** —— 账号、积分、像素、护盾、登录令牌全部存在后端本机的 `data/` 文件夹（SQLite `data/pixelworld.db`，零 npm 依赖；运行时生成的 `-wal`/`-shm` 也在同一文件夹）；备份或迁移时只复制整个 `data/` 文件夹即可。GitHub 上只放静态前端代码，不放任何用户数据。

> **当前在线地址（2026-12-23 部署）**
> 前端：<https://ccief.github.io/pixelworld/> · 仓库：<https://github.com/CCief/pixelworld>
> 后端：本机 `http://127.0.0.1:8787`，经 tunnelmole 临时隧道暴露（地址见 `web/config.js`）。
> 注意：这是临时隧道，电脑关机 / 进程关闭 / 隧道重启换域名后，Pages 仍能打开但会提示连不上后端；换域名后把新地址填回 `web/config.js` 再 push 即可（见下文）。

---

## 数据存在哪？

| 内容 | 存放位置 | 说明 |
| --- | --- | --- |
| 账号、积分、像素、护盾、会话令牌 | 后端 `data/pixelworld.db`（同一文件夹内的 `data/`） | SQLite（WAL 模式）；运行时的 `pixelworld.db-wal` / `pixelworld.db-shm` 也在 `data/`；备份整个 `data/` 文件夹即可 |
| 当前临时账号的登录凭据 | 浏览器 `localStorage["pw_token"]` | 刷新/重开浏览器自动恢复；清缓存、换设备或退出后无法找回（没有密码） |
| 后端地址设置（可选） | 浏览器 `localStorage["pw_api_base"]` 或 `web/config.js` | GitHub Pages 前端通过它找到你的后端 |
| 静态页面（HTML/CSS/JS） | GitHub Pages 或本机 `web/` | 只有代码，没有任何玩家数据 |

> **所有业务数据只写一个目录：`<项目>/data/`**（可用环境变量 `DATA_DIR` 改到别处）。这个目录里除了 `pixelworld.db*` 不会有其他东西，打包备份/换电脑时复制它即可。

---

## 玩法规则（数值都在 `server/config.js` 里可改）

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 画布 | 1 亿 × 1 亿 | 稀疏存储（64×64 区块），只保存被涂过的像素 |
| 颜色 | 16 种 | `server/config.js` → `COLORS` |
| 临时账号 | 永久有效 | 昵称 2~16 位中文/字母/数字/下划线/短横线；留空随机；无密码无邮箱；不会过期 |
| 初始积分 | 20 | 每次临时注册都送 |
| 积分恢复 | 每 15 秒 +1，上限 100 | 离线时间也会累积，到上限为止 |
| 绘制 / 改色 | 1 积分 / 次 | 颜色和当前一样时不扣分 |
| 占领 | — | 覆盖别人**没有护盾**的像素后，该像素归你 |
| 加护盾 | 1 积分 / 层 | 只能给自己的已有像素加，可无限叠加；自己改色时护盾保留 |
| 护盾阻挡 | 1 层挡 1 次 | 别人改带护盾的像素：消耗对方 1 积分 + 该像素 1 层护盾，**颜色不变**；护盾耗尽才能覆盖 |
| 退出账号 | 需二次确认 | 退出即丢弃浏览器里的凭据，之后无法再登录这个临时账号 |

> 一句话理解护盾：「兑换几次，就保护几次」。例如花 3 积分叠 3 层护盾，可以挡下 3 次别人的修改尝试。

---

## 本地先跑起来

要求：**Node.js >= 22.5**（当前环境 v22.23 已自带 SQLite，不需要 `npm install`）。

```bash
npm start
# 打开 http://localhost:8787
```

- `npm run dev`：改服务端代码自动重启
- `npm test`：70 项 API 冒烟测试（另起随机端口和临时数据库，不碰正式数据）

---

## 方案 A：GitHub Pages 前端 + 本机后端（当前采用）

```
玩家浏览器 ──打开──▶ https://<你>.github.io/<仓库>/   （GitHub Pages，只有静态 web/）
       │
       └── fetch(HTTPS) ──▶ https://<内网穿透域名> ──▶ 你电脑上的 server（127.0.0.1:8787）
                                                       └─ data/pixelworld.db（所有数据）
```

### 最省事：一条命令上线

```bash
npm run online
```

`scripts/online.cjs` 会替你完成：检查/启动本机后端（带 `TRUST_PROXY=1`，数据仍只写本机 `data/pixelworld.db`）→ 用 **tunnelmole** 建一条公网 HTTPS 隧道 → 把新地址写入 `web/config.js` 并自动 commit + push（GitHub Pages 约 1 分钟重新部署）→ 打印 Pages 地址并保持运行。
按 `Ctrl+C` 停止后公网访问断开，但本地数据和 Pages 页面都还在；下次再运行 `npm run online` 即可（隧道域名变了会自动更新并推送）。
免费临时隧道不保证长期稳定与带宽；要固定域名请用 cloudflared named tunnel / frp / cpolar 等持久方案，把固定地址填进 `web/config.js`。

### 手动步骤（原理）

```
玩家浏览器 ──打开──▶ https://ccief.github.io/pixelworld/   （GitHub Pages，只有静态 web/）
       │
       └── fetch(HTTPS) ──▶ https://<内网穿透域名> ──▶ 你电脑上的 server（127.0.0.1:8787）
                                                       └─ data/pixelworld.db（所有数据）
```

1. **推送仓库到 GitHub**（`main` 分支）。仓库已带 `.github/workflows/pages.yml`。
2. 仓库 **Settings → Pages → Source** 选 **GitHub Actions**。之后每次 push 会把 `web/` 发布出来。
3. **在你自己电脑上启动后端**：
   ```bash
   TRUST_PROXY=1 npm start    # 监听 8787，数据写入 data/pixelworld.db
   ```
4. **用内网穿透把 8787 暴露成 HTTPS 地址**（Pages 是 https，后端也必须是 https，否则会被浏览器当作混合内容拦截）：
   ```bash
   npx --yes tunnelmole 8787
   # 或 cloudflared tunnel --url http://localhost:8787 / cpolar http 8787 / frp ...
   ```
   记下穿透工具给出的 `https://xxxx` 地址。**数据仍然只存在你电脑的 `data/pixelworld.db`，穿透只是转发请求。**
   `TRUST_PROXY=1` 会依次信任 `X-Forwarded-For`、`Cf-Connecting-IP`、`X-Real-IP` 作为客户端 IP，让限流按真实访客计算；若穿透不传这些头，则退回为按来源地址（所有访客共用本机桶）。
5. **把后端地址告诉前端**（二选一）：
   - 改 `web/config.js` 再 push（对所有访客生效，推荐）：
     ```js
     window.PIXELWORLD_API_BASE = "https://你的穿透域名";
     ```
   - 或打开页面右下角 `?` → 「后端服务器设置」填写（只保存在当前浏览器 localStorage，适合先临时试）。
6. 打开 `https://<你的GitHub用户名>.github.io/<仓库名>/`，点「临时注册」即可开玩。

说明：
- `config.js` 留空且浏览器里也没保存地址时，页面不会白屏，而是显示红色横幅提示「无法连接后端服务」并引导你配置。
- 后端已开启 CORS（`Access-Control-Allow-Origin: *`，用 `Authorization: Bearer` 令牌，不依赖 Cookie）。
- 电脑关机 / 后端没开 / 穿透断了，Pages 页面依然能打开，但读取画布和注册都会失败（横幅提示）。这是数据放在本地的必然代价。

### 如果不想用 Pages（整站穿透）

直接 `npm start`，再用内网穿透暴露 8787，把穿透的 `https://xxxx` 地址直接发给朋友即可：前后端同源，`config.js` 保持留空即可，最省事。

---

## 临时账号说明

- **注册**：`POST /api/register {username?}`，`username` 可省略或留空 → 随机生成 `游客` + 5 位十六进制；填了昵称则校验 2~16 位、全局唯一（不区分大小写）。
- **自动登录**：注册返回的令牌存在浏览器 `localStorage`，刷新/重开浏览器后自动以该临时账号继续。
- **不会过期**：临时账号和登录凭据都永久有效（`server/config.js` → `TEMP_TTL_MS = 0`）；旧数据库里遗留的到期时间在启动时会自动归零，已有账号、像素与护盾保持不动。只要浏览器里还留着 `pw_token`，就能一直使用这个账号。
- **退出**：因为没密码，退出 = 永久失去这个临时账号（前端会二次确认）；想继续玩只能重新临时注册。
- **旧版数据库**：如果 `data/pixelworld.db` 是旧的「正式账号 + 密码」结构且**没有数据**，启动时会自动重建为新结构；如果里面已有账号数据，会报错并拒绝启动，请先备份再手动删除 `data/pixelworld.db*`。

---

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PORT` | `8787` | 监听端口，`0` 表示随机端口（测试用） |
| `HOST` | `0.0.0.0` | 监听地址；只允许本机访问可设 `127.0.0.1` |
| `DATA_DIR` | `./data` | SQLite 数据目录（`pixelworld.db`） |
| `TRUST_PROXY` | 关闭 | 设为 `1` 时信任 `X-Forwarded-For` / `X-Real-IP` 作为限流 IP |

---

## 目录结构

```
server/
  index.js      HTTP 服务：API 路由、静态托管、限流、CORS
  game.js       积分结算、绘制/护盾/占领逻辑、区块查询
  auth.js       临时账号会话令牌（库里只存令牌哈希）
  db.js         node:sqlite 建表、事务、旧结构升级检查
  config.js     ★ 经济数值 / 调色板 / 账号设置（TEMP_TTL_MS = 0 永不过期）
  errors.js     HttpError
scripts/
  online.cjs    一键上线：启动后端 + tunnelmole 隧道 + 同步 web/config.js 并 push
web/            ★ 纯静态前端（GitHub Pages 站点根目录）
  index.html / style.css / app.js / config.js / favicon.svg
data/           运行时生成（已 .gitignore），所有业务数据都在这里
tests/
  smoke.mjs     API 冒烟测试（npm test）
.github/workflows/pages.yml   push 时自动发布 web/ 到 GitHub Pages
```

### API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/meta` | 世界参数、调色板、经济数值（`tempTtlMs: 0` 表示账号永不过期） |
| POST | `/api/register` | `{username?}` → 创建临时账号，返回 `{token, user}`（唯一注册入口） |
| POST | `/api/logout` | 注销当前令牌（前端有二次确认） |
| GET | `/api/me` | 当前临时账号、积分、下一点倒计时、像素/护盾统计（`expiresAt: null` 表示不过期） |
| POST | `/api/paint` | `{x, y, color}`，需令牌；返回 `placed / painted / blocked / noop` |
| POST | `/api/protect` | `{x, y}`，需令牌；给自己的像素 +1 层护盾 |
| POST | `/api/sync` | 一次请求完成同步：`{x1,y1,x2,y2,cx,cy,have?}` → 视野区块 meta + 缺失/过期区块像素；`bootstrap:true` 时同时返回 `meta`、`user`（带令牌时） |
| GET | `/api/chunks/meta?x1&y1&x2&y2` | 视野内非空区块及版本号（兼容保留；前端已改用 `/api/sync`） |
| GET | `/api/chunks/data?keys=cx,cy;cx,cy` | 区块像素数据（本地坐标 + 归属 + 护盾，兼容保留） |

读接口全部公开；写操作与 `/api/me` 需要 `Authorization: Bearer <token>`。已移除旧的 `/api/login` 与 `/api/guest`（均返回 404）。

### 延迟优化说明（针对免费内网穿透每请求约 1.7 秒）

免费 tunnelmole 服务端在海外，且对请求串行转发，每次公网 API 往返约 **1.6~2.2 秒**（本机直连仅 ~2 毫秒）。前端因此做了三项优化：

- **首屏一次请求**：`/api/sync` + `bootstrap:true` 一次返回账号、世界参数和当前视野像素（原来要串行 3~4 次请求，现在 1 次）。
- **乐观更新**：点击绘制/加护盾后先在本地落色、扣分并重绘，界面 **< 50 毫秒** 响应；后端确认后再用权威像素/积分校正，失败自动回滚并提示。
- **轮询合并 + 写入优先**：每 4 秒只发 1 个 `/api/sync`（原来 meta + data 两个请求），有未完成写入时暂停轮询；积分恢复倒计时在本地推进，不再每 15 秒请求 `/api/me`。

---

## 已知限制与安全提示

- **临时注册 + 送 20 分** 对朋友小圈子很友好，但公开到互联网可能被脚本无限注册刷初始积分（目前限制每 IP 每小时 60 次注册）。可以把 `START_POINTS` 调成 `0`，或后续加验证码 / 邀请码 / 任务奖励。
- 没有密码意味着**无法跨设备、跨浏览器找回账号**；清缓存/退出即丢失。如果之后想「凭一个口令找回临时账号」，可以加一个可选恢复码。
- 限流是单进程内存桶（注册 / 写像素），重启会清零；单机小规模够用，SQLite 不适合大量并发写入。
- 公网务必走 HTTPS（Pages 本身是 HTTPS，穿透请选 https 地址）；纯 HTTP 下令牌和内容都是明文。
- 目前是 4 秒轮询同步，不是 WebSocket 实时推送；画布很大时依赖「只拉视野内非空区块」控制流量。
- 尚未实现：每日签到/任务等更多赚积分方式、WebSocket 推送、举报/管理员、画布导出图片。
