/* ==========================================================================
   panel-groups.js - 设置面板分组卡片：折叠状态
   职责：每个 .setting-group[data-group] 是一张可折叠卡片——点标题行切换 data-open，
        状态写入 state.uiOpen 并持久化（下次打开面板保持）。
   历史：2026-11-13 首版这里还负责在标题右侧渲染「当前值摘要」，同日按要求移除
        （折叠时信息重复、且需要 6 套摘要规则跟着状态变）。现在本模块只剩折叠，
        不再读取任何业务状态，分组增减与控件改动互不影响。
   经典脚本模式：依赖 core/state.js
   导出：window.ClockPanelGroups = { setup }
   ========================================================================== */
'use strict';

(() => {

const { state, saveState } = window.ClockState;

const groups = [];   // [{ el, name, head }]

/** 写入某个分组的展开状态（DOM + aria + 存档） */
function applyOpen(group, open, persist) {
  group.el.dataset.open = open ? 'true' : 'false';
  group.head.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (persist) {
    state.uiOpen[group.name] = open;
    saveState();
  }
}

/** 初始化：收集分组、恢复折叠状态、绑定标题行点击 */
function setup() {
  const nodes = document.querySelectorAll('.setting-group[data-group]');
  for (let i = 0; i < nodes.length; i++) {
    const el = nodes[i];
    const head = el.querySelector('.setting-group-head');
    if (!head) continue;
    const group = { el, name: el.dataset.group, head };
    groups.push(group);

    // 存档优先，其次 HTML 里的 data-open（首次使用时的默认展开策略）
    const saved = state.uiOpen[group.name];
    applyOpen(group, typeof saved === 'boolean' ? saved : el.dataset.open !== 'false', false);

    head.addEventListener('click', (e) => {
      e.preventDefault();
      applyOpen(group, group.el.dataset.open === 'false', true);
    });
  }
}

/* ---------- 命名空间导出 ---------- */
window.ClockPanelGroups = { setup };

})();
