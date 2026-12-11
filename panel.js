/*
 * 面板：并排嵌入各家 AI，向每个 iframe 派发指令，收集回答后拼对比 prompt。
 *
 * 通信路径：panel → background(relay, 按 frameId) → 目标 iframe 里的 content script。
 * 不能用 postMessage 直接跟 iframe 说话 —— 跨源，拿不到里面的 window 也收不到回应。
 */

const A = globalThis.AskManyAdapters;
const $ = (s) => document.querySelector(s);
const el = (t, p = {}) => Object.assign(document.createElement(t), p);

const DIAGNOSTIC_VERSION = 'send-20261020-2';
const diagnosticLines = [];
function logDiagnostic(event, details = {}) {
  // 序列化为当时的快照，避免展开控制台对象时看到后续变更；不传对话正文。
  const line = `[同问诊断][${DIAGNOSTIC_VERSION}][${new Date().toISOString()}] ${event} ${JSON.stringify(details)}`;
  diagnosticLines.push(line);
  if (diagnosticLines.length > 300) diagnosticLines.shift();
  console.info(line);
}
logDiagnostic('工作台脚本已加载');

const STORE_KEY = 'askmany:enabled';
const STORE_VISIBLE_KEY = 'askmany:visible_models';
const STORE_SINGLE_VISIBLE_KEY = 'askmany:single_visible_models';
const STORE_CUSTOM_SITES_KEY = 'askmany:custom_sites';
const STORE_FORUMS_ADDED = 'askmany:forums_added';
const STORE_JAVAGUIDE_ADDED = 'askmany:javaguide_added';
const STORE_MODE_KEY = 'askmany:workspace_mode';
const STORE_SWITCHER_POSITION_KEY = 'askmany:switcher_position';
const STORE_SINGLE_KEY = 'askmany:single_model';
const STORE_GEMINI_URL_KEY = 'askmany:gemini_url';
const STORE_ORDER_KEY = 'askmany:order';
const STORE_LAYOUT_KEY = 'askmany:layout';
const STORE_JUDGE_KEY = 'askmany:judge';
const STORE_AUTO_JUDGE_KEY = 'askmany:auto_judge';
const STORE_JUDGE_ASK_KEY = 'askmany:judge_ask';
const STORE_JUDGE_COMPARE_KEY = 'askmany:judge_compare';
const STORE_SIDEBAR_COLLAPSED_KEY = 'askmany:sidebar_collapsed';
const STORE_LAYOUT_BAR_HIDDEN_KEY = 'askmany:layout_bar_hidden';
const STORE_INPUT_AREA_HIDDEN_KEY = 'askmany:input_area_hidden';
const STORE_INPUT_HEIGHT_KEY = 'askmany:input_height';
const STORE_FOOTER_VIEW_KEY = 'askmany:footer_view';
const STORE_COL_RATIOS_KEY = 'askmany:col_ratios';
const state = {
  tabId: null,
  geminiUrl: null,
  geminiReloadPending: false,
  enabled: new Set(),
  visibleModels: new Set(),
  singleVisibleModels: new Set(),
  customSites: [],
  mode: 'multi',
  singleId: null,
  order: [], // siteId[] 自定义排序数组
  frames: new Map(), // siteId -> {tabId, frameId}
  loadedFrames: new Set(), // 自定义网页 iframe load 事件已触发
  busy: false,
  attachments: [], // {name, type, size, data(base64), url(预览用)}
  layout: 'grid', // 'grid' | 'scroll' | 'col-2' | 'col-3'
  collapsed: new Set(), // siteId[]
  maximized: null, // siteId | null
  sidebarCollapsed: false, // 侧边栏是否收起
  judgeId: null, // siteId 担任对比裁判
  autoJudge: true, // 其他模型完成后自动派发给裁判
  judgeAnswersQuestion: false, // 裁判是否参与第一轮同问
  judgeIncludedInComparison: false, // 是否将裁判第一轮回答纳入对比
  judgePrompt: '', // 最近一次生成的对比提示词
  judgePromptJudgeId: null, // 最近一次对比提示词绑定的裁判，避免切换裁判后错派
  currentRun: null, // 当前一轮提问的参与快照与已收集回答
  lockedSites: new Set(), // 正在生成裁决的站点，避免新一轮并发写入同一 iframe
  colRatios: {}, // { [siteId]: number } 各列的相对 flex 比例或宽度
};

function startPointerDrag(e, { bodyClass, activeElement, onMove, onEnd }) {
  if (e.pointerType === 'mouse' && e.button !== 0) return false;

  const target = e.currentTarget;
  const pointerId = e.pointerId;
  let active = true;
  let pendingEvent = null;
  let animationFrame = 0;

  const flushMove = () => {
    animationFrame = 0;
    if (!pendingEvent) return;
    const nextEvent = pendingEvent;
    pendingEvent = null;
    onMove(nextEvent);
  };

  const handleMove = (ev) => {
    if (!active || ev.pointerId !== pointerId) return;
    pendingEvent = ev;
    if (!animationFrame) animationFrame = requestAnimationFrame(flushMove);
  };

  const finish = (ev) => {
    if (!active || (ev?.pointerId != null && ev.pointerId !== pointerId)) return;
    active = false;
    if (animationFrame) cancelAnimationFrame(animationFrame);
    if (pendingEvent) onMove(pendingEvent);
    pendingEvent = null;
    animationFrame = 0;

    target.removeEventListener('pointermove', handleMove);
    target.removeEventListener('pointerup', finish);
    target.removeEventListener('pointercancel', finish);
    target.removeEventListener('lostpointercapture', finish);
    window.removeEventListener('blur', finish);
    document.body.classList.remove(bodyClass);
    activeElement?.classList.remove('is-active');

    try {
      if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
    } catch (_) {
      // Pointer capture may already be gone after cancellation or window blur.
    }
    onEnd?.(ev);
  };

  e.preventDefault();
  target.addEventListener('pointermove', handleMove);
  target.addEventListener('pointerup', finish);
  target.addEventListener('pointercancel', finish);
  target.addEventListener('lostpointercapture', finish);
  window.addEventListener('blur', finish);
  document.body.classList.add(bodyClass);
  activeElement?.classList.add('is-active');
  target.setPointerCapture(pointerId);
  return true;
}

/*
 * 附件走 base64 经 sendMessage 传给 content script（File 对象无法序列化）。
 * base64 比原文件大约 1.33 倍，单文件设上限避免消息通道被撑爆。
 */
const MAX_FILE_MB = 20;
const MAX_TOTAL_MB = 40;
const mb = (n) => n / 1024 / 1024;

const fmtSize = (n) =>
  n < 1024 ? `${n}B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(0)}KB` : `${mb(n).toFixed(1)}MB`;

function readAsBase64(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onerror = () => reject(new Error(`读取 ${file.name} 失败`));
    fr.onload = () => {
      // dataURL 形如 data:<mime>;base64,xxxx —— 只要逗号后面那段
      const s = String(fr.result);
      resolve(s.slice(s.indexOf(',') + 1));
    };
    fr.readAsDataURL(file);
  });
}

async function addFiles(fileList) {
  const incoming = [...fileList];
  if (!incoming.length) return;

  const errs = [];
  let total = state.attachments.reduce((s, a) => s + a.size, 0);

  for (const f of incoming) {
    if (mb(f.size) > MAX_FILE_MB) {
      errs.push(`${f.name} 超过 ${MAX_FILE_MB}MB`);
      continue;
    }
    if (mb(total + f.size) > MAX_TOTAL_MB) {
      errs.push(`总大小超过 ${MAX_TOTAL_MB}MB，${f.name} 未添加`);
      continue;
    }
    try {
      const data = await readAsBase64(f);
      state.attachments.push({
        name: f.name,
        type: f.type,
        size: f.size,
        data,
        url: f.type.startsWith('image/') ? URL.createObjectURL(f) : null,
      });
      total += f.size;
    } catch (e) {
      errs.push(e.message);
    }
  }

  renderChips();
  $('#fileHint').textContent = errs.length ? errs.join('；') : '';
}

function removeAttachment(i) {
  const a = state.attachments[i];
  if (a?.url) URL.revokeObjectURL(a.url); // 不撤销会一直占着内存
  state.attachments.splice(i, 1);
  renderChips();
}

function clearAttachments(consumed = state.attachments) {
  const sent = new Set(consumed);
  for (const a of state.attachments) if (sent.has(a) && a.url) URL.revokeObjectURL(a.url);
  state.attachments = state.attachments.filter((a) => !sent.has(a));
  renderChips();
  if (!state.attachments.length) $('#fileHint').textContent = '';
}

function renderChips() {
  const box = $('#chips');
  box.textContent = '';
  state.attachments.forEach((a, i) => {
    const chip = el('div', { className: 'chip', title: `${a.name} (${fmtSize(a.size)})` });
    if (a.url) chip.append(el('img', { src: a.url, alt: a.name }));
    else chip.append(el('span', { className: 'ficon', textContent: '📄' }));
    chip.append(
      el('span', { className: 'fname', textContent: a.name }),
      el('span', { className: 'fsize', textContent: fmtSize(a.size) })
    );
    const del = el('button', { className: 'del', textContent: '×', title: '移除' });
    del.onclick = () => removeAttachment(i);
    chip.append(del);
    box.append(chip);
  });

  // 有附件时提示哪些模型不支持，避免用户以为发过去了
  const unsupported = state.order
    .filter((id) => state.enabled.has(id) && !A.byId(id)?.manualOnly)
    .map((id) => A.byId(id))
    .filter((s) => s && !s.supportsFiles)
    .map((s) => s.name);
  if (state.attachments.length && unsupported.length) {
    $('#fileHint').textContent = `${unsupported.join('、')} 不支持附件，将只发文字`;
  }
}

// ------------------------------------------------------------------ frame 发现
const frameLoadTimers = new Map();

function finishFrameLoad(siteId, connected) {
  clearTimeout(frameLoadTimers.get(siteId));
  frameLoadTimers.delete(siteId);
  if (connected) state.loadedFrames.add(siteId);
  const col = document.getElementById(`col-${siteId}`);
  if (!col) return;
  col.classList.toggle('blocked', !connected);
  const reloadButton = col.querySelector('.reload-btn');
  if (reloadButton) reloadButton.disabled = false;
  if (col.querySelector('.meta').textContent === '正在刷新…') {
    setMeta(siteId, A.byId(siteId)?.manualOnly ? '手动使用' : '');
  }
}

function watchFrameLoad(siteId) {
  clearTimeout(frameLoadTimers.get(siteId));
  const timer = setTimeout(() => finishFrameLoad(siteId, false), 12000);
  frameLoadTimers.set(siteId, timer);
  return timer;
}

// content script 启动时会发 frame-ready；面板据此知道每个站点落在哪个 frameId。
chrome.runtime.onMessage.addListener((msg, sender, respond) => {
  if (msg?.type === 'switch-model-number') {
    const frame = state.frames.get(msg.siteId);
    if (frame && sender.tab?.id === state.tabId && sender.frameId === frame.frameId &&
        document.activeElement === document.getElementById('if-' + msg.siteId)) {
      switchModelByNumber(msg.number);
    }
    return false;
  }
  if (msg?.type === 'exit-page-focus' && state.maximized && msg.siteId === state.maximized &&
      sender.tab?.id === state.tabId && sender.frameId === state.frames.get(msg.siteId)?.frameId) {
    toggleMaximize(state.maximized);
    return false;
  }
  if (msg?.type === 'site-send-progress') {
    const run = state.currentRun;
    const frame = state.frames.get(msg.siteId);
    if (run && run.dispatchToken === msg.dispatchToken && msg.stage === 'filled' &&
        sender.tab?.id === state.tabId && frame?.frameId === sender.frameId) {
      run.onFilled?.(msg.siteId);
    }
    return false;
  }
  if (msg?.panelTabId === state.tabId && sender.id === chrome.runtime.id && !sender.tab) {
    if (msg.type === 'gemini-account-opened') {
      $('#status').textContent = '请在新页签选择 Google 账号；完成后将同步回 Gemini 窗口';
      return false;
    }
    if (msg.type === 'gemini-account-changed') {
      const frame = document.getElementById('if-gemini');
      if (!frame) { respond({ ok: false }); return false; }
      // 账号切换使旧回答基线失效，结束本轮自动裁判监控。
      activeSynthesisToken++;
      state.currentRun = null;
      state.judgePrompt = '';
      state.judgePromptJudgeId = null;
      state.lockedSites.delete('gemini');
      state.geminiUrl = msg.url;
      state.geminiReloadPending = true;
      state.frames.delete('gemini');
      document.getElementById('col-gemini')?.classList.remove('blocked', 'judge-analyzing', 'judge-finished');
      watchFrameLoad('gemini');
      frame.src = msg.url;
      document.querySelector('#col-gemini .fallback a').href = msg.url;
      setMeta('gemini', '账号已切换，加载中…');
      $('#status').textContent = 'Gemini 账号已同步，请在页面加载完成后开始新一轮提问';
      respond({ ok: true });
      return false;
    }
  }
  if (msg?.type === 'frame-ready' && sender.tab?.id === state.tabId &&
      sender.frameId > 0 && msg.inFrame === true && A.byId(msg.siteId)) {
    state.frames.set(msg.siteId, { tabId: sender.tab.id, frameId: sender.frameId });
    finishFrameLoad(msg.siteId, true);
    if (msg.siteId === 'gemini' && state.geminiReloadPending) {
      state.geminiReloadPending = false;
      setMeta('gemini', '账号已切换，已连接');
    }
    logDiagnostic('站点已连接', {
      siteId: msg.siteId, frameId: sender.frameId,
      contentVersion: msg.diagnosticVersion || '旧版/未提供',
      versionMatches: msg.diagnosticVersion === DIAGNOSTIC_VERSION,
    });
    paintDots();
  }
});

