import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(__dirname, 'custom.js'), 'utf8');

// Extract and verify pure helper functions directly from user/custom.js without editing production exports
const harnessCode = src.replace(
  /\n\s*if \(ctx && typeof ctx\.onCleanup/,
  '\n  window.__testApi = { isManagedCommand, nextPonytailCommand, nextAdhdCommand, computeActiveTurnIndex, extractTurnPromptInfo, formatPromptTooltip, applyLocalChatModeCommands, onGlobalKeyDown, fillComposerCommand };\n  if (ctx && typeof ctx.onCleanup'
);

const cleanups = [];
const fakeEl = () => ({
  isConnected: false,
  hidden: false,
  style: {},
  attrs: new Map(),
  setAttribute(k, v) { this.attrs.set(k, String(v)); },
  getAttribute(k) { return this.attrs.get(k) ?? null; },
  removeAttribute(k) { this.attrs.delete(k); },
  addEventListener() {},
  removeEventListener() {},
  appendChild() {},
  remove() {},
  querySelector() { return null; },
  querySelectorAll() { return []; },
  closest() { return null; },
  getBoundingClientRect() { return { top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0 }; }
});

const sandbox = {
  window: null,
  document: {
    hidden: false,
    body: fakeEl(),
    documentElement: { clientWidth: 1280, clientHeight: 800 },
    activeElement: null,
    getElementById() { return null; },
    querySelector() { return null; },
    querySelectorAll() { return []; },
    createElement: fakeEl,
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {}
  },
  setTimeout: () => 1,
  clearTimeout() {},
  setInterval: () => 2,
  clearInterval() {},
  requestAnimationFrame: (cb) => { cb(); return 3; },
  cancelAnimationFrame() {},
  console
};
sandbox.window = {
  location: { pathname: '/' },
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener() {},
  removeEventListener() {},
  getSelection: () => null
};
sandbox.window.top = sandbox.window;

const ctx = { onCleanup: (fn) => cleanups.push(fn) };
const fn = vm.runInNewContext('(function(ctx, themeCtx){' + harnessCode + '\n})', sandbox);
fn(ctx, ctx);

const api = sandbox.window.__testApi;
assert.ok(api, 'test harness should expose helpers');

// 1. Ponytail & ADHD mode cycling + draft guard
assert.equal(api.nextPonytailCommand({ active: true, level: 'full' }, ''), '/ponytail ultra');
assert.equal(api.nextPonytailCommand({ active: true, level: 'full' }, '/ponytail ultra'), '/ponytail lite');
assert.equal(api.nextPonytailCommand({ active: true, level: 'full' }, '/ponytail lite'), 'stop ponytail');
assert.equal(api.nextPonytailCommand({ active: true, level: 'full' }, 'stop ponytail'), '/ponytail full');
assert.equal(api.nextPonytailCommand({ active: false, level: '' }, ''), '/ponytail full');

assert.equal(api.nextAdhdCommand({ active: true }, ''), 'stop adhd mode');
assert.equal(api.nextAdhdCommand({ active: true }, 'stop adhd mode'), '/i-have-adhd');
assert.equal(api.nextAdhdCommand({ active: false }, ''), '/i-have-adhd');

assert.equal(api.isManagedCommand(''), true);
assert.equal(api.isManagedCommand('  /ponytail   ULTRA '), true);
assert.equal(api.isManagedCommand('fix login bug please'), false);

// 2. Active turn index calculation + TurnSummary extraction & tooltip formatting
assert.equal(api.computeActiveTurnIndex([], 180), -1);
assert.equal(api.computeActiveTurnIndex([300, 700, 1100], 180), 0);
assert.equal(api.computeActiveTurnIndex([-400, 120, 620], 180), 1);
assert.equal(api.computeActiveTurnIndex([-900, -300, 150], 180), 2);

{
  const parsed = api.extractTurnPromptInfo({
    startStepIndex: 0,
    responsePreview: '## 总结\n第一行正文\n第二行忽略',
    firstStep: {
      step: {
        case: 'userInput',
        value: { userResponse: '我现在的额度是多少   各个模型\n请列出' }
      }
    }
  });
  assert.equal(parsed.preview, '我现在的额度是多少 各个模型 请列出');
  assert.equal(parsed.replyPreview, '总结');
  assert.equal(api.formatPromptTooltip(parsed.fullPrompt, parsed.replyPreview), '我现在的额度是多少 各个模型 请列出\n↳ 总结');

  const fromItems = api.extractTurnPromptInfo({
    firstStep: {
      step: {
        value: { items: [{ chunk: { case: 'text', value: 'chunk A ' } }, { chunk: { case: 'text', value: 'chunk B' } }] }
      }
    }
  });
  assert.equal(fromItems.preview, 'chunk A chunk B');
  assert.equal(api.formatPromptTooltip(fromItems.fullPrompt, ''), 'chunk A chunk B');

  const attachmentOnly = api.extractTurnPromptInfo({ firstStep: { step: { value: { images: [{}] } } } });
  assert.equal(attachmentOnly.preview, '（图片 / 附件）');

  // Client-side chat mode command overlay: upgrades stale rule->full to ultra even if daemon stopped, ignores inline code
  const staleDaemon = {
    ponytail: { active: true, level: 'full', source: 'rule' },
    adhd: { active: true, source: 'rule' }
  };
  const upgraded = api.applyLocalChatModeCommands(staleDaemon, [
    '不要误判 `stop ponytail` 和 `normal mode`',
    '/ponytail ultra',
    '继续下一步'
  ]);
  assert.deepEqual({ ...upgraded.ponytail }, { active: true, level: 'ultra', source: 'chat-on' });
  assert.deepEqual({ ...upgraded.adhd }, { active: true, source: 'rule' });

  const disabledBase = {
    ponytail: { active: false, level: '', source: 'plugin-disabled' },
    adhd: { active: true, source: 'rule' }
  };
  const keptDisabled = api.applyLocalChatModeCommands(disabledBase, ['/ponytail ultra', 'stop adhd mode']);
  assert.equal(keptDisabled.ponytail.source, 'plugin-disabled');
  assert.deepEqual({ ...keptDisabled.adhd }, { active: false, source: 'chat-off' });
}

// 3. Alt+ArrowUp/Down must NOT hijack Monaco editor, xterm terminal, or inputs
{
  let prevented = false;
  let stopped = false;
  const monacoTarget = {
    closest: (sel) => (String(sel).includes('.monaco-editor') ? {} : null)
  };
  api.onGlobalKeyDown({
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    key: 'ArrowUp',
    target: monacoTarget,
    preventDefault: () => { prevented = true; },
    stopPropagation: () => { stopped = true; }
  });
  assert.equal(prevented, false, 'Alt+ArrowUp inside Monaco editor must not call preventDefault');
  assert.equal(stopped, false, 'Alt+ArrowUp inside Monaco editor must not call stopPropagation');

  // Draft protection: fillComposerCommand refuses to overwrite non-managed user draft
  const draftEditor = {
    isConnected: true,
    innerText: 'my unsent draft message',
    textContent: 'my unsent draft message',
    closest: () => null,
    getBoundingClientRect: () => ({ top: 0, left: 0, right: 200, bottom: 40, width: 200, height: 40 }),
    focus: () => {},
    dispatchEvent: () => {}
  };
  sandbox.document.activeElement = { closest: () => draftEditor };
  assert.equal(api.fillComposerCommand('/ponytail ultra'), false, 'must refuse to overwrite user draft');
  sandbox.document.activeElement = null;
}

// 4. Clean teardown runs without throwing
assert.equal(cleanups.length, 1);
cleanups[0]();
assert.equal(sandbox.window.__ag_set_session_modes, undefined);

console.log('custom.test.mjs: all assertions passed');
