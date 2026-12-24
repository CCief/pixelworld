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

  const FALLBACK_META = {
    startPoints: 20,
    tempTtlMs: 0,
    regenIntervalMs: 15000,
    pointCap: 50000,
    paintCost: 1,
    shieldCost: 1,
    worldSize: 100000000,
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
    tasks: null,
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
  let guestBusy = false;
  let claimingTask = null;
  let tasksLoading = false;
  let tasksRefreshTimer = null;
  let drag = null;
  let drawScheduled = false;

  // =========================================================================
  // API / Toast
  // =========================================================================

  async function api(path, { method = 'GET', body } = {}) {
    const headers = {};
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (state.token) headers.Authorization = 'Bearer ' + state.token;
    let res;
    try {
      res = await fetch(API_BASE + path, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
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
    document.body.classList.remove('api-down');
    const banner = $('banner');
    if (banner) banner.classList.add('hidden');
  }

  function markApiFailure(err, initial = false) {
    state.apiFailures += 1;
    if (!initial && state.loadedOnce && state.apiFailures < 2) return;
    const banner = $('banner');
    const text = $('bannerText');
    if (text) {
      if (err && err.status && err.status !== 404) {
        text.textContent = `无法连接后端服务（HTTP ${err.status}）。请确认后端已启动，或点击「配置后端」检查地址。`;
      } else {
        text.textContent = '无法连接后端服务。若前端部署在 GitHub Pages，请点击「配置后端」填写内网穿透提供的公网地址。';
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
          ctx.fillStyle = '#7dd3fc';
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

    // 4) 视野内还没有任何像素时的提示
    if (state.loadedOnce && chunkMeta.size === 0 && !state.hover.inside) {
      ctx.fillStyle = 'rgba(148, 163, 184, 0.62)';
      ctx.font = '500 14px "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      const tip = state.me
        ? '这片区域还是空的 —— 点击画布，落下第一颗像素'
        : '这片区域还是空的 —— 登录或临时体验后点击画布，落下第一颗像素';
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

  function zoomAt(sx, sy, nextZoom) {
    const z = state.view.zoom;
    const nz = clamp(nextZoom, MIN_ZOOM, MAX_ZOOM);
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
      if (px.shields > 0) shielded.push(px);
    }
    ch.shielded = shielded;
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
    ch.pixels.set(ly * CHUNK + lx, {
      x: pixel.x,
      y: pixel.y,
      color: pixel.color,
      shields: pixel.shields,
      ownerId: pixel.ownerId,
      ownerName: pixel.ownerName,
    });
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
        ch.pixels.set(ly * CHUNK + lx, {
          x: cx * CHUNK + lx,
          y: cy * CHUNK + ly,
          color: arr[2],
          shields: arr[3],
          ownerId: arr[4],
          ownerName: arr[5],
        });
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
    refreshInFlight = true;
    try {
      const bbox = visibleWorldBBox();
      const have = {};
      for (const [key, ch] of chunkCache) {
        if (chunkMeta.has(key)) have[key] = ch.rev;
      }
      // 一次往返同时拿到视野内区块 meta 和缺失的像素数据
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
        },
      });
      if (pendingWrites > 0) {
        // 请求期间用户又落了笔，丢弃这次可能较旧的区块快照，等写入完成后再拉
        refreshAgain = true;
        return;
      }
      applySyncPayload(res);
      if (res.truncated) {
        throttledWarn('当前视野内像素块过多，只显示了部分内容，放大后可查看全部');
      }
      if (res.more) refreshAgain = true;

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
    claimingTask = null;
    clearTimeout(tasksRefreshTimer);
    closeTasks();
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
    const msg = (err && err.message) || '登录凭据已失效，请重新登录或临时体验';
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
      const regular = state.me.isTemp === false;
      const pill = h(
        'div',
        {
          class: 'points-pill',
          title: `积分会随时间自动恢复（上限 ${formatInt(state.pointCap)}），可在任务栏领取任务奖励`,
        },
        h('span', { class: 'coin', 'aria-hidden': 'true' }),
        h('div', { class: 'points-main' }, h('span', { class: 'points-label' }, '积分'), h('strong', { id: 'pointsValue' }, String(state.points))),
        h('span', { class: 'regen', id: 'regenText' }, '')
      );
      const chip = h(
        'div',
        { class: 'user-chip', title: regular ? '正式账号 · 可用昵称和密码在任意设备登录' : '临时账号 · 凭据只保存在当前浏览器' },
        h('span', { class: 'avatar', 'aria-hidden': 'true' }, (state.me.username || '?').slice(0, 1)),
        h('span', { class: 'username' }, state.me.username),
        h('span', { class: regular ? 'tag tag-regular' : 'tag' }, regular ? '正式' : '临时')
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
        h('button', { class: 'btn btn-ghost help-btn', type: 'button', onclick: openHelp }, '玩法'),
        chip,
        h('button', { class: 'btn btn-ghost', type: 'button', onclick: logout }, '退出')
      );
      updatePointsUI();
      updateTaskBadge();
    } else {
      area.append(
        h('button', { class: 'btn btn-ghost help-btn', type: 'button', onclick: openHelp }, '玩法'),
        h('button', { class: 'btn btn-ghost', type: 'button', id: 'headerGuestBtn', onclick: doGuest }, '临时体验'),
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
          ? `正式账号「${res.user.username}」注册成功，赠送 ${startPoints} 积分！`
          : `欢迎回来，${res.user.username}！`
      );
    } catch (err) {
      authFail(err && err.message ? err.message : '操作失败，请重试');
    } finally {
      btn.disabled = false;
      btn.textContent = state.authMode === 'register' ? '注册并进入' : '登录';
    }
  }

  async function doGuest() {
    if (guestBusy) return;
    guestBusy = true;
    const btn = $('guestBtn');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '正在创建临时账号…';
    }
    try {
      const res = await api('/api/register', { method: 'POST', body: { username: '' } });
      const startPoints = state.meta ? state.meta.startPoints : 20;
      acceptAuth(res, `临时账号「${res.user.username}」已就绪，赠送 ${startPoints} 积分！`);
    } catch (err) {
      const modal = $('authModal');
      if (modal && !modal.classList.contains('hidden')) authFail(err && err.message ? err.message : '创建临时账号失败，请重试');
      else toastError(err);
    } finally {
      guestBusy = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '临时体验（免注册，立即开画）';
      }
    }
  }

  async function logout() {
    const isTemp = !state.me || state.me.isTemp !== false;
    const ok = await confirmAction(
      isTemp
        ? {
            title: '退出这个临时账号？',
            message:
              '临时账号没有密码，登录凭据只保存在当前浏览器。\n退出后这个浏览器将无法再回到该账号，剩余积分也会一起失去（已画的像素仍留在画布上）。',
            okText: '仍要退出',
            cancelText: '取消',
          }
        : {
            title: '退出登录？',
            message: '退出后会回到未登录状态；像素、积分和护盾都保留在这个正式账号里，之后随时可以用昵称和密码重新登录。',
            okText: '退出登录',
            cancelText: '取消',
          }
    );
    if (!ok) return;
    // 先清本地登录态并立即更新界面，注销请求在后台发出
    const req = api('/api/logout', { method: 'POST', body: {} }).catch(() => {});
    clearAuth();
    closeTasks();
    renderAuthArea();
    updateInspector();
    requestDraw();
    toast(isTemp ? '已退出，可随时重新登录或临时体验' : '已退出登录，欢迎随时回来', 'info', 2200);
    void req;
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
          h('span', { class: 'task-count' }, t.progress + '/' + t.target)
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
      body.replaceChildren(h('div', { class: 'task-empty' }, '登录或临时体验后，完成每日任务与成就任务就能领取积分奖励。'));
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
          ? `有 ${claimable} 个奖励可以领取 · 每日任务 0 点（北京时间）重置`
          : '完成每日任务与成就任务，领取积分奖励';
    }
    body.replaceChildren(
      h('div', { class: 'task-section-title' }, '每日任务', h('span', null, '每日 0 点重置（北京时间）')),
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
    const items = [
      `点右上角「登录 / 注册」可以注册 <b>正式账号</b>（昵称 + 密码），之后在任何设备都能用密码登录；也可以直接点「临时体验」一键创建<b>临时账号</b>（凭据只保存在当前浏览器）。两种账号都送 <b>${m.startPoints} 积分</b>，<b>永久有效、不会过期</b>。`,
      `积分自动恢复：每 <b>${regenSec} 秒 +1</b>，持有上限 <b>${formatInt(m.pointCap)}</b> 积分。离线时间也会累积，直到上限。`,
      `任务栏：点右上角「任务」打开任务栏，完成每日任务与成就任务即可领取积分奖励；每日任务按北京时间 0 点重置。`,
      `绘制 / 改色：点击任意像素消耗 <b>${m.paintCost} 积分</b>；如果目标颜色和当前一样，不扣分。`,
      `占领：覆盖别人<b>没有护盾</b>的像素后，这个像素就归你了。`,
      `护盾：给自己已有的像素加护盾，<b>${m.shieldCost} 积分 = 1 层</b>，可以无限叠加；给自己的像素改色时，护盾会保留。`,
      `护盾阻挡：别人修改带护盾的像素时，会消耗对方 ${m.paintCost} 积分和该像素 <b>1 层护盾</b>，颜色不会改变；护盾耗尽后才能被覆盖。被覆盖后原护盾清零。`,
      `画布大小：<b>${formatInt(m.worldSize)} × ${formatInt(m.worldSize)}</b>，坐标 0 ~ ${formatInt(m.worldSize - 1)}，共 16 种颜色。`,
    ];
    list.innerHTML = items.map((t) => '<li>' + t + '</li>').join('');
  }

  function updateHelpStats() {
    const line = $('myStats');
    if (!line) return;
    if (!state.me) {
      line.textContent = '尚未登录。点右上角「登录 / 注册」，或直接「临时体验」。';
      return;
    }
    const s = state.me.stats || { pixels: 0, shields: 0 };
    const kind = state.me.isTemp === false ? '正式账号（可用昵称和密码登录）' : '临时账号（仅当前浏览器有效）';
    line.textContent = `我的数据：${s.pixels} 个像素 · ${s.shields} 层护盾 · ${kind}`;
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

  function setTool(tool) {
    state.tool = tool === 'protect' ? 'protect' : 'paint';
    document.querySelectorAll('.tool-btn').forEach((b) => {
      const on = b.dataset.tool === state.tool;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', String(on));
    });
    canvas.dataset.tool = state.tool;
    updateInspector();
    requestDraw();
  }

  function toolHintText() {
    const cost = state.meta
      ? { paint: state.meta.paintCost, shield: state.meta.shieldCost }
      : { paint: 1, shield: 1 };
    const hv = state.hover;
    const onPixel = hv.inside && hv.x !== null;
    const p = onPixel ? getPixelAt(hv.x, hv.y) : null;

    if (state.tool === 'protect') {
      if (!state.me) return '护盾工具：登录或临时体验后，点击自己的像素加护盾（1 积分 / 层）';
      if (!p) return onPixel ? '这里还没有像素，先用「绘制」工具涂一格' : '点击自己的像素加 1 层护盾（' + cost.shield + ' 积分 / 层）';
      if (p.ownerId !== state.me.id) return '只能给自己的像素加护盾';
      return `点击加 1 层护盾（当前 ${p.shields} 层，消耗 ${cost.shield} 积分）`;
    }

    if (!state.me) return '绘制工具：登录或临时体验后，点击画布落下像素（1 积分 / 格）';
    if (!onPixel) return `点击画布绘制当前颜色（${cost.paint} 积分 / 格）· 拖动平移 · 滚轮缩放`;
    if (!p) return `空地 · 点击用当前颜色绘制（${cost.paint} 积分）`;
    if (p.ownerId === state.me.id) {
      if (p.color === state.selectedColor) return '这是你自己的像素，已经是所选颜色（点击不扣分）';
      return p.shields > 0
        ? `自己的像素 · 改色消耗 ${cost.paint} 积分，护盾保留`
        : `自己的像素 · 改色消耗 ${cost.paint} 积分`;
    }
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
    if (state.tool === 'protect') doProtect(x, y);
    else doPaint(x, y);
  }

  async function doPaint(x, y) {
    if (!state.me) {
      openAuth('login');
      toast('先登录或临时体验，就能落下像素了', 'info');
      return;
    }
    const local = getPixelAt(x, y);
    if (local && local.color === state.selectedColor) {
      toast('这个像素已经是该颜色了（未扣积分）', 'info', 1500);
      return;
    }
    if (local && local.ownerId !== state.me.id && local.shields > 0) {
      const cost = state.meta ? state.meta.paintCost : 1;
      const ok = await confirmAction({
        title: '这个像素有护盾',
        message: `它属于 ${local.ownerName}，目前有 ${local.shields} 层护盾。\n\n继续会消耗你 ${cost} 积分并击破 1 层护盾，但像素颜色不会改变；护盾耗尽后才能覆盖。`,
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
      optimistic = { x, y, color, shields: 0, ownerId: me.id, ownerName: me.username };
    } else if (latest.ownerId !== me.id && latest.shields > 0) {
      optimistic = { ...latest, shields: latest.shields - 1 };
    } else if (latest.ownerId !== me.id) {
      optimistic = { x, y, color, shields: 0, ownerId: me.id, ownerName: me.username };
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
          toast(`护盾挡下了这次修改，剩余 ${res.pixel.shields} 层（-${res.charged} 积分）`, 'warn', 2400);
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

  function doProtect(x, y) {
    if (!state.me) {
      openAuth('login');
      toast('先登录或临时体验，才能加护盾', 'info');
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
    state.selectedColor = 0;
    state.view.cx = WORLD / 2;
    state.view.cy = WORLD / 2;
    state.view.zoom = DEFAULT_ZOOM;
    state.loadedOnce = false;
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
    state.view.zoom = clamp(Math.max(state.view.zoom, 8), MIN_ZOOM, MAX_ZOOM);
    updateZoomLabel();
    updateHover();
    requestDraw();
    scheduleRefresh(0);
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
        closeTasks();
        return;
      }
      if (open.id === 'confirmModal') resolveConfirm(false);
      else closeModal(open);
    });

    // 登录 / 注册正式账号 + 临时体验
    document.querySelectorAll('#authModal [data-auth-tab]').forEach((tab) => {
      tab.addEventListener('click', () => setAuthMode(tab.dataset.authTab));
    });
    $('authForm').addEventListener('submit', onAuthSubmit);
    $('guestBtn').addEventListener('click', doGuest);

    // 确认框
    $('confirmOk').addEventListener('click', () => resolveConfirm(true));
    $('confirmCancel').addEventListener('click', () => resolveConfirm(false));

    // 任务栏
    $('taskClose').addEventListener('click', closeTasks);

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
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());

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
        toast('登录凭据已失效，请重新登录或临时体验', 'warn', 2600);
      } else if (res.user) {
        applyUser(res.user);
        if (res.tasks) state.tasks = res.tasks;
      }
      applySyncPayload(res);
      if (res.truncated) {
        throttledWarn('当前视野内像素块过多，只显示了部分内容，放大后可查看全部');
      }
      if (res.more) setTimeout(() => refreshView(), 80);
      state.loadedOnce = true;
      markApiOk();
      renderAuthArea();
      updateTaskBadge();
      renderTasks();
      renderRules();
      updateCostLabels();
      updateZoomLabel();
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
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      scheduleRefresh(0);
      if (state.token) {
        refreshMe();
        refreshTasks();
      }
    });
  }

  init();
})();
