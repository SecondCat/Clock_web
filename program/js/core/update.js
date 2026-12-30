/* ==========================================================================
   update.js - 网页更新检测与自动刷新（静态站点，无需服务端接口）
   职责：定时向同源资源发带 cache-busting 的请求，取 ETag / Last-Modified /
        Content-Length 组成「资源指纹」；与初次建立基线时的指纹不一致，即认为
        GitHub Pages 上有新版本，先把新资源预热进浏览器缓存，再 location.reload()
        切到最新版本。
   为什么用全部资源（页面 + 所有样式/脚本）的指纹而不是单个版本文件：
     - 静态站点没有构建步骤可自动写版本号，人工维护 version.json 容易漏；
     - 任何一次发布只要改了 HTML/CSS/JS 中任意一个文件，该文件 ETag 就会变
       （GitHub Pages: "6b2ddd7e-2ce5" = mtime-size），指纹必然变化；
     - 资源清单直接从 DOM 收集（link[rel=stylesheet] / script[src]），新增资源自动纳入。
   为什么轮询要 cache:'no-store'：GitHub Pages 返回 Cache-Control: max-age=600，
        浏览器缓存内的 HEAD 响应最多会旧 10 分钟，必须绕过。
   为什么刷新前要先 fetch(cache:'reload')：直接 reload 只强制重校验主文档，
        子资源（css/js）可能继续命中 max-age=600 的旧缓存，出现「新 HTML + 旧 JS」；
        cache:'reload' 会绕过并更新 HTTP 缓存，reload 后各资源即取到新版本。
   边界：file:// 打开（无宿主）不启用；离线/请求失败的那一轮直接跳过，不误判。
   生命周期：由 main.js 调用 setup/start/stop（页面隐藏暂停、退出清理）。
   依赖：core/config.js（UPDATE_CHECK_INTERVAL）
   导出：window.ClockUpdate
   ========================================================================== */
'use strict';

