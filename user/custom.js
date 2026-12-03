/**
 * antigravity-codex-theme · User Custom Runtime Hook (Hot-Reloaded)
 *
 * 1. Clickable `Ponytail` / `ADHD` mode pills in the Settings row (cycle/toggle into composer)
 * 2. Hover-reveal "My Prompts" outline rail + Alt+ArrowUp/ArrowDown jump navigation
 * 3. Windows-only local file chip actions (right-click menu under "复制" + Alt+Click; plain left-click unchanged):
 *    - Browser-viewable files (.html/.htm/.xhtml/.svg/.pdf): "在外部浏览器打开" + "在资源管理器中打开"
 *    - Other local files: "在资源管理器中打开" (native Electron `revealInFilePicker`)
 *
 * All observers, timers, hooks, and DOM nodes clean up via ctx.onCleanup.
 */
(() => {
  if (window.top !== window) return;

  const CONTAINER_ID = 'ag-session-modes';
  const QNAV_ID = 'ag-qnav-root';
  const TOAST_ID = 'ag-u-toast';
  const EDITOR_SEL = '[data-lexical-editor="true"]';
  const HOME_SEL = '[data-testid="home-greeting"], [data-testid="home-splash-content"]';
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  const MIN_BTN_WIDTH = 165;

  const PONYTAIL_CYCLE = ['/ponytail full', '/ponytail ultra', '/ponytail lite', 'stop ponytail'];
  const ADHD_CYCLE = ['stop adhd mode', '/i-have-adhd'];
  const MANAGED_COMMANDS = new Set([...PONYTAIL_CYCLE, '/ponytail off', ...ADHD_CYCLE]);
  const RE_MODE_CMD =
    /(?:^|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])(?:(\/ponytail)(?:\s+(lite|full|ultra|off))?(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(\/i-have-adhd)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(stop\s+ponytail)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(stop\s+adhd(?:\s+mode)?)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(normal\s+mode)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）]))/gi;

  // Remove any leftover nodes from a prior hot-reload before mounting fresh state
  for (const staleId of [CONTAINER_ID, QNAV_ID, TOAST_ID]) {
    try {
      const stale = document.getElementById(staleId);
      if (stale) stale.remove();
    } catch {}
  }

  let disposed = false;
  let obsTimer = null;
  let scrollRaf = 0;
  let toastTimer = null;
  let qnavLeaveTimer = null;

  let lastRenderSig = '';
  let lastRequestedCid = '';
  let lastRequestedTurnCount = -1;
  const modeReqStartedAt = new Map();
  let observedBtn = null;
  let btnRo = null;

  let lastActivePaneEl = null;
  let lastOutlinePaneEl = null;
  let lastOutlineSig = '';
  let lastRenderedListSig = '';
  let lastBubbleQuickSig = '';
  let cachedOutlineItems = [];
  let cachedActiveIdx = -1;
  let isQnavOpen = false;
  let setQnavOpenFn = null;
  let pendingJumpFlashTimer = null;
  const turnSummaryCache = new Map();
  const inflightTurnKeys = new Set();
  const MAX_TURN_CACHE = 2000;
  const previewCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  const KEY_GUARD_SEL = '.monaco-editor, .monaco-diff-editor, .xterm, textarea, input';
  const ALLOWED_LOCAL_BROWSER_EXT_RE = /\.(?:html?|xhtml|svg|pdf|mhtml?)$/i;
  const HINT_FILENAME_RE = /([^\s/\\:*?"<>|]+\.[a-zA-Z0-9]{1,12})/;
  const LINK_CHIP_SEL = 'a[href^="file:"], .context-scope-mention, [data-path], [data-file-path], [data-uri], [data-href^="file:"]';
  const LINK_SKIP_SCOPE_SEL =
    '[data-lexical-editor="true"], [data-testid="conversation-row-sidebar"], [data-testid="conversation-row-history"], [role="dialog"], [role="menu"], [role="listbox"], #ag-qnav-root, #ag-session-modes';
  const PATH_PROP_KEYS = new Set([
    'href',
    'url',
    'uri',
    'absoluteUri',
    'fileUri',
    'absolutePath',
    'filePath',
    'fullPath',
    'fsPath',
    'path',
    'targetUrl',
    'link'
  ]);
  const SKIP_PROP_KEYS = new Set([
    'children',
    '_owner',
    '_store',
    'stateNode',
    'return',
    'sibling',
    'child',
    'alternate',
    'ref',
    'style',
    'className'
  ]);
  let openLocalReqSeq = 0;
  const pendingOpenLocalReqs = new Map();

  const modesByCid = (window.__ag_session_modes_by_cid = window.__ag_session_modes_by_cid || {});

  // ==========================================================================
  // Pure Helpers (also exposed for self-check verification)
  // ==========================================================================
  function normalizeCmdText(str) {
    return String(str || '')
      .replace(/[\u200B-\u200D\uFEFF\n\r]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  }

  function isManagedCommand(str) {
    const norm = normalizeCmdText(str);
    return !norm || MANAGED_COMMANDS.has(norm);
  }

  function nextPonytailCommand(info, currentEditorText) {
    const curNorm = normalizeCmdText(currentEditorText);
    const curIdx = PONYTAIL_CYCLE.indexOf(curNorm);
    if (curIdx >= 0) {
      return PONYTAIL_CYCLE[(curIdx + 1) % PONYTAIL_CYCLE.length];
    }
    if (!info || !info.active) return '/ponytail full';
    const lvl = String(info.level || 'full').toLowerCase();
    if (lvl === 'ultra') return '/ponytail lite';
    if (lvl === 'lite') return 'stop ponytail';
    return '/ponytail ultra';
  }

  function nextAdhdCommand(info, currentEditorText) {
    const curNorm = normalizeCmdText(currentEditorText);
    if (curNorm === 'stop adhd mode') return '/i-have-adhd';
    if (curNorm === '/i-have-adhd') return 'stop adhd mode';
    return info && info.active ? 'stop adhd mode' : '/i-have-adhd';
  }

  function computeActiveTurnIndex(tops, anchorY) {
    if (!Array.isArray(tops) || tops.length === 0) return -1;
    let active = 0;
    for (let i = 0; i < tops.length; i++) {
      if (tops[i] <= anchorY) {
        active = i;
      } else {
        break;
      }
    }
    return active;
  }

  function cleanSingleLine(str, maxLen) {
    const s = String(str || '').replace(/\s+/g, ' ').trim();
    if (!s) return '';
    return maxLen && s.length > maxLen ? s.slice(0, maxLen) + '…' : s;
  }

  function extractTurnPromptInfo(turnSummary) {
    const val = turnSummary && turnSummary.firstStep && turnSummary.firstStep.step && turnSummary.firstStep.step.value;
    let rawPrompt = '';
    if (val) {
      if (typeof val.userResponse === 'string' && val.userResponse.trim()) {
        rawPrompt = val.userResponse;
      } else if (Array.isArray(val.items) && val.items.length > 0) {
        const parts = [];
        for (let i = 0; i < val.items.length; i++) {
          const ch = val.items[i] && val.items[i].chunk;
          if (ch && ch.case === 'text' && typeof ch.value === 'string') {
            parts.push(ch.value);
          }
        }
        rawPrompt = parts.join('');
      }
      if (!rawPrompt && typeof val.query === 'string' && val.query.trim()) {
        rawPrompt = val.query;
      }
    }
    const normalizedPrompt = cleanSingleLine(rawPrompt, 0);
    const preview = normalizedPrompt ? cleanSingleLine(normalizedPrompt, 80) : '（图片 / 附件）';
    const rawReply = typeof (turnSummary && turnSummary.responsePreview) === 'string' ? turnSummary.responsePreview : '';
    const firstReplyLine =
      rawReply
        .split(/\r?\n/)
        .map((line) => line.replace(/^[#>*`\-\s]+/, '').replace(/\*\*|__|`/g, '').trim())
        .find(Boolean) || '';
    const replyPreview = cleanSingleLine(firstReplyLine, 96);
    return {
      fullPrompt: normalizedPrompt || '（图片 / 附件）',
      preview,
      replyPreview
    };
  }

  function formatPromptTooltip(fullPrompt, replyPreview) {
    const head = cleanSingleLine(fullPrompt, 320) || '（图片 / 附件）';
    const reply = cleanSingleLine(replyPreview, 96);
    return reply ? head + '\n↳ ' + reply : head;
  }

  function applyLocalChatModeCommands(baseModes, userTexts) {
    const pBase = baseModes && baseModes.ponytail ? Object.assign({}, baseModes.ponytail) : null;
    const aBase = baseModes && baseModes.adhd ? Object.assign({}, baseModes.adhd) : null;
    if (!Array.isArray(userTexts) || userTexts.length === 0) {
      return baseModes || null;
    }
    let ponytail = pBase;
    let adhd = aBase;
    let touched = false;
    const pDisabled = Boolean(pBase && pBase.source === 'plugin-disabled');
    const aDisabled = Boolean(aBase && aBase.source === 'plugin-disabled');

    for (let i = 0; i < userTexts.length; i++) {
      const raw = String(userTexts[i] || '');
      if (!raw) continue;
      const cleaned = raw.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
      RE_MODE_CMD.lastIndex = 0;
      let m;
      while ((m = RE_MODE_CMD.exec(cleaned)) !== null) {
        touched = true;
        if (m[1]) {
          const arg = (m[2] || '').toLowerCase();
          if (arg === 'off') {
            ponytail = { active: false, level: '', source: 'chat-off' };
          } else if (!pDisabled) {
            ponytail = {
              active: true,
              level: arg || (ponytail && ponytail.level) || 'full',
              source: 'chat-on'
            };
          }
        } else if (m[3]) {
          if (!aDisabled) {
            adhd = { active: true, source: 'chat-on' };
          }
        } else if (m[4]) {
          ponytail = { active: false, level: '', source: 'chat-off' };
        } else if (m[5]) {
          adhd = { active: false, source: 'chat-off' };
        } else if (m[6]) {
          ponytail = { active: false, level: '', source: 'chat-off' };
          adhd = { active: false, source: 'chat-off' };
        }
      }
    }
    if (!touched) return baseModes || null;
    return { ponytail, adhd };
  }

  function isModalOpen() {
    const dialogs = document.querySelectorAll('[role="dialog"]');
    for (let i = 0; i < dialogs.length; i++) {
      const r = dialogs[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
    return false;
  }

  function hasOpenPopupMenu() {
    const menus = document.querySelectorAll('[role="listbox"], [role="menu"], .agy-fastpick');
    for (let i = 0; i < menus.length; i++) {
      const r = menus[i].getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return true;
    }
    return false;
  }

  function isElementVisible(el) {
    if (!el || !el.isConnected) return false;
    if (el.closest && el.closest('[hidden]')) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }

  function showToast(msg, tone = 'info', durationMs = 1900) {
    if (disposed || !document.body || !msg) return;
    let el = document.getElementById(TOAST_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = TOAST_ID;
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.textContent = msg;
    el.setAttribute('data-tone', tone);
    el.setAttribute('data-visible', 'true');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      const cur = document.getElementById(TOAST_ID);
      if (cur) cur.removeAttribute('data-visible');
    }, durationMs);
  }

  // ==========================================================================
  // Shared Composer Utility (Lexical-safe insert / replace with draft guard)
  // ==========================================================================
  function getEditorText(editor) {
    if (!editor) return '';
    return (editor.innerText || editor.textContent || '').replace(/[\u200B-\u200D\uFEFF\n\r]/g, '').trim();
  }

  function findComposerEditor() {
    const activeEl = document.activeElement;
    const focused = activeEl && activeEl.closest ? activeEl.closest(EDITOR_SEL) : null;
    if (isElementVisible(focused)) return focused;

    const all = Array.from(document.querySelectorAll(EDITOR_SEL)).filter(isElementVisible);
    if (all.length === 0) return null;
    const main = all.find((ed) => !ed.closest('[data-testid="side-question-tab-content"]'));
    return main || all[0];
  }

  function selectAllInEditor(editor) {
    try {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      range.selectNodeContents(editor);
      sel.removeAllRanges();
      sel.addRange(range);
      // Lexical syncs its internal selection on selectionchange
      document.dispatchEvent(new Event('selectionchange'));
    } catch {}
  }

  function collapseCaretToEnd(editor) {
    try {
      const sel = window.getSelection();
      if (!sel) return;
      const range = document.createRange();
      const target = editor.querySelector('p') || editor;
      range.selectNodeContents(target);
      range.collapse(false);
      sel.removeAllRanges();
      sel.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    } catch {}
  }

  function fillComposerCommand(cmd) {
    const editor = findComposerEditor();
    if (!editor) {
      showToast('未找到当前输入框', 'warn');
      return false;
    }
    const curText = getEditorText(editor);
    if (curText && !isManagedCommand(curText)) {
      showToast('输入框已有草稿，未覆盖（请清空后再点或手动输入 ' + cmd + '）', 'warn', 2600);
      return false;
    }

    editor.focus();
    if (curText) {
      selectAllInEditor(editor);
    } else {
      collapseCaretToEnd(editor);
    }

    try {
      editor.dispatchEvent(
        new InputEvent('beforeinput', {
          inputType: 'insertText',
          data: cmd,
          bubbles: true,
          cancelable: true
        })
      );
    } catch {}

    requestAnimationFrame(() => {
      if (disposed || !editor.isConnected) return;
      if (normalizeCmdText(getEditorText(editor)) !== normalizeCmdText(cmd)) {
        editor.focus();
        selectAllInEditor(editor);
        try {
          const dt = new DataTransfer();
          dt.setData('text/plain', cmd);
          editor.dispatchEvent(
            new ClipboardEvent('paste', {
              clipboardData: dt,
              bubbles: true,
              cancelable: true
            })
          );
        } catch {}
      }
      collapseCaretToEnd(editor);
    });

    showToast('已填入 ' + cmd + '（回车生效）');
    return true;
  }

  // ==========================================================================
  // Feature 1: Clickable Ponytail / ADHD Status Pills
  // ==========================================================================
  function getActiveMainCid() {
    try {
      const pathStr = String((window.location && window.location.pathname) || '');
      const mRoute = pathStr.match(/\/c\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
      if (mRoute && mRoute[1]) return mRoute[1];
      const mainView = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
      const viewCid = mainView ? String(mainView.getAttribute('data-cascade-id') || '').trim() : '';
      if (UUID_RE.test(viewCid)) return viewCid;
      if (!document.querySelector(HOME_SEL)) {
        const selRow = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
        const selCid = selRow ? String(selRow.getAttribute('data-cascade-id') || '').trim() : '';
        if (UUID_RE.test(selCid)) return selCid;
        const watched = String(window.__ag_watched_cascade_id || '').trim();
        if (UUID_RE.test(watched)) return watched;
      }
    } catch {}
    return '';
  }

  function getConversationPromptTexts(cid) {
    const pane = getActiveConversationPane();
    if (!pane) return { texts: [], turnCount: 0 };
    const navCtx = findNativeNavigatorContext(pane);
    if (navCtx && Array.isArray(navCtx.turns) && navCtx.turns.length > 0 && (!cid || !navCtx.conversationId || navCtx.conversationId === cid)) {
      ensureTurnSummariesLoaded(navCtx);
      const texts = [];
      const domItems = collectUserMessages(pane);
      for (let i = 0; i < navCtx.turns.length; i++) {
        const stepIdx = Number(navCtx.turns[i] && navCtx.turns[i].startStepIndex);
        const info = turnSummaryCache.get((navCtx.conversationId || cid) + ':' + stepIdx);
        if (info && info.fullPrompt) {
          texts.push(info.fullPrompt);
        } else if (domItems.length > 0) {
          const tailIdx = domItems.length - (navCtx.turns.length - i);
          if (tailIdx >= 0 && tailIdx < domItems.length && domItems[tailIdx].fullPrompt) {
            texts.push(domItems[tailIdx].fullPrompt);
          }
        }
      }
      return { texts, turnCount: navCtx.turns.length };
    }
    const domItems = collectUserMessages(pane);
    return {
      texts: domItems.map((it) => it.fullPrompt || ''),
      turnCount: domItems.length
    };
  }

  function resolveEffectiveModes(cid) {
    const base = cid ? modesByCid[cid] || null : null;
    const { texts, turnCount } = getConversationPromptTexts(cid);
    return { modes: applyLocalChatModeCommands(base, texts), turnCount };
  }

  function requestModesIfNeeded(cid, force = false, turnCount = -1) {
    const turnChanged = turnCount > 0 && cid === lastRequestedCid && turnCount !== lastRequestedTurnCount;
    if (!cid || (!force && !turnChanged && cid === lastRequestedCid)) return;
    if (typeof window.__agRequestSessionModes === 'function') {
      lastRequestedCid = cid;
      if (turnCount >= 0) lastRequestedTurnCount = turnCount;
      if (!modeReqStartedAt.has(cid)) modeReqStartedAt.set(cid, Date.now());
      try {
        window.__agRequestSessionModes(cid);
      } catch {}
    }
  }

  function formatModeTitle(name, info, isPonytail, offline) {
    const clickHint = isPonytail
      ? '\n点击循环填入切换指令（full → ultra → lite → stop）'
      : '\n点击填入开关指令（回车生效）';
    if (!info) {
      return offline ? name + '：状态未连接（仍可点击填入指令）' + clickHint : name + '：读取中…' + clickHint;
    }
    const lvl = isPonytail && info.level ? info.level + ' · ' : '';
    if (info.active) {
      if (info.source === 'chat-on') return name + '：已启动（' + lvl + '会话指令开启）' + clickHint;
      if (info.source === 'global') return name + '：已启动（' + lvl + '新会话默认配置）' + clickHint;
      return name + '：已启动（' + lvl + '规则已注入）' + clickHint;
    }
    if (info.source === 'plugin-disabled') return name + '：未启动（插件已禁用，请在插件管理中启用）';
    if (info.source === 'chat-off') return name + '：未启动（会话中已关闭）' + clickHint;
    if (info.source === 'global-off') return name + '：未启动（未配置默认规则）' + clickHint;
    return name + '：未启动（当前会话未加载规则）' + clickHint;
  }

  function handleModePillActivate(modeKey) {
    const cid = getActiveMainCid();
    const { modes } = resolveEffectiveModes(cid);
    const info = modes && modes[modeKey] ? modes[modeKey] : null;
    if (info && info.source === 'plugin-disabled') {
      showToast((modeKey === 'ponytail' ? 'Ponytail' : 'ADHD') + ' 插件已禁用，请先在插件管理中启用', 'warn');
      return;
    }
    const editor = findComposerEditor();
    const curText = getEditorText(editor);
    const cmd =
      modeKey === 'ponytail' ? nextPonytailCommand(info, curText) : nextAdhdCommand(info, curText);
    fillComposerCommand(cmd);
  }

  function ensureModesContainer(btn) {
    const host = (btn && btn.parentElement) || btn;
    if (!host) return null;
    let el = document.getElementById(CONTAINER_ID);
    if (!el) {
      el = document.createElement('div');
      el.id = CONTAINER_ID;
      el.className = 'ag-session-modes';
      el.setAttribute('role', 'group');
      el.setAttribute('aria-label', '会话模式切换');
      el.innerHTML =
        '<button type="button" class="ag-sm-pill" data-mode="ponytail"><span class="ag-sm-dot"></span><span class="ag-sm-label">Ponytail</span></button>' +
        '<button type="button" class="ag-sm-pill" data-mode="adhd"><span class="ag-sm-dot"></span><span class="ag-sm-label">ADHD</span></button>';
      el.addEventListener('click', (e) => {
        if (!e) return;
        const pill = e.target && e.target.closest ? e.target.closest('.ag-sm-pill') : null;
        if (!pill) return;
        e.stopPropagation();
        e.preventDefault();
        const modeKey = pill.getAttribute('data-mode');
        if (modeKey === 'ponytail' || modeKey === 'adhd') {
          handleModePillActivate(modeKey);
        }
      });
    }
    if (host !== btn && typeof getComputedStyle === 'function') {
      try {
        if (getComputedStyle(host).position === 'static') {
          host.style.position = 'relative';
        }
      } catch {}
    }
    if (el.parentElement !== host) {
      try {
        if (host !== btn && btn.nextSibling) {
          host.insertBefore(el, btn.nextSibling);
        } else {
          host.appendChild(el);
        }
      } catch {
        return null;
      }
    }
    if (host !== btn && btn.offsetHeight > 0) {
      el.setAttribute('data-positioned', 'sibling');
      el.style.top = Math.round(btn.offsetTop + btn.offsetHeight / 2) + 'px';
    }
    if (observedBtn !== btn && typeof ResizeObserver !== 'undefined') {
      if (btnRo) {
        try {
          btnRo.disconnect();
        } catch {}
      }
      observedBtn = btn;
      btnRo = new ResizeObserver(() => renderSessionModes());
      try {
        btnRo.observe(btn);
      } catch {}
    }
    return el;
  }

  function updateModePill(pill, label, state, title, disabled) {
    if (!pill) return;
    pill.setAttribute('data-state', state);
    pill.setAttribute('title', title);
    pill.setAttribute('aria-label', title.split('\n')[0]);
    if (disabled) {
      pill.setAttribute('data-disabled', 'true');
    } else {
      pill.removeAttribute('data-disabled');
    }
    const labelEl = pill.querySelector('.ag-sm-label');
    if (labelEl && labelEl.textContent !== label) {
      labelEl.textContent = label;
    }
  }

  function renderSessionModes() {
    if (disposed) return;
    const btn = document.querySelector('[data-testid="settings-button"]');
    if (!btn) return;
    const el = ensureModesContainer(btn);
    if (!el) return;

    const cid = getActiveMainCid();
    const tooNarrow = btn.clientWidth > 0 && btn.clientWidth < MIN_BTN_WIDTH;
    if (!cid || tooNarrow) {
      if (lastRenderSig !== 'hidden') {
        el.hidden = true;
        lastRenderSig = 'hidden';
      }
      return;
    }

    const { modes, turnCount } = resolveEffectiveModes(cid);
    requestModesIfNeeded(cid, false, turnCount);
    const p = modes && modes.ponytail ? modes.ponytail : null;
    const a = modes && modes.adhd ? modes.adhd : null;
    const bridgeMissing = typeof window.__agRequestSessionModes !== 'function';
    const reqStarted = modeReqStartedAt.get(cid) || 0;
    const timedOut = !modes && (bridgeMissing || (reqStarted > 0 && Date.now() - reqStarted >= 3000));

    const pState = p ? (p.active ? 'on' : 'off') : timedOut ? 'off' : 'loading';
    const aState = a ? (a.active ? 'on' : 'off') : timedOut ? 'off' : 'loading';
    const pLabel =
      p && p.active && p.level && p.level !== 'full'
        ? 'Ponytail·' + p.level[0].toUpperCase()
        : 'Ponytail';
    const pTitle = formatModeTitle('Ponytail', p, true, timedOut);
    const aTitle = formatModeTitle('i-have-adhd', a, false, timedOut);
    const pDisabled = Boolean(p && p.source === 'plugin-disabled');
    const aDisabled = Boolean(a && a.source === 'plugin-disabled');

    const sig = [cid, pState, pLabel, pTitle, pDisabled, aState, aTitle, aDisabled].join('|');
    if (sig === lastRenderSig && !el.hidden) return;
    lastRenderSig = sig;
    el.hidden = false;

    updateModePill(el.querySelector('[data-mode="ponytail"]'), pLabel, pState, pTitle, pDisabled);
    updateModePill(el.querySelector('[data-mode="adhd"]'), 'ADHD', aState, aTitle, aDisabled);
  }

  // ==========================================================================
  // Feature 2: Long Conversation "My Prompts" Floating Outline + Alt+Up/Down
  // ==========================================================================
  function getActiveConversationPane() {
    if (document.querySelector(HOME_SEL)) return null;
    const views = Array.from(document.querySelectorAll('[data-testid="conversation-view"]')).filter(isElementVisible);
    if (views.length > 0) {
      if (lastActivePaneEl && lastActivePaneEl.isConnected && views.includes(lastActivePaneEl)) {
        return lastActivePaneEl;
      }
      return views[0];
    }
    const fallback = document.querySelector('[data-main-content-body]');
    return isElementVisible(fallback) ? fallback : null;
  }

  function getReactFiber(el) {
    if (!el || typeof el !== 'object') return null;
    const keys = Object.keys(el);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k.startsWith('__reactFiber$') || k.startsWith('__reactInternalInstance$')) {
        return el[k] || null;
      }
    }
    return null;
  }

  function findNativeNavigatorContext(paneEl) {
    if (!paneEl) return null;
    try {
      const anchor = paneEl.querySelector('[data-testid="autoscroll-viewport"]') || paneEl;
      let f = getReactFiber(anchor);
      for (let d = 0; f && d < 24; d++, f = f.return) {
        const mp = f.memoizedProps;
        if (mp && Array.isArray(mp.turns) && typeof mp.fetchTurns === 'function') {
          return {
            conversationId: String(mp.conversationId || paneEl.getAttribute('data-cascade-id') || '').trim(),
            turns: mp.turns,
            fetchTurns: mp.fetchTurns,
            navigateTo: typeof mp.navigateTo === 'function' ? mp.navigateTo : null
          };
        }
      }
    } catch {}
    return null;
  }

  let fetchTurnsFailedUntil = 0;

  function ensureTurnSummariesLoaded(navCtx) {
    if (disposed || !navCtx || !navCtx.conversationId || !Array.isArray(navCtx.turns)) return;
    if (Date.now() < fetchTurnsFailedUntil) return;
    const cid = navCtx.conversationId;
    const missing = [];
    for (let i = 0; i < navCtx.turns.length; i++) {
      const stepIdx = Number(navCtx.turns[i] && navCtx.turns[i].startStepIndex);
      if (!Number.isInteger(stepIdx) || stepIdx < 0) continue;
      const key = cid + ':' + stepIdx;
      if (!turnSummaryCache.has(key) && !inflightTurnKeys.has(key)) {
        missing.push(stepIdx);
      }
    }
    if (missing.length === 0) return;

    const reqKeys = missing.map((s) => cid + ':' + s);
    for (let i = 0; i < reqKeys.length; i++) inflightTurnKeys.add(reqKeys[i]);

    Promise.resolve()
      .then(() => navCtx.fetchTurns({ conversationId: cid, stepIndices: missing }))
      .then((res) => {
        for (let i = 0; i < reqKeys.length; i++) inflightTurnKeys.delete(reqKeys[i]);
        if (disposed || !res) return;
        const list = Array.isArray(res.turns) ? res.turns : [];
        let added = 0;
        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const stepIdx = Number(item && item.startStepIndex);
          if (!Number.isInteger(stepIdx)) continue;
          const key = cid + ':' + stepIdx;
          if (turnSummaryCache.size >= MAX_TURN_CACHE) {
            const firstKey = turnSummaryCache.keys().next().value;
            if (firstKey !== undefined) turnSummaryCache.delete(firstKey);
          }
          turnSummaryCache.set(key, extractTurnPromptInfo(item));
          added += 1;
        }
        if (added > 0) {
          scheduleRenderAll();
        }
      })
      .catch(() => {
        for (let i = 0; i < reqKeys.length; i++) inflightTurnKeys.delete(reqKeys[i]);
        fetchTurnsFailedUntil = Date.now() + 10000;
      });
  }

  function collectUserMessages(paneEl) {
    if (!paneEl) return [];
    let raw = Array.from(paneEl.querySelectorAll('[data-testid="user-message-content"]'));
    if (raw.length === 0) {
      raw = Array.from(paneEl.querySelectorAll('.agy-user-bubble'));
    }
    const filtered = [];
    const filteredSet = new Set();
    for (let i = 0; i < raw.length; i++) {
      const el = raw[i];
      if (!el || !el.isConnected) continue;
      if (el.closest && (el.closest('[hidden]') || el.closest(EDITOR_SEL) || el.closest('[data-testid="side-question-tab-content"]'))) {
        continue;
      }
      filtered.push(el);
      filteredSet.add(el);
    }
    // O(N) ancestor deduplication
    const dedup = [];
    for (let i = 0; i < filtered.length; i++) {
      const el = filtered[i];
      let nested = false;
      for (let p = el.parentElement; p && p !== paneEl; p = p.parentElement) {
        if (filteredSet.has(p)) {
          nested = true;
          break;
        }
      }
      if (!nested) dedup.push(el);
    }
    return dedup.map((el, idx) => {
      let cached = previewCache ? previewCache.get(el) : undefined;
      if (cached === undefined) {
        const text = cleanSingleLine(el.textContent, 0);
        cached = {
          fullPrompt: text || '（图片 / 附件）',
          preview: text ? cleanSingleLine(text, 80) : '（图片 / 附件）'
        };
        if (previewCache) previewCache.set(el, cached);
      }
      return {
        el,
        idx,
        stepIndex: null,
        fullPrompt: cached.fullPrompt,
        preview: cached.preview,
        replyPreview: '',
        tooltip: formatPromptTooltip(cached.fullPrompt, '')
      };
    });
  }

  function findMountedBubbleForPrompt(paneEl, fullPrompt) {
    if (!paneEl || !fullPrompt || fullPrompt === '（图片 / 附件）') return null;
    const domItems = collectUserMessages(paneEl);
    const needle = cleanSingleLine(fullPrompt, 0);
    if (!needle) return null;
    for (let i = domItems.length - 1; i >= 0; i--) {
      if (domItems[i].fullPrompt === needle) return domItems[i].el;
    }
    const shortNeedle = needle.slice(0, 36);
    if (shortNeedle.length >= 6) {
      for (let i = domItems.length - 1; i >= 0; i--) {
        if (domItems[i].fullPrompt.startsWith(shortNeedle)) return domItems[i].el;
      }
    }
    return null;
  }

  function buildFullOutlineItems(paneEl, navCtx) {
    const cid = navCtx.conversationId;
    const turns = navCtx.turns;
    const domItems = collectUserMessages(paneEl);
    const domByNorm = new Map();
    for (let i = 0; i < domItems.length; i++) {
      const key = domItems[i].fullPrompt;
      if (key && key !== '（图片 / 附件）' && !domByNorm.has(key)) {
        domByNorm.set(key, domItems[i].el);
      }
    }

    const items = [];
    for (let i = 0; i < turns.length; i++) {
      const stepIdx = Number(turns[i] && turns[i].startStepIndex);
      const cacheKey = cid + ':' + stepIdx;
      const info = turnSummaryCache.get(cacheKey);
      let fullPrompt = info ? info.fullPrompt : '';
      let preview = info ? info.preview : '';
      let replyPreview = info ? info.replyPreview : '';
      let matchedEl = fullPrompt ? domByNorm.get(fullPrompt) || null : null;

      // Before fetchTurns completes, fill trailing turns directly from mounted DOM bubbles for zero flicker
      if (!info && domItems.length > 0) {
        const tailIdx = domItems.length - (turns.length - i);
        if (tailIdx >= 0 && tailIdx < domItems.length) {
          fullPrompt = domItems[tailIdx].fullPrompt;
          preview = domItems[tailIdx].preview;
          matchedEl = domItems[tailIdx].el;
        }
      }
      if (!preview) {
        preview = '第 ' + (i + 1) + ' 轮提问…';
        fullPrompt = preview;
      }
      items.push({
        el: matchedEl,
        idx: i,
        stepIndex: Number.isInteger(stepIdx) ? stepIdx : null,
        fullPrompt,
        preview,
        replyPreview,
        tooltip: formatPromptTooltip(fullPrompt, replyPreview)
      });
    }
    return items;
  }

  function renderQnavList(root) {
    if (!root || lastRenderedListSig === lastOutlineSig) return;
    const listEl = root.querySelector('.ag-qnav-list');
    if (!listEl) return;
    lastRenderedListSig = lastOutlineSig;
    listEl.textContent = '';
    for (let i = 0; i < cachedOutlineItems.length; i++) {
      const it = cachedOutlineItems[i];
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ag-qnav-item';
      btn.setAttribute('data-idx', String(i));
      btn.title = it.tooltip || it.preview;

      const idxSpan = document.createElement('span');
      idxSpan.className = 'ag-qnav-idx';
      idxSpan.textContent = String(i + 1);

      const txtSpan = document.createElement('span');
      txtSpan.className = 'ag-qnav-txt';
      txtSpan.textContent = it.preview;

      btn.appendChild(idxSpan);
      btn.appendChild(txtSpan);
      listEl.appendChild(btn);
    }
  }

  function ensureQnavRoot() {
    let root = document.getElementById(QNAV_ID);
    if (!root && document.body) {
      root = document.createElement('aside');
      root.id = QNAV_ID;
      root.setAttribute('aria-label', '我的提问导航');
      root.innerHTML =
        '<div class="ag-qnav-panel">' +
        '<div class="ag-qnav-hdr"><span class="ag-qnav-title">我的提问</span><kbd class="ag-qnav-kbd">Alt+↑↓</kbd></div>' +
        '<div class="ag-qnav-list"></div>' +
        '</div>' +
        '<button type="button" class="ag-qnav-rail" aria-expanded="false" aria-label="展开我的提问目录" title="悬停或点击展开提问目录（Alt+↑/↓ 切换）"></button>';

      const setOpen = (open, restoreFocus = false) => {
        if (qnavLeaveTimer) {
          clearTimeout(qnavLeaveTimer);
          qnavLeaveTimer = null;
        }
        isQnavOpen = Boolean(open);
        const railBtn = root.querySelector('.ag-qnav-rail');
        if (railBtn) railBtn.setAttribute('aria-expanded', isQnavOpen ? 'true' : 'false');
        if (isQnavOpen) {
          renderQnavList(root);
          root.setAttribute('data-open', 'true');
          syncQnavActiveState(true);
        } else {
          root.removeAttribute('data-open');
          if (restoreFocus && railBtn && typeof railBtn.focus === 'function') {
            try { railBtn.focus(); } catch {}
          }
        }
      };
      setQnavOpenFn = setOpen;

      root.addEventListener('mouseenter', () => setOpen(true));
      root.addEventListener('mouseleave', () => {
        if (qnavLeaveTimer) clearTimeout(qnavLeaveTimer);
        qnavLeaveTimer = setTimeout(() => {
          qnavLeaveTimer = null;
          setOpen(false);
        }, 180);
      });
      root.addEventListener('click', (e) => {
        const itemBtn = e.target && e.target.closest ? e.target.closest('.ag-qnav-item') : null;
        if (itemBtn) {
          e.preventDefault();
          e.stopPropagation();
          const idx = Number(itemBtn.getAttribute('data-idx'));
          if (Number.isInteger(idx) && cachedOutlineItems[idx]) {
            jumpToOutlineIndex(idx, false);
            setOpen(false);
          }
          return;
        }
        const rail = e.target && e.target.closest ? e.target.closest('.ag-qnav-rail') : null;
        if (rail) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(!isQnavOpen);
        }
      });
      document.body.appendChild(root);
    }
    return root;
  }

  function flashMessageTarget(el) {
    if (!el || !el.isConnected) return;
    const bubble = el.closest('.agy-user-bubble') || el;
    bubble.classList.remove('ag-qnav-target-flash');
    void bubble.offsetWidth;
    bubble.classList.add('ag-qnav-target-flash');
    setTimeout(() => {
      try {
        bubble.classList.remove('ag-qnav-target-flash');
      } catch {}
    }, 1250);
  }

  function scheduleCrossPageFlash(paneEl, fullPrompt) {
    if (pendingJumpFlashTimer) {
      clearInterval(pendingJumpFlashTimer);
      pendingJumpFlashTimer = null;
    }
    if (!paneEl || !fullPrompt) return;
    let attempts = 0;
    pendingJumpFlashTimer = setInterval(() => {
      attempts += 1;
      if (disposed || attempts > 16 || !paneEl.isConnected) {
        clearInterval(pendingJumpFlashTimer);
        pendingJumpFlashTimer = null;
        return;
      }
      const targetEl = findMountedBubbleForPrompt(paneEl, fullPrompt);
      if (targetEl) {
        clearInterval(pendingJumpFlashTimer);
        pendingJumpFlashTimer = null;
        flashMessageTarget(targetEl);
      }
    }, 120);
  }

  function jumpToOutlineIndex(idx, announce) {
    const item = cachedOutlineItems[idx];
    if (!item) return;
    const pane = getActiveConversationPane();
    const liveEl =
      (item.el && item.el.isConnected ? item.el : null) ||
      (pane ? findMountedBubbleForPrompt(pane, item.fullPrompt) : null);
    const reduceMotion = Boolean(
      typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );

    if (liveEl) {
      try {
        liveEl.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
      } catch {
        try {
          liveEl.scrollIntoView(true);
        } catch {}
      }
      flashMessageTarget(liveEl);
    } else if (pane) {
      let jumped = false;
      try {
        const nativeBtn = pane.querySelector(
          '[data-testid="conversation-navigator"] button[data-testid="conversation-navigator-turn"][data-turn-index="' +
            idx +
            '"]'
        );
        if (nativeBtn && typeof nativeBtn.click === 'function') {
          nativeBtn.click();
          jumped = true;
        }
      } catch {}
      if (!jumped && item.stepIndex !== null) {
        const navCtx = findNativeNavigatorContext(pane);
        if (navCtx && typeof navCtx.navigateTo === 'function') {
          try {
            navCtx.navigateTo(item.stepIndex);
            jumped = true;
          } catch {}
        }
      }
      if (!jumped) return;
      scheduleCrossPageFlash(pane, item.fullPrompt);
    } else {
      return;
    }

    cachedActiveIdx = idx;
    applyQnavActiveDom(idx, false);
    if (announce) {
      const shortPreview = item.preview.length > 26 ? item.preview.slice(0, 26) + '…' : item.preview;
      showToast('#' + (idx + 1) + '/' + cachedOutlineItems.length + ' · ' + shortPreview, 'info', 1400);
    }
  }

  function applyQnavActiveDom(activeIdx, scrollPanelItem) {
    const root = document.getElementById(QNAV_ID);
    if (!root) return;
    const ticks = root.querySelectorAll('.ag-qnav-tick');
    let bestTick = null;
    let bestDist = Infinity;
    for (let i = 0; i < ticks.length; i++) {
      const dist = Math.abs(Number(ticks[i].getAttribute('data-idx')) - activeIdx);
      if (dist < bestDist) {
        bestDist = dist;
        bestTick = ticks[i];
      }
      ticks[i].removeAttribute('data-active');
    }
    if (bestTick && activeIdx >= 0) {
      bestTick.setAttribute('data-active', 'true');
    }
    const items = root.querySelectorAll('.ag-qnav-item');
    for (let i = 0; i < items.length; i++) {
      const idx = Number(items[i].getAttribute('data-idx'));
      if (idx === activeIdx) {
        items[i].setAttribute('data-active', 'true');
        if (scrollPanelItem) {
          try {
            items[i].scrollIntoView({ block: 'nearest' });
          } catch {}
        }
      } else {
        items[i].removeAttribute('data-active');
      }
    }
  }

  function getCurrentActiveTurnIdx(pane, items) {
    if (!pane || !Array.isArray(items) || items.length === 0) return -1;
    try {
      const activeNativeBtn = pane.querySelector(
        '[data-testid="conversation-navigator"] button[data-testid="conversation-navigator-turn"][data-active="true"], [data-testid="conversation-navigator"] button[data-testid="conversation-navigator-turn"][aria-current="true"]'
      );
      if (activeNativeBtn) {
        const nativeIdx = Number(activeNativeBtn.getAttribute('data-turn-index'));
        if (Number.isInteger(nativeIdx) && nativeIdx >= 0 && nativeIdx < items.length) {
          return nativeIdx;
        }
      }
    } catch {}
    const pr = pane.getBoundingClientRect();
    const anchorY = pr.top + Math.min(180, pr.height * 0.34);
    const tops = items.map((it) => (it.el && it.el.isConnected ? it.el.getBoundingClientRect().top : Infinity));
    const idx = computeActiveTurnIndex(tops, anchorY);
    return idx >= 0 ? idx : items.length - 1;
  }

  function syncQnavActiveState(scrollPanelItem = false) {
    if (disposed || cachedOutlineItems.length < 2) return;
    const pane = getActiveConversationPane();
    if (!pane) return;
    const nextIdx = getCurrentActiveTurnIdx(pane, cachedOutlineItems);
    if (nextIdx !== cachedActiveIdx || scrollPanelItem) {
      cachedActiveIdx = nextIdx;
      applyQnavActiveDom(nextIdx, scrollPanelItem);
    }
  }

  function renderPromptOutline() {
    if (disposed || !document.body) return;
    const root = ensureQnavRoot();
    if (!root) return;

    const pane = !isModalOpen() ? getActiveConversationPane() : null;
    if (!pane) {
      if (isQnavOpen && setQnavOpenFn) setQnavOpenFn(false);
      root.hidden = true;
      cachedOutlineItems = [];
      lastOutlinePaneEl = null;
      lastOutlineSig = '';
      lastRenderedListSig = '';
      return;
    }

    const pr = pane.getBoundingClientRect();
    if (pr.width < 360 || pr.height < 220) {
      if (isQnavOpen && setQnavOpenFn) setQnavOpenFn(false);
      root.hidden = true;
      return;
    }

    const navCtx = findNativeNavigatorContext(pane);
    let items;
    if (navCtx && Array.isArray(navCtx.turns) && navCtx.turns.length >= 2) {
      ensureTurnSummariesLoaded(navCtx);
      items = buildFullOutlineItems(pane, navCtx);
      lastOutlinePaneEl = pane;
      lastBubbleQuickSig = 'nav:' + navCtx.conversationId + ':' + navCtx.turns.length;
    } else {
      let rawNodes = pane.querySelectorAll('[data-testid="user-message-content"]');
      let selTag = 'u';
      if (rawNodes.length === 0) {
        rawNodes = pane.querySelectorAll('.agy-user-bubble');
        selTag = 'b';
      }
      const lastNode = rawNodes.length > 0 ? rawNodes[rawNodes.length - 1] : null;
      const quickSig = selTag + ':' + rawNodes.length + ':' + (lastNode ? String(lastNode.textContent || '').length : 0);
      items =
        lastOutlinePaneEl === pane &&
        quickSig === lastBubbleQuickSig &&
        cachedOutlineItems.length > 0 &&
        cachedOutlineItems[cachedOutlineItems.length - 1].el &&
        cachedOutlineItems[cachedOutlineItems.length - 1].el.isConnected
          ? cachedOutlineItems
          : collectUserMessages(pane);
      lastOutlinePaneEl = pane;
      lastBubbleQuickSig = quickSig;
    }

    cachedOutlineItems = items;
    if (items.length < 2) {
      if (isQnavOpen && setQnavOpenFn) setQnavOpenFn(false);
      root.hidden = true;
      lastOutlineSig = '';
      lastRenderedListSig = '';
      return;
    }

    root.hidden = false;
    const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
    // Leave 14px clearance inside pane right edge so scrollbar dragging never collides with rail hover
    const rightPx = Math.max(14, Math.round(vw - pr.right + 14));
    const centerTop = Math.round(
      Math.max(pr.top + 80, Math.min(pr.top + pr.height * 0.44, pr.bottom - 140))
    );
    root.style.right = rightPx + 'px';
    root.style.top = centerTop + 'px';
    root.style.transform = 'translateY(-50%)';

    const sig = items.length + '|' + items.map((it) => it.preview + '\u0002' + (it.replyPreview || '')).join('\u0001');
    const outlineChanged = sig !== lastOutlineSig;
    if (outlineChanged) {
      lastOutlineSig = sig;
      const titleEl = root.querySelector('.ag-qnav-title');
      if (titleEl) titleEl.textContent = '我的提问 (' + items.length + ')';

      const railEl = root.querySelector('.ag-qnav-rail');
      if (railEl) {
        railEl.textContent = '';

        // Cap visual rail ticks to 24 evenly sampled markers for long chats while panel lists all lazily
        const maxTicks = 24;
        const step = items.length > maxTicks ? (items.length - 1) / (maxTicks - 1) : 1;
        const tickIdxs = new Set();
        for (let k = 0; k < Math.min(items.length, maxTicks); k++) {
          tickIdxs.add(Math.round(k * step));
        }

        for (let i = 0; i < items.length; i++) {
          if (tickIdxs.has(i)) {
            const tick = document.createElement('span');
            tick.className = 'ag-qnav-tick';
            tick.setAttribute('data-idx', String(i));
            railEl.appendChild(tick);
          }
        }
      }
      if (isQnavOpen) {
        renderQnavList(root);
      }
      syncQnavActiveState(false);
    } else if (isQnavOpen) {
      syncQnavActiveState(false);
    }
  }

  function onGlobalKeyDown(e) {
    if (disposed || !e || e.isComposing) return;
    if (e.key === 'Escape' && isQnavOpen && setQnavOpenFn) {
      const root = document.getElementById(QNAV_ID);
      const focusInPanel = Boolean(root && document.activeElement && root.contains && root.contains(document.activeElement));
      e.preventDefault();
      e.stopPropagation();
      setQnavOpenFn(false, focusInPanel);
      return;
    }
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
    if (e.key !== 'ArrowUp' && e.key !== 'ArrowDown') return;
    if (isModalOpen() || hasOpenPopupMenu()) return;
    const focusTarget = (e.target && e.target.closest ? e.target : null) || document.activeElement;
    if (focusTarget && focusTarget.closest && focusTarget.closest(KEY_GUARD_SEL)) return;

    const pane = getActiveConversationPane();
    if (!pane) return;
    const navCtx = findNativeNavigatorContext(pane);
    let items;
    if (navCtx && Array.isArray(navCtx.turns) && navCtx.turns.length >= 2) {
      ensureTurnSummariesLoaded(navCtx);
      items = buildFullOutlineItems(pane, navCtx);
    } else {
      items = collectUserMessages(pane);
    }
    if (items.length < 2) return;
    cachedOutlineItems = items;

    e.preventDefault();
    e.stopPropagation();

    const curIdx = getCurrentActiveTurnIdx(pane, items);
    const nextIdx =
      e.key === 'ArrowUp' ? Math.max(0, curIdx - 1) : Math.min(items.length - 1, curIdx + 1);
    jumpToOutlineIndex(nextIdx, true);
  }

  function onTrackActivePane(e) {
    const t = e && e.target;
    if (isQnavOpen && setQnavOpenFn && e && e.type === 'pointerdown') {
      if (!t || !t.closest || !t.closest('#' + QNAV_ID)) {
        setQnavOpenFn(false);
      }
    }
    if (!t || !t.closest) return;
    const cv = t.closest('[data-testid="conversation-view"]');
    if (cv && cv !== lastActivePaneEl) {
      lastActivePaneEl = cv;
      scheduleRenderAll();
    }
  }

  function onGlobalScroll(e) {
    if (disposed || scrollRaf || cachedOutlineItems.length < 2) return;
    const t = e && e.target;
    if (t && t !== document && t !== window && t.nodeType === 1) {
      const pane = getActiveConversationPane();
      if (!pane || (t !== pane && (!pane.contains || !pane.contains(t)))) return;
    }
    scrollRaf = requestAnimationFrame(() => {
      scrollRaf = 0;
      syncQnavActiveState(false);
    });
  }

  function onGlobalResize() {
    scheduleRenderAll();
  }

  // ==========================================================================
  // Feature 3: Local File Chip Actions (External Browser + File Explorer)
  // ==========================================================================
  function localPathToFileUrl(localPath) {
    const normalized = String(localPath || '').replace(/\\/g, '/');
    if (!normalized) return '';
    const prefix = /^[a-zA-Z]:\//.test(normalized) ? 'file:///' : normalized.startsWith('/') ? 'file://' : '';
    if (!prefix) return '';
    const encoded = normalized
      .split('/')
      .map((seg, i) => (i === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
      .join('/');
    return prefix + encoded;
  }

  function stripLineSuffix(p) {
    return String(p || '').replace(/(?::\d+){1,2}$/, '');
  }

  function parseLocalFileCandidate(raw) {
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > 2048 || /[\x00-\x1f]/.test(trimmed)) return null;

    if (/^file:\/\//i.test(trimmed)) {
      try {
        const u = new URL(trimmed);
        if (u.protocol !== 'file:') return null;
        if (u.hostname && u.hostname.toLowerCase() !== 'localhost') return null;
        let decodedPath = decodeURIComponent(u.pathname || '');
        if (/^\/[a-zA-Z]:[\\/]/.test(decodedPath)) decodedPath = decodedPath.slice(1);
        decodedPath = stripLineSuffix(decodedPath);
        if (!decodedPath || decodedPath.startsWith('\\\\') || decodedPath.startsWith('//')) return null;
        const base = decodedPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
        if (!base || /^[a-zA-Z]:$/.test(base)) return null;
        const cleanFileUrl = localPathToFileUrl(decodedPath);
        if (!cleanFileUrl) return null;
        const hash = u.hash && !/[\x00-\x1f]/.test(u.hash) ? u.hash : '';
        return {
          kind: 'local',
          target: cleanFileUrl + hash,
          fileUrl: cleanFileUrl,
          copyText: decodedPath,
          label: base,
          canOpenInBrowser: ALLOWED_LOCAL_BROWSER_EXT_RE.test(decodedPath)
        };
      } catch {
        return null;
      }
    }

    if (/^[a-zA-Z]:[\\/]/.test(trimmed) || (trimmed.startsWith('/') && !trimmed.startsWith('//'))) {
      const hashIdx = trimmed.indexOf('#');
      const rawNoHash = hashIdx > 0 ? trimmed.slice(0, hashIdx) : trimmed;
      const hash = hashIdx > 0 ? trimmed.slice(hashIdx) : '';
      const cleanPath = stripLineSuffix(rawNoHash.split('?')[0]);
      if (!cleanPath || cleanPath.startsWith('\\\\') || cleanPath.startsWith('//')) return null;
      const base = cleanPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
      if (!base || /^[a-zA-Z]:$/.test(base)) return null;
      const cleanFileUrl = localPathToFileUrl(cleanPath);
      if (!cleanFileUrl) return null;
      return {
        kind: 'local',
        target: cleanFileUrl + hash,
        fileUrl: cleanFileUrl,
        copyText: cleanPath,
        label: base,
        canOpenInBrowser: ALLOWED_LOCAL_BROWSER_EXT_RE.test(cleanPath)
      };
    }

    return null;
  }

  function findTargetInProps(rootObj, hintName) {
    if (!rootObj || typeof rootObj !== 'object') return null;
    const hintLow = String(hintName || '').trim().toLowerCase();
    const seen = typeof WeakSet !== 'undefined' ? new WeakSet() : null;
    let visited = 0;
    let best = null;
    let bestScore = -1;

    const visit = (val, depth, keyName) => {
      if (visited >= 120 || depth > 4 || val == null) return;
      visited += 1;
      if (typeof val === 'string') {
        const parsed = parseLocalFileCandidate(val);
        if (!parsed) return;
        let score = 1;
        if (keyName && PATH_PROP_KEYS.has(keyName)) score += 10;
        if (hintLow) {
          const lblLow = String(parsed.label || '').toLowerCase();
          const pathLow = String(parsed.copyText || '').toLowerCase();
          if (lblLow === hintLow) score += 25;
          else if (pathLow.includes(hintLow)) score += 15;
        }
        if (score > bestScore) {
          bestScore = score;
          best = parsed;
        }
        return;
      }
      if (typeof val !== 'object') return;
      if (val.nodeType !== undefined || val === window || val === document) return;
      if (seen) {
        if (seen.has(val)) return;
        seen.add(val);
      }
      if (Array.isArray(val)) {
        const cap = Math.min(val.length, 16);
        for (let i = 0; i < cap; i++) visit(val[i], depth + 1, keyName);
        return;
      }
      const keys = Object.keys(val);
      const cap = Math.min(keys.length, 32);
      for (let i = 0; i < cap; i++) {
        const k = keys[i];
        if (!k || k.startsWith('__') || SKIP_PROP_KEYS.has(k)) continue;
        let child;
        try {
          child = val[k];
        } catch {
          continue;
        }
        visit(child, depth + 1, k);
      }
    };

    visit(rootObj, 0, '');
    return best;
  }

  function extractHintFilename(el) {
    const raw = cleanSingleLine(el && el.textContent, 260);
    if (!raw) return '';
    const m = raw.match(HINT_FILENAME_RE);
    return m && m[1] ? m[1] : '';
  }

  function extractLocalFileTarget(rawTargetEl) {
    const el =
      rawTargetEl && rawTargetEl.nodeType === 1
        ? rawTargetEl
        : rawTargetEl && rawTargetEl.parentElement
        ? rawTargetEl.parentElement
        : null;
    if (!el || !el.closest) return null;
    if (el.closest(LINK_SKIP_SCOPE_SEL)) return null;

    let chip = el.closest(LINK_CHIP_SEL);
    let fromTextFallback = false;
    if (!chip && el.closest('[data-markdown-root]')) {
      const btn = el.closest('button, [role="button"]');
      if (btn && extractHintFilename(btn)) {
        chip = btn;
        fromTextFallback = true;
      }
    }
    if (!chip) return null;

    const hintName = extractHintFilename(chip) || extractHintFilename(el);

    const attrNodes = [chip];
    const parentAnchor = chip.closest('a[href^="file:"]');
    if (parentAnchor && parentAnchor !== chip) attrNodes.push(parentAnchor);
    if (typeof chip.querySelector === 'function') {
      const inner = chip.querySelector('a[href^="file:"], [data-path], [data-file-path], [data-uri], [data-href^="file:"]');
      if (inner && inner !== chip) attrNodes.push(inner);
    }

    const attrNames = ['href', 'data-href', 'data-uri', 'data-path', 'data-file-path', 'title', 'aria-label'];
    for (let i = 0; i < attrNodes.length; i++) {
      const node = attrNodes[i];
      if (!node || typeof node.getAttribute !== 'function') continue;
      for (let j = 0; j < attrNames.length; j++) {
        const parsed = parseLocalFileCandidate(node.getAttribute(attrNames[j]));
        if (parsed) return parsed;
      }
    }

    const roots = [el];
    if (chip !== el) roots.push(chip);
    for (let r = 0; r < roots.length; r++) {
      let f = getReactFiber(roots[r]);
      for (let d = 0; f && d < 16; d++, f = f.return) {
        const sn = f.stateNode;
        if (
          sn &&
          sn.nodeType === 1 &&
          typeof sn.matches === 'function' &&
          sn.matches('[data-markdown-root], [data-testid="conversation-view"]')
        ) {
          break;
        }
        const hit = findTargetInProps(f.memoizedProps, hintName);
        if (hit) {
          if (fromTextFallback && hintName && hit.label.toLowerCase() !== hintName.toLowerCase()) {
            continue;
          }
          return hit;
        }
      }
    }

    return null;
  }

  function isWindowsHost() {
    const de = document.documentElement;
    const osAttr = de && typeof de.getAttribute === 'function' ? de.getAttribute('data-ag-os') || '' : '';
    if (osAttr) return /^win/i.test(osAttr);
    const plat = typeof navigator !== 'undefined' && navigator.platform ? navigator.platform : '';
    return /win/i.test(plat);
  }

  function copyTextToClipboard(text) {
    const s = String(text || '');
    if (!s) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      navigator.clipboard.writeText(s).catch(() => fallbackCopyText(s));
      return;
    }
    fallbackCopyText(s);
  }

  function fallbackCopyText(text) {
    try {
      if (!document.body) return;
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      ta.style.pointerEvents = 'none';
      document.body.appendChild(ta);
      ta.focus();
      ta.select();
      try {
        document.execCommand('copy');
      } catch {}
      ta.remove();
    } catch {}
  }

  function getSelectedTextSafe() {
    try {
      const sel = window.getSelection ? window.getSelection() : null;
      return sel ? String(sel.toString() || '').trim() : '';
    } catch {
      return '';
    }
  }

  function openLocalFileInBrowser(info) {
    if (!info || !info.target || !info.canOpenInBrowser) return false;
    if (typeof window.__agOpenLocalFile !== 'function') {
      showToast('请双击重启 AntigravityCodexThemeDaemon.vbs 以启用外部浏览器打开本地文件', 'warn', 3600);
      return false;
    }
    const reqId = 'ol-' + Date.now() + '-' + ++openLocalReqSeq;
    const timeoutId = setTimeout(() => {
      pendingOpenLocalReqs.delete(reqId);
    }, 6000);
    pendingOpenLocalReqs.set(reqId, { info, timeoutId });
    try {
      window.__agOpenLocalFile(JSON.stringify({ reqId, target: info.target }));
      return true;
    } catch {
      clearTimeout(timeoutId);
      pendingOpenLocalReqs.delete(reqId);
      showToast('调用外部浏览器失败', 'warn');
      return false;
    }
  }

  function revealLocalFileInExplorer(info) {
    if (!info || !info.fileUrl) return false;
    if (!window.electronNative || typeof window.electronNative.revealInFilePicker !== 'function') {
      showToast('当前环境不支持在资源管理器中打开', 'warn');
      return false;
    }
    Promise.resolve()
      .then(() => window.electronNative.revealInFilePicker(info.fileUrl))
      .catch(() => {
        showToast('在资源管理器中打开失败：' + cleanSingleLine(info.label, 48), 'warn', 2400);
      });
    return true;
  }

  const onOpenLocalFileResult = (reqId, res) => {
    if (disposed || !reqId) return;
    const entry = pendingOpenLocalReqs.get(reqId);
    if (!entry) return;
    clearTimeout(entry.timeoutId);
    pendingOpenLocalReqs.delete(reqId);
    const label = cleanSingleLine(entry.info && entry.info.label, 48) || '文件';
    if (res && res.ok) {
      showToast('已在外部浏览器打开 ' + label);
      return;
    }
    const reason = res && res.reason ? String(res.reason) : '';
    if (reason === 'not-found') {
      showToast('未找到本地文件：' + label, 'warn', 2600);
    } else if (reason === 'disallowed-ext') {
      showToast('该文件类型不支持在外部浏览器打开', 'warn', 2600);
    } else {
      showToast('外部浏览器打开失败：' + label, 'warn', 2600);
    }
  };
  window.__ag_on_open_local_file = onOpenLocalFileResult;

  function onExternalLinkContextMenu(e) {
    if (disposed || !e || !isWindowsHost()) return;
    if (!window.electronNative || typeof window.electronNative.showContextMenu !== 'function') return;
    const info = extractLocalFileTarget(e.target);
    if (!info) return;

    const canReveal = typeof window.electronNative.revealInFilePicker === 'function';
    if (!info.canOpenInBrowser && !canReveal) return;

    e.preventDefault();
    e.stopImmediatePropagation();

    const selText = getSelectedTextSafe();
    const copyPayload = selText || info.copyText || info.label;
    const menuItems = [
      { id: 'copy', label: '复制', type: 'normal', disabled: false, checked: false, accelerator: undefined }
    ];
    if (info.canOpenInBrowser) {
      menuItems.push({
        id: 'open-external-browser',
        label: '在外部浏览器打开',
        type: 'normal',
        disabled: false,
        checked: false,
        accelerator: undefined
      });
    }
    if (canReveal) {
      menuItems.push({
        id: 'reveal-in-explorer',
        label: '在资源管理器中打开',
        type: 'normal',
        disabled: false,
        checked: false,
        accelerator: undefined
      });
    }

    Promise.resolve()
      .then(() => window.electronNative.showContextMenu(menuItems))
      .then((picked) => {
        if (disposed || !picked) return;
        if (picked === 'copy') {
          copyTextToClipboard(copyPayload);
          showToast('已复制', 'info', 1200);
        } else if (picked === 'open-external-browser') {
          openLocalFileInBrowser(info);
        } else if (picked === 'reveal-in-explorer') {
          revealLocalFileInExplorer(info);
        }
      })
      .catch(() => {});
  }

  function onExternalLinkAltClick(e) {
    if (disposed || !e || !isWindowsHost()) return;
    if (!e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.button !== 0) return;
    const info = extractLocalFileTarget(e.target);
    if (!info) return;
    if (info.canOpenInBrowser) {
      e.preventDefault();
      e.stopImmediatePropagation();
      openLocalFileInBrowser(info);
    } else if (window.electronNative && typeof window.electronNative.revealInFilePicker === 'function') {
      e.preventDefault();
      e.stopImmediatePropagation();
      revealLocalFileInExplorer(info);
    }
  }

  // ==========================================================================
  // Unified Render Loop, Hooks & Clean Teardown
  // ==========================================================================
  function renderAll() {
    if (disposed) return;
    renderSessionModes();
    renderPromptOutline();
  }

  function scheduleRenderAll() {
    if (disposed || obsTimer) return;
    obsTimer = setTimeout(() => {
      obsTimer = null;
      renderAll();
    }, 100);
  }

  const setter = (cid, modes) => {
    if (disposed || !cid || !modes) return;
    modesByCid[cid] = modes;
    renderSessionModes();
  };
  window.__ag_set_session_modes = setter;

  const origRouteChange =
    typeof window.__ag_on_route_change === 'function' ? window.__ag_on_route_change : null;
  const wrappedRouteChange = function () {
    const res = origRouteChange ? origRouteChange.apply(this, arguments) : undefined;
    scheduleRenderAll();
    return res;
  };
  if (origRouteChange) {
    window.__ag_on_route_change = wrappedRouteChange;
  }

  const SELF_MUTATION_SEL = '#' + CONTAINER_ID + ', #' + QNAV_ID + ', #' + TOAST_ID;
  const observer =
    typeof MutationObserver !== 'undefined'
      ? new MutationObserver((mutations) => {
          for (let i = 0; i < mutations.length; i++) {
            const t = mutations[i] && mutations[i].target;
            const el = t && t.nodeType === 1 ? t : t && t.parentElement;
            if (!el || !el.closest || !el.closest(SELF_MUTATION_SEL)) {
              scheduleRenderAll();
              return;
            }
          }
        })
      : null;
  if (observer && document.body) {
    try {
      observer.observe(document.body, { childList: true, subtree: true });
    } catch {}
  }

  const onPop = () => scheduleRenderAll();
  window.addEventListener('popstate', onPop);
  window.addEventListener('resize', onGlobalResize);
  window.addEventListener('keydown', onGlobalKeyDown, true);
  window.addEventListener('scroll', onGlobalScroll, true);
  document.addEventListener('pointerdown', onTrackActivePane, true);
  document.addEventListener('focusin', onTrackActivePane, true);
  document.addEventListener('contextmenu', onExternalLinkContextMenu, true);
  document.addEventListener('click', onExternalLinkAltClick, true);

  const pollTimer = setInterval(() => {
    if (!document.hidden) renderAll();
  }, 1500);

  renderAll();
  const initialCid = getActiveMainCid();
  if (initialCid) requestModesIfNeeded(initialCid, true);

  if (ctx && typeof ctx.onCleanup === 'function') {
    ctx.onCleanup(() => {
      disposed = true;
      if (obsTimer) clearTimeout(obsTimer);
      if (toastTimer) clearTimeout(toastTimer);
      if (qnavLeaveTimer) clearTimeout(qnavLeaveTimer);
      if (pendingJumpFlashTimer) clearInterval(pendingJumpFlashTimer);
      if (scrollRaf && typeof cancelAnimationFrame === 'function') {
        try {
          cancelAnimationFrame(scrollRaf);
        } catch {}
      }
      clearInterval(pollTimer);
      window.removeEventListener('popstate', onPop);
      window.removeEventListener('resize', onGlobalResize);
      window.removeEventListener('keydown', onGlobalKeyDown, true);
      window.removeEventListener('scroll', onGlobalScroll, true);
      document.removeEventListener('pointerdown', onTrackActivePane, true);
      document.removeEventListener('focusin', onTrackActivePane, true);
      document.removeEventListener('contextmenu', onExternalLinkContextMenu, true);
      document.removeEventListener('click', onExternalLinkAltClick, true);
      for (const entry of pendingOpenLocalReqs.values()) {
        try {
          clearTimeout(entry.timeoutId);
        } catch {}
      }
      pendingOpenLocalReqs.clear();
      if (window.__ag_on_open_local_file === onOpenLocalFileResult) {
        try {
          delete window.__ag_on_open_local_file;
        } catch {
          window.__ag_on_open_local_file = null;
        }
      }
      if (observer) {
        try {
          observer.disconnect();
        } catch {}
      }
      if (btnRo) {
        try {
          btnRo.disconnect();
        } catch {}
      }
      if (window.__ag_set_session_modes === setter) {
        try {
          delete window.__ag_set_session_modes;
        } catch {
          window.__ag_set_session_modes = null;
        }
      }
      if (origRouteChange && window.__ag_on_route_change === wrappedRouteChange) {
        window.__ag_on_route_change = origRouteChange;
      }
      for (const id of [CONTAINER_ID, QNAV_ID, TOAST_ID]) {
        try {
          const el = document.getElementById(id);
          if (el) el.remove();
        } catch {}
      }
    });
  }
})();
