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

  START_POINTS: 20,
  REGEN_INTERVAL_MS: 15_000,
  POINT_CAP: 100,
  PAINT_COST: 1,
  SHIELD_COST: 1,

  TEMP_TTL_MS: 0, // 0 = 永不过期

  MAX_CHUNK_META: 20_000,
  MAX_CHUNK_KEYS: 64,
};
