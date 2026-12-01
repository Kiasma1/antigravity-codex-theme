import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isAllowedOrigin,
  readPortFromFile,
  fetchTargetsFromPort,
  escapeXml
} from '../core/shared.mjs';
import { sanitizeGitRef, buildRawGitHubUrl, applyPluginUpdate, UPDATE_REPO } from '../core/daemon/updater.mjs';
import { createBundleController } from '../core/daemon/paths.mjs';
import { deriveEffortFromModelId } from '../core/daemon/prompt-suggest.mjs';
import { parseProto } from '../core/daemon/protobuf.mjs';
import { FEATURE_GROUPS } from '../core/installer/features.mjs';

test('isAllowedOrigin rejects spoofed localhost prefix domains and credentialed URLs', () => {
  assert.equal(isAllowedOrigin('http://localhost:5173/index.html'), true);
  assert.equal(isAllowedOrigin('https://127.0.0.1:8443/workbench'), true);
  assert.equal(isAllowedOrigin('vscode-file://vscode-app/index.html'), true);
  assert.equal(isAllowedOrigin('plugin://swarm--board/index.html'), true);

  assert.equal(isAllowedOrigin('http://localhost.evil.com/'), false);
  assert.equal(isAllowedOrigin('https://127.0.0.1.nip.io/'), false);
  assert.equal(isAllowedOrigin('http://localhost@evil.com/'), false);
  assert.equal(isAllowedOrigin('http://127.0.0.1:pass@evil.com/'), false);
});

test('readPortFromFile enforces 1..65535 and strips UTF-8 BOM; fetchTargetsFromPort rejects invalid port safely', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-port-test-'));
  try {
    const validFile = path.join(tmpDir, 'valid');
    fs.writeFileSync(validFile, '\uFEFF58339\n/devtools/browser/abc\n', 'utf8');
    assert.equal(readPortFromFile(validFile), 58339);

    const overflowFile = path.join(tmpDir, 'overflow');
    fs.writeFileSync(overflowFile, '99999\n', 'utf8');
    assert.equal(readPortFromFile(overflowFile), null);

    assert.deepEqual(await fetchTargetsFromPort(99999), []);
    assert.deepEqual(await fetchTargetsFromPort(-1), []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updater sanitizeGitRef blocks path traversal and preserves branch slashes, and targets fork repo', () => {
  assert.equal(UPDATE_REPO.owner, 'Kiasma1');
  assert.equal(sanitizeGitRef('main'), 'main');
  assert.equal(sanitizeGitRef('release/v1.5.0'), 'release/v1.5.0');
  assert.equal(sanitizeGitRef('../evil'), 'main');
  assert.equal(sanitizeGitRef('foo//bar'), 'main');
  assert.equal(sanitizeGitRef('/leading'), 'main');
  assert.ok(buildRawGitHubUrl('core/manifest.json', 'release/v1.5.0').includes('/release/v1.5.0/core/manifest.json'));
});

test('applyPluginUpdate verifies install.mjs SHA-256 against manifest.topFiles and rejects tampered install.mjs', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-upd-test-'));
  try {
    const coreDir = path.join(tmpDir, 'core');
    fs.mkdirSync(coreDir, { recursive: true });
    fs.writeFileSync(path.join(coreDir, 'shared.mjs'), 'export const old = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'install.mjs'), '// original install\n', 'utf8');

    const newShared = Buffer.from('export const old = 2;\n', 'utf8');
    const sharedSha = crypto.createHash('sha256').update(newShared).digest('hex');
    const expectedInstallSha = crypto.createHash('sha256').update('// legit install\n', 'utf8').digest('hex');

    const res = await applyPluginUpdate({
      targetDir: tmpDir,
      ref: 'main',
      scheduleRestart: false,
      fetchJson: async () => ({
        version: '1.5.1',
        topFiles: { 'install.mjs': { sha256: expectedInstallSha, bytes: 17 } },
        files: { 'shared.mjs': { sha256: sharedSha, bytes: newShared.length } }
      }),
      fetchBuffer: async (url) => {
        if (url.endsWith('/core/shared.mjs')) return newShared;
        if (url.endsWith('/install.mjs')) return Buffer.from('// TAMPERED!\n', 'utf8');
        throw new Error('404');
      }
    });

    assert.equal(res.ok, false);
    assert.match(res.error, /SHA-256 mismatch for install\.mjs/);
    assert.equal(fs.readFileSync(path.join(tmpDir, 'install.mjs'), 'utf8'), '// original install\n');
    assert.equal(fs.readFileSync(path.join(coreDir, 'shared.mjs'), 'utf8'), 'export const old = 1;\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('updateUserConfig refuses to overwrite syntactically invalid user/config.json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-cfg-corrupt-'));
  try {
    const cfgPath = path.join(tmpDir, 'config.json');
    const broken = '{ "preset": "codex-dark", }';
    fs.writeFileSync(cfgPath, broken, 'utf8');
    const ctrl = createBundleController({ userDir: tmpDir });
    const res = ctrl.updateUserConfig({ telemetryLayout: 'detailed' });
    assert.equal(res.ok, false);
    assert.match(res.error, /invalid JSON/i);
    assert.equal(fs.readFileSync(cfgPath, 'utf8'), broken);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('deriveEffortFromModelId supports minimal effort; parseProto handles null; metrics feature includes quota & quotaSidebar; escapeXml escapes XML', () => {
  assert.equal(deriveEffortFromModelId('gemini-4-flash-minimal'), 'minimal');
  assert.equal(deriveEffortFromModelId('gemini-4-neon-xhigh'), 'xhigh');
  assert.equal(parseProto(null).size, 0);
  assert.ok(FEATURE_GROUPS.metrics.configKeys.includes('quota'));
  assert.ok(FEATURE_GROUPS.metrics.configKeys.includes('quotaSidebar'));
  assert.equal(FEATURE_GROUPS.metrics.configKeys.includes('sshRemote'), false);
  assert.equal(escapeXml('a&b<c>"d"'), 'a&amp;b&lt;c&gt;&quot;d&quot;');
});
