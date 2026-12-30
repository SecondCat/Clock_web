/* ==========================================================================
   glow.js - 霓虹光效开关（body[data-glow]）
   职责：只维护开关状态与 body[data-glow] / 设置面板开关的同步；真正的发光
        视觉由 css/overlays.css §9.2 的 text-shadow 规则完成，本模块不创建任何
        DOM 节点，也不保存每帧副本。
   为什么不再是「三层 blur 副本」（2026-12-30 重写）：
   - 原实现复制时间串成两组 × 三层 .glow-dup，每层 filter: blur() 出独立离屏
     表面；在 Android 7 + Firefox（WebRender/旧 GPU 驱动）上会偶发把主数字的
     模糊副本渲染成巨大错位字形碎片，只有改窗口/缩放/横竖屏才恢复。
   - 改成 text-shadow 后阴影与文字同次绘制合成，没有离屏表面与重复字形层；
     且主数字每分钟才变化，不会每秒重建大面积模糊层。
   - 原「每秒切 --glow-pulse 强制重建模糊层」的刷新脉冲已一并删除：它反而
     让上述渲染异常更快、更扎堆出现。
   只在深色模式生效由 CSS 限定（body[data-glow="on"][data-theme="dark"] ...），
   本模块不判断主题——切主题/自动入夜由 CSS 即时切换，无需重建或重算。
   依赖：无（仅 DOM/body）
   导出：window.ClockGlow = { setup, apply, refresh, mode }
   ========================================================================== */
'use strict';

(() => {

let mode = 'off';  // 'on' | 'off'（兼容旧值 soft/strong → on）

/** 应用开关：写 body[data-glow]（CSS 依据）并同步设置面板开关（单向 状态 → 视图）
    @param {string} next 'on' | 'off'
    @returns {string} 实际生效的档位 */
function apply(next) {
  mode = next === 'on' || next === 'soft' || next === 'strong' ? 'on' : 'off';
  document.body.dataset.glow = mode;
  const toggle = document.getElementById('glow-toggle');
  if (toggle) toggle.checked = mode === 'on';
  return mode;
}

/** 外部条件变化后重新评估（保留入口） */
function refresh() {
  return apply(mode);
}

function setup(initial) {
  return apply(initial || 'off');
}

/* ---------- 命名空间导出 ---------- */
window.ClockGlow = {
  setup,
  apply,
  refresh,
  get mode() { return mode; },
};

})();
