'use strict';

/**
 * 游戏核心数值。想调整经济系统、改颜色，只改这里即可（前端会从 /api/meta 自动同步）。
 */
const WORLD_SIZE = 100_000_000; // 画布 100,000,000 × 100,000,000，坐标 0 ~ 99,999,999
const CHUNK_SIZE = 64; // 每 64×64 像素一个区块；一亿正好能被 64 整除

// 16 种颜色
const COLORS = [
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
];

module.exports = {
  WORLD_SIZE,
  CHUNK_SIZE,
  CHUNKS_PER_AXIS: WORLD_SIZE / CHUNK_SIZE,

  COLORS,

  // 经济系统
  START_POINTS: 20, // 新临时账号初始积分
  REGEN_INTERVAL_MS: 15_000, // 每 15 秒 +1 积分（离线也累积，上限为止）
  POINT_CAP: 100, // 积分自动恢复上限
  PAINT_COST: 1, // 绘制 / 改色 / 冲击护盾，每次消耗 1 积分
  SHIELD_COST: 1, // 给已有像素增加 1 层护盾消耗 1 积分

  // 账号：所有账号都是临时账号（无密码、无邮箱），到期后不可再操作
  TEMP_TTL_MS: 7 * 24 * 60 * 60 * 1000, // 临时账号 7 天有效（也是登录凭据的有效期）

  // 查询限制
  MAX_CHUNK_META: 20_000, // 一次 meta 查询最多返回的非空区块数
  MAX_CHUNK_KEYS: 64, // 一次区块数据请求最多包含的区块数
};
