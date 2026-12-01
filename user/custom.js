/**
 * antigravity-codex-theme · User Custom Runtime Hook (Hot-Reloaded)
 *
 * 1. Clickable `Ponytail` / `ADHD` mode pills in the Settings row (cycle/toggle into composer)
 * 2. Hover-reveal "My Prompts" outline rail + Alt+ArrowUp/ArrowDown jump navigation
 *
 * Zero core/ edits. All observers, timers, hooks, and DOM nodes clean up via ctx.onCleanup.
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
  const previewCache = typeof WeakMap !== 'undefined' ? new WeakMap() : null;
  const KEY_GUARD_SEL = '.monaco-editor, .monaco-diff-editor, .xterm, textarea, input';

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

  function requestModesIfNeeded(cid, force = false) {
    if (!cid || (!force && cid === lastRequestedCid)) return;
    if (typeof window.__agRequestSessionModes === 'function') {
      lastRequestedCid = cid;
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
    const modes = cid ? modesByCid[cid] : null;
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

    requestModesIfNeeded(cid, false);
    const modes = modesByCid[cid] || null;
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

  // shortcut: reads mounted DOM user bubbles only; if Antigravity virtualizes very old turns out of DOM, upgrade to query SQLite via user daemon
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
      let preview = previewCache ? previewCache.get(el) : undefined;
      if (preview === undefined) {
        const text = String(el.textContent || '').replace(/\s+/g, ' ').trim();
        preview = text ? (text.length > 56 ? text.slice(0, 56) + '…' : text) : '（图片 / 附件）';
        if (previewCache) previewCache.set(el, preview);
      }
      return { el, idx, preview };
    });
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
      btn.title = it.preview;

      const idxSpan = document.createElement('span');
      idxSpan.className = 'ag-qnav-idx';
      idxSpan.textContent = String(i + 1);

      const txtSpan = document.createElement('span');
      txtSpan.className = 'ag-qnav-txt';
      // Exempt from codex-theme i18n engine so English user prompts stay verbatim
      txtSpan.setAttribute('data-testid', 'conversation-navigator-turn');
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

  function jumpToOutlineIndex(idx, announce) {
    const item = cachedOutlineItems[idx];
    if (!item || !item.el || !item.el.isConnected) return;
    const reduceMotion = Boolean(
      typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
    try {
      item.el.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'center' });
    } catch {
      try {
        item.el.scrollIntoView(true);
      } catch {}
    }
    flashMessageTarget(item.el);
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

  function syncQnavActiveState(scrollPanelItem = false) {
    if (disposed || cachedOutlineItems.length < 2) return;
    const pane = getActiveConversationPane();
    if (!pane) return;
    const pr = pane.getBoundingClientRect();
    const anchorY = pr.top + Math.min(180, pr.height * 0.34);
    const tops = cachedOutlineItems.map((it) => (it.el.isConnected ? it.el.getBoundingClientRect().top : Infinity));
    const nextIdx = computeActiveTurnIndex(tops, anchorY);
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

    let rawNodes = pane.querySelectorAll('[data-testid="user-message-content"]');
    let selTag = 'u';
    if (rawNodes.length === 0) {
      rawNodes = pane.querySelectorAll('.agy-user-bubble');
      selTag = 'b';
    }
    const lastNode = rawNodes.length > 0 ? rawNodes[rawNodes.length - 1] : null;
    const quickSig = selTag + ':' + rawNodes.length + ':' + (lastNode ? String(lastNode.textContent || '').length : 0);
    const items =
      lastOutlinePaneEl === pane &&
      quickSig === lastBubbleQuickSig &&
      cachedOutlineItems.length > 0 &&
      cachedOutlineItems[cachedOutlineItems.length - 1].el.isConnected
        ? cachedOutlineItems
        : collectUserMessages(pane);
    lastOutlinePaneEl = pane;
    lastBubbleQuickSig = quickSig;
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

    const sig = items.length + '|' + items.map((it) => it.preview).join('\u0001');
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
    const items = collectUserMessages(pane);
    if (items.length < 2) return;
    cachedOutlineItems = items;

    e.preventDefault();
    e.stopPropagation();

    const pr = pane.getBoundingClientRect();
    const anchorY = pr.top + Math.min(180, pr.height * 0.34);
    const tops = items.map((it) => it.el.getBoundingClientRect().top);
    const curIdx = computeActiveTurnIndex(tops, anchorY);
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
