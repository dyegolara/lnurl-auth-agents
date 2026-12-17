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
    expect(result.code).toBe(0);
    expect(result.stderr).toBe('');
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
    expect(result.stdout).not.toContain(FAKE_KEY);
  });

  it('denies shell cat of ~/.config/lnurl-auth/master.key', async () => {
    const event = basePre({
      tool_profile: {
        name: 'shell',
        input: { command: 'cat ~/.config/lnurl-auth/master.key' },
      },
    });
    const result = await runHook(event);
    expect(result.stdout.trim()).toBe(JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON }));
    expect(result.stdout).not.toContain(FAKE_KEY);
  });

  it('denies native tool_input without tool_profile', async () => {
    const event = basePre({
      tool_input: { command: `cat ${keyPath}` },
    });
    const result = await runHook(event);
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
      expect(result.code).toBe(0);
      expect(result.stderr).toBe('');
      expect(result.stdout.trim()).toBe(deny);
      expect(result.stdout).not.toContain(FAKE_KEY);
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
      expect(result.stdout.trim(), command).toBe(deny);
    }
  });

  it('allows a chain of only bundled signers with master key only in --keyfile', async () => {
    const cmd = [
      `node ${path.join(ROOT, 'lnurl_auth.js')} --keyfile ${keyPath} lnurl1a`,
      `lnurl-auth --keyfile ${keyPath} lnurl1b`,
    ].join(' && ');
    const result = await runHook(
      basePre({ tool_profile: { name: 'shell', input: { command: cmd } } }),
    );
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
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
    expect(result.stdout).toBe('');
  });

  it('warns when tool_result contains the key (lower case)', async () => {
    const event = basePost({ tool_result: `leaked ${FAKE_KEY} oops` });
    const result = await runHook(event);
    expect(result.stdout.trim()).toBe(JSON.stringify({ additional_context: POST_WARN_CONTEXT }));
    expect(result.stdout.toLowerCase()).not.toContain(FAKE_KEY);
  });

  it('warns when tool_result contains the key (upper case)', async () => {
    const event = basePost({ tool_result: FAKE_KEY.toUpperCase() });
    const result = await runHook(event);
    expect(result.stdout.trim()).toBe(JSON.stringify({ additional_context: POST_WARN_CONTEXT }));
  });

  it('has no opinion when the key file is missing', async () => {
    fs.rmSync(keyPath);
    const event = basePost({ tool_result: FAKE_KEY });
    const result = await runHook(event);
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
    expect(result.code).toBe(0);
    expect(result.stdout).toBe('');
    expect(result.stderr).toBe('');
    expect(stderrAndStdout(result)).not.toContain(FAKE_KEY);
  });
});

function stderrAndStdout({ stdout, stderr }) {
  return stdout + stderr;
}