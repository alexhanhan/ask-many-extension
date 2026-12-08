let pendingNativeOpen = Promise.resolve();
const lastExternalTabs = new Map();

function switchSinglePage(id) {
  if (!state.visibleModels.has(id)) return;
  state.singleId = id;
  if (state.maximized) state.maximized = id;
  chrome.storage.local.set({ [STORE_SINGLE_KEY]: id });
  buildCols();
  const site = A.byId(id);
  if (site.externalTabPattern) return openNativeSite(site);
}

function matchesExternalSite(site, tab) {
  try {
    const url = new URL(tab.pendingUrl || tab.url);
    return url.protocol === 'https:' && site.host.test(url.hostname);
  } catch { return false; }
}

async function findExternalTab(site, panel) {
  const lastId = lastExternalTabs.get(site.id);
  if (lastId != null) {
    const previous = await chrome.tabs.get(lastId).catch(() => null);
    if (previous && previous.incognito === panel.incognito && matchesExternalSite(site, previous)) return previous;
    lastExternalTabs.delete(site.id);
  }
  const tabs = await chrome.tabs.query({ url: site.externalTabPattern });
  const available = tabs.filter(tab => tab.incognito === panel.incognito && matchesExternalSite(site, tab))
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return available.find(tab => tab.windowId === panel.windowId) || available[0];
}

function openNativeSite(site) {
  const single = state.mode === 'single';
  const stillSelected = () => !single || (state.mode === 'single' && state.singleId === site.id);
  pendingNativeOpen = pendingNativeOpen.then(async () => {
    const panel = await chrome.tabs.getCurrent();
    if (!stillSelected()) return;
    const owned = sessionStorage.getItem('askmany:owned_split');
    if (owned !== null) {
      if (String(panel.splitViewId) === owned && chrome.tabs.unsplit) await chrome.tabs.unsplit(panel.splitViewId);
      sessionStorage.removeItem('askmany:owned_split');
    }
    const existing = await findExternalTab(site, panel);
    if (!stillSelected()) return;
    const tab = existing ? await chrome.tabs.update(existing.id, { active: true }) :
      await chrome.tabs.create({ windowId: panel.windowId, url: site.url, active: true });
    lastExternalTabs.set(site.id, tab.id);
    await chrome.windows.update(tab.windowId, { focused: true });
    const button = document.getElementById('open-tab-' + site.id);
    if (button) button.dataset.open = 'true';
    paintDots();
  }).catch(error => {
    const detail = document.getElementById('native-detail-' + site.id);
    if (detail) detail.textContent = '打开失败，请重试。' + error.message;
  });
  return pendingNativeOpen;
}

function makeExternalTabView(site) {
  const view = el('div', { className: 'external-tab-view' });
  const detail = el('span', { id: 'native-detail-' + site.id, textContent: '在 ' + site.name + ' 标签页中使用完整官网。' });
  detail.setAttribute('role', 'status');
  const action = el('button', { id: 'open-tab-' + site.id, type: 'button', className: 'primary', textContent: '前往 ' + site.name });
  action.onclick = () => openNativeSite(site);
  view.append(el('strong', { textContent: site.name }), detail, action);
  return view;
}

async function refreshExternalStatus() {
  if (document.hidden) return;
  const panel = await chrome.tabs.getCurrent();
  if (!panel) return;
  await Promise.all(A.ADAPTERS.filter(site => site.externalTabPattern).map(async site => {
    const action = document.getElementById('open-tab-' + site.id);
    if (action) action.dataset.open = String(Boolean(await findExternalTab(site, panel)));
  }));
  paintDots();
}

function setWorkspaceMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  state.maximized = null;
  if (mode === 'single') stopMultiWork();
  chrome.storage.local.set({ [STORE_MODE_KEY]: mode });
  buildHeader();
  buildCols();
}

function setSwitcherOpen(open) {
  $('#switchMenu').hidden = !open;
  $('#switchTrigger').setAttribute('aria-expanded', String(open));
}