(() => {

const { UPDATE_CHECK_INTERVAL, UPDATE_BASELINE_DELAY } = window.ClockConfig;

const RELOAD_PREFETCH_TIMEOUT = 8000; // 刷新前预热缓存的最长等待（ms），超时也照常刷新

let baseline = null;      // 首次成功检测到的资源指纹（字符串）
let baselineTimer = null; // 首次建立基线前的延迟定时器
let pollTimer = null;     // 周期检测定时器
let running = false;
let checking = false;     // 防止轮询与手动检测并发
let reloading = false;
let lastCheckAt = 0;
let lastResult = null;    // 最近一次检测结果（调试/探针用）

function isHttp() {
  return location.protocol === 'http:' || location.protocol === 'https:';
}

/** 参与指纹的资源 URL 清单：当前页面 + 所有同源样式表/脚本（去掉 query/hash） */
function assetUrls() {
  const list = [];
  const add = (u) => {
    if (u && list.indexOf(u) === -1) list.push(u);
  };
  add(location.origin + location.pathname);
  document.querySelectorAll('link[rel="stylesheet"][href]').forEach((el) => {
    try {
      const u = new URL(el.getAttribute('href'), location.href);
      if (u.origin === location.origin) add(u.origin + u.pathname);
    } catch (e) { /* 忽略非法 URL */ }
  });
  document.querySelectorAll('script[src]').forEach((el) => {
    try {
      const u = new URL(el.getAttribute('src'), location.href);
      if (u.origin === location.origin) add(u.origin + u.pathname);
    } catch (e) { /* 忽略非法 URL */ }
  });
  return list;
}

/** 字符串哈希（djb2）：仅用于没有 ETag/Last-Modified 的静态服务器做内容比对 */
function hashText(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return s.length.toString(16) + '-' + (h >>> 0).toString(16);
}

/** 取单个资源的指纹片段：优先 ETag/Last-Modified/长度；服务器明确不支持 HEAD（405/501）
    或 HEAD 正常但完全没有校验头时才退回 GET 内容哈希。
    ⚠ 网络类失败（throw）不能按单个资源退回 hash：那样同一份文件会在
    「有校验头」和「hash」两种表示之间切换，下一次检测就会把同一版本误判成
    更新并触发刷新（本地单线程 http.server 并发 32 个 HEAD 时实测会偶发）。
    因此 HEAD 异常直接抛错，由 computeFingerprint 整体重试 / 跳过本轮。 */
async function metaOf(url) {
  const res = await fetch(url, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' });
  if (res.ok) {
    const etag = res.headers.get('etag') || '';
    const lm = res.headers.get('last-modified') || '';
    if (etag || lm) {
      return url + '@' + etag + '|' + lm + '|' + (res.headers.get('content-length') || '');
    }
  } else if (res.status !== 405 && res.status !== 501) {
    throw new Error('HEAD HTTP ' + res.status + ' ' + url);
  }
  const g = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!g.ok) throw new Error('HTTP ' + g.status + ' ' + url);
  return url + '@hash:' + hashText(await g.text());
}

/** 当前服务器上的资源指纹（任一资源请求失败则整体重试一次，仍失败则本轮跳过） */
async function computeFingerprint() {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const urls = assetUrls();
      const parts = await Promise.all(urls.map(metaOf));
      return parts.join('\n');
    } catch (e) {
      if (attempt === 1) throw e;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
  throw new Error('unreachable');
}

/** 检测到更新后：预热缓存 → 整页刷新（只执行一次） */
async function reloadToLatest() {
  if (reloading) return;
  reloading = true;
  try {
    const urls = assetUrls();
    const jobs = urls.map((u) => fetch(u, { cache: 'reload', credentials: 'same-origin' }).catch(() => null));
    await Promise.race([
      Promise.all(jobs),
      new Promise((resolve) => setTimeout(resolve, RELOAD_PREFETCH_TIMEOUT)),
    ]);
  } catch (e) { /* 预热失败也照常刷新 */ }
  location.reload();
}

/** 立即检测一次（不改变定时器）。
    @returns {Promise<{changed:boolean, baselineSet?:boolean, error?:string, fingerprint?:string}>} */
async function checkNow() {
  if (!isHttp()) return { changed: false, error: 'not-http' };
  if (checking) return { changed: false, error: 'busy' };
  checking = true;
  let result;
  try {
    const fp = await computeFingerprint();
    lastCheckAt = Date.now();
    if (baseline === null) {
      baseline = fp;
      result = { changed: false, baselineSet: true, fingerprint: fp };
    } else if (fp === baseline) {
      result = { changed: false, fingerprint: fp };
    } else {
      result = { changed: true, fingerprint: fp };
      baseline = fp; // 先记下，避免刷新前再次触发
      reloadToLatest();
    }
  } catch (e) {
    result = { changed: false, error: String((e && e.message) || e) };
  } finally {
    checking = false;
    lastResult = result;
  }
  return result;
}

/** 启动周期检测（页面可见时由 main.js 调用） */
function start() {
  if (running || !isHttp()) return;
  running = true;
  if (pollTimer === null) {
    pollTimer = setInterval(() => { checkNow(); }, UPDATE_CHECK_INTERVAL);
  }
  // 回到前台时若已超过一个检测周期，立即补检一次
  if (lastCheckAt && Date.now() - lastCheckAt >= UPDATE_CHECK_INTERVAL) checkNow();
}

/** 停止周期检测（页面隐藏 / 退出时由 main.js 调用） */
function stop() {
  running = false;
  if (pollTimer !== null) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
}

/** 初始化：延迟一小段（等首屏渲染稳定）后建立基线指纹 */
function setup() {
  if (!isHttp()) return;
  if (baselineTimer !== null) return;
  baselineTimer = setTimeout(() => {
    baselineTimer = null;
    checkNow();
  }, UPDATE_BASELINE_DELAY);
}

/* ---------- 命名空间导出 ---------- */
window.ClockUpdate = {
  setup,
  start,
  stop,
  checkNow,
  get status() {
    return {
      ready: baseline !== null,
      running: running,
      reloading: reloading,
      lastCheckAt: lastCheckAt,
      assetCount: isHttp() ? assetUrls().length : 0,
      lastResult: lastResult,
    };
  },
};

})();
