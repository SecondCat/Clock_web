/* ==========================================================================
   update.js - 网页更新检测与自动刷新（静态站点，无需服务端接口）
   职责：定时向同源资源（当前页面 + DOM 里所有样式表/脚本）发请求，以
        **内容哈希** 作为「资源指纹」；检测到内容真的变化才刷新到最新版本。
   为什么以「内容哈希」为准，而不是直接用 ETag / Last-Modified（2026-12-30 重写）：
     - 旧实现把 HEAD 的 ETag / Last-Modified / Content-Length 拼成指纹直接比较。
       线上实测 GitHub Pages 的 Fastly 边缘节点之间会出现同一文件元数据不一致
       （同一份 update.js，两个边缘分别返回 W/"...ed69" 与 W/"...ed6b"、Last-Modified
       相差 2 秒；压缩与非压缩变体的 ETag 也不同）。手机在移动网络下切换边缘节点时，
       指纹就会「变化」→ 触发 location.reload()，表现为**没发布新版本也每隔几分钟
       自动刷新、退出全屏**。
     - 内容不会因边缘节点/压缩协商而变：GET 后对解码文本做哈希，只有真正发布新
       内容时哈希才会变，元数据漂移不会触发刷新。
   流程：
     1. 基线：setup() 延迟 2.5s 后对全部资源做 HEAD（记录元数据签名）+ GET no-store
        （记录内容哈希）建立基线。
     2. 轮询（每 UPDATE_CHECK_INTERVAL）：先批量 HEAD 取元数据；只有「元数据签名
        与基线不同 / 没有校验头 / 新资源」的资源才再 GET 一次算内容哈希对比。
        元数据变了但内容哈希相同 → 判定为 CDN 元数据漂移，记住该签名，不刷新；
     3. 内容哈希确实不同 → 等 CONFIRM_DELAY 再取一次复核（排除边缘/代理瞬态），
        仍然不同才认定为发布更新：先 fetch(cache:'reload') 预热全部资源刷新 HTTP
        缓存（否则 reload 只重校验主文档，子资源可能命中 max-age=600 的旧缓存，
        出现「新 HTML + 旧 JS」），再 location.reload()；刷新后重建基线不循环。
   边界：file:// 打开（无宿主）不启用；离线/请求失败（整批重试一次仍失败）跳过本轮。
   生命周期：由 main.js 调用 setup/start/stop（页面隐藏暂停、退出清理）。
   依赖：core/config.js（UPDATE_CHECK_INTERVAL、UPDATE_BASELINE_DELAY）
   导出：window.ClockUpdate
   ========================================================================== */
'use strict';

(() => {

const { UPDATE_CHECK_INTERVAL, UPDATE_BASELINE_DELAY } = window.ClockConfig;

const RELOAD_PREFETCH_TIMEOUT = 8000; // 刷新前预热缓存的最长等待（ms），超时也照常刷新
const CONFIRM_DELAY = 1500;            // 内容变化后复核前等待（ms），过滤边缘瞬态
const RETRY_DELAY = 400;               // 整批请求失败后的重试间隔（ms）
const MAX_META_VARIANTS = 8;           // 单个资源最多记住多少种「同内容的元数据签名」

let baseline = null;      // Map<url, { hash: 内容哈希, metas: Set<元数据签名> }>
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** 参与检测的资源 URL 清单：当前页面 + 所有同源样式表/脚本（去掉 query/hash） */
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

/** 字符串哈希（djb2）：只用于比较内容是否相同，不用于安全用途 */
function hashText(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
  return s.length.toString(16) + '-' + (h >>> 0).toString(16);
}

/** 元数据签名：只作为「可能需要重新检查内容」的线索，不直接用于判定更新。
    没有 ETag/Last-Modified 时返回 ''，调用方会每次都做内容对比。 */
function metaSignature(res) {
  const etag = res.headers.get('etag') || '';
  const lm = res.headers.get('last-modified') || '';
  const len = res.headers.get('content-length') || '';
  if (!etag && !lm) return '';
  return etag + '|' + lm + '|' + len;
}

/** HEAD 取单个资源的元数据签名；服务器不支持 HEAD（405/501）返回 '' */
async function headMeta(url) {
  const res = await fetch(url, { method: 'HEAD', cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) {
    if (res.status === 405 || res.status === 501) return '';
    throw new Error('HEAD HTTP ' + res.status + ' ' + url);
  }
  return metaSignature(res);
}

/** GET（不读浏览器缓存）取单个资源的内容哈希与元数据签名 */
async function fetchContent(url) {
  const res = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
  if (!res.ok) throw new Error('HTTP ' + res.status + ' ' + url);
  return { hash: hashText(await res.text()), sig: metaSignature(res) };
}

/** 整批请求失败时重试一次（间隔 RETRY_DELAY），仍失败则抛错由调用方跳过本轮。
    不能按单个资源退回别的表示：那会让同一文件在两种表示间切换，导致同版本误判。 */
async function withRetry(task) {
  let lastError;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      return await task();
    } catch (e) {
      lastError = e;
      if (attempt === 0) await sleep(RETRY_DELAY);
    }
  }
  throw lastError || new Error('retry failed');
}

/** 建立基线：先 HEAD 记录元数据（与轮询同方式，保证签名可比），再 GET no-store
    记录内容哈希（以服务器当前内容为准，不在浏览器可能持有的旧缓存上建基线）。 */
async function buildBaseline() {
  const urls = assetUrls();
  return withRetry(async () => {
    const metas = await Promise.all(urls.map(headMeta));
    const contents = await Promise.all(urls.map((u) => fetchContent(u)));
    const map = new Map();
    urls.forEach((url, i) => {
      const metasSet = new Set();
      if (metas[i]) metasSet.add(metas[i]);
      map.set(url, { hash: contents[i].hash, metas: metasSet });
    });
    return map;
  });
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
      sleep(RELOAD_PREFETCH_TIMEOUT),
    ]);
  } catch (e) { /* 预热失败也照常刷新 */ }
  location.reload();
}

/** 把基线、HEAD 元数据与服务器当前内容逐一核对。
    只有内容哈希与基线不同（且间隔 CONFIRM_DELAY 复核仍不同）才算更新。 */
async function diffAgainstBaseline() {
  const urls = assetUrls();
  const metas = await withRetry(() => Promise.all(urls.map(headMeta)));

  // 1) 找出需要内容复核的候选：元数据签名未知 / 无校验头 / 页面新出现的资源
  const candidates = [];
  const additions = [];
  for (let i = 0; i < urls.length; i++) {
    const url = urls[i];
    const sig = metas[i];
    const entry = baseline.get(url);
    if (!entry) additions.push({ url, sig });
    else if (!sig || !entry.metas.has(sig)) candidates.push({ url, sig });
  }

  // 新资源（DOM 新加的样式/脚本）：纳入基线，不算更新
  for (const add of additions) {
    const got = await fetchContent(add.url);
    const entryMetas = new Set();
    if (add.sig) entryMetas.add(add.sig);
    baseline.set(add.url, { hash: got.hash, metas: entryMetas });
  }

  // 2) 内容复核：元数据变了但内容哈希没变 → CDN 元数据漂移，记住该签名即可
  const suspect = [];
  for (const c of candidates) {
    const got = await fetchContent(c.url);
    const entry = baseline.get(c.url);
    if (got.hash === entry.hash) {
      if (c.sig && entry.metas.size < MAX_META_VARIANTS) entry.metas.add(c.sig);
    } else {
      suspect.push({ url: c.url, sig: c.sig, hash: got.hash });
    }
  }

  lastCheckAt = Date.now();
  if (suspect.length === 0) {
    return { changed: false, assetCount: urls.length, metaCandidates: candidates.length };
  }

  // 3) 复核：等一小段再取一次内容，排除边缘节点/代理的瞬态响应
  await sleep(CONFIRM_DELAY);
  const confirmed = [];
  for (const s of suspect) {
    const again = await fetchContent(s.url);
    const entry = baseline.get(s.url);
    if (again.hash !== entry.hash) confirmed.push({ url: s.url, sig: s.sig, hash: again.hash });
  }

  lastCheckAt = Date.now();
  if (confirmed.length === 0) {
    return { changed: false, assetCount: urls.length, transient: true };
  }

  // 4) 确认更新：更新基线（避免刷新前重复触发）→ 预热缓存 → 整页刷新
  for (const c of confirmed) {
    const entry = baseline.get(c.url);
    entry.hash = c.hash;
    entry.metas = new Set();
    if (c.sig) entry.metas.add(c.sig);
  }
  reloadToLatest();
  return {
    changed: true,
    assetCount: urls.length,
    changedUrls: confirmed.map((c) => c.url),
  };
}

/** 立即检测一次（不改变定时器）。
    @returns {Promise<{changed:boolean, baselineSet?:boolean, error?:string}>} */
async function checkNow() {
  if (!isHttp()) return { changed: false, error: 'not-http' };
  if (checking) return { changed: false, error: 'busy' };
  if (reloading) return { changed: false, error: 'reloading' };
  checking = true;
  let result;
  try {
    if (baseline === null) {
      baseline = await buildBaseline();
      lastCheckAt = Date.now();
      result = { changed: false, baselineSet: true, assetCount: baseline.size };
    } else {
      result = await diffAgainstBaseline();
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

/** 初始化：延迟一小段（等首屏渲染稳定）后建立基线 */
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
