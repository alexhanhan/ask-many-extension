// 会话记录按 Chrome 标签 ID 隔离，工作台和官网可在同一个标签中轮流加载。
const v2exWorkspace = (() => {
  const sessionKey = () => 'askmany:v2ex:' + state.tabId;

  async function open() {
    const key = sessionKey();
    try {
      const record = (await chrome.storage.session.get(key))[key];
      const sites = visibleWorkspaceIds('single').map((id, index) => {
        const site = A.byId(id);
        const badge = modelBadge(site);
        return { id, name: site.name, badge: badge.textContent, color: badge.style.color, shortcut: modelShortcutLabel(index) };
      });
      const url = record?.url || A.byId('v2ex').url;
      await chrome.storage.session.set({ [key]: { sites, url, y: record?.y || 0, restore: true } });
      if (state.mode === 'single' && state.singleId === 'v2ex') location.assign(url);
    } catch (error) {
      const detail = document.getElementById('v2ex-open-status');
      if (detail) detail.textContent = 'V2EX 打开失败：' + error.message;
    }
  }

  async function takeAction() {
    const key = sessionKey();
    const record = (await chrome.storage.session.get(key))[key];
    if (!record?.action) return null;
    const { action, ...bookmark } = record;
    await chrome.storage.session.set({ [key]: bookmark });
    return action;
  }

  function showPlaceholder(main, visible) {
    let col = document.getElementById('v2ex-single-view');
    if (!col && visible) {
      col = el('section', { id: 'v2ex-single-view', className: 'col' });
      const view = el('div', { className: 'external-tab-view' });
      const button = el('button', { type: 'button', className: 'primary', textContent: '前往 V2EX' });
      button.onclick = open;
      view.append(el('strong', { textContent: 'V2EX' }),
        el('span', { id: 'v2ex-open-status', textContent: '在当前标签页打开官网，使用左侧单问栏切换模型。' }), button);
      col.append(view);
      main.append(col);
    }
    col?.classList.toggle('col-closed', !visible);
  }
  return { open, takeAction, showPlaceholder };
})();
