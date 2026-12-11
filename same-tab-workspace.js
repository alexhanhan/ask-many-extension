// 会话记录按 Chrome 标签 ID 隔离，工作台和官网可在同一个标签中轮流加载。
const sameTabWorkspace = (() => {
  const sessionKey = () => 'askmany:same-tab:' + state.tabId;

  async function open(site) {
    const key = sessionKey();
    const stillSelected = () => state.mode === 'single' && state.singleId === site.id;
    try {
      const record = (await chrome.storage.session.get(key))[key];
      if (!stillSelected()) return;
      const sites = visibleWorkspaceIds('single').map((id, index) => {
        const entry = A.byId(id);
        const badge = modelBadge(entry);
        return { id, name: entry.name, badge: badge.textContent, color: badge.style.color, shortcut: modelShortcutLabel(index) };
      });
      const bookmarks = record?.bookmarks || {};
      const bookmark = bookmarks[site.id];
      await chrome.storage.session.set({ [key]: { sites, bookmarks, restoreSiteId: bookmark ? site.id : null } });
      if (stillSelected()) location.assign(bookmark?.url || site.url);
    } catch (error) {
      const detail = document.getElementById(site.id + '-open-status');
      if (detail) detail.textContent = site.name + ' 打开失败：' + error.message;
    }
  }

  async function takeAction() {
    const key = sessionKey();
    const record = (await chrome.storage.session.get(key))[key];
    if (!record?.action) return null;
    const { action, ...session } = record;
    await chrome.storage.session.set({ [key]: session });
    return action;
  }

  function showPlaceholder(main, site, visible) {
    const id = site.id + '-single-view';
    let col = document.getElementById(id);
    if (!col && visible) {
      col = el('section', { id, className: 'col' });
      const view = el('div', { className: 'external-tab-view' });
      const button = el('button', { type: 'button', className: 'primary', textContent: '前往 ' + site.name });
      button.onclick = () => open(site);
      view.append(el('strong', { textContent: site.name }),
        el('span', { id: site.id + '-open-status', textContent: '在当前标签页打开官网，使用左侧单问栏切换网页。' }), button);
      col.append(view);
      main.append(col);
    }
    col?.classList.toggle('col-closed', !visible);
  }
  return { open, takeAction, showPlaceholder };
})();