function send(siteId, payload, timeoutMs = 200000) {
  const multiCommand = ['prepare', 'fire', 'peek', 'collect'].includes(payload.type);
  if (multiCommand && state.mode === 'single' && !payload.diagnostics) {
    return Promise.resolve({ ok: false, error: '已切换到单问模式' });
  }
  const f = state.frames.get(siteId);
  const startedAt = Date.now();
  const traced = ['prepare', 'fire', 'collect'].includes(payload.type);
  const report = (result) => {
    if (traced || !result.ok) {
      logDiagnostic('站点指令结果', {
        siteId, type: payload.type, frameId: f?.frameId,
        elapsedMs: Date.now() - startedAt, ok: result.ok, error: result.error,
        textLength: result.text?.length, signature: result.signature,
        baselineSignature: result.answerBaselineSignature,
        baselineCount: result.answerBaselineCount,
        armed: result.armed, timings: result.timings, baselineError: result.baselineError,
        via: result.via, verified: result.verified, attempts: result.attempts,
        contentVersion: result.diagnosticVersion || '旧版/未提供',
        diagnostics: result.diagnostics,
      });
    }
    return result;
  };
  if (traced) logDiagnostic('发送站点指令', {
    siteId, type: payload.type, frameId: f?.frameId, timeoutMs,
    immediate: Boolean(payload.immediate),
  });
  if (!f) return Promise.resolve(report({ ok: false, error: 'frame 未就绪' }));
  const message = { ...payload, siteId };
  if (multiCommand || payload.type === 'cancel-multi-work') {
    message.multiWorkGeneration = multiWorkGeneration;
  }
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve({ ok: false, error: '超时' }), timeoutMs);
    chrome.runtime.sendMessage(
      { type: 'relay', tabId: f.tabId, frameId: f.frameId, payload: message },
      (res) => {
        clearTimeout(timer);
        resolve(res ?? { ok: false, error: chrome.runtime.lastError?.message ?? '无响应' });
      }
    );
  }).then(report);
}

// 在工作台顶层控制台运行 copy(await askManyDiagnostics())，不需要切换到跨域 iframe。
globalThis.askManyDiagnostics = async function () {
  const run = state.currentRun;
  logDiagnostic('手动诊断：参与设置与本轮快照', {
    judgeId: state.judgeId,
    judgeAnswersQuestion: state.judgeAnswersQuestion,
    judgeIncludedInComparison: state.judgeIncludedInComparison,
    autoJudge: state.autoJudge, busy: state.busy,
    enabled: [...state.enabled], frames: [...state.frames.entries()],
    lockedSites: [...state.lockedSites],
    run: run ? {
      judgeId: run.judgeId,
      judgeAnswersQuestion: run.judgeAnswersQuestion,
      judgeIncludedInComparison: run.judgeIncludedInComparison,
      askedIds: run.askedIds, preparedIds: run.preparedIds, firedIds: run.firedIds,
      waitIds: run.waitIds, plannedComparisonIds: run.plannedComparisonIds,
      comparisonIds: run.comparisonIds,
      answerBaselines: run.answerBaselines, answerBaselineCounts: run.answerBaselineCounts,
      comparisonDispatched: run.comparisonDispatched, dispatchInFlight: run.dispatchInFlight,
      cachedAnswers: Object.entries(run.answers || {}).map(([id, answer]) => ({
        id, length: answer.text?.length || 0, signature: answer.signature, isJudge: answer.isJudge,
      })),
    } : null,
  });
  // 即便裁判被本轮参与规则排除，也检查它当前页面上的回答结构。
  const ids = [...new Set([...state.enabled, state.judgeId, run?.judgeId])].filter(Boolean);
  await Promise.all(ids.map(async (id) => {
    try {
      const result = await send(id, { type: 'peek', diagnostics: true }, 6000);
      logDiagnostic('手动诊断：页面回答快照', {
        siteId: id, ok: result.ok, error: result.error,
        contentVersion: result.diagnosticVersion || '旧版/未提供',
        versionMatches: result.diagnosticVersion === DIAGNOSTIC_VERSION,
        length: result.length, signature: result.signature, answerCount: result.answerCount,
        sampleMs: result.sampleMs,
        diagnostics: result.diagnostics,
      });
    } catch (error) {
      logDiagnostic('手动诊断：页面检查异常', { siteId: id, error: error.message });
    }
  }));
  return diagnosticLines.join('\n');
};

// --------------------------------------------------------------------- 排序与持久化
async function saveOrder() {
  await chrome.storage.local.set({ [STORE_ORDER_KEY]: state.order });
}

function applyOrder() {
  const main = $('#cols');
  const visible = state.order.filter((id) => state.enabled.has(id));

  // 1. 设置当前可见列的 CSS order，偶数位给 col，奇数位留给 resizer
  // 注意：绝对不能调用 main.appendChild(col)！在 DOM 中移动包含 iframe 的节点会导致浏览器重载 iframe 并刷新页面！
  // Flex 容器内通过 CSS order 即可控制视觉排列，完全无需变动 DOM 树。
  visible.forEach((id, idx) => {
    const col = document.getElementById(`col-${id}`);
    if (col && main) {
      col.style.order = String(idx * 2);
    }
  });

  // 2. 根据当前启用（可见）的列更新左移/右移按钮的禁用状态
  visible.forEach((id, idx) => {
    const leftBtn = document.getElementById(`btn-left-${id}`);
    const rightBtn = document.getElementById(`btn-right-${id}`);
    if (leftBtn) leftBtn.disabled = (idx === 0);
    if (rightBtn) rightBtn.disabled = (idx === visible.length - 1);
  });

  // 3. 设置侧栏项的 CSS order
  state.order.forEach((id, idx) => {
    const item = document.getElementById(`item-${id}`);
    if (item) item.style.order = String(idx);
  });

  // 4. 应用已保存的列宽比例
  applyColRatios();

  // 5. 插入并绑定相邻列之间的拖拽分割器
  syncColResizers();
}

function applyColRatios() {
  const visible = state.order.filter((id) => state.enabled.has(id));
  if (state.layout === 'scroll') {
    for (const id of visible) {
      const col = document.getElementById(`col-${id}`);
      if (!col) continue;
      const w = state.colRatios[id];
      if (typeof w === 'number' && w >= 220) {
        col.style.flex = `0 0 ${w}px`;
        col.style.width = `${w}px`;
      } else {
        col.style.flex = '';
        col.style.width = '';
      }
    }
  } else {
    for (const id of visible) {
      const col = document.getElementById(`col-${id}`);
      if (!col) continue;
      const r = state.colRatios[id];
      if (typeof r === 'number' && r > 0) {
        col.style.flex = `${r.toFixed(4)} ${r.toFixed(4)} 0px`;
        col.style.width = '';
      } else {
        col.style.flex = '';
        col.style.width = '';
      }
    }
  }
}

function syncColResizers() {
  const main = $('#cols');
  if (!main) return;

  // 1. 移除旧的 resizer
  main.querySelectorAll('.col-resizer').forEach((r) => r.remove());

  // 2. 如果全屏聚焦单列，不显示 resizer
  if (state.maximized || state.mode === 'single') return;

  // 3. 获取当前启用的可见列（按 order 顺序）
  const visibleIds = state.order.filter((id) => state.enabled.has(id));
  if (visibleIds.length <= 1) return;

  // 4. 在相邻列之间插入 resizer（通过 CSS order 置于两列之间，无需移动列 DOM）
  for (let i = 0; i < visibleIds.length - 1; i++) {
    const leftId = visibleIds[i];
    const rightId = visibleIds[i + 1];
    const leftCol = document.getElementById(`col-${leftId}`);
    const rightCol = document.getElementById(`col-${rightId}`);
    if (!leftCol || !rightCol) continue;

    const resizer = el('div', {
      className: 'col-resizer',
      title: '按住左右拖拽调节列宽，双击恢复等宽',
    });
    resizer.tabIndex = 0;
    resizer.setAttribute('role', 'separator');
    resizer.setAttribute('aria-orientation', 'vertical');
    resizer.setAttribute('aria-label', `调整 ${A.byId(leftId)?.name || leftId} 与 ${A.byId(rightId)?.name || rightId} 的宽度`);
    resizer.setAttribute('aria-valuemin', '0');
    resizer.setAttribute('aria-valuemax', '100');
    resizer.setAttribute('aria-valuenow', '50');
    resizer.style.order = String(i * 2 + 1);
    resizer.dataset.left = leftId;
    resizer.dataset.right = rightId;

    const isCollapsed = state.collapsed.has(leftId) || state.collapsed.has(rightId);
    if (isCollapsed) {
      resizer.classList.add('is-collapsed-adjacent');
      resizer.tabIndex = -1;
      resizer.setAttribute('aria-disabled', 'true');
    } else {
      resizer.setAttribute('aria-disabled', 'false');
    }

    main.appendChild(resizer);
    bindColResizer(resizer, leftCol, rightCol, leftId, rightId);
  }
}

function bindColResizer(resizer, leftCol, rightCol, leftId, rightId) {
  const getColRatio = (col, id) => {
    if (typeof state.colRatios[id] === 'number' && state.colRatios[id] > 0) {
      return state.colRatios[id];
    }
    const ratio = Number.parseFloat(getComputedStyle(col).flexGrow);
    return Number.isFinite(ratio) && ratio > 0 ? ratio : 1;
  };

  const getMinWidth = (col) => {
    const minWidth = Number.parseFloat(getComputedStyle(col).minWidth);
    return Number.isFinite(minWidth) && minWidth > 0 ? minWidth : 0;
  };

  const syncAriaValue = () => {
    const leftW = leftCol.getBoundingClientRect().width;
    const rightW = rightCol.getBoundingClientRect().width;
    const totalW = leftW + rightW;
    if (!totalW) return;
    const minLeft = Math.min(getMinWidth(leftCol), totalW / 2);
    const minRight = Math.min(getMinWidth(rightCol), totalW / 2);
    resizer.setAttribute('aria-valuemin', String(Math.round((minLeft / totalW) * 100)));
    resizer.setAttribute('aria-valuemax', String(Math.round(((totalW - minRight) / totalW) * 100)));
    resizer.setAttribute('aria-valuenow', String(Math.round((leftW / totalW) * 100)));
  };

  const applyPairWidths = (newLeftW, newRightW, totalRatio) => {
    const totalW = newLeftW + newRightW;
    if (state.layout === 'scroll') {
      const leftW = Math.round(newLeftW);
      const rightW = Math.round(newRightW);
      leftCol.style.flex = `0 0 ${leftW}px`;
      leftCol.style.width = `${leftW}px`;
      rightCol.style.flex = `0 0 ${rightW}px`;
      rightCol.style.width = `${rightW}px`;
      state.colRatios[leftId] = leftW;
      state.colRatios[rightId] = rightW;
    } else {
      const leftRatio = (newLeftW / totalW) * totalRatio;
      const rightRatio = totalRatio - leftRatio;
      leftCol.style.flex = `${leftRatio.toFixed(4)} 1 0px`;
      rightCol.style.flex = `${rightRatio.toFixed(4)} 1 0px`;
      state.colRatios[leftId] = Number(leftRatio.toFixed(4));
      state.colRatios[rightId] = Number(rightRatio.toFixed(4));
    }
    syncAriaValue();
  };

  const resizeBy = (dx) => {
    const startLeftW = leftCol.getBoundingClientRect().width;
    const startRightW = rightCol.getBoundingClientRect().width;
    const totalW = startLeftW + startRightW;
    const minLeft = Math.min(getMinWidth(leftCol), totalW / 2);
    const minRight = Math.min(getMinWidth(rightCol), totalW / 2);
    const newLeftW = Math.max(minLeft, Math.min(totalW - minRight, startLeftW + dx));
    const totalRatio = getColRatio(leftCol, leftId) + getColRatio(rightCol, rightId);
    applyPairWidths(newLeftW, totalW - newLeftW, totalRatio);
  };

  resizer.addEventListener('pointerdown', (e) => {
    if (state.collapsed.has(leftId) || state.collapsed.has(rightId)) return;
    const startX = e.clientX;

    const leftRect = leftCol.getBoundingClientRect();
    const rightRect = rightCol.getBoundingClientRect();
    const startLeftW = leftRect.width;
    const startRightW = rightRect.width;
    const totalW = startLeftW + startRightW;

    const ratioLeftStart = getColRatio(leftCol, leftId);
    const ratioRightStart = getColRatio(rightCol, rightId);
    const totalRatio = ratioLeftStart + ratioRightStart;
    const minLeft = Math.min(getMinWidth(leftCol), totalW / 2);
    const minRight = Math.min(getMinWidth(rightCol), totalW / 2);

    startPointerDrag(e, {
      bodyClass: 'is-resizing-cols',
      activeElement: resizer,
      onMove: (ev) => {
        const dx = ev.clientX - startX;
        const newLeftW = Math.max(minLeft, Math.min(totalW - minRight, startLeftW + dx));
        applyPairWidths(newLeftW, totalW - newLeftW, totalRatio);
      },
      onEnd: () => chrome.storage.local.set({ [STORE_COL_RATIOS_KEY]: state.colRatios }),
    });
  });

  resizer.addEventListener('keydown', (e) => {
    if (state.collapsed.has(leftId) || state.collapsed.has(rightId)) return;
    if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
    e.preventDefault();
    resizeBy((e.key === 'ArrowLeft' ? -1 : 1) * (e.shiftKey ? 40 : 12));
    chrome.storage.local.set({ [STORE_COL_RATIOS_KEY]: state.colRatios });
  });

  resizer.addEventListener('dblclick', () => {
    if (state.collapsed.has(leftId) || state.collapsed.has(rightId)) return;
    delete state.colRatios[leftId];
    delete state.colRatios[rightId];
    leftCol.style.flex = '';
    leftCol.style.width = '';
    rightCol.style.flex = '';
    rightCol.style.width = '';
    chrome.storage.local.set({ [STORE_COL_RATIOS_KEY]: state.colRatios });
    requestAnimationFrame(syncAriaValue);
  });

  requestAnimationFrame(syncAriaValue);
}

async function moveModel(siteId, delta) {
  const visible = state.order.filter((id) => state.enabled.has(id));
  const currIdx = visible.indexOf(siteId);
  if (currIdx === -1) return;
  const targetIdx = currIdx + delta;
  if (targetIdx < 0 || targetIdx >= visible.length) return;

  const targetId = visible[targetIdx];
  const idxA = state.order.indexOf(siteId);
  const idxB = state.order.indexOf(targetId);
  if (idxA === -1 || idxB === -1) return;

  // 交换顺序
  const temp = state.order[idxA];
  state.order[idxA] = state.order[idxB];
  state.order[idxB] = temp;

  await saveOrder();
  applyOrder();
}

