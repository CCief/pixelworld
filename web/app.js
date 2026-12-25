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
  const MIN_ZOOM = 0.02;
  const MAX_ZOOM = 64;
  const POLL_MS = 4000;
  const CACHE_LIMIT = 2500;
  // 视野最多横跨 16×16 个区块（1024×1024 像素）。旧版可以缩到 0.02 倍看整张地图，
  // 那会让每次轮询都要扫描视野内全部像素行，把 Cloudflare D1 免费版的每日读取额度打爆。
  const MAX_VIEW_SPAN_CHUNKS = 16;

  const FALLBACK_META = {
    startPoints: 20,
    regenIntervalMs: 15000,
    pointCap: 50000,
    paintCost: 1,
    shieldCost: 1,
    worldSize: 100000000,
    shopItems: [],
    lineMaxPixels: 256,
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
    serverRev: 0,
    viewSig: null,
    sigView: '',
    tasks: null,

    inventory: {},
    shopItems: [],
    activeItem: null,
    lineStart: null,
    buyingItem: null,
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

    // 3.5) 线画笔预览：起点 → 当前鼠标位置
    if (state.tool === 'line' && state.lineStart) {
      drawLinePreview(sxOf, syOf, zoom);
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
      ctx.fillText(tip, W / 2, H / 2 + 16);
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

  // 最小缩放：让视野最多横跨 MAX_VIEW_SPAN_CHUNKS 个区块（含可见世界坐标 ±1 区块的边距）
  function minZoomForViewport() {
    const chunk = CHUNK || 64;
    const spanPx = MAX_VIEW_SPAN_CHUNKS * chunk;
    const W = state.cssW || 1;
    const H = state.cssH || 1;
    const need = Math.max((W + 2 * chunk) / spanPx, (H + 2 * chunk) / spanPx);
    return clamp(Math.max(MIN_ZOOM, need), MIN_ZOOM, MAX_ZOOM);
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

  function drawLineAnchor(px, py, zoom, color) {
    const size = Math.max(zoom, 6);
    ctx.lineWidth = 2.5;
    ctx.strokeStyle = 'rgba(3, 7, 15, 0.82)';
    ctx.strokeRect(px - 1, py - 1, size + 2, size + 2);
    ctx.lineWidth = 1.4;
    ctx.strokeStyle = color;
    ctx.strokeRect(px, py, size, size);
  }

  function drawLinePreview(sxOf, syOf, zoom) {
    const a = state.lineStart;
    if (!a) return;
    const hv = state.hover;
    const hasEnd = hv.inside && hv.x !== null;
    const bx = hasEnd ? hv.x : a.x;
    const by = hasEnd ? hv.y : a.y;
    const maxCells = state.meta ? state.meta.lineMaxPixels || 256 : 256;
    const count = Math.max(Math.abs(bx - a.x), Math.abs(by - a.y)) + 1;
    const ax = sxOf(a.x + 0.5);
    const ay = syOf(a.y + 0.5);
    const tx = sxOf(bx + 0.5);
    const ty = syOf(by + 0.5);
    ctx.save();
    if (count > maxCells) {
      ctx.strokeStyle = 'rgba(251, 113, 133, 0.95)';
      ctx.lineWidth = 2.5;
      ctx.setLineDash([7, 5]);
      ctx.beginPath();
      ctx.moveTo(ax, ay);
      ctx.lineTo(tx, ty);
      ctx.stroke();
      ctx.restore();
      drawLineAnchor(sxOf(a.x), syOf(a.y), zoom, '#fb7185');
      return;
    }
    const cells = lineCells(a.x, a.y, bx, by);
    const col = COLORS[state.selectedColor] || COLORS[0];
    const meId = state.me ? state.me.id : -1;
    for (const [cx, cy] of cells) {
      const px = sxOf(cx);
      const py = syOf(cy);
      const p = getPixelAt(cx, cy);
      if (p && p.color === state.selectedColor) {
        ctx.fillStyle = 'rgba(148, 163, 184, 0.25)';
        ctx.fillRect(px, py, zoom, zoom);
      } else if (p && p.ownerId !== meId && (barrierActive(p) || p.shields > 0)) {
        ctx.fillStyle = 'rgba(251, 191, 36, 0.6)';
        ctx.fillRect(px, py, zoom, zoom);
      } else {
        ctx.globalAlpha = 0.62;
        ctx.fillStyle = col.hex;
        ctx.fillRect(px, py, zoom, zoom);
        ctx.globalAlpha = 1;
      }
    }
    drawLineAnchor(sxOf(a.x), syOf(a.y), zoom, '#ffffff');
    if (hasEnd && (bx !== a.x || by !== a.y)) drawLineAnchor(sxOf(bx), syOf(by), zoom, '#5eead4');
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
      const have = {};
      for (const [key, ch] of chunkCache) {
        if (chunkMeta.has(key)) have[key] = ch.rev;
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
        setTimeout(() => refreshView(), 40);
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
    claimingTask = null;
    clearTimeout(tasksRefreshTimer);
    closeTasks();
    closeShop();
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
    state.points = typeof user.points === 'number' ? user.points : 0;
    state.pointCap = typeof user.pointCap === 'number' ? user.pointCap : 50000;
    state.regenIntervalMs = typeof user.regenIntervalMs === 'number' ? user.regenIntervalMs : 15000;
    state.nextPointInMs = typeof user.nextPointInMs === 'number' ? user.nextPointInMs : null;
    state.nextPointAt = performance.now();
    state.inventory = user.inventory && typeof user.inventory === 'object' ? { ...user.inventory } : {};
    if (state.activeItem && ownedQty(state.activeItem) <= 0) state.activeItem = null;
    updateToolLocks();
    syncUseChip();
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
    if (pv) pv.textContent = String(state.points);
    const rt = $('regenText');
    if (!rt || !state.me) return;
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
        h('div', { class: 'points-main' }, h('span', { class: 'points-label' }, '积分'), h('strong', { id: 'pointsValue' }, String(state.points))),
        h('span', { class: 'regen', id: 'regenText' }, '')
      );
      const chip = h(
        'div',
        { class: 'user-chip', title: '账号 · 可用昵称和密码在任意设备登录' },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, (state.me.username || '?').slice(0, 1)),
        h('span', { class: 'username' }, state.me.username)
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
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: logout }, '退出')
      );
      updatePointsUI();
      updateTaskBadge();
    } else {
      area.append(
        h('button', { class: 'btn btn-ghost help-btn', type: 'button', onclick: openHelp }, '玩法'),
        h('button', { class: 'btn btn-primary', type: 'button', id: 'headerAuthBtn', onclick: () => openAuth('login') }, '登录 / 注册')
      );
    }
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
      acceptAuth(
        res,
        isRegister
          ? `账号「${res.user.username}」注册成功，赠送 ${startPoints} 积分！`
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

  const ACTIVITY_REPORT_SECONDS = 15;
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

  function popcount16(mask) {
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
    if (popcount16(activity.paletteMask) > activity.sentPalette) return true;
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
    const paletteCount = popcount16(activity.paletteMask);
    const regionChanged = state.loadedOnce && activity.sentRegion !== '' && region !== activity.sentRegion;
    const timeDue = seconds >= ACTIVITY_REPORT_SECONDS;
    const dirtyDue = activityDirty() && now - activity.lastSentAt >= 4000;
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
    const regionChanged = state.loadedOnce && activity.sentRegion !== '' && region !== activity.sentRegion;
    const dirtyDue = activityDirty() && now - activity.lastSentAt >= 4000;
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
    } catch (err) {
      if (state.token !== tokenUsed) return;
      if (err && err.status === 401) handleSessionLost(err);
    } finally {
      tasksLoading = false;
    }
  }

  function scheduleTasksRefresh(delay = 900) {
    if (!state.token) return;
    clearTimeout(tasksRefreshTimer);
    tasksRefreshTimer = setTimeout(() => {
      refreshTasks();
    }, delay);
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
    return (state.shopItems || []).find((it) => it.id === id) || null;
  }

  function ownedQty(id) {
    return Math.max(0, Number(state.inventory && state.inventory[id]) || 0);
  }

  function lineBrushOwned() {
    return ownedQty('line_brush') > 0;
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
          class: 'btn btn-small shop-buy ' + (state.points >= it.price ? 'btn-primary' : 'btn-ghost'),
          type: 'button',
          'data-buy-item': it.id,
          disabled: isBuying || state.buyingItem !== null,
          onclick: () => buyItem(it.id),
        },
        isBuying ? '购买中…' : `购买 · ${formatInt(it.price)} 积分`
      );
    }
    let useBtn = null;
    if (it.kind === 'tool') {
      if (qty > 0) {
        useBtn = h('button', { class: 'btn btn-small shop-use btn-ghost', type: 'button', onclick: startLineBrushFromShop }, '去使用');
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
          h('span', { class: 'shop-price' }, formatInt(it.price) + ' 积分')
        ),
        h('span', { class: 'shop-qty' + (qty > 0 ? '' : ' hidden') }, '持有 ×' + qty)
      ),
      h('div', { class: 'shop-desc' }, it.desc),
      h('div', { class: 'shop-tags' }, ...tags.map((t) => h('span', { class: 'shop-tag' }, t))),
      h('div', { class: 'shop-actions' }, buyBtn, useBtn)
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
    if (summary) summary.textContent = `当前积分 ${formatInt(state.points)} · 道具使用不消耗积分`;
    const stackables = state.shopItems.filter((it) => it.repeatable !== false);
    const uniques = state.shopItems.filter((it) => it.repeatable === false);
    body.replaceChildren(
      h(
        'div',
        { class: 'shop-wallet' },
        h('span', { class: 'coin', 'aria-hidden': 'true' }),
        h('span', null, '可用积分 ', h('b', null, formatInt(state.points)))
      ),
      h('div', { class: 'task-section-title' }, '可叠加道具', h('span', null, '用积分购买，可重复堆叠')),
      ...stackables.map(composeShopItem),
      h('div', { class: 'task-section-title' }, '一次性道具', h('span', null, '永久解锁')),
      ...uniques.map(composeShopItem),
      h(
        'p',
        { class: 'shop-foot' },
        '提示：护盾 / 厚护盾 / 屏障 点击「使用」后，再点击你自己的像素生效；购买的道具会一直保存在账号里。'
      )
    );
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
    const drawer = $('shopDrawer');
    if (!drawer) return;
    drawer.classList.remove('hidden');
    renderShop();
  }

  function closeShop() {
    const drawer = $('shopDrawer');
    if (drawer) drawer.classList.add('hidden');
  }

  function startLineBrushFromShop() {
    if (!lineBrushOwned()) {
      toast('先在商店购买线画笔（200 积分）', 'info');
      return;
    }
    closeShop();
    setTool('line');
    toast('线画笔已就绪：在画布上依次点击两个点画出直线', 'success', 2400);
  }

  async function buyItem(itemId) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const it = shopItemById(itemId);
    if (!it || state.buyingItem) return;
    if (state.points < it.price) {
      toast(`积分不足，购买「${it.name}」需要 ${formatInt(it.price)} 积分`, 'warn', 2600);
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
      toast(`已购买「${it.name}」×1（-${formatInt(it.price)} 积分）`, 'success', 2200);
      if (itemId === 'line_brush') toast('线画笔已解锁：点击工具栏的「线画笔」开始画直线', 'info', 3000);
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

  function clearActiveItem() {
    if (!state.activeItem) return;
    state.activeItem = null;
    syncUseChip();
    updateInspector();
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
      const msg = res.capped
        ? `已领取「${title}」，积分达到上限，实际到账 ${res.gained} 积分`
        : `已领取「${title}」+${res.gained} 积分`;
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
    const maxLine = m.lineMaxPixels || 256;
    const items = [
      `点右上角「登录 / 注册」注册账号（昵称 + 密码，送 <b>${m.startPoints} 积分</b>），之后在任何设备都能用昵称和密码登录；<b>永久有效、不会过期</b>。`,
      `积分自动恢复：每 <b>${regenSec} 秒 +1</b>，持有上限 <b>${formatInt(m.pointCap)}</b> 积分。离线时间也会累积，直到上限。`,
      `任务栏：点右上角「任务」打开。每日签到<b>连续奖励递增</b>（第 1 天 +30，之后每天 +10，最高 +100）；每日任务<b>每天随机刷新</b>（在线时长、探索新区域、观察像素、调色盘颜色），全部<b>不消耗积分</b>；成就任务同样只统计这些免费行为。每日任务按北京时间 0 点重置。`,
      `商店：点右上角「商店」用积分购买道具（购买扣积分，<b>使用不扣积分</b>）：<b>护盾</b>（1 积分，防护 1 次）、<b>厚护盾</b>（98 积分，防护 100 次）、<b>屏障</b>（4750 积分，1 小时内防护 5000 次）、<b>线画笔</b>（200 积分，仅能购买一次）。`,
      `道具使用：在商店点「使用」后，再点击<b>你自己的像素</b>生效；厚护盾一次 +100 层护盾；屏障 1 小时后自动失效，期间优先于护盾生效。`,
      `绘制 / 改色：点击任意像素消耗 <b>${m.paintCost} 积分</b>；如果目标颜色和当前一样，不扣分。`,
      `占领：覆盖别人<b>没有护盾、没有屏障</b>的像素后，这个像素就归你了。`,
      `护盾：给自己已有的像素加护盾，<b>${m.shieldCost} 积分 = 1 层</b>，可以无限叠加；给自己的像素改色时，护盾和屏障会保留。`,
      `阻挡：别人修改带护盾的像素时，会消耗对方 ${m.paintCost} 积分和该像素 <b>1 层护盾</b>（屏障生效时改为消耗 1 次屏障防护），颜色不会改变；护盾耗尽后才能被覆盖。被覆盖后原护盾、屏障清零。`,
      `线画笔：购买后在工具栏点击「线画笔」，在画布上依次点击两个点就能画出直线（支持斜线，带实时预览）；直线最长 <b>${maxLine} 格</b>，每格按绘制规则消耗 ${m.paintCost} 积分，已经是目标颜色的格子跳过不扣分。`,
      `画布大小：<b>${formatInt(m.worldSize)} × ${formatInt(m.worldSize)}</b>，坐标 0 ~ ${formatInt(m.worldSize - 1)}，共 16 种颜色。`,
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
    line.textContent =
      `我的数据：${s.pixels} 个像素 · ${s.shields} 层护盾` + (invParts.length ? ` · 道具：${invParts.join('、')}` : '');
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
    if (pl) pl.textContent = state.meta.paintCost + ' 积分';
    if (sl) sl.textContent = state.meta.shieldCost + ' 积分';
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
      b.title = `${c.name} ${c.hex}`;
      b.setAttribute('aria-label', `颜色：${c.name} ${c.hex}`);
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

  function updateToolLocks() {
    const owned = lineBrushOwned();
    const btn = document.querySelector('.tool-btn[data-tool="line"]');
    if (btn) {
      btn.classList.toggle('locked', !owned);
      btn.title = owned
        ? '线画笔：依次点击两个点画出直线（带实时预览，支持斜线）'
        : '线画笔：尚未购买，点击前往商店（200 积分）';
    }
    const label = $('lineToolLabel');
    if (label) label.textContent = owned ? '直线' : '未购买';
    if (state.tool === 'line' && !owned) {
      state.tool = 'paint';
      state.lineStart = null;
      document.querySelectorAll('.tool-btn').forEach((b) => {
        const on = b.dataset.tool === 'paint';
        b.classList.toggle('active', on);
        b.setAttribute('aria-selected', String(on));
      });
      canvas.dataset.tool = 'paint';
      syncUseChip();
      updateInspector();
      requestDraw();
    }
  }

  function syncUseChip() {
    const chip = $('useChip');
    const txt = $('useChipText');
    if (!chip || !txt) return;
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
    const next = tool === 'protect' || tool === 'line' ? tool : 'paint';
    if (next === 'line' && !lineBrushOwned()) {
      if (tool === 'line') {
        toast('线画笔尚未购买：在商店花 200 积分解锁后即可使用', 'info', 2600);
        openShop();
      }
      return;
    }
    if (next !== 'protect' || !opts.keepItem) state.activeItem = null;
    state.tool = next;
    state.lineStart = null;
    document.querySelectorAll('.tool-btn').forEach((b) => {
      const on = b.dataset.tool === state.tool;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    canvas.dataset.tool = state.tool;
    syncUseChip();
    updateInspector();
    requestDraw();
  }

  function toolHintText() {
    const m = state.meta || FALLBACK_META;
    const cost = { paint: m.paintCost || 1, shield: m.shieldCost || 1 };
    const hv = state.hover;
    const onPixel = hv.inside && hv.x !== null;
    const p = onPixel ? getPixelAt(hv.x, hv.y) : null;
    const maxLine = m.lineMaxPixels || 256;

    if (state.tool === 'line') {
      if (!state.me) return '线画笔：登录并购买后可用';
      const a = state.lineStart;
      if (!a) {
        return `线画笔：点击画布选择直线起点 · 最多 ${maxLine} 格 · 每格 ${cost.paint} 积分（已是目标颜色的格子不扣分）`;
      }
      if (!onPixel) return '线画笔：把鼠标移到终点位置预览直线 · Esc / 右键取消';
      const bx = hv.x;
      const by = hv.y;
      const count = Math.max(Math.abs(bx - a.x), Math.abs(by - a.y)) + 1;
      if (count > maxLine) return `这条直线 ${count} 格，超过上限 ${maxLine} 格，请缩短距离（Esc / 右键取消）`;
      const cells = lineCells(a.x, a.y, bx, by);
      const meId = state.me ? state.me.id : -1;
      let need = 0;
      let blocked = 0;
      let skipped = 0;
      for (const [cx, cy] of cells) {
        const cp = getPixelAt(cx, cy);
        if (cp && cp.color === state.selectedColor) {
          skipped += 1;
          continue;
        }
        need += 1;
        if (cp && cp.ownerId !== meId && (barrierActive(cp) || cp.shields > 0)) blocked += 1;
      }
      if (need === 0) return `直线预览：${cells.length} 格都已是目标颜色，点击也不扣分（Esc / 右键取消）`;
      return `直线预览：${cells.length} 格 · 消耗 ${need} 积分${skipped ? `（跳过 ${skipped} 格同色）` : ''}${
        blocked ? ` · ${blocked} 格会击中护盾/屏障（颜色不变）` : ''
      } · 再次点击绘制`;
    }

    if (state.tool === 'protect') {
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
      const col = COLORS[p.color];
      colorEl.textContent = col ? `${col.name} ${col.hex}` : `颜色 ${p.color}`;
    }
  }

  // =========================================================================
  // 落笔 / 加护盾
  // =========================================================================

  function applyPointsFromResponse(res, reservedCost = 0) {
    pendingCost = Math.max(0, pendingCost - reservedCost);
    if (!res || typeof res.points !== 'number') return;
    if (typeof res.pointCap === 'number') state.pointCap = res.pointCap;
    if (typeof res.regenIntervalMs === 'number') state.regenIntervalMs = res.regenIntervalMs;
    // 后端结果减去仍在队列里的预扣分，避免连续点击时积分显示回弹
    state.points = Math.max(0, Math.min(state.pointCap, res.points - pendingCost));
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

  function reserveOptimisticCost(cost) {
    const wasCapped = state.points >= state.pointCap;
    pendingCost += cost;
    state.points = Math.max(0, state.points - cost);
    if (wasCapped) {
      state.nextPointInMs = state.regenIntervalMs;
      state.nextPointAt = performance.now();
    }
    updatePointsUI();
  }

  function rollbackOptimistic(x, y, prev, cost) {
    writePixelLocal(x, y, prev);
    pendingCost = Math.max(0, pendingCost - cost);
    state.points = Math.min(state.pointCap, state.points + cost);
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
    if (state.tool === 'line') handleLineClick(x, y);
    else if (state.tool === 'protect') doProtect(x, y);
    else doPaint(x, y);
  }

  // ---- 线画笔 ----

  function handleLineClick(x, y) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    if (!lineBrushOwned()) {
      toast('需要先在商店购买线画笔', 'warn');
      setTool('paint');
      return;
    }
    if (!state.lineStart) {
      state.lineStart = { x, y };
      updateInspector();
      requestDraw();
      return;
    }
    const a = state.lineStart;
    if (a.x === x && a.y === y) {
      // 再次点击起点：取消
      state.lineStart = null;
      updateInspector();
      requestDraw();
      return;
    }
    const maxLine = state.meta ? state.meta.lineMaxPixels || 256 : 256;
    const count = Math.max(Math.abs(x - a.x), Math.abs(y - a.y)) + 1;
    if (count > maxLine) {
      toast(`这条直线 ${count} 格，超过上限 ${maxLine} 格，请缩短距离`, 'warn', 2600);
      return;
    }
    state.lineStart = null;
    drawLineFromTo(a.x, a.y, x, y);
    updateInspector();
    requestDraw();
  }

  function drawLineFromTo(x1, y1, x2, y2) {
    if (!state.me) {
      openAuth('login');
      return;
    }
    const color = state.selectedColor;
    const me = state.me;
    const cells = lineCells(x1, y1, x2, y2);
    const plan = [];
    let cost = 0;
    let blocked = 0;
    for (const [cx, cy] of cells) {
      const p = getPixelAt(cx, cy);
      if (p && p.color === color) continue;
      let optimistic;
      if (!p) {
        optimistic = { x: cx, y: cy, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
      } else if (p.ownerId !== me.id && barrierActive(p)) {
        optimistic = { ...p, barrier: p.barrier - 1 };
        blocked += 1;
      } else if (p.ownerId !== me.id && p.shields > 0) {
        optimistic = { ...p, shields: p.shields - 1, barrier: 0, barrierExpires: 0 };
        blocked += 1;
      } else if (p.ownerId !== me.id) {
        optimistic = { x: cx, y: cy, color, shields: 0, barrier: 0, barrierExpires: 0, ownerId: me.id, ownerName: me.username };
      } else {
        optimistic = { ...p, color };
      }
      plan.push({ x: cx, y: cy, optimistic });
      cost += 1;
    }
    if (!plan.length) {
      toast('这条线上的像素都已经是该颜色了（未扣积分）', 'info', 2000);
      return;
    }
    const paintCost = state.meta ? state.meta.paintCost : 1;
    const totalCost = cost * paintCost;
    if (state.points < totalCost) {
      toast(`积分不足：这条直线需要 ${totalCost} 积分，当前只有 ${state.points} 积分`, 'warn', 2800);
      return;
    }
    const prevs = [];
    for (const item of plan) {
      prevs.push({ x: item.x, y: item.y, prev: writePixelLocal(item.x, item.y, item.optimistic) });
    }
    reserveOptimisticCost(totalCost);
    updateInspector();
    pendingWrites++;
    const finished = () => {
      pendingWrites = Math.max(0, pendingWrites - 1);
      scheduleRefresh(60);
    };
    enqueueAction(async () => {
      try {
        const res = await api('/api/line', { method: 'POST', body: { x1, y1, x2, y2, color } });
        const revs = res.chunkRevs || {};
        for (const px of res.pixels || []) {
          const k = Math.floor(px.x / CHUNK) + ',' + Math.floor(px.y / CHUNK);
          applyPixelToCache(px, revs[k] !== undefined ? revs[k] : 1);
        }
        applyPointsFromResponse(res, totalCost);
        updateInspector();
        scheduleTasksRefresh();
        if (res.changed > 0) {
          toast(
            `已画线：${res.changed} 格${res.skipped ? `（跳过 ${res.skipped} 格同色）` : ''}${
              res.blocked ? `，${res.blocked} 格击中护盾/屏障` : ''
            }（-${res.charged} 积分）`,
            'success',
            2400
          );
        } else {
          toast('这条线上的像素都已经是该颜色了（未扣积分）', 'info', 2000);
        }
        scheduleRefresh(50);
      } catch (err) {
        for (let i = prevs.length - 1; i >= 0; i--) {
          const it = prevs[i];
          writePixelLocal(it.x, it.y, it.prev);
        }
        pendingCost = Math.max(0, pendingCost - totalCost);
        state.points = Math.min(state.pointCap, state.points + totalCost);
        updatePointsUI();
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
    if (local && local.ownerId !== state.me.id && (barrierActive(local) || local.shields > 0)) {
      const cost = state.meta ? state.meta.paintCost : 1;
      let message;
      if (barrierActive(local)) {
        const mins = Math.max(1, Math.ceil((local.barrierExpires - Date.now()) / 60000));
        message = `它属于 ${local.ownerName}，屏障正在生效（剩余 ${local.barrier} 次防护，约 ${mins} 分钟后失效）。\n\n继续会消耗你 ${cost} 积分并消耗 1 次屏障防护，像素颜色不会改变。`;
      } else {
        message = `它属于 ${local.ownerName}，目前有 ${local.shields} 层护盾。\n\n继续会消耗你 ${cost} 积分并击破 1 层护盾，但像素颜色不会改变；护盾耗尽后才能覆盖。`;
      }
      const ok = await confirmAction({
        title: barrierActive(local) ? '这个像素有屏障' : '这个像素有护盾',
        message,
        okText: `消耗 ${cost} 积分冲击`,
        cancelText: '算了',
      });
      if (!ok) return;
    }
    if (!state.me) return;
    const cost = state.meta ? state.meta.paintCost : 1;
    if (state.points < cost) {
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
        if (res.type === 'placed') {
          toast(`已绘制（-${res.charged} 积分）`, 'success', 1400);
        } else if (res.type === 'painted') {
          toast((res.tookOver ? '已覆盖并占领该像素' : '已改色') + `（-${res.charged} 积分）`, 'success', 1400);
        } else if (res.type === 'blocked') {
          const msg =
            res.blockedBy === 'barrier'
              ? `屏障挡下了这次修改，剩余 ${res.pixel.barrier} 次防护（-${res.charged} 积分）`
              : `护盾挡下了这次修改，剩余 ${res.pixel.shields} 层（-${res.charged} 积分）`;
          toast(msg, 'warn', 2400);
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
    if (state.points < cost) {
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
        toast(`护盾 +1，当前 ${res.pixel.shields} 层（-${res.charged} 积分）`, 'success', 1600);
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
        scheduleRefresh(160);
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
    updateToolLocks();
    syncUseChip();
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
        if (state.tool === 'protect' && state.activeItem) {
          clearActiveItem();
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
      clearActiveItem();
    });

    // 坐标跳转
    $('jumpForm').addEventListener('submit', onJumpSubmit);

    // 工具
    document.querySelectorAll('.tool-btn').forEach((btn) => {
      btn.addEventListener('click', () => setTool(btn.dataset.tool));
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
        if (res.tasks) state.tasks = res.tasks;
      }
      applySyncPayload(res);
      if (typeof res.rev === 'number') state.serverRev = res.rev;
      if (res.truncated) {
        throttledWarn('当前视野内像素块过多，只显示了部分内容，放大后可查看全部');
      }
      if (res.more) {
        state.viewSig = null;
        state.sigView = '';
        setTimeout(() => refreshView(), 80);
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

    setInterval(() => {
      if (!document.hidden) refreshView();
    }, POLL_MS);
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
        refreshTasks();
      }
    });
  }

  init();
})();