function updateWorkspaceChrome() {
  const single = state.mode === 'single';
  document.body.classList.toggle('single-mode', single);
  document.body.classList.toggle('page-focus', Boolean(state.maximized));
  $('#singleMode').setAttribute('aria-pressed', String(single));
  $('#multiMode').setAttribute('aria-pressed', String(!single));
  $('#sidebar').classList.toggle('collapsed', !single && state.sidebarCollapsed);
  $('#pageSwitcher').hidden = !state.maximized;
  $('#emptyWorkspace').hidden = state.visibleModels.size !== 0;
  $('#focusWorkspace').disabled = single ? !state.singleId : !state.enabled.size;
  if (single) {
    for (const id of state.visibleModels) {
      const item = document.getElementById('item-' + id);
      if (!item) continue;
      item.classList.toggle('active', id === state.singleId);
      item.setAttribute('aria-pressed', String(id === state.singleId));
    }
  }
  const list = $('#switchList');
  list.replaceChildren();
  if (!state.maximized) {
    setSwitcherOpen(false);
    return;
  }
  for (const id of state.order) {
    if (!state.visibleModels.has(id)) continue;
    if (!single && !state.enabled.has(id)) continue;
    const site = A.byId(id);
    const button = el('button', { type: 'button' });
    button.setAttribute('aria-current', String(id === state.maximized));
    button.append(modelBadge(site), site.name);
    button.onclick = () => {
      if (single) switchSinglePage(id);
      else {
        if (state.maximized !== id) toggleMaximize(id);
        const external = document.getElementById('open-tab-' + id);
        if (external) external.click();
      }
      setSwitcherOpen(false);
      $('#switchTrigger').focus();
    };
    list.append(button);
  }
}

function openModelSettings() {
  const dialog = $('#modelSettings');
  const draft = new Set(state.visibleModels);
  const search = $('#modelSearch');
  search.value = '';
  function render() {
    const query = search.value.trim().toLowerCase();
    const shown = $('#shownModels'), hidden = $('#hiddenModels');
    shown.replaceChildren();
    hidden.replaceChildren();
    $('#shownCount').textContent = draft.size;
    $('#hiddenCount').textContent = state.order.length - draft.size;
    for (const id of state.order) {
      const site = A.byId(id);
      const host = new URL(site.url).hostname;
      if (!(site.name + ' ' + host).toLowerCase().includes(query)) continue;
      const on = draft.has(id);
      const button = el('button', { className: 'model-picker', type: 'button', id: 'pick-' + id });
      button.setAttribute('role', 'switch');
      button.setAttribute('aria-label', site.name);
      button.setAttribute('aria-checked', String(on));
      const name = el('span', { textContent: site.name });
      name.append(el('small', { textContent: host }));
      button.append(modelBadge(site), name, el('span', { className: 'toggle' }));
      button.onclick = () => {
        if (on) draft.delete(id);
        else draft.add(id);
        render();
        document.getElementById('pick-' + id).focus({ preventScroll: true });
      };
      (on ? shown : hidden).append(button);
    }
    for (const group of [shown, hidden]) {
      if (!group.children.length) group.append(el('p', { textContent: query ? '没有匹配的模型' : '暂无模型' }));
    }
  }
  search.oninput = render;
  $('#saveModels').onclick = () => {
    state.visibleModels = draft;
    state.enabled = new Set([...state.enabled].filter(id => draft.has(id)));
    if (!draft.has(state.singleId)) state.singleId = state.order.find(id => draft.has(id)) || null;
    if (!draft.has(state.maximized)) state.maximized = null;
    chrome.storage.local.set({
      [STORE_VISIBLE_KEY]: [...draft], [STORE_KEY]: [...state.enabled], [STORE_SINGLE_KEY]: state.singleId,
    });
    dialog.close();
    buildHeader();
    buildCols();
  };
  render();
  dialog.showModal();
  search.focus();
}

function bindWorkspace() {
  document.addEventListener('visibilitychange', refreshExternalStatus);
  $('#singleMode').onclick = () => setWorkspaceMode('single');
  $('#multiMode').onclick = () => setWorkspaceMode('multi');
  $('#manageModels').onclick = $('#manageEmpty').onclick = openModelSettings;
  $('#focusWorkspace').onclick = () => {
    const id = state.mode === 'single' ? state.singleId : state.order.find(id => state.enabled.has(id));
    if (id) {
      toggleMaximize(id);
      const site = A.byId(id);
      if (state.maximized && site.externalTabPattern) openNativeSite(site);
    }
  };
  const switcher = $('#pageSwitcher');
  switcher.onpointerenter = () => setSwitcherOpen(true);
  switcher.onpointerleave = () => setSwitcherOpen(false);
  switcher.onfocusout = event => {
    if (!switcher.contains(event.relatedTarget)) setSwitcherOpen(false);
  };
  $('#switchTrigger').onclick = () => setSwitcherOpen(true);
  $('#leaveFocus').onclick = () => toggleMaximize(state.maximized);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && state.maximized) {
      event.preventDefault();
      toggleMaximize(state.maximized);
    }
  });
}
