#!/usr/bin/env node
/**
 * user/session-modes-daemon.mjs
 * Standalone CDP sidecar living under codex-theme/user/ so neither
 * Antigravity updates nor codex-theme core/ updates ever overwrite it.
 *
 * Reads the currently opened conversation's SQLite DB (<user_rules> + user
 * toggle commands) and ~/.gemini/config plugin state, then pushes
 * `{ ponytail, adhd }` to the Antigravity window for user/custom.js.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_ALLOWED_ORIGINS,
  extractJsoncNumberProperty,
  fetchTargetsFromPort,
  isAllowedOrigin,
  readJsonSafe,
  readPortFromFile
} from '../core/shared.mjs';
import { parseProto } from '../core/daemon/protobuf.mjs';

export { parseProto };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_GEMINI_CONFIG_DIR = path.join(os.homedir(), '.gemini', 'config');
const USER_CONFIG_PATH = path.join(__dirname, 'config.json');
const SKIPPED_TARGET_BACKOFF_MS = [4000, 10000, 25000];
const PLUGINS_SIG_TTL_MS = 10000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SESSION_MODE_PLUGINS = [
  { key: 'ponytail', dir: 'ponytail' },
  { key: 'adhd', dir: 'i-have-adhd' }
];
const RE_PONYTAIL_RULE = /<RULE\[[^\]]*[\\/]+ponytail[\\/]+rules[\\/]+(?:AGENTS|GEMINI)\.md\]>/i;
const RE_ADHD_RULE = /<RULE\[[^\]]*[\\/]+i-have-adhd[\\/]+rules[\\/]+(?:AGENTS|GEMINI)\.md\]>/i;
const RE_MODE_CMD =
  /(?:^|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])(?:(\/ponytail)(?:\s+(lite|full|ultra|off))?(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(\/i-have-adhd)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(stop\s+ponytail)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(stop\s+adhd(?:\s+mode)?)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）])|(normal\s+mode)(?=$|[\s,.;:!?，。；：！？"'“”‘’「」『』()（）]))/gi;
const RE_SKILL_INVOKE_PONYTAIL = /<SKILL>[^<]*read and use the "ponytail" skill\./i;
const RE_SKILL_INVOKE_ADHD = /<SKILL>[^<]*read and use the "i-have-adhd" skill\./i;

function statMtimeSig(filePath) {
  try {
    const st = fs.statSync(filePath, { throwIfNoEntry: false });
    return st ? `${st.mtimeMs}:${st.size}` : '0';
  } catch {
    return '0';
  }
}

export function getDbSignature(cascadeId, conversationsDir) {
  try {
    const dbPath = path.join(conversationsDir, `${cascadeId}.db`);
    const st = fs.statSync(dbPath, { throwIfNoEntry: false });
    if (!st) return '';
    const wst = fs.statSync(`${dbPath}-wal`, { throwIfNoEntry: false });
    return `${st.mtimeMs}:${st.size}|${wst ? `${wst.mtimeMs}:${wst.size}` : '0'}`;
  } catch {
    return '';
  }
}

export function getPluginsConfigSig(configRoot = DEFAULT_GEMINI_CONFIG_DIR) {
  const parts = [statMtimeSig(path.join(configRoot, 'config.json'))];
  for (const { dir } of SESSION_MODE_PLUGINS) {
    const pDir = path.join(configRoot, 'plugins', dir);
    parts.push(statMtimeSig(path.join(pDir, 'plugin.json')));
    parts.push(statMtimeSig(path.join(pDir, 'rules', 'AGENTS.md')));
    parts.push(statMtimeSig(path.join(pDir, 'rules', 'GEMINI.md')));
  }
  return parts.join(',');
}

export function readGlobalPluginFlags(configRoot = DEFAULT_GEMINI_CONFIG_DIR) {
  let cfgPlugins = {};
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(configRoot, 'config.json'), 'utf8'));
    if (parsed && typeof parsed.plugins === 'object' && parsed.plugins) {
      cfgPlugins = parsed.plugins;
    }
  } catch {}

  const out = {};
  for (const { key, dir } of SESSION_MODE_PLUGINS) {
    const pDir = path.join(configRoot, 'plugins', dir);
    const manifestPath = path.join(pDir, 'plugin.json');
    const installed = fs.existsSync(manifestPath);
    let manifestDisabled = false;
    if (installed) {
      try {
        manifestDisabled = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))?.disabled === true;
      } catch {}
    }
    const cfgEntry = cfgPlugins[dir];
    const enabled =
      installed &&
      (typeof cfgEntry?.enabled === 'boolean' ? cfgEntry.enabled : !manifestDisabled);
    const hasRule =
      installed &&
      (fs.existsSync(path.join(pDir, 'rules', 'AGENTS.md')) ||
        fs.existsSync(path.join(pDir, 'rules', 'GEMINI.md')));
    out[key] = { installed, enabled, hasRule };
  }
  return out;
}

export function extractUserMessageFromStepPayload(stepPayload) {
  if (!stepPayload || !stepPayload.length) return { text: '', skillTags: '' };
  try {
    const top = parseProto(Buffer.from(stepPayload));
    const f19Buf = top.get(19);
    if (!f19Buf || typeof f19Buf.length !== 'number') return { text: '', skillTags: '' };
    const f19 = parseProto(f19Buf);
    const f2 = f19.get(2);
    const text = f2 && typeof f2.length === 'number' ? Buffer.from(f2).toString('utf8').trim() : '';
    const f19Str = Buffer.from(f19Buf).toString('utf8');
    return { text, skillTags: f19Str.includes('<SKILL>') ? f19Str : '' };
  } catch {
    return { text: '', skillTags: '' };
  }
}

export function parseSessionModesState({ userRulesBlock = '', userMessages = [], globalFlags = null } = {}) {
  const flags = globalFlags || {
    ponytail: { installed: true, enabled: true, hasRule: true },
    adhd: { installed: true, enabled: true, hasRule: true }
  };
  const hasRulesBlock = typeof userRulesBlock === 'string' && userRulesBlock.length > 0;

  const initMode = (key, ruleRe) => {
    const fl = flags[key] || { installed: false, enabled: false, hasRule: false };
    if (hasRulesBlock) {
      if (!fl.enabled) return { active: false, level: '', source: 'plugin-disabled' };
      const hit = ruleRe.test(userRulesBlock);
      return { active: hit, level: key === 'ponytail' && hit ? 'full' : '', source: hit ? 'rule' : 'off' };
    }
    if (!fl.enabled) return { active: false, level: '', source: 'plugin-disabled' };
    if (fl.hasRule) return { active: true, level: key === 'ponytail' ? 'full' : '', source: 'global' };
    return { active: false, level: '', source: 'global-off' };
  };

  const ponytail = initMode('ponytail', RE_PONYTAIL_RULE);
  const adhd = initMode('adhd', RE_ADHD_RULE);

  for (let i = 0; i < userMessages.length; i++) {
    const item = userMessages[i];
    const rawText = typeof item === 'string' ? item : String(item?.text || '');
    const skillTags = typeof item === 'object' && item ? String(item.skillTags || '') : '';

    if (skillTags) {
      if (RE_SKILL_INVOKE_PONYTAIL.test(skillTags) && flags.ponytail?.enabled !== false) {
        ponytail.active = true;
        ponytail.level = ponytail.level || 'full';
        ponytail.source = 'chat-on';
      }
      if (RE_SKILL_INVOKE_ADHD.test(skillTags) && flags.adhd?.enabled !== false) {
        adhd.active = true;
        adhd.source = 'chat-on';
      }
    }

    if (!rawText) continue;
    const cleaned = rawText.replace(/```[\s\S]*?```/g, ' ').replace(/`[^`\n]+`/g, ' ');
    RE_MODE_CMD.lastIndex = 0;
    let m;
    while ((m = RE_MODE_CMD.exec(cleaned)) !== null) {
      if (m[1]) {
        const arg = (m[2] || '').toLowerCase();
        if (arg === 'off') {
          ponytail.active = false;
          ponytail.level = '';
          ponytail.source = 'chat-off';
        } else if (flags.ponytail?.enabled !== false) {
          ponytail.active = true;
          ponytail.level = arg || ponytail.level || 'full';
          ponytail.source = 'chat-on';
        }
      } else if (m[3]) {
        if (flags.adhd?.enabled !== false) {
          adhd.active = true;
          adhd.source = 'chat-on';
        }
      } else if (m[4]) {
        ponytail.active = false;
        ponytail.level = '';
        ponytail.source = 'chat-off';
      } else if (m[5]) {
        adhd.active = false;
        adhd.source = 'chat-off';
      } else if (m[6]) {
        ponytail.active = false;
        ponytail.level = '';
        ponytail.source = 'chat-off';
        adhd.active = false;
        adhd.source = 'chat-off';
      }
    }
  }

  return { ponytail, adhd: { active: adhd.active, source: adhd.source } };
}

export function readConversationSessionModes(db, configRoot = DEFAULT_GEMINI_CONFIG_DIR) {
  const globalFlags = readGlobalPluginFlags(configRoot);
  if (!db) {
    return parseSessionModesState({ userRulesBlock: '', userMessages: [], globalFlags });
  }
  try {
    let userRulesBlock = '';
    const genRows = db
      .prepare('SELECT substr(data, 1, 393216) AS head FROM gen_metadata ORDER BY idx DESC LIMIT 8')
      .all();
    for (let i = 0; i < genRows.length; i++) {
      const head = genRows[i]?.head;
      if (!head || !head.length) continue;
      const buf = Buffer.from(head);
      const sIdx = buf.indexOf('<user_rules>');
      if (sIdx < 0) continue;
      const eIdx = buf.indexOf('</user_rules>', sIdx);
      if (eIdx > sIdx) {
        userRulesBlock = buf.subarray(sIdx, eIdx + 13).toString('utf8');
        break;
      }
    }
    const uRows = db.prepare('SELECT step_payload FROM steps WHERE step_type = 14 ORDER BY idx ASC').all();
    const userMessages = uRows.map((r) => extractUserMessageFromStepPayload(r.step_payload));
    return parseSessionModesState({ userRulesBlock, userMessages, globalFlags });
  } catch {
    return null;
  }
}

export function readSessionModesForCid(cid, conversationsDir, configRoot = DEFAULT_GEMINI_CONFIG_DIR) {
  if (!cid || !UUID_RE.test(cid)) return null;
  const dbPath = path.join(conversationsDir, `${cid}.db`);
  if (!fs.existsSync(dbPath)) {
    return readConversationSessionModes(null, configRoot);
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true, timeout: 200 });
    return readConversationSessionModes(db, configRoot);
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

function readArgvFallbackPort(dotDirName, defaultPort) {
  try {
    const argvPath = path.join(os.homedir(), dotDirName, 'argv.json');
    if (fs.existsSync(argvPath)) {
      const p = extractJsoncNumberProperty(fs.readFileSync(argvPath, 'utf8'), 'remote-debugging-port');
      if (Number.isInteger(p) && p >= 1 && p <= 65535) return p;
    }
  } catch {}
  return defaultPort;
}

function getChannelEndpoints(userCfg = {}) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const make = (channel, appName, subDir, dotDir, defaultFbPort) => ({
    channel,
    portFile:
      process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', appName, 'DevToolsActivePort')
        : process.platform === 'win32'
        ? path.join(appData, appName, 'DevToolsActivePort')
        : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), appName, 'DevToolsActivePort'),
    conversationsDir: path.join(home, subDir, 'conversations'),
    fallbackPort: readArgvFallbackPort(dotDir, defaultFbPort)
  });
  const ch = String(userCfg?.channel || 'auto').toLowerCase();
  const eps = [];
  if (ch !== 'insiders') eps.push(make('stable', 'Antigravity', '.gemini/antigravity', '.antigravity', 9222));
  if (ch !== 'stable') eps.push(make('insiders', 'Antigravity - Insiders', '.gemini/antigravity-insiders', '.antigravity-insiders', 9223));
  if (typeof userCfg?.portFile === 'string' && userCfg.portFile.trim() && eps[0]) {
    eps[0].portFile = userCfg.portFile.trim();
  }
  if (typeof userCfg?.conversationsDir === 'string' && userCfg.conversationsDir.trim() && eps[0]) {
    eps[0].conversationsDir = userCfg.conversationsDir.trim();
  }
  if (Number.isInteger(userCfg?.fallbackPort) && userCfg.fallbackPort >= 1 && userCfg.fallbackPort <= 65535 && eps[0]) {
    eps[0].fallbackPort = userCfg.fallbackPort;
  }
  return eps;
}

function isConfirmedSelfPid(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return false;
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    if (process.platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`],
        { encoding: 'utf8', timeout: 3000, windowsHide: true }
      );
      return out.includes('session-modes-daemon.mjs');
    }
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'args='], { encoding: 'utf8', timeout: 2000 });
    return out.includes('session-modes-daemon.mjs');
  } catch {
    return false;
  }
}

function acquirePidLock() {
  const pidFile = path.join(os.tmpdir(), 'ag-session-modes-daemon.pid');
  try {
    if (fs.existsSync(pidFile)) {
      const oldPid = parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10);
      if (isConfirmedSelfPid(oldPid)) {
        try {
          process.kill(oldPid, 'SIGTERM');
        } catch {}
      }
    }
    fs.writeFileSync(pidFile, String(process.pid), 'utf8');
  } catch {}
  const release = () => {
    try {
      if (fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() === String(process.pid)) {
        fs.unlinkSync(pidFile);
      }
    } catch {}
  };
  const isOwner = () => {
    try {
      if (!fs.existsSync(pidFile)) return true;
      return parseInt(fs.readFileSync(pidFile, 'utf8').trim(), 10) === process.pid;
    } catch {
      return true;
    }
  };
  process.on('exit', release);
  process.on('SIGINT', () => {
    release();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    release();
    process.exit(0);
  });
  return { isOwner, release };
}

const DETECT_ACTIVE_CID_EXPR = `(() => {
  const re = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const m = String(window.location.pathname || '').match(/\\/c\\/([0-9a-f-]{36})/i);
  if (m && re.test(m[1])) return m[1];
  const v = document.querySelector('[data-testid="conversation-view"][data-cascade-id]');
  const vcid = v ? String(v.getAttribute('data-cascade-id') || '').trim() : '';
  if (re.test(vcid)) return vcid;
  if (!document.querySelector('[data-testid="home-greeting"], [data-testid="home-splash-content"]')) {
    const sel = document.querySelector('[data-testid="conversation-row-sidebar"][data-selected="true"]');
    const scid = sel ? String(sel.getAttribute('data-cascade-id') || '').trim() : '';
    if (re.test(scid)) return scid;
    const w = String(window.__ag_watched_cascade_id || '').trim();
    if (re.test(w)) return w;
  }
  return '';
})()`;

const VERIFY_HOST_EXPR = `(() => Boolean(
  (window.location && window.location.protocol === 'vscode-file:') ||
  (window.electronNative && typeof window.electronNative.getZoomLevel === 'function') ||
  document.querySelector('[data-testid="settings-button"], [id="antigravity.agentSidePanelInputBox"], body[data-agy-theme], body[data-newux-theme]')
))()`;

export async function startSessionModesDaemon({ runOnce = false } = {}) {
  const lock = runOnce ? { isOwner: () => true, release: () => {} } : acquirePidLock();
  const userCfg = readJsonSafe(USER_CONFIG_PATH, {}) || {};
  const allowedOrigins = Array.isArray(userCfg.allowedOrigins) ? userCfg.allowedOrigins : DEFAULT_ALLOWED_ORIGINS;
  const endpoints = getChannelEndpoints(userCfg);
  const attached = new Map();
  const skippedTargets = new Map();
  const modesCache = new Map();
  let cachedPluginsSig = '';
  let cachedPluginsSigAtMs = 0;
  let syncing = false;
  let lastDiscoveryMs = 0;

  function getCachedPluginsSig() {
    const now = Date.now();
    if (cachedPluginsSig && now - cachedPluginsSigAtMs < PLUGINS_SIG_TTL_MS) {
      return cachedPluginsSig;
    }
    cachedPluginsSig = getPluginsConfigSig();
    cachedPluginsSigAtMs = now;
    return cachedPluginsSig;
  }

  function computeModesCached(cid, conversationsDir) {
    const dbSig = getDbSignature(cid, conversationsDir);
    const plgSig = getCachedPluginsSig();
    const sig = `${cid}@${dbSig || 'empty'}|${plgSig}`;
    const hit = modesCache.get(cid);
    if (hit && hit.sig === sig) return { sig, modes: hit.modes };
    const modes = readSessionModesForCid(cid, conversationsDir);
    if (!modes) return null;
    if (modesCache.size > 30) {
      const oldest = modesCache.keys().next().value;
      if (oldest) modesCache.delete(oldest);
    }
    modesCache.set(cid, { sig, modes });
    return { sig, modes };
  }

  function recordNonHostSkip(targetId, url) {
    const prev = skippedTargets.get(targetId);
    const sameOrigin = prev && prev.url === url;
    const attempts = sameOrigin ? prev.attempts + 1 : 1;
    const exhausted = attempts > SKIPPED_TARGET_BACKOFF_MS.length;
    const delay = exhausted ? 0 : SKIPPED_TARGET_BACKOFF_MS[attempts - 1];
    skippedTargets.set(targetId, { url, attempts, exhausted, nextRetryAtMs: Date.now() + delay });
    if (skippedTargets.size > 100) {
      const oldest = skippedTargets.keys().next().value;
      if (oldest) skippedTargets.delete(oldest);
    }
  }

  function isTargetCoolingDown(targetId, url) {
    const entry = skippedTargets.get(targetId);
    if (!entry || entry.url !== url) return false;
    return entry.exhausted || Date.now() < entry.nextRetryAtMs;
  }

  function attachTarget(target, endpoint) {
    return new Promise((resolveAttach) => {
      let settled = false;
      let ws = null;
      const done = (ok) => {
        if (!settled) {
          settled = true;
          resolveAttach(ok);
        }
      };
      const timer = setTimeout(() => {
        if (ws && attached.get(target.id)?.ws === ws) {
          attached.delete(target.id);
        }
        try {
          if (ws) ws.close();
        } catch {}
        done(false);
      }, 3000);
      try {
        ws = new WebSocket(target.webSocketDebuggerUrl);
        let msgId = 1;
        let hostConfirmed = false;
        let activeCid = '';
        let lastPushedSig = '';
        const pending = new Map();

        const send = (method, params = {}) =>
          new Promise((resolve) => {
            if (ws.readyState !== WebSocket.OPEN) return resolve(null);
            const id = msgId++;
            const t = setTimeout(() => {
              pending.delete(id);
              resolve(null);
            }, 2500);
            pending.set(id, (msg) => {
              clearTimeout(t);
              resolve(msg);
            });
            try {
              ws.send(JSON.stringify({ id, method, params }));
            } catch {
              clearTimeout(t);
              pending.delete(id);
              resolve(null);
            }
          });

        const pushForCid = async (cid, force = false) => {
          if (!hostConfirmed || !cid || !UUID_RE.test(cid)) return;
          activeCid = cid;
          const res = computeModesCached(cid, endpoint.conversationsDir);
          if (!res) return;
          if (!force && res.sig === lastPushedSig) return;
          const expr = `(() => {
            const cid = ${JSON.stringify(cid)};
            const modes = ${JSON.stringify(res.modes)};
            window.__ag_session_modes_by_cid = window.__ag_session_modes_by_cid || {};
            window.__ag_session_modes_by_cid[cid] = modes;
            if (typeof window.__ag_set_session_modes === 'function') {
              window.__ag_set_session_modes(cid, modes);
            }
          })()`;
          const evalRes = await send('Runtime.evaluate', { expression: expr, returnByValue: false });
          if (evalRes && !evalRes.error) {
            lastPushedSig = res.sig;
          }
        };

        const syncTarget = async (force = false) => {
          if (!hostConfirmed) return;
          const cidRes = await send('Runtime.evaluate', {
            expression: DETECT_ACTIVE_CID_EXPR,
            returnByValue: true
          });
          const detectedCid = String(cidRes?.result?.result?.value || '').trim();
          const cid = detectedCid || activeCid;
          const cidChanged = Boolean(cid && cid !== activeCid);
          activeCid = cid;
          if (!cid) {
            lastPushedSig = '';
            return;
          }
          await pushForCid(cid, force || cidChanged);
        };

        ws.addEventListener('open', async () => {
          try {
            await send('Page.enable');
            await send('Runtime.enable');
            const probe = await send('Runtime.evaluate', {
              expression: VERIFY_HOST_EXPR,
              returnByValue: true
            });
            if (probe?.result?.result?.value !== true) {
              recordNonHostSkip(target.id, String(target.url || ''));
              try {
                ws.close();
              } catch {}
              clearTimeout(timer);
              return done(false);
            }
            skippedTargets.delete(target.id);
            hostConfirmed = true;
            await send('Runtime.addBinding', { name: '__agRequestSessionModes' });
            await syncTarget(true);
            clearTimeout(timer);
            done(true);
          } catch {
            clearTimeout(timer);
            try {
              ws.close();
            } catch {}
            done(false);
          }
        });

        ws.addEventListener('message', (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            if (msg.id && pending.has(msg.id)) {
              const cb = pending.get(msg.id);
              pending.delete(msg.id);
              cb(msg);
              return;
            }
            if (msg.method === 'Runtime.bindingCalled' && msg.params?.name === '__agRequestSessionModes') {
              const reqCid = String(msg.params.payload || '').trim();
              if (UUID_RE.test(reqCid)) {
                void pushForCid(reqCid, true);
              } else {
                activeCid = '';
                void syncTarget(true);
              }
              return;
            }
            if (msg.method === 'Page.frameNavigated' && (!msg.params?.frame || !msg.params.frame.parentId)) {
              activeCid = '';
              lastPushedSig = '';
              setTimeout(() => void syncTarget(true), 150);
            }
          } catch {}
        });

        const onClose = () => {
          clearTimeout(timer);
          for (const [, cb] of pending) cb(null);
          pending.clear();
          if (attached.get(target.id)?.ws === ws) {
            attached.delete(target.id);
          }
          done(false);
        };
        ws.addEventListener('close', onClose);
        ws.addEventListener('error', onClose);

        attached.set(target.id, { ws, syncTarget, get hostConfirmed() { return hostConfirmed; } });
      } catch {
        clearTimeout(timer);
        done(false);
      }
    });
  }

  async function tick() {
    if (syncing) return;
    if (!lock.isOwner()) process.exit(0);
    syncing = true;
    try {
      const now = Date.now();
      const shouldDiscover = runOnce || attached.size === 0 || now - lastDiscoveryMs >= 10000;
      if (shouldDiscover) {
        lastDiscoveryMs = now;
        const activeIds = new Set();
        const probedPorts = new Set();
        const attachTasks = [];
        for (const ep of endpoints) {
          const ports = [];
          const filePort = readPortFromFile(ep.portFile);
          if (filePort) ports.push(filePort);
          if (ep.fallbackPort && !ports.includes(ep.fallbackPort)) ports.push(ep.fallbackPort);
          for (const port of ports) {
            if (!port || probedPorts.has(port)) continue;
            probedPorts.add(port);
            const targets = await fetchTargetsFromPort(port, 1200);
            if (!Array.isArray(targets) || targets.length === 0) continue;
            const pages = targets.filter(
              (t) =>
                t.type === 'page' &&
                t.webSocketDebuggerUrl &&
                !String(t.url || '').startsWith('devtools://') &&
                !String(t.title || '').includes('Launchpad') &&
                isAllowedOrigin(String(t.url || ''), allowedOrigins)
            );
            for (const p of pages) {
              activeIds.add(p.id);
              if (!attached.has(p.id) && !isTargetCoolingDown(p.id, String(p.url || ''))) {
                attachTasks.push(attachTarget(p, ep));
              }
            }
          }
        }
        if (attachTasks.length > 0) {
          await Promise.allSettled(attachTasks);
        }
        for (const [id, entry] of attached.entries()) {
          if (!activeIds.has(id)) {
            try {
              entry.ws.close();
            } catch {}
            attached.delete(id);
          }
        }
      }
      for (const entry of attached.values()) {
        if (entry.hostConfirmed) await entry.syncTarget(false);
      }
    } finally {
      syncing = false;
    }
  }

  await tick();
  if (runOnce) {
    for (const entry of attached.values()) {
      try {
        entry.ws.close();
      } catch {}
    }
    process.exit(0);
  }
  setInterval(() => void tick(), 2000);
}

const isDirect =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirect) {
  await startSessionModesDaemon({ runOnce: process.argv.includes('--once') });
}
