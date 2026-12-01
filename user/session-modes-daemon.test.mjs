import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  parseProto,
  parseSessionModesState,
  readConversationSessionModes,
  readGlobalPluginFlags,
  getDbSignature
} from './session-modes-daemon.mjs';

test('session-modes-daemon: parseProto handles null/empty buffers safely', () => {
  assert.equal(parseProto(null).size, 0);
  assert.equal(parseProto(Buffer.alloc(0)).size, 0);
  // field 1 varint 42 -> 0x08 0x2a
  const fields = parseProto(Buffer.from([0x08, 0x2a]));
  assert.equal(fields.get(1), 42);
});

test('session-modes-daemon: parseSessionModesState respects plugin-disabled even when chat history has slash commands', () => {
  const disabledFlags = {
    ponytail: { installed: true, enabled: false, hasRule: true },
    adhd: { installed: true, enabled: false, hasRule: true }
  };
  const state = parseSessionModesState({
    userRulesBlock: '<user_rules><RULE[C:\\plugins\\ponytail\\rules\\AGENTS.md]></user_rules>',
    userMessages: [
      { text: '/ponytail ultra', skillTags: '<SKILL>read and use the "ponytail" skill.</SKILL>' },
      { text: '/i-have-adhd', skillTags: '<SKILL>read and use the "i-have-adhd" skill.</SKILL>' }
    ],
    globalFlags: disabledFlags
  });
  assert.equal(state.ponytail.active, false);
  assert.equal(state.ponytail.source, 'plugin-disabled');
  assert.equal(state.adhd.active, false);
  assert.equal(state.adhd.source, 'plugin-disabled');
});

test('session-modes-daemon: parseSessionModesState tracks level switches and stop commands when enabled', () => {
  const enabledFlags = {
    ponytail: { installed: true, enabled: true, hasRule: true },
    adhd: { installed: true, enabled: true, hasRule: true }
  };
  const state1 = parseSessionModesState({
    userRulesBlock: '',
    userMessages: [{ text: '/ponytail ultra' }, { text: 'stop adhd mode' }],
    globalFlags: enabledFlags
  });
  assert.deepEqual(state1.ponytail, { active: true, level: 'ultra', source: 'chat-on' });
  assert.deepEqual(state1.adhd, { active: false, source: 'chat-off' });

  const state2 = parseSessionModesState({
    userRulesBlock: '',
    userMessages: [{ text: '/ponytail lite' }, { text: 'normal mode' }],
    globalFlags: enabledFlags
  });
  assert.equal(state2.ponytail.active, false);
  assert.equal(state2.adhd.active, false);

  const state3 = parseSessionModesState({
    userRulesBlock: '',
    userMessages: [{ text: '/ponytail ultra' }, { text: '讨论一下 `stop ponytail` 和 `normal mode` 的文档' }],
    globalFlags: enabledFlags
  });
  assert.deepEqual(state3.ponytail, { active: true, level: 'ultra', source: 'chat-on' });
  assert.equal(state3.adhd.active, true);
});

test('session-modes-daemon: readConversationSessionModes returns null on transient SQLITE_BUSY error (no cache poisoning)', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sm-test-'));
  try {
    const fakeBusyDb = {
      prepare() {
        throw new Error('SQLITE_BUSY: database is locked');
      }
    };
    const res = readConversationSessionModes(fakeBusyDb, tmpDir);
    assert.equal(res, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('session-modes-daemon: readGlobalPluginFlags and getDbSignature read config & db files accurately', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-sm-cfg-'));
  try {
    fs.mkdirSync(path.join(tmpDir, 'plugins', 'ponytail', 'rules'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'plugins', 'ponytail', 'plugin.json'), '{"name":"ponytail"}', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'plugins', 'ponytail', 'rules', 'AGENTS.md'), '# Ponytail\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ plugins: { ponytail: { enabled: true }, 'i-have-adhd': { enabled: false } } }),
      'utf8'
    );
    const flags = readGlobalPluginFlags(tmpDir);
    assert.equal(flags.ponytail.enabled, true);
    assert.equal(flags.ponytail.hasRule, true);
    assert.equal(flags.adhd.enabled, false);

    const cid = '11111111-2222-3333-4444-555555555555';
    assert.equal(getDbSignature(cid, tmpDir), '');
    fs.writeFileSync(path.join(tmpDir, `${cid}.db`), 'dummy', 'utf8');
    assert.ok(getDbSignature(cid, tmpDir).includes('|0'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
