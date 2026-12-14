(() => {
  let switching = false;
  let sites = [];
  let currentSiteId;
  let stopThemeSync;
  let host, layout, list;
  const width = 'min(216px, 34vw)';

  function element(tag, text, className) {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  }

  function button(text, action, className) {
    const node = element('button', text, className);
    node.type = 'button';
    node.addEventListener('click', event => {
      if (event.isTrusted) switchTo(action);
    });
    return node;
  }

  function remove() {
    stopThemeSync?.();
    host?.remove();
    layout?.remove();
    host = layout = list = null;
    sites = [];
    window.removeEventListener('keydown', shortcut, true);
  }

  function flowFollowsSystem() {
    try {
      return JSON.parse(localStorage.getItem('nodeSeekFlow.appearance.v1'))?.theme === 'system';
    } catch { return false; }
  }

  function syncSiteTheme(siteId, savedTheme) {
    stopThemeSync?.();
    const root = document.documentElement;
    const v2ex = siteId === 'v2ex';
    const theme = v2ex ? root.dataset.siteTheme : savedTheme;
    if (theme !== 'light' && theme !== 'dark') return;
    const wrapper = v2ex ? document.getElementById('Wrapper') : document.body;
    if (!wrapper || (v2ex && !document.querySelector('[data-theme-scheme]'))) return;
    const button = !v2ex && document.querySelector('#nsk-head .color-theme-switcher');
    if (!v2ex && !button) return;
    const dark = theme === 'dark';
    let flowSynced = false;
    function reconcile() {
      if (v2ex) {
        // Polish 在官网主题初始化之后仍可能改写 Night。以官网手动选择为准。
        if (root.dataset.siteTheme === theme) wrapper.classList.toggle('Night', dark);
        return;
      }
      if (root.dataset.flowStyle) {
        // 通过 Flow 已接管的主题按钮同步它的内部状态，避免下一次点击方向相反。
        if (!flowSynced && root.dataset.flowStyle !== theme && !flowFollowsSystem() &&
            button.getAttribute('role') === 'button' && !button.closest('a[href], form')) {
          flowSynced = true;
          button.click();
        }
        return;
      }
      document.body.classList.toggle('dark-layout', dark);
      document.body.classList.toggle('light-layout', !dark);
      button.querySelector('use')?.setAttribute('href', dark ? '#moon' : '#sun-one');
      try {
        if (!document.cookie.split(';').some(part => part.trim() === 'colorscheme=' + theme)) {
          document.cookie = `colorscheme=${theme}; path=/; max-age=31536000; SameSite=Lax; Secure`;
        }
      } catch { /* 禁用 Cookie 时仍可从工作台的标签页会话恢复。 */ }
    }
    // 只在初始化期间校正。用户一旦操作主题控件，就由站点处理新的选择。
    const observer = new MutationObserver(reconcile);
    const stop = () => {
      observer.disconnect();
      clearTimeout(timer);
      window.removeEventListener('click', onThemeInput, true);
      window.removeEventListener('keydown', onThemeInput, true);
    };
    function onThemeInput(event) {
      if (event.isTrusted && event.target.closest?.('.theme-menu-item, .light-toggle, .color-theme-switcher')) stop();
    }
    const timer = setTimeout(stop, 3000);
    stopThemeSync = stop;
    window.addEventListener('click', onThemeInput, true);
    window.addEventListener('keydown', onThemeInput, true);
    observer.observe(wrapper, { attributes: true, attributeFilter: ['class'] });
    if (button) {
      observer.observe(root, { attributes: true, attributeFilter: ['data-flow-style'] });
      observer.observe(button, { attributes: true, attributeFilter: ['role'] });
    }
    reconcile();
  }

  function nodeSeekTheme() {
    if (currentSiteId !== 'nodeseek' || !document.querySelector('#nsk-head .color-theme-switcher')) return;
    const flowStyle = document.documentElement.dataset.flowStyle;
    if (flowStyle) return flowFollowsSystem() ? undefined : flowStyle;
    if (document.body.classList.contains('dark-layout')) return 'dark';
    if (document.body.classList.contains('light-layout')) return 'light';
  }

  function shortcut(event) {
    const number = globalThis.AskManyAdapters?.modelShortcutNumber(event);
    const site = sites[number - 1];
    if (!site || document.querySelector(':modal')) return;
    event.preventDefault();
    event.stopPropagation();
    switchTo({ type: 'select', id: site.id });
  }

  function mount() {
    host = element('askmany-site-sidebar');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = element('style');
    style.textContent = `
      :host { all: initial !important; position: fixed !important; inset: 0 auto 0 0 !important;
        width: ${width} !important; display: block !important; z-index: 2147483640 !important; }
      * { box-sizing: border-box; }
      nav { height: 100%; display: flex; flex-direction: column; gap: 14px; padding: 16px 14px;
        background: #0f172a; color: #f8fafc; font: 14px/1.4 system-ui,sans-serif; color-scheme: dark; }
      header { display: flex; align-items: center; gap: 9px; padding: 4px 4px 14px;
        border-bottom: 1px solid #ffffff17; }
      .logo { display: grid; place-items: center; width: 32px; height: 32px; border-radius: 9px;
        background: #535bd6; color: white; font-size: 23px; }
      strong { font-size: 17px; } small { display: block; color: #94a3b8; }
      button { cursor: pointer; color: inherit; font: inherit; border: 0; background: none; }
      button:focus-visible { outline: 2px solid #a5b4fc; outline-offset: -2px; }
      .modes { display: flex; padding: 4px; background: #090f1a; border-radius: 10px; }
      .modes > * { flex: 1; text-align: center; padding: 6px; border-radius: 6px; font-size: 13px; }
      .single { background: #555ed8; } .heading { display: flex; align-items: center; justify-content: space-between; }
      .heading, .heading button { color: #b9c5d7; font-size: 12px; }
      .sites { display: flex; flex-direction: column; gap: 6px; overflow: auto; scrollbar-width: thin; }
      .item { display: flex; align-items: center; gap: 6px; text-align: left; border-radius: 10px;
        border: 1px solid transparent; padding: 7px 9px; min-height: 40px; background: #ffffff0d; }
      .item:hover { background: #ffffff19; } .item[aria-current] { background: #25344d; border-color: #40536e; }
      .badge { min-width: 28px; border-radius: 5px; padding: 3px; text-align: center;
        background: #ffffff0c; font: bold 10px/1.5 system-ui; }
      .name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
      kbd { margin-left: auto; font: 11px system-ui; color: #adbed4; white-space: nowrap; }
      @media (max-width: 650px) { nav { padding: 10px 6px; } kbd, .badge { display: none; } }
    `;
    const nav = element('nav');
    nav.setAttribute('aria-label', '同问 AI 单问导航');
    const brand = element('header');
    const name = element('div');
    name.append(element('strong', '同问 AI'), element('small', '多模型工作台'));
    const logo = element('span', '', 'logo');
    const bolt = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    bolt.setAttribute('viewBox', '0 0 24 24');
    bolt.setAttribute('width', '18'); bolt.setAttribute('height', '18');
    const path = document.createElementNS(bolt.namespaceURI, 'path');
    path.setAttribute('d', 'M13 10V3L4 14h7v7l9-11h-7z');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', 'currentColor');
    path.setAttribute('stroke-width', '2');
    bolt.append(path);
    logo.append(bolt);
    brand.append(logo, name);
    const modes = element('div', '', 'modes');
    modes.append(element('span', '单问', 'single'), button('多问', { type: 'multi' }));
    const heading = element('div', '单问网页', 'heading');
    heading.append(button('配置/新增', { type: 'settings' }));
    list = element('div', '', 'sites');
    nav.append(brand, modes, heading, list);
    shadow.append(style, nav);
    // 只在已配对的文档中为导航留出宽度，关闭时一起撤销。
    layout = element('style');
    layout.textContent = `html:root { margin-left: ${width} !important; }`;
    document.documentElement.append(layout, host);
    window.addEventListener('keydown', shortcut, true);
  }

  function render(models, siteId) {
    if (!models.length) { remove(); return; }
    if (!host) mount();
    sites = models;
    currentSiteId = siteId;
    list.replaceChildren(...sites.map(site => {
      const row = button('', { type: 'select', id: site.id }, 'item');
      const badge = element('span', site.badge, 'badge');
      badge.style.color = site.color;
      row.title = [site.name, site.shortcut].filter(Boolean).join(' · ');
      row.append(badge, element('span', site.name, 'name'), element('kbd', site.shortcut));
      if (site.id === siteId) row.setAttribute('aria-current', 'page');
      return row;
    }));
  }

  async function switchTo(action) {
    if (switching || (action.type === 'select' && action.id === currentSiteId)) return;
    switching = true;
    try {
      await chrome.runtime.sendMessage({
        type: 'same-tab-return', action, url: location.href, y: scrollY, theme: nodeSeekTheme(),
      });
    } finally {
      switching = false;
    }
  }

  async function announce() {
    const result = await chrome.runtime.sendMessage({ type: 'same-tab-sidebar-ready' }).catch(() => null);
    render(result?.sites || [], result?.siteId);
    if (sites.length) syncSiteTheme(result.siteId, result.theme);
    if (result?.url === location.href && Number.isFinite(result.y)) {
      // 等布局和主题资源加载后再恢复，避免帖子自带的回复锚点覆盖阅读位置。
      if (document.readyState !== 'complete') {
        await new Promise(resolve => window.addEventListener('load', resolve, { once: true }));
      }
      requestAnimationFrame(() => scrollTo({ top: result.y, behavior: 'instant' }));
    }
  }
  window.addEventListener('pageshow', event => { if (event.persisted) announce(); });
  announce();
})();
