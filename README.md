# PixelWorld · 亿万像素画布

一张 **100,000,000 × 100,000,000** 的公共像素画布（坐标 `0 ~ 99,999,999`，共 32 种颜色：16 种纯色 + 16 种淡色）。
注册账号（昵称 + 密码）后，用积分控制任意像素、给像素叠加护盾/屏障/区域保护，还可以在商店买道具和画笔、用擦除工具把无保护像素擦掉换积分。
当前版本 `1.10.0`。

- **当前部署：本机 Node 后端 + SakuraFrp 内网穿透** —— 后端 `server/`（零依赖，SQLite 存于 `data/pixelworld.db`）监听 `127.0.0.1:32768`，SakuraFrp 隧道（合肥节点 `frp-end.com:20075`，已开「自动 HTTPS」）转发到该端口；**页面和接口同源**，一个地址全包：
  - **线上入口**：<https://frp-end.com:20075/>（自签证书，首次访问需点「高级 → 继续前往」）
  - 旧 GitHub Pages 前端 <https://ccief.github.io/pixelworld/> 会自动跳转到上面地址
  - 源码仓库：<https://github.com/CCief/pixelworld>
- **账号只有一种：昵称 + 密码（正式账号，永久有效）**；临时登录已删除。
- **保持在线前提**：你的电脑需开机、运行 `start-frp.cmd`（启动后端）且 SakuraFrp 客户端/服务在运行（隧道 `30282998` 已设为自动启动）。

```
玩家浏览器
   └─ https://frp-end.com:20075/  (SakuraFrp 节点 TLS 终止，自签或 nyat.app 证书)
        └─▶ 本机 Node 后端 127.0.0.1:32768（server/index.js，同源托管 web/ 与 /api/*）
               └─▶ SQLite：data/pixelworld.db
                   users / sessions / pixels / chunks / sectors / kv / user_stats / user_daily
                   / task_claims / user_regions / inventory / protections
```

---

## 本版（1.10.0）新内容：中 / 英文切换 + 单次绘画上限 30 万像素

| 改动 | 实现 |
| --- | --- |
| 英文语言 | 新增 `web/i18n.js`：页面右上角出现 **EN / 中文** 切换按钮（选择存 `localStorage.pw_lang`，也可用 `?lang=en` / `?lang=zh` 直接指定），`<html lang>` 同步更新。实现为显示层翻译：静态与动态 DOM 文本、`title` / `placeholder` / `aria-label` 由 MutationObserver 自动翻译并保留中文原文，切回中文即恢复；覆盖顶栏、画笔菜单、调色盘提示、检视器、任务栏、商店、登录注册、保护弹窗、确认框、toast、错误提示、玩法说明（英文版独立渲染）与画布提示文字。切语言时重渲染动态面板；服务端数据（颜色名、商品/成就/任务文案）通过字典与规则翻译 |
| 单次上限 30 万像素 | `MAX_LINE_PIXELS` / `MAX_RECT_PIXELS` / `MAX_SHAPE_CELLS` 统一 4096 → **300,000**（线画笔、面画笔、线/面擦除通用；前端默认值与预览同步）。`paintShape` 改为每 500 行批量 upsert（同事务），并按写入结果直接构造像素 DTO（不再逐格回查）；前端超过 4000 格的预览改为整体轮廓/色带、提示条给出大范围预估，避免拖动卡顿。注意：30 万格仍是单事务同步写入，实测本机写库耗时较长（几十秒级）且响应约 31MB（gzip ~0.8MB），实际使用时建议站长按需大范围填充 |

---

## 历史版本（1.9.4）：新手活动（注册送 2 张 24 小时保护卡）+ 防刷

| 改动 | 实现 |
| --- | --- |
| 新手送卡 | `NEWBIE_GIFT = { cards: 2, hours: 24, hits: 1000, name: '新手保护卡' }`：注册成功即往 `protections` 插入 2 张未使用的卡（`kind='newbie'`、`hours=24`、`n_total=n_left=1000`）。`protections` 新增 `hours`（默认 5）与 `kind`（默认 pool）两列，激活时按该行 `hours` 算到期时间；用法与区域保护券完全相同（商店→我的保护→使用→全部像素/框选区域），UI 显示「新手保护卡」及 24 小时/1000 次。注册 toast 与「玩法」里都有说明 |
| 防脚本刷号 | ① 注册限流从 60/小时收紧到同一 IP 突发 8、之后 12/小时（可用 `REGISTER_BURST` / `REGISTER_PER_HOUR` 环境变量覆盖，测试设大值）；② `gift_grants` 表记录每次发卡：**同一 IP 每 24 小时最多 2 个账号能领到新手卡**，**全服每 24 小时最多送出 500 张**，超出的账号仍可注册（拿初始 20 积分）只是不发卡；③ `clientIp()` 取 `X-Forwarded-For` **最后一段**（真实客户端 IP），防伪造请求头绕过限制 |

---

## 历史版本（1.9.3）：站长像素永久保护

| 改动 | 实现 |
| --- | --- |
| 永久保护 | `PERMANENT_PROTECT_USERNAMES: ['CCief']`：名单内账号拥有的像素（包括以后新画的）对其他人**永久不可修改、不可覆盖、不可擦除**——攻击被 `paintTransition` 直接判为 `blockedBy: eternal`，不消耗任何保护次数、**不扣攻击者积分**、不改像素；画笔跨过时 `eternalBlocked` 跳过且不计费；擦除时其他用户一律算 blocked。本人照常绘制/改色/擦除/加护盾。`/api/meta` 下发 `eternalUsers` 供前端预览标橙、悬停显示「永久保护」；单点点击/擦除预览直接提示无法修改 |

---

## 历史版本（1.9.2）：自己的保护不再挡自己的橡皮

| 改动 | 实现 |
| --- | --- |
| 自保护像素可自擦 | `eraseShape()` 只在 `owner_id !== 擦除者` 时检查护盾 / 屏障 / 区域·全体保护：**自己的像素不管挂了多少保护都能自己擦掉**，且不消耗保护次数、照常 +0.05 积分；别人的受保护像素仍然擦不掉。前端 `eraseBlockedReason()`（预览高亮 / 可擦计数 / 提交前过滤 / 工具提示 / 玩法说明）同步改为「保护只防别人」 |

---

## 历史版本（1.9.1）：积分锁定（站长账号）

| 改动 | 实现 |
| --- | --- |
| 积分永久锁定 1 分 | 站长账号 `CCief`（UID 0000000001）积分恒为 1：`isPointsLocked()` 让 `accruePoints` / `chargePoints` / `addPoints` 对锁定账号直接跳过（不加分、不扣分、不抛「积分不足」），任何购买/绘制/护盾/区域保护都照常生效；「积分不足」的前置校验也一并跳过。界面不做任何说明（`pointsState` 返回 `pointsLocked: true` 仅供前端跳过本地余额判断、隐藏恢复倒计时并省略扣分提示） |

---

## 历史版本（1.9.0）：账号 UID

| 改动 | 实现 |
| --- | --- |
| 注册即分配 UID | 每个新账号在 `users.uid` 上获得全站唯一编号，范围 **1 ~ 2147483647**，展示为固定 10 位 `UID0000000001` ~ `UID2147483647`。取号用 `kv('next_uid')` 单调递增（与插入 `users` 同一事务，号只增不减、不复用），号段用尽时返回 507 `UID_EXHAUSTED` |
| 站长固定 1 号 | 站长账号 `CCief` 为 **UID0000000001**；旧库升级时一次性回填：`CCief` 优先拿 1 号，其余账号按 `id`（注册先后）从 2 号起顺序编号；回填后写 `kv('uid_v1')` 幂等标记 |
| 旧库自动升级 | 启动时 `ensureColumns` 补 `users.uid`，`migrateUids()` 建唯一索引 `idx_users_uid` 并回填，无需手工迁移 |
| 接口与界面 | `/api/account/register`、`/api/account/login`、`/api/me` 返回 `uid`（数字）与 `uidText`（`UID##########`）；右上角账号徽章昵称下方显示 UID，注册成功提示与「玩法 → 我的数据」也会带上 UID |

---

## 历史版本（1.8.0）：32 色（纯色 + 淡色）/ 缩放 0.2× / 省流量优化

| 改动 | 实现 |
| --- | --- |
| 32 种颜色 | `COLORS` 扩为 32 色：**0~15 纯色**（高饱和纯正色：白 黑 灰 棕 红 橙 黄 黄绿 绿 青绿 天蓝 蓝 靛蓝 紫 粉 玫红），**16~31 淡色**（对应的浅一档颜色，保留明显饱和度）。调色盘桌面端 16 列 × 2 行（上排纯色、下排淡色），窄屏 8 列；悬停提示「纯色 / 淡色 · 名称 #HEX」 |
| 旧数据自动迁移 | 启动时 `migratePalette32()` 一次性把旧 16 色像素按映射表换成新调色板里最接近的颜色（白→0、浅灰→18、中灰→2、深灰→17、黑→1、红→4、橙→5、黄→6、草绿→7、青绿→9、天蓝→10、蓝→11、紫→13、粉→14、棕→3、米→16），重映射 `palette_mask`（16 位→32 位），把所有区块/扇区 rev 统一推进（在线客户端下次同步自动拿到新颜色）；`kv('palette_32')` 作幂等标记。升级前整库备份在 `data/backup-before-palette32/` |
| 缩放上限 0.2× | 最少缩到 **0.2 倍**（`MIN_ZOOM = 0.2`）；服务端 `MAX_META_SPAN_CHUNKS` 32 → **320**、`MAX_CHUNK_META` 1024 → 4096，0.2× 下即使在 4K 屏上单次同步也能覆盖完整视野（超出仍收敛到视野中心并标 `truncated`） |
| 省流量 | ① 足够大的 JSON 响应（≥1KB）和静态文本（HTML/CSS/JS）启用 **gzip**（app.js 约 139KB → 约 37KB）；② 带 `?v=` 的静态资源 `Cache-Control: immutable, max-age=1年` + `ETag`，刷新/重开页面**不再重复下载**，`index.html` 走 ETag/304；③ 轮询放慢为活跃 6 秒 / 空闲 20 秒（活跃窗口 30 秒）；④ `more:true` 追拉从 40ms 改为 350ms 一批；⑤ 拖动平移时的刷新防抖 160ms → 300ms；⑥ 活动上报 30 秒 → **60 秒**一次，「观察像素 / 调色盘变化」即时上报最小间隔 4 秒 → **20 秒**，跨区域上报最少隔 5 秒；⑦ 自动刷新任务列表节流 **15 秒**（原来鼠标扫过新像素时每 4~5 秒就会额外发 `/api/activity` + `/api/tasks`）；⑧ `/api/sync` 的 `have` 只带当前视野内已缓存区块，来回平移不重复下载 |

---

## 历史版本（1.7.0）：擦除 / 面画笔 / 画笔菜单 / 区域保护

| 需求 | 实现 |
| --- | --- |
| 擦除像素 | 新增 `POST /api/erase`（`shape: 'line' | 'rect'`）。**不消耗积分**；擦掉任意玩家（包括自己）**无保护**的像素，每格奖励 **+0.05 积分**（保留两位小数，受 50000 上限截断）；有护盾 / 屏障 / 区域保护 / 全体保护的像素跳过，空格子跳过；被擦空的区块自动从 `chunks/sectors` 索引移除 |
| 面画笔 | 商店新增 **面画笔** 400 积分（一次性，`rect_brush`）；`POST /api/rect` 以两点为对角画长方形，最多 4096 格，每格 1 积分，带实时预览 |
| 画笔展开菜单 | 左下角「画笔」按钮展开菜单，统一收纳 绘制 / 护盾 / 线画笔 / 面画笔 / 线擦除 / 面擦除；线画笔与线擦除可调 **粗细 1~16 格**（方形笔刷），当前工具与副标题实时显示 |
| 线擦除 / 面擦除 | 都是两点工具 + 实时预览：可擦除格用玫红 × 标记并显示预计收益；受保护格用橙色边框标出并提示「受保护无法擦除」 |
| 线画笔粗细 | `POST /api/line` 增加 `thickness`（1~16），中心线仍限 256 格，按粗细扩展后总格数限 4096；面画笔/擦除/擦除线同样受 4096 总格数限制 |
| 商店区域保护 | 购买前填 n（1 ~ 100,000,000），**价格 = n × max(0.5, 1 − 0.5×√(n/676767))**（保留两位小数，前后端同一公式实时预览）。购买得到一张未使用的保护券；「我的保护」里点「使用」可选：**保护我当前拥有的全部像素**（动态覆盖归属自己的像素）或**在画布上框选一个矩形区域**（点两个对角点，带预览）。生效 **5 小时**，期间共抵挡 **n 次**攻击；攻击被挡下时颜色/归属不变，仍扣攻击者积分，消耗顺序为 **区域/全体保护 → 屏障 → 护盾**。生效中的区域会在地图上以蓝色虚线框显示并标注剩余次数，所有客户端可见 |
| 积分小数 | 积分统一保留两位小数存储/返回/显示（整数不显示小数点），擦除奖励、保护价格都支持小数 |

---

## 历史版本（1.4.0）：修复 D1 免费读取额度被轮询打爆

**事故**：线上全部接口返回 HTTP 500（前端提示「无法连接后端服务（HTTP 500）」）。原因是 Cloudflare D1 免费版**每天 500 万行读取**被用光（错误码 7500），当天所有查询/写入都会被拒绝，直到 **北京时间次日 08:00**（= UTC 0 点）额度重置。

**根因**：旧版 `/api/sync` 每次轮询（每 4 秒 × 每个在线玩家）都执行
`SELECT cx, cy, MAX(rev) FROM pixels WHERE cx BETWEEN … AND cy BETWEEN … GROUP BY cx, cy`，
会**扫描视野内全部像素行**；且缩放到很远时视野覆盖成千上万个区块（上限 20000 个），前端还会因 `more:true` 连续重新拉取，一次缩小就能在几分钟内烧掉几百万行读取。积少成多后当天额度耗尽。

**修复（本版）**：

| 改动 | 说明 |
| --- | --- |
| `chunks` 索引表 | 每个非空区块一行 `(cx, cy, rev, updated_at)`，写入像素时在同一个 batch 里 upsert；区块 meta 查询从「扫描视野内全部像素行」变成「读视野内每个区块 1 行」 |
| `sectors` 签名表 | 每 16×16 个区块（1024×1024 像素）一行 `(sx, sy, rev)`；全局 rev 变了先读视野内 1~9 行扇区，判断「自家视野内是否真的有改动」 |
| `unchanged` 快路径 | 客户端轮询带上 `rev / sig / view`：没变化时服务器只读 `kv` 1 行就返回 `{unchanged:true, rev, sig}`；只有别处改动（视野内签名不变）时读 `kv` + 扇区几行；确认视野内有改动才读区块行与像素数据 |
| 视野收敛 | 客户端最小缩放限制为「视野最多横跨 16×16 个区块（1024×1024 像素）」；服务器把任何超过 32 区块跨度的请求收敛到视野中心（`truncated:true`），`MAX_CHUNK_META` 20000 → 1024 |
| 限流 | `/api/sync` 每 IP 突发 300 次 / 之后每秒 6 次；客户端失败后指数退避（2s → 60s 上限），不再猛刷 |
| 友好报错 | D1 额度/限制类错误统一映射为 HTTP 503 `DB_QUOTA`，前端横幅直接显示「今日数据库免费额度已用完，明天 08:00 重置」而不是笼统的 500 |
| 自动建表 | 云端 `ensureCanvasTables()` 在每个 Worker 实例首次请求时自动补建并回填 `chunks / sectors`（幂等），所以即使没手工执行迁移 SQL，额度重置后第一个请求就能自愈 |

> 代价：**不能再缩放到看清整张地图的超远视角**（最多看到约 1024×1024 像素的范围）。旧版远视角本来就只显示前 20000 个区块且会拖垮数据库，实际可用性很低。

---

## 历史版本（1.3.0）内容

| 需求 | 实现 |
| --- | --- |
| 连续签到递增奖励 | 每日签到奖励 = `30 + 10 × (连续天数 - 1)`，最高 **100**（第 8 天起）；断签后重新从 30 开始；`user_stats.checkin_streak / max_streak / last_checkin_day` 记录，按北京时间日期判断 |
| 每次随机日常 | 5 个每日任务 = 固定「每日签到」+ **4 个随机任务**（在线时长 / 探索新区域 / 观察像素 / 调色盘颜色，各从档位池里按 `账号+日期` 确定性随机抽一档，当天固定、每天刷新） |
| 新增商店 | 右上角「商店」抽屉；`/api/shop/buy` 扣积分买东西，`/api/shop/use` 给自己的像素使用道具；背包存 `inventory` 表 |
| 可叠加道具 | **护盾** 1 积分（使用后 +1 层护盾，挡 1 次攻击）；**厚护盾** 98 积分（使用后 +100 层护盾，挡 100 次）；**屏障** 4750 积分（使用后 1 小时内可挡 5000 次攻击，1 小时后自动失效；生效期间优先于护盾消耗；可叠加购买） |
| 仅能购买一次 | **线画笔** 200 积分（`ALREADY_OWNED` 拒绝重复购买）；购买后工具栏「线画笔」解锁：依次点击两个点画直线，**带实时预览、支持斜线**，最长 256 格，每格按绘制规则 1 积分（同色格跳过不扣分） |
| 删除临时登录 | 移除 `POST /api/register`、前端「临时体验」按钮/文案；旧临时账号（`password_hash IS NULL`）的会话一律失效、无法密码登录 |
| 任务不消耗积分 | **所有任务（每日 + 成就）都不需要花积分**：只统计签到、在线时长、探索新区域、观察像素、调色盘颜色、领取奖励次数等免费行为；不再有落笔/护盾/占领/破盾类任务 |

---

## 数据存在哪？

| 内容 | 存放位置 | 说明 |
| --- | --- | --- |
| 账号、积分、像素、护盾/屏障/保护、会话、任务进度、背包、探索区域 | 本机 SQLite **`data/pixelworld.db`**（WAL 模式） | 表：`users` / `sessions` / `pixels` / `chunks` / `sectors` / `kv` / `user_stats` / `user_daily` / `task_claims` / `user_regions` / `inventory` / `protections`；`chunks / sectors` 只是 `pixels` 的索引（可从 `pixels` 重建） |
| 当前登录凭据 | 浏览器 `localStorage["pw_token"]` | 刷新/重开浏览器自动恢复；退出只注销当前设备，正式账号随时可用昵称密码重新登录 |
| 后端地址（可选覆盖） | `web/config.js` 的 `window.PIXELWORLD_API_BASE` 或浏览器 `localStorage["pw_api_base"]` | 当前留空 = 与页面同源（穿透地址） |
| 静态页面（HTML/CSS/JS） | `web/`，由后端同源托管；同一份文件也随 push 自动发布到 GitHub Pages（只做跳转） | 只有代码，无玩家数据 |
| 备份 | `data/backup-before-palette32/`（改 32 色前的整库备份）、`data/pixelworld.from-d1.db`、`data/d1-backup-2026-12-25.sql` | `data/` 已 `.gitignore`；备份时把 `pixelworld.db`、`pixelworld.db-wal`、`pixelworld.db-shm` 一起复制（或停掉后端后复制 `.db`） |

> 历史：早期曾用 Cloudflare Pages Functions + D1，后数据已完整导出并迁移到本机 SQLite（`data/pixelworld.from-d1.db`、`data/d1-backup-2026-12-25.sql` 为当时的导出备份）。

---

## 玩法规则（数值都在 `server/config.js`）

| 项目 | 默认值 | 说明 |
| --- | --- | --- |
| 画布 | 1 亿 × 1 亿 | 稀疏存储（64×64 区块），只保存被涂过的像素 |
| 颜色 | 32 种（16 纯色 + 16 淡色） | `COLORS`：0~15 纯色，16~31 淡色 |
| 账号 | 永久有效 | 昵称 2~16 位中文/字母/数字/下划线/短横线 + 密码 6~64 位；任意设备可凭密码登录；昵称全局唯一（不区分大小写）。**忘记密码无法找回** |
| 初始积分 | 20 | 注册即送 |
| 积分恢复 | 每 15 秒 +1，**持有上限 50,000** | 离线时间也会累积，到上限为止；任务奖励也受该上限约束 |
| 任务栏 | 右上角「任务」按钮（带可领取角标） | 5 个每日任务（北京时间 0 点随机刷新）+ 16 个成就任务，全部不消耗积分；见下方任务表 |
| 绘制 / 改色 | 1 积分 / 次 | 颜色和当前一样时不扣分（noop） |
| 占领 | — | 覆盖别人**没有护盾也没有生效屏障**的像素后，该像素归你（原护盾/屏障清零） |
| 加护盾（点数） | 1 积分 / 层 | 「护盾」工具点击自己的已有像素 +1 层，可无限叠加；自己改色时护盾与屏障保留 |
| 道具 | 见商店表 | 购买扣积分，**使用不扣积分**；使用后作用于自己已有的一个像素 |
| 阻挡顺序 | 屏障 → 护盾 | 别人改色时：屏障生效中则消耗 1 次屏障防护（颜色不变）；否则有护盾则击破 1 层（颜色不变）；都没了才被覆盖。每次攻击消耗攻击者 1 积分 |
| 屏障过期 | 1 小时 | `barrier_expires` 过期后自动失效，读取/受击时按 0 处理（无需定时清理） |

### 商店道具（`SHOP_ITEMS`）

| 道具 | 价格 | 类型 | 效果 |
| --- | --- | --- | --- |
| 护盾 | 1 积分 | 可叠加 | 使用后给自己的像素 **+1 层护盾**（可防护 1 次攻击） |
| 厚护盾 | 98 积分 | 可叠加 | 使用后给自己的像素 **+100 层护盾**（可防护 100 次攻击） |
| 屏障 | 4,750 积分 | 可叠加 | 使用后给自己的像素加屏障：**1 小时内可防护 5,000 次攻击**；同像素再叠一个则次数相加、有效期重置为 1 小时（上限 50,000 次） |
| 线画笔 | 200 积分 | 一次性（仅能买一次） | 解锁工具栏「线画笔」：先点起点，移动鼠标实时预览，再点终点画出直线（含斜线）；最长 256 格 |
| 线画笔绘制 | 每格 1 积分（与绘制同规则） | — | 同色格跳过不扣分；击中护盾/屏障的格子按规则消耗 1 层/1 次并保持颜色；积分不足时整条线拒绝、不扣分、不落任何像素 |

使用方式：商店里点「使用」→ 回到画布点击**自己的像素**生效（顶部会显示「正在使用：xx ×N」，Esc 或点 × 取消）。线画笔在商店点「去使用」或直接点工具栏「线画笔」。

### 任务系统（全部不消耗积分）

- 任务进度由**服务端**统计；前端通过 `POST /api/activity` 每约 15 秒上报一次活动（页面隐藏时用 keepalive 补报）：在线秒数（服务端单次最多计 60 秒，页面切到后台不计时）、当前视野中心所在区域（每 1000×1000 世界坐标为一格，每个账号每个区域只计一次新探索）、当日观察过的不同像素数、当日点选过的调色盘颜色位图（OR 合并）。
- 每日任务按**北京时间 0 点**重置（`day = YYYY-MM-DD`）；每日随机任务对同一账号同一天是确定的（`hash(userId:day:metric)` 取模选档），不同账号/不同天随机变化。
- 成就任务每个账号永久一次（`day = ''`），只统计：累计签到天数、最大连续签到天数、累计在线秒数、累计探索区域数、累计领取奖励次数、调色盘切换过的颜色数（去重）。
- 领取奖励时若会超过 50,000 上限，只到账到上限（响应带 `gained` 与 `capped`）；积分已满 50,000 时领取会返回 400 `POINTS_FULL`。
- 每次成功领取都会让 `claims_total + 1`（用于「收获满满 / 奖励猎人」成就）。

**每日签到（连续奖励递增）**：第 1 天 +30，第 2 天 +40，第 3 天 +50 …… 第 8 天及以后 +100（封顶）。昨天签过则连续天数 +1，否则重置为 1。

**每日随机任务池**（每天每个类别随机抽 1 档，共 4 个随机日常 + 签到 = 5 个每日任务）：

| 类别 | 档位（目标 → 奖励） | 说明 |
| --- | --- | --- |
| 在线时长 `online` | 1 分钟→+20 / 3 分钟→+35 / 5 分钟→+50 / 10 分钟→+80 | 今天在画布停留累计时长（秒），切后台不计时 |
| 探索新区域 `regions` | 2 个→+25 / 4 个→+45 / 8 个→+75 / 15 个→+110 | 今天把视野移动到从未去过的新区域（平移/缩放/坐标跳转都算） |
| 观察像素 `inspect` | 5 个→+15 / 15 个→+30 / 40 个→+55 / 80 个→+90 | 今天鼠标停留查看过信息的不同像素数 |
| 调色盘 `palette` | 3 种→+15 / 6 种→+30 / 10 种→+50 / 16 种→+80 | 今天在调色盘点选过的不同颜色数（不需要落笔） |

**成就任务（16 个）**：

| 任务 | 条件 | 奖励 |
| --- | --- | --- |
| 初来乍到 / 常客 / 签到达人 | 累计签到 1 / 10 / 50 天 | +30 / +80 / +300 |
| 三日之约 / 一周全勤 / 月度铁人 | 连续签到 3 / 7 / 30 天（历史最大连续） | +60 / +150 / +500 |
| 驻足片刻 / 沉浸其中 / 画布常客 | 累计在线 10 分钟 / 1 小时 / 10 小时 | +30 / +100 / +300 |
| 初探边界 / 漫游者 / 像素探险家 | 累计探索 10 / 50 / 200 个新区域 | +50 / +150 / +400 |
| 色彩收集者 / 全色调色盘 | 调色盘切换过 8 / 16 种颜色 | +60 / +200 |
| 收获满满 / 奖励猎人 | 累计领取 10 / 100 次任务奖励 | +50 / +300 |

> 任务统计从 v1.3.0 上线后开始累计，旧版历史落笔数据不回溯计入新任务。

---

## 日常维护（本机后端 + SakuraFrp 穿透）

| 想做什么 | 做法 |
| --- | --- |
| 启动网站后端 | 双击 `start-frp.cmd`（`PORT=32768 HOST=127.0.0.1 TRUST_PROXY=1 node server/index.js`），同时保持 SakuraFrp 运行 |
| 改完代码后生效 | 重启后端进程；`web/` 静态文件即时生效，但 `server/` 代码需要重启；改了 `web/index.html` 的 `?v=` 版本号后用户刷新页面即可拿到新资源（页面自动重新拉取带新版本号的 JS/CSS） |
| 查看线上数据 | 直接查 `data/pixelworld.db`（例：`node -e "const{DatabaseSync}=require('node:sqlite');console.log(new DatabaseSync('data/pixelworld.db').prepare('SELECT COUNT(*) c FROM pixels').get())"`） |
| 备份数据库 | 停后端后复制 `data/pixelworld.db`（连同同名 `-wal` / `-shm` 一起复制更稳） |
| 跑测试 | `npm test`（222 项冒烟，临时库不吃正式数据）；并发测试见下方 |
| 给某个账号加/改积分 | `node -e "const{DatabaseSync}=require('node:sqlite');const db=new DatabaseSync('data/pixelworld.db');db.prepare('UPDATE users SET points = points + ? WHERE username = ?').run(20000,'昵称');db.close()"`；对方刷新页面或下一次操作后看到新积分 |

### 历史运维记录（Cloudflare 时期，阶段已过）

### 2026-12-24 线上 D1 增量迁移（已执行）

`cloudflare/migrations/2026-12-24-tasks-shop.sql` 已在远程 D1 执行，内容：
- `pixels` 新增 `barrier / barrier_expires`；`user_stats` 新增 `checkin_total / max_streak / online_total / regions_total / claims_total / palette_mask / checkin_streak / last_checkin_day`；`user_daily` 新增 `online / regions / inspected / palette_mask`；
- 新建 `user_regions`、`inventory`；
- 删除旧临时账号（`password_hash IS NULL`）的会话。

`cloudflare/schema.sql` 已同步为全新环境的完整建表语句。旧临时账号行仍留在 `users`（其像素/数据不丢），但无法再登录、其昵称仍被占用；如需释放昵称或清理临时账号需手工处理（注意 `pixels.owner_id` 外键关联）。

### 2026-12-25 线上 D1 增量迁移（chunks / sectors）

`cloudflare/migrations/2026-12-25-chunks-sectors.sql`：新建 `chunks`、`sectors` 并从 `pixels` 回填。

- **不手工执行也能用**：Pages Functions 里的 `ensureCanvasTables()` 会在每个 Worker 实例首个请求时检测并自动建表 + 回填（`CREATE TABLE IF NOT EXISTS` + `INSERT OR IGNORE … SELECT …`，幂等），所以 D1 额度重置后的第一个请求会自愈。
- 若想手工执行（例如额度重置后立即执行，避免首个请求触发回填耗时）：
  `npx wrangler d1 execute pixelworld-db --remote --file=cloudflare/migrations/2026-12-25-chunks-sectors.sql`
- 校验回填结果：
  `npx wrangler d1 execute pixelworld-db --remote --command "SELECT (SELECT COUNT(*) FROM pixels) AS pixels, (SELECT COUNT(*) FROM chunks) AS chunks, (SELECT COUNT(*) FROM sectors) AS sectors"`
- 这两张表只是索引，损坏/漏数据时可以 `DELETE FROM chunks; DELETE FROM sectors;` 后重新执行迁移文件里的两条 `INSERT … SELECT` 重建。

### D1 写入并发保护（实现细节）

D1 没有交互式事务，所以写操作采用「乐观并发 + `_guard` 断言」：
读出快照（用户积分/last_regen、像素 rev、全局 `kv.rev`、背包数量、统计行等）→ 在内存算结果 → 发一个 `db.batch`：先 `INSERT INTO _guard ... CHECK(ok=1)` 断言这些值没被别人改过，再写各表；断言失败整个 batch 回滚，几十毫秒退避后重试（最多 25 次）。积分永远不会变负或重复花掉，活动上报并发不丢秒数，并发购买/领取只会成功到允许的次数。

---

## 本地模式 / 测试

要求 **Node.js >= 22.5**（自带 `node:sqlite`，零 npm 依赖）。

```bash
npm start            # http://localhost:8787 ，读写 data/pixelworld.db（启动时自动补齐新列/回填 chunks/sectors/迁移调色板）
npm run dev          # 改服务端代码自动重启
npm test             # 222 项 API 冒烟测试（自动起 Node 后端 + 临时库，不碰正式数据）
```

并发 / 线上只读探测：

```bash
SMOKE_BASE=http://127.0.0.1:32768 node tests/cloud-concurrency.mjs   # 20 项并发测试（会注册测试账号并写随机位置，别频繁对正式库跑）
```

> `SMOKE_BASE` 指向正式环境时，冒烟测试里依赖直接改 SQLite 的用例会自动跳过（`node tests/smoke.mjs` 用临时库则全跑）。

### 测试

| 命令 | 说明 |
| --- | --- |
| `npm test` | 本地 Node 后端 222 项 API/静态文件测试（32 色与旧色迁移、账号/登录、绘制/护盾/屏障/擦除/画笔、商店/道具/区域保护、任务、同步快路径 `unchanged`/扇区签名/视野收敛、gzip/ETag/缓存头、限流等） |
| `SMOKE_BASE=http://127.0.0.1:32768 node tests/smoke.mjs` | 对运行中的线上后端跑同一套测试（跳过需直接改 SQLite 的用例；会建测试账号并写像素，别频繁跑） |
| `SMOKE_BASE=http://127.0.0.1:32768 node tests/cloud-concurrency.mjs` | 20 项并发测试：30 并发落笔恰好 20 成功、抢同一格、64 区块 key、并发领签到只成功一次、24 并发买 1 积分护盾恰好 20 次成功、8 并发活动不丢在线秒数、活动+领取并发合并不丢统计 |

---

## 账号说明

- **注册**：`POST /api/account/register {username, password}` → 201 `{token, user}`（自动登录并送 20 积分）。昵称必填、2~16 位、全局唯一（不区分大小写）；密码 6~64 位。
- **登录**：`POST /api/account/login {username, password}` → 200 `{token, user}`。每次登录生成独立会话令牌（多设备可同时在线，退出只注销当前设备）；昵称不存在/密码错误/旧临时账号统一返回 401 `INVALID_CREDENTIALS`「昵称或密码不正确」，并做等价耗时假校验。
- **密码存储**：PBKDF2-HMAC-SHA256，30,000 次迭代 + 16 字节随机盐，格式 `pbkdf2$30000$<salt b64>$<hash b64>` 存在 `users.password_hash`；接口响应从不返回该字段。登录限流每 IP 突发 20 次后每 3 秒 1 次。
- **临时登录已删除**：`POST /api/register` 返回 404；`sessions` 只认 `password_hash IS NOT NULL` 的账号，旧临时账号会话全部失效。
- **不会过期**：两种会话/账号都不检查到期时间（`expires_at` 恒为 0）。
- **忘记密码**：没有邮箱/手机号，**无法找回或重置密码**，注册时请记牢。

---

## 目录结构

```
web/                     ★ 纯静态前端（由 server/ 同源托管；构建时也可单独放 GitHub Pages，会自动跳转穿透地址）
  index.html / style.css / app.js / config.js / favicon.svg
server/                  ★ 线上后端（本机 Node.js，零依赖；SQLite 存 data/pixelworld.db）
  index.js / game.js / auth.js / db.js / config.js / errors.js
start-frp.cmd            一键启动线上后端（PORT=32768, HOST=127.0.0.1, TRUST_PROXY=1）
scripts/restore-d1-export.cjs  把早年 Cloudflare D1 导出 SQL 还原成本地 SQLite（历史迁移用）
tests/smoke.mjs          API 冒烟测试（222 项，自动起临时 Node 后端；含 gzip/ETag/缓存头与 32 色校验）
tests/cloud-concurrency.mjs  并发/边界测试
.github/workflows/pages.yml  push 时自动发布 web/ 到 GitHub Pages
data/                    SQLite 数据库（pixelworld.db）与备份（backup-before-palette32/ 等，已 .gitignore）
```

---

### API 一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 `{ok:true,time}` |
| GET | `/api/meta` | 世界参数、调色板、经济数值、`shopItems`、`lineMaxPixels / rectMaxPixels / shapeMaxCells / maxBrushSize / eraseReward / protect`、`regionSize` |
| POST | `/api/account/register` | `{username, password}` → 注册账号，201 返回 `{token, user}`（`user.inventory: {}`, `user.protections: []`） |
| POST | `/api/account/login` | `{username, password}` → 登录，200 返回 `{token, user}`；失败 401 `INVALID_CREDENTIALS` |
| POST | `/api/logout` | 注销当前会话令牌 |
| GET | `/api/me` | 当前账号、积分、统计、`inventory`、`protections`（自己的保护券/生效中保护）、`nextPointInMs` |
| POST | `/api/paint` | `{x, y, color}`；返回 `placed / painted / blocked / noop`（blocked 带 `blockedBy: 'protection' | 'barrier' | 'shield'`，被保护挡下时附 `protection:{id,mode,nLeft,expiresAt}`） |
| POST | `/api/protect` | `{x, y}`；给自己的像素 +1 层护盾（1 积分） |
| POST | `/api/line` | `{x1, y1, x2, y2, color, thickness?}`；需已拥有线画笔，粗细 1~16，中心线最长 256 格、扩展后最多 4096 格；返回 `{type:'line', thickness, charged, cells, changed, skipped, blocked, protectionHits, tookOver, pixels[], chunkRevs, ...}` |
| POST | `/api/rect` | `{x1, y1, x2, y2, color}`；需已拥有面画笔，矩形最多 4096 格；返回格式同 `/api/line`（`type:'rect'`） |
| POST | `/api/erase` | `{shape:'line'|'rect', x1, y1, x2, y2, thickness?}`；擦除无保护像素，每格 +0.05 积分（不扣分）；返回 `{type:'erase', erased, blocked, skipped, reward, fullReward, gained, capped, erasedCells, chunkRevs, points, ...}` |
| POST | `/api/activity` | `{online, cx, cy, inspected, paletteMask}`；免费活动上报（在线秒数上限 60/次；`paletteMask` 为 32 位颜色位图，上限 `0xffffffff`），返回 `{ok, newRegion, day, daily}` |
| POST | `/api/shop/buy` | `{itemId}`；普通道具扣积分购买；`{itemId:'protect_pool', n}` 按公式价格购买区域保护券，返回 `{type:'protection_bought', protection, protections, charged, points, ...}`；重复购一次性道具 409 `ALREADY_OWNED`，非法 n 400 `INVALID_N` |
| POST | `/api/shop/use` | 普通道具：`{itemId, x, y}` → `{type:'item_used', pixel, chunkRev, inventory, points, ...}`；区域保护券：`{itemId:'protect_pool', id, mode:'all'|'area', x1,y1,x2,y2?}` → `{type:'protection_activated', protection, protections, publicProtections, points, ...}`（5 小时有效，已用券再次使用 409 `ALREADY_USED`） |
| GET | `/api/tasks` | 5 个每日任务（1 签到 + 4 随机）+ 16 个成就，含 `progress/target/reward/unit/claimed/claimable` |
| POST | `/api/tasks/claim` | `{id}`；领取奖励，返回 `{task, reward, gained, capped, points, list}`；未完成 400 `TASK_NOT_DONE`、已领 409 `ALREADY_CLAIMED`、满仓 400 `POINTS_FULL` |
| POST | `/api/sync` | `{x1,y1,x2,y2,cx,cy,have?,rev?,sig?,view?,bootstrap?}` → 视野区块 meta + 缺失/过期区块像素（每像素 8 元组 `[lx,ly,color,shields,ownerId,ownerName,barrier,barrierExpires]`），带 `rev / sig / protections:{areas,all}`（公开的生效中保护）；同一视野且无变化时返回 `{unchanged:true, rev, sig}`。`bootstrap:true` 附带 `meta / user(含 inventory,protections) / tasks` |
| GET | `/api/chunks/meta?x1&y1&x2&y2` | 视野内非空区块及版本号（兼容保留） |
| GET | `/api/chunks/data?keys=cx,cy;cx,cy` | 区块像素数据（兼容保留；空区块返回 `{rev, pixels: []}`） |

读接口公开；写操作与 `/api/me` 需要 `Authorization: Bearer <token>`。旧的 `/api/register`、`/api/login`、`/api/guest` 均已移除（404）。CORS 放开（`Access-Control-Allow-Origin: *`）。

### 前端同步策略

- **首屏一次请求**：`/api/sync` + `bootstrap:true` 一次返回账号、世界参数、当前视野像素、任务进度与背包。
- **乐观更新**：绘制/加护盾/用道具/画直线先在本地落色、扣分、更新背包并重绘，界面立即响应；后端确认后校正，失败回滚并提示。
- **轮询合并 + 写入优先 + 自适应节奏**：只发 1 个 `/api/sync`；最近 30 秒内有变化（或自己刚操作）时每 6 秒一次，平静时每 20 秒一次（页面隐藏时不请求）；有未完成写入时暂停轮询；积分恢复倒计时本地推进。轮询带 `rev / sig / view`：没变化时服务器只回约 40 字节的 `{unchanged:true, rev, sig}`；别处改动而自家视野签名未变时也只读几行扇区；只有视野内真的变了才回完整快照；一次最多带 64 个区块，没拉完时（`more:true`）隔 350ms 再拉下一批。
- **视野与缩放**：默认 ×8，可放大到 ×64，**最多缩小到 ×0.2**；视野跨度超过 320×320 个区块时服务端收敛到视野中心并标 `truncated`。
- **省流量**：大 JSON / 静态文本 gzip；`?v=` 资源 `immutable` 缓存 + ETag，刷新页面不重复下载；`index.html` 走 ETag/304；活动上报每 60 秒一次（观察像素/调色盘变化至少隔 20 秒再报、跨区域至少隔 5 秒），任务列表自动刷新至少隔 15 秒。
- **出错退避**：请求失败时轮询间隔指数退避（2s → 60s），横幅显示服务器给的错误原因（如 `DB_QUOTA` 今日额度用完）；恢复成功后自动清零。
- **活动上报**：每 2 秒累计在线秒数，满 **60 秒**或切换探索区域（至少隔 5 秒）时 `POST /api/activity`（页面隐藏时 keepalive 补报），随后按 15 秒节流刷新任务进度。
- **商店/任务抽屉**：右上角按钮带可领取角标；抽屉保持打开时仍可在画布上操作。
- **线画笔**：工具栏「线画笔」未购买时带「未购买」标记并引导去商店；选中后第一次点击定起点，移动鼠标时在 canvas 上实时绘制预览（白/青锚点、半透明目标色、橙色=会击中护盾/屏障、灰色=同色跳过、红色虚线=超过 256 格），提示栏同步显示格数/预计消耗；第二次点击落笔，Esc/右键取消。

---

## 已知限制与安全提示

- **能否访问取决于本机 + 隧道**：电脑需开机并运行后端与 SakuraFrp；隧道域名/节点可能变动（`frp-end.com:20075` 为自签证书，首次访问需信任；也可绑定 `nyat.app` 子域拿到受信证书）。电脑关机/断网时所有玩家都无法访问。
- **穿透流量**：静态资源已 gzip + 长期缓存（首次加载约 40~50KB，之后刷新几乎为 0）；平时只有小体积 `/api/sync` 轮询（空闲 20 秒 1 次，正常只有 1 个请求+约 40~300 字节响应；视野内有改动时才传像素快照）。若 SakuraFrp 流量吃紧，可把 `web/app.js` 的 `POLL_ACTIVE_MS / POLL_IDLE_MS` 调大，或保持 `ACTIVITY_REPORT_SECONDS = 60` 不要再调小。
- **活动指标的可信度**：在线时长、探索区域由服务端根据上报的在线秒数/视野中心统计；观察像素数、调色盘颜色位图由客户端上报（服务端只做上限与 OR/max 合并），理论上可被改包伪造——由于奖励额度不大且注册无门槛，属于可接受的取舍；若要更严格可改为完全由服务端行为推导或加验证码。
- **随机日常按账号+日期确定性抽取**，不是真正加密随机；同一账号同一天刷新页面结果不变，跨天自动换题。
- **旧临时账号**：删除临时登录后无法再访问，其昵称仍占用、像素仍显示；如需清理需手工处理数据库。
- 每日任务依赖服务器时间（北京时间 0 点切换），跨时区玩家看到的也是同一个重置时间；任务统计从上线后开始累计，之前的历史落笔不回溯计入成就。
- 账号**忘记密码无法重置**（没有邮箱/手机号），也还没有修改密码、注销账号功能。
- 目前是自适应轮询同步（活跃 6 秒 / 空闲 20 秒，非 WebSocket 实时推送）；尚无举报/管理员、画布导出图片等功能。
