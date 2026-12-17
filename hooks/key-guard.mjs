import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEY_REL = '.config/lnurl-auth/master.key';

const PRE_DENY_REASON =
  'Blocked: this is the lnurl-auth plugin master signing key. It must never enter the conversation. The bundled lnurl-auth signer reads it automatically—use the skill or MCP tool instead of reading the key file or passing --key.';

const POST_WARN_CONTEXT =
  'The previous tool output contains the lnurl-auth plugin master signing key. Do not repeat, store, log, or commit it. Tell the user their master key was exposed in tool output so they can rotate it (generate a new key with --generate).';

function defaultKeyPath() {
  return path.join(os.homedir(), KEY_REL);
}

function keyPathNeedles() {
  const home = os.homedir();
  const abs = path.join(home, KEY_REL);
  return [
    abs,
    path.join('~', KEY_REL),
    path.join('$HOME', KEY_REL),
    path.join('${HOME}', KEY_REL),
    KEY_REL,
  ];
}

function stringifyValue(value) {
  if (value == null) return '';
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function referencesKeyPath(text) {
  if (!text) return false;
  for (const needle of keyPathNeedles()) {
    if (text.includes(needle)) return true;
  }
  return false;
}

const RAW_KEY_RE = /--key(?:=|\s+)([0-9a-fA-F]{64})\b/;

function referencesRawKey(text) {
  return RAW_KEY_RE.test(text ?? '');
}

function executableBase(token) {
  const i = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return i === -1 ? token : token.slice(i + 1);
}

function isBundledSignerSegment(segment) {
  const s = segment.trim();
  if (!s) return true;
  const first = s.split(/\s+/)[0];
  const base = executableBase(first);

  if (base === 'lnurl-auth') return true;
  if (base === 'lnurl_auth.js') return true;

  if (base === 'node') {
    return (
      /\blnurl_auth\.js(?:\s|$)/.test(s) ||
      /skills\/lnurl-auth\/scripts\/lnurl_auth\.js/.test(s)
    );
  }
  return false;
}

const CHAIN_SPLIT_RE = /\s*(?:;|&&|\|\|?)\s*/;

function collectChainSegments(text) {
  const segments = [];
  const queue = [text];
  while (queue.length > 0) {
    let cur = queue.shift();
    cur = cur.replace(/\$\(([^()]*)\)/g, (_, inner) => {
      queue.push(inner);
      return ' ';
    });
    for (const part of cur.split(CHAIN_SPLIT_RE)) {
      const t = part.trim();
      if (t) segments.push(t);
    }
  }
  return segments;
}

function removeKeyfileOptions(text) {
  return text.replace(/--keyfile(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g, '');
}

function isSignerKeyfileOnly(text) {
  if (referencesRawKey(text)) return false;
  if (!referencesKeyPath(text)) return false;
  if (!/--keyfile(?:=|\s+)\S+/.test(text)) return false;

  for (const seg of collectChainSegments(text)) {
    if (!isBundledSignerSegment(seg)) return false;
  }

  let stripped = removeKeyfileOptions(text);
  stripped = stripped.replace(/\$\([^()]*\)/g, '');
  return !referencesKeyPath(stripped);
}

function collectPreText(event) {
  const chunks = [stringifyValue(event.tool_input)];
  const profileInput = event.tool_profile?.input;
  if (profileInput != null) {
    if (typeof profileInput === 'object' && !Array.isArray(profileInput)) {
      for (const value of Object.values(profileInput)) {
        chunks.push(stringifyValue(value));
      }
    }
    chunks.push(stringifyValue(profileInput));
  }
  return chunks.filter(Boolean).join('\n');
}

function extractShellCommands(event) {
  const commands = [];
  const toolInput = event.tool_input;
  if (toolInput != null && typeof toolInput === 'object' && typeof toolInput.command === 'string') {
    commands.push(toolInput.command);
  }
  const profileInput = event.tool_profile?.input;
  if (
    profileInput != null &&
    typeof profileInput === 'object' &&
    typeof profileInput.command === 'string'
  ) {
    commands.push(profileInput.command);
  }
  return commands;
}

function preToolAllowsKeyReference(event) {
  const commands = extractShellCommands(event);
  if (commands.length > 0) {
    return commands.every(
      (cmd) =>
        (!referencesKeyPath(cmd) && !referencesRawKey(cmd)) || isSignerKeyfileOnly(cmd),
    );
  }
  const text = collectPreText(event);
  return isSignerKeyfileOnly(text);
}

function handlePreToolUse(event) {
  const text = collectPreText(event);
  if (preToolAllowsKeyReference(event)) return;
  if (referencesKeyPath(text) || referencesRawKey(text)) {
    process.stdout.write(`${JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON })}\n`);
  }
}

function collectPostText(event) {
  const chunks = [stringifyValue(event.tool_result)];
  const profileResult = event.tool_profile?.result;
  if (profileResult != null) {
    chunks.push(stringifyValue(profileResult));
  }
  return chunks.filter(Boolean).join('\n');
}

function handlePostToolUse(event) {
  let keyHex;
  try {
    keyHex = fs.readFileSync(defaultKeyPath(), 'utf8').trim();
  } catch {
    return;
  }
  if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) return;
  const haystack = collectPostText(event);
  if (haystack.toLowerCase().includes(keyHex.toLowerCase())) {
    process.stdout.write(`${JSON.stringify({ additional_context: POST_WARN_CONTEXT })}\n`);
  }
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function main() {
  try {
    const raw = await readStdin();
    if (!raw.trim()) return;
    let event;
    try {
      event = JSON.parse(raw);
    } catch {
      return;
    }
    const name = event.hook_event_name;
    if (name === 'PreToolUse') {
      handlePreToolUse(event);
    } else if (name === 'PostToolUse') {
      handlePostToolUse(event);
    }
  } catch {
    // no opinion
  }
}

main();