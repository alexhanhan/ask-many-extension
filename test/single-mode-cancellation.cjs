const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const panelSource = read('panel.js');
const workspaceSource = read('workspace.js');
const section = (source, start, end) => source.slice(source.indexOf(start), source.indexOf(end));

let scans = 0;
const site = {
  id: 'chatgpt',
  answers() {
    scans++;
    return [{ innerText: 'existing answer' }];
  },
};
const frameTimers = [];
let receive;
const top = {};
const frame = vm.createContext({
  document: {},
  location: { hostname: 'chatgpt.com' },
  window: { top, parent: top, self: {} },
  console: { info() {}, warn() {} },
  setTimeout(callback) { frameTimers.push(callback); },
  chrome: { runtime: {
    sendMessage: async () => ({}),
    onMessage: { addListener(listener) { receive = listener; } },
  } },
});
vm.runInContext(read('adapters.js'), frame);
frame.AskManyAdapters = { ...frame.AskManyAdapters, bySite: () => site };
vm.runInContext(read('content.js'), frame);

const messages = [];
let finishJudgePreparation;
const state = {
  mode: 'multi',
  busy: true,
  currentRun: {},
  frames: new Map([[site.id, { tabId: 1, frameId: 2 }]]),
  lockedSites: new Set([site.id]),
};
const controls = {
  '#go': { disabled: true },
  '#goLabel': { textContent: '提交 1/2' },
  '#collect': { disabled: true },
  '#status': { textContent: '收集中' },
};
const panel = vm.createContext({
  state,
  A: { byId: () => site },
  $: (selector) => controls[selector],
  document: { getElementById: () => null },
  STORE_MODE_KEY: 'mode',
  setTimeout() {},
  clearTimeout() {},
  updateDlgJudgeButton() {},
  buildHeader() {},
  buildCols() {},
  setMeta() {},
  logDiagnostic() {},
  chrome: {
    storage: { local: { set() {} } },
    runtime: { sendMessage({ payload }, respond) {
      messages.push(payload);
      if (payload.type === 'prepare') finishJudgePreparation = respond;
      else receive(payload, {}, respond);
    } },
  },
});
vm.runInContext(section(panelSource, 'function send(', '// 在工作台顶层控制台'), panel);
vm.runInContext(section(panelSource, "let lastQuestion = '';", 'async function ask()'), panel);
vm.runInContext(section(panelSource, 'async function dispatchToJudge(', 'function dispatchRunToJudge('), panel);
vm.runInContext(section(workspaceSource, 'function setWorkspaceMode(', 'function setSwitcherOpen('), panel);

(async () => {
  const ordinary = panel.send(site.id, { type: 'collect', maxWait: 20000 });
  const fresh = panel.send(site.id, {
    type: 'collect', baselineSignature: 'baseline', baselineAnswerCount: 1, maxWait: 20000,
  });
  assert.equal(scans, 2);
  assert.equal(frameTimers.length, 2);

  panel.setWorkspaceMode('single');
  assert.equal(state.currentRun, null);
  assert.equal(state.busy, false);
  assert.equal(state.lockedSites.size, 0);
  assert.equal(controls['#go'].disabled, false);
  assert.equal(controls['#collect'].disabled, false);
  assert.equal(messages.at(-1).type, 'cancel-multi-work');
  assert.equal(messages.at(-1).multiWorkGeneration, 1);

  const messageCount = messages.length;
  assert.equal((await panel.send(site.id, { type: 'peek' })).ok, false);
  assert.equal(messages.length, messageCount, 'single mode must not contact the frame for background polling');

  panel.setWorkspaceMode('multi');
  const stale = await new Promise((resolve) => {
    receive({ siteId: site.id, type: 'peek', multiWorkGeneration: 0 }, {}, resolve);
  });
  assert.equal(stale.ok, false);
  assert.equal(scans, 2, 'delayed polling from the old round must not scan after returning to multi mode');

  frameTimers.splice(0).forEach((resume) => resume());
  for (const result of await Promise.all([ordinary, fresh])) {
    assert.equal(result.ok, false);
    assert.match(result.error, /单问/);
  }
  assert.equal(scans, 2, 'both in-flight collection paths must stop before their next DOM scan');
  assert.equal(frameTimers.length, 0);
  assert.equal((await panel.send(site.id, { type: 'peek' })).ok, true);
  assert.equal(scans, 3, 'a new multi-mode request can read the frame again');

  const judging = panel.dispatchToJudge(site.id, 'comparison');
  assert.equal(state.lockedSites.has(site.id), true);
  panel.setWorkspaceMode('single');
  panel.setWorkspaceMode('multi');
  finishJudgePreparation({ ok: true, preparationId: 'old-prepare' });
  assert.equal((await judging).ok, false);
  assert.equal(state.lockedSites.has(site.id), false);
  assert(!messages.some(({ type }) => type === 'fire'), 'late judge preparation must not submit');
  console.log('PASS switching to single mode cancels pending frame scans and rejects stale requests');
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