// --------------------------------------------------------------------- 渲染
function paintDots() {
  for (const a of A.allSites()) {
    const dot = document.getElementById(`dot-${a.id}`);
    if (!dot) continue;
    const on = state.mode === 'single' ? state.singleId === a.id : state.enabled.has(a.id);
    if (state.mode === 'single' && a.singleInSameTab) {
      dot.className = 'model-dot' + (on ? ' live' : '');
      dot.title = '在当前标签页打开 ' + a.name + ' 官网';
      continue;
    }
    if (a.externalTabPattern) {
      const open = document.getElementById(`open-tab-${a.id}`)?.dataset.open === 'true';
      dot.className = 'model-dot external' + (open ? ' live' : '');
      dot.title = open ? '独立标签页已打开' : '在独立标签页中使用';
      continue;
    }
    const ready = state.frames.has(a.id) || (a.isCustom && state.loadedFrames.has(a.id));
    dot.className = 'model-dot' + (on ? (ready ? ' live' : ' warn') : '');
    dot.title = !on ? '未启用' : ready ? '已就绪' : '加载中或被拦截';
  }
}

const SITE_THEMES = {
  chatgpt: { color: '#10a37f', badge: 'GPT' },
  deepseek: { color: '#4d6bfe', badge: 'DS' },
  claude: { color: '#d97706', badge: 'CL' },
  gemini: { color: '#8b5cf6', badge: 'GEM' },
  qwen: { color: '#6366f1', badge: 'QW' },
  yuanbao: { color: '#f97316', badge: 'YB' },
  kimi: { color: '#00a3ff', badge: 'KM' },
  doubao: { color: '#2563eb', badge: 'DB' },
  chatglm: { color: '#4f46e5', badge: 'GLM' },
  grok: { color: '#111827', badge: 'GROK' },
  perplexity: { color: '#22b8cf', badge: 'PPLX' },
  mimo: { color: '#ff6900', badge: 'MIMO' },
  muse: { color: '#60a5fa', badge: 'MU' },
  v2ex: { color: '#94a3b8', badge: 'V2' },
  nodeseek: { color: '#34d399', badge: 'NS' },
  javaguide: { color: '#60a5fa', badge: 'JG' },
};

let draggedId = null;

function modelBadge(a) {
  const theme = SITE_THEMES[a.id] || { color: '#64748b', badge: a.name.slice(0, 2).toUpperCase() };
  return el('span', {
    className: 'model-badge', textContent: theme.badge,
    style: `background: ${theme.color}22; color: ${theme.color}; border: 1px solid ${theme.color}44;`,
  });
}

function buildHeader() {
  const box = $('#sites');
  box.textContent = '';
  const single = state.mode === 'single';
  for (const id of visibleWorkspaceIds()) {
    const a = A.byId(id);
    const item = el(single ? 'button' : 'div', { className: 'model-item', id: `item-${a.id}` });
    item.draggable = true;
    bindModelDrag(item, a.id);
    const handle = el('span', { className: 'drag-handle', textContent: '⋮⋮', title: '按住拖拽排序' });
    handle.setAttribute('aria-hidden', 'true');
    item.append(handle);
    box.append(item);

    if (single) {
      item.type = 'button';
      item.append(modelBadge(a), el('span', { className: 'model-name', textContent: a.name }),
        el('kbd', { ariaHidden: 'true' }),
        el('span', { className: 'model-dot', id: `dot-${a.id}` }));
      item.onclick = () => switchSinglePage(a.id);
      continue;
    }

    const cb = el('input', { type: 'checkbox', id: `chk-${a.id}` });
    cb.checked = state.enabled.has(a.id);
    if (cb.checked) item.classList.add('active');

    cb.onchange = () => {
      if (cb.checked) {
        state.enabled.add(a.id);
        item.classList.add('active');
      } else {
        state.enabled.delete(a.id);
        item.classList.remove('active');
        if (state.judgeId === a.id) {
          setJudge(null);
        }
      }
      chrome.storage.local.set({ [STORE_KEY]: [...state.enabled] });
      buildCols();
      updateCount();
      populateJudgeSelect();
    };

    const badge = modelBadge(a);

    const isJudge = state.judgeId === a.id;
    if (isJudge) item.classList.add('is-judge');

    const judgeCrownBtn = el('button', {
      className: 'judge-crown-btn' + (isJudge ? ' active' : ''),
      id: `crown-${a.id}`,
      title: isJudge ? '取消设为裁判' : '设为对比裁判（可在裁判列顶部设置参与范围）',
      textContent: '👑',
    });
    judgeCrownBtn.onclick = (e) => {
      e.stopPropagation();
      if (!state.enabled.has(a.id)) {
        state.enabled.add(a.id);
        cb.checked = true;
        item.classList.add('active');
        chrome.storage.local.set({ [STORE_KEY]: [...state.enabled] });
        buildCols();
        updateCount();
      }
      setJudge(state.judgeId === a.id ? null : a.id);
    };

    const lab = el('label', { htmlFor: `chk-${a.id}`, className: 'model-name', textContent: a.name });
    const dot = el('span', { className: 'model-dot', id: `dot-${a.id}` });

    item.append(cb, badge, lab);
    if (a.manualOnly) item.append(el('small', { textContent: '手动', title: '在网站中直接操作' }));
    else item.append(judgeCrownBtn);
    item.append(dot);
  }
}

function bindModelDrag(item, siteId) {
  item.addEventListener('dragstart', (event) => {
    draggedId = siteId;
    item.classList.add('dragging');
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-askmany-model', siteId);
  });
  item.addEventListener('dragend', () => {
    draggedId = null;
    item.classList.remove('dragging');
    $('#sites').querySelectorAll('.drag-over').forEach(row => row.classList.remove('drag-over'));
  });
  item.addEventListener('dragover', (event) => {
    if (!draggedId || draggedId === siteId) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
    item.classList.add('drag-over');
  });
  item.addEventListener('dragleave', (event) => {
    if (!item.contains(event.relatedTarget)) item.classList.remove('drag-over');
  });
  item.addEventListener('drop', async (event) => {
    if (!draggedId || draggedId === siteId) return;
    event.preventDefault();
    item.classList.remove('drag-over');
    await reorderModels(draggedId, siteId);
  });
}

async function reorderModels(id, target) {
  const visible = visibleSetForMode();
  if (id === target || !visible.has(id) || !visible.has(target)) return;
  const from = state.order.indexOf(id);
  const to = state.order.indexOf(target);
  state.order.splice(from, 1);
  state.order.splice(to, 0, id);
  applyOrder();
  updateWorkspaceChrome();
  await saveOrder();
}

function buildCols() {
  const main = $('#cols');
  const single = state.mode === 'single';
  if (state.maximized && !single && !state.enabled.has(state.maximized)) state.maximized = null;

  // 已存在的列只切换显示/隐藏（打开/关闭），严禁重建或从 DOM 中移除，以保护 iframe 实例不被刷新
  for (const a of A.allSites()) {
    const selected = single ? state.singleId === a.id : state.enabled.has(a.id);
    let col = document.getElementById(`col-${a.id}`);
    if (a.singleInSameTab) {
      sameTabWorkspace.showPlaceholder(main, a, single && selected);
      if (single) {
        col?.classList.add('col-closed');
        continue;
      }
    }
    if (!col && selected) {
      col = makeCol(a);
      main.append(col);
    }
    if (!col) continue;
    col.classList.toggle('col-closed', !selected || Boolean(state.maximized && state.maximized !== a.id));
    col.classList.toggle('collapsed', !single && !state.maximized && state.collapsed.has(a.id));
  }
  updateWorkspaceChrome();
  paintDots();
  applyOrder();
  updateCount();
  populateJudgeSelect();
  requestAnimationFrame(() => {
    window.dispatchEvent(new Event('resize'));
  });
}

function updateCount() {
  const countEl = $('#enabledCount');
  if (countEl) {
    countEl.textContent = `已选 ${state.enabled.size} / ${visibleWorkspaceIds('multi').length} 个模型`;
  }
}

// --------------------------------------------------------------------- 裁判模型管理
function syncJudgeParticipationControls() {
  for (const a of A.ADAPTERS) {
    const isJudge = state.judgeId === a.id;
    const bar = document.getElementById(`judge-participation-${a.id}`);
    const askToggle = document.getElementById(`judge-ask-${a.id}`);
    const compareToggle = document.getElementById(`judge-compare-${a.id}`);

    if (bar) bar.hidden = !isJudge;
    if (askToggle) askToggle.checked = state.judgeAnswersQuestion;
    if (compareToggle) {
      compareToggle.checked = state.judgeAnswersQuestion && state.judgeIncludedInComparison;
      compareToggle.disabled = !state.judgeAnswersQuestion;
      compareToggle.setAttribute(
        'aria-label',
        state.judgeAnswersQuestion
          ? '是否参与比对'
          : '是否参与比对（需先开启是否参与问题）'
      );
    }
  }
}

function setJudgeParticipation({ answersQuestion, includedInComparison }) {
  state.judgeAnswersQuestion = Boolean(answersQuestion);
  state.judgeIncludedInComparison = state.judgeAnswersQuestion && Boolean(includedInComparison);
  logDiagnostic('裁判参与设置已变更', {
    judgeId: state.judgeId, judgeAnswersQuestion: state.judgeAnswersQuestion,
    judgeIncludedInComparison: state.judgeIncludedInComparison,
    runJudgeAnswersQuestion: state.currentRun?.judgeAnswersQuestion,
    runJudgeIncludedInComparison: state.currentRun?.judgeIncludedInComparison,
  });
  syncJudgeParticipationControls();
  chrome.storage.local.set({
    [STORE_JUDGE_ASK_KEY]: state.judgeAnswersQuestion,
    [STORE_JUDGE_COMPARE_KEY]: state.judgeIncludedInComparison,
  });
}

function setJudge(siteId) {
  const nextJudgeId = siteId || null;
  if (state.judgeId !== nextJudgeId) {
    // 切换裁判后旧监控不得把上一轮提示词派发到新裁判。
    activeSynthesisToken++;
    state.judgePrompt = '';
    state.judgePromptJudgeId = null;
  }
  state.judgeId = nextJudgeId;
  chrome.storage.local.set({ [STORE_JUDGE_KEY]: state.judgeId });

  // 1. 同步更新下拉框
  const judgeSel = $('#judgeSelect');
  if (judgeSel && judgeSel.value !== (state.judgeId || '')) {
    judgeSel.value = state.judgeId || '';
  }

  // 2. 同步侧边栏皇冠状态
  for (const a of A.ADAPTERS) {
    const item = document.getElementById(`item-${a.id}`);
    const crown = document.getElementById(`crown-${a.id}`);
    const isThis = state.judgeId === a.id;
    if (item) item.classList.toggle('is-judge', isThis);
    if (crown) {
      crown.classList.toggle('active', isThis);
      crown.title = isThis ? '取消设为裁判' : '设为对比裁判（可在裁判列顶部设置参与范围）';
    }
  }

  // 3. 同步列头裁判徽章与按钮
  for (const a of A.ADAPTERS) {
    const col = document.getElementById(`col-${a.id}`);
    const judgeTag = document.getElementById(`judge-badge-${a.id}`);
    const judgeBtn = document.getElementById(`btn-judge-${a.id}`);
    const meta = document.getElementById(`meta-${a.id}`);
    const isThis = state.judgeId === a.id;
    if (col) {
      col.classList.toggle('is-judge', isThis);
      if (judgeTag) judgeTag.style.display = isThis ? 'inline-flex' : 'none';
      if (judgeBtn) {
        judgeBtn.classList.toggle('active', isThis);
        judgeBtn.title = isThis ? '取消设为裁判' : '设为对比裁判';
      }
      if (isThis) {
        const curMeta = meta?.textContent || '';
        if (!curMeta || curMeta === '已发送' || curMeta.includes('✓')) {
          setMeta(a.id, '👑 对比裁判就位');
        }
      } else {
        const curMeta = meta?.textContent || '';
        if (curMeta.startsWith('👑')) {
          setMeta(a.id, '');
        }
      }
    }
  }

  syncJudgeParticipationControls();
  updateDlgJudgeButton();
}

function populateJudgeSelect() {
  const sel = $('#judgeSelect');
  if (!sel) return;
  const current = state.judgeId;
  sel.innerHTML = '<option value="">(不设裁判，全员作答)</option>';

  const enabledList = state.order.filter((id) => state.enabled.has(id) && !A.byId(id)?.manualOnly);
  enabledList.forEach((id) => {
    const a = A.byId(id);
    if (a) {
      const opt = el('option', { value: id, textContent: a.name });
      sel.append(opt);
    }
  });

  if (current && enabledList.includes(current)) {
    sel.value = current;
  } else if (current) {
    setJudge(null);
  }
}

function updateDlgJudgeButton() {
  const btn = $('#dlgSendJudge');
  const goBtn = $('#dlgGoJudge');
  if (!btn) return;
  const targetJudgeId = state.judgePromptJudgeId || state.judgeId;
  if (targetJudgeId && A.byId(targetJudgeId)) {
    const name = A.byId(targetJudgeId).name;
    const promptRun = state.currentRun?.judgeId === targetJudgeId
      ? state.currentRun
      : null;
    const dispatching = Boolean(promptRun?.dispatchInFlight);
    const dispatched = Boolean(promptRun?.comparisonDispatched);
    btn.innerHTML = `<span>${dispatching ? '⏳' : '👑'} ${dispatched ? '已派发' : dispatching ? '正在派发给' : '派发给'} [${name}]${dispatched ? '' : ' 对比分析'}</span>`;
    btn.style.display = 'inline-flex';
    btn.disabled = dispatching || dispatched;
    btn.onclick = () => {
      $('#dlg').close();
      if (state.judgePrompt && !dispatching && !dispatched) {
        if (promptRun) dispatchRunToJudge(promptRun, state.judgePrompt);
        else dispatchToJudge(targetJudgeId, state.judgePrompt);
      }
    };
    if (goBtn) {
      goBtn.style.display = 'inline-flex';
      goBtn.innerHTML = `<span>🔍 前往 [${name}] 窗口</span>`;
      goBtn.onclick = () => focusJudgeColumn(targetJudgeId);
    }
  } else {
    btn.style.display = 'none';
    btn.disabled = false;
    if (goBtn) goBtn.style.display = 'none';
  }
}

function focusJudgeColumn(judgeId) {
  if (!judgeId) return;
  const col = document.getElementById(`col-${judgeId}`);
  if (!col) return;
  $('#dlg')?.close();
  if (state.collapsed.has(judgeId)) {
    toggleCollapse(judgeId);
  }
  col.scrollIntoView({ behavior: 'smooth', inline: 'center', block: 'nearest' });
  col.classList.remove('judge-highlight-pulse');
  void col.offsetWidth; // 触发回流执行动画
  col.classList.add('judge-highlight-pulse');
}

function renderCompareDialog(question, entries, prompt, judgeId, { duel = false } = {}) {
  // 1. 设置对比问题
  const qEl = $('#dlgQuestion');
  if (qEl) qEl.textContent = question || '(未记录原问题)';

  // 2. 渲染参评模型小标签
  const tagsWrap = $('#dlgModelsTags');
  if (tagsWrap) {
    tagsWrap.innerHTML = '';
    for (const e of entries) {
      const badge = el('span', { className: 'dlg-model-badge' });
      badge.textContent = `${e.name} (${e.text.length}字)`;
      tagsWrap.appendChild(badge);
    }
  }

  // 3. 裁判模型状态信息
  const judgeRow = $('#dlgJudgeRow');
  const judgeNameEl = $('#dlgJudgeName');
  const judgeStatusText = $('#judgeStatusText');
  const btnFocusJudgeCol = $('#btnFocusJudgeCol');
  const dlgGoJudge = $('#dlgGoJudge');

  if (judgeId && A.byId(judgeId)) {
    const jName = A.byId(judgeId).name;
    if (judgeRow) judgeRow.style.display = 'flex';
    if (judgeNameEl) judgeNameEl.textContent = `👑 ${jName}`;
    if (judgeStatusText) {
      if (duel && entries.length === 1) {
        judgeStatusText.textContent = `⚡ 当前为 1v1 单挑切磋模式：[${jName}] 将针对原问题给出独立解答，并与 [${entries[0].name}] 的回答深度对比与融合采纳！`;
      } else {
        judgeStatusText.textContent = `⚡ 当前由 [${jName}] 担任终极裁判。标准：直观打分 ➔ 亮点与不足 ➔ 详细整理采纳方案！`;
      }
    }
    if (btnFocusJudgeCol) {
      btnFocusJudgeCol.style.display = 'inline-flex';
      btnFocusJudgeCol.onclick = () => focusJudgeColumn(judgeId);
    }
    if (dlgGoJudge) {
      dlgGoJudge.style.display = 'inline-flex';
      dlgGoJudge.innerHTML = `<span>🔍 前往 [${jName}] 窗口</span>`;
      dlgGoJudge.onclick = () => focusJudgeColumn(judgeId);
    }
  } else {
    if (judgeRow) judgeRow.style.display = 'none';
    if (judgeStatusText) {
      judgeStatusText.textContent = '💡 提示：在底部指定一个模型作为对比裁判，作答完成后可自动生成结构化裁决报告。';
    }
    if (btnFocusJudgeCol) btnFocusJudgeCol.style.display = 'none';
    if (dlgGoJudge) dlgGoJudge.style.display = 'none';
  }

  // 4. 渲染各模型回答的折叠卡片列表
  const cardsList = $('#answersCardsList');
  if (cardsList) {
    cardsList.innerHTML = '';
    entries.forEach((e, idx) => {
      const card = el('div', { className: 'answer-card' + (idx === 0 ? ' open' : '') });
      const cardHeader = el('div', { className: 'answer-card-header' });
      const left = el('div', { className: 'answer-card-left' });
      const title = el('span', { textContent: e.name });
      const count = el('span', { className: 'answer-card-badge', textContent: `(${e.text.length} 字)` });
      left.append(title, count);

      const right = el('div', { style: 'display:flex;align-items:center;gap:6px' });
      const copyBtn = el('button', { className: 'btn-copy-card', textContent: '复制回答' });
      copyBtn.onclick = async (evt) => {
        evt.stopPropagation();
        await navigator.clipboard.writeText(e.text);
        copyBtn.textContent = '已复制';
        setTimeout(() => (copyBtn.textContent = '复制回答'), 1500);
      };
      const arrow = el('span', { textContent: idx === 0 ? '▼' : '▶', style: 'font-size:10px;color:#94a3b8' });
      right.append(copyBtn, arrow);

      cardHeader.append(left, right);
      cardHeader.onclick = () => {
        const isOpen = card.classList.toggle('open');
        arrow.textContent = isOpen ? '▼' : '▶';
      };

      const cardBody = el('div', { className: 'answer-card-body', textContent: e.text });
      card.append(cardHeader, cardBody);
      cardsList.appendChild(card);
    });
  }

  // 5. 设置完整提示词内容与字数
  const textEl = $('#dlgText');
  if (textEl) textEl.textContent = prompt;
  const metaEl = $('#dlgMeta');
  if (metaEl) metaEl.textContent = `${entries.length} 份回答 · ${prompt.length} 字`;

  // 更新 Tab 按钮数字
  const btnTabAnswers = $('#btnTabAnswers');
  if (btnTabAnswers) btnTabAnswers.textContent = `📦 各模型作答 (${entries.length})`;

  updateDlgJudgeButton();
}

let focusReturnTarget = null;
function toggleMaximize(id) {
  if (!id) return;
  const entering = !state.maximized;
  if (entering) focusReturnTarget = document.activeElement;
  state.maximized = state.maximized === id ? null : id;
  buildCols();
  if (entering) $('#switchTrigger').focus({ preventScroll: true });
  if (!state.maximized) {
    if (focusReturnTarget?.isConnected) focusReturnTarget.focus({ preventScroll: true });
    focusReturnTarget = null;
  }
}

function toggleCollapse(id) {
  const col = document.getElementById(`col-${id}`);
  if (!col) return;
  if (state.maximized === id) {
    toggleMaximize(id);
  }
  if (state.collapsed.has(id)) {
    state.collapsed.delete(id);
    col.classList.remove('collapsed');
  } else {
    state.collapsed.add(id);
    col.classList.add('collapsed');
  }
  syncColResizers();
}

function toggleSidebar(forceState) {
  if (state.mode === 'single' || state.maximized) return;
  const willCollapse = typeof forceState === 'boolean' ? forceState : !state.sidebarCollapsed;
  state.sidebarCollapsed = willCollapse;

  const aside = $('aside');
  if (aside) {
    aside.classList.toggle('collapsed', willCollapse);
  }

  const toggleBtn = $('#btnToggleSidebar');
  if (toggleBtn) {
    toggleBtn.classList.toggle('sidebar-is-collapsed', willCollapse);
    toggleBtn.title = willCollapse ? '展开侧边栏 (Ctrl+B)' : '收起侧边栏 (Ctrl+B)';
  }

  chrome.storage.local.set({ [STORE_SIDEBAR_COLLAPSED_KEY]: willCollapse });
}

function initSectionVisibility(sectionId, storageKey, saved) {
  const section = document.getElementById(sectionId);
  const hideButton = section.querySelector('.section-toggle');
  const restoreButton = $(`.restore-tab[aria-controls="${sectionId}"]`);

  const apply = (hidden) => {
    section.hidden = hidden;
    restoreButton.hidden = !hidden;
    hideButton.setAttribute('aria-expanded', String(!hidden));
    restoreButton.setAttribute('aria-expanded', String(!hidden));
  };
  const toggle = () => {
    const hidden = !section.hidden;
    apply(hidden);
    (hidden ? restoreButton : hideButton).focus({ preventScroll: true });
    chrome.storage.local.set({ [storageKey]: hidden });
  };
  apply(saved[storageKey] === true);
  hideButton.addEventListener('click', toggle);
  restoreButton.addEventListener('click', toggle);
}

function setLayoutMode(mode) {
  const validModes = ['grid', 'scroll', 'col-2', 'col-3'];
  if (!validModes.includes(mode)) mode = 'grid';
  state.layout = mode;

  const main = $('#cols');
  if (main) {
    validModes.forEach((m) => main.classList.remove(`mode-${m}`));
    main.classList.add(`mode-${mode}`);
  }

  document.querySelectorAll('.mode-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  });

  const scrollNav = $('#scrollNav');
  if (scrollNav) {
    scrollNav.classList.toggle('visible', mode === 'scroll');
  }

  applyColRatios();
  syncColResizers();

  chrome.storage.local.set({ [STORE_LAYOUT_KEY]: mode });
}

function multiModelSelection(ids) {
  const visible = new Set(visibleWorkspaceIds('multi'));
  return new Set([...ids].filter(id => visible.has(id)));
}

async function setEnabledModels(newSet) {
  state.enabled = multiModelSelection(newSet);
  if (state.judgeId && !state.enabled.has(state.judgeId)) {
    setJudge(null);
  }
  for (const a of A.ADAPTERS) {
    const cb = document.getElementById(`chk-${a.id}`);
    const item = document.getElementById(`item-${a.id}`);
    if (cb) cb.checked = state.enabled.has(a.id);
    if (item) {
      if (state.enabled.has(a.id)) item.classList.add('active');
      else item.classList.remove('active');
    }
  }
  await chrome.storage.local.set({ [STORE_KEY]: [...state.enabled] });
  buildCols();
}

function selectAllModels() {
  setEnabledModels(A.ADAPTERS.map((a) => a.id));
}

function clearAllModels() {
  setEnabledModels([]);
}

const PRESET_DOMESTIC = ['deepseek', 'yuanbao', 'kimi', 'doubao', 'qwen', 'mimo', 'chatglm'];
const PRESET_GLOBAL = ['chatgpt', 'claude', 'gemini', 'grok', 'perplexity'];

function applyPreset(presetIds) {
  const valid = presetIds.filter((id) => A.byId(id));
  setEnabledModels(valid);
}

function makeCol(a) {
  const isJudge = state.judgeId === a.id;
  const col = el('div', { className: 'col' + (isJudge ? ' is-judge' : ''), id: `col-${a.id}` });
  if (state.collapsed.has(a.id)) col.classList.add('collapsed');

  const h = el('h2');
  const theme = SITE_THEMES[a.id] || { color: '#64748b', badge: a.name.slice(0, 2).toUpperCase() };

  const brandDot = el('span', {
    className: 'col-brand-dot',
    style: `background: ${theme.color}; box-shadow: 0 0 8px ${theme.color}88;`,
  });
  const nameSpan = el('span', { className: 'name', textContent: a.name });
  const judgeBadge = el('span', {
    className: 'col-judge-badge',
    id: `judge-badge-${a.id}`,
    textContent: '👑 裁判',
    style: isJudge ? 'display: inline-flex;' : 'display: none;',
  });
  const metaSpan = el('span', { className: 'meta', id: `meta-${a.id}`, textContent: a.manualOnly ? '手动使用' : '' });

  const actions = el('div', { className: 'col-actions' });
  const leftBtn = el('button', {
    className: 'col-btn',
    id: `btn-left-${a.id}`,
    title: '向左移动',
    textContent: '◀',
  });
  leftBtn.onclick = (e) => { e.stopPropagation(); moveModel(a.id, -1); };

  const rightBtn = el('button', {
    className: 'col-btn',
    id: `btn-right-${a.id}`,
    title: '向右移动',
    textContent: '▶',
  });
  rightBtn.onclick = (e) => { e.stopPropagation(); moveModel(a.id, 1); };

  const judgeBtn = el('button', {
    className: 'col-btn btn-judge' + (isJudge ? ' active' : ''),
    id: `btn-judge-${a.id}`,
    title: isJudge ? '取消设为裁判' : '设为对比裁判（可在裁判列顶部设置参与范围）',
    textContent: '👑',
  });
  judgeBtn.onclick = (e) => { e.stopPropagation(); setJudge(state.judgeId === a.id ? null : a.id); };

  const maxBtn = el('button', {
    className: 'col-btn',
    id: `btn-max-${a.id}`,
    title: '页内全屏，保留浏览器工具栏',
    textContent: '⛶',
  });
  maxBtn.onclick = (e) => { e.stopPropagation(); toggleMaximize(a.id); };

  const colBtn = el('button', {
    className: 'col-btn',
    id: `btn-col-${a.id}`,
    title: '折叠',
    textContent: '−',
  });
  colBtn.onclick = (e) => { e.stopPropagation(); toggleCollapse(a.id); };

  const reloadBtn = el('button', {
    type: 'button', className: 'col-btn reload-btn', textContent: '↻',
    title: `刷新 ${a.name} 页面`,
  });
  reloadBtn.setAttribute('aria-label', reloadBtn.title);
  actions.append(leftBtn, rightBtn);
  if (!a.externalTabPattern) actions.append(reloadBtn);
  if (!a.manualOnly) actions.append(judgeBtn);
  actions.append(maxBtn, colBtn);
  if (a.accountChooserUrl) {
    const accountBtn = el('button', {
      className: 'col-btn account-btn', title: '在新页签切换账号并同步回此窗口',
      textContent: '切换账号', id: `btn-account-${a.id}`,
    });
    accountBtn.onclick = async (event) => {
      event.stopPropagation();
      accountBtn.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({
          type: 'open-gemini-account', panelTabId: state.tabId,
        });
        if (!result?.ok) $('#status').textContent = `账号选择页打开失败: ${result?.error || '无响应'}`;
      } catch (error) {
        $('#status').textContent = `账号选择页打开失败: ${error.message}`;
      } finally {
        accountBtn.disabled = false;
      }
    };
    actions.prepend(accountBtn);
  }
  h.append(brandDot, nameSpan, judgeBadge, metaSpan, actions);

  // 折叠时点击标题栏展开
  h.onclick = () => {
    if (state.collapsed.has(a.id)) {
      toggleCollapse(a.id);
    }
  };

  if (a.externalTabPattern) {
    col.append(h, makeExternalTabView(a));
    return col;
  }

  const participationBar = el('div', {
    className: 'judge-participation-bar',
    id: `judge-participation-${a.id}`,
    hidden: !isJudge,
  });
  const makeParticipationToggle = (kind, labelText, checked, disabled, title) => {
    const label = el('label', { className: 'judge-participation-toggle', title });
    const input = el('input', {
      type: 'checkbox',
      id: `judge-${kind}-${a.id}`,
      checked,
      disabled,
    });
    input.setAttribute('role', 'switch');
    input.setAttribute('aria-label', labelText);
    label.append(
      el('span', { className: 'judge-participation-label', textContent: labelText }),
      input,
      el('span', { className: 'judge-switch-track', ariaHidden: 'true' })
    );
    return { label, input };
  };

  const askParticipation = makeParticipationToggle(
    'ask',
    '是否参与问题',
    state.judgeAnswersQuestion,
    false,
    '开启后，裁判也会收到第一轮原问题并独立作答'
  );
  const compareParticipation = makeParticipationToggle(
    'compare',
    '是否参与比对',
    state.judgeAnswersQuestion && state.judgeIncludedInComparison,
    !state.judgeAnswersQuestion,
    '开启后，将裁判的第一轮回答也纳入横向对比；必须先参与问题'
  );

  askParticipation.input.addEventListener('change', () => {
    setJudgeParticipation({
      answersQuestion: askParticipation.input.checked,
      includedInComparison: askParticipation.input.checked && compareParticipation.input.checked,
    });
  });
  compareParticipation.input.addEventListener('change', () => {
    setJudgeParticipation({
      answersQuestion: askParticipation.input.checked,
      includedInComparison: compareParticipation.input.checked,
    });
  });
  participationBar.append(askParticipation.label, compareParticipation.label);

  // 允许内嵌站点复制内容和请求麦克风；麦克风授权仍由浏览器询问用户。
  const frame = el('iframe', {
    src: a.accountChooserUrl && state.geminiUrl ? state.geminiUrl : a.url,
    id: `if-${a.id}`,
    allow: a.frameAllow ?? "clipboard-write; microphone 'src'",
  });
  if (a.isCustom) {
    frame.name = `askmany:${a.id}`;
    frame.addEventListener('load', () => {
      if (!state.frames.has(a.id)) {
        finishFrameLoad(a.id, true);
        paintDots();
      }
    });
  }

  const fb = el('div', { className: 'fallback' });
  const loginLink = el('a', { textContent: '在新标签页打开 →', href: frame.src, target: '_blank', rel: 'noopener' });
  const retryBtn = el('button', { type: 'button', className: 'tool-btn', textContent: '登录后刷新此模型' });

  async function reloadFrame() {
    if (reloadBtn.disabled) return;
    reloadBtn.disabled = true;
    const reloadCurrent = state.frames.has(a.id) ? send(a.id, { type: 'reload-frame' }, 1500) : null;
    state.frames.delete(a.id);
    state.loadedFrames.delete(a.id);
    state.lockedSites.delete(a.id);
    col.classList.remove('blocked', 'judge-analyzing', 'judge-finished');
    setMeta(a.id, '正在刷新…');
    paintDots();
    const timer = watchFrameLoad(a.id);
    // 已连接时由站点刷新当前对话。登录跳转或嵌入失败时，从该模型的入口重新加载。
    if (reloadCurrent && (await reloadCurrent.catch(() => null))?.ok) return;
    if (frameLoadTimers.get(a.id) === timer) frame.src = loginLink.href;
  }

  reloadBtn.onclick = reloadFrame;
  retryBtn.onclick = reloadFrame;
  fb.append(
    el('div', { textContent: `${a.name} 未能嵌入。` }),
    el('div', { textContent: '可能是未登录、需要人机验证，或该站点新增了嵌套限制。' }),
    loginLink, retryBtn
  );

  col.append(h, participationBar, frame, fb);

  // iframe 被网络层拦掉时不会触发 error，只能靠"迟迟没有 frame-ready"判断。
  watchFrameLoad(a.id);

  return col;
}

const setMeta = (siteId, text) => {
  const m = document.getElementById(`meta-${siteId}`);
  if (m) m.textContent = text;
};

// --------------------------------------------------------------------- 动作
let lastQuestion = '';
let activeSynthesisToken = 0;
let multiWorkGeneration = 0;

function stopMultiWork() {
  activeSynthesisToken++;
  multiWorkGeneration++;
  const hadWork = state.currentRun || state.lockedSites.size || state.busy;
  state.currentRun = null;
  lastQuestion = '';
  state.judgePrompt = '';
  state.judgePromptJudgeId = null;
  state.busy = false;
  $('#go').disabled = false;
  $('#goLabel').textContent = '发送';
  $('#collect').disabled = false;
  if (hadWork) $('#status').textContent = '已切换到单问，结束上一轮多问任务';
  updateDlgJudgeButton();

  for (const id of state.lockedSites) {
    document.getElementById(`col-${id}`)?.classList.remove('judge-analyzing');
  }
  state.lockedSites.clear();
  for (const id of state.frames.keys()) {
    if (!A.byId(id)?.manualOnly) send(id, { type: 'cancel-multi-work' }, 1500);
  }
}

async function ask() {
  if (state.mode === 'single' || state.maximized) return;
  const draftValue = $('#q').value;
  const text = draftValue.replace(/\r\n/g, '\n').trim();
  const files = [...state.attachments];
  // 只有附件没有文字也允许发（发图问"这是什么"是常见用法）
  if ((!text && !files.length) || state.busy) return;
  const targets = state.order.filter((id) => state.enabled.has(id) && !A.byId(id)?.manualOnly);
  if (!targets.length) { $('#status').textContent = '请勾选至少一个支持统一提问的模型'; return; }

  // 每次发送都冻结本轮参与规则；之后切换开关只影响下一轮。
  activeSynthesisToken++;
  state.judgePrompt = '';
  state.judgePromptJudgeId = null;
  const judgeId = state.judgeId && state.enabled.has(state.judgeId) ? state.judgeId : null;
  const judgeAnswersQuestion = Boolean(judgeId && state.judgeAnswersQuestion);
  const judgeIncludedInComparison = Boolean(
    judgeAnswersQuestion && state.judgeIncludedInComparison
  );
  const askTargets = targets.filter((id) => id !== judgeId || judgeAnswersQuestion);

  if (judgeId && !judgeAnswersQuestion && !askTargets.length) {
    $('#status').textContent = '当前只选择了裁判；请开启“是否参与问题”或再勾选一个作答模型';
    return;
  }

  const requiredSites = new Set(askTargets);
  if (judgeId && state.autoJudge) requiredSites.add(judgeId);
  const lockedId = [...requiredSites].find((id) => state.lockedSites.has(id));
  if (lockedId) {
    const lockedName = A.byId(lockedId)?.name || lockedId;
    $('#status').textContent = `[${lockedName}] 正在生成上一轮裁决，请完成后再开始新一轮`;
    return;
  }

  const run = {
    dispatchToken: activeSynthesisToken,
    question: text,
    judgeId,
    judgeAnswersQuestion,
    judgeIncludedInComparison,
    askedIds: [...askTargets],
    preparedIds: [],
    firedIds: [],
    waitIds: [],
    plannedComparisonIds: askTargets.filter(
      (id) => id !== judgeId || judgeIncludedInComparison
    ),
    comparisonIds: [],
    answerBaselines: {},
    answerBaselineCounts: {},
    answers: {},
    comparisonDispatched: false,
    dispatchInFlight: false,
    dispatchPromise: null,
  };
  state.currentRun = run;

  logDiagnostic('新一轮提问', {
    judgeId, judgeAnswersQuestion, judgeIncludedInComparison,
    askedIds: run.askedIds, comparisonIds: run.plannedComparisonIds,
    autoJudge: state.autoJudge, autoSend: $('#autosend').checked,
  });

  state.busy = true;
  $('#go').disabled = true;
  lastQuestion = text;

  const judgeName = judgeId && A.byId(judgeId) ? A.byId(judgeId).name : '';
  const judgeSuffix = judgeId
    ? judgeAnswersQuestion
      ? `（👑 ${judgeName} 同步作答）`
      : `（👑 ${judgeName} 候审中）`
    : '';
  $('#status').textContent = files.length
    ? `发送到 ${askTargets.length} 个模型${judgeSuffix}（含 ${files.length} 个附件，上传可能较慢）…`
    : `发送到 ${askTargets.length} 个模型${judgeSuffix}…`;

  askTargets.forEach((id) => setMeta(id, files.length ? '上传中' : '发送中'));
  if (judgeId) {
    if (judgeAnswersQuestion) {
      setMeta(judgeId, '👑 裁判参与回答中…');
    } else if (askTargets.length === 1) {
      setMeta(judgeId, `👑 裁判就位 (单挑模式: 待会我来解答并裁决)`);
    } else {
      setMeta(judgeId, `👑 裁判就位 (等待 ${askTargets.length} 家模型作答…)`);
    }
  }

  const autoSend = $('#autosend').checked;
  const stages = new Map(askTargets.map((id) => [id, files.length ? '上传/填入中' : '填入中']));
  let draftConsumed = false;
  const consumeSubmittedDraft = () => {
    if (draftConsumed) return;
    draftConsumed = true;
    const q = $('#q');
    if (q.value === draftValue) {
      q.value = '';
      q.focus();
    }
    if (files.length) clearAttachments(files);
  };
  const updateDispatchProgress = () => {
    if (state.currentRun !== run) return;
    const sentCount = [...stages.values()].filter((stage) => stage === 'submitted').length;
    const failedCount = [...stages.values()].filter((stage) => stage === 'failed').length;
    const filledCount = [...stages.values()].filter((stage) => stage === 'filled').length;
    const waiting = [...stages].filter(([, stage]) => !['submitted', 'failed', 'filled'].includes(stage));
    const waitingText = waiting.map(([id, stage]) => `${A.byId(id)?.name || id}：${stage}`).join('；');
    $('#status').textContent = (autoSend ? `${sentCount}/${askTargets.length} 已提交` : `${filledCount}/${askTargets.length} 已填入`) +
      (failedCount ? `，${failedCount} 家失败` : '') +
      (waitingText ? `；${waitingText}` : autoSend ? '，等待模型回答' : '（未自动发送）');
    const label = $('#goLabel');
    if (label && autoSend) label.textContent = `提交 ${sentCount}/${askTargets.length}`;
  };
  run.onFilled = (id) => {
    if (!['填入中', '上传/填入中'].includes(stages.get(id))) return;
    stages.set(id, '已填入，等待本站点就绪');
    setMeta(id, '已填入，等待本站点就绪');
    updateDispatchProgress();
  };
  if (autoSend) updateDispatchProgress();

  // 附件只发给支持的站点；不支持的照常发文字，避免整条消息卡住
  const payloadFiles = files.map(({ name, type, data }) => ({ name, type, data }));
  const filesFor = (id) => (A.byId(id)?.supportsFiles ? payloadFiles : []);

  /*
   * 上传等待要短。之前给 150 秒，结果站点已经收下图了但缩略图选择器认不出，
   * 就白等满两分半 —— 卡住不发比附件没跟上糟得多。25 秒足够本地文件进预览，
   * 而按钮型站点还有 waitSendable 兜着（上传中发送键是 disabled 的）。
   */
  const uploadMs = files.length ? 25000 : 0;
  const prepareTimeout = files.length ? 45000 : 20000;

  /*
   * 注入后确认站点收下附件的窗口。必须显式给，否则 attachFiles 用它自己的
   * 默认值，两条注入路径合起来能白等好几秒，界面就一直停在"上传中"。
   */
  const verifyMs = files.length ? 2500 : 0;

  // 各站点独立 prepare → fire；基线在本站点点击提交前读取，不增加消息往返。
  const fired = [];
  const prepared = await Promise.all(
    askTargets.map((id) =>
      send(id, { type: 'prepare', dispatchToken: run.dispatchToken,
        text, files: filesFor(id), armMs: 2500, uploadMs, verifyMs },
           prepareTimeout)
        .then(async (r) => {
          if (state.currentRun !== run) return { id, ok: false, error: '本轮已结束' };
          const p = { id, ...r };
          if (!p.ok) {
            setMeta(p.id, `失败: ${p.error}`);
            stages.set(id, 'failed');
            updateDispatchProgress();
            return p;
          }

          run.answerBaselines[id] = p.answerBaselineSignature ?? null;
          run.preparedIds.push(id);
          run.answerBaselineCounts[id] = Number.isFinite(p.answerBaselineCount)
            ? p.answerBaselineCount : null;
          stages.set(id, autoSend ? '已填入，确认提交中' : 'filled');
          updateDispatchProgress();
          const base = autoSend ? '已填入，确认提交中' : '已填入';
          setMeta(id, p.fileError ? `${base}（附件: ${p.fileError}）`
                                    : p.attached ? `${base}（${p.attached} 附件）` : base);
          if (!autoSend) return p;

          const result = { id, ...await send(id, { type: 'fire', preparationId: p.preparationId }, 15000) };
          if (state.currentRun !== run) return { id, ok: false, error: '本轮已结束' };
          logDiagnostic('发送前回答基线', {
            siteId: id, ok: result.ok, error: result.baselineError,
            length: result.answerBaselineLength, signature: result.answerBaselineSignature,
            answerCount: result.answerBaselineCount,
            contentVersion: result.diagnosticVersion || '旧版/未提供',
          });
          if (typeof result.answerBaselineSignature === 'string') {
            run.answerBaselines[id] = result.answerBaselineSignature;
          }
          if (Number.isFinite(result.answerBaselineCount)) {
            run.answerBaselineCounts[id] = result.answerBaselineCount;
          }
          fired.push(result);
          run.firedIds = fired.filter((entry) => entry.ok).map((entry) => entry.id);
          stages.set(id, result.ok ? 'submitted' : 'failed');
          if (result.ok) consumeSubmittedDraft();
          setMeta(id, result.ok ? '已提交，等待回答' : `提交失败: ${result.error}`);
          updateDispatchProgress();
          return p;
        }))
  );

  if (state.currentRun !== run) {
    if (!state.currentRun) {
      state.busy = false;
      $('#go').disabled = false;
      if ($('#goLabel')) $('#goLabel').textContent = '发送';
    }
    return;
  }

  const ready = prepared.filter((p) => p.ok).map((p) => p.id);
  run.preparedIds = [...ready];
  run.waitIds = [...ready];
  run.comparisonIds = ready.filter(
    (id) => id !== judgeId || judgeIncludedInComparison
  );
  if (!autoSend) {
    logDiagnostic('未启动自动监控：仅填入模式', { judgeId, ready });
    $('#status').textContent = `${ready.length}/${askTargets.length} 已填入（未自动发送，请在各栏手动发）`;
    state.busy = false;
    $('#go').disabled = false;
    if ($('#goLabel')) $('#goLabel').textContent = '发送';
    return;
  }

  const sentIds = ready.filter((id) => fired.some((f) => f.id === id && f.ok));
  run.firedIds = [...sentIds];
  run.waitIds = [...sentIds];
  logDiagnostic('本轮发送完成', { sentIds, judgeId, autoJudge: state.autoJudge });
  run.comparisonIds = sentIds.filter(
    (id) => id !== judgeId || judgeIncludedInComparison
  );
  const good = sentIds.length;
  const failed = askTargets.length - good;
  $('#status').textContent =
    `${good}/${askTargets.length} 已提交` + (failed ? `，${failed} 家失败` : '，等待模型回答') + judgeSuffix;

  // 输入已由第一家提交成功时消费；本轮结束不能覆盖用户正在编辑的下一条草稿。
  if (good > 0) {

    // 如果开启了裁判与自动派发，启动后台监控并在作答完毕后自动派发给裁判
    const hasNonJudgeAnswer = run.comparisonIds.some((id) => id !== judgeId);
    if (judgeId && state.judgeId === judgeId && state.autoJudge && hasNonJudgeAnswer) {
      monitorAndSynthesize(run);
    } else if (judgeId && !hasNonJudgeAnswer && judgeAnswersQuestion) {
      logDiagnostic('未启动自动监控：没有其他模型参与比对', { judgeId, sentIds });
      setMeta(judgeId, '👑 已参与回答（无其他回答可比对）');
    } else {
      logDiagnostic('未启动自动监控', {
        judgeId, currentJudgeId: state.judgeId, autoJudge: state.autoJudge, hasNonJudgeAnswer,
      });
    }
  } else {
    logDiagnostic('未启动自动监控：没有模型发送成功', { judgeId });
  }

  state.busy = false;
  $('#go').disabled = false;
  if ($('#goLabel')) $('#goLabel').textContent = '发送';
}

// --------------------------------------------------------------------- 裁判派发与监控
async function dispatchToJudge(judgeId, prompt, run = null) {
  if (state.mode === 'single') return { ok: false, error: '已切换到单问模式' };
  if (!judgeId || !prompt) return { ok: false, error: '缺少裁判或对比提示词' };
  const judgeCol = document.getElementById(`col-${judgeId}`);
  if (judgeCol && state.collapsed.has(judgeId)) {
    toggleCollapse(judgeId);
  }
  const judgeAdapter = A.byId(judgeId);
  const judgeName = judgeAdapter ? judgeAdapter.name : judgeId;

  if (!state.frames.has(judgeId)) {
    setMeta(judgeId, '👑 裁判 frame 未就绪');
    $('#status').textContent = `裁判 [${judgeName}] 尚未就绪，无法派发`;
    return { ok: false, error: '裁判 frame 未就绪' };
  }

  if (state.lockedSites.has(judgeId)) {
    setMeta(judgeId, '👑 裁判正在处理上一轮任务');
    return { ok: false, error: '裁判正在处理上一轮任务' };
  }
  state.lockedSites.add(judgeId);
  const judgeFrame = state.frames.get(judgeId);
  const frameChanged = () => state.frames.get(judgeId) !== judgeFrame;
  const generation = multiWorkGeneration;
  const modeChanged = () => generation !== multiWorkGeneration;
  const releaseJudgeLock = () => {
    if (!frameChanged()) state.lockedSites.delete(judgeId);
  };

  setMeta(judgeId, '👑 注入对比提示词…');
  $('#status').textContent = `正在将对比分析任务派发给裁判 [${judgeName}]…`;

  // 两阶段提交对比提示词到裁判窗口
  const prep = await send(judgeId, {
    type: 'prepare',
    text: prompt,
    files: [],
    armMs: 2500,
    uploadMs: 0,
    verifyMs: 0,
  }, judgeId === 'gemini' ? 120000 : 30000);

  if (modeChanged()) return { ok: false, error: '已切换到单问模式' };
  if (frameChanged()) return { ok: false, error: '裁判页面已切换' };

  if (!prep.ok) {
    releaseJudgeLock();
    setMeta(judgeId, `👑 派发失败: ${prep.error}`);
    $('#status').textContent = `派发给裁判 [${judgeName}] 失败: ${prep.error}`;
    return { ok: false, error: prep.error };
  }

  setMeta(judgeId, '👑 触发裁判作答…');
  const fired = await send(judgeId, { type: 'fire', preparationId: prep.preparationId }, 15000);
  if (modeChanged()) return { ok: false, error: '已切换到单问模式' };
  if (frameChanged()) return { ok: false, error: '裁判页面已切换' };
  if (!fired.ok) {
    releaseJudgeLock();
    setMeta(judgeId, `👑 提交失败: ${fired.error}`);
    $('#status').textContent = `裁判 [${judgeName}] 提交失败: ${fired.error}`;
    return { ok: false, error: fired.error };
  }

  // fire 返回点击提交前的最新基线，避免将首轮旧回答当成裁判的新回复。
  const baselineLength = fired.answerBaselineLength ?? prep.answerBaselineLength ?? 0;
  const baselineSignature = fired.answerBaselineSignature ?? prep.answerBaselineSignature ?? `length:${baselineLength}`;

  setMeta(judgeId, '👑 裁判生成对比中…');
  judgeCol?.classList.add('judge-analyzing');
  $('#status').textContent = `👑 裁判 [${judgeName}] 正在分析各家作答并进行终极裁决…`;

  // 轮询裁判生成进度
  let lastLen = 0;
  let stableCount = 0;
  let responseStarted = false;
  const pollStart = Date.now();
  const maxPoll = 180000;
  let judgePollInFlight = false;
  let judgeFinished = false;
  const ownsCurrentUi = () => !run ||
    (state.currentRun === run && state.judgeId === judgeId);

  const judgeTicker = setInterval(async () => {
    if (modeChanged() || frameChanged()) {
      judgeFinished = true;
      clearInterval(judgeTicker);
      return;
    }
    if (judgePollInFlight || judgeFinished) return;
    judgePollInFlight = true;
    try {
      if (Date.now() - pollStart > maxPoll) {
        judgeFinished = true;
        clearInterval(judgeTicker);
        releaseJudgeLock();
        judgeCol?.classList.remove('judge-analyzing');
        if (ownsCurrentUi()) {
          setMeta(judgeId, '👑 裁判对比完成 (已达最大等待)');
          judgeCol?.classList.add('judge-finished');
        }
        return;
      }
      const r = await send(judgeId, { type: 'peek' }, 4000);
      if (modeChanged() || frameChanged()) return;
      if (r.ok) {
        const curLen = r.length || 0;
        const curSignature = r.signature || `length:${curLen}`;
        if (!responseStarted) {
          if (curSignature === baselineSignature) {
            if (ownsCurrentUi()) setMeta(judgeId, '👑 已提交，等待裁判开始新回答…');
            return;
          }
          responseStarted = true;
          lastLen = curLen;
          stableCount = 0;
          if (ownsCurrentUi()) setMeta(judgeId, `👑 裁判分析中 (${curLen} 字)`);
          return;
        }
        if (ownsCurrentUi()) setMeta(judgeId, `👑 裁判分析中 (${curLen} 字)`);
        if (curLen > 60 && curLen === lastLen) {
          stableCount++;
          if (stableCount >= 2) {
            judgeFinished = true;
            clearInterval(judgeTicker);
            releaseJudgeLock();
            judgeCol?.classList.remove('judge-analyzing');
            if (ownsCurrentUi()) {
              setMeta(judgeId, `👑 对比完成 (${curLen} 字) ✓`);
              judgeCol?.classList.add('judge-finished');
              $('#status').innerHTML = `👑 裁判 [<b>${judgeName}</b>] 最终裁决已出炉！<a href="#" id="linkFocusJudge" style="color:#d97706;font-weight:700;margin-left:8px;text-decoration:underline;cursor:pointer">点击直达查看</a>`;
              document.getElementById('linkFocusJudge')?.addEventListener('click', (e) => {
                e.preventDefault();
                focusJudgeColumn(judgeId);
              });
            }
          }
        } else {
          lastLen = curLen;
          stableCount = 0;
        }
      }
    } finally {
      judgePollInFlight = false;
    }
  }, 2500);

  return { ok: true };
}

function dispatchRunToJudge(run, prompt) {
  if (!run) return dispatchToJudge(state.judgePromptJudgeId || state.judgeId, prompt);
  if (run.comparisonDispatched) {
    return Promise.resolve({ ok: true, alreadyDispatched: true });
  }
  if (run.dispatchPromise) return run.dispatchPromise;

  run.dispatchInFlight = true;
  const generation = multiWorkGeneration;
  logDiagnostic('开始派发裁判', { judgeId: run.judgeId, cachedIds: Object.keys(run.answers || {}) });
  updateDlgJudgeButton();
  const attempt = dispatchToJudge(run.judgeId, prompt, run)
    .then((result) => {
      logDiagnostic('裁判派发结果', { judgeId: run.judgeId, ok: result?.ok, error: result?.error });
      run.dispatchInFlight = false;
      if (result?.ok) {
        run.comparisonDispatched = true;
      } else {
        run.dispatchPromise = null;
      }
      if (generation === multiWorkGeneration) updateDlgJudgeButton();
      return result;
    })
    .catch((error) => {
      logDiagnostic('裁判派发异常', { judgeId: run.judgeId, error: error?.message || String(error) });
      run.dispatchInFlight = false;
      run.dispatchPromise = null;
      if (generation === multiWorkGeneration) {
        state.lockedSites.delete(run.judgeId);
        $('#status').textContent = `裁判派发异常: ${error?.message || error}`;
        updateDlgJudgeButton();
      }
      return { ok: false, error: error?.message || String(error) };
    });
  run.dispatchPromise = attempt;
  return attempt;
}

function isDuelRun(run) {
  if (!run?.judgeId || run.judgeAnswersQuestion) return false;
  const plannedIds = run.plannedComparisonIds || run.comparisonIds;
  return plannedIds.filter((id) => id !== run.judgeId).length === 1;
}

function cacheRunAnswers(run, results) {
  if (!run.answers) run.answers = {};
  for (const result of results) {
    if (!result.ok || !result.text) {
      logDiagnostic('回答未进入缓存', {
        siteId: result.id, ok: result.ok, error: result.error,
        reason: !result.ok ? '收集指令失败' : '收集结果正文为空',
      });
      continue;
    }
    const adapter = A.byId(result.id);
    run.answers[result.id] = {
      id: result.id,
      name: result.name || adapter?.name || result.id,
      text: result.text,
      signature: result.signature || null,
      isJudge: result.id === run.judgeId,
    };
    logDiagnostic('回答已缓存', {
      siteId: result.id, textLength: result.text.length, signature: result.signature,
      collectedIds: Object.keys(run.answers),
    });
  }
}

function comparisonEntries(run) {
  logDiagnostic('对比条目筛选', {
    judgeId: run.judgeId,
    judgeAnswersQuestion: run.judgeAnswersQuestion,
    judgeIncludedInComparison: run.judgeIncludedInComparison,
    sites: [...new Set([
      ...(run.askedIds || []), ...(run.waitIds || []), ...run.comparisonIds, run.judgeId,
    ])].filter(Boolean).map((id) => ({
      id, cached: Boolean(run.answers?.[id]), length: run.answers?.[id]?.text?.length || 0,
      included: run.comparisonIds.includes(id) && Boolean(run.answers?.[id]),
      reason: !run.comparisonIds.includes(id) ? '不在本轮比对名单'
        : !run.answers?.[id] ? '尚未收集到回答' : '已纳入对比',
    })),
  });
  return run.comparisonIds
    .map((id) => run.answers?.[id])
    .filter(Boolean);
}

async function monitorAndSynthesize(run) {
  const { waitIds, judgeId, question } = run;
  if (state.currentRun !== run || state.judgeId !== judgeId || !state.autoJudge) return;
  const token = ++activeSynthesisToken;
  logDiagnostic('开始监控首轮回答', {
    token, judgeId, waitIds, comparisonIds: run.comparisonIds,
    baselines: run.answerBaselines, baselineCounts: run.answerBaselineCounts,
  });

  if (isDuelRun(run)) {
    setMeta(judgeId, `👑 裁判就位 (单挑模式: 等待作答后亲自解答并裁决…)`);
  } else if (run.judgeAnswersQuestion) {
    setMeta(judgeId, `👑 首轮回答中 (等待 ${waitIds.length} 家完成…)`);
  } else {
    setMeta(judgeId, `👑 裁判就位 (等待 ${waitIds.length} 家模型作答…)`);
  }

  const pollInterval = 2000; // 降低流式生成时的 DOM 读取频率
  const maxWaitMs = 150000;
  const startTime = Date.now();
  const lastSignatures = new Map();
  const stableRounds = new Map();
  const answerStarted = new Map();
  const inFlightCollects = new Set(); // 正在渐进式预提取回答的模型 ID
  let pollInFlight = false;
  let lastPollLogAt = 0;

  // 延迟 1.8 秒后再开始检查，给各模型初次响应留出必要时间
  await new Promise((resolve) => setTimeout(resolve, 1800));
  if (token !== activeSynthesisToken || state.currentRun !== run) return;

  const timer = setInterval(async () => {
    if (pollInFlight) return;
    pollInFlight = true;
    try {
      if (token !== activeSynthesisToken || state.currentRun !== run) {
        logDiagnostic('监控已取消', { token, activeToken: activeSynthesisToken });
        clearInterval(timer);
        return;
      }

      if (Date.now() - startTime > maxWaitMs) {
        logDiagnostic('监控超时，进入最终收集', {
          token, elapsedMs: Date.now() - startTime,
          missingIds: waitIds.filter((id) => !run.answers?.[id]),
        });
        clearInterval(timer);
        if (token === activeSynthesisToken) {
          triggerAutoSynthesis(run, token).catch((error) => {
            logDiagnostic('裁判最终收集异常', { token, error: error?.message || String(error) });
          });
        }
        return;
      }

      let allStable = true;
      let anyAnswered = false;
      let answeredCount = 0;
      const pollSnapshots = [];

      for (const id of waitIds) {
        const r = await send(id, { type: 'peek' }, 2500);
        if (token !== activeSynthesisToken || state.currentRun !== run) return;
        const snapshot = {
          siteId: id, ok: r.ok, error: r.error, length: r.length,
          signature: r.signature, answerCount: r.answerCount,
          contentVersion: r.diagnosticVersion || '旧版/未提供', diagnostics: r.diagnostics,
          sampleMs: r.sampleMs,
        };
        pollSnapshots.push(snapshot);
        if (r.ok) {
          const len = r.length || 0;
          const signature = r.signature || `length:${len}`;
          const baseline = run.answerBaselines?.[id];
          const baselineCount = run.answerBaselineCounts?.[id];
          const hasNewNode = Number.isFinite(baselineCount) &&
            Number.isFinite(r.answerCount) && r.answerCount > baselineCount;
          let started = answerStarted.get(id);
          if (started === undefined) {
            started = baseline == null || hasNewNode || signature !== baseline;
            answerStarted.set(id, started);
          } else if (!started && (hasNewNode || signature !== baseline)) {
            started = true;
            answerStarted.set(id, true);
          }

          Object.assign(snapshot, {
            started, hasNewNode, matchesBaseline: signature === baseline,
            baselineSignature: baseline, baselineCount,
            reason: !started ? '仍与发送前基线相同' : !len ? '未读到回答正文'
              : signature !== lastSignatures.get(id) ? '回答变化，重新等待稳定' : '回答内容稳定',
          });

          if (!started) {
            allStable = false;
            continue;
          }
          if (len > 0) {
            anyAnswered = true;
            answeredCount++;
          }
          const prev = lastSignatures.get(id);
          if (len > 0 && signature === prev) {
            const rounds = (stableRounds.get(id) || 0) + 1;
            stableRounds.set(id, rounds);
            if (rounds < 2) {
              allStable = false;
            } else {
              // 关键优化：先答完的模型先提取（渐进式提前提取）
              // 某个模型连续 2 轮无变化即判定回答完成，无需等待其他模型一起答完
              if (!run.answers?.[id] && !inFlightCollects.has(id)) {
                inFlightCollects.add(id);
                send(id, { type: 'collect', immediate: true }, 8000).then((collectRes) => {
                  inFlightCollects.delete(id);
                  if (collectRes?.ok && collectRes?.text && state.currentRun === run) {
                    cacheRunAnswers(run, [{
                      id,
                      text: collectRes.text,
                      name: collectRes.name,
                      signature,
                      ok: true,
                    }]);
                    setMeta(id, `${collectRes.text.length} 字 ✓`);
                    updateProgressMeta();
                  }
                }).catch((error) => {
                  inFlightCollects.delete(id);
                  logDiagnostic('提前提取异常', { token, siteId: id, error: error?.message || String(error) });
                });
              }
            }
          } else {
            // 文本仍在持续增长（或网络短暂波动后继续输出）
            lastSignatures.set(id, signature);
            stableRounds.set(id, 0);
            allStable = false;
            // 若内容继续增长，清除旧缓存以保证最终回答完整
            if (run.answers?.[id] && run.answers[id].signature !== signature) {
              logDiagnostic('回答变化，清除旧缓存', { token, siteId: id, signature });
              delete run.answers[id];
            }
          }
        } else {
          // frame 无响应或异常，不卡死流程
          stableRounds.set(id, 99);
        }
      }

      function updateProgressMeta() {
        const collectedCount = waitIds.filter((id) => Boolean(run.answers?.[id])).length;
        const prefix = run.judgeAnswersQuestion ? '👑 首轮回答中' : '👑 裁判就位';
        if (collectedCount > 0 && collectedCount === waitIds.length) {
          setMeta(judgeId, `${prefix} (全员已收集，准备裁决…)`);
        } else if (collectedCount > 0) {
          setMeta(judgeId, `${prefix} (已提取: ${collectedCount}/${waitIds.length} 家)`);
        } else if (answeredCount > 0) {
          setMeta(judgeId, `${prefix} (已作答: ${answeredCount}/${waitIds.length} 家)`);
        }
      }

      updateProgressMeta();

      // 检查所有参与模型是否均已稳定且在途预提取均已就绪
      const allRoundsComplete = waitIds.every((id) => {
        const rounds = stableRounds.get(id) || 0;
        return rounds >= 2 || rounds === 99;
      });

      // 最多每 5 秒汇总一次，稳定轮数和各站点状态集中在工作台控制台查看。
      if (Date.now() - lastPollLogAt >= 5000) {
        lastPollLogAt = Date.now();
        logDiagnostic('回答监控快照', {
          token, elapsedMs: Date.now() - startTime, allStable, allRoundsComplete,
          inFlightCollects: [...inFlightCollects],
          missingIds: waitIds.filter((id) => !run.answers?.[id]),
          sites: pollSnapshots.map((snapshot) => ({
            ...snapshot, stableRounds: stableRounds.get(snapshot.siteId) || 0,
            cached: Boolean(run.answers?.[snapshot.siteId]),
          })),
        });
      }

      if (anyAnswered && allStable && allRoundsComplete && inFlightCollects.size === 0) {
        logDiagnostic('稳定条件满足，进入裁判收集', { token });
        clearInterval(timer);
        if (token === activeSynthesisToken) {
          triggerAutoSynthesis(run, token).catch((error) => {
            logDiagnostic('裁判最终收集异常', { token, error: error?.message || String(error) });
          });
        }
      }
    } catch (error) {
      logDiagnostic('回答监控异常', { token, error: error?.message || String(error) });
    } finally {
      pollInFlight = false;
    }
  }, pollInterval);
}

async function triggerAutoSynthesis(run, token) {
  if ((token && token !== activeSynthesisToken) || state.currentRun !== run ||
      state.judgeId !== run.judgeId || !state.autoJudge) return;
  const { waitIds, judgeId, question } = run;
  const judgeAdapter = A.byId(judgeId);
  const judgeName = judgeAdapter ? judgeAdapter.name : judgeId;

  // 检查是否有尚未完成提取的模型（如最后刚答完的模型）
  const missingIds = waitIds.filter((id) => !run.answers?.[id]);
  logDiagnostic('裁判最终收集', { token, judgeId, missingIds });
  if (missingIds.length > 0) {
    setMeta(judgeId, '👑 秒级提取剩余作答…');
    const results = await Promise.all(
      missingIds.map((id) =>
        send(id, {
          type: 'collect',
          immediate: true, // 关键：immediate 模式直读当前文本，跳过所有多余的 2 秒睡眠轮询！
          maxWait: 8000,
          ...(typeof run.answerBaselines?.[id] === 'string'
            ? {
                baselineSignature: run.answerBaselines[id],
                baselineAnswerCount: run.answerBaselineCounts?.[id],
              }
            : {}),
        }, 12000).then((r) => ({ id, ...r }))
      )
    );

    if ((token && token !== activeSynthesisToken) || state.currentRun !== run ||
        state.judgeId !== run.judgeId || !state.autoJudge) return;

    cacheRunAnswers(run, results);
    for (const r of results) {
      if (r.ok && r.text) setMeta(r.id, `${r.text.length} 字 ✓`);
    }
  }

  const entries = comparisonEntries(run);

  logDiagnostic('裁判收集汇总', {
    token, judgeId, plannedIds: run.comparisonIds,
    collectedIds: entries.map((entry) => entry.id),
    missingIds: waitIds.filter((id) => !run.answers?.[id]),
  });

  if (run.judgeIncludedInComparison && !run.answers?.[judgeId]) {
    logDiagnostic('裁判停止：缺少裁判首轮回答', { token, judgeId });
    setMeta(judgeId, '👑 未抓到裁判首轮回答，已停止自动评测');
    $('#status').textContent = '裁判已设置参与比对，但未抓到它的首轮回答；本轮未自动派发裁决';
    return;
  }

  if (!entries.some((entry) => entry.id !== judgeId)) {
    logDiagnostic('裁判停止：缺少其他模型回答', { token, judgeId });
    setMeta(judgeId, '👑 未抓到有效回答');
    return;
  }

  const duel = isDuelRun(run);
  const prompt = A.buildComparePrompt(question, entries, { mode: duel ? 'duel' : 'review' });
  state.judgePrompt = prompt;
  state.judgePromptJudgeId = judgeId;
  updateDlgJudgeButton();

  // 更新对话框内容预备
  renderCompareDialog(question, entries, prompt, judgeId, { duel });

  await dispatchRunToJudge(run, prompt);
}

// --------------------------------------------------------------------- 收集对比
async function collect() {
  if (state.busy || state.mode === 'single' || state.maximized) return;

  let run = state.currentRun;
  if (!run) {
    const judgeId = state.judgeId && state.enabled.has(state.judgeId) ? state.judgeId : null;
    const judgeAnswersQuestion = Boolean(judgeId && state.judgeAnswersQuestion);
    const judgeIncludedInComparison = Boolean(
      judgeAnswersQuestion && state.judgeIncludedInComparison
    );
    const waitIds = state.order.filter(
      (id) => state.enabled.has(id) && state.frames.has(id) && !A.byId(id)?.manualOnly &&
        (id !== judgeId || judgeAnswersQuestion)
    );
    run = {
      question: lastQuestion,
      judgeId,
      judgeAnswersQuestion,
      judgeIncludedInComparison,
      askedIds: [...waitIds],
      preparedIds: [],
      firedIds: [],
      waitIds,
      plannedComparisonIds: waitIds.filter(
        (id) => id !== judgeId || judgeIncludedInComparison
      ),
      comparisonIds: waitIds.filter(
        (id) => id !== judgeId || judgeIncludedInComparison
      ),
      answerBaselines: {},
      answerBaselineCounts: {},
      answers: {},
      comparisonDispatched: false,
      dispatchInFlight: false,
      dispatchPromise: null,
    };
    state.currentRun = run;
  }

  if (!run.waitIds.length) {
    $('#status').textContent = '本轮没有成功填入或发送的模型，无法收集回答';
    return;
  }

  const { judgeId } = run;
  const waitIds = run.waitIds.filter((id) => state.frames.has(id));
  if (!waitIds.length) {
    $('#status').textContent = '没有本轮已就绪的模型可收集';
    return;
  }

  // 停止后台自动监控，用户主动触发了收集
  activeSynthesisToken++;

  state.busy = true;
  $('#collect').disabled = true;
  $('#status').textContent = '等待各模型生成完毕…';

  // 已派发裁决后绝不重新抓裁判，避免把最终报告误当成首轮回答。
  const pendingIds = waitIds.filter(
    (id) => !run.answers?.[id] && !(run.comparisonDispatched && id === judgeId)
  );

  // 轮询各栏字数，让用户看到进度而不是干等。
  let progressPollInFlight = false;
  const ticker = pendingIds.length ? setInterval(async () => {
    if (state.currentRun !== run) {
      clearInterval(ticker);
      return;
    }
    if (progressPollInFlight) return;
    progressPollInFlight = true;
    try {
      for (const id of pendingIds) {
        const r = await send(id, { type: 'peek' }, 4000);
        if (state.currentRun !== run) return;
        if (r.ok) setMeta(id, `${r.length} 字`);
      }
    } finally {
      progressPollInFlight = false;
    }
  }, 3000) : null;

  const results = await Promise.all(
    pendingIds.map((id) =>
      send(id, {
        type: 'collect',
        maxWait: A.MAX_WAIT_MS,
        ...(typeof run.answerBaselines?.[id] === 'string'
          ? {
              baselineSignature: run.answerBaselines[id],
              baselineAnswerCount: run.answerBaselineCounts?.[id],
            }
          : {}),
      }, A.MAX_WAIT_MS + 10000)
        .then((r) => ({ id, ...r })))
  );
  if (ticker) clearInterval(ticker);

  if (state.currentRun !== run) {
    if (!state.currentRun) {
      state.busy = false;
      $('#collect').disabled = false;
    }
    return;
  }

  cacheRunAnswers(run, results);
  const entries = comparisonEntries(run);
  for (const r of results) setMeta(r.id, r.ok && r.text ? `${r.text.length} 字 ✓` : '未抓到');

  if (run.judgeIncludedInComparison && !run.answers?.[judgeId]) {
    $('#status').textContent = '裁判已设置参与比对，但未抓到它的首轮回答；请确认回答完成后重试';
  } else if (!entries.length) {
    $('#status').textContent = '没抓到任何回答';
  } else {
    const duel = isDuelRun(run);
    const prompt = A.buildComparePrompt(
      run.question || lastQuestion,
      entries,
      { mode: duel ? 'duel' : 'review' }
    );
    state.judgePrompt = prompt;
    state.judgePromptJudgeId = judgeId;
    renderCompareDialog(run.question || lastQuestion, entries, prompt, judgeId, { duel });
    if (state.mode === 'multi' && !state.maximized) $('#dlg').showModal();
    $('#status').textContent = duel
      ? `已收集 ${entries[0].name} 的回答，已生成 1v1 切磋提示词`
      : entries.length === 1
        ? '只抓到 1 份回答，已按单份评审模式生成提示词'
      : `已收集 ${entries.length} 份回答`;

    // 如果开启了自动评测，且裁判就绪，立即派发给裁判
    if (judgeId && state.autoJudge && state.judgeId === judgeId &&
        state.frames.has(judgeId) && !run.comparisonDispatched && !run.dispatchInFlight &&
        entries.some((entry) => entry.id !== judgeId)) {
      dispatchRunToJudge(run, prompt);
    }
  }

  state.busy = false;
  $('#collect').disabled = false;
}

// --------------------------------------------------------------------- 绑定
function insertNewline(ta) {
  // 优先 execCommand：它保留撤销历史，手动改 value 会把 Ctrl+Z 记录冲掉。
  if (!document.execCommand('insertText', false, '\n')) {
    const { selectionStart: s, selectionEnd: e, value } = ta;
    ta.value = value.slice(0, s) + '\n' + value.slice(e);
    ta.selectionStart = ta.selectionEnd = s + 1;
  }
  ta.scrollTop = ta.scrollHeight;
}

$('#go').onclick = ask;
$('#collect').onclick = collect;

// ---- 附件入口：按钮选择、粘贴截图、拖拽 ----
$('#pickFile').onclick = () => $('#fileInput').click();
$('#pickImage').onclick = () => $('#imageInput').click();

for (const id of ['#fileInput', '#imageInput']) {
  $(id).addEventListener('change', async (e) => {
    await addFiles(e.target.files);
    e.target.value = ''; // 清空才能重复选同一个文件
  });
}

// 粘贴截图是最常用的路径（Win+Shift+S 后直接 Ctrl+V）
$('#q').addEventListener('paste', async (e) => {
  const items = [...(e.clipboardData?.items ?? [])];
  const files = items.filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean);
  if (!files.length) return; // 纯文本粘贴走默认行为
  e.preventDefault();
  await addFiles(files);
});

// 拖拽到底部输入区
const dropZone = $('.input-wrapper');
for (const t of ['dragover', 'dragenter']) {
  dropZone.addEventListener(t, (e) => {
    if (!e.dataTransfer?.types?.includes('Files')) return;
    e.preventDefault();
    dropZone.classList.add('dragging');
  });
}
for (const t of ['dragleave', 'drop']) {
  dropZone.addEventListener(t, () => dropZone.classList.remove('dragging'));
}
dropZone.addEventListener('drop', async (e) => {
  if (!e.dataTransfer?.files?.length) return;
  e.preventDefault();
  await addFiles(e.dataTransfer.files);
});

$('#q').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;

  /*
   * 中文输入法选字时也会发出 Enter。此时 isComposing 为 true（部分环境只给
   * keyCode 229），必须放过，否则打一句中文中途就被发出去了。
   */
  if (e.isComposing || e.keyCode === 229) return;

  if (e.ctrlKey || e.metaKey) {
    e.preventDefault();
    insertNewline(e.target);
    return;
  }
  if (e.shiftKey || e.altKey) return; // Shift+Enter 保留浏览器默认换行
  e.preventDefault();
  ask();
});
$('#dlgClose').onclick = () => $('#dlg').close();
$('#dlgCopy').onclick = async () => {
  await navigator.clipboard.writeText($('#dlgText').textContent);
  $('#dlgCopy').textContent = '已复制';
  setTimeout(() => ($('#dlgCopy').textContent = '复制对比提示词'), 1500);
};

