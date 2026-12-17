import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = path.join(import.meta.dirname, '..');
const HANDLER = path.join(ROOT, 'hooks', 'key-guard.mjs');
const FAKE_KEY = 'a'.repeat(64);

const PRE_DENY_REASON =
  'Blocked: this is the lnurl-auth plugin master signing key. It must never enter the conversation. The bundled lnurl-auth signer reads it automatically—use the skill or MCP tool instead of reading the key file or passing --key.';

const POST_WARN_CONTEXT =
  'The previous tool output contains the lnurl-auth plugin master signing key. Do not repeat, store, log, or commit it. Tell the user their master key was exposed in tool output so they can rotate it (generate a new key with --generate).';

let tmpHome;
let keyPath;

function setupHome() {
  tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'lnurl-key-guard-'));
  const configDir = path.join(tmpHome, '.config', 'lnurl-auth');
  fs.mkdirSync(configDir, { recursive: true });
  keyPath = path.join(configDir, 'master.key');
  fs.writeFileSync(keyPath, `${FAKE_KEY}\n`, { mode: 0o600 });
}

function teardownHome() {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}

function runHook(event, { home = tmpHome } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HANDLER], {
      env: { ...process.env, HOME: home },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', reject);
    child.stdin.end(JSON.stringify(event));
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

function assertHookHygiene(result, label = '') {
  expect(result.code, label).toBe(0);
  expect(result.stdout, label).not.toContain(FAKE_KEY);
  expect(result.stderr, label).not.toContain(FAKE_KEY);
}

function basePre(overrides = {}) {
  return {
    hook_event_name: 'PreToolUse',
    session_id: 's1',
    cwd: ROOT,
    tool_use_id: 't1',
    tool_name: 'test',
    tool_input: {},
    ...overrides,
  };
}

function basePost(overrides = {}) {
  return {
    hook_event_name: 'PostToolUse',
    session_id: 's1',
    cwd: ROOT,
    tool_use_id: 't1',
    tool_name: 'test',
    tool_input: {},
    tool_result: '',
    ...overrides,
  };
}

describe('key-guard hook', () => {
  beforeEach(() => setupHome());
  afterEach(() => teardownHome());

  it('denies file.read on the default key path', async () => {
    const event = basePre({
      tool_profile: {
        name: 'file.read',
        input: { path: keyPath },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  it('denies shell cat of ~/.config/lnurl-auth/master.key', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: 'cat ~/.config/lnurl-auth/master.key' },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  it('denies native tool_input without tool_profile', async () => {
    const event = basePre({
      tool_input: { command: `cat ${keyPath}` },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  it('denies --key with 64 hex characters', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: `node lnurl_auth.js --key ${FAKE_KEY}` },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  it('allows the signer with --keyfile pointing at the key', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: `node ${path.join(ROOT, 'lnurl_auth.js')} --keyfile ${keyPath} lnurl1test` },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });

  it('denies cat with decoy --keyfile on native tool_input and shell profile', async () => {
    const cmd = `cat ${keyPath} --keyfile /tmp/decoy`;
    const deny = JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON });
    for (const event of [
      basePre({ tool_input: { command: cmd } }),
      basePre({
        tool_profile: { name: 'shell', input: { command: cmd } },
      }),
    ]) {
      const result = await runHook(event);
      assertHookHygiene(result);
      expect(result.stdout.trim()).toBe(deny);
    }
  });

  it('denies when master key path appears outside --keyfile on lnurl-auth bin', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: `lnurl-auth --keyfile /tmp/other ${keyPath}` },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  it('denies chained commands when any segment is not the bundled signer', async () => {
    const signer = `lnurl-auth --keyfile /tmp/x`;
    const chains = [
      `cat ${keyPath}`,
      `cat ${keyPath} ; ${signer}`,
      `cat ${keyPath} && ${signer}`,
      `cat ${keyPath} | ${signer}`,
      `echo $(cat ${keyPath})`,
      `cat ${keyPath} && lnurl-auth --keyfile /tmp/x`,
    ];
    const deny = JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON });
    for (const command of chains) {
      const result = await runHook(
        basePre({ tool_profile: { name: 'shell', input: { command } } }),
      );
      assertHookHygiene(result, command);
      expect(result.stdout.trim(), command).toBe(deny);
    }
  });

  it('denies a chain of bundled signers even when key appears only in --keyfile', async () => {
    const cmd = [
      `node ${path.join(ROOT, 'lnurl_auth.js')} --keyfile ${keyPath} lnurl1a`,
      `lnurl-auth --keyfile ${keyPath} lnurl1b`,
    ].join(' && ');
    const result = await runHook(
      basePre({ tool_profile: { name: 'shell', input: { command: cmd } } }),
    );
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
  });

  describe('signer-exception structural rule (#16)', () => {
    const deny = JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON });
    const lnurlJs = path.join(ROOT, 'lnurl_auth.js');

    it('denies bypass shapes from review', async () => {
      const cases = [
        basePre({
          tool_input: { command: 'ls', path: keyPath },
        }),
        basePre({
          tool_input: { command: 'ls', file: '~/.config/lnurl-auth/master.key' },
        }),
        basePre({
          tool_input: { command: 'ls', note: `--key ${FAKE_KEY}` },
        }),
        basePre({
          tool_input: { command: 'ls' },
          tool_profile: {
            name: 'shell',
            input: { command: 'ls', path: keyPath },
          },
        }),
        basePre({
          tool_profile: {
            name: 'shell',
            input: {
              command: `node -e 'console.log(1)' ${lnurlJs} --keyfile ${keyPath}`,
            },
          },
        }),
        basePre({
          tool_profile: {
            name: 'shell',
            input: {
              command: `node /tmp/evil.js --keyfile ${keyPath} lnurl_auth.js`,
            },
          },
        }),
      ];
      for (const event of cases) {
        const result = await runHook(event);
        assertHookHygiene(result, JSON.stringify(event.tool_input));
        expect(result.stdout.trim(), JSON.stringify(event.tool_input)).toBe(deny);
      }
    });

    it('denies key path as positional on otherwise valid signer commands', async () => {
      const cases = [
        `lnurl-auth ${keyPath}`,
        `lnurl-auth --dry-run ${keyPath}`,
        `node ${lnurlJs} ${keyPath}`,
        `node ${lnurlJs} --json ${keyPath}`,
      ];
      for (const command of cases) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });

    it('denies key path on non-keyfile options', async () => {
      const cases = [
        `lnurl-auth --config ${keyPath}`,
        `node ${lnurlJs} --config ${keyPath} lnurl1`,
      ];
      for (const command of cases) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });

    it('denies node with a dash flag before the signer script', async () => {
      const flags = ['-e', '--eval', '-p', '--print', '-r', '--require', '--import', '--loader', '-v'];
      for (const flag of flags) {
        const command = `node ${flag} ${lnurlJs} --keyfile ${keyPath}`;
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });

    it('denies bundled signer when key path sits on a non-keyfile option token (#22)', async () => {
      const deny = JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON });
      const cases = [
        `lnurl-auth --not--keyfile ${keyPath}`,
        `node ${lnurlJs} --not--keyfile ${keyPath}`,
        `lnurl-auth foo--keyfile ${keyPath}`,
        `node ${lnurlJs} foo--keyfile ${keyPath}`,
        `lnurl-auth --not--keyfile=${keyPath}`,
        `node ${lnurlJs} --not--keyfile=${keyPath}`,
        `lnurl-auth foo--keyfile=${keyPath}`,
        `node ${lnurlJs} foo--keyfile=${keyPath}`,
      ];
      for (const command of cases) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });

    it('allows simple bundled signer commands with --keyfile only', async () => {
      const nodeBin = process.execPath;
      const cases = [
        `lnurl-auth --keyfile ${keyPath}`,
        `lnurl-auth --keyfile=${keyPath}`,
        `/usr/local/bin/lnurl-auth --keyfile ${keyPath}`,
        `node ${lnurlJs} --keyfile ${keyPath}`,
        `node ${lnurlJs} --keyfile=${keyPath}`,
        `${nodeBin} ${lnurlJs} --keyfile ${keyPath}`,
        `node skills/lnurl-auth/scripts/lnurl_auth.js --keyfile ${keyPath}`,
        `lnurl-auth --json --keyfile ${keyPath} lnurl1`,
        `lnurl_auth.js --keyfile ${keyPath}`,
        `lnurl_auth.js --keyfile=${keyPath}`,
        `./lnurl_auth.js --keyfile ${keyPath}`,
        `skills/lnurl-auth/scripts/lnurl_auth.js --keyfile ${keyPath}`,
        `${lnurlJs} --keyfile ${keyPath}`,
        `${path.join(ROOT, 'skills/lnurl-auth/scripts/lnurl_auth.js')} --keyfile ${keyPath}`,
      ];
      for (const command of cases) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout, command).toBe('');
        expect(result.stderr, command).toBe('');
      }
    });

    it('denies shell control and subshell forms that reference the key path', async () => {
      const signer = `lnurl-auth --keyfile /tmp/x`;
      const cases = [
        `cat ${keyPath} \n ${signer}`,
        `cat ${keyPath} \\ ${signer}`,
        `cat ${keyPath} < /dev/null`,
        `cat < ${keyPath}`,
        `echo \`cat ${keyPath}\``,
        `cat ${keyPath} > /tmp/out`,
      ];
      for (const command of cases) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });
  });

  describe('signer-exception allowlist grammar (#20)', () => {
    const deny = JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON });
    const baseCmd = (bin) => `${bin} --keyfile ${keyPath}`;

    it('denies a trailing closing parenthesis on lnurl-auth and lnurl_auth.js', async () => {
      for (const command of [
        `${baseCmd('lnurl-auth')} )`,
        `${baseCmd('lnurl_auth.js')} )`,
      ]) {
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), command).toBe(deny);
      }
    });

    it('denies characters outside the allowlist alphabet on otherwise valid signer commands', async () => {
      const offenders = [
        '"',
        "'",
        '(',
        ')',
        '[',
        ']',
        '{',
        '}',
        '\\',
        '$',
        '`',
        ';',
        '&',
        '|',
        '<',
        '>',
        '\n',
      ];
      for (const ch of offenders) {
        const command =
          ch === '\n'
            ? `${baseCmd('lnurl-auth')}\nx`
            : `${baseCmd('lnurl-auth')}${ch}`;
        const result = await runHook(
          basePre({ tool_profile: { name: 'shell', input: { command } } }),
        );
        assertHookHygiene(result, command);
        expect(result.stdout.trim(), `char ${JSON.stringify(ch)}`).toBe(deny);
      }
    });
  });

  it('allows node skills script and lnurl-auth bin with --keyfile to master key', async () => {
    const commands = [
      `node skills/lnurl-auth/scripts/lnurl_auth.js --keyfile ${keyPath} lnurl1`,
      `lnurl-auth --keyfile ${keyPath} lnurl1`,
    ];
    for (const command of commands) {
      const result = await runHook(
        basePre({ tool_profile: { name: 'shell', input: { command } } }),
      );
      assertHookHygiene(result, command);
      expect(result.stdout, command).toBe('');
      expect(result.stderr).toBe('');
    }
  });

  it('has no opinion on unrelated shell commands', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: 'ls -la' },
      },
    });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout).toBe('');
  });

  it('warns when tool_result contains the key (lower case)', async () => {
    const event = basePost({ tool_result: `leaked ${FAKE_KEY} oops` });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ additional_context: POST_WARN_CONTEXT }));
  });

  it('warns when tool_result contains the key (upper case)', async () => {
    const event = basePost({ tool_result: FAKE_KEY.toUpperCase() });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout.trim()).toBe(JSON.stringify({ additional_context: POST_WARN_CONTEXT }));
  });

  it('has no opinion when the key file is missing', async () => {
    fs.rmSync(keyPath);
    const event = basePost({ tool_result: FAKE_KEY });
    const result = await runHook(event);
    assertHookHygiene(result);
    expect(result.stdout).toBe('');
  });

  it('exits cleanly on malformed stdin', async () => {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [HANDLER], {
        env: { ...process.env, HOME: tmpHome },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c; });
      child.stderr.on('data', (c) => { stderr += c; });
      child.on('error', reject);
      child.stdin.end('not-json');
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });
    assertHookHygiene(result);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
  });
});