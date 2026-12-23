#!/usr/bin/env node
'use strict';

/**
 * 一键上线（方案 A：GitHub Pages 静态前端 + 本机后端 + 公网 HTTPS 临时隧道）
 *
 * 它做四件事：
 *   1. 检查本机后端 127.0.0.1:8787，没启动就用 TRUST_PROXY=1 启动（数据仍然只写本机 data/pixelworld.db）
 *   2. 用 tunnelmole 创建一条公网 HTTPS 隧道（地址形如 https://xxxx.tunnelmole.net）
 *   3. 把新地址写进 web/config.js，自动 commit 并 push（GitHub Pages 会重新部署，约 1 分钟生效）
 *   4. 保持前台运行；按 Ctrl+C 同时关闭隧道（如果是它启动的后端也会一并关闭）
 *
 * 用法：npm run online
 * 注意：免费临时隧道的域名每次重启可能变化；地址变化时本脚本会自动更新 config.js 并推送。
 *       想要固定域名请换 cloudflared named tunnel / frp / cpolar 等持久方案，再把地址填进 web/config.js。
 */

const { spawn, spawnSync } = require('node:child_process');
const { readFileSync, writeFileSync } = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const CONFIG_FILE = path.join(ROOT, 'web', 'config.js');
const PORT = Number(process.env.PORT) || 8787;
const BACKEND = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');

let serverChild = null;
let tunnelChild = null;
let restartTimer = null;
let stopping = false;
let currentUrl = '';
let handledUrl = '';
let healthTimer = null;
let healthChecking = false;
let healthFails = 0;

function killTree(child) {
  if (!child || child.killed) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } else {
      child.kill();
    }
  } catch {
    /* ignore */
  }
}

function stopChildren() {
  if (stopping) return;
  stopping = true;
  if (restartTimer) {
    clearTimeout(restartTimer);
    restartTimer = null;
  }
  for (const child of [tunnelChild, serverChild]) killTree(child);
}

function scheduleTunnelRestart(reason) {
  if (stopping || restartTimer) return;
  console.error(`[online] ${reason}，4 秒后自动重建隧道（不需要重新运行命令）...`);
  restartTimer = setTimeout(() => {
    restartTimer = null;
    if (!stopping) startTunnel();
  }, 4000);
}

process.on('SIGINT', () => {
  console.log('\n[online] 正在关闭隧道与后端...');
  stopChildren();
  process.exit(0);
});
process.on('SIGTERM', () => {
  stopChildren();
  process.exit(0);
});

async function backendUp() {
  try {
    const res = await fetch(BACKEND + '/api/health', { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

function pagesUrlFromGit() {
  const r = spawnSync('git', ['remote', 'get-url', 'origin'], { cwd: ROOT, encoding: 'utf8' });
  const m = /github\.com[:/]([^/]+)\/([^/]+?)(?:\.git)?$/i.exec(String(r.stdout || '').trim());
  return m ? `https://${m[1].toLowerCase()}.github.io/${m[2]}/` : '(未检测到 GitHub 远程仓库)';
}

function updateConfigAndPush(url) {
  const pages = pagesUrlFromGit();
  let changed = false;
  let pushed = false;

  try {
    const before = readFileSync(CONFIG_FILE, 'utf8');
    const after = before.replace(
      /^window\.PIXELWORLD_API_BASE\s*=\s*"[^"]*"\s*;/m,
      `window.PIXELWORLD_API_BASE = "${url}";`
    );
    if (after !== before) {
      writeFileSync(CONFIG_FILE, after, 'utf8');
      changed = true;
      console.log('[online] web/config.js 已写入新的隧道地址');

      const inRepo =
        spawnSync('git', ['rev-parse', '--is-inside-work-tree'], { cwd: ROOT, encoding: 'utf8' }).stdout.trim() === 'true';
      if (inRepo) {
        spawnSync('git', ['add', 'web/config.js'], { cwd: ROOT, stdio: 'inherit' });
        const staged = spawnSync('git', ['diff', '--cached', '--quiet'], { cwd: ROOT });
        if (staged.status !== 0) {
          const committed = spawnSync(
            'git',
            ['commit', '-m', `chore: update tunnel URL (${new Date().toISOString().slice(0, 10)})`],
            { cwd: ROOT, stdio: 'inherit' }
          );
          if (committed.status === 0) {
            // 优先使用 gh 的凭据助手，其次使用本机默认 git 凭据
            let push = spawnSync(
              'git',
              ['-c', 'credential.helper=', '-c', 'credential.helper=!gh auth git-credential', 'push'],
              { cwd: ROOT, stdio: 'inherit' }
            );
            if (push.status !== 0) {
              push = spawnSync('git', ['push'], { cwd: ROOT, stdio: 'inherit' });
            }
            pushed = push.status === 0;
          }
        }
      }
    }
  } catch (err) {
    console.error('[online] 更新 config.js 失败：' + (err && err.message ? err.message : err));
  }

  console.log('\n============================================================');
  console.log('  公网后端 : ' + url);
  console.log('  Pages 前端: ' + pages);
  console.log('  数据位置 : ' + path.join(ROOT, 'data') + ' 文件夹（全部数据都在这里，只存在本机）');
  if (changed) {
    console.log(
      pushed
        ? '  config.js 已更新并 push，GitHub Pages 会在约 1 分钟内重新部署生效。'
        : '  config.js 已更新，但自动 push 失败：请手动提交并推送 web/config.js。'
    );
  } else {
    console.log('  config.js 里的地址没有变化，无需更新。');
  }
  console.log('  保持这个窗口开着；按 Ctrl+C 停止（停止后公网访问会断开，本地数据不受影响）。');
  console.log('============================================================\n');
}

function handleUrl(url) {
  if (!url || url === handledUrl) return;
  handledUrl = url;
  healthFails = 0;
  updateConfigAndPush(url);
}

async function publicHealthy(url) {
  try {
    const res = await fetch(url + '/api/health', {
      signal: AbortSignal.timeout(12000),
      headers: { 'cache-control': 'no-cache' },
    });
    if (!res.ok) return false;
    const data = await res.json().catch(() => null);
    return !!(data && data.ok === true);
  } catch {
    return false;
  }
}

/**
 * 免费隧道的域名可能被服务端悄悄回收（客户端进程还在、但公网已经 404），
 * 或连接假死。这里每 20 秒从公网实测一次 /api/health，连续 2 次失败就重建隧道。
 */
function startHealthWatch() {
  if (healthTimer) return;
  healthTimer = setInterval(async () => {
    if (stopping || healthChecking || !currentUrl) return;
    healthChecking = true;
    const url = currentUrl;
    const ok = await publicHealthy(url);
    healthChecking = false;
    if (stopping || url !== currentUrl) return;
    if (ok) {
      healthFails = 0;
      return;
    }
    healthFails++;
    console.error(`[online] 公网隧道健康检查失败（${healthFails}/2）：${url}`);
    if (healthFails >= 2) {
      healthFails = 0;
      const dead = tunnelChild;
      tunnelChild = null;
      killTree(dead);
      currentUrl = '';
      handledUrl = '';
      scheduleTunnelRestart('公网隧道已失效（域名被回收或连接假死）');
    }
  }, 20000);
  if (healthTimer.unref) healthTimer.unref();
}

function startTunnel() {
  handledUrl = '';
  healthFails = 0;
  const isWin = process.platform === 'win32';
  console.log(`[online] 正在创建公网 HTTPS 隧道（tunnelmole → 127.0.0.1:${PORT}）...`);
  const child = isWin
    ? spawn('cmd', ['/c', `npx --yes tunnelmole ${PORT}`], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] })
    : spawn('npx', ['--yes', 'tunnelmole', String(PORT)], { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

  let buf = '';
  let gotUrl = false;
  let childDead = false;
  const watchdog = setTimeout(() => {
    if (stopping || gotUrl || childDead || tunnelChild !== child) return;
    console.error('[online] 隧道 60 秒内没有拿到公网地址（tunnelmole 服务可能抽风），正在重建隧道...');
    childDead = true;
    tunnelChild = null;
    killTree(child);
    scheduleTunnelRestart('隧道超时未就绪');
  }, 60000);
  const onData = (chunk) => {
    const text = stripAnsi(chunk.toString());
    // 只打印隧道自己的关键信息，避免刷屏
    for (const line of text.split(/\r?\n/)) {
      if (/tunnelmole\.net|Public URL|error|Error|failed|Failed/.test(line)) {
        console.log('[tunnel] ' + line.trim());
      }
    }
    buf += text;
    if (buf.length > 200000) buf = buf.slice(-100000);
    const matches = buf.match(/https:\/\/[a-z0-9-]+\.tunnelmole\.net/g);
    if (matches && matches.length) {
      gotUrl = true;
      currentUrl = matches[matches.length - 1];
      handleUrl(currentUrl);
    }
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  child.on('exit', (code) => {
    childDead = true;
    clearTimeout(watchdog);
    if (tunnelChild === child) tunnelChild = null;
    if (stopping) return;
    scheduleTunnelRestart(`隧道进程已退出（code=${code}）`);
  });
  tunnelChild = child;
}

(async () => {
  if (!(await backendUp())) {
    console.log(`[online] 启动本机后端：${BACKEND}`);
    serverChild = spawn(process.execPath, ['--no-warnings', path.join(ROOT, 'server', 'index.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), TRUST_PROXY: process.env.TRUST_PROXY ?? '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    serverChild.stdout.on('data', (d) => process.stdout.write(d));
    serverChild.stderr.on('data', (d) => process.stderr.write(d));
    serverChild.on('exit', (code) => {
      if (stopping) return;
      console.error(`[online] 本机后端已退出（code=${code}）。`);
      stopChildren();
      process.exit(1);
    });
    for (let i = 0; i < 40 && !(await backendUp()); i++) await sleep(250);
    if (!(await backendUp())) {
      console.error('[online] 后端启动失败，请检查端口是否被占用或 Node.js 版本是否 >= 22.5。');
      stopChildren();
      process.exit(1);
    }
  } else {
    console.log(`[online] 检测到本机后端已在运行：${BACKEND}`);
  }

  startTunnel();
  startHealthWatch();

  // 等待第一个隧道地址；超时给出提示但保持运行（隧道可能只是慢）
  setTimeout(() => {
    if (!currentUrl && !stopping) {
      console.error('[online] 60 秒内还没拿到公网地址，可能 tunnelmole 服务较慢；请检查网络后重试。');
    }
  }, 60000);
})();
