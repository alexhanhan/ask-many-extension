let pendingNativeOpen = Promise.resolve();
const lastExternalTabs = new Map();

function switchSinglePage(id) {
  if (!visibleSetForMode('single').has(id)) return;
  state.singleId = id;
  if (state.maximized) state.maximized = id;
  chrome.storage.local.set({ [STORE_SINGLE_KEY]: id });
  buildCols();
  const site = A.byId(id);
  if (site?.singleInSameTab) return sameTabWorkspace.open(site);
  if (site?.externalTabPattern) return openNativeSite(site);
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
  await Promise.all(A.allSites().filter(site => site.externalTabPattern).map(async site => {
    const action = document.getElementById('open-tab-' + site.id);
    if (action) action.dataset.open = String(Boolean(await findExternalTab(site, panel)));
  }));
  paintDots();
}

function setWorkspaceMode(mode) {
  if (state.mode === mode) return;
  state.mode = mode;
  state.maximized = null;
  if (mode === 'single') {
    stopMultiWork();
    if (typeof visibleSetForMode === 'function' && !visibleSetForMode('single').has(state.singleId)) {
      state.singleId = visibleWorkspaceIds('single')[0] || null;
    }
  }
  chrome.storage.local.set({ [STORE_MODE_KEY]: mode });
  buildHeader();
  buildCols();
  const site = A.byId(state.singleId);
  if (mode === 'single' && site?.singleInSameTab) sameTabWorkspace.open(site);
}

function setSwitcherOpen(open) {
  const menu = $('#switchMenu');
  const trigger = $('#switchTrigger');
  menu.hidden = !open;
  trigger.setAttribute('aria-expanded', String(open));
  if (!open) return;

  const rect = trigger.getBoundingClientRect();
  const below = window.innerHeight - rect.bottom;
  const opensAbove = rect.top > below;
  menu.style.top = opensAbove ? 'auto' : '100%';
  menu.style.bottom = opensAbove ? '100%' : 'auto';
  menu.style.setProperty('--menu-space', (opensAbove ? rect.top : below) + 'px');
  menu.style.left = Math.min(0, window.innerWidth - rect.left - menu.offsetWidth) + 'px';
}

function bindPageSwitcher(savedPosition) {
  const switcher = $('#pageSwitcher');
  const trigger = $('#switchTrigger');
  let tracking = false;
  let suppressClick = false;
  function place(x, y) {
    switcher.style.setProperty('--switch-x', x + 'px');
    switcher.style.setProperty('--switch-y', y + 'px');
  }
  if (Number.isFinite(savedPosition?.x) && Number.isFinite(savedPosition?.y)) {
    place(savedPosition.x, savedPosition.y);
  }

  trigger.onpointerdown = event => {
    if (!event.isPrimary || event.button !== 0 || tracking) return;
    const { left, top } = trigger.getBoundingClientRect();
    tracking = true;
    suppressClick = false;
    trigger.focus({ preventScroll: true });
    startPointerDrag(event, {
      bodyClass: 'is-moving-switcher',
      onMove(move) {
        const dx = move.clientX - event.clientX;
        const dy = move.clientY - event.clientY;
        if (!suppressClick) {
          if (Math.hypot(dx, dy) < 5) return;
          suppressClick = true;
          setSwitcherOpen(false);
        }
        place(left + dx, top + dy);
      },
      onEnd(end) {
        tracking = false;
        if (!suppressClick && end.type === 'pointerup' && end.pointerType === 'touch') {
          setSwitcherOpen(true);
        }
        if (!suppressClick || switcher.hidden) return;
        const { left: x, top: y } = trigger.getBoundingClientRect();
        place(x, y);
        chrome.storage.local.set({ [STORE_SWITCHER_POSITION_KEY]: { x, y } });
      },
    });
  };
  trigger.onclick = event => {
    if (!suppressClick || event.detail === 0) setSwitcherOpen(true);
  };
  switcher.onpointerenter = event => {
    if (!tracking && event.pointerType === 'mouse') setSwitcherOpen(true);
  };
  switcher.onpointerleave = event => {
    if (event.pointerType === 'mouse') setSwitcherOpen(false);
  };
  switcher.onfocusout = event => {
    if (!switcher.contains(event.relatedTarget)) setSwitcherOpen(false);
  };
  window.addEventListener('resize', () => {
    if (!$('#switchMenu').hidden) setSwitcherOpen(true);
  });
}

