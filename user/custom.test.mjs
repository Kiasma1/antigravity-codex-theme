import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  openSafeLocalBrowserFile,
  parseWindowsCommandExe,
  resolveWindowsDefaultBrowserExe
} from '../core/daemon/cdp-bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(__dirname, 'custom.js'), 'utf8');

// Extract and verify pure helper functions directly from user/custom.js without editing production exports
const harnessCode = src.replace(
  /\n\s*if \(ctx && typeof ctx\.onCleanup/,
  '\n  window.__testApi = { isManagedCommand, nextPonytailCommand, nextAdhdCommand, computeActiveTurnIndex, extractTurnPromptInfo, formatPromptTooltip, applyLocalChatModeCommands, onGlobalKeyDown, fillComposerCommand, parseLocalFileCandidate, findTargetInProps, extractLocalFileTarget, onExternalLinkContextMenu, onExternalLinkAltClick };\n  if (ctx && typeof ctx.onCleanup'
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

let mockOsAttr = 'win32';
const sandbox = {
  window: null,
  document: {
    hidden: false,
    body: fakeEl(),
    documentElement: {
      clientWidth: 1280,
      clientHeight: 800,
      getAttribute: (k) => (k === 'data-ag-os' ? mockOsAttr : null)
    },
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
  URL,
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

// 4. Local file chip actions: parsing, React fiber extraction, right-click menu & Alt+Click
{
  const parsedFileUrl = api.parseLocalFileCandidate('file:///d:/%E8%8D%AF%E6%B0%B4/%E5%8F%A4%E9%92%B1.html#top');
  assert.equal(parsedFileUrl?.kind, 'local');
  assert.equal(parsedFileUrl?.canOpenInBrowser, true);
  assert.equal(parsedFileUrl?.label, '古钱.html');
  assert.equal(parsedFileUrl?.copyText, 'd:/药水/古钱.html');
  assert.equal(parsedFileUrl?.fileUrl, 'file:///d:/%E8%8D%AF%E6%B0%B4/%E5%8F%A4%E9%92%B1.html');

  const parsedWinPath = api.parseLocalFileCandidate('d:\\药水\\古钱后处理与上蜡速查卡.html');
  assert.equal(parsedWinPath?.kind, 'local');
  assert.equal(parsedWinPath?.canOpenInBrowser, true);
  assert.equal(parsedWinPath?.label, '古钱后处理与上蜡速查卡.html');

  const parsedJs = api.parseLocalFileCandidate('file:///d:/test/app.js:42');
  assert.equal(parsedJs?.kind, 'local');
  assert.equal(parsedJs?.canOpenInBrowser, false);
  assert.equal(parsedJs?.label, 'app.js');
  assert.equal(parsedJs?.fileUrl, 'file:///d:/test/app.js');

  assert.equal(api.parseLocalFileCandidate('https://example.com/docs'), null);
  assert.equal(api.parseLocalFileCandidate('file://evil-host/share/a.html'), null);
  assert.equal(api.parseLocalFileCandidate('javascript:alert(1)'), null);

  const fiberHit = api.findTargetInProps(
    {
      other: 'https://unrelated.example/x',
      item: { value: { absoluteUri: 'file:///d:/%E8%8D%AF%E6%B0%B4/%E5%8F%A4%E9%92%B1%E9%80%9F%E6%9F%A5%E5%8D%A1.html' } }
    },
    '古钱速查卡.html'
  );
  assert.equal(fiberHit?.kind, 'local');
  assert.equal(fiberHit?.canOpenInBrowser, true);
  assert.equal(fiberHit?.label, '古钱速查卡.html');

  const openedPayloads = [];
  const revealedUrls = [];
  let shownMenuItems = null;
  let nextMenuPick = 'open-external-browser';
  sandbox.window.__agOpenLocalFile = (payload) => openedPayloads.push(JSON.parse(payload));
  sandbox.window.electronNative = {
    showContextMenu: async (items) => {
      shownMenuItems = items;
      return nextMenuPick;
    },
    revealInFilePicker: async (fileUrl) => {
      revealedUrls.push(fileUrl);
    },
    openExternal: () => {}
  };

  const makeMentionChip = (uri, text) => {
    const chip = {
      nodeType: 1,
      textContent: text,
      getAttribute: () => null,
      querySelector: () => null,
      closest: (sel) => (String(sel).includes('.context-scope-mention') ? chip : null),
      __reactFiber$mock: {
        memoizedProps: { mention: { absoluteUri: uri } },
        return: null
      }
    };
    return chip;
  };

  // Right-click on .html chip: Copy + Open in External Browser + Reveal in Explorer
  const htmlChip = makeMentionChip('file:///d:/%E8%8D%AF%E6%B0%B4/%E9%80%9F%E6%9F%A5%E5%8D%A1.html', '速查卡.html');
  let ctxPrevented = false;
  let ctxStopped = false;
  nextMenuPick = 'open-external-browser';
  api.onExternalLinkContextMenu({
    target: htmlChip,
    preventDefault: () => { ctxPrevented = true; },
    stopImmediatePropagation: () => { ctxStopped = true; }
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(ctxPrevented, true, 'right-click on .html chip should intercept native menu');
  assert.equal(ctxStopped, true);
  assert.deepEqual(
    Array.from(shownMenuItems, (it) => it.label),
    ['复制', '在外部浏览器打开', '在资源管理器中打开']
  );
  assert.equal(openedPayloads.length, 1);
  assert.match(openedPayloads[0].target, /^file:\/\/\/d:\/.+\.html$/i);

  // Right-click on non-HTML (.js) chip: Copy + Reveal in Explorer
  const jsChip = makeMentionChip('file:///d:/test/index.js', 'index.js');
  let jsPrevented = false;
  shownMenuItems = null;
  nextMenuPick = 'reveal-in-explorer';
  api.onExternalLinkContextMenu({
    target: jsChip,
    preventDefault: () => { jsPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(jsPrevented, true, 'right-click on other local file chip should show Explorer reveal menu');
  assert.deepEqual(
    Array.from(shownMenuItems, (it) => it.label),
    ['复制', '在资源管理器中打开']
  );
  assert.deepEqual(revealedUrls, ['file:///d:/test/index.js']);

  // Right-click on http(s) web link must pass through untouched
  const webLink = {
    nodeType: 1,
    textContent: 'GitHub',
    getAttribute: (k) => (k === 'href' ? 'https://github.com/Kiasma1/antigravity-codex-theme' : null),
    querySelector: () => null,
    closest: (sel) => (String(sel).includes('a[href^="file:"]') ? null : null)
  };
  let webPrevented = false;
  shownMenuItems = null;
  api.onExternalLinkContextMenu({
    target: webLink,
    preventDefault: () => { webPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  assert.equal(webPrevented, false);
  assert.equal(shownMenuItems, null);

  // Plain left-click must NOT be intercepted; Alt+left-click opens browser (.html) or Explorer (.js)
  let plainPrevented = false;
  api.onExternalLinkAltClick({
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    target: htmlChip,
    preventDefault: () => { plainPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  assert.equal(plainPrevented, false, 'plain left-click must keep built-in source viewer');
  assert.equal(openedPayloads.length, 1);

  let altHtmlPrevented = false;
  api.onExternalLinkAltClick({
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    target: htmlChip,
    preventDefault: () => { altHtmlPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  assert.equal(altHtmlPrevented, true, 'Alt+left-click on .html should open in external browser');
  assert.equal(openedPayloads.length, 2);

  let altJsPrevented = false;
  api.onExternalLinkAltClick({
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    target: jsChip,
    preventDefault: () => { altJsPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(altJsPrevented, true, 'Alt+left-click on other local file should reveal in Explorer');
  assert.equal(revealedUrls.length, 2);

  // Non-Windows hosts must leave right-click and Alt+left-click completely untouched
  mockOsAttr = 'darwin';
  let macPrevented = false;
  shownMenuItems = null;
  api.onExternalLinkContextMenu({
    target: htmlChip,
    preventDefault: () => { macPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  api.onExternalLinkAltClick({
    altKey: true,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    button: 0,
    target: htmlChip,
    preventDefault: () => { macPrevented = true; },
    stopImmediatePropagation: () => {}
  });
  assert.equal(macPrevented, false, 'non-Windows host must not intercept local file chips');
  assert.equal(shownMenuItems, null);
  mockOsAttr = 'win32';
}

// 5. Daemon-side openSafeLocalBrowserFile security & Windows browser launcher verification
{
  assert.equal(
    parseWindowsCommandExe('"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" --single-argument %1'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
  );
  assert.equal(
    parseWindowsCommandExe('"%LocalAppData%\\Programs\\Arc\\arc.exe" "%1"', { LocalAppData: 'C:\\Users\\u\\AppData\\Local' }),
    'C:\\Users\\u\\AppData\\Local\\Programs\\Arc\\arc.exe'
  );

  const mockChromeExe = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';
  const mockRegQuery = (_bin, args) => {
    const key = String(args[1] || '');
    if (key.includes('UserChoice')) return '    ProgId    REG_SZ    ChromeHTML\r\n';
    if (key.includes('ChromeHTML')) return `    (Default)    REG_SZ    "${mockChromeExe}" --single-argument %1\r\n`;
    return '';
  };
  assert.equal(
    resolveWindowsDefaultBrowserExe({
      execFileSyncFn: mockRegQuery,
      fsMod: { existsSync: (p) => p === mockChromeExe }
    }),
    mockChromeExe
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-open-local-'));
  const htmlFile = path.join(tmpDir, '测试速查卡.html');
  const exeFile = path.join(tmpDir, 'fake.exe');
  fs.writeFileSync(htmlFile, '<h1>ok</h1>', 'utf8');
  fs.writeFileSync(exeFile, 'nope', 'utf8');
  try {
    const spawns = [];
    const mockSpawn = (cmd, args) => {
      spawns.push({ cmd, args });
      return { on() {}, unref() {} };
    };
    const mockFsWithChrome = {
      existsSync: (p) => p === mockChromeExe || fs.existsSync(p),
      realpathSync: (p) => fs.realpathSync(p),
      statSync: (p) => fs.statSync(p)
    };

    const r1 = openSafeLocalBrowserFile(pathToFileURL(htmlFile).href + '#sec1', {
      execFileSyncFn: mockRegQuery,
      spawnFn: mockSpawn,
      fsMod: mockFsWithChrome,
      platform: 'win32'
    });
    assert.equal(r1.ok, true);
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0].cmd, mockChromeExe);
    assert.ok(spawns[0].args[0].startsWith('file:///') && spawns[0].args[0].endsWith('#sec1'));

    // When registry lookup fails, falls back to explorer.exe with raw local path
    const r2 = openSafeLocalBrowserFile(htmlFile, {
      execFileSyncFn: () => { throw new Error('no reg'); },
      spawnFn: mockSpawn,
      platform: 'win32'
    });
    assert.equal(r2.ok, true);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[1].cmd, 'explorer.exe');
    assert.equal(spawns[1].args[0], fs.realpathSync(htmlFile));

    assert.equal(openSafeLocalBrowserFile(htmlFile, { platform: 'darwin', spawnFn: mockSpawn }).reason, 'windows-only');
    assert.equal(openSafeLocalBrowserFile(htmlFile, { platform: 'linux', spawnFn: mockSpawn }).reason, 'windows-only');
    assert.equal(openSafeLocalBrowserFile(exeFile, { execFileSyncFn: mockRegQuery, spawnFn: mockSpawn, platform: 'win32' }).reason, 'disallowed-ext');
    assert.equal(openSafeLocalBrowserFile('\\\\evil\\share\\a.html', { execFileSyncFn: mockRegQuery, spawnFn: mockSpawn, platform: 'win32' }).reason, 'invalid-path');
    assert.equal(openSafeLocalBrowserFile('file://evil-host/share/a.html', { execFileSyncFn: mockRegQuery, spawnFn: mockSpawn, platform: 'win32' }).reason, 'remote-unc-blocked');
    assert.equal(openSafeLocalBrowserFile(path.join(tmpDir, 'missing.html'), { execFileSyncFn: mockRegQuery, spawnFn: mockSpawn, platform: 'win32' }).reason, 'not-found');
    assert.equal(
      openSafeLocalBrowserFile(htmlFile, {
        execFileSyncFn: mockRegQuery,
        spawnFn: mockSpawn,
        platform: 'win32',
        fsMod: {
          existsSync: () => true,
          realpathSync: () => exeFile,
          statSync: () => ({ isFile: () => true })
        }
      }).reason,
      'disallowed-ext',
      'symlink resolving to disallowed extension must be blocked'
    );
    assert.equal(spawns.length, 2, 'blocked targets must never spawn');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

// 6. Clean teardown runs without throwing
assert.equal(cleanups.length, 1);
cleanups[0]();
assert.equal(sandbox.window.__ag_set_session_modes, undefined);
assert.equal(sandbox.window.__ag_on_open_local_file, undefined);

console.log('custom.test.mjs: all assertions passed');
