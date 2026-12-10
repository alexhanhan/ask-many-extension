const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');

// 1. Validate adapters.js custom site helpers
const adaptersCtx = vm.createContext({ globalThis: {}, URL });
vm.runInContext(read('adapters.js'), adaptersCtx);
const A = adaptersCtx.globalThis.AskManyAdapters;

const plain = (v) => JSON.parse(JSON.stringify(v));

assert.deepEqual(plain(A.parseCustomUrl('linux.do')), {
  url: 'https://linux.do/',
  hostname: 'linux.do',
  defaultName: 'linux.do',
});
assert.deepEqual(plain(A.parseCustomUrl('www.github.com/trending')), {
  url: 'https://www.github.com/trending',
  hostname: 'www.github.com',
  defaultName: 'github.com',
});
assert.deepEqual(plain(A.parseCustomUrl('localhost:3000/app')), {
  url: 'http://localhost:3000/app',
  hostname: 'localhost',
  defaultName: 'localhost',
});
assert.deepEqual(plain(A.parseCustomUrl('http://127.0.0.1:8080')), {
  url: 'http://127.0.0.1:8080/',
  hostname: '127.0.0.1',
  defaultName: '127.0.0.1',
});
for (const bad of ['', '   ', 'javascript:alert(1)', 'data:text/html,hi', 'file:///C:/a']) {
  assert.throws(() => A.parseCustomUrl(bad), /链接/);
}
console.log('PASS parseCustomUrl handles domains, localhost, IPs, and rejects unsafe schemes');

const customList = [
  { id: 'custom_linuxdo', name: 'Linux.do', url: 'https://linux.do/' },
  { id: 'custom_v2ex_hot', name: 'V2EX 节点', url: 'https://www.v2ex.com/go/create' },
  { id: 'custom_local', name: '', url: 'localhost:5173' },
  { id: 'v2ex', name: 'Collision', url: 'https://example.com/' }, // built-in id collision ignored
];
const registered = A.setCustomSites(customList);
assert.equal(registered.length, 3);
assert.equal(registered[2].name, 'localhost');
assert.equal(A.byId('custom_linuxdo').singleOnly, true);
assert.equal(A.byId('custom_linuxdo').manualOnly, true);
assert.equal(A.byId('custom_linuxdo').isCustom, true);
assert.equal(A.bySite('linux.do').id, 'custom_linuxdo');
assert.equal(A.bySite('www.v2ex.com').id, 'v2ex');
assert.equal(A.bySite('www.v2ex.com', { windowName: 'askmany:custom_v2ex_hot' }).id, 'custom_v2ex_hot');
console.log('PASS custom site registration and windowName disambiguation');

// 2. Validate workspace.js single vs multi mode visibility isolation
const workspaceCtx = vm.createContext({
  A,
  state: {
    mode: 'single',
    order: ['chatgpt', 'v2ex', 'nodeseek', 'javaguide', 'custom_linuxdo'],
    visibleModels: new Set(['chatgpt', 'v2ex', 'nodeseek']),
    singleVisibleModels: new Set(['v2ex', 'nodeseek', 'custom_linuxdo']),
    enabled: new Set(['chatgpt']),
    singleId: 'v2ex',
    maximized: null,
    sidebarCollapsed: false,
  },
  chrome: { storage: { local: { set() {} } } },
  document: { body: { classList: { toggle() {} } }, getElementById: () => null },
  $: () => ({ setAttribute() {}, hidden: false, disabled: false, replaceChildren() {} }),
  stopMultiWork() {},
  buildHeader() {},
  buildCols() {},
});
vm.runInContext(
  read('workspace.js').slice(
    read('workspace.js').indexOf('function visibleSetForMode('),
    read('workspace.js').indexOf('function openModelSettings(')
  ),
  workspaceCtx
);
assert.deepEqual([...workspaceCtx.visibleWorkspaceIds('single')], ['v2ex', 'nodeseek', 'custom_linuxdo']);
assert.deepEqual([...workspaceCtx.visibleWorkspaceIds('multi')], ['chatgpt', 'v2ex', 'nodeseek']);
console.log('PASS single and multi mode visibility sets are isolated and exclude singleOnly from multi');

// 3. Validate content.js async custom site startup and frame-ready
(async () => {
  const sent = [];
  let listener;
  const top = {};
  const contentCtx = vm.createContext({
    URL,
    document: {},
    location: {
      hostname: 'linux.do',
      ancestorOrigins: ['chrome-extension://ext-id'],
    },
    window: { top, parent: top, self: {}, name: 'askmany:custom_linuxdo', addEventListener() {} },
    console: { info() {}, warn() {} },
    chrome: {
      runtime: {
        id: 'ext-id',
        sendMessage: async (msg) => { sent.push(msg); return {}; },
        onMessage: { addListener(fn) { listener = fn; } },
      },
      storage: {
        local: {
          get: async () => ({
            'askmany:custom_sites': [{ id: 'custom_linuxdo', name: 'Linux.do', url: 'https://linux.do/' }],
          }),
        },
      },
    },
  });
  vm.runInContext(read('adapters.js'), contentCtx);
  vm.runInContext(read('content.js'), contentCtx);
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert(sent.some((m) => m.type === 'frame-ready' && m.siteId === 'custom_linuxdo' && m.inFrame === true));
  assert.equal(typeof listener, 'function');
  console.log('PASS content.js loads custom sites asynchronously and reports frame-ready');

  // 4. Validate background.js DNR rules for unrestricted sub_frame + custom SW domains
  const sessionUpdates = [];
  const registeredScripts = [];
  const bgSource = read('background.js')
    .replace(/^chrome\.action\.onClicked[\s\S]*$/m, '');
  const bgCtx = vm.createContext({
    console: { warn() {}, error() {} },
    URL,
    chrome: {
      runtime: {
        getURL: (p) => `chrome-extension://ext-id/${p}`,
        onInstalled: { addListener() {} },
        onStartup: { addListener() {} },
        onMessage: { addListener() {} },
      },
      storage: {
        local: {
          get: async () => ({
            'askmany:custom_sites': [
              { id: 'c1', name: 'Linux.do', url: 'https://linux.do/' },
              { id: 'c2', name: 'Example', url: 'https://www.example.com/path' },
            ],
          }),
        },
        onChanged: { addListener() {} },
      },
      scripting: {
        getRegisteredContentScripts: async () => [],
        unregisterContentScripts: async () => {},
        registerContentScripts: async (scripts) => { registeredScripts.push(...scripts); },
      },
      declarativeNetRequest: {
        updateSessionRules: async (update) => { sessionUpdates.push(update); },
        getSessionRules: async () => [],
      },
    },
  });
  vm.runInContext(bgSource, bgCtx);
  await bgCtx.enableFraming(42);
  assert.equal(sessionUpdates.length, 1);
  const rules = sessionUpdates[0].addRules;
  assert.equal(rules[0].condition.tabIds[0], 42);
  assert.equal(rules[0].condition.requestDomains, undefined, 'sub_frame rule must cover all domains inside panel tab');
  assert(rules[1].condition.requestDomains.includes('nodeseek.com'));
  assert(rules[1].condition.requestDomains.includes('linux.do'));
  assert(rules[1].condition.requestDomains.includes('example.com'));
  assert.equal(registeredScripts.length, 1);
  assert(registeredScripts[0].matches.includes('*://linux.do/*'));
  assert(registeredScripts[0].matches.includes('*://*.example.com/*'));
  console.log('PASS background.js unblocks arbitrary sub_frame hosts and syncs custom SW/scripting rules');
})().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
