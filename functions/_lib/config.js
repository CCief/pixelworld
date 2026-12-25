// 游戏核心数值（与 server/config.js 保持一致；改数值时两边一起改）
export const G = {
  WORLD_SIZE: 100_000_000,
  CHUNK_SIZE: 64,
  CHUNKS_PER_AXIS: 100_000_000 / 64,

  COLORS: [
    { name: '白', hex: '#FFFFFF' },
    { name: '浅灰', hex: '#D4D4D4' },
    { name: '中灰', hex: '#808080' },
    { name: '深灰', hex: '#333333' },
    { name: '黑', hex: '#000000' },
    { name: '红', hex: '#E63946' },
    { name: '橙', hex: '#F3722C' },
    { name: '黄', hex: '#FFD166' },
    { name: '草绿', hex: '#7CB518' },
    { name: '青绿', hex: '#2A9D8F' },
    { name: '天蓝', hex: '#4CC9F0' },
    { name: '蓝', hex: '#3A86FF' },
    { name: '紫', hex: '#8338EC' },
    { name: '粉', hex: '#FF66C4' },
    { name: '棕', hex: '#8D5524' },
    { name: '米', hex: '#F2E8CF' },
  ],

  // 连续签到递增奖励：第 1 天 +30，之后每天 +10，最高 +100
  CHECKIN_BASE_REWARD: 30,
  CHECKIN_REWARD_STEP: 10,
  CHECKIN_MAX_REWARD: 100,

  // 每日任务池（全部不消耗积分；每天按账号+日期确定性随机抽档）
  DAILY_POOL: {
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
  },

  // 成就任务（永久一次，全部不消耗积分）
  ACHIEVEMENTS: [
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
    { id: 'once_palette_16', metric: 'palette_total', target: 16, reward: 200, title: '全色调色盘', desc: '在调色盘切换过全部 16 种颜色' },
    { id: 'once_claims_10', metric: 'claims_total', target: 10, reward: 50, title: '收获满满', desc: '累计领取 10 次任务奖励' },
    { id: 'once_claims_100', metric: 'claims_total', target: 100, reward: 300, title: '奖励猎人', desc: '累计领取 100 次任务奖励' },
  ],

  // 商店道具
  SHOP_ITEMS: [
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
      desc: '仅能购买一次。购买后在工具栏点击「线画笔」，在画布上点一个点再点另一个点，就能画出直线（带实时预览，支持斜线）。',
    },
  ],

  MAX_LINE_PIXELS: 256,
  REGION_SIZE: 1000,

  START_POINTS: 20,
  REGEN_INTERVAL_MS: 15_000,
  POINT_CAP: 50_000,
  PAINT_COST: 1,
  SHIELD_COST: 1,

  // 查询限制（保护 D1 免费额度：单次同步只允许很小的读取量）
  MAX_CHUNK_META: 1024, // 一次 meta 查询最多返回的非空区块数（= MAX_META_SPAN_CHUNKS²）
  MAX_CHUNK_KEYS: 64, // 一次区块数据请求最多包含的区块数
  SECTOR_CHUNKS: 16, // 16×16 个区块（1024×1024 像素）组成一个扇区，用于判断视野内是否有变化
  MAX_META_SPAN_CHUNKS: 32, // 单次同步最多覆盖的区块跨度；超出时服务器只取视野中心这一块（truncated）
};
