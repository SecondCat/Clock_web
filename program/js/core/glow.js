/* ==========================================================================
   glow.js - 霓虹光效（body[data-glow]）：主数字光晕层 + 开关
   职责：
     1. 维护开关状态（state.glow → body[data-glow]）与设置面板开关同步；
     2. 为「主数字（时 / 分 / 冒号）」生成一张**静态光晕位图**（<img id="glow-layer">），
        由 canvas 一次性绘制三层高斯阴影后转成 PNG，绝对定位在数字下方。
        秒数 / AM-PM 字号小，仍由 css/overlays.css 的 text-shadow 发光。
   为什么主数字不再用 text-shadow（2026-12-30 二次修复）：
     - 用户真机（Android 7 + Firefox，Adreno 旧 GPU / WebRender）上，即使改成
       text-shadow，开启光效运行一段时间后仍会出现矩形黑块/旧画面残块盖住
       主数字，甚至波及阴影包围盒覆盖到的信息栏；只有转屏/改窗口/缩放（整页
       重新栅格化）才消失，打开设置面板不会消失。
     - 主数字的 text-shadow 模糊半径达 0.652em（92px 字号 ≈ 60px CSS，设备像素
       上近 180px），三层大模糊阴影交给 WebRender 的 blur/picture-cache 路径，
       在旧 Adreno 驱动上会触发 tile 缓存损坏（Mozilla 在 Adreno 3xx 上记录过
       多起 blur/文字/瓦片渲染缺陷）。秒数/AM-PM 光晕半径只有 0.28 倍，从未出现。
     - 现在主数字的光晕在 canvas 中以 CPU/Skia 一次性烘焙成 PNG 位图：
        * 浏览器只需把它当普通图片贴一次，不再走大半径 blur shader / 阴影图元；
        * 主数字每分钟才变一次，图片每分钟（或字号/配色/字体/布局变化时）重生成，
          秒数每秒更新只重绘小元素，不触碰日光层；
        * 光晕与文字分离，主文字保留普通绘制路径，不叠加任何滤镜/阴影。
   绘制参数与原 CSS 保持一致：
     - 三层阴影半径（CSS blur-radius = 2×σ）：0.108 / 0.282 / 0.652 em（相对主字号），
       颜色 rgba(accent, 1 / 0.80 / 0.32)；先画最外层再画内层（对应原 text-shadow
       的层叠顺序）。
     - 每个数字按 DOM 中 .digit 槽位的实际包围盒居中绘制：槽位宽度、字体、
       字重、数字间距（含负间距层叠）、全局缩放、横竖屏媒体查询全部自动跟随
       DOM 布局，不需要在 JS 里复刻排版公式。
     - **不挖空字形**：位图内字形以主文字同色（`--digit-color`）不透明填充，与 DOM
       主文字（z-index 为正，盖在光晕层上方）颜色一致，叠加处不出现透明缺口/彩边；
       光晕仍由三层阴影围绕字形向外汇出。
   只在深色 + 开关开启时显示：由 CSS `body[data-glow="on"][data-theme="dark"]
   .glow-layer.ready` 控制；浅色/关闭时本模块移除图片 src 以释放内存，切回时
   由 MutationObserver 触发重绘。
   依赖：core/dom.js（ClockDom.els）、core/state.js（ClockState，仅取 globalZoom）
   导出：window.ClockGlow = { setup, apply, refresh, sync, mode }
   ========================================================================== */
'use strict';

