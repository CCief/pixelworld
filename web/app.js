(() => {
  'use strict';

  // =========================================================================
  // 基础工具
  // =========================================================================

  const $ = (id) => document.getElementById(id);
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));

  function formatInt(n) {
    return Number(n).toLocaleString('en-US');
  }

  /** 积分显示：最多两位小数，整数不带小数点（支持擦除奖励带来的 0.05 这类小数） */
  function round2(n) {
    return Math.round((Number(n) || 0) * 100) / 100;
  }

  function formatNum(n) {
    const v = round2(n);
    if (Number.isInteger(v)) return String(v);
    return v.toFixed(2).replace(/0+$/, '').replace(/\.$/, '');
  }

  // 与后端一致的区域保护价格公式：n × max(0.5, 1 - 0.5 × sqrt(n / 676767))
  function protectPrice(n) {
    const P = protectCfg();
    const rate = Math.max(P.minRate, P.baseRate - P.rateSlope * Math.sqrt(n / P.divisor));
    return round2(n * rate);
  }

  function protectCfg() {
    const P = (state.meta && state.meta.protect) || {};
    return {
      id: P.id || 'protect_pool',
      name: P.name || '区域保护',
      hours: typeof P.hours === 'number' ? P.hours : 5,
      minN: typeof P.minN === 'number' ? P.minN : 1,
      maxN: typeof P.maxN === 'number' ? P.maxN : 100000000,
      divisor: typeof P.divisor === 'number' ? P.divisor : 676767,
      baseRate: typeof P.baseRate === 'number' ? P.baseRate : 1,
      rateSlope: typeof P.rateSlope === 'number' ? P.rateSlope : 0.5,
      minRate: typeof P.minRate === 'number' ? P.minRate : 0.5,
    };
  }

  function formatZoom(z) {
    if (z >= 1) {
      const v = Math.round(z * 10) / 10;
      return '×' + (Number.isInteger(v) ? String(v) : v.toFixed(1));
    }
    return '×' + z.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  }

  /**
   * 极简 DOM 构造器：attrs 里的 onxxx 绑定事件，其余作为 attribute；children 支持字符串与节点。
   */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'text') el.textContent = v;
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      el.append(child.nodeType ? child : document.createTextNode(String(child)));
    }
    return el;
  }

  function normalizeBase(v) {
    return String(v || '').trim().replace(/\/+$/, '');
  }

  function resolveApiBase() {
    try {
      const saved = localStorage.getItem('pw_api_base');
      if (saved !== null) return normalizeBase(saved);
    } catch {
      /* ignore */
    }
    // 本机直接从后端（http://localhost:8787）打开时始终走同源，
    // 这样即使 config.js 里填的是公网隧道地址、隧道暂时没开，本机调试也照常可用。
    const loc = window.location;
    const host = loc.hostname;
    if (
      (loc.protocol === 'http:' || loc.protocol === 'https:') &&
      (host === 'localhost' || host === '127.0.0.1' || host === '[::1]')
    ) {
      return '';
    }
    return normalizeBase(window.PIXELWORLD_API_BASE);
  }

  const API_BASE = resolveApiBase();

  const DEFAULT_ZOOM = 8;
  // 最多缩小到 0.2 倍（1 个像素 = 0.2 CSS 像素）；再小也看不清像素了
  const MIN_ZOOM = 0.2;
  const MAX_ZOOM = 64;
  // 轮询节奏：视野内刚有变化（或自己刚操作）时稍快，平静下来就放慢（省请求、省流量）
  const POLL_ACTIVE_MS = 6000;
  const POLL_IDLE_MS = 20000;
  const POLL_ACTIVE_WINDOW_MS = 30000;
  const CACHE_LIMIT = 2500;
  // 一次同步没拉完（more:true）时，隔一会儿再拉下一批，避免短时间连发大量请求
  const MORE_FOLLOWUP_MS = 350;
  // 自动刷新任务进度（角标）的最小间隔：鼠标扫过像素 / 在线累计时不再频繁请求 /api/tasks
  const TASKS_AUTO_MIN_MS = 15000;

  const FALLBACK_META = {
    startPoints: 20,
    regenIntervalMs: 15000,
    pointCap: 50000,
    paintCost: 1,
    shieldCost: 1,
    worldSize: 100000000,
    shopItems: [],
    lineMaxPixels: 300000,
    rectMaxPixels: 300000,
    shapeMaxCells: 300000,
    maxBrushSize: 16,
    eraseReward: 0.05,
    protect: { id: 'protect_pool', name: '区域保护', hours: 5, minN: 1, maxN: 100000000, divisor: 676767, baseRate: 1, rateSlope: 0.5, minRate: 0.5 },
    eternalUsers: [],
    newbieGift: null,
  };

  // 由 /api/meta 填充
  let WORLD = 100000000;
  let CHUNK = 64;
  let CHUNKS_PER_AXIS = 1562500;
  let COLORS = [];

  const state = {
    meta: null,
    token: null,
    me: null,
    points: 0,
    pointCap: 50000,
    regenIntervalMs: 15000,
    nextPointInMs: null,
    nextPointAt: 0,

    selectedColor: 0,
    tool: 'paint',
    authMode: 'login',

    view: { cx: WORLD / 2, cy: WORLD / 2, zoom: DEFAULT_ZOOM },
    cssW: 0,
    cssH: 0,
    dpr: 1,

    pointer: null,
    hover: { inside: false, x: null, y: null },
    loadedOnce: false,
    apiFailures: 0,
    backoffUntil: 0,
    lastChangeAt: 0,
    serverRev: 0,
    viewSig: null,
    sigView: '',
    tasks: null,

    inventory: {},
    shopItems: [],
    activeItem: null,
    lineStart: null,
    buyingItem: null,
    pointsLocked: false, // 积分锁定的账号：积分固定不变，所有操作都不扣分也不加分（界面不做任何说明）

    // 画笔工具：粗细 / 展开菜单 / 保护选区
    thickness: 1,
    brushMenuOpen: false,
    protections: [], // 自己的保护券 / 生效中的保护
    publicProtections: { areas: [], all: [] }, // 公开的生效中保护（全服）
    pendingProtect: null, // { id, nLeft } 正在画布上框选保护区域
    protectN: 1000, // 商店里上次填写的保护次数
    protectUseId: null, // 正在选择使用方式的保护券 id
  };

  const canvas = $('canvas');
  const ctx = canvas.getContext('2d');

  // 区块缓存
  const chunkCache = new Map(); // key -> { cx, cy, rev, pixels: Map<idx, pixel>, shielded: [], canvas }
  let chunkMeta = new Map(); // key -> { cx, cy, rev }（当前视野内非空区块）
  let refreshTimer = null;
  let refreshInFlight = false;
  let refreshAgain = false;
  let lastWarnAt = 0;

  let actionChain = Promise.resolve();
  let pendingWrites = 0; // 尚未返回的乐观写入数（期间暂停轮询，优先让写入到达后端）
  let pendingCost = 0; // 已在界面上预扣、但后端还没确认的积分
  let mePromise = null;
  let confirmResolver = null;
  let claimingTask = null;
  let tasksLoading = false;
  let tasksRefreshTimer = null;
  let lastTasksAt = 0; // 上次成功拉取任务列表的时间（用于自动刷新节流）
  let drag = null;
  let drawScheduled = false;

  // =========================================================================
  // API / Toast
  // =========================================================================

  async function api(path, { method = 'GET', body, keepalive = false } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    let res;
    try {
      res = await fetch(API_BASE + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        keepalive,
      });
    } catch {
      const err = new Error('无法连接后端服务器，请检查网络或后端地址');
      err.code = 'NETWORK';
      throw err;
    }
    let data = null;
    try {
      data = await res.json();
    } catch {
      /* 非 JSON 响应 */
    }
    if (!res.ok) {
      const err = new Error((data && data.error && data.error.message) || `请求失败（HTTP ${res.status}）`);
      err.code = (data && data.error && data.error.code) || 'HTTP_' + res.status;
      err.status = res.status;
      throw err;
    }
    return data;
  }

  function toast(message, type = 'info', duration = 2400) {
    const box = $('toasts');
    if (!box) return;
    while (box.children.length >= 4) box.firstElementChild.remove();
    const t = document.createElement('div');
    t.className = 'toast toast-' + type;
    t.textContent = message;
    box.append(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 220);
    }, duration);
  }

  function toastError(err) {
    if (err && err.code === 'NO_POINTS') {
      toast('积分不足，稍等片刻会自动恢复', 'warn', 2800);
      return;
    }
    toast((err && err.message) || '操作失败，请重试', err && err.code === 'NETWORK' ? 'error' : 'error', 3000);
  }

  function throttledWarn(msg) {
    const now = Date.now();
    if (now - lastWarnAt < 9000) return;
    lastWarnAt = now;
    toast(msg, 'warn', 2800);
  }

  // =========================================================================
  // 后端连接状态横幅
  // =========================================================================

  function markApiOk() {
    state.apiFailures = 0;
    state.backoffUntil = 0;
    document.body.classList.remove('api-down');
    const banner = $('banner');
    if (banner) banner.classList.add('hidden');
  }

  function markApiFailure(err, initial = false) {
    state.apiFailures += 1;
    // 失败时逐次拉长轮询间隔（最长 60 秒），避免服务器/数据库出问题时还一直在刷
    state.backoffUntil = performance.now() + Math.min(60000, 2000 * Math.pow(2, Math.min(state.apiFailures - 1, 5)));
    if (!initial && state.loadedOnce && state.apiFailures < 2) return;
    const banner = $('banner');
    const text = $('bannerText');
    if (text) {
      if (err && err.code === 'DB_QUOTA') {
        text.textContent = err.message || '今日数据库免费额度已用完，请稍后再来。';
      } else if (err && err.code === 'NETWORK') {
        text.textContent = '无法连接后端服务，请检查网络连接，或点击「配置后端」检查地址。';
      } else if (err && err.code === 'RATE_LIMITED') {
        text.textContent = '操作太快，被服务器限流了，请稍等几秒再试。';
      } else if (err && err.status && err.status !== 404) {
        text.textContent = `后端服务暂时出错（HTTP ${err.status}）：${(err && err.message) || '请稍后再试'}。`;
      } else {
        text.textContent = `无法连接后端服务（HTTP ${(err && err.status) || '?'}）。请点击「配置后端」检查地址，或稍后重试。`;
      }
    }
    if (banner) banner.classList.remove('hidden');
    document.body.classList.add('api-down');
  }

  // =========================================================================
  // 画布绘制
  // =========================================================================

  function requestDraw() {
    if (drawScheduled) return;
    drawScheduled = true;
    requestAnimationFrame(() => {
      drawScheduled = false;
      draw();
    });
  }

  function resizeCanvas() {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(1, rect.width);
    const height = Math.max(1, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const bw = Math.max(1, Math.round(width * dpr));
    const bh = Math.max(1, Math.round(height * dpr));
    if (canvas.width !== bw || canvas.height !== bh) {
      canvas.width = bw;
      canvas.height = bh;
    }
    state.cssW = width;
    state.cssH = height;
    state.dpr = dpr;
    const mz = minZoomForViewport();
    if (state.view.zoom < mz) state.view.zoom = mz;
    requestDraw();
  }

  function draw() {
    if (!state.meta) return;
    const W = state.cssW;
    const H = state.cssH;
    if (!W || !H) return;

    const dpr = state.dpr || 1;
    const zoom = state.view.zoom;
    const cx = state.view.cx;
    const cy = state.view.cy;

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0a0e18';
    ctx.fillRect(0, 0, W, H);

    const left = cx - W / (2 * zoom);
    const top = cy - H / (2 * zoom);
    const sxOf = (wx) => (wx - cx) * zoom + W / 2;
    const syOf = (wy) => (wy - cy) * zoom + H / 2;

    // 1) 绘制视野内的非空区块
    // 以设备像素整数坐标绘制每个区块，相邻区块共用同一条边界（round 同一个表达式），
    // 避免非整数缩放 / 高 DPI 下区块之间出现 1px 缝隙（即放大时看到的黑线）。
    const dprW = Math.round(W * dpr);
    const dprH = Math.round(H * dpr);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.imageSmoothingEnabled = zoom < 1;
    const markSize = Math.max(2, Math.min(4, zoom * 0.26));
    for (const m of chunkMeta.values()) {
      const px0 = Math.round(sxOf(m.cx * CHUNK) * dpr);
      const py0 = Math.round(syOf(m.cy * CHUNK) * dpr);
      const px1 = Math.round(sxOf((m.cx + 1) * CHUNK) * dpr);
      const py1 = Math.round(syOf((m.cy + 1) * CHUNK) * dpr);
      if (px1 < 0 || py1 < 0 || px0 > dprW || py0 > dprH) continue;
      const ch = chunkCache.get(chunkKey(m.cx, m.cy));
      if (!ch) continue;
      ctx.drawImage(ch.canvas, px0, py0, px1 - px0, py1 - py0);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.imageSmoothingEnabled = zoom < 1;

    // 护盾角标（使用 CSS 坐标，配合上面的 dpr 变换）
    if (zoom >= 8) {
      for (const m of chunkMeta.values()) {
        const ch = chunkCache.get(chunkKey(m.cx, m.cy));
        if (!ch || !ch.shielded || !ch.shielded.length) continue;
        for (const sp of ch.shielded) {
          const mx = sxOf(sp.x) + zoom - markSize - 1.5;
          const my = syOf(sp.y) + 1.5;
          ctx.fillStyle = 'rgba(3, 7, 15, 0.78)';
          ctx.fillRect(mx - 1, my - 1, markSize + 2, markSize + 2);
          ctx.fillStyle = barrierActive(sp) ? '#fbbf24' : '#7dd3fc';
          ctx.fillRect(mx, my, markSize, markSize);
        }
      }
    }

    // 2) 放大到像素足够大时绘制网格
    if (zoom >= 8) {
      const startX = Math.max(0, Math.floor(left) - 1);
      const endX = Math.min(WORLD, Math.ceil(left + W / zoom) + 1);
      const startY = Math.max(0, Math.floor(top) - 1);
      const endY = Math.min(WORLD, Math.ceil(top + H / zoom) + 1);
      ctx.strokeStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      for (let x = startX; x <= endX; x++) {
        const sx = Math.round(sxOf(x)) + 0.5;
        if (sx >= -1 && sx <= W + 1) {
          ctx.moveTo(sx, 0);
          ctx.lineTo(sx, H);
        }
      }
      for (let y = startY; y <= endY; y++) {
        const sy = Math.round(syOf(y)) + 0.5;
        if (sy >= -1 && sy <= H + 1) {
          ctx.moveTo(0, sy);
          ctx.lineTo(W, sy);
        }
      }
      ctx.stroke();
    }

    // 2.5) 生效中的区域保护（全服可见的蓝色框）
    drawProtectionAreas(sxOf, syOf);

    // 3) 悬停高亮
    if (state.hover.inside && state.hover.x !== null) {
      const px = sxOf(state.hover.x);
      const py = syOf(state.hover.y);
      if (zoom >= 4) {
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = 'rgba(3, 7, 15, 0.66)';
        ctx.strokeRect(px, py, zoom, zoom);
        ctx.lineWidth = 1.25;
        ctx.strokeStyle = '#ffffff';
        ctx.strokeRect(px, py, zoom, zoom);
      } else {
        const mx = px + zoom / 2;
        const my = py + zoom / 2;
        ctx.lineWidth = 3;
        ctx.strokeStyle = 'rgba(3, 7, 15, 0.7)';
        ctx.beginPath();
        ctx.moveTo(mx - 6, my);
        ctx.lineTo(mx + 6, my);
        ctx.moveTo(mx, my - 6);
        ctx.lineTo(mx, my + 6);
        ctx.stroke();
        ctx.lineWidth = 1.2;
        ctx.strokeStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(mx - 6, my);
        ctx.lineTo(mx + 6, my);
        ctx.moveTo(mx, my - 6);
        ctx.lineTo(mx, my + 6);
        ctx.stroke();
      }
    }

    // 3.5) 画笔预览：起点 → 当前鼠标位置（直线 / 矩形 / 擦除 / 保护选区）
    if (state.lineStart && shapeToolOf(state.tool)) {
      drawShapePreview(sxOf, syOf, zoom);
    }

    // 4) 视野内还没有任何像素时的提示
    if (state.loadedOnce && chunkMeta.size === 0 && !state.hover.inside) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.62)';
      ctx.font = '500 14px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tip = state.me
        ? '这片区域还是空的 —— 点击画布，落下第一颗像素'
        : '这片区域还是空的 —— 登录后点击画布，落下第一颗像素';
      ctx.fillText(window.PW_I18N ? PW_I18N.t(tip) : tip, W / 2, H / 2 + 16);
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
    }
  }

  // =========================================================================
  // 视图变换（平移 / 缩放 / 跳转）
  // =========================================================================

  function updateZoomLabel() {
    const el = $('zoomLabel');
    if (el) el.textContent = formatZoom(state.view.zoom);
  }

  // 最大缩小到 MIN_ZOOM（0.2×）；请求范围由服务器 MAX_META_SPAN_CHUNKS 兜底收敛
  function minZoomForViewport() {
    return MIN_ZOOM;
  }

  function zoomAt(sx, sy, nextZoom) {
    const z = state.view.zoom;
    const nz = clamp(nextZoom, minZoomForViewport(), MAX_ZOOM);
    if (nz === z) return;
    const W = state.cssW;
    const H = state.cssH;
    const wx = state.view.cx + (sx - W / 2) / z;
    const wy = state.view.cy + (sy - H / 2) / z;
    state.view.zoom = nz;
    state.view.cx = clamp(wx - (sx - W / 2) / nz, 0, WORLD);
    state.view.cy = clamp(wy - (sy - H / 2) / nz, 0, WORLD);
    updateZoomLabel();
    updateHover();
    requestDraw();
    scheduleRefresh(140);
  }

  function resetView() {
    state.view.cx = WORLD / 2;
    state.view.cy = WORLD / 2;
    state.view.zoom = DEFAULT_ZOOM;
    updateZoomLabel();
    updateHover();
    requestDraw();
    scheduleRefresh(0);
  }

  function screenToPixel(sx, sy) {
    const zoom = state.view.zoom;
    const wx = Math.floor(state.view.cx + (sx - state.cssW / 2) / zoom);
    const wy = Math.floor(state.view.cy + (sy - state.cssH / 2) / zoom);
    if (wx < 0 || wy < 0 || wx >= WORLD || wy >= WORLD) return null;
    return { x: wx, y: wy };
  }

  function visibleWorldBBox() {
    const zoom = state.view.zoom;
    const W = state.cssW || 1;
    const H = state.cssH || 1;
    const x1 = clamp(Math.floor(state.view.cx - W / (2 * zoom) - CHUNK), 0, WORLD - 1);
    const x2 = clamp(Math.floor(state.view.cx + W / (2 * zoom) + CHUNK), 0, WORLD - 1);
    const y1 = clamp(Math.floor(state.view.cy - H / (2 * zoom) - CHUNK), 0, WORLD - 1);
    const y2 = clamp(Math.floor(state.view.cy + H / (2 * zoom) + CHUNK), 0, WORLD - 1);
    return { x1, y1, x2, y2 };
  }

  // =========================================================================
  // 区块数据：缓存、拉取、同步
  // =========================================================================

  function chunkKey(cx, cy) {
    return cx + ',' + cy;
  }

  function ensureChunk(cx, cy, rev) {
    const key = chunkKey(cx, cy);
    let ch = chunkCache.get(key);
    if (!ch) {
      const c = document.createElement('canvas');
      c.width = CHUNK;
      c.height = CHUNK;
      ch = { cx, cy, rev, pixels: new Map(), shielded: [], canvas: c };
      chunkCache.set(key, ch);
    }
    return ch;
  }

  function rebuildChunkCanvas(ch) {
    const c = ch.canvas.getContext('2d');
    c.clearRect(0, 0, CHUNK, CHUNK);
    const shielded = [];
    for (const px of ch.pixels.values()) {
      const col = COLORS[px.color];
      if (col) {
        c.fillStyle = col.hex;
        c.fillRect(px.x - ch.cx * CHUNK, px.y - ch.cy * CHUNK, 1, 1);
      }
      if (px.shields > 0 || barrierActive(px)) shielded.push(px);
    }
    ch.shielded = shielded;
  }

  function pixelFromDto(d) {
    return {
      x: d.x,
      y: d.y,
      color: d.color,
      shields: d.shields || 0,
      barrier: d.barrier || 0,
      barrierExpires: d.barrierExpires || 0,
      ownerId: d.ownerId,
      ownerName: d.ownerName,
    };
  }

  function pixelFromChunkRow(cx, cy, arr) {
    return {
      x: cx * CHUNK + arr[0],
      y: cy * CHUNK + arr[1],
      color: arr[2],
      shields: arr[3],
      barrier: arr[6] || 0,
      barrierExpires: arr[7] || 0,
      ownerId: arr[4],
      ownerName: arr[5],
    };
  }

  function lineCells(x1, y1, x2, y2) {
    const cells = [];
    const dx = Math.abs(x2 - x1);
    const sx = x1 < x2 ? 1 : -1;
    const dy = -Math.abs(y2 - y1);
    const sy = y1 < y2 ? 1 : -1;
    let err = dx + dy;
    let x = x1;
    let y = y1;
    for (;;) {
      cells.push([x, y]);
      if (x === x2 && y === y2) break;
      const e2 = 2 * err;
      if (e2 >= dy) {
        err += dy;
        x += sx;
      }
      if (e2 <= dx) {
        err += dx;
        y += sy;
      }
    }
    return cells;
  }

  function barrierActive(p, now = Date.now()) {
    return !!p && (Number(p.barrier) || 0) > 0 && (Number(p.barrierExpires) || 0) > now;
  }

  function shapeToolOf(tool) {
    return ['line', 'rect', 'line_erase', 'rect_erase', 'area_protect'].includes(tool) ? tool : null;
  }

  function maxBrush() {
    return (state.meta && state.meta.maxBrushSize) || 16;
  }

  function maxRectPixels() {
    return (state.meta && state.meta.rectMaxPixels) || 300000;
  }

  function maxShapeCells() {
    return (state.meta && state.meta.shapeMaxCells) || 300000;
  }

  function maxLineLen() {
    return (state.meta && state.meta.lineMaxPixels) || 300000;
  }

  function eraseReward() {
    return state.meta && typeof state.meta.eraseReward === 'number' ? state.meta.eraseReward : 0.05;
  }

  function clampThickness(v) {
    const n = Math.round(Number(v) || 1);
    return clamp(n, 1, maxBrush());
  }

  /** 把中心线上的每个点扩展成 thickness×thickness 的方形笔刷（与后端 expandLineCells 完全一致） */
  function expandLineCells(baseCells, thickness) {
    const w = thickness;
    if (w <= 1) return baseCells.map(([x, y]) => [x, y]);
    const start = -Math.floor((w - 1) / 2);
    const end = start + w;
    const seen = new Set();
    const out = [];
    for (const [x, y] of baseCells) {
      for (let dy = start; dy < end; dy++) {
        const ny = y + dy;
        if (ny < 0 || ny >= WORLD) continue;
        for (let dx = start; dx < end; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= WORLD) continue;
          const k = nx + ',' + ny;
          if (seen.has(k)) continue;
          seen.add(k);
          out.push([nx, ny]);
        }
      }
    }
    return out;
  }

  function rectCells(x1, y1, x2, y2) {
    const ax = Math.min(x1, x2);
    const bx = Math.max(x1, x2);
    const ay = Math.min(y1, y2);
    const by = Math.max(y1, y2);
    const out = [];
    for (let y = ay; y <= by; y++) for (let x = ax; x <= bx; x++) out.push([x, y]);
    return out;
  }

  /** 与后端 shapeCellsOf 对应的前端校验：返回 { cells, thickness } 或 { error } */
  function planShapeCells(tool, x1, y1, x2, y2) {
    if (tool === 'line' || tool === 'line_erase') {
      const base = lineCells(x1, y1, x2, y2);
      if (base.length > maxLineLen()) return { error: `直线长 ${base.length} 格，超过上限 ${maxLineLen()} 格` };
      const t = clampThickness(state.thickness);
      const cells = expandLineCells(base, t);
      if (cells.length > maxShapeCells()) {
        return { error: `这条线（粗细 ${t}）覆盖 ${cells.length} 格，超过上限 ${maxShapeCells()} 格` };
      }
      return { cells, thickness: t };
    }
    const w = Math.abs(x2 - x1) + 1;
    const h = Math.abs(y2 - y1) + 1;
    const total = w * h;
    if (total > maxRectPixels()) {
      return { error: `矩形 ${w}×${h} = ${formatInt(total)} 格，超过上限 ${formatInt(maxRectPixels())} 格` };
    }
    return { cells: rectCells(x1, y1, x2, y2), thickness: 1 };
  }

  /** 公开保护是否覆盖这个像素（区域保护看坐标；全体保护看像素归属者） */
  function protectionCover(x, y, ownerId) {
    const pp = state.publicProtections || { areas: [], all: [] };
    let best = null;
    for (const a of pp.areas || []) {
      if (x < a.x1 || x > a.x2 || y < a.y1 || y > a.y2) continue;
      if (!best || a.expiresAt < best.expiresAt) best = { scope: 'area', ...a };
    }
    for (const a of pp.all || []) {
      if (a.userId !== ownerId) continue;
      if (!best || a.expiresAt < best.expiresAt) best = { scope: 'all', ...a };
    }
    return best;
  }

  /** 永久保护像素：属于永久保护名单里的账号（永远不能被其他玩家修改/擦除；本人照常可改可擦） */
  function isEternalPixel(p) {
    if (!p) return false;
    const list = (state.meta && state.meta.eternalUsers) || [];
    if (!list.length) return false;
    const name = String(p.ownerName || '').toLowerCase();
    return list.some((n) => String(n).toLowerCase() === name);
  }

  /** 像素是否受保护；返回原因（eternal / barrier / shield / protection）或 null */
  function pixelProtectedReason(p, x, y, now = Date.now()) {
    if (!p) return null;
    if (isEternalPixel(p)) return 'eternal';
    if (barrierActive(p, now)) return 'barrier';
    if (p.shields > 0) return 'shield';
    if (protectionCover(x, y, p.ownerId)) return 'protection';
    return null;
  }

  /** 擦除时是否被挡下：保护只防别人，自己的像素即使有护盾/屏障/保护也能自己擦 */
  function eraseBlockedReason(p, x, y, now = Date.now()) {
    if (!p) return null;
    if (state.me && p.ownerId === state.me.id) return null;
    return pixelProtectedReason(p, x, y, now);
  }

  function drawShapeAnchor(px, py, zoom, color) {
    const size = Math.max(zoom, 6);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(3, 7, 15, 0.82)';
    ctx.strokeRect(px - 1, py - 1, size + 2, size + 2);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.strokeRect(px, py, size, size);
  }

  function drawProtectionAreas(sxOf, syOf) {
    const areas = (state.publicProtections && state.publicProtections.areas) || [];
    if (!areas.length) return;
    const W = state.cssW;
    const H = state.cssH;
    const zoom = state.view.zoom;
    ctx.save();
    for (const a of areas) {
      const x = sxOf(a.x1);
      const y = syOf(a.y1);
      const w = (a.x2 - a.x1 + 1) * zoom;
      const h = (a.y2 - a.y1 + 1) * zoom;
      if (x + w < 0 || y + h < 0 || x > W || y > H) continue;
      ctx.fillStyle = 'rgba(56, 189, 248, 0.055)';
      ctx.fillRect(x, y, w, h);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.7)';
      ctx.lineWidth = 1.5;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(x + 0.5, y + 0.5, Math.max(0, w - 1), Math.max(0, h - 1));
      ctx.setLineDash([]);
      const label = '区域保护 剩 ' + formatInt(a.nLeft) + ' 次';
      ctx.font = '600 11px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      const tw = ctx.measureText(label).width;
      const lx = Math.max(4, Math.min(W - tw - 12, x + 4));
      const ly = Math.max(18, Math.min(H - 8, y + 16));
      ctx.fillStyle = 'rgba(3, 7, 15, 0.78)';
      ctx.fillRect(lx - 4, ly - 12, tw + 10, 16);
      ctx.fillStyle = '#bae6fd';
      ctx.textAlign = 'left';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(window.PW_I18N ? PW_I18N.t(label) : label, lx, ly);
    }
    ctx.restore();
  }

  function drawShapePreview(sxOf, syOf, zoom) {
    const tool = state.tool;
    const a = state.lineStart;
    if (!a) return;
    const hv = state.hover;
    const hasEnd = hv.inside && hv.x !== null;
    const bx = hasEnd ? hv.x : a.x;
    const by = hasEnd ? hv.y : a.y;
    const ax = sxOf(a.x + 0.5);
    const ay = syOf(a.y + 0.5);
    const tx = sxOf(bx + 0.5);
    const ty = syOf(by + 0.5);
    const plan = planShapeCells(tool === 'area_protect' ? 'rect' : tool, a.x, a.y, bx, by);
    ctx.save();
    if (plan.error) {
      ctx.strokeStyle = 'rgba(251, 113, 133, 0.95)';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.restore();
      drawShapeAnchor(sxOf(a.x), syOf(a.y), zoom, '#fb7185');
      return;
    }
    if (tool === 'area_protect') {
      const lx = sxOf(Math.min(a.x, bx));
      const ly = syOf(Math.min(a.y, by));
      const rx = sxOf(Math.max(a.x, bx) + 1);
      const rb = syOf(Math.max(a.y, by) + 1);
      ctx.fillStyle = 'rgba(251, 191, 36, 0.10)';
      ctx.fillRect(lx, ly, rx - lx, rb - ly);
      ctx.strokeStyle = 'rgba(251, 191, 36, 0.92)';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.strokeRect(lx + 0.5, ly + 0.5, Math.max(0, rx - lx - 1), Math.max(0, rb - ly - 1));
      ctx.restore();
      drawShapeAnchor(sxOf(a.x), syOf(a.y), zoom, '#ffffff');
      if (hasEnd && (bx !== a.x || by !== a.y)) drawShapeAnchor(sxOf(bx), syOf(by), zoom, '#fbbf24');
      return;
    }
    const isErase = tool === 'line_erase' || tool === 'rect_erase';
    if (plan.cells.length > 4000) {
      // 大范围（最多 30 万格）：只画整体轮廓/色带，避免逐格绘制拖慢拖动预览
      ctx.setLineDash([6, 4]);
      const isLineTool2 = tool === 'line' || tool === 'line_erase';
      if (isLineTool2) {
        ctx.strokeStyle = isErase ? 'rgba(251, 113, 133, 0.55)' : 'rgba(94, 234, 212, 0.75)';
        ctx.lineWidth = Math.max(2, Math.min(64, (plan.thickness || state.thickness || 1) * zoom));
        ctx.beginPath();
        ctx.moveTo(ax, ay);
        ctx.lineTo(tx, ty);
        ctx.stroke();
      } else {
        const lx = sxOf(Math.min(a.x, bx));
        const ly = syOf(Math.min(a.y, by));
        const rx = sxOf(Math.max(a.x, bx) + 1);
        const rb = syOf(Math.max(a.y, by) + 1);
        ctx.fillStyle = isErase ? 'rgba(251, 113, 133, 0.16)' : 'rgba(94, 234, 212, 0.14)';
        ctx.fillRect(lx, ly, rx - lx, rb - ly);
        ctx.strokeStyle = isErase ? 'rgba(251, 113, 133, 0.85)' : 'rgba(94, 234, 212, 0.9)';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(lx + 0.5, ly + 0.5, Math.max(0, rx - lx - 1), Math.max(0, rb - ly - 1));
      }
      ctx.restore();
      drawShapeAnchor(sxOf(a.x), syOf(a.y), zoom, '#ffffff');
      if (hasEnd && (bx !== a.x || by !== a.y)) drawShapeAnchor(sxOf(bx), syOf(by), zoom, '#5eead4');
      return;
    }
    if (isErase) {
      for (const [cx, cy] of plan.cells) {
        const p = getPixelAt(cx, cy);
        if (!p) continue;
        const px = sxOf(cx);
        const py = syOf(cy);
        if (eraseBlockedReason(p, cx, cy)) {
          ctx.fillStyle = 'rgba(251, 191, 36, 0.18)';
          ctx.fillRect(px, py, zoom, zoom);
          ctx.strokeStyle = 'rgba(251, 191, 36, 0.85)';
          ctx.lineWidth = Math.max(1, zoom * 0.08);
          ctx.strokeRect(px + 0.5, py + 0.5, Math.max(0, zoom - 1), Math.max(0, zoom - 1));
        } else {
          ctx.fillStyle = 'rgba(251, 113, 133, 0.62)';
          ctx.fillRect(px, py, zoom, zoom);
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
          ctx.lineWidth = Math.max(1, zoom * 0.07);
          ctx.beginPath();
          ctx.moveTo(px + zoom * 0.22, py + zoom * 0.22);
          ctx.lineTo(px + zoom * 0.78, py + zoom * 0.78);
          ctx.moveTo(px + zoom * 0.78, py + zoom * 0.22);
          ctx.lineTo(px + zoom * 0.22, py + zoom * 0.78);
          ctx.stroke();
        }
      }
    } else {
      const color = state.selectedColor;
      const col = COLORS[color] || COLORS[0];
      const meId = state.me ? state.me.id : -1;
      for (const [cx, cy] of plan.cells) {
        const px = sxOf(cx);
        const py = syOf(cy);
        const p = getPixelAt(cx, cy);
        if (p && p.color === color) {
          ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
          ctx.fillRect(px, py, zoom, zoom);
        } else if (p && p.ownerId !== meId && pixelProtectedReason(p, cx, cy)) {
          ctx.fillStyle = 'rgba(251, 191, 36, 0.6)';
          ctx.fillRect(px, py, zoom, zoom);
        } else {
          ctx.globalAlpha = 0.62;
          ctx.fillStyle = col.hex;
          ctx.fillRect(px, py, zoom, zoom);
          ctx.globalAlpha = 1;
        }
      }
    }
    drawShapeAnchor(sxOf(a.x), syOf(a.y), zoom, '#ffffff');
    if (hasEnd && (bx !== a.x || by !== a.y)) drawShapeAnchor(sxOf(bx), syOf(by), zoom, '#5eead4');
    ctx.restore();
  }

  function getPixelAt(x, y) {
    const cx = Math.floor(x / CHUNK);
    const cy = Math.floor(y / CHUNK);
    const ch = chunkCache.get(chunkKey(cx, cy));
    if (!ch) return null;
    const lx = x - cx * CHUNK;
    const ly = y - cy * CHUNK;
    return ch.pixels.get(ly * CHUNK + lx) || null;
  }

  function applyPixelToCache(pixel, rev) {
    if (!pixel || !Number.isFinite(rev)) return;
    const cx = Math.floor(pixel.x / CHUNK);
    const cy = Math.floor(pixel.y / CHUNK);
    const key = chunkKey(cx, cy);
    const ch = ensureChunk(cx, cy, rev);
    const lx = pixel.x - cx * CHUNK;
    const ly = pixel.y - cy * CHUNK;
    ch.pixels.set(ly * CHUNK + lx, pixelFromDto(pixel));
    ch.rev = rev;
    const prev = chunkMeta.get(key);
    if (prev) prev.rev = rev;
    else chunkMeta.set(key, { cx, cy, rev });
    rebuildChunkCanvas(ch);
    requestDraw();
  }

  function pruneChunkCache() {
    if (chunkCache.size <= CACHE_LIMIT) return;
    for (const key of chunkCache.keys()) {
      if (!chunkMeta.has(key)) {
        chunkCache.delete(key);
        if (chunkCache.size <= CACHE_LIMIT - 400) break;
      }
    }
  }

  let pollTimer = null;

  // 自适应轮询：最近 40 秒内有过变化 → 5 秒一次；否则 15 秒一次（页面隐藏时不请求）
  function pollDelay() {
    return performance.now() - state.lastChangeAt < POLL_ACTIVE_WINDOW_MS ? POLL_ACTIVE_MS : POLL_IDLE_MS;
  }

  function pollLoop() {
    clearTimeout(pollTimer);
    pollTimer = setTimeout(() => {
      if (!document.hidden) refreshView();
      pollLoop();
    }, pollDelay());
  }

  function scheduleRefresh(delay = 120) {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      refreshView();
    }, delay);
  }

  // 把 /api/sync 或 /api/chunks/data 返回的区块像素合并进缓存（不会用过期版本覆盖本地更新）
  function applyChunkData(chunks) {
    if (!chunks) return;
    for (const key of Object.keys(chunks)) {
      const data = chunks[key];
      if (!data || !Array.isArray(data.pixels)) continue;
      const parts = key.split(',');
      const cx = Number(parts[0]);
      const cy = Number(parts[1]);
      if (!Number.isInteger(cx) || !Number.isInteger(cy)) continue;
      const existing = chunkCache.get(key);
      if (existing && existing.rev >= data.rev) continue;
      const ch = ensureChunk(cx, cy, data.rev);
      ch.pixels.clear();
      for (const arr of data.pixels) {
        const lx = arr[0];
        const ly = arr[1];
        ch.pixels.set(ly * CHUNK + lx, pixelFromChunkRow(cx, cy, arr));
      }
      ch.rev = data.rev;
      rebuildChunkCanvas(ch);
      const entry = chunkMeta.get(key);
      if (entry) entry.rev = data.rev;
    }
  }

  function applySyncPayload(res) {
    const nextMeta = new Map();
    for (const item of res.chunkMeta || []) {
      nextMeta.set(item[0] + ',' + item[1], { cx: item[0], cy: item[1], rev: item[2] });
    }
    chunkMeta = nextMeta;
    applyChunkData(res.chunks || {});
    if (res.protections && typeof res.protections === 'object') {
      state.publicProtections = {
        areas: Array.isArray(res.protections.areas) ? res.protections.areas : [],
        all: Array.isArray(res.protections.all) ? res.protections.all : [],
      };
    }
  }

  // 视野对应的区块范围键（与服务端 clampChunkBox / chunkBoxKey 的格式一致：cx1,cy1,cx2,cy2）
  function chunkBoxKeyOf(bbox) {
    const c = CHUNK || 64;
    return (
      Math.floor(bbox.x1 / c) + ',' + Math.floor(bbox.y1 / c) + ',' + Math.floor(bbox.x2 / c) + ',' + Math.floor(bbox.y2 / c)
    );
  }

  async function refreshView() {
    if (!state.meta) return;
    if (pendingWrites > 0) {
      scheduleRefresh(250);
      return;
    }
    if (refreshInFlight) {
      refreshAgain = true;
      return;
    }
    if (performance.now() < state.backoffUntil) return;
    refreshInFlight = true;
    try {
      const bbox = visibleWorldBBox();
      const viewKey = chunkBoxKeyOf(bbox);
      // 只上报「当前视野内」已缓存的区块版本：不把视野外的 key 塞进请求体，
      // 来回平移后已缓存的区块也不必重复下载
      const vcx1 = Math.floor(bbox.x1 / CHUNK);
      const vcx2 = Math.floor(bbox.x2 / CHUNK);
      const vcy1 = Math.floor(bbox.y1 / CHUNK);
      const vcy2 = Math.floor(bbox.y2 / CHUNK);
      const have = {};
      for (const [key, ch] of chunkCache) {
        if (ch.cx >= vcx1 && ch.cx <= vcx2 && ch.cy >= vcy1 && ch.cy <= vcy2) have[key] = ch.rev;
      }
      // 一次往返同时拿到视野内区块 meta 和缺失的像素数据。
      // 带上 rev / sig / view 后，如果这一格视野内没有新变化，服务器只回 { unchanged: true }，
      // 只读 1~4 行数据库就够（旧版每次轮询要扫视野内全部像素行，会把 D1 免费额度打爆）。
      const canUseSig = state.sigView === viewKey && state.viewSig !== null;
      const res = await api('/api/sync', {
        method: 'POST',
        body: {
          x1: bbox.x1,
          y1: bbox.y1,
          x2: bbox.x2,
          y2: bbox.y2,
          cx: state.view.cx,
          cy: state.view.cy,
          have,
          rev: state.serverRev,
          sig: canUseSig ? state.viewSig : null,
          view: canUseSig ? viewKey : null,
        },
      });
      if (pendingWrites > 0) {
        // 请求期间用户又落了笔，丢弃这次可能较旧的区块快照，等写入完成后再拉
        refreshAgain = true;
        return;
      }
      if (res && res.unchanged) {
        if (typeof res.rev === 'number') state.serverRev = res.rev;
        if (typeof res.sig === 'number') {
          state.viewSig = res.sig;
          state.sigView = viewKey;
        }
        state.loadedOnce = true;
        markApiOk();
        return;
      }
      applySyncPayload(res);
      state.lastChangeAt = performance.now();
      if (typeof res.rev === 'number') state.serverRev = res.rev;
      if (res.truncated) {
        throttledWarn('当前视野内像素块过多，只显示了部分内容，放大后可查看全部');
      }
      if (res.more) {
        // 还有没拉完的区块：下一轮必须拿完整名单，不能走 unchanged 快路径
        refreshAgain = true;
        state.viewSig = null;
        state.sigView = '';
      } else if (typeof res.sig === 'number') {
        state.viewSig = res.sig;
        state.sigView = viewKey;
      }

      state.loadedOnce = true;
      markApiOk();
      pruneChunkCache();
      updateHover();
      updateInspector();
      requestDraw();
    } catch (err) {
      markApiFailure(err);
    } finally {
      refreshInFlight = false;
      if (refreshAgain) {
        refreshAgain = false;
        setTimeout(() => refreshView(), MORE_FOLLOWUP_MS);
      }
    }
  }

  // =========================================================================
  // 账号 / 积分 UI
  // =========================================================================

  function readToken() {
    try {
      return localStorage.getItem('pw_token') || null;
    } catch {
      return null;
    }
  }

  function clearAuth() {
    state.token = null;
    state.me = null;
    state.points = 0;
    state.nextPointInMs = null;
    state.tasks = null;
    state.inventory = {};
    state.activeItem = null;
    state.lineStart = null;
    state.buyingItem = null;
    state.protections = [];
    state.pendingProtect = null;
    state.protectUseId = null;
    claimingTask = null;
    clearTimeout(tasksRefreshTimer);
    closeTasks();
    closeShop();
    closeBrushMenu();
    resetActivityTracking();
    setTool('paint');
    try {
      localStorage.removeItem('pw_token');
    } catch {
      /* ignore */
    }
  }

  function applyUser(user) {
    state.me = user;
    state.pointsLocked = user.pointsLocked === true;
    state.points = typeof user.points === 'number' ? user.points : 0;
    state.pointCap = typeof user.pointCap === 'number' ? user.pointCap : 50000;
    state.regenIntervalMs = typeof user.regenIntervalMs === 'number' ? user.regenIntervalMs : 15000;
    state.nextPointInMs = typeof user.nextPointInMs === 'number' ? user.nextPointInMs : null;
    state.nextPointAt = performance.now();
    state.inventory = user.inventory && typeof user.inventory === 'object' ? { ...user.inventory } : {};
    if (Array.isArray(user.protections)) state.protections = user.protections.slice();
    if (state.activeItem && ownedQty(state.activeItem) <= 0) state.activeItem = null;
    updateToolLocks();
    syncUseChip();
    syncBrushUI();
    renderShopIfOpen();
  }

  function currentRemainingMs() {
    if (!state.me) return null;
    if (state.points >= state.pointCap) return null;
    if (state.nextPointInMs === null) return null;
    return Math.max(0, state.nextPointInMs - (performance.now() - state.nextPointAt));
  }

  function updatePointsUI() {
    const pv = $('pointsValue');
    if (pv) pv.textContent = formatNum(state.points);
    const rt = $('regenText');
    if (!rt || !state.me) return;
    if (state.pointsLocked) {
      rt.textContent = '';
      return;
    }
    if (state.points >= state.pointCap) {
      rt.textContent = '已满';
      return;
    }
    const rem = currentRemainingMs();
    if (rem === null) {
      rt.textContent = '+1 / ' + Math.round(state.regenIntervalMs / 1000) + 's';
      return;
    }
    if (rem <= 0) {
      rt.textContent = '即将 +1';
      return;
    }
    rt.textContent = '+1 · ' + Math.ceil(rem / 1000) + 's';
  }

  function tickPoints() {
    if (!state.me) return;
    if (state.pointsLocked) {
      updatePointsUI();
      return;
    }
    updatePointsUI();
    // 本地推进自动恢复倒计时（真正扣分/加分仍以后端响应为准，避免每 15 秒多打一次隧道请求）
    let guard = 0;
    while (state.points < state.pointCap && guard++ < 20) {
      const rem = currentRemainingMs();
      if (rem === null || rem > 0) break;
      state.points = Math.min(state.pointCap, state.points + 1);
      if (state.points >= state.pointCap) {
        state.nextPointInMs = null;
      } else {
        state.nextPointInMs = state.regenIntervalMs;
        state.nextPointAt = performance.now();
      }
    }
    updatePointsUI();
  }

  function refreshMe() {
    if (!state.token) return Promise.resolve(null);
    if (mePromise) return mePromise;
    const tokenUsed = state.token;
    mePromise = api('/api/me')
      .then((res) => {
        if (state.token !== tokenUsed) return null;
        const prev = state.me;
        applyUser(res.user);
        if (!prev || prev.id !== res.user.id || prev.username !== res.user.username) {
          renderAuthArea();
          refreshTasks();
        } else {
          updatePointsUI();
        }
        const help = $('helpModal');
        if (help && !help.classList.contains('hidden')) updateHelpStats();
        return res.user;
      })
      .catch((err) => {
        if (state.token !== tokenUsed) return null;
        if (err && err.status === 401) handleSessionLost(err);
        return null;
      })
      .finally(() => {
        mePromise = null;
      });
    return mePromise;
  }

  function handleSessionLost(err) {
    if (!state.token) return;
    const msg = (err && err.message) || '登录已失效，请重新登录';
    clearAuth();
    renderAuthArea();
    updateInspector();
    requestDraw();
    toast(msg, 'warn', 3200);
  }

  function renderAuthArea() {
    const area = $('authArea');
    if (!area) return;
    area.replaceChildren();
    if (state.me) {
      const pill = h(
        'div',
        {
          class: 'points-pill',
          title: `积分会随时间自动恢复（上限 ${formatInt(state.pointCap)}），可在任务栏领取任务奖励，在商店购买道具`,
        },
        h('span', { class: 'coin', 'aria-hidden': 'true' }),
        h('div', { class: 'points-main' }, h('span', { class: 'points-label' }, '积分'), h('strong', { id: 'pointsValue' }, formatNum(state.points))),
        h('span', { class: 'regen', id: 'regenText' }, '')
      );
      const uidText = state.me.uidText || (state.me.uid ? 'UID' + String(state.me.uid).padStart(10, '0') : '');
      const chip = h(
        'div',
        {
          class: 'user-chip',
          title: `账号${uidText ? ' · ' + uidText : ''} · 可用昵称和密码在任意设备登录`,
        },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, (state.me.username || '?').slice(0, 1)),
        h(
          'span',
          { class: 'user-meta' },
          h('span', { class: 'username' }, state.me.username),
          uidText ? h('span', { class: 'uid', id: 'myUid' }, uidText) : null
        )
      );
      area.append(
        pill,
        h(
          'button',
          {
            class: 'btn btn-ghost task-btn',
            type: 'button',
            id: 'openTasksBtn',
            title: '任务栏：完成任务领取积分奖励',
            onclick: openTasks,
          },
          '任务',
          h('span', { class: 'task-badge hidden', id: 'taskBadge' }, '0')
        ),
        h('button', { class: 'btn btn-ghost', type: 'button', id: 'openShopBtn', title: '商店：用积分购买护盾、屏障、线画笔等道具', onclick: openShop }, '商店'),
        h('button', { class: 'btn btn-ghost help-btn', type: 'button', onclick: openHelp }, '玩法'),
        chip,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: logout }, '退出'),
        window.PW_I18N ? PW_I18N.langButton() : null
      );
      updatePointsUI();
      updateTaskBadge();
    } else {
      area.append(
        h('button', { class: 'btn btn-ghost help-btn', type: 'button', onclick: openHelp }, '玩法'),
        h('button', { class: 'btn btn-primary', type: 'button', id: 'headerAuthBtn', onclick: () => openAuth('login') }, '登录 / 注册'),
        window.PW_I18N ? PW_I18N.langButton() : null
      );
    }
    if (window.PW_I18N) PW_I18N.refresh();
  }

  function acceptAuth(res, message) {
    state.token = res.token;
    try {
      localStorage.setItem('pw_token', res.token);
    } catch {
      /* ignore */
    }
    applyUser(res.user);
    resetActivityTracking();
    closeModal($('authModal'));
    renderAuthArea();
    refreshTasks();
    updateInspector();
    requestDraw();
    toast(message, 'success', 3000);
  }

  function authFail(msg) {
    const errBox = $('authError');
    errBox.textContent = msg;
    errBox.classList.remove('hidden');
  }

  function hideAuthError() {
    const errBox = $('authError');
    if (errBox) errBox.classList.add('hidden');
  }

  function setAuthMode(mode) {
    state.authMode = mode === 'register' ? 'register' : 'login';
    const isRegister = state.authMode === 'register';
    document.querySelectorAll('#authModal [data-auth-tab]').forEach((tab) => {
      const on = tab.dataset.authTab === state.authMode;
      tab.classList.toggle('active', on);
      tab.setAttribute('aria-selected', String(on));
    });
    $('authConfirmField').classList.toggle('hidden', !isRegister);
    $('authPassword').setAttribute('autocomplete', isRegister ? 'new-password' : 'current-password');
    $('authPassword').setAttribute('placeholder', isRegister ? '6~64 位，建议字母 + 数字' : '输入密码');
    $('authSubmit').textContent = isRegister ? '注册并进入' : '登录';
    hideAuthError();
  }

  function openAuth(mode) {
    setAuthMode(mode || 'login');
    const pwd = $('authPassword');
    if (pwd) pwd.value = '';
    const cf = $('authConfirm');
    if (cf) cf.value = '';
    openModal($('authModal'));
  }

  async function onAuthSubmit(e) {
    e.preventDefault();
    hideAuthError();
    const isRegister = state.authMode === 'register';
    const username = $('authUsername').value.trim();
    const password = $('authPassword').value;
    const btn = $('authSubmit');
    if (btn.disabled) return;
    if (!username) return authFail('请输入昵称');
    if (!/^[A-Za-z0-9_\-\u4e00-\u9fa5]{2,16}$/.test(username)) {
      return authFail('昵称需为 2~16 位中文、字母、数字、下划线或短横线');
    }
    if (!password) return authFail('请输入密码');
    if (isRegister) {
      if (password.length < 6) return authFail('密码至少 6 位');
      if (password.length > 64) return authFail('密码最多 64 位');
      if ($('authConfirm').value !== password) return authFail('两次输入的密码不一致');
    }
    btn.disabled = true;
    btn.textContent = isRegister ? '正在注册…' : '登录中…';
    try {
      const res = await api(isRegister ? '/api/account/register' : '/api/account/login', {
        method: 'POST',
        body: { username, password },
      });
      $('authPassword').value = '';
      $('authConfirm').value = '';
      const startPoints = state.meta ? state.meta.startPoints : 20;
      const giftCards = isRegister
        ? (res.user.protections || []).filter((p) => p.kind === 'newbie' && !p.used)
        : [];
      const giftNote = giftCards.length
        ? `，并获赠 ${giftCards.length} 张 ${giftCards[0].hours} 小时${giftCards[0].name}（每张可抵挡 ${formatInt(giftCards[0].nTotal)} 次）`
        : '';
      acceptAuth(
        res,
        isRegister
          ? `账号「${res.user.username}」注册成功${res.user.uidText ? `，你的编号是 ${res.user.uidText}` : ''}，赠送 ${startPoints} 积分${giftNote}！`
          : `欢迎回来，${res.user.username}！`
      );
    } catch (err) {
      authFail(err && err.message ? err.message : '操作失败，请重试');
    } finally {
      btn.disabled = false;
      btn.textContent = state.authMode === 'register' ? '注册并进入' : '登录';
    }
  }

  async function logout() {
    const ok = await confirmAction({
      title: '退出登录？',
      message: '退出后会回到未登录状态；像素、积分、道具和护盾都保留在这个账号里，之后随时可以用昵称和密码重新登录。',
      okText: '退出登录',
      cancelText: '取消',
    });
    if (!ok) return;
    // 先清本地登录态并立即更新界面，注销请求在后台发出
    const req = api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
    clearAuth();
    renderAuthArea();
    updateInspector();
    requestDraw();
    toast('已退出登录，欢迎随时回来', 'info', 2200);
    void req;
  }

  // =========================================================================
  // 免费活动上报（在线时长 / 探索新区域 / 观察像素 / 调色盘；全部不消耗积分）
  // =========================================================================

  const ACTIVITY_REPORT_SECONDS = 60; // 每 60 秒上报一次在线（服务端每次最多累加 60 秒）
  // 同一账号两次活动上报的最小间隔：鼠标扫过新像素 / 跨区域时不再频繁上报
  const ACTIVITY_MIN_GAP_MS = 20000;
  const ACTIVITY_REGION_GAP_MS = 5000;
  const activity = {
    day: '',
    lastTickAt: 0,
    pendingSeconds: 0,
    inspected: new Set(),
    paletteMask: 0,
    sentInspected: 0,
    sentPalette: 0,
    sentRegion: '',
    lastSentAt: 0,
    sending: false,
  };

  function beijingDay() {
    return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10);
  }

  function resetActivityTracking() {
    activity.day = beijingDay();
    activity.pendingSeconds = 0;
    activity.inspected.clear();
    activity.paletteMask = 0;
    activity.sentInspected = 0;
    activity.sentPalette = 0;
    activity.sentRegion = '';
    activity.lastSentAt = 0;
    activity.lastTickAt = performance.now();
  }

  function myRegionKey() {
    const size = state.meta && state.meta.regionSize ? state.meta.regionSize : 1000;
    return Math.floor(state.view.cx / size) + ',' + Math.floor(state.view.cy / size);
  }

  function popcount32(mask) {
    let n = 0;
    let m = mask >>> 0;
    while (m) {
      m &= m - 1;
      n++;
    }
    return n;
  }

  function activityDirty() {
    if (activity.inspected.size > activity.sentInspected && activity.inspected.size >= 1) return true;
    if (popcount32(activity.paletteMask) > activity.sentPalette) return true;
    return false;
  }

  function reportActivity({ force = false, keepalive = false } = {}) {
    if (!state.me || !state.token) return;
    if (activity.day !== beijingDay()) resetActivityTracking();
    const now = performance.now();
    if (activity.sending && !keepalive) return;
    const seconds = Math.floor(activity.pendingSeconds);
    const region = myRegionKey();
    const insp = Math.min(activity.inspected.size, 100000);
    const paletteCount = popcount32(activity.paletteMask);
    const regionChanged =
      state.loadedOnce &&
      activity.sentRegion !== '' &&
      region !== activity.sentRegion &&
      now - activity.lastSentAt >= ACTIVITY_REGION_GAP_MS;
    const timeDue = seconds >= ACTIVITY_REPORT_SECONDS;
    const dirtyDue = activityDirty() && now - activity.lastSentAt >= ACTIVITY_MIN_GAP_MS;
    const hasSomething =
      seconds > 0 || insp > activity.sentInspected || paletteCount > activity.sentPalette || region !== activity.sentRegion;
    if (!force && !timeDue && !regionChanged && !dirtyDue) return;
    if (!hasSomething && !force) return;

    activity.sending = true;
    activity.lastSentAt = now;
    const payload = {
      online: seconds,
      cx: Math.round(state.view.cx * 100) / 100,
      cy: Math.round(state.view.cy * 100) / 100,
      inspected: insp,
      paletteMask: activity.paletteMask >>> 0,
    };
    // 先本地记账：即使请求失败，下次也会带更大的累计值（服务端按累加 / max / OR 处理）
    activity.pendingSeconds = Math.max(0, activity.pendingSeconds - seconds);
    activity.sentRegion = region;
    activity.sentInspected = Math.max(activity.sentInspected, insp);
    activity.sentPalette = Math.max(activity.sentPalette, paletteCount);
    const tokenUsed = state.token;
    api('/api/activity', { method: 'POST', body: payload, keepalive })
      .then((res) => {
        if (state.token !== tokenUsed) return;
        if (res && (res.newRegion || (res.day && res.day === activity.day))) scheduleTasksRefresh(500);
      })
      .catch(() => {})
      .finally(() => {
        activity.sending = false;
      });
  }

  function tickActivity() {
    if (!state.me || document.hidden) {
      activity.lastTickAt = performance.now();
      return;
    }
    if (activity.day !== beijingDay()) resetActivityTracking();
    const now = performance.now();
    const dt = Math.min(20, Math.max(0, (now - activity.lastTickAt) / 1000));
    activity.lastTickAt = now;
    activity.pendingSeconds = Math.min(60, activity.pendingSeconds + dt);
    const region = myRegionKey();
    const timeDue = activity.pendingSeconds >= ACTIVITY_REPORT_SECONDS;
    const regionChanged =
      state.loadedOnce &&
      activity.sentRegion !== '' &&
      region !== activity.sentRegion &&
      now - activity.lastSentAt >= ACTIVITY_REGION_GAP_MS;
    const dirtyDue = activityDirty() && now - activity.lastSentAt >= ACTIVITY_MIN_GAP_MS;
    if (timeDue || regionChanged || dirtyDue) reportActivity();
  }

  // =========================================================================
  // 任务栏
  // =========================================================================

  function taskClaimableCount() {
    return state.tasks && typeof state.tasks.claimableCount === 'number' ? state.tasks.claimableCount : 0;
  }

  function updateTaskBadge() {
    const badge = $('taskBadge');
    if (!badge) return;
    const n = taskClaimableCount();
    badge.textContent = n > 99 ? '99+' : String(n);
    badge.classList.toggle('hidden', n <= 0);
  }

  function applyTasks(res) {
    if (!res || !Array.isArray(res.tasks)) return false;
    state.tasks = res;
    updateTaskBadge();
    const drawer = $('taskDrawer');
    if (drawer && !drawer.classList.contains('hidden')) renderTasks();
    return true;
  }

  async function refreshTasks() {
    if (!state.token) {
      state.tasks = null;
      updateTaskBadge();
      const drawer = $('taskDrawer');
      if (drawer && !drawer.classList.contains('hidden')) renderTasks();
      return;
    }
    if (tasksLoading) return;
    tasksLoading = true;
    const tokenUsed = state.token;
    try {
      const res = await api('/api/tasks');
      if (state.token !== tokenUsed) return;
      applyTasks(res);
      lastTasksAt = Date.now();
    } catch (err) {
      if (state.token !== tokenUsed) return;
      if (err && err.status === 401) handleSessionLost(err);
    } finally {
      tasksLoading = false;
    }
  }

  // 自动刷新任务列表（活动上报 / 操作后调用）：两次之间至少间隔 TASKS_AUTO_MIN_MS，
  // 避免鼠标扫过像素时「每分钟几十次 /api/tasks」；打开任务栏时仍直接拉最新
  function scheduleTasksRefresh(delay = 900) {
    if (!state.token) return;
    const wait = Math.max(delay, TASKS_AUTO_MIN_MS - (Date.now() - lastTasksAt));
    clearTimeout(tasksRefreshTimer);
    tasksRefreshTimer = setTimeout(() => {
      refreshTasks();
    }, Math.max(0, wait));
  }

  function formatDuration(sec) {
    const s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + ' 秒';
    const m = Math.floor(s / 60);
    const r = s % 60;
    if (m < 60) return r ? `${m} 分 ${r} 秒` : `${m} 分钟`;
    const h = Math.floor(m / 60);
    const mm = m % 60;
    return mm ? `${h} 小时 ${mm} 分` : `${h} 小时`;
  }

  function taskCountText(t) {
    if (t.unit === 'seconds') return formatDuration(t.progress) + ' / ' + formatDuration(t.target);
    return t.progress + '/' + t.target;
  }

  function renderTaskItem(t) {
    const pct = t.target > 0 ? Math.min(100, Math.round((t.progress / t.target) * 100)) : 100;
    const cls =
      'task-item' +
      (t.claimable ? ' claimable' : '') +
      (t.claimed ? ' claimed' : '') +
      (t.progress >= t.target ? ' done' : '');
    const busy = claimingTask === t.id;
    let btn;
    if (t.claimed) {
      btn = h('button', { class: 'btn btn-small task-claim btn-ghost', type: 'button', disabled: true }, '已领取');
    } else if (t.claimable) {
      btn = h(
        'button',
        {
          class: 'btn btn-small task-claim btn-primary',
          type: 'button',
          'data-task-claim': t.id,
          disabled: busy || claimingTask !== null,
          onclick: () => claimTask(t.id),
        },
        busy ? '领取中…' : '领取'
      );
    } else {
      btn = h('button', { class: 'btn btn-small task-claim btn-ghost', type: 'button', disabled: true }, '进行中');
    }
    return h(
      'div',
      { class: cls, 'data-task-id': t.id },
      h(
        'div',
        { class: 'task-main' },
        h(
          'div',
          { class: 'task-top' },
          h('span', { class: 'task-title' }, t.title),
          h('span', { class: 'task-reward' }, '+' + t.reward + ' 积分')
        ),
        h('div', { class: 'task-desc' }, t.desc),
        h(
          'div',
          { class: 'task-progress' },
          h('div', { class: 'task-bar', role: 'presentation' }, h('span', { style: 'width:' + pct + '%' })),
          h('span', { class: 'task-count' }, taskCountText(t))
        )
      ),
      btn
    );
  }

  function renderTasks() {
    const body = $('taskBody');
    if (!body) return;
    const summary = $('taskSummary');
    if (!state.me) {
      if (summary) summary.textContent = '登录后即可查看任务与奖励';
      body.replaceChildren(h('div', { class: 'task-empty' }, '登录后，完成每日任务与成就任务就能领取积分奖励（所有任务都不需要消耗积分）。'));
      return;
    }
    if (!state.tasks) {
      if (summary) summary.textContent = '正在加载任务…';
      body.replaceChildren(h('div', { class: 'task-empty' }, '正在加载任务…'));
      return;
    }
    const tasks = state.tasks.tasks || [];
    const daily = tasks.filter((t) => t.category === 'daily');
    const once = tasks.filter((t) => t.category === 'once');
    const claimable = tasks.filter((t) => t.claimable).length;
    if (summary) {
      summary.textContent =
        claimable > 0
          ? `有 ${claimable} 个奖励可以领取 · 每日任务每天随机刷新（北京时间 0 点）`
          : '完成每日任务与成就任务，领取积分奖励（都不用花积分）';
    }
    body.replaceChildren(
      h(
        'div',
        { class: 'task-section-title' },
        '每日任务',
        h('span', null, '随机刷新 · 每日 0 点重置（北京时间）')
      ),
      ...daily.map(renderTaskItem),
      h(
        'div',
        { class: 'task-section-title' },
        '成就任务',
        h('span', null, `已领取 ${once.filter((t) => t.claimed).length} / ${once.length}`)
      ),
      ...once.map(renderTaskItem)
    );
  }

  function openTasks() {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const drawer = $('taskDrawer');
    if (!drawer) return;
    drawer.classList.remove('hidden');
    renderTasks();
    refreshTasks();
  }

  function closeTasks() {
    const drawer = $('taskDrawer');
    if (drawer) drawer.classList.add('hidden');
  }

  // =========================================================================
  // 商店与道具
  // =========================================================================

  function shopItemById(id) {
    if (id === protectCfg().id) return null;
    return (state.shopItems || []).find((it) => it.id === id) || null;
  }

  function ownedQty(id) {
    return Math.max(0, Number(state.inventory && state.inventory[id]) || 0);
  }

  function lineBrushOwned() {
    return ownedQty('line_brush') > 0;
  }

  function rectBrushOwned() {
    return ownedQty('rect_brush') > 0;
  }

  function composeShopItem(it) {
    const qty = ownedQty(it.id);
    const isBuying = state.buyingItem === it.id;
    let buyBtn;
    if (!it.repeatable && qty > 0) {
      buyBtn = h('button', { class: 'btn btn-small btn-ghost', type: 'button', disabled: true }, '已拥有');
    } else {
      buyBtn = h(
        'button',
        {
          class: 'btn btn-small shop-buy ' + (canAfford(it.price) ? 'btn-primary' : 'btn-ghost'),
          type: 'button',
          'data-buy-item': it.id,
          disabled: isBuying || state.buyingItem !== null,
          onclick: () => buyItem(it.id),
        },
        isBuying ? '购买中…' : `购买 · ${formatNum(it.price)} 积分`
      );
    }
    let useBtn = null;
    if (it.kind === 'tool') {
      if (qty > 0) {
        useBtn = h(
          'button',
          { class: 'btn btn-small shop-use btn-ghost', type: 'button', onclick: () => startBrushFromShop(it.id) },
          '去使用'
        );
      }
    } else if (qty > 0) {
      useBtn = h('button', { class: 'btn btn-small shop-use', type: 'button', onclick: () => selectItemForUse(it.id) }, '使用');
    }
    const tags = [];
    if (it.kind === 'shield') tags.push(`防护 ${formatInt(it.hits)} 次攻击`);
    else if (it.kind === 'barrier') tags.push(`1 小时内防护 ${formatInt(it.hits)} 次攻击`);
    else if (it.kind === 'tool') tags.push('永久解锁');
    tags.push(it.repeatable === false ? '仅能购买一次' : '可叠加购买');
    return h(
      'div',
      { class: 'shop-item' + (qty > 0 ? ' owned' : ''), 'data-shop-item': it.id },
      h(
        'div',
        { class: 'shop-item-top' },
        h(
          'div',
          { class: 'shop-name-wrap' },
          h('span', { class: 'shop-name' }, it.name),
          h('span', { class: 'shop-price' }, formatNum(it.price) + ' 积分')
        ),
        h('span', { class: 'shop-qty' + (qty > 0 ? '' : ' hidden') }, '持有 ×' + qty)
      ),
      h('div', { class: 'shop-desc' }, it.desc),
      h('div', { class: 'shop-tags' }, ...tags.map((t) => h('span', { class: 'shop-tag' }, t))),
      h('div', { class: 'shop-actions' }, buyBtn, useBtn)
    );
  }

  function parseProtectN() {
    const P = protectCfg();
    const raw = String(state.protectN === null || state.protectN === undefined ? '' : state.protectN).trim();
    if (!/^\d{1,9}$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isSafeInteger(n) || n < P.minN || n > P.maxN) return null;
    return n;
  }

  /** 商店里的「区域保护」卡片：自选 n（1 ~ 100000000），实时显示公式价格 */
  function composeProtectCard() {
    const P = protectCfg();
    const priceEl = h('b', { id: 'protectPrice' }, '—');
    const hintEl = h('div', { class: 'protect-hint', id: 'protectHint' }, '');
    const buyBtn = h(
      'button',
      { class: 'btn btn-primary shop-buy protect-buy', type: 'button', id: 'protectBuyBtn', 'data-buy-item': P.id },
      '购买'
    );
    const input = h('input', {
      id: 'protectNInput',
      class: 'protect-n-input',
      type: 'number',
      inputmode: 'numeric',
      min: String(P.minN),
      max: String(P.maxN),
      step: '1',
      placeholder: '填写次数 n',
      title: `可抵挡的攻击次数 n（${P.minN} ~ ${formatInt(P.maxN)}）`,
      value: state.protectN === null || state.protectN === undefined ? '' : String(state.protectN),
    });
    function refresh() {
      const n = parseProtectN();
      const buying = state.buyingItem === P.id;
      if (!n) {
        priceEl.textContent = '—';
        hintEl.textContent = `请输入 ${P.minN} ~ ${formatInt(P.maxN)} 之间的整数次数 n`;
        hintEl.classList.add('warn');
        buyBtn.disabled = true;
        buyBtn.textContent = '购买';
        return;
      }
      const price = protectPrice(n);
      priceEl.textContent = formatNum(price);
      hintEl.classList.remove('warn');
      hintEl.textContent = `n = ${formatInt(n)} → 单价 ${formatNum(price / n)} 积分/次 · 共 ${P.hours} 小时`;
      buyBtn.textContent = buying ? '购买中…' : `购买 · ${formatNum(price)} 积分`;
      buyBtn.disabled = buying || state.buyingItem !== null || !canAfford(price);
    }
    input.addEventListener('input', () => {
      state.protectN = input.value;
      refresh();
    });
    buyBtn.addEventListener('click', () => buyProtection());
    refresh();
    return h(
      'div',
      { class: 'shop-item protect-card', 'data-shop-item': P.id },
      h(
        'div',
        { class: 'shop-item-top' },
        h('div', { class: 'shop-name-wrap' }, h('span', { class: 'shop-name' }, P.name), h('span', { class: 'shop-price' }, '自选次数')),
        h('span', { class: 'shop-qty' }, `${P.hours} 小时`)
      ),
      h(
        'div',
        { class: 'shop-desc' },
        `使用后可保护「你当前拥有的全部像素」或「在画布上框选的矩形区域」${P.hours} 小时，期间共抵挡 n 次攻击（护盾/屏障之后的新外层，优先消耗）。` +
          `价格 = n × max(0.5, 1 − 0.5×√(n/676767))，购买前先填 n（${P.minN} ~ ${formatInt(P.maxN)}）。`
      ),
      h('div', { class: 'protect-row' }, h('label', { class: 'protect-n-wrap' }, h('span', null, '次数 n'), input), h('div', { class: 'protect-price-wrap' }, h('span', null, '价格'), priceEl, h('span', null, '积分'))),
      hintEl,
      h('div', { class: 'shop-actions' }, buyBtn)
    );
  }

  function composeProtectionList() {
    const P = protectCfg();
    const now = Date.now();
    const rows = [];
    for (const p of state.protections || []) {
      const pName = p.name || P.name;
      const pHours = typeof p.hours === 'number' ? p.hours : P.hours;
      if (!p.used) {
        rows.push(
          h(
            'div',
            { class: 'prot-item', 'data-protect-id': p.id },
            h(
              'div',
              { class: 'prot-main' },
              h('b', null, `${pName}（未使用）`),
              h('span', null, `可抵挡 ${formatInt(p.nLeft)} 次 · 生效后持续 ${pHours} 小时`)
            ),
            h('button', { class: 'btn btn-small shop-use', type: 'button', onclick: () => openProtectUseModal(p.id) }, '使用')
          )
        );
      } else if (p.expiresAt > now && p.nLeft > 0) {
        const mins = Math.max(1, Math.ceil((p.expiresAt - now) / 60000));
        const label = p.mode === 'all' ? `${pName} · 全体保护（生效中）` : `${pName} · 区域保护（生效中）`;
        rows.push(
          h(
            'div',
            { class: 'prot-item active' },
            h('div', { class: 'prot-main' }, h('b', null, label), h('span', null, `剩余 ${formatInt(p.nLeft)} 次 · ${mins} 分钟后失效`))
          )
        );
      }
    }
    if (!rows.length) return null;
    return h(
      'div',
      { class: 'prot-list' },
      h('div', { class: 'task-section-title' }, '我的保护', h('span', null, '点「使用」选择保护方式')),
      ...rows
    );
  }

  function renderShop() {
    const body = $('shopBody');
    if (!body) return;
    const summary = $('shopSummary');
    if (!state.me) {
      if (summary) summary.textContent = '登录后即可用积分购买道具';
      body.replaceChildren(h('div', { class: 'task-empty' }, '登录后即可用积分购买道具。'));
      return;
    }
    if (!state.shopItems.length) {
      body.replaceChildren(h('div', { class: 'task-empty' }, '商店正在进货，稍后再来看看…'));
      return;
    }
    if (summary) summary.textContent = `当前积分 ${formatNum(state.points)} · 道具使用不消耗积分`;
    const stackables = state.shopItems.filter((it) => it.repeatable !== false);
    const uniques = state.shopItems.filter((it) => it.repeatable === false);
    const activeEl = document.activeElement;
    const keepFocus = activeEl && activeEl.id === 'protectNInput';
    const selStart = keepFocus && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
    const protList = composeProtectionList();
    body.replaceChildren(
      h(
        'div',
        { class: 'shop-wallet' },
        h('span', { class: 'coin', 'aria-hidden': 'true' }),
        h('span', null, '可用积分 ', h('b', null, formatNum(state.points)))
      ),
      ...(protList ? [protList] : []),
      composeProtectCard(),
      h('div', { class: 'task-section-title' }, '可叠加道具', h('span', null, '用积分购买，可重复堆叠')),
      ...stackables.map(composeShopItem),
      h('div', { class: 'task-section-title' }, '一次性道具', h('span', null, '永久解锁')),
      ...uniques.map(composeShopItem),
      h(
        'p',
        { class: 'shop-foot' },
        '提示：护盾 / 厚护盾 / 屏障 点击「使用」后再点击你自己的像素生效；区域保护在「我的保护」里点「使用」选择保护全部像素或框选区域。擦除类工具在「画笔」菜单里，不消耗积分，擦除像素还能获得积分（自己的像素带保护也能擦，保护只挡别人）。'
      )
    );
    if (keepFocus) {
      const input = $('protectNInput');
      if (input) {
        input.focus();
        try {
          if (selStart !== null) input.setSelectionRange(selStart, selStart);
        } catch {
          /* ignore */
        }
      }
    }
  }

  function renderShopIfOpen() {
    const drawer = $('shopDrawer');
    if (drawer && !drawer.classList.contains('hidden')) renderShop();
  }

  function openShop() {
    if (!state.me) {
      openAuth('login');
      return;
    }
    closeTasks();
    closeBrushMenu();
    const drawer = $('shopDrawer');
    if (!drawer) return;
    drawer.classList.remove('hidden');
    renderShop();
  }

  function closeShop() {
    const drawer = $('shopDrawer');
    if (drawer) drawer.classList.add('hidden');
  }

  function startBrushFromShop(itemId) {
    if (itemId === 'rect_brush') {
      if (!rectBrushOwned()) {
        toast('先在商店购买面画笔（400 积分）', 'info');
        return;
      }
      closeShop();
      setTool('rect');
      toast('面画笔已就绪：依次点击两个对角点画出长方形（带实时预览）', 'success', 2400);
      return;
    }
    if (!lineBrushOwned()) {
      toast('先在商店购买线画笔（200 积分）', 'info');
      return;
    }
    closeShop();
    setTool('line');
    toast('线画笔已就绪：可调整粗细，依次点击两个点画出直线（带实时预览）', 'success', 2400);
  }

  async function buyItem(itemId) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const it = shopItemById(itemId);
    if (!it || state.buyingItem) return;
    if (!canAfford(it.price)) {
      toast(`积分不足，购买「${it.name}」需要 ${formatNum(it.price)} 积分`, 'warn', 2600);
      return;
    }
    state.buyingItem = itemId;
    renderShopIfOpen();
    try {
      const res = await api('/api/shop/buy', { method: 'POST', body: { itemId } });
      state.inventory = res.inventory && typeof res.inventory === 'object' ? { ...res.inventory } : state.inventory;
      applyPointsFromResponse(res, 0);
      updateToolLocks();
      syncUseChip();
      toast(
        state.pointsLocked
          ? `已购买「${it.name}」×1`
          : `已购买「${it.name}」×1（-${formatNum(it.price)} 积分）`,
        'success',
        2200
      );
      if (itemId === 'line_brush') toast('线画笔已解锁：在「画笔」菜单选择「线画笔」，可调粗细', 'info', 3000);
      if (itemId === 'rect_brush') toast('面画笔已解锁：在「画笔」菜单选择「面画笔」画长方形', 'info', 3000);
    } catch (err) {
      if (err && err.status === 401) handleSessionLost(err);
      else toastError(err);
      refreshMe();
    } finally {
      state.buyingItem = null;
      renderShopIfOpen();
    }
  }

  async function buyProtection() {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const P = protectCfg();
    if (state.buyingItem) return;
    const n = parseProtectN();
    if (!n) {
      toast(`保护次数 n 需为 ${P.minN} ~ ${formatInt(P.maxN)} 之间的整数`, 'warn', 2600);
      return;
    }
    const price = protectPrice(n);
    if (!canAfford(price)) {
      toast(`积分不足：n=${formatInt(n)} 需要 ${formatNum(price)} 积分，当前只有 ${formatNum(state.points)} 积分`, 'warn', 3000);
      return;
    }
    state.buyingItem = P.id;
    renderShopIfOpen();
    try {
      const res = await api('/api/shop/buy', { method: 'POST', body: { itemId: P.id, n } });
      if (Array.isArray(res.protections)) state.protections = res.protections.slice();
      applyPointsFromResponse(res, 0);
      toast(
        state.pointsLocked
          ? `已购买「${P.name}」×1（可抵挡 ${formatInt(n)} 次）。在「我的保护」里点「使用」选择保护方式`
          : `已购买「${P.name}」×1（可抵挡 ${formatInt(n)} 次，-${formatNum(res.charged || price)} 积分）。在「我的保护」里点「使用」选择保护方式`,
        'success',
        3600
      );
    } catch (err) {
      if (err && err.status === 401) handleSessionLost(err);
      else toastError(err);
      refreshMe();
    } finally {
      state.buyingItem = null;
      renderShopIfOpen();
    }
  }

  function selectItemForUse(itemId) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const it = shopItemById(itemId);
    if (!it || ownedQty(itemId) <= 0) {
      toast('背包里没有这个道具，先去商店购买', 'info');
      return;
    }
    closeShop();
    setTool('protect', { keepItem: true });
    state.activeItem = itemId;
    syncUseChip();
    updateInspector();
    toast(`已选中「${it.name}」：点击你自己的像素使用（Esc 取消）`, 'info', 2600);
  }

  function openProtectUseModal(voucherId) {
    const P = protectCfg();
    const v = (state.protections || []).find((p) => p.id === voucherId && !p.used);
    if (!v) {
      toast('没有找到这张未使用的保护券', 'warn');
      refreshMe();
      return;
    }
    state.protectUseId = voucherId;
    const desc = $('protectUseDesc');
    if (desc) {
      desc.textContent = `这张「${v.name || P.name}」可抵挡 ${formatInt(v.nLeft)} 次攻击，生效后持续 ${typeof v.hours === 'number' ? v.hours : P.hours} 小时。请选择保护方式：`;
    }
    openModal($('protectUseModal'));
  }

  async function activateProtection(id, mode, extra = {}) {
    if (!state.me) {
      openAuth('login');
      return false;
    }
    const P = protectCfg();
    try {
      const res = await api('/api/shop/use', { method: 'POST', body: { itemId: P.id, id, mode, ...extra } });
      if (Array.isArray(res.protections)) state.protections = res.protections.slice();
      if (res.publicProtections && typeof res.publicProtections === 'object') {
        state.publicProtections = {
          areas: res.publicProtections.areas || [],
          all: res.publicProtections.all || [],
        };
      }
      applyPointsFromResponse(res, 0);
      const pr = res.protection;
      const prName = (pr && pr.name) || P.name;
      const prHours = pr && typeof pr.hours === 'number' ? pr.hours : P.hours;
      if (mode === 'all') {
        toast(`已开启${prName}：你的所有像素 ${prHours} 小时内受保护，可抵挡 ${formatInt(pr.nLeft)} 次攻击`, 'success', 3600);
      } else {
        toast(
          `已开启${prName}区域保护：(${formatInt(pr.x1)}, ${formatInt(pr.y1)}) ~ (${formatInt(pr.x2)}, ${formatInt(pr.y2)})，${prHours} 小时内可抵挡 ${formatInt(pr.nLeft)} 次攻击`,
          'success',
          3600
        );
      }
      scheduleRefresh(0);
      requestDraw();
      renderShopIfOpen();
      return true;
    } catch (err) {
      if (err && err.status === 401) handleSessionLost(err);
      else {
        toastError(err);
        refreshMe();
      }
      return false;
    }
  }

  async function activateProtectionAll() {
    const id = state.protectUseId;
    if (!id) return;
    closeModal($('protectUseModal'));
    closeShop();
    const ok = await activateProtection(id, 'all');
    if (ok) state.protectUseId = null;
  }

  function startProtectAreaSelection() {
    const id = state.protectUseId;
    if (!id) return;
    const v = (state.protections || []).find((p) => p.id === id && !p.used);
    if (!v) {
      closeModal($('protectUseModal'));
      return;
    }
    closeModal($('protectUseModal'));
    closeShop();
    state.pendingProtect = { id, nLeft: v.nLeft, name: v.name || protectCfg().name, hours: typeof v.hours === 'number' ? v.hours : protectCfg().hours };
    state.activeItem = null;
    setTool('area_protect', { keepPending: true });
    toast('在画布上依次点击两个对角点，框选要保护的区域（Esc / 右键取消）', 'info', 3200);
  }

  function clearActiveItem() {
    if (!state.activeItem) return;
    state.activeItem = null;
    syncUseChip();
    updateInspector();
  }

  function cancelActiveMode() {
    if (state.tool === 'area_protect' && state.pendingProtect) {
      state.pendingProtect = null;
      state.lineStart = null;
      setTool('paint');
      toast('已取消框选保护区域', 'info', 1600);
      return;
    }
    if (state.activeItem) clearActiveItem();
  }

  async function claimTask(id) {
    if (!state.me || claimingTask) return;
    claimingTask = id;
    renderTasks();
    try {
      const res = await api('/api/tasks/claim', { method: 'POST', body: { id } });
      if (res.list) applyTasks(res.list);
      applyPointsFromResponse(res, 0);
      const title = res.task ? res.task.title : '任务';
      const msg = res.gained > 0
        ? (res.capped
          ? `已领取「${title}」，积分达到上限，实际到账 ${res.gained} 积分`
          : `已领取「${title}」+${res.gained} 积分`)
        : `已领取「${title}」`;
      toast(msg, 'success', 2600);
    } catch (err) {
      if (err && err.status === 401) {
        handleSessionLost(err);
      } else {
        toastError(err);
        refreshTasks();
      }
    } finally {
      claimingTask = null;
      renderTasks();
    }
  }

  // =========================================================================
  // 模态框
  // =========================================================================

  function openModal(el) {
    if (!el) return;
    el.classList.remove('hidden');
    const target =
      el.querySelector('input:not([type="hidden"])') || el.querySelector('.btn-primary') || el.querySelector('button');
    if (target) {
      setTimeout(() => {
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
      }, 30);
    }
  }

  function closeModal(el) {
    if (el) el.classList.add('hidden');
  }

  function confirmAction({ title, message, okText = '继续', cancelText = '取消' }) {
    return new Promise((resolve) => {
      if (confirmResolver) {
        const prev = confirmResolver;
        confirmResolver = null;
        closeModal($('confirmModal'));
        prev(false);
      }
      $('confirmTitle').textContent = title;
      $('confirmMessage').textContent = message;
      $('confirmOk').textContent = okText;
      $('confirmCancel').textContent = cancelText;
      confirmResolver = (val) => {
        confirmResolver = null;
        closeModal($('confirmModal'));
        resolve(val);
      };
      openModal($('confirmModal'));
      setTimeout(() => {
        try {
          $('confirmCancel').focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }, 30);
    });
  }

  function resolveConfirm(val) {
    if (!confirmResolver) return;
    const r = confirmResolver;
    confirmResolver = null;
    closeModal($('confirmModal'));
    r(val);
  }

  function renderRules() {
    const list = $('rulesList');
    if (!list) return;
    const m = state.meta || FALLBACK_META;
    const regenSec = Math.round(m.regenIntervalMs / 1000);
    const maxLine = m.lineMaxPixels || 300000;
    const maxRect = m.rectMaxPixels || 300000;
    const maxShape = m.shapeMaxCells || 300000;
    const maxBrush = m.maxBrushSize || 16;
    const rw = formatNum(typeof m.eraseReward === 'number' ? m.eraseReward : 0.05);
    const P = m.protect || FALLBACK_META.protect;
    const ng = m.newbieGift || null;
    const isEn = !!(window.PW_I18N && PW_I18N.lang === 'en');
    const items = isEn
      ? [
          `Click <b>Log in / Sign up</b> at the top right to create an account (nickname + password, <b>${m.startPoints} points</b> gift) and log in with the same nickname and password on any device; <b>accounts never expire</b>.`,
          ...(ng && ng.cards
            ? [
                `<b>Newbie event</b>: new accounts immediately get <b>${ng.cards} × ${ng.hours}-hour ${ng.name || 'newbie protection card'}</b> (blocks <b>${formatInt(ng.hits)}</b> attacks each). Open "Shop → My protections", click "Use", and choose to protect all your current pixels or select an area; once active it lasts ${ng.hours} hours.`,
              ]
            : []),
          `Points regenerate automatically: <b>+1 every ${regenSec} seconds</b>, cap <b>${formatInt(m.pointCap)}</b>. Offline time also accumulates up to the cap. Points can have up to two decimals (e.g. erase reward ${rw} pts/cell).`,
          `Tasks: click <b>Tasks</b> at the top right. Daily check-in gives <b>increasing streak rewards</b> (+30 day 1, +10 each following day, max +100); daily tasks are <b>randomized every day</b> (online time, exploring new regions, inspecting pixels, palette colors) and <b>cost no points</b>; achievements also only track these free actions. Daily tasks reset at 00:00 Beijing time (UTC+8).`,
          `Shop: spend points on items (buying costs points, <b>using costs none</b>): <b>Shield</b> (1 pt, blocks 1 attack), <b>Thick shield</b> (98 pts, blocks 100 attacks), <b>Barrier</b> (4750 pts, blocks 5000 attacks within 1 hour), <b>Line brush</b> (200 pts, one-time purchase), <b>Rect brush</b> (400 pts, one-time purchase).`,
          `<b>Area protection</b> (custom hits in the shop): enter hits n (${P.minN} ~ ${formatInt(P.maxN)}); price = n × max(0.5, 1 − 0.5×√(n/676767)) (2 decimals). After buying, click "Use" under "My protections" to protect all your pixels or select a rectangle on the canvas; once active it lasts <b>${P.hours} hours</b> and blocks n attacks (blocked edits leave color unchanged but still cost the attacker points). Active areas show a blue dashed outline, and attacks on protected pixels consume <b>area/global protection first</b>, then barrier, then shields.`,
          `Brush menu: the bottom-left <b>Brush</b> button opens the tool menu with Paint / Shield / Line brush / Rect brush / Line erase / Rect erase. With Line brush or Line erase selected, adjust <b>thickness</b> below the menu (1–${maxBrush} cells, square brush expands in all directions). All two-point tools work the same way: click the first point → move the mouse for a live preview → click the second point to apply; Esc or right-click cancels.`,
          `Line / Rect brush: Line brush draws a straight line between two points (diagonals supported, centre line up to <b>${maxLine} cells</b>); Rect brush draws a rectangle from two opposite corners (up to <b>${formatInt(maxRect)} cells</b>); one stroke (including thickness expansion) covers at most <b>${formatInt(maxShape)} cells</b>. Each cell costs ${m.paintCost} pts; cells already in the target color are skipped free; protected cells are blocked (still costs 1 pt/cell).`,
          `Erase (Line erase / Rect erase): <b>costs no points</b>; erases unprotected pixels of any player (including yourself), earning <b>+${rw} pts</b> per cell erased (up to the cap). <b>Your own pixels can be erased even with shield, barrier, area or global protection</b> (protection only blocks others); other players' protected pixels cannot be erased (shown with orange outlines in preview); empty cells are skipped. Emptied chunks disappear from the map automatically.`,
          `Paint / recolor: clicking any pixel costs <b>${m.paintCost} pts</b>; if the target color is the same as the current one, no points are charged.`,
          `Capture: overwrite someone else's <b>unprotected</b> pixel and it becomes yours.`,
          `Shield: add shield layers to your own pixels, <b>${m.shieldCost} pts = 1 layer</b>, unlimited stacking; recoloring your own pixel keeps its shields and barrier.`,
          `Blocking: editing someone's protected/shielded pixel costs the attacker ${m.paintCost} pts and consumes 1 hit of area/global protection first, then 1 barrier hit, then 1 shield layer, without changing the color; only after those run out can the pixel be captured. Capturing clears the old shields and barrier (area/global protection keeps its remaining hits).`,
          `Canvas: <b>${formatInt(m.worldSize)} × ${formatInt(m.worldSize)}</b>, coordinates 0 ~ ${formatInt(m.worldSize - 1)}, 32 colors (16 pure + 16 light).`,
        ]
      : [
      `点右上角「登录 / 注册」注册账号（昵称 + 密码，送 <b>${m.startPoints} 积分</b>），之后在任何设备都能用昵称和密码登录；<b>永久有效、不会过期</b>。`,
      ...(ng && ng.cards
        ? [
            `<b>新手活动</b>：新注册账号立即获赠 <b>${ng.cards} 张 ${ng.hours} 小时${ng.name || '新手保护卡'}</b>（每张可抵挡 <b>${formatInt(ng.hits)}</b> 次攻击）。到「商店 → 我的保护」点「使用」，可选保护自己当前的全部像素或框选一块区域，生效后持续 ${ng.hours} 小时。`,
          ]
        : []),
      `积分自动恢复：每 <b>${regenSec} 秒 +1</b>，持有上限 <b>${formatInt(m.pointCap)}</b> 积分。离线时间也会累积，直到上限。积分可以带小数（最多两位，例如擦除奖励 ${rw} 积分/格）。`,
      `任务栏：点右上角「任务」打开。每日签到<b>连续奖励递增</b>（第 1 天 +30，之后每天 +10，最高 +100）；每日任务<b>每天随机刷新</b>（在线时长、探索新区域、观察像素、调色盘颜色），全部<b>不消耗积分</b>；成就任务同样只统计这些免费行为。每日任务按北京时间 0 点重置。`,
      `商店：点右上角「商店」用积分购买道具（购买扣积分，<b>使用不扣积分</b>）：<b>护盾</b>（1 积分，防护 1 次）、<b>厚护盾</b>（98 积分，防护 100 次）、<b>屏障</b>（4750 积分，1 小时内防护 5000 次）、<b>线画笔</b>（200 积分，仅能购买一次）、<b>面画笔</b>（400 积分，仅能购买一次）。`,
      `<b>区域保护</b>（商店里自选次数）：购买前填写次数 n（${P.minN} ~ ${formatInt(P.maxN)}），价格 = n × max(0.5, 1 − 0.5×√(n/676767))（保留两位小数）。购买后在「我的保护」点「使用」，可选「保护我当前拥有的全部像素」或「在画布上框选一个矩形区域」；生效后持续 <b>${P.hours} 小时</b>，期间共抵挡 n 次攻击（被挡下的修改颜色不变，仍然消耗攻击者积分）。生效中的区域会在地图上显示蓝色虚线框，所有对被保护像素的攻击都会<b>优先消耗区域/全体保护</b>，其次才是屏障、护盾。`,
      `画笔菜单：左下角「画笔」按钮展开工具菜单，集中了 绘制 / 护盾 / 线画笔 / 面画笔 / 线擦除 / 面擦除。选中线画笔或线擦除时，菜单下方可调<b>粗细</b>（1 ~ ${maxBrush} 格，方形笔刷向四周扩展）。所有两点工具都是：点第一个点 → 移动鼠标实时预览 → 点第二个点执行；Esc 或右键取消。`,
      `线画笔 / 面画笔：线画笔画两点之间的直线（支持斜线，中心线最长 <b>${maxLine} 格</b>）；面画笔以两点为对角画长方形（最多 <b>${formatInt(maxRect)} 格</b>）；单次笔划（含粗细扩展）最多 <b>${formatInt(maxShape)} 格</b>。每格按绘制规则消耗 ${m.paintCost} 积分，已经是目标颜色的格子跳过不扣分；受保护的格子会被挡下（仍扣 1 积分/格）。`,
      `擦除（线擦除 / 面擦除）：<b>不消耗积分</b>，可以擦除任意玩家（包括你自己）的像素，每擦掉 1 格获得 <b>+${rw} 积分</b>（到积分上限为止）。<b>自己的像素即使有护盾、屏障、区域保护或全体保护也能擦</b>（保护只防别人）；别人带护盾、屏障、区域保护或全体保护的像素无法被擦除（预览显示橙色边框）；空格子跳过。被擦空的区块会自动从地图上消失。`,
      `绘制 / 改色：点击任意像素消耗 <b>${m.paintCost} 积分</b>；如果目标颜色和当前一样，不扣分。`,
      `占领：覆盖别人<b>没有保护</b>的像素后，这个像素就归你了。`,
      `护盾：给自己已有的像素加护盾，<b>${m.shieldCost} 积分 = 1 层</b>，可以无限叠加；给自己的像素改色时，护盾和屏障会保留。`,
      `阻挡：别人修改带保护/护盾的像素时，会消耗对方 ${m.paintCost} 积分，并优先消耗 1 次区域/全体保护，其次 1 次屏障防护，最后 1 层护盾，颜色不会改变；耗尽后才能被覆盖。被覆盖后原护盾、屏障清零（区域/全体保护按次数继续生效）。`,
      `画布大小：<b>${formatInt(m.worldSize)} × ${formatInt(m.worldSize)}</b>，坐标 0 ~ ${formatInt(m.worldSize - 1)}，共 32 种颜色（16 种纯色 + 16 种淡色）。`,
    ];
    list.innerHTML = items.map((t) => '<li>' + t + '</li>').join('');
  }

  function updateHelpStats() {
    const line = $('myStats');
    if (!line) return;
    if (!state.me) {
      line.textContent = '尚未登录。点右上角「登录 / 注册」。';
      return;
    }
    const s = state.me.stats || { pixels: 0, shields: 0 };
    const invParts = [];
    for (const it of state.shopItems || []) {
      const q = ownedQty(it.id);
      if (q > 0) invParts.push(`${it.name}×${q}`);
    }
    const now = Date.now();
    let vouchers = 0;
    let activeProt = 0;
    for (const p of state.protections || []) {
      if (!p.used) vouchers += 1;
      else if (p.expiresAt > now && p.nLeft > 0) activeProt += 1;
    }
    if (vouchers) invParts.push(`区域保护券×${vouchers}`);
    if (activeProt) invParts.push(`生效中保护×${activeProt}`);
    line.textContent =
      (state.me.uidText ? `账号 ${state.me.uidText} · ` : '') +
      `我的数据：${s.pixels} 个像素 · ${s.shields} 层护盾 · ${formatNum(state.points)} 积分` + (invParts.length ? ` · 道具：${invParts.join('、')}` : '');
  }

  function openHelp() {
    updateHelpStats();
    const status = $('apiStatusText');
    if (status) status.textContent = '当前生效的后端地址：' + (API_BASE || '同源（留空）');
    let saved = '';
    try {
      saved = localStorage.getItem('pw_api_base') || '';
    } catch {
      saved = '';
    }
    $('apiBaseInput').value = saved;
    openModal($('helpModal'));
    refreshMe().then(updateHelpStats);
  }

  function onApiSubmit(e) {
    e.preventDefault();
    const v = $('apiBaseInput').value.trim().replace(/\/+$/, '');
    if (v && !/^https?:\/\//i.test(v)) {
      toast('后端地址需以 http:// 或 https:// 开头', 'warn');
      return;
    }
    try {
      if (v) localStorage.setItem('pw_api_base', v);
      else localStorage.removeItem('pw_api_base');
    } catch {
      toast('浏览器禁止保存本地设置', 'error');
      return;
    }
    toast('后端地址已保存，正在重新连接…', 'info', 1200);
    setTimeout(() => location.reload(), 350);
  }

  // =========================================================================
  // 调色盘 / 工具 / 信息面板
  // =========================================================================

  function updateCostLabels() {
    if (!state.meta) return;
    const pl = $('paintCostLabel');
    const sl = $('shieldCostLabel');
    if (pl) pl.textContent = state.meta.paintCost + ' 积分/格';
    if (sl) sl.textContent = state.meta.shieldCost + ' 积分/层';
    const rw = formatNum(eraseReward());
    document.querySelectorAll('.erase-rate-label').forEach((el) => {
      el.textContent = '+' + rw + ' 积分/格';
    });
    syncBrushUI();
  }

  function buildPalette() {
    const paletteEl = $('palette');
    if (!paletteEl) return;
    paletteEl.replaceChildren();
    COLORS.forEach((c, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'swatch' + (i === state.selectedColor ? ' selected' : '');
      b.style.background = c.hex;
      const group = i < 16 ? '纯色' : '淡色';
      b.title = `${group} · ${c.name} ${c.hex}`;
      b.setAttribute('aria-label', `${group}：${c.name} ${c.hex}`);
      b.addEventListener('click', () => {
        state.selectedColor = i;
        if (state.me) activity.paletteMask = (activity.paletteMask | (1 << i)) >>> 0;
        syncPalette();
      });
      paletteEl.appendChild(b);
    });
    syncPalette();
  }

  function syncPalette() {
    const paletteEl = $('palette');
    if (paletteEl) {
      Array.from(paletteEl.children).forEach((b, i) => {
        b.classList.toggle('selected', i === state.selectedColor);
      });
    }
    const c = COLORS[state.selectedColor] || COLORS[0];
    if (c) {
      const preview = $('colorPreview');
      if (preview) preview.style.background = c.hex;
      const name = $('colorName');
      if (name) name.textContent = c.name;
      const hex = $('colorHex');
      if (hex) hex.textContent = c.hex;
    }
    updateInspector();
  }

  const TOOL_INFO = {
    paint: { name: '绘制' },
    protect: { name: '护盾' },
    line: { name: '线画笔' },
    rect: { name: '面画笔' },
    line_erase: { name: '线擦除' },
    rect_erase: { name: '面擦除' },
    area_protect: { name: '区域保护选区' },
  };

  function toolIsLocked(tool) {
    if (tool === 'line') return !lineBrushOwned();
    if (tool === 'rect') return !rectBrushOwned();
    return false;
  }

  function currentToolSub(tool) {
    const m = state.meta || FALLBACK_META;
    const cost = m.paintCost || 1;
    const rw = formatNum(eraseReward());
    if (tool === 'line') return `粗细 ${clampThickness(state.thickness)} · ${cost} 积分/格`;
    if (tool === 'rect') return `${cost} 积分/格`;
    if (tool === 'line_erase') return `粗细 ${clampThickness(state.thickness)} · +${rw} 积分/格`;
    if (tool === 'rect_erase') return `+${rw} 积分/格`;
    if (tool === 'area_protect') return '点两个对角点框选';
    if (tool === 'protect') return state.activeItem ? '道具使用中' : `${m.shieldCost || 1} 积分/层`;
    return `${cost} 积分/格`;
  }

  /** 同步画笔菜单 / 当前工具按钮 / 粗细行 / 激活状态 */
  function syncBrushUI() {
    const tool = state.tool;
    const visual = tool === 'area_protect' ? 'paint' : tool;
    const info = TOOL_INFO[tool] || TOOL_INFO.paint;
    const cur = document.querySelector('.tool-btn[data-tool="' + visual + '"]');
    const iconBox = $('brushCurrentIcon');
    if (iconBox) {
      const svg = cur ? cur.querySelector('svg') : null;
      iconBox.innerHTML = svg ? svg.outerHTML : '';
    }
    const nameEl = $('brushCurrentName');
    if (nameEl) nameEl.textContent = info.name;
    const subEl = $('brushCurrentSub');
    if (subEl) subEl.textContent = currentToolSub(tool);
    document.querySelectorAll('.tool-btn').forEach((b) => {
      const on = b.dataset.tool === visual;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', String(on));
      b.setAttribute('aria-selected', String(on));
    });
    const thrRow = $('brushThickRow');
    if (thrRow) thrRow.classList.toggle('hidden', !(tool === 'line' || tool === 'line_erase'));
    const tv = $('thickValue');
    if (tv) tv.textContent = String(clampThickness(state.thickness));
    canvas.dataset.tool = tool;
  }

  function toggleBrushMenu(force) {
    const menu = $('brushMenu');
    const btn = $('brushMenuBtn');
    if (!menu || !btn) return;
    const open = typeof force === 'boolean' ? force : !state.brushMenuOpen;
    state.brushMenuOpen = open;
    menu.classList.toggle('hidden', !open);
    btn.setAttribute('aria-expanded', String(open));
    const wrap = $('brushWrap');
    if (wrap) wrap.classList.toggle('open', open);
  }

  function closeBrushMenu() {
    if (state.brushMenuOpen) toggleBrushMenu(false);
  }

  function setThickness(v) {
    state.thickness = clampThickness(v);
    try {
      localStorage.setItem('pw_thickness', String(state.thickness));
    } catch {
      /* ignore */
    }
    syncBrushUI();
    updateInspector();
    requestDraw();
  }

  function updateToolLocks() {
    const lineOwned = lineBrushOwned();
    const rectOwned = rectBrushOwned();
    const lb = document.querySelector('.tool-btn[data-tool="line"]');
    if (lb) {
      lb.classList.toggle('locked', !lineOwned);
      lb.title = lineOwned
        ? '线画笔：粗细 1~16 格，依次点击两个点画出直线（带实时预览，支持斜线）'
        : '线画笔：尚未购买，点击前往商店（200 积分）';
    }
    const rb = document.querySelector('.tool-btn[data-tool="rect"]');
    if (rb) {
      rb.classList.toggle('locked', !rectOwned);
      rb.title = rectOwned
        ? '面画笔：依次点击两个对角点画出长方形（带实时预览，最多 4096 格）'
        : '面画笔：尚未购买，点击前往商店（400 积分）';
    }
    const ll = $('lineToolLabel');
    if (ll) ll.textContent = lineOwned ? '已解锁' : '未购买';
    const rl = $('rectToolLabel');
    if (rl) rl.textContent = rectOwned ? '已解锁' : '未购买';
    if (toolIsLocked(state.tool)) {
      state.tool = 'paint';
      state.lineStart = null;
    }
    syncBrushUI();
  }

  function syncUseChip() {
    const chip = $('useChip');
    const txt = $('useChipText');
    if (!chip || !txt) return;
    if (state.tool === 'area_protect' && state.pendingProtect) {
      const P = protectCfg();
      const pending = state.pendingProtect;
      const pName = pending.name || P.name;
      const pHours = typeof pending.hours === 'number' ? pending.hours : P.hours;
      txt.textContent = `正在框选${pName}区域（可抵挡 ${formatInt(pending.nLeft)} 次 · ${pHours} 小时）：点两个对角点`;
      chip.classList.remove('hidden');
      return;
    }
    const it = state.activeItem && state.tool === 'protect' ? shopItemById(state.activeItem) : null;
    const qty = it ? ownedQty(it.id) : 0;
    if (!it || qty <= 0) {
      chip.classList.add('hidden');
      return;
    }
    txt.textContent = `正在使用：${it.name} ×${qty} · 点击自己的像素生效`;
    chip.classList.remove('hidden');
  }

  function setTool(tool, opts = {}) {
    const allowed = ['paint', 'protect', 'line', 'rect', 'line_erase', 'rect_erase', 'area_protect'];
    let next = allowed.includes(tool) ? tool : 'paint';
    if (next === 'area_protect' && !state.pendingProtect && !opts.keepPending) next = 'paint';
    if ((next === 'line' || next === 'rect') && toolIsLocked(next)) {
      if (tool === next) {
        const it = shopItemById(next === 'line' ? 'line_brush' : 'rect_brush');
        toast(
          `${it ? it.name : '画笔'}尚未购买：在商店花 ${it ? formatNum(it.price) : ''} 积分解锁后即可使用`,
          'info',
          2600
        );
        openShop();
      }
      return;
    }
    if (next !== 'protect' || !opts.keepItem) state.activeItem = null;
    if (next !== 'area_protect') state.pendingProtect = null;
    state.tool = next;
    state.lineStart = null;
    syncUseChip();
    syncBrushUI();
    updateInspector();
    requestDraw();
  }

  function analyzePaintCells(cells, color) {
    const meId = state.me ? state.me.id : -1;
    let need = 0;
    let skipped = 0;
    let blocked = 0;
    let protectionBlocked = 0;
    let eternalBlocked = 0;
    for (const [x, y] of cells) {
      const p = getPixelAt(x, y);
      if (p && p.color === color) {
        skipped += 1;
        continue;
      }
      if (p && p.ownerId !== meId) {
        const reason = pixelProtectedReason(p, x, y);
        if (reason === 'eternal') {
          // 永久保护：跳过且不扣分、无效果
          blocked += 1;
          eternalBlocked += 1;
          continue;
        }
        if (reason) {
          need += 1;
          blocked += 1;
          if (reason === 'protection') protectionBlocked += 1;
          continue;
        }
      }
      need += 1;
    }
    const m = state.meta || FALLBACK_META;
    return { need, skipped, blocked, protectionBlocked, eternalBlocked, cost: need * (m.paintCost || 1) };
  }

  function analyzeEraseCells(cells) {
    let erasable = 0;
    let blocked = 0;
    let empty = 0;
    for (const [x, y] of cells) {
      const p = getPixelAt(x, y);
      if (!p) {
        empty += 1;
        continue;
      }
      if (eraseBlockedReason(p, x, y)) {
        blocked += 1;
        continue;
      }
      erasable += 1;
    }
    return { cells: cells.length, erasable, blocked, empty, reward: round2(erasable * eraseReward()) };
  }

  function toolHintText() {
    const m = state.meta || FALLBACK_META;
    const cost = { paint: m.paintCost || 1, shield: m.shieldCost || 1 };
    const hv = state.hover;
    const onPixel = hv.inside && hv.x !== null;
    const p = onPixel ? getPixelAt(hv.x, hv.y) : null;
    const tool = state.tool;
    const rw = formatNum(eraseReward());

    if (tool === 'area_protect') {
      const pending = state.pendingProtect;
      if (!pending) return '区域保护选区：从商店「我的保护」里点「使用」进入';
      const P = protectCfg();
      const pHours = typeof pending.hours === 'number' ? pending.hours : P.hours;
      const a = state.lineStart;
      if (!a) {
        return `框选保护区域：点击第一个对角点（可抵挡 ${formatInt(pending.nLeft)} 次 · ${pHours} 小时 · Esc / 右键取消）`;
      }
      if (!onPixel) return '把鼠标移到对角点预览保护框 · Esc / 右键取消';
      const w = Math.abs(hv.x - a.x) + 1;
      const h = Math.abs(hv.y - a.y) + 1;
      return `保护选区：${formatInt(w)} × ${formatInt(h)} = ${formatInt(w * h)} 格 · (${formatInt(a.x)}, ${formatInt(a.y)}) → (${formatInt(hv.x)}, ${formatInt(hv.y)}) · 再次点击确认`;
    }

    if (tool === 'line' || tool === 'rect' || tool === 'line_erase' || tool === 'rect_erase') {
      const info = TOOL_INFO[tool];
      if (!state.me) return `${info.name}：登录后可用`;
      if (tool === 'line' && !lineBrushOwned()) return '线画笔：尚未购买，前往商店（200 积分）';
      if (tool === 'rect' && !rectBrushOwned()) return '面画笔：尚未购买，前往商店（400 积分）';
      const isErase = tool === 'line_erase' || tool === 'rect_erase';
      const isLineTool = tool === 'line' || tool === 'line_erase';
      const thick = clampThickness(state.thickness);
      const suffix = isLineTool ? ` · 粗细 ${thick}` : '';
      const a = state.lineStart;
      if (!a) {
        return isErase
          ? `${info.name}${suffix}：点击画布选择起点 · 擦除每个 +${rw} 积分（不消耗积分）· 自己的像素有保护也能擦 · 别人受保护的像素擦不掉 · Esc / 右键取消`
          : `${info.name}${suffix}：点击画布选择起点 · 每格 ${cost.paint} 积分${isLineTool ? ` · 最长 ${maxLineLen()} 格` : ` · 最多 ${formatInt(maxRectPixels())} 格`} · Esc / 右键取消`;
      }
      if (!onPixel) return `${info.name}${suffix}：把鼠标移到终点位置预览 · Esc / 右键取消`;
      const plan = planShapeCells(tool, a.x, a.y, hv.x, hv.y);
      if (plan.error) return plan.error + '（Esc / 右键取消）';
      if (plan.cells.length > 6000) {
        // 大范围（最多 30 万格）：不再逐格统计，避免拖动预览卡顿；实际结果以服务端结算为准
        if (isErase) {
          const maxReward = round2(plan.cells.length * eraseReward());
          return `${info.name}大范围预览：${formatInt(plan.cells.length)} 格（最多 +${formatNum(maxReward)} 积分；受保护/空地跳过，以实际结算为准） · 再次点击执行`;
        }
        const mm = state.meta || FALLBACK_META;
        const est = plan.cells.length * (mm.paintCost || 1);
        return `${info.name}大范围预览：${formatInt(plan.cells.length)} 格（约 ${formatNum(est)} 积分；同色/受保护跳过，以实际结算为准） · 再次点击绘制`;
      }
      if (isErase) {
        const an = analyzeEraseCells(plan.cells);
        if (!an.erasable && !an.blocked) return `擦除预览：${formatInt(plan.cells.length)} 格都是空地 · 点击无效果`;
        return `擦除预览：可擦除 ${formatInt(an.erasable)} 格（+${formatNum(an.reward)} 积分）${an.blocked ? ` · ${formatInt(an.blocked)} 格受保护无法擦除` : ''}${an.empty ? ` · ${formatInt(an.empty)} 格空地` : ''} · 再次点击执行`;
      }
      const an = analyzePaintCells(plan.cells, state.selectedColor);
      if (an.need === 0) {
        if (an.eternalBlocked) {
          return `预览：${formatInt(an.eternalBlocked)} 格受永久保护无法修改${an.skipped ? ` · ${formatInt(an.skipped)} 格同色` : ''}（Esc / 右键取消）`;
        }
        return `预览：${formatInt(plan.cells.length)} 格都已是目标颜色，点击也不扣分（Esc / 右键取消）`;
      }
      const blockNote = an.eternalBlocked
        ? ` · ${formatInt(an.eternalBlocked)} 格永久保护（跳过）` + (an.blocked > an.eternalBlocked ? ` · ${formatInt(an.blocked - an.eternalBlocked)} 格会被护盾/屏障/保护挡下` : '')
        : an.blocked
          ? ` · ${formatInt(an.blocked)} 格会被护盾/屏障/保护挡下`
          : '';
      return `${info.name}预览：${formatInt(plan.cells.length)} 格 · 消耗 ${formatNum(an.cost)} 积分${an.skipped ? `（跳过 ${formatInt(an.skipped)} 格同色）` : ''}${blockNote} · 再次点击绘制`;
    }

    if (tool === 'protect') {
      const active = state.activeItem ? shopItemById(state.activeItem) : null;
      if (active) {
        const qty = ownedQty(active.id);
        if (!state.me) return '登录后使用道具';
        if (qty <= 0) return `「${active.name}」已用完，可在商店继续购买（Esc 取消）`;
        if (!onPixel) return `正在使用「${active.name}」×${qty}：点击自己的像素生效（Esc 取消）`;
        if (!p) return '这里还没有像素，先用「绘制」工具涂一格';
        if (p.ownerId !== state.me.id) return '只能给自己的像素使用道具';
        if (active.kind === 'shield') {
          return `点击使用「${active.name}」：这个像素 +${active.hits} 层护盾（当前 ${p.shields} 层，不消耗积分）`;
        }
        return `点击使用「${active.name}」：1 小时内防护 ${active.hits} 次攻击（当前持有 ${qty} 个，不消耗积分）`;
      }
      if (!state.me) return '护盾工具：登录后，点击自己的像素加护盾（1 积分 / 层）';
      if (!p) {
        return onPixel
          ? '这里还没有像素，先用「绘制」工具涂一格'
          : '点击自己的像素加 1 层护盾（' + cost.shield + ' 积分 / 层）';
      }
      if (p.ownerId !== state.me.id) return '只能给自己的像素加护盾';
      return `点击加 1 层护盾（当前 ${p.shields} 层，消耗 ${cost.shield} 积分）`;
    }

    if (!state.me) return '绘制工具：登录后，点击画布落下像素（1 积分 / 格）';
    if (!onPixel) return `点击画布绘制当前颜色（${cost.paint} 积分 / 格）· 拖动平移 · 滚轮缩放`;
    if (!p) return `空地 · 点击用当前颜色绘制（${cost.paint} 积分）`;
    if (p.ownerId === state.me.id) {
      if (p.color === state.selectedColor) return '这是你自己的像素，已经是所选颜色（点击不扣分）';
      const keep = [p.shields > 0 ? '护盾保留' : '', barrierActive(p) ? '屏障保留' : ''].filter(Boolean).join('、');
      return `自己的像素 · 改色消耗 ${cost.paint} 积分${keep ? '，' + keep : ''}`;
    }
    const cover = protectionCover(hv.x, hv.y, p.ownerId);
    if (cover) {
      return `保护阻挡（${cover.scope === 'all' ? '全体保护' : '区域保护'} 剩 ${formatInt(cover.nLeft)} 次）：点击将消耗 ${cost.paint} 积分并消耗 1 次保护（颜色不变）`;
    }
    if (barrierActive(p)) return `屏障阻挡：点击将消耗 ${cost.paint} 积分，剩余防护次数 -1（颜色不变）`;
    if (p.shields > 0) return `护盾阻挡：点击将消耗 ${cost.paint} 积分并击破 1 层（颜色不变）`;
    if (p.color === state.selectedColor) return '已经是你想要的颜色了（点击不扣分）';
    return `无护盾 · 点击将覆盖并占领该像素（${cost.paint} 积分）`;
  }

  function updateToolHint() {
    const el = $('inspectorHint');
    if (el) el.textContent = toolHintText();
  }

  function updateInspector() {
    updateToolHint();
    const emptyEl = $('inspectorEmpty');
    const bodyEl = $('inspectorBody');
    if (!emptyEl || !bodyEl) return;

    const hv = state.hover;
    if (!hv.inside || hv.x === null || !state.meta) {
      emptyEl.textContent = '把鼠标移到画布上查看像素';
      emptyEl.classList.remove('hidden');
      bodyEl.classList.add('hidden');
      return;
    }

    emptyEl.classList.add('hidden');
    bodyEl.classList.remove('hidden');

    const p = getPixelAt(hv.x, hv.y);
    const swatch = $('inspSwatch');
    const ownerEl = $('inspOwner');
    const shieldsEl = $('inspShields');
    const barrierEl = $('inspBarrier');
    const protectEl = $('inspProtect');
    const coordsEl = $('inspCoords');
    const colorEl = $('inspColorText');

    coordsEl.textContent = `(${formatInt(hv.x)}, ${formatInt(hv.y)})`;

    if (!p) {
      swatch.classList.add('empty');
      swatch.style.background = '';
      ownerEl.textContent = '空地';
      ownerEl.classList.add('muted-owner');
      shieldsEl.classList.add('hidden');
      shieldsEl.textContent = '';
      if (barrierEl) {
        barrierEl.classList.add('hidden');
        barrierEl.textContent = '';
      }
      if (protectEl) {
        protectEl.classList.add('hidden');
        protectEl.textContent = '';
      }
      colorEl.textContent = '尚未涂色';
    } else {
      swatch.classList.remove('empty');
      swatch.style.background = COLORS[p.color] ? COLORS[p.color].hex : '#000000';
      ownerEl.classList.remove('muted-owner');
      ownerEl.textContent = '@' + p.ownerName + (state.me && p.ownerId === state.me.id ? '（你）' : '');
      if (p.shields > 0) {
        shieldsEl.textContent = `护盾 ×${p.shields}`;
        shieldsEl.classList.remove('hidden');
      } else {
        shieldsEl.classList.add('hidden');
        shieldsEl.textContent = '';
      }
      if (barrierEl) {
        if (barrierActive(p)) {
          const mins = Math.max(1, Math.ceil((p.barrierExpires - Date.now()) / 60000));
          barrierEl.textContent = `屏障 ×${p.barrier} · 剩 ${mins} 分`;
          barrierEl.classList.remove('hidden');
        } else {
          barrierEl.classList.add('hidden');
          barrierEl.textContent = '';
        }
      }
      if (protectEl) {
        const cover = protectionCover(hv.x, hv.y, p.ownerId);
        if (isEternalPixel(p)) {
          protectEl.textContent = '永久保护 · 无法被他人修改或擦除';
          protectEl.classList.remove('hidden');
        } else if (cover) {
          const mins = Math.max(1, Math.ceil((cover.expiresAt - Date.now()) / 60000));
          protectEl.textContent = `${cover.scope === 'all' ? '全体保护' : '区域保护'} 剩 ${formatInt(cover.nLeft)} 次 · ${mins} 分`;
          protectEl.classList.remove('hidden');
        } else {
          protectEl.classList.add('hidden');
          protectEl.textContent = '';
        }
      }
      const col = COLORS[p.color];
      colorEl.textContent = col ? `${col.name} ${col.hex}` : `颜色 ${p.color}`;
    }
  }

  // =========================================================================
  // 落笔 / 加护盾
  // =========================================================================

  /** 当前账号积分是否足够支付 cost（积分锁定账号永远视为足够，界面不做任何提示） */
  function canAfford(cost) {
    return state.pointsLocked || state.points >= cost;
  }

  function applyPointsFromResponse(res, reservedCost = 0) {
    pendingCost = Math.max(0, round2(pendingCost - reservedCost));
    if (!res || typeof res.points !== 'number') return;
    if (state.pointsLocked) {
      // 积分锁定：始终固定为服务端返回的固定值，预扣/回滚都不改变它
      state.points = res.points;
      state.nextPointInMs = null;
      if (state.me) {
        state.me.points = state.points;
        state.me.nextPointInMs = null;
      }
      updatePointsUI();
      renderShopIfOpen();
      return;
    }
    if (typeof res.pointCap === 'number') state.pointCap = res.pointCap;
    if (typeof res.regenIntervalMs === 'number') state.regenIntervalMs = res.regenIntervalMs;
    // 后端结果减去仍在队列里的预扣分，避免连续点击时积分显示回弹
    state.points = Math.max(0, Math.min(state.pointCap, round2(res.points - pendingCost)));
    state.nextPointInMs = typeof res.nextPointInMs === 'number' ? res.nextPointInMs : null;
    state.nextPointAt = performance.now();
    if (state.me) {
      state.me.points = state.points;
      state.me.pointCap = state.pointCap;
      state.me.regenIntervalMs = state.regenIntervalMs;
      state.me.nextPointInMs = state.nextPointInMs;
    }
    updatePointsUI();
    renderShopIfOpen();
  }

  // 乐观更新：立即改本地缓存并重绘（不改区块 rev；等后端响应后再以权威数据覆盖）
  function writePixelLocal(x, y, pixel) {
    const cx = Math.floor(x / CHUNK);
    const cy = Math.floor(y / CHUNK);
    const key = chunkKey(cx, cy);
    let ch = chunkCache.get(key);
    if (!ch) {
      if (!pixel) return null;
      ch = ensureChunk(cx, cy, 0);
    }
    const lx = x - cx * CHUNK;
    const ly = y - cy * CHUNK;
    const idx = ly * CHUNK + lx;
    const prev = ch.pixels.get(idx) || null;
    if (pixel) ch.pixels.set(idx, pixel);
    else ch.pixels.delete(idx);
    rebuildChunkCanvas(ch);
    if (pixel && !chunkMeta.has(key)) chunkMeta.set(key, { cx, cy, rev: ch.rev || 0 });
    requestDraw();
    return prev;
  }

  /**
   * 批量修改本地缓存并重绘（同一区块只重建一次画布，供线/面画笔与擦除使用）。
   * changes: [{ x, y, pixel: 像素对象 | null, rev?: number }]
   */
  function applyLocalCells(changes) {
    if (!changes || !changes.length) return;
    const byChunk = new Map();
    for (const c of changes) {
      const cx = Math.floor(c.x / CHUNK);
      const cy = Math.floor(c.y / CHUNK);
      const key = chunkKey(cx, cy);
      let g = byChunk.get(key);
      if (!g) {
        g = { cx, cy, key, items: [] };
        byChunk.set(key, g);
      }
      g.items.push(c);
    }
    for (const g of byChunk.values()) {
      let ch = chunkCache.get(g.key);
      if (!ch) {
        if (!g.items.some((it) => it.pixel)) continue;
        ch = ensureChunk(g.cx, g.cy, 0);
      }
      for (const it of g.items) {
        const idx = (it.y - g.cy * CHUNK) * CHUNK + (it.x - g.cx * CHUNK);
        if (it.pixel) ch.pixels.set(idx, it.pixel);
        else ch.pixels.delete(idx);
      }
      let rev = ch.rev || 0;
      for (const it of g.items) if (typeof it.rev === 'number' && it.rev > rev) rev = it.rev;
      ch.rev = rev;
      const meta = chunkMeta.get(g.key);
      if (g.items.some((it) => it.pixel)) {
        if (meta) meta.rev = Math.max(meta.rev || 0, rev);
        else chunkMeta.set(g.key, { cx: g.cx, cy: g.cy, rev });
      }
      if (!ch.pixels.size) {
        // 区块被擦空：移除本地缓存与 meta（服务器也不再把它算作非空区块）
        chunkCache.delete(g.key);
        chunkMeta.delete(g.key);
      } else {
        rebuildChunkCanvas(ch);
      }
    }
    requestDraw();
  }

  function applyErasedCells(cells, chunkRevs) {
    if (!Array.isArray(cells) || !cells.length) return;
    const revs = chunkRevs || {};
    applyLocalCells(
      cells.map(([x, y]) => ({
        x,
        y,
        pixel: null,
        rev: revs[Math.floor(x / CHUNK) + ',' + Math.floor(y / CHUNK)],
      }))
    );
  }

  function reserveOptimisticCost(cost) {
    if (state.pointsLocked) return;
    const wasCapped = state.points >= state.pointCap;
    pendingCost = round2(pendingCost + cost);
    state.points = Math.max(0, round2(state.points - cost));
    if (wasCapped) {
      state.nextPointInMs = state.regenIntervalMs;
      state.nextPointAt = performance.now();
    }
    updatePointsUI();
  }

  function rollbackOptimistic(x, y, prev, cost) {
    writePixelLocal(x, y, prev);
    pendingCost = Math.max(0, round2(pendingCost - cost));
    if (!state.pointsLocked) state.points = Math.min(state.pointCap, round2(state.points + cost));
    updatePointsUI();
    updateInspector();
    requestDraw();
    refreshMe();
  }

  function applyMutation(res, reservedCost = 0) {
    applyPixelToCache(res.pixel, res.chunkRev);
    applyPointsFromResponse(res, reservedCost);
    updateInspector();
    scheduleTasksRefresh();
  }

  function enqueueAction(task) {
    actionChain = actionChain.then(async () => {
      try {
        await task();
      } catch (err) {
        if (err && err.status === 401) {
          handleSessionLost(err);
          return;
        }
        toastError(err);
      }
    });
    return actionChain;
  }

  function handleCanvasClick(x, y) {
    if (!state.meta) return;
    const tool = state.tool;
    if (tool === 'line' || tool === 'rect' || tool === 'line_erase' || tool === 'rect_erase') handleShapeClick(x, y);
    else if (tool === 'area_protect') handleProtectAreaClick(x, y);
    else if (tool === 'protect') doProtect(x, y);
    else doPaint(x, y);
  }

  // ---- 线画笔 / 面画笔 / 线擦除 / 面擦除：选择起点 → 预览 → 终点执行 ----

  function handleShapeClick(x, y) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const tool = state.tool;
    if (tool === 'line' && !lineBrushOwned()) {
      toast('需要先在商店购买线画笔', 'warn');
      setTool('paint');
      return;
    }
    if (tool === 'rect' && !rectBrushOwned()) {
      toast('需要先在商店购买面画笔', 'warn');
      setTool('paint');
      return;
    }
    const a = state.lineStart;
    if (!a) {
      state.lineStart = { x, y };
      updateInspector();
      requestDraw();
      return;
    }
    if (a.x === x && a.y === y && tool === 'line') {
      // 线画笔再次点击起点：取消
      state.lineStart = null;
      updateInspector();
      requestDraw();
      return;
    }
    const plan = planShapeCells(tool, a.x, a.y, x, y);
    if (plan.error) {
      toast(plan.error, 'warn', 2800);
      return;
    }
    state.lineStart = null;
    if (tool === 'line' || tool === 'rect') drawShapePaint(tool, a.x, a.y, x, y, plan);
    else doEraseShape(tool, a.x, a.y, x, y, plan);
    updateInspector();
    requestDraw();
  }

  function handleProtectAreaClick(x, y) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const pending = state.pendingProtect;
    if (!pending) {
      setTool('paint');
      return;
    }
    const a = state.lineStart;
    if (!a) {
      state.lineStart = { x, y };
      updateInspector();
      requestDraw();
      return;
    }
    const x1 = Math.min(a.x, x);
    const x2 = Math.max(a.x, x);
    const y1 = Math.min(a.y, y);
    const y2 = Math.max(a.y, y);
    state.lineStart = null;
    state.pendingProtect = null;
    setTool('paint');
    activateProtection(pending.id, 'area', { x1, y1, x2, y2 });
  }

  function drawShapePaint(tool, x1, y1, x2, y2, plan) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const color = state.selectedColor;
    const me = state.me;
    const paintCost = state.meta ? state.meta.paintCost : 1;
    const changes = [];
    const prevs = [];
    let cost = 0;
    for (const [cx, cy] of plan.cells) {
      const p = getPixelAt(cx, cy);
      if (p && p.color === color) continue;
      let optimistic;
      if (!p) {
        optimistic = { x: cx, y: cy, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
      } else if (p.ownerId !== me.id) {
        const reason = pixelProtectedReason(p, cx, cy);
        if (reason === 'eternal') continue; // 别人的永久保护像素：跳过、不扣分
        if (reason === 'protection') {
          optimistic = { ...p };
        } else if (reason === 'barrier') {
          optimistic = { ...p, barrier: p.barrier - 1 };
        } else if (reason === 'shield') {
          optimistic = { ...p, shields: p.shields - 1, barrier: 0, barrierExpires: 0 };
        } else {
          optimistic = { x: cx, y: cy, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
        }
      } else {
        optimistic = { ...p, color };
      }
      prevs.push({ x: cx, y: cy, pixel: p });
      changes.push({ x: cx, y: cy, pixel: optimistic });
      cost += 1;
    }
    if (!changes.length) {
      const blockedPlan = plan.cells.some(([x, y]) => {
        const q = getPixelAt(x, y);
        return q && q.ownerId !== me.id && isEternalPixel(q);
      });
      toast(blockedPlan ? '这些像素受永久保护，无法修改' : '这些像素都已经是该颜色了（未扣积分）', 'info', 2000);
      return;
    }
    const totalCost = round2(cost * paintCost);
    if (!canAfford(totalCost)) {
      toast(
        `积分不足：这次${tool === 'line' ? '直线' : '矩形'}需要 ${formatNum(totalCost)} 积分，当前只有 ${formatNum(state.points)} 积分`,
        'warn',
        2800
      );
      return;
    }
    applyLocalCells(changes);
    reserveOptimisticCost(totalCost);
    updateInspector();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    enqueueAction(async () => {
      try {
        const body =
          tool === 'line'
            ? { x1, y1, x2, y2, color, thickness: clampThickness(state.thickness) }
            : { x1, y1, x2, y2, color };
        const res = await api(tool === 'line' ? '/api/line' : '/api/rect', { method: 'POST', body });
        const revs = res.chunkRevs || {};
        const authChanges = [];
        for (const px of res.pixels || []) {
          const k = Math.floor(px.x / CHUNK) + ',' + Math.floor(px.y / CHUNK);
          authChanges.push({ x: px.x, y: px.y, pixel: px, rev: revs[k] !== undefined ? revs[k] : undefined });
        }
        if (authChanges.length) applyLocalCells(authChanges);
        applyPointsFromResponse(res, totalCost);
        updateInspector();
        scheduleTasksRefresh();
        const label = tool === 'line' ? '已画线' : '已画矩形';
        if (res.changed > 0) {
          const extras = [];
          if (res.skipped) extras.push(`跳过 ${res.skipped} 格同色`);
          if (res.blocked) extras.push(`${res.blocked} 格被护盾/屏障/保护挡下`);
          toast(`${label}：${res.changed} 格${extras.length ? '（' + extras.join('，') + '）' : ''}${state.pointsLocked ? '' : `（-${formatNum(res.charged)} 积分）`}`, 'success', 2400);
        } else {
          toast('这些像素都已经是该颜色了（未扣积分）', 'info', 2000);
        }
        scheduleRefresh(50);
      } catch (err) {
        applyLocalCells(prevs.map((it) => ({ x: it.x, y: it.y, pixel: it.pixel })));
        pendingCost = Math.max(0, round2(pendingCost - totalCost));
        if (!state.pointsLocked) state.points = Math.min(state.pointCap, round2(state.points + totalCost));
        updatePointsUI();
        updateInspector();
        requestDraw();
        refreshMe();
        throw err;
      }
    }).then(finished, finished);
  }

  function doEraseShape(tool, x1, y1, x2, y2, plan) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const targets = [];
    const prevs = [];
    let blocked = 0;
    for (const [cx, cy] of plan.cells) {
      const p = getPixelAt(cx, cy);
      if (!p) continue;
      if (eraseBlockedReason(p, cx, cy)) {
        blocked += 1;
        continue;
      }
      targets.push({ x: cx, y: cy });
      prevs.push({ x: cx, y: cy, pixel: p });
    }
    if (!targets.length) {
      toast(blocked ? `没有可擦除的像素：${blocked} 格受保护（护盾/屏障/保护）` : '这里没有可擦除的像素', 'info', 2200);
      return;
    }
    applyLocalCells(targets.map((t) => ({ x: t.x, y: t.y, pixel: null })));
    updateInspector();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    const restoreAll = () => applyLocalCells(prevs.map((it) => ({ x: it.x, y: it.y, pixel: it.pixel })));
    enqueueAction(async () => {
      try {
        const body =
          tool === 'line_erase'
            ? { shape: 'line', x1, y1, x2, y2, thickness: clampThickness(state.thickness) }
            : { shape: 'rect', x1, y1, x2, y2 };
        const res = await api('/api/erase', { method: 'POST', body });
        if (res.erased !== targets.length) {
          // 有出入（例如期间被别人抢先擦掉/保护生效）：先恢复再按服务端结果应用
          restoreAll();
          applyErasedCells(res.erasedCells, res.chunkRevs || {});
        } else {
          applyErasedCells(res.erasedCells, res.chunkRevs || {});
        }
        applyPointsFromResponse(res, 0);
        updateInspector();
        const parts = [`已擦除 ${formatInt(res.erased)} 格`];
        if (res.gained > 0) parts.push(`+${formatNum(res.gained)} 积分`);
        else if (res.capped) parts.push('积分已达上限');
        if (res.blocked) parts.push(`${formatInt(res.blocked)} 格受保护跳过`);
        toast(parts.join(' · '), 'success', 2600);
        scheduleRefresh(50);
      } catch (err) {
        restoreAll();
        updateInspector();
        requestDraw();
        refreshMe();
        throw err;
      }
    }).then(finished, finished);
  }

  // ---- 绘制 ----

  async function doPaint(x, y) {
    if (!state.me) {
      openAuth('login');
      toast('先登录，就能落下像素了', 'info');
      return;
    }
    const local = getPixelAt(x, y);
    if (local && local.color === state.selectedColor) {
      toast('这个像素已经是该颜色了（未扣积分）', 'info', 1500);
      return;
    }
    const cost = state.meta ? state.meta.paintCost : 1;
    if (local && local.ownerId !== state.me.id) {
      if (isEternalPixel(local)) {
        toast('这个像素受永久保护，无法修改', 'info', 1800);
        return;
      }
      const cover = protectionCover(x, y, local.ownerId);
      if (cover) {
        const kind = cover.scope === 'all' ? '全体保护' : '区域保护';
        const ok = await confirmAction({
          title: `这个像素有${kind}`,
          message: `它属于 ${local.ownerName}，正在被${kind}覆盖（剩余 ${formatInt(cover.nLeft)} 次）。\n\n继续会${state.pointsLocked ? '' : `消耗你 ${cost} 积分并`}消耗 1 次保护，像素颜色不会改变。`,
          okText: state.pointsLocked ? '继续冲击' : `消耗 ${cost} 积分冲击`,
          cancelText: '算了',
        });
        if (!ok) return;
      } else if (barrierActive(local) || local.shields > 0) {
        let message;
        if (barrierActive(local)) {
          const mins = Math.max(1, Math.ceil((local.barrierExpires - Date.now()) / 60000));
          message = `它属于 ${local.ownerName}，屏障正在生效（剩余 ${local.barrier} 次防护，约 ${mins} 分钟后失效）。\n\n继续会${state.pointsLocked ? '' : `消耗你 ${cost} 积分并`}消耗 1 次屏障防护，像素颜色不会改变。`;
        } else {
          message = `它属于 ${local.ownerName}，目前有 ${local.shields} 层护盾。\n\n继续会${state.pointsLocked ? '' : `消耗你 ${cost} 积分并`}击破 1 层护盾，但像素颜色不会改变；护盾耗尽后才能覆盖。`;
        }
        const ok = await confirmAction({
          title: barrierActive(local) ? '这个像素有屏障' : '这个像素有护盾',
          message,
          okText: state.pointsLocked ? '继续冲击' : `消耗 ${cost} 积分冲击`,
          cancelText: '算了',
        });
        if (!ok) return;
      }
    }
    if (!state.me) return;
    if (!canAfford(cost)) {
      toast('积分不足，稍等片刻会自动恢复', 'warn', 2800);
      return;
    }
    const latest = getPixelAt(x, y);
    if (latest && latest.color === state.selectedColor) {
      toast('这个像素已经是该颜色了（未扣积分）', 'info', 1500);
      return;
    }
    const color = state.selectedColor;
    const me = state.me;
    let optimistic;
    if (!latest) {
      optimistic = { x, y, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
    } else if (latest.ownerId !== me.id && protectionCover(x, y, latest.ownerId)) {
      optimistic = { ...latest };
    } else if (latest.ownerId !== me.id && barrierActive(latest)) {
      optimistic = { ...latest, barrier: latest.barrier - 1 };
    } else if (latest.ownerId !== me.id && latest.shields > 0) {
      optimistic = { ...latest, shields: latest.shields - 1, barrier: 0, barrierExpires: 0 };
    } else if (latest.ownerId !== me.id) {
      optimistic = { x, y, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
    } else {
      optimistic = { ...latest, color };
    }
    const prev = writePixelLocal(x, y, optimistic);
    reserveOptimisticCost(cost);
    updateInspector();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    enqueueAction(async () => {
      try {
        const res = await api('/api/paint', { method: 'POST', body: { x, y, color } });
        applyMutation(res, cost);
        const chargedNote = state.pointsLocked ? '' : `（-${formatNum(res.charged)} 积分）`;
        if (res.type === 'placed') {
          toast(`已绘制${chargedNote}`, 'success', 1400);
        } else if (res.type === 'painted') {
          toast((res.tookOver ? '已覆盖并占领该像素' : '已改色') + chargedNote, 'success', 1400);
        } else if (res.type === 'blocked') {
          let msg;
          if (res.blockedBy === 'eternal') {
            msg = '这个像素受永久保护，无法修改';
          } else if (res.blockedBy === 'protection') {
            const left = res.protection ? res.protection.nLeft : null;
            msg = `保护挡下了这次修改${left !== null ? `，剩余 ${formatInt(left)} 次` : ''}${chargedNote}`;
          } else if (res.blockedBy === 'barrier') {
            msg = `屏障挡下了这次修改，剩余 ${res.pixel.barrier} 次防护${chargedNote}`;
          } else {
            msg = `护盾挡下了这次修改，剩余 ${res.pixel.shields} 层${chargedNote}`;
          }
          toast(msg, 'warn', 2400);
          scheduleRefresh(40);
        } else if (res.type === 'noop') {
          toast('这个像素已经是该颜色了（未扣积分）', 'info', 1400);
        }
        scheduleRefresh(50);
      } catch (err) {
        rollbackOptimistic(x, y, prev, cost);
        throw err;
      }
    }).then(finished, finished);
  }

  // ---- 护盾工具：使用商店道具 或 花积分加 1 层护盾 ----

  function doProtect(x, y) {
    if (!state.me) {
      openAuth('login');
      toast('先登录，才能加护盾', 'info');
      return;
    }
    if (state.activeItem) {
      useItemOnPixel(state.activeItem, x, y);
      return;
    }
    const local = getPixelAt(x, y);
    if (!local) {
      toast('这里还没有像素，先用「绘制」工具涂一格吧', 'info');
      return;
    }
    if (local.ownerId !== state.me.id) {
      toast('只能给自己的像素加护盾', 'warn');
      return;
    }
    const cost = state.meta ? state.meta.shieldCost : 1;
    if (!canAfford(cost)) {
      toast('积分不足，稍等片刻会自动恢复', 'warn', 2800);
      return;
    }
    const prev = writePixelLocal(x, y, { ...local, shields: local.shields + 1 });
    reserveOptimisticCost(cost);
    updateInspector();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    enqueueAction(async () => {
      try {
        const res = await api('/api/protect', { method: 'POST', body: { x, y } });
        applyMutation(res, cost);
        toast(`护盾 +1，当前 ${res.pixel.shields} 层${state.pointsLocked ? '' : `（-${formatNum(res.charged)} 积分）`}`, 'success', 1600);
        scheduleRefresh(50);
      } catch (err) {
        rollbackOptimistic(x, y, prev, cost);
        throw err;
      }
    }).then(finished, finished);
  }

  function useItemOnPixel(itemId, x, y) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const it = shopItemById(itemId);
    if (!it) {
      clearActiveItem();
      return;
    }
    const qty = ownedQty(itemId);
    if (qty <= 0) {
      toast(`「${it.name}」已经用完了，可在商店继续购买`, 'warn', 2400);
      clearActiveItem();
      return;
    }
    const local = getPixelAt(x, y);
    if (!local) {
      toast('这里还没有像素，先用「绘制」工具涂一格吧', 'info');
      return;
    }
    if (local.ownerId !== state.me.id) {
      toast('只能给自己的像素使用道具', 'warn');
      return;
    }
    let optimistic;
    if (it.kind === 'barrier') {
      const now = Date.now();
      const active = barrierActive(local, now) ? local.barrier : 0;
      optimistic = { ...local, barrier: Math.min(50000, active + it.hits), barrierExpires: now + (it.durationMs || 3600000) };
    } else {
      optimistic = { ...local, shields: local.shields + it.hits };
    }
    const prev = writePixelLocal(x, y, optimistic);
    state.inventory[itemId] = qty - 1;
    if (state.inventory[itemId] <= 0) {
      state.inventory[itemId] = 0;
      state.activeItem = null;
    }
    syncUseChip();
    updateToolLocks();
    updateInspector();
    renderShopIfOpen();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    enqueueAction(async () => {
      try {
        const res = await api('/api/shop/use', { method: 'POST', body: { itemId, x, y } });
        applyPixelToCache(res.pixel, res.chunkRev);
        if (res.inventory && typeof res.inventory === 'object') state.inventory = { ...res.inventory };
        applyPointsFromResponse(res, 0);
        if (ownedQty(itemId) <= 0 && state.activeItem === itemId) state.activeItem = null;
        syncUseChip();
        updateToolLocks();
        updateInspector();
        renderShopIfOpen();
        const left = ownedQty(itemId);
        const base =
          it.kind === 'barrier'
            ? `已使用「屏障」：这个像素 1 小时内可防护 ${formatInt(res.pixel.barrier)} 次攻击`
            : `已使用「${it.name}」：这个像素护盾 +${it.hits}（当前 ${res.pixel.shields} 层）`;
        toast(base + (left > 0 ? ` · 剩余 ${left} 个` : ' · 已用完'), 'success', 2600);
        scheduleRefresh(50);
      } catch (err) {
        writePixelLocal(x, y, prev);
        state.inventory[itemId] = qty;
        syncUseChip();
        updateToolLocks();
        updateInspector();
        renderShopIfOpen();
        requestDraw();
        refreshMe();
        throw err;
      }
    }).then(finished, finished);
  }

  // =========================================================================
  // 指针交互：拖动平移 / 点击落笔 / 滚轮缩放
  // =========================================================================

  function pointerPos(e) {
    const rect = canvas.getBoundingClientRect();
    return { x: e.clientX - rect.left, y: e.clientY - rect.top };
  }

  function isInsideCanvas(p) {
    return p.x >= 0 && p.y >= 0 && p.x <= state.cssW && p.y <= state.cssH;
  }

  function updateHover() {
    if (!state.meta) {
      state.hover = { inside: false, x: null, y: null };
      updateInspector();
      return;
    }
    const p = state.pointer;
    if (!p) {
      if (state.hover.inside) {
        state.hover = { inside: false, x: null, y: null };
        updateInspector();
      }
      return;
    }
    const wp = screenToPixel(p.x, p.y);
    if (!wp) {
      if (state.hover.inside) {
        state.hover = { inside: false, x: null, y: null };
        updateInspector();
      }
      return;
    }
    if (state.hover.inside && state.hover.x === wp.x && state.hover.y === wp.y) return;
    state.hover = { inside: true, x: wp.x, y: wp.y };
    if (state.me && activity.inspected.size < 6000) activity.inspected.add(wp.x + ',' + wp.y);
    updateInspector();
  }

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (drag) return;
    drag = {
      id: e.pointerId,
      startClientX: e.clientX,
      startClientY: e.clientY,
      startCx: state.view.cx,
      startCy: state.view.cy,
      moved: 0,
      panning: false,
    };
    try {
      canvas.setPointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
  }

  function onPointerMove(e) {
    const p = pointerPos(e);
    const inside = isInsideCanvas(p);
    state.pointer = inside ? p : null;

    if (drag && e.pointerId === drag.id) {
      const dx = e.clientX - drag.startClientX;
      const dy = e.clientY - drag.startClientY;
      const dist = Math.hypot(dx, dy);
      if (dist > drag.moved) drag.moved = dist;
      if (drag.moved > 5) {
        if (!drag.panning) {
          drag.panning = true;
          canvas.classList.add('dragging');
          state.pointer = null;
        }
        const zoom = state.view.zoom;
        state.view.cx = clamp(drag.startCx - dx / zoom, 0, WORLD);
        state.view.cy = clamp(drag.startCy - dy / zoom, 0, WORLD);
        updateHover();
        requestDraw();
        scheduleRefresh(300);
        return;
      }
    }
    updateHover();
    requestDraw();
  }

  function onPointerUp(e) {
    if (!drag || e.pointerId !== drag.id) return;
    const d = drag;
    drag = null;
    canvas.classList.remove('dragging');
    try {
      canvas.releasePointerCapture(e.pointerId);
    } catch {
      /* ignore */
    }
    const p = pointerPos(e);
    const inside = isInsideCanvas(p);
    state.pointer = inside ? p : null;
    if (!d.panning && e.type === 'pointerup' && inside) {
      const wp = screenToPixel(p.x, p.y);
      if (wp) handleCanvasClick(wp.x, wp.y);
    }
    if (d.panning) scheduleRefresh(0);
    updateHover();
    requestDraw();
  }

  function onWheel(e) {
    if (!state.meta) return;
    e.preventDefault();
    const rect = canvas.getBoundingClientRect();
    const sx = e.clientX - rect.left;
    const sy = e.clientY - rect.top;
    let dy = e.deltaY;
    if (e.deltaMode === 1) dy *= 16;
    else if (e.deltaMode === 2) dy *= 400;
    const factor = clamp(Math.exp(-dy * 0.0012), 0.5, 2);
    zoomAt(sx, sy, state.view.zoom * factor);
  }

  // =========================================================================
  // 初始化
  // =========================================================================

  function applyMeta(meta) {
    state.meta = meta;
    WORLD = meta.worldSize;
    CHUNK = meta.chunkSize;
    CHUNKS_PER_AXIS = meta.chunksPerAxis;
    COLORS = meta.colors;
    state.shopItems = Array.isArray(meta.shopItems) ? meta.shopItems.slice() : [];
    state.selectedColor = 0;
    state.view.cx = WORLD / 2;
    state.view.cy = WORLD / 2;
    state.view.zoom = DEFAULT_ZOOM;
    state.loadedOnce = false;
    state.thickness = clampThickness(state.thickness);
    updateToolLocks();
    syncUseChip();
    syncBrushUI();
  }

  function parseCoordInput(raw) {
    const s = String(raw || '').replace(/[,\s_，]/g, '');
    if (!/^\d{1,9}$/.test(s)) return null;
    const n = Number(s);
    if (!Number.isSafeInteger(n) || n < 0 || n >= WORLD) return null;
    return n;
  }

  function onJumpSubmit(e) {
    e.preventDefault();
    if (!state.meta) return;
    const x = parseCoordInput($('jumpX').value);
    const y = parseCoordInput($('jumpY').value);
    if (x === null || y === null) {
      toast(`请输入 0 ~ ${formatInt(WORLD - 1)} 之间的整数坐标`, 'warn', 2600);
      return;
    }
    state.view.cx = x + 0.5;
    state.view.cy = y + 0.5;
    state.view.zoom = clamp(Math.max(state.view.zoom, 8), minZoomForViewport(), MAX_ZOOM);
    updateZoomLabel();
    updateHover();
    requestDraw();
    scheduleRefresh(0);
    setTimeout(() => reportActivity(), 150);
    toast(`已跳转到 (${formatInt(x)}, ${formatInt(y)})`, 'info', 1600);
  }

  function bindEvents() {
    // 模态框关闭
    document.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const modal = btn.closest('.modal-backdrop');
        if (!modal) return;
        if (modal.id === 'confirmModal') resolveConfirm(false);
        else closeModal(modal);
      });
    });
    document.querySelectorAll('.modal-backdrop').forEach((backdrop) => {
      backdrop.addEventListener('mousedown', (e) => {
        if (e.target !== backdrop) return;
        if (backdrop.id === 'confirmModal') resolveConfirm(false);
        else closeModal(backdrop);
      });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const open = Array.from(document.querySelectorAll('.modal-backdrop:not(.hidden)')).pop();
      if (!open) {
        if (state.lineStart) {
          state.lineStart = null;
          updateInspector();
          requestDraw();
          return;
        }
        if (state.tool === 'area_protect' && state.pendingProtect) {
          cancelActiveMode();
          return;
        }
        if (state.tool === 'protect' && state.activeItem) {
          clearActiveItem();
          return;
        }
        if (state.brushMenuOpen) {
          closeBrushMenu();
          return;
        }
        closeTasks();
        closeShop();
        return;
      }
      if (open.id === 'confirmModal') resolveConfirm(false);
      else closeModal(open);
    });

    // 登录 / 注册
    document.querySelectorAll('#authModal [data-auth-tab]').forEach((tab) => {
      tab.addEventListener('click', () => setAuthMode(tab.dataset.authTab));
    });
    $('authForm').addEventListener('submit', onAuthSubmit);

    // 确认框
    $('confirmOk').addEventListener('click', () => resolveConfirm(true));
    $('confirmCancel').addEventListener('click', () => resolveConfirm(false));

    // 任务栏 / 商店
    $('taskClose').addEventListener('click', closeTasks);
    $('shopClose').addEventListener('click', closeShop);
    $('useChipCancel').addEventListener('click', () => {
      cancelActiveMode();
    });

    // 画笔展开菜单 / 粗细
    $('brushMenuBtn').addEventListener('click', (e) => {
      e.stopPropagation();
      toggleBrushMenu();
    });
    $('brushMenu').addEventListener('click', (e) => {
      e.stopPropagation();
    });
    document.addEventListener('pointerdown', (e) => {
      if (!state.brushMenuOpen) return;
      const wrap = $('brushWrap');
      if (wrap && !wrap.contains(e.target)) closeBrushMenu();
    });
    $('thickMinus').addEventListener('click', () => setThickness(clampThickness(state.thickness) - 1));
    $('thickPlus').addEventListener('click', () => setThickness(clampThickness(state.thickness) + 1));

    // 区域保护使用方式
    $('protectUseAll').addEventListener('click', activateProtectionAll);
    $('protectUseArea').addEventListener('click', startProtectAreaSelection);

    // 坐标跳转
    $('jumpForm').addEventListener('submit', onJumpSubmit);

    // 工具
    document.querySelectorAll('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => {
        setTool(btn.dataset.tool);
        if (state.tool === btn.dataset.tool) closeBrushMenu();
      });
    });

    // 视图按钮
    $('zoomIn').addEventListener('click', () => zoomAt(state.cssW / 2, state.cssH / 2, state.view.zoom * 1.5));
    $('zoomOut').addEventListener('click', () => zoomAt(state.cssW / 2, state.cssH / 2, state.view.zoom / 1.5));
    $('resetView').addEventListener('click', resetView);
    $('openHelp').addEventListener('click', openHelp);

    // 后端设置
    $('apiForm').addEventListener('submit', onApiSubmit);

    // 横幅
    $('bannerRetry').addEventListener('click', () => location.reload());
    $('bannerConfig').addEventListener('click', () => {
      openHelp();
      setTimeout(() => {
        const input = $('apiBaseInput');
        if (input) input.focus();
      }, 60);
    });

    // 画布交互
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    canvas.addEventListener('pointerleave', () => {
      if (drag) return;
      state.pointer = null;
      updateHover();
      requestDraw();
    });
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      if (state.lineStart) {
        state.lineStart = null;
        updateInspector();
        requestDraw();
      }
    });

    // 尺寸变化
    window.addEventListener('resize', () => {
      resizeCanvas();
      scheduleRefresh(120);
    });
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(() => {
        resizeCanvas();
        scheduleRefresh(120);
      });
      ro.observe(canvas);
    }
  }

  async function init() {
    state.token = readToken();
    try {
      const th = Number(localStorage.getItem('pw_thickness'));
      if (Number.isInteger(th) && th >= 1 && th <= 16) state.thickness = th;
    } catch {
      /* ignore */
    }
    setTool('paint');
    renderRules();
    bindEvents();
    renderAuthArea();
    resizeCanvas();

    try {
      // 首次加载合并为一次请求：meta + 当前账号 + 视野区块与像素
      const bbox = visibleWorldBBox();
      const res = await api('/api/sync', {
        method: 'POST',
        body: {
          bootstrap: true,
          x1: bbox.x1,
          y1: bbox.y1,
          x2: bbox.x2,
          y2: bbox.y2,
          cx: state.view.cx,
          cy: state.view.cy,
          have: {},
        },
      });
      if (!res || !res.meta) throw new Error('后端返回数据异常');
      applyMeta(res.meta);
      if (res.sessionInvalid) {
        clearAuth();
        toast('登录已失效，请重新登录', 'warn', 2600);
      } else if (res.user) {
        applyUser(res.user);
        if (res.tasks) {
          state.tasks = res.tasks;
          lastTasksAt = Date.now();
        }
      }
      applySyncPayload(res);
      state.lastChangeAt = performance.now();
      if (typeof res.rev === 'number') state.serverRev = res.rev;
      if (res.truncated) {
        throttledWarn('当前视野内像素块过多，只显示了部分内容，放大后可查看全部');
      }
      if (res.more) {
        state.viewSig = null;
        state.sigView = '';
        setTimeout(() => refreshView(), MORE_FOLLOWUP_MS);
      } else if (typeof res.sig === 'number') {
        state.viewSig = res.sig;
        state.sigView = chunkBoxKeyOf(bbox);
      }
      state.loadedOnce = true;
      markApiOk();
      resetActivityTracking();
      renderAuthArea();
      updateTaskBadge();
      renderTasks();
      renderRules();
      updateCostLabels();
      updateZoomLabel();
      updateToolLocks();
      buildPalette();
      resizeCanvas();
      updateHover();
      updateInspector();
      requestDraw();
    } catch (err) {
      renderAuthArea();
      markApiFailure(err, true);
      return;
    }

    pollLoop();
    setInterval(tickPoints, 300);
    setInterval(tickActivity, 2000);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) {
        reportActivity({ force: true, keepalive: true });
        return;
      }
      scheduleRefresh(0);
      if (state.token) {
        refreshMe();
        scheduleTasksRefresh(0);
      }
    });
  }

  // 切换中 / 英文后重渲染动态界面（静态文本由 PW_I18N 的 DOM 层自动处理）
  if (window.PW_I18N) {
    PW_I18N.onChange(() => {
      try {
        renderAuthArea();
        renderTasks();
        renderShopIfOpen();
        renderRules();
        updateCostLabels();
        updateHelpStats();
        syncUseChip();
        syncBrushUI();
        updateInspector();
        requestDraw();
      } catch {
        /* ignore */
      }
    });
  }

  init();
})();
