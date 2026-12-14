const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { parseHTML } = require('linkedom');

const sidebar = fs.readFileSync(path.join(__dirname, '..', 'same-tab-sidebar.js'), 'utf8');

async function openSite(html, siteId, theme) {
  const { window, document } = parseHTML(html);
  // linkedom 不支持浏览器的 :modal 伪类。
  const query = document.querySelector.bind(document);
  document.querySelector = selector => selector === ':modal' ? null : query(selector);
  const messages = [];
  const chrome = { runtime: { async sendMessage(message) {
    messages.push(message);
    if (message.type === 'same-tab-sidebar-ready') {
      return { siteId, theme, sites: [{ id: 'chatgpt', name: 'ChatGPT', color: 'green' }] };
    }
  } } };
  vm.runInNewContext(sidebar, {
    document, window, chrome, MutationObserver: window.MutationObserver,
    location: { href: 'https://www.' + siteId + '.com/' }, scrollY: 80,
    AskManyAdapters: { modelShortcutNumber: () => 1 },
    setTimeout: (fn, ms) => setTimeout(fn, ms).unref(), clearTimeout,
  });
  await new Promise(resolve => setImmediate(resolve));
  return { document, window, messages };
}

(async () => {
  const v2ex = '<html data-site-theme="dark"><head><link data-theme-scheme="dark"></head>' +
    '<body><div id="Wrapper"></div></body></html>';
  const { document } = await openSite(v2ex, 'v2ex');
  const wrapper = document.getElementById('Wrapper');
  assert(wrapper.classList.contains('Night'));
  wrapper.classList.remove('Night');
  await new Promise(resolve => setImmediate(resolve));
  assert(wrapper.classList.contains('Night'), 'Polish initialization must respect the saved dark mode');
  const auto = await openSite(v2ex.replace('site-theme="dark"', 'site-theme="auto"'), 'v2ex');
  assert(!auto.document.getElementById('Wrapper').classList.contains('Night'));

  const ns = '<html><body class="light-layout"><div id="nsk-head">' +
    '<button class="color-theme-switcher"></button></div></body></html>';
  const page = await openSite(ns, 'nodeseek', 'dark');
  assert(page.document.body.classList.contains('dark-layout'));
  assert(!page.document.body.classList.contains('light-layout'));
  page.window.dispatchEvent(new page.window.Event('keydown'));
  assert.equal(page.messages.at(-1).theme, 'dark');
  console.log('PASS same-tab theme restoration, late initialization and automatic theme');
})().catch(error => { console.error(error); process.exitCode = 1; });
