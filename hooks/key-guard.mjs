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

const SIGNER_MARKERS = [
  /\blnurl-auth\b/,
  /lnurl_auth\.js/,
  /skills\/lnurl-auth\/scripts\/lnurl_auth\.js/,
];

function mentionsSigner(text) {
  return SIGNER_MARKERS.some((re) => re.test(text));
}

function isSignerKeyfileOnly(text) {
  if (!mentionsSigner(text)) return false;
  if (referencesRawKey(text)) return false;
  if (!/--keyfile(?:=|\s+)\S+/.test(text)) return false;
  let stripped = text;
  for (const re of SIGNER_MARKERS) {
    stripped = stripped.replace(re, '');
  }
  stripped = stripped.replace(/--keyfile(?:=|\s+)(?:"[^"]*"|'[^']*'|\S+)/g, '');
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

function handlePreToolUse(event) {
  const text = collectPreText(event);
  if (isSignerKeyfileOnly(text)) return;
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