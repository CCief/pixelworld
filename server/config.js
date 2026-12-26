'use strict';

/**
 * 游戏核心数值。想调整经济系统、改颜色，只改这里即可（前端会从 /api/meta 自动同步）。
 * 注意：functions/_lib/config.js 是同一份配置的 ESM 版本，改数值时两边一起改。
 */
const WORLD_SIZE = 100_000_000; // 画布 100,000,000 × 100,000,000，坐标 0 ~ 99,999,999
const CHUNK_SIZE = 64; // 每 64×64 像素一个区块；一亿正好能被 64 整除

// 32 种颜色：0~15 为纯色，16~31 为对应的淡色（同一行/同一 index +16）
// 注意：index 是对外协议的一部分（像素颜色、调色盘 bitmask），顺序不要随意调整；
// 旧库里 16 色时代的像素颜色会在 db.js 的 migratePalette32 里按映射表升级。
const COLORS = [
  // ---- 纯色 0~15（高饱和的纯正颜色） ----
  { name: '白', hex: '#FFFFFF' },
  { name: '黑', hex: '#000000' },
  { name: '灰', hex: '#808080' },
  { name: '棕', hex: '#8B4513' },
  { name: '红', hex: '#FF0000' },
  { name: '橙', hex: '#FF8000' },
  { name: '黄', hex: '#FFE600' },
  { name: '黄绿', hex: '#8CFF00' },
  { name: '绿', hex: '#00C800' },
  { name: '青绿', hex: '#00C8B4' },
  { name: '天蓝', hex: '#00C8FF' },
  { name: '蓝', hex: '#0055FF' },
  { name: '靛蓝', hex: '#4B00FF' },
  { name: '紫', hex: '#A000FF' },
  { name: '粉', hex: '#FF2EC4' },
  { name: '玫红', hex: '#FF0055' },
  // ---- 淡色 16~31（比纯色浅一档，但保留明显饱和度，避免淡到看不清） ----
  { name: '象牙白', hex: '#FFE8A3' },
  { name: '炭灰', hex: '#5B6675' },
  { name: '浅灰', hex: '#C0C6CF' },
  { name: '浅棕', hex: '#C08A5A' },
  { name: '淡红', hex: '#FF7A85' },
  { name: '淡橙', hex: '#FFA94D' },
  { name: '淡黄', hex: '#FFF27A' },
  { name: '淡黄绿', hex: '#C0FF66' },
  { name: '淡绿', hex: '#66E866' },
  { name: '淡青绿', hex: '#66E8DC' },
  { name: '淡天蓝', hex: '#66E3FF' },
  { name: '淡蓝', hex: '#6699FF' },
  { name: '淡靛蓝', hex: '#8C66FF' },
  { name: '淡紫', hex: '#C666FF' },
  { name: '淡粉', hex: '#FF73DB' },
  { name: '淡玫红', hex: '#FF6699' },
];

// 连续签到递增奖励：第 1 天 +30，之后每天 +10，最高 +100
const CHECKIN_BASE_REWARD = 30;
const CHECKIN_REWARD_STEP = 10;
const CHECKIN_MAX_REWARD = 100;

// 每日任务：全部不消耗积分（签到 / 在线时长 / 探索新区域 / 观察像素 / 切换调色盘颜色）
// 每天按「账号 + 日期」确定性随机抽档：每个 metric 从对应档位里随机抽一档，当天固定不变。
const DAILY_POOL = {
  online: [
    { target: 60, reward: 20 },
    { target: 180, reward: 35 },
    { target: 300, reward: 50 },
    { target: 600, reward: 80 },
  ],
  regions: [
    { target: 2, reward: 25 },
    { target: 4, reward: 45 },
    { target: 8, reward: 75 },
    { target: 15, reward: 110 },
  ],
  inspect: [
    { target: 5, reward: 15 },
    { target: 15, reward: 30 },
    { target: 40, reward: 55 },
    { target: 80, reward: 90 },
  ],
  palette: [
    { target: 3, reward: 15 },
    { target: 6, reward: 30 },
    { target: 10, reward: 50 },
    { target: 16, reward: 80 },
  ],
};

// 成就任务：永久一次，全部不消耗积分（只统计签到、在线、探索、领奖、调色等免费行为）
// unit: 'seconds' 的进度按秒统计，前端格式化为分钟显示
const ACHIEVEMENTS = [
  { id: 'once_checkin_1', metric: 'checkin_total', target: 1, reward: 30, title: '初来乍到', desc: '完成第一次每日签到' },
  { id: 'once_checkin_10', metric: 'checkin_total', target: 10, reward: 80, title: '常客', desc: '累计签到 10 天' },
  { id: 'once_checkin_50', metric: 'checkin_total', target: 50, reward: 300, title: '签到达人', desc: '累计签到 50 天' },
  { id: 'once_streak_3', metric: 'max_streak', target: 3, reward: 60, title: '三日之约', desc: '连续签到 3 天' },
  { id: 'once_streak_7', metric: 'max_streak', target: 7, reward: 150, title: '一周全勤', desc: '连续签到 7 天' },
  { id: 'once_streak_30', metric: 'max_streak', target: 30, reward: 500, title: '月度铁人', desc: '连续签到 30 天' },
  { id: 'once_online_10', metric: 'online_total', target: 600, reward: 30, unit: 'seconds', title: '驻足片刻', desc: '累计在线 10 分钟' },
  { id: 'once_online_60', metric: 'online_total', target: 3600, reward: 100, unit: 'seconds', title: '沉浸其中', desc: '累计在线 1 小时' },
  { id: 'once_online_600', metric: 'online_total', target: 36000, reward: 300, unit: 'seconds', title: '画布常客', desc: '累计在线 10 小时' },
  { id: 'once_regions_10', metric: 'regions_total', target: 10, reward: 50, title: '初探边界', desc: '探索 10 个新区域' },
  { id: 'once_regions_50', metric: 'regions_total', target: 50, reward: 150, title: '漫游者', desc: '探索 50 个新区域' },
  { id: 'once_regions_200', metric: 'regions_total', target: 200, reward: 400, title: '像素探险家', desc: '探索 200 个新区域' },
  { id: 'once_palette_8', metric: 'palette_total', target: 8, reward: 60, title: '色彩收集者', desc: '在调色盘切换过 8 种颜色' },
  { id: 'once_palette_16', metric: 'palette_total', target: 16, reward: 200, title: '全色调色盘', desc: '在调色盘切换过 16 种颜色' },
  { id: 'once_claims_10', metric: 'claims_total', target: 10, reward: 50, title: '收获满满', desc: '累计领取 10 次任务奖励' },
  { id: 'once_claims_100', metric: 'claims_total', target: 100, reward: 300, title: '奖励猎人', desc: '累计领取 100 次任务奖励' },
];

// 商店道具（用积分购买）：
//   kind: 'shield'   使用后给自己的像素叠加 hits 层护盾（每层挡 1 次攻击）
//   kind: 'barrier'  使用后给自己的像素加上屏障：durationMs 内可防护 hits 次攻击，到期自动失效
//   kind: 'tool'     一次性永久解锁的工具（线画笔），repeatable=false
const SHOP_ITEMS = [
  {
    id: 'shield',
    name: '护盾',
    price: 1,
    kind: 'shield',
    hits: 1,
    repeatable: true,
    desc: '可防护 1 次攻击。使用后给自己的像素 +1 层护盾，可叠加购买。',
  },
  {
    id: 'thick_shield',
    name: '厚护盾',
    price: 98,
    kind: 'shield',
    hits: 100,
    repeatable: true,
    desc: '可防护 100 次攻击。使用后给自己的像素 +100 层护盾，可叠加购买。',
  },
  {
    id: 'barrier',
    name: '屏障',
    price: 4750,
    kind: 'barrier',
    hits: 5000,
    durationMs: 3_600_000,
    repeatable: true,
    desc: '可在 1 小时内防护 5000 次攻击。使用后给自己的像素加上屏障，1 小时后自动失效，可叠加购买。',
  },
  {
    id: 'line_brush',
    name: '线画笔',
    price: 200,
    kind: 'tool',
    repeatable: false,
    desc: '仅能购买一次。购买后在「画笔」菜单选择「线画笔」，可调粗细（1~16 格），依次点击两个点画出直线（带实时预览，支持斜线）。',
  },
  {
    id: 'rect_brush',
    name: '面画笔',
    price: 400,
    kind: 'tool',
    repeatable: false,
    desc: '仅能购买一次。购买后在「画笔」菜单选择「面画笔」，依次点击两个对角点就能画出长方形（带实时预览）。',
  },
];

// 线画笔 / 线擦除：粗细上限（1~16 格）
const MAX_BRUSH_SIZE = 16;
// 直线两端点之间最长格数（中心线，不含粗细扩展）
const MAX_LINE_PIXELS = 300_000;
// 面画笔 / 面擦除：一个矩形最多覆盖的格数
const MAX_RECT_PIXELS = 300_000;
// 任意一次笔划（含粗细扩展、矩形）实际涉及的最多不同格子数：30 万像素
const MAX_SHAPE_CELLS = 300_000;
// 擦除：每擦掉 1 个无保护像素奖励的积分（不消耗积分；受保护的像素无法擦除）
const ERASE_REWARD = 0.05;

// 区域保护（商店自选次数的道具）：
//   价格 = n × max(0.5, 1 - 0.5 × sqrt(n / 676767))，n ∈ [1, 100000000]
//   使用后可保护「选定矩形区域」或「自己当前拥有的全部像素」，持续 5 小时，共抵挡 n 次攻击
const PROTECT = {
  id: 'protect_pool',
  name: '区域保护',
  hours: 5,
  minN: 1,
  maxN: 100_000_000,
  divisor: 676_767,
  baseRate: 1,
  rateSlope: 0.5,
  minRate: 0.5,
};

// 新手活动：注册即送 2 张「新手保护卡」，每张生效 24 小时、可抵挡 1000 次攻击
// 用法与区域保护券相同（在商店「我的保护」里点「使用」→ 保护全部像素 或 框选区域），只是时长与次数不同
// 防刷：同一 IP 每 24 小时最多 maxAccountsPerIp 个账号能领到新手卡；全服每 24 小时最多送出 dailyCardCap 张
// （超出的账号仍可正常注册并拿到初始积分，只是不发新手卡）
const NEWBIE_GIFT = {
  cards: 2,
  hours: 24,
  hits: 1000,
  name: '新手保护卡',
  maxAccountsPerIp: 2,
  dailyCardCap: 500,
};

// 活动统计：探索区域边长（世界坐标每 1000×1000 算一个区域）
const REGION_SIZE = 1000;

module.exports = {
  WORLD_SIZE,
  CHUNK_SIZE,
  CHUNKS_PER_AXIS: WORLD_SIZE / CHUNK_SIZE,

  COLORS,
  CHECKIN_BASE_REWARD,
  CHECKIN_REWARD_STEP,
  CHECKIN_MAX_REWARD,
  DAILY_POOL,
  ACHIEVEMENTS,
  SHOP_ITEMS,
  MAX_LINE_PIXELS,
  MAX_RECT_PIXELS,
  MAX_SHAPE_CELLS,
  MAX_BRUSH_SIZE,
  ERASE_REWARD,
  PROTECT,
  NEWBIE_GIFT,
  REGION_SIZE,

  // 账号 UID：从 0000000001 开始递增分配，最大 2147483647（32 位有符号整数上限）
  UID_MIN: 1,
  UID_MAX: 2_147_483_647,
  UID_OWNER_USERNAME: 'CCief', // 站长账号固定在 UID 0000000001

  // 积分永久锁定：这些账号（站长 CCief，UID 0000000001）积分固定为 LOCKED_POINTS
  // 任何消费都不扣分、任何奖励/自动恢复都不加分，也不会出现「积分不足」；界面不做任何提示
  LOCKED_POINTS_USERNAMES: ['CCief'],
  LOCKED_POINTS: 1,

  // 永久保护：这些账号画下的像素永远不能被其他玩家修改 / 覆盖 / 擦除（自己照常可以改、可以擦）
  // 对别人的尝试直接挡下（不消耗次数，也不扣对方积分）；新建的像素同样自动永久保护
  PERMANENT_PROTECT_USERNAMES: ['CCief'],

  // 经济系统
  START_POINTS: 20, // 新账号初始积分
  REGEN_INTERVAL_MS: 15_000, // 每 15 秒 +1 积分（离线也累积，上限为止）
  POINT_CAP: 50_000, // 积分自动恢复 / 任务奖励的持有上限
  PAINT_COST: 1, // 绘制 / 改色 / 冲击护盾，每次消耗 1 积分
  SHIELD_COST: 1, // 给已有像素增加 1 层护盾消耗 1 积分

  // 查询限制（单次同步只允许有限的读取量与返回量，控制流量）
  MAX_CHUNK_META: 4096, // 一次 meta 查询最多返回的非空区块数（稀疏画布实际远小于此值）
  MAX_CHUNK_KEYS: 64, // 一次区块数据请求最多包含的区块数
  SECTOR_CHUNKS: 16, // 16×16 个区块（1024×1024 像素）组成一个扇区，用于判断视野内是否有变化
  MAX_META_SPAN_CHUNKS: 320, // 单次同步最多覆盖的区块跨度（0.2× 缩放 + 4K 屏也放得下；超出取视野中心，truncated）
};