// 弹窗 Tab 切换监听
const dlgTabs = document.querySelectorAll('.dlg-tab');
dlgTabs.forEach((tab) => {
  tab.addEventListener('click', () => {
    dlgTabs.forEach((t) => t.classList.remove('active'));
    document.querySelectorAll('.dlg-tab-panel').forEach((p) => p.classList.remove('active'));
    tab.classList.add('active');
    const targetId = tab.getAttribute('data-tab');
    if (targetId) {
      document.getElementById(targetId)?.classList.add('active');
    }
  });
});

// 顶部手柄调整整个输入区，占用的高度可降到零。每种模式单独记住拖动后的大小。
function initFooterResize(saved) {
  const footer = $('#inputArea');
  const body = $('#footerBody');
  const resizer = $('#footerResizer');
  const q = $('#q');
  const modeBtn = $('#compactInputBtn');
  const expandBtn = $('#expandInputBtn');
  const stored = saved[STORE_FOOTER_VIEW_KEY] ?? {};
  const validHeight = (h) => Number.isFinite(h) && h >= 0;
  const view = {
    compact: stored.compact === true,
    fullHeight: validHeight(stored.fullHeight) ? stored.fullHeight : null,
    compactHeight: validHeight(stored.compactHeight) ? stored.compactHeight : null,
  };
  const heightKey = () => view.compact ? 'compactHeight' : 'fullHeight';
  const save = () => chrome.storage.local.set({ [STORE_FOOTER_VIEW_KEY]: { ...view } });
  // 低于完整工具栏所需空间时改用单行排版，拖动仍按像素连续调整。
  const singleRowBelow = 100;

  function maxHeight() {
    const mainStyle = getComputedStyle($('#cols'));
    return Math.max(0, footer.parentElement.clientHeight - $('#layoutBar').offsetHeight
      - parseFloat(mainStyle.paddingTop) - parseFloat(mainStyle.paddingBottom));
  }

  function syncControls() {
    if (footer.hidden) return;
    resizer.setAttribute('aria-valuemax', String(maxHeight()));
    resizer.setAttribute('aria-valuenow', String(footer.offsetHeight));
    resizer.setAttribute('aria-valuetext', `${footer.offsetHeight} 像素`);
    const expanded = q.offsetHeight >= 130;
    expandBtn.querySelector('.icon-expand').style.display = expanded ? 'none' : '';
    expandBtn.querySelector('.icon-collapse').style.display = expanded ? '' : 'none';
    expandBtn.querySelector('span').textContent = expanded ? '收起' : '展开';
  }

  function render() {
    const height = view[heightKey()];
    const compact = view.compact || (height !== null && height < singleRowBelow);
    footer.classList.toggle('is-compact', compact);
    footer.classList.toggle('is-sized', height !== null);
    footer.classList.toggle('at-bottom', height === 0);
    body.inert = height === 0;
    footer.style.height = height === null ? '' : `${height}px`;
    q.style.removeProperty('height');
    q.rows = compact ? 1 : 2;
    modeBtn.textContent = compact ? '完整模式' : '精简模式';
    syncControls();
  }

  function setHeight(height) {
    view[heightKey()] = height === null ? null : Math.max(0, Math.min(maxHeight(), Math.round(height)));
    render();
  }

  // 旧版本保存的是文本框高度，需计入其余控件后再恢复。
  if (!saved[STORE_FOOTER_VIEW_KEY] && validHeight(saved[STORE_INPUT_HEIGHT_KEY])) {
    q.style.height = `${saved[STORE_INPUT_HEIGHT_KEY]}px`;
    view.fullHeight = footer.offsetHeight;
  }
  render();

  modeBtn.addEventListener('click', () => {
    view.compact = !footer.classList.contains('is-compact');
    if (!view.compact && view.fullHeight !== null && view.fullHeight < singleRowBelow) {
      view.fullHeight = null;
    }
    render();
    save();
  });

  resizer.addEventListener('pointerdown', (e) => {
    const startY = e.clientY;
    const startHeight = footer.offsetHeight;
    const bottom = footer.getBoundingClientRect().bottom;
    startPointerDrag(e, {
      bodyClass: 'is-resizing-footer',
      activeElement: resizer,
      onMove: (ev) => setHeight(ev.clientY >= bottom - 1 ? 0 : startHeight + startY - ev.clientY),
      onEnd: save,
    });
  });

  const resetHeight = () => { setHeight(null); save(); };
  resizer.addEventListener('dblclick', resetHeight);
  resizer.addEventListener('keydown', (e) => {
    if (!['ArrowUp', 'ArrowDown', 'Home'].includes(e.key)) return;
    e.preventDefault();
    if (e.key === 'Home') return resetHeight();
    const delta = (e.key === 'ArrowUp' ? 1 : -1) * (e.shiftKey ? 40 : 16);
    setHeight(footer.offsetHeight + delta);
    save();
  });

  expandBtn.addEventListener('click', () => {
    setHeight(q.offsetHeight >= 130 ? null : footer.offsetHeight - q.offsetHeight + 220);
    save();
  });

  // 原生文本框右下角拖动会写入内联高度。让外层随内容伸缩，仅保存用户实际调整的结果。
  let nativeSaveTimer;
  new MutationObserver(() => {
    if (!q.style.height || footer.hidden || footer.classList.contains('is-compact')) return;
    footer.style.removeProperty('height');
    footer.classList.remove('is-sized');
    view.fullHeight = footer.offsetHeight;
    clearTimeout(nativeSaveTimer);
    nativeSaveTimer = setTimeout(save, 200);
  }).observe(q, { attributes: true, attributeFilter: ['style'] });

  const observer = new ResizeObserver(syncControls);
  for (const node of [footer, q, $('#layoutBar'), footer.parentElement]) observer.observe(node);
}

(async () => {
  state.tabId = (await chrome.tabs.getCurrent())?.id ?? null;
  const saved = await chrome.storage.local.get([
    STORE_GEMINI_URL_KEY,
    STORE_KEY,
    STORE_VISIBLE_KEY,
    STORE_SINGLE_VISIBLE_KEY,
    STORE_CUSTOM_SITES_KEY,
    STORE_FORUMS_ADDED,
    STORE_JAVAGUIDE_ADDED,
    STORE_MODE_KEY,
    STORE_SWITCHER_POSITION_KEY,
    STORE_SINGLE_KEY,
    STORE_ORDER_KEY,
    STORE_LAYOUT_KEY,
    STORE_JUDGE_KEY,
    STORE_AUTO_JUDGE_KEY,
    STORE_JUDGE_ASK_KEY,
    STORE_JUDGE_COMPARE_KEY,
    STORE_SIDEBAR_COLLAPSED_KEY,
    STORE_LAYOUT_BAR_HIDDEN_KEY,
    STORE_INPUT_AREA_HIDDEN_KEY,
    STORE_INPUT_HEIGHT_KEY,
    STORE_FOOTER_VIEW_KEY,
    STORE_COL_RATIOS_KEY,
  ]);
  const ids = saved[STORE_KEY];
  const sameTabAction = await sameTabWorkspace.takeAction();
  if (sameTabAction) {
    const selection = { [STORE_MODE_KEY]: sameTabAction.type === 'multi' ? 'multi' : 'single' };
    if (sameTabAction.type === 'select') selection[STORE_SINGLE_KEY] = sameTabAction.id;
    Object.assign(saved, selection);
    await chrome.storage.local.set(selection);
  }
  state.geminiUrl = saved[STORE_GEMINI_URL_KEY] || null;

  const savedRatios = saved[STORE_COL_RATIOS_KEY];
  if (savedRatios && typeof savedRatios === 'object') {
    state.colRatios = { ...savedRatios };
  }

  state.customSites = A.setCustomSites(saved[STORE_CUSTOM_SITES_KEY]);
  const savedOrder = saved[STORE_ORDER_KEY];
  const allIds = A.allSites().map((a) => a.id);
  if (Array.isArray(savedOrder) && savedOrder.length) {
    state.order = [
      ...savedOrder.filter((id) => allIds.includes(id)),
      ...allIds.filter((id) => !savedOrder.includes(id)),
    ];
  } else {
    state.order = [...allIds];
  }
  const savedVisible = saved[STORE_VISIBLE_KEY];
  state.visibleModels = new Set(state.order.filter(id => !Array.isArray(savedVisible) || savedVisible.includes(id)));
  const savedSingleVisible = saved[STORE_SINGLE_VISIBLE_KEY];
  state.singleVisibleModels = new Set(
    Array.isArray(savedSingleVisible)
      ? state.order.filter(id => savedSingleVisible.includes(id))
      : state.visibleModels
  );
  if (!saved[STORE_FORUMS_ADDED] || !saved[STORE_JAVAGUIDE_ADDED]) {
    if (!saved[STORE_FORUMS_ADDED]) {
      state.visibleModels.add('v2ex');
      state.visibleModels.add('nodeseek');
      state.singleVisibleModels.add('v2ex');
      state.singleVisibleModels.add('nodeseek');
    }
    if (!saved[STORE_JAVAGUIDE_ADDED]) {
      state.visibleModels.add('javaguide');
      state.singleVisibleModels.add('javaguide');
    }
    await chrome.storage.local.set({
      [STORE_FORUMS_ADDED]: true, [STORE_JAVAGUIDE_ADDED]: true,
      [STORE_VISIBLE_KEY]: [...state.visibleModels],
      [STORE_SINGLE_VISIBLE_KEY]: [...state.singleVisibleModels],
    });
  }
  state.enabled = multiModelSelection(Array.isArray(ids) ? ids : ['chatgpt', 'deepseek']);
  state.mode = saved[STORE_MODE_KEY] === 'single' ? 'single' : 'multi';
  state.singleId = state.singleVisibleModels.has(saved[STORE_SINGLE_KEY])
    ? saved[STORE_SINGLE_KEY]
    : state.order.find(id => state.enabled.has(id) && state.singleVisibleModels.has(id)) ||
      visibleWorkspaceIds('single')[0] || null;
  state.sidebarCollapsed = saved[STORE_SIDEBAR_COLLAPSED_KEY] === true;

  // 恢复裁判模型与自动派发设置
  const savedJudge = saved[STORE_JUDGE_KEY];
  if (savedJudge && state.enabled.has(savedJudge) && !A.byId(savedJudge)?.manualOnly) {
    state.judgeId = savedJudge;
  } else {
    state.judgeId = null;
  }
  if (saved[STORE_AUTO_JUDGE_KEY] !== undefined) {
    state.autoJudge = Boolean(saved[STORE_AUTO_JUDGE_KEY]);
  } else {
    state.autoJudge = true;
  }
  state.judgeAnswersQuestion = Boolean(saved[STORE_JUDGE_ASK_KEY]);
  state.judgeIncludedInComparison = Boolean(
    state.judgeAnswersQuestion && saved[STORE_JUDGE_COMPARE_KEY]
  );

  // 绑定底部裁判选择器与自动派发勾选框
  const judgeSel = $('#judgeSelect');
  if (judgeSel) {
    judgeSel.addEventListener('change', (e) => {
      setJudge(e.target.value || null);
    });
  }

  const autoJudgeChk = $('#autoJudge');
  if (autoJudgeChk) {
    autoJudgeChk.checked = state.autoJudge;
    autoJudgeChk.addEventListener('change', (e) => {
      state.autoJudge = e.target.checked;
      if (!state.autoJudge) activeSynthesisToken++;
      chrome.storage.local.set({ [STORE_AUTO_JUDGE_KEY]: state.autoJudge });
    });
  }

  // 绑定布局切换按钮
  $('#btnModeGrid')?.addEventListener('click', () => setLayoutMode('grid'));
  $('#btnModeScroll')?.addEventListener('click', () => setLayoutMode('scroll'));
  $('#btnModeCol2')?.addEventListener('click', () => setLayoutMode('col-2'));
  $('#btnModeCol3')?.addEventListener('click', () => setLayoutMode('col-3'));

  // 横向画廊滚动导航
  $('#scrollLeft')?.addEventListener('click', () => {
    $('#cols')?.scrollBy({ left: -460, behavior: 'smooth' });
  });
  $('#scrollRight')?.addEventListener('click', () => {
    $('#cols')?.scrollBy({ left: 460, behavior: 'smooth' });
  });

  // 在横向画廊模式下，鼠标滚轮竖向滚动自动映射为横向滚动
  $('#cols')?.addEventListener('wheel', (e) => {
    if (state.mode === 'multi' && !state.maximized && state.layout === 'scroll' && e.deltaY && !e.shiftKey) {
      e.preventDefault();
      $('#cols').scrollLeft += e.deltaY;
    }
  }, { passive: false });

  // 侧边栏折叠与展开
  $('#btnToggleSidebar')?.addEventListener('click', () => toggleSidebar());
  $('#btnCollapseSidebar')?.addEventListener('click', () => toggleSidebar(true));

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      if (e.isComposing) return;
      e.preventDefault();
      toggleSidebar();
    }
  });

  // 侧边栏批量选择与常用预设
  $('#btnSelectAll')?.addEventListener('click', selectAllModels);
  $('#btnClearAll')?.addEventListener('click', clearAllModels);
  $('#presetDomestic')?.addEventListener('click', () => applyPreset(PRESET_DOMESTIC));
  $('#presetGlobal')?.addEventListener('click', () => applyPreset(PRESET_GLOBAL));

  await chrome.runtime.sendMessage({ type: 'ensure-framing' }).catch(() => {});

  bindWorkspace(saved[STORE_SWITCHER_POSITION_KEY]);
  buildHeader();
  buildCols();
  setJudge(state.judgeId);
  populateJudgeSelect();

  if (saved[STORE_SIDEBAR_COLLAPSED_KEY]) {
    toggleSidebar(true);
  }

  const savedLayout = saved[STORE_LAYOUT_KEY] || 'grid';
  setLayoutMode(savedLayout);
  updateCount();

  initSectionVisibility('layoutBar', STORE_LAYOUT_BAR_HIDDEN_KEY, saved);
  initFooterResize(saved);
  initSectionVisibility('inputArea', STORE_INPUT_AREA_HIDDEN_KEY, saved);
  if (sameTabAction?.type === 'settings') openModelSettings();
  if (sameTabAction?.type === 'select' && state.singleId === sameTabAction.id) {
    const site = A.byId(state.singleId);
    if (site?.singleInSameTab) sameTabWorkspace.open(site);
  }
})();
