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

// 任务系统：完成任务领取积分奖励（每日任务按北京时间 0 点重置）
// category: daily=每日任务（每天可领一次，day = 当天日期）；once=成就任务（永久一次，day = ''）
// metric: checkin / daily_paint / daily_shield / daily_taken / daily_broke /
//         paint_total / shields_added / taken / broke / colors
const TASKS = [
  // ---- 每日任务 ----
  { id: 'daily_checkin', category: 'daily', metric: 'checkin', target: 1, reward: 30, title: '每日签到', desc: '每天来看看画布，点一下就能领取' },
  { id: 'daily_paint_5', category: 'daily', metric: 'daily_paint', target: 5, reward: 40, title: '每日落笔 ×5', desc: '今天累计落笔 5 次（绘制、改色或冲击护盾都算）' },
  { id: 'daily_paint_20', category: 'daily', metric: 'daily_paint', target: 20, reward: 120, title: '每日落笔 ×20', desc: '今天累计落笔 20 次' },
  { id: 'daily_shield_3', category: 'daily', metric: 'daily_shield', target: 3, reward: 40, title: '每日护盾 ×3', desc: '今天给自己的像素叠加 3 层护盾' },
  { id: 'daily_take_1', category: 'daily', metric: 'daily_taken', target: 1, reward: 50, title: '每日占领 ×1', desc: '今天占领 1 个别人的无护盾像素' },
  { id: 'daily_broke_1', category: 'daily', metric: 'daily_broke', target: 1, reward: 40, title: '每日破盾 ×1', desc: '今天击破 1 层别人的护盾' },
  // ---- 成就任务 ----
  { id: 'once_paint_1', category: 'once', metric: 'paint_total', target: 1, reward: 30, title: '初次落笔', desc: '在画布上落下第一个像素' },
  { id: 'once_paint_10', category: 'once', metric: 'paint_total', target: 10, reward: 60, title: '找到手感', desc: '累计落笔 10 次' },
  { id: 'once_paint_100', category: 'once', metric: 'paint_total', target: 100, reward: 200, title: '小画家', desc: '累计落笔 100 次' },
  { id: 'once_paint_1000', category: 'once', metric: 'paint_total', target: 1000, reward: 1000, title: '像素大师', desc: '累计落笔 1000 次' },
  { id: 'once_shield_1', category: 'once', metric: 'shields_added', target: 1, reward: 30, title: '护盾初体验', desc: '第一次给自己的像素加护盾' },
  { id: 'once_shield_100', category: 'once', metric: 'shields_added', target: 100, reward: 300, title: '铜墙铁壁', desc: '累计叠加 100 层护盾' },
  { id: 'once_take_10', category: 'once', metric: 'taken', target: 10, reward: 100, title: '攻城略地', desc: '累计占领 10 个别人的像素' },
  { id: 'once_break_10', category: 'once', metric: 'broke', target: 10, reward: 100, title: '破盾专家', desc: '累计击破 10 层护盾' },
  { id: 'once_colors_8', category: 'once', metric: 'colors', target: 8, reward: 80, title: '色彩收集者', desc: '用 8 种不同的颜色落笔' },
  { id: 'once_colors_16', category: 'once', metric: 'colors', target: 16, reward: 300, title: '全色调色盘', desc: '用遍全部 16 种颜色落笔' },
];

module.exports = {
  WORLD_SIZE,
  CHUNK_SIZE,
  CHUNKS_PER_AXIS: WORLD_SIZE / CHUNK_SIZE,

  COLORS,
  TASKS,

  // 经济系统
  START_POINTS: 20, // 新临时账号初始积分
  REGEN_INTERVAL_MS: 15_000, // 每 15 秒 +1 积分（离线也累积，上限为止）
  POINT_CAP: 50_000, // 积分自动恢复 / 任务奖励的持有上限
  PAINT_COST: 1, // 绘制 / 改色 / 冲击护盾，每次消耗 1 积分
  SHIELD_COST: 1, // 给已有像素增加 1 层护盾消耗 1 积分

  // 账号：全部永久有效、不会过期
  TEMP_TTL_MS: 0, // 0 = 永不过期；若以后想加有效期，改成毫秒数并在 auth.js 恢复过期判断

  // 查询限制
  MAX_CHUNK_META: 20_000, // 一次 meta 查询最多返回的非空区块数
  MAX_CHUNK_KEYS: 64, // 一次区块数据请求最多包含的区块数
};