(() => {

const { els } = window.ClockDom;

/* 与 css/overlays.css 保持同一套参数（单位 em / alpha） */
const SHADOW_LAYERS = [
  { blurEm: 0.652, alpha: 0.32 }, // 最外层，先画
  { blurEm: 0.282, alpha: 0.80 },
  { blurEm: 0.108, alpha: 1.00 }, // 最内层，最后画（对应 text-shadow 第一项在最上层）
];
const BACKING_SCALE = 2; // 光晕是低频图像，固定 2 倍位图分辨率即可，不随 DPR 放大

let mode = 'off';       // 'on' | 'off'（兼容旧值 soft/strong → on）
let layer = null;       // <img id="glow-layer">，延迟创建
let canvas = null;
let observer = null;
let resizeObserver = null;
let renderTimer = null;
let lastTextKey = '';
let lastSig = '';
let styleObs = null;

/** 当前主题下光效是否应该显示（浅色不发光） */
function isActive() {
  return mode === 'on' && document.body.dataset.theme === 'dark';
}

/** 读取主色 rgb 三元组（--accent-rgb 自定义属性为 "r, g, b"） */
function accentRgb() {
  const raw = getComputedStyle(document.body).getPropertyValue('--accent-rgb').trim();
  if (/^\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}$/.test(raw)) return raw.replace(/\s+/g, '');
  // 回退：从 --accent-color 解析（用 1×1 canvas 归一化颜色写法）
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 1;
  const ctx = c.getContext('2d');
  ctx.fillStyle = getComputedStyle(document.body).getPropertyValue('--accent-color').trim() || '#6aa6ff';
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return `${d[0]}, ${d[1]}, ${d[2]}`;
}

/** 把任意 CSS 颜色写法（含 color-mix / color(srgb ...)）归一化为 rgb()/rgba() 字符串 */
function normalizeColor(cssColor) {
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 1;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000';
  ctx.fillStyle = cssColor;
  ctx.fillRect(0, 0, 1, 1);
  const d = ctx.getImageData(0, 0, 1, 1).data;
  return d[3] >= 255 ? `rgb(${d[0]}, ${d[1]}, ${d[2]})` : `rgba(${d[0]}, ${d[1]}, ${d[2]}, ${d[3] / 255})`;
}

/** 主文字目标颜色：--digit-color（color-mix(accent 30%, text)）。
    不从 .time-display 直接读 computed color —— 它在主题/配色切换时有 0.5s color 过渡，
    会读到中间色；用一个不带过渡的探针元素取同一变量的目标色。 */
let colorProbe = null;
function mainTextColor() {
  const td = els.timeDisplay;
  if (!td) return '#fff';
  if (!colorProbe || !colorProbe.isConnected) {
    colorProbe = document.createElement('span');
    colorProbe.style.cssText = 'position:absolute;left:-9999px;top:-9999px;visibility:hidden;'
      + 'pointer-events:none;transition:none;color:var(--digit-color, var(--text-color));';
    document.body.appendChild(colorProbe);
  }
  const raw = getComputedStyle(colorProbe).color || getComputedStyle(td).color;
  return normalizeColor(raw);
}

function ensureLayer() {
  const td = els.timeDisplay;
  if (!td) return null;
  if (layer && layer.parentNode === td) return layer;
  layer = document.createElement('img');
  layer.id = 'glow-layer';
  layer.className = 'glow-layer';
  layer.alt = '';
  layer.setAttribute('aria-hidden', 'true');
  layer.draggable = false;
  // 作为第一个子节点：位于所有正 z-index 数字之下，DOM 树顺序仍在信息栏之前
  td.insertBefore(layer, td.firstChild);
  return layer;
}

/** 主数字（时/分/冒号）文本签名：只在真正变化时同步重绘（每分钟最多一次） */
function mainTextKey() {
  const hours = els.hours ? els.hours.textContent : '';
  const minutes = els.minutes ? els.minutes.textContent : '';
  const colon = els.colon ? els.colon.textContent : '';
  return hours + ':' + minutes + colon;
}

/** 收集需要发光的主数字字形：每个 .digit 槽位与冒号（秒数与 AM-PM 走 CSS 阴影） */
function collectGlyphs() {
  const out = [];
  const push = (el, char) => {
    if (!el || !char) return;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return;
    out.push({
      el,
      char,
      rect: r,
      z: parseInt(getComputedStyle(el).zIndex, 10) || 0,
    });
  };
  if (els.hours) els.hours.querySelectorAll('.digit').forEach((d) => push(d, d.textContent));
  if (els.minutes) els.minutes.querySelectorAll('.digit').forEach((d) => push(d, d.textContent));
  if (els.colon) push(els.colon, els.colon.textContent || ':');
  // 负间距层叠时左侧 z-index 高（应盖在上方）：按 z 升序绘制，z 大的后画
  out.sort((a, b) => a.z - b.z);
  return out;
}

/** 重绘主数字光晕位图（同步；仅在配置/文本变化后调用，非每帧） */
function render() {
  const td = els.timeDisplay;
  const img = ensureLayer();
  if (!td || !img) return;

  if (!isActive()) {
    img.classList.remove('ready');
    if (img.hasAttribute('src')) img.removeAttribute('src');
    lastSig = '';
    return;
  }

  const glyphs = collectGlyphs();
  if (!glyphs.length) return;

  const zoom = ((window.ClockState && window.ClockState.state.globalZoom) || 100) / 100;
  const tdRect = td.getBoundingClientRect();
  const cs = getComputedStyle(td);
  const fontSize = parseFloat(cs.fontSize) || 0;
  if (tdRect.width <= 0 || tdRect.height <= 0 || fontSize <= 0) return;

  const accent = accentRgb();
  const fillColor = mainTextColor();
  // 将每个字形包围盒换算到 .time-display 的布局坐标（去掉 CSS zoom）
  const items = glyphs.map((g) => {
    const r = g.rect;
    return {
      char: g.char,
      left: (r.left - tdRect.left) / zoom,
      top: (r.top - tdRect.top) / zoom,
      width: r.width / zoom,
      height: r.height / zoom,
    };
  });

  let minL = Infinity;
  let minT = Infinity;
  let maxR = -Infinity;
  let maxB = -Infinity;
  items.forEach((it) => {
    minL = Math.min(minL, it.left);
    minT = Math.min(minT, it.top);
    maxR = Math.max(maxR, it.left + it.width);
    maxB = Math.max(maxB, it.top + it.height);
  });

  // 外圈光晕余量：最大阴影半径 0.652em，留 1.0×字号 的缓冲区避免被位图边缘裁切
  const pad = Math.ceil(fontSize * 1.0);
  const layoutW = Math.ceil(maxR - minL + pad * 2);
  const layoutH = Math.ceil(maxB - minT + pad * 2);
  const leftPx = minL - pad;
  const topPx = minT - pad;

  // 配置签名：任一输入变化才重新编码 PNG；否则只复用已有位图
  const fontFamily = cs.fontFamily;
  const fontWeight = cs.fontWeight;
  const fontStyle = cs.fontStyle;
  const sig = [
    accent, fillColor, fontSize, fontWeight, fontStyle, fontFamily, layoutW, layoutH,
    items.map((it) => `${it.char}:${it.left.toFixed(2)},${it.top.toFixed(2)},${it.width.toFixed(2)},${it.height.toFixed(2)}`).join(';'),
  ].join('|');
  if (sig === lastSig && img.classList.contains('ready')) return;
  lastSig = sig;

  const cw = Math.max(1, layoutW * BACKING_SCALE);
  const ch = Math.max(1, layoutH * BACKING_SCALE);
  if (!canvas) canvas = document.createElement('canvas');
  canvas.width = cw;
  canvas.height = ch;
  const ctx = canvas.getContext('2d');
  if (!ctx) return;

  const scaledFont = fontSize * BACKING_SCALE;
  ctx.font = `${fontStyle} ${fontWeight} ${scaledFont}px ${fontFamily}`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';

  // 垂直基线：按字体 ascent/descent 在行盒内居中（与 CSS 行盒的半行距规则一致）
  const probeMetrics = ctx.measureText('0');
  let ascent = probeMetrics.fontBoundingBoxAscent;
  let descent = probeMetrics.fontBoundingBoxDescent;
  if (typeof ascent !== 'number' || typeof descent !== 'number') {
    ascent = probeMetrics.actualBoundingBoxAscent || scaledFont * 0.8;
    descent = probeMetrics.actualBoundingBoxDescent || scaledFont * 0.2;
  }

  // 计算每个字形的绘制锚点：槽位水平中心、行盒垂直基线
  const draws = items.map((it) => {
    const boxLeft = (it.left - leftPx) * BACKING_SCALE;
    const boxTop = (it.top - topPx) * BACKING_SCALE;
    const boxW = it.width * BACKING_SCALE;
    const boxH = it.height * BACKING_SCALE;
    return {
      char: it.char,
      x: boxLeft + boxW / 2,
      y: boxTop + (boxH - (ascent + descent)) / 2 + ascent,
    };
  });

  // 三层阴影 + 同色字形填充：每次绘制同时产出该层阴影与主文字同色填充，
  // 最终字形本体不透明（不挖空），与上方 DOM 主文字颜色一致；阴影在字形外围累积。
  for (const L of SHADOW_LAYERS) {
    ctx.save();
    ctx.fillStyle = fillColor;
    ctx.shadowColor = `rgba(${accent}, ${L.alpha})`;
    ctx.shadowBlur = L.blurEm * fontSize * BACKING_SCALE;
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = 0;
    for (const d of draws) ctx.fillText(d.char, d.x, d.y);
    ctx.restore();
  }

  img.style.left = `${leftPx}px`;
  img.style.top = `${topPx}px`;
  img.style.width = `${layoutW}px`;
  img.style.height = `${layoutH}px`;
  try {
    img.src = canvas.toDataURL('image/png');
    // 释放 canvas 的后备存储（位图已进入 data URL / img 解码缓存），低内存设备上少一份 2MB 占用
    canvas.width = 0;
    canvas.height = 0;
  } catch (e) {
    // 极端情况下（canvas 被禁用/内存不足）退回 CSS 阴影：让规则重新生效
    img.classList.remove('ready');
    document.body.dataset.glowLayer = 'fallback';
    return;
  }
  delete document.body.dataset.glowLayer;
  img.classList.add('ready');
}

/** 合并同一帧内的多次触发（滑动条拖动、resize、字体加载等） */
function schedule(delay = 60) {
  if (renderTimer !== null) return;
  renderTimer = setTimeout(() => {
    renderTimer = null;
    render();
  }, delay);
}

/** 主渲染循环每 tick 调用：主数字文本变化时立即重绘（分钟跳变不出现旧光晕） */
function sync() {
  if (mode !== 'on') return;
  const key = mainTextKey();
  if (key === lastTextKey) return;
  lastTextKey = key;
  if (isActive()) {
    // 文本变化当下同步重绘（频率：分钟级）；同时取消可能存在的延迟任务
    if (renderTimer !== null) {
      clearTimeout(renderTimer);
      renderTimer = null;
    }
    render();
  }
}

/** 应用开关：写 body[data-glow] 并同步设置面板开关（单向 状态 → 视图）
    @param {string} next 'on' | 'off'
    @returns {string} 实际生效的档位 */
function apply(next) {
  mode = next === 'on' || next === 'soft' || next === 'strong' ? 'on' : 'off';
  document.body.dataset.glow = mode;
  const toggle = document.getElementById('glow-toggle');
  if (toggle) toggle.checked = mode === 'on';
  lastSig = '';
  lastTextKey = mainTextKey();
  render(); // 内部按 isActive() 决定绘制或移除图片
  return mode;
}

/** 外部条件变化后重新评估（保留入口） */
function refresh() {
  lastSig = '';
  return apply(mode);
}

/** 监听布局/样式变化：字体加载、字号/字重/字体/间距、配色、主题、缩放、视口 */
function bindObservers() {
  if (observer) return;
  observer = new MutationObserver(() => {
    lastSig = '';
    schedule();
  });
  observer.observe(document.body, {
    attributes: true,
    attributeFilter: ['data-glow', 'data-theme', 'data-palette', 'data-style', 'style'],
  });
  if (els.root) {
    observer.observe(els.root, { attributes: true, attributeFilter: ['style'] });
  }
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      lastSig = '';
      schedule();
    });
    [els.timeDisplay, els.hours, els.minutes, els.colon].forEach((el) => {
      if (el) resizeObserver.observe(el);
    });
  }
  window.addEventListener('resize', () => { lastSig = ''; schedule(); });
  window.addEventListener('clock:fonts-loaded', () => { lastSig = ''; schedule(); });
  window.addEventListener('clock:style-applied', () => { lastSig = ''; schedule(); });
  if (document.fonts && document.fonts.addEventListener) {
    document.fonts.addEventListener('loadingdone', () => { lastSig = ''; schedule(); });
  }
}

function setup(initial) {
  bindObservers();
  ensureLayer();
  lastTextKey = mainTextKey();
  return apply(initial || 'off');
}

/* ---------- 命名空间导出 ---------- */
window.ClockGlow = {
  setup,
  apply,
  refresh,
  sync,
  get mode() { return mode; },
};

})();