function visibleSetForMode(mode = state.mode) {
  return mode === 'single' ? state.singleVisibleModels : state.visibleModels;
}

function workspaceModelIds(mode = state.mode) {
  return state.order.filter(id => mode === 'single' || !A.byId(id)?.singleOnly);
}

function visibleWorkspaceIds(mode = state.mode) {
  const visible = visibleSetForMode(mode);
  return workspaceModelIds(mode).filter(id => visible.has(id));
}

function switchableModelIds() {
  return visibleWorkspaceIds().filter(id => state.mode === 'single' || state.enabled.has(id));
}

function activateModel(id) {
  if (state.mode === 'single') switchSinglePage(id);
  else {
    if (state.maximized !== id) toggleMaximize(id);
    document.getElementById('open-tab-' + id)?.click();
  }
  setSwitcherOpen(false);
  const control = state.maximized ? $('#switchTrigger') : document.getElementById('item-' + id);
  control?.focus({ preventScroll: true });
}

function switchModelByNumber(number) {
  if (!Number.isInteger(number) || number < 1 || number > 20 || document.querySelector(':modal')) return false;
  const id = switchableModelIds()[number - 1];
  if (!id) return false;
  activateModel(id);
  return true;
}

function modelShortcutLabel(index) {
  if (index >= 20) return '';
  return (index < 10 ? 'Alt+' : 'Alt+Shift+') + (index + 1) % 10;
}

function updateWorkspaceChrome() {
  const single = state.mode === 'single';
  document.body.classList.toggle('single-mode', single);
  document.body.classList.toggle('page-focus', Boolean(state.maximized));
  $('#singleMode').setAttribute('aria-pressed', String(single));
  $('#multiMode').setAttribute('aria-pressed', String(!single));
  $('#sidebar').classList.toggle('collapsed', !single && state.sidebarCollapsed);
  const sidebarTitle = $('#sidebarTitle');
  if (sidebarTitle) sidebarTitle.textContent = single ? '单问网页' : '参与模型';
  const manageBtn = $('#manageModels');
  if (manageBtn) {
    manageBtn.textContent = single ? '配置/新增' : '管理';
    manageBtn.title = single ? '配置单问嵌入网页与新增自定义链接' : '管理多问参与模型';
  }
  $('#pageSwitcher').hidden = !state.maximized;
  $('#emptyWorkspace').hidden = visibleWorkspaceIds().length !== 0;
  $('#focusWorkspace').disabled = single ? !state.singleId : !state.enabled.size;
  const ids = switchableModelIds();
  if (single) {
    for (const [index, id] of ids.entries()) {
      const item = document.getElementById('item-' + id);
      if (!item) continue;
      item.classList.toggle('active', id === state.singleId);
      item.setAttribute('aria-pressed', String(id === state.singleId));
      item.title = modelShortcutLabel(index);
      item.setAttribute('aria-keyshortcuts', item.title);
      item.querySelector('kbd').textContent = item.title;
    }
  }
  const list = $('#switchList');
  list.replaceChildren();
  if (!state.maximized) {
    setSwitcherOpen(false);
    return;
  }
  for (const [index, id] of ids.entries()) {
    const site = A.byId(id);
    const button = el('button', { type: 'button' });
    button.setAttribute('aria-current', String(id === state.maximized));
    button.append(modelBadge(site), site.name);
    const shortcut = modelShortcutLabel(index);
    if (shortcut) {
      button.setAttribute('aria-keyshortcuts', shortcut);
      button.append(el('kbd', { textContent: shortcut }));
    }
    button.onclick = () => activateModel(id);
    list.append(button);
  }
}

function openModelSettings() {
  const dialog = $('#modelSettings');
  const single = state.mode === 'single';
  let draftCustomSites = state.customSites.map(s => ({ ...s }));
  let draftOrder = [...state.order];
  const draft = new Set(visibleSetForMode());
  const search = $('#modelSearch');
  const creator = $('#customSiteCreator');
  const nameInput = $('#customSiteName');
  const urlInput = $('#customSiteUrl');
  const addBtn = $('#addCustomSite');
  const errorEl = $('#customSiteError');

  search.value = '';
  if (nameInput) nameInput.value = '';
  if (urlInput) urlInput.value = '';
  if (errorEl) {
    errorEl.textContent = '';
    errorEl.hidden = true;
  }

  $('#modelSettingsTitle').textContent = single ? '配置单问嵌入网页' : '管理参与模型';
  $('#modelSettingsDesc').textContent = single
    ? '勾选要在「单问」左侧栏显示的网页，或新增自定义嵌入链接（自动解除嵌入限制）。'
    : '选择要在工作台左侧显示的模型。';
  search.placeholder = single ? '搜索网页名称或网址' : '搜索模型名称';
  if (creator) creator.hidden = !single;

  const resolveDraftSite = (id) => draftCustomSites.find(s => s.id === id) || A.byId(id);
  const draftIds = () => draftOrder.filter(id => single || !resolveDraftSite(id)?.singleOnly);

  function setCreatorError(message) {
    if (!errorEl) return;
    errorEl.textContent = message || '';
    errorEl.hidden = !message;
  }

  function addCustomSiteFromInputs() {
    setCreatorError('');
    try {
      const parsed = A.parseCustomUrl(urlInput.value);
      const name = nameInput.value.trim() || parsed.defaultName;
      const id = 'custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const site = A.normalizeCustomSite({ id, name, url: parsed.url });
      if (!site) throw new Error('创建网页配置失败');
      draftCustomSites.push(site);
      draftOrder.push(site.id);
      draft.add(site.id);
      nameInput.value = '';
      urlInput.value = '';
      render();
      document.getElementById('pick-' + site.id)?.scrollIntoView({ block: 'nearest' });
      urlInput.focus();
    } catch (error) {
      setCreatorError(error.message);
      urlInput.focus();
    }
  }

  if (addBtn) addBtn.onclick = addCustomSiteFromInputs;
  for (const input of [nameInput, urlInput]) {
    if (!input) continue;
    input.onkeydown = (event) => {
      if (event.key === 'Enter' && !event.isComposing) {
        event.preventDefault();
        addCustomSiteFromInputs();
      }
    };
  }

  function render() {
    const query = search.value.trim().toLowerCase();
    const shown = $('#shownModels'), hidden = $('#hiddenModels');
    shown.replaceChildren();
    hidden.replaceChildren();
    const ids = draftIds();
    const shownCount = ids.filter(id => draft.has(id)).length;
    $('#shownCount').textContent = shownCount;
    $('#hiddenCount').textContent = ids.length - shownCount;
    for (const id of ids) {
      const site = resolveDraftSite(id);
      if (!site) continue;
      const host = site.hostname || new URL(site.url).hostname;
      if (!(site.name + ' ' + host + ' ' + site.url).toLowerCase().includes(query)) continue;
      const on = draft.has(id);
      const row = el('div', { className: 'model-picker-row' });
      const button = el('button', { className: 'model-picker', type: 'button', id: 'pick-' + id });
      button.setAttribute('role', 'switch');
      button.setAttribute('aria-label', site.name);
      button.setAttribute('aria-checked', String(on));
      const name = el('span', { textContent: site.name });
      name.append(el('small', { textContent: site.isCustom ? site.url : host }));
      button.append(modelBadge(site), name, el('span', { className: 'toggle' }));
      button.onclick = () => {
        if (on) draft.delete(id);
        else draft.add(id);
        render();
        document.getElementById('pick-' + id)?.focus({ preventScroll: true });
      };
      row.append(button);
      if (single && site.isCustom) {
        const delBtn = el('button', {
          className: 'model-delete',
          type: 'button',
          textContent: '×',
          title: '删除 ' + site.name,
        });
        delBtn.setAttribute('aria-label', '删除 ' + site.name);
        delBtn.onclick = () => {
          draftCustomSites = draftCustomSites.filter(item => item.id !== id);
          draftOrder = draftOrder.filter(itemId => itemId !== id);
          draft.delete(id);
          render();
        };
        row.append(delBtn);
      }
      (on ? shown : hidden).append(row);
    }
    for (const group of [shown, hidden]) {
      if (!group.children.length) group.append(el('p', { textContent: query ? '没有匹配的网页' : '暂无项目' }));
    }
  }
  search.oninput = render;
  $('#saveModels').onclick = async () => {
    const previousCustomIds = new Set(state.customSites.map(s => s.id));
    state.customSites = A.setCustomSites(draftCustomSites);
    const activeCustomIds = new Set(state.customSites.map(s => s.id));
    for (const oldId of previousCustomIds) {
      if (activeCustomIds.has(oldId)) continue;
      document.getElementById('col-' + oldId)?.remove();
      clearTimeout(frameLoadTimers.get(oldId));
      frameLoadTimers.delete(oldId);
      state.frames.delete(oldId);
      state.loadedFrames.delete(oldId);
      state.lockedSites.delete(oldId);
      delete state.colRatios[oldId];
    }
    state.order = draftOrder.filter(id => Boolean(A.byId(id)));

    if (single) {
      state.singleVisibleModels = draft;
      if (!draft.has(state.singleId)) state.singleId = state.order.find(id => draft.has(id)) || null;
      if (state.maximized && !draft.has(state.maximized)) state.maximized = null;
    } else {
      state.visibleModels = draft;
      state.enabled = multiModelSelection(state.enabled);
      if (state.judgeId && !state.enabled.has(state.judgeId)) setJudge(null);
      if (state.maximized && !draft.has(state.maximized)) state.maximized = null;
    }

    const serializedCustom = state.customSites.map(({ id, name, url }) => ({ id, name, url }));
    await chrome.storage.local.set({
      [STORE_CUSTOM_SITES_KEY]: serializedCustom,
      [STORE_SINGLE_VISIBLE_KEY]: [...state.singleVisibleModels],
      [STORE_VISIBLE_KEY]: [...state.visibleModels],
      [STORE_KEY]: [...state.enabled],
      [STORE_SINGLE_KEY]: state.singleId,
      [STORE_ORDER_KEY]: state.order,
    });
    await chrome.runtime.sendMessage({ type: 'sync-custom-sites' }).catch(() => {});
    dialog.close();
    buildHeader();
    buildCols();
  };
  render();
  dialog.showModal();
  if (single && urlInput) urlInput.focus();
  else search.focus();
}

function bindWorkspace(switcherPosition) {
  document.addEventListener('visibilitychange', refreshExternalStatus);
  $('#singleMode').onclick = () => setWorkspaceMode('single');
  $('#multiMode').onclick = () => setWorkspaceMode('multi');
  $('#manageModels').onclick = $('#manageEmpty').onclick = openModelSettings;
  $('#focusWorkspace').onclick = () => {
    const id = state.mode === 'single' ? state.singleId : state.order.find(id => state.enabled.has(id));
    if (id) {
      toggleMaximize(id);
      const site = A.byId(id);
      if (state.maximized && state.mode === 'single' && site.singleInSameTab) sameTabWorkspace.open(site);
      if (state.maximized && site.externalTabPattern) openNativeSite(site);
    }
  };
  bindPageSwitcher(switcherPosition);
  $('#leaveFocus').onclick = () => toggleMaximize(state.maximized);
  window.addEventListener('keydown', event => {
    const number = A.modelShortcutNumber(event);
    if (number && switchModelByNumber(number)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
  window.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !event.isComposing && state.maximized) {
      event.preventDefault();
      toggleMaximize(state.maximized);
    }
  });
}
