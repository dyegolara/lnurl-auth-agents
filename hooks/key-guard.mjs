import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const KEY_REL = '.config/lnurl-auth/master.key';

const PRE_DENY_REASON =
  'Blocked: this is the lnurl-auth plugin master signing key. It must never enter the conversation. The bundled lnurl-auth signer reads it automatically—use the skill or MCP tool instead of reading the key file or passing --key.';

const POST_WARN_CONTEXT =
  'The previous tool output contains the lnurl-auth plugin master signing key. Do not repeat, store, log, or commit it. Tell the user their master key was exposed in tool output so they can rotate it (generate a new key with --generate).';

const GRAMMAR_WORD = /[A-Za-z0-9._~/@:+-]+/;
const GRAMMAR_TOKEN = new RegExp(
  `(?:--${GRAMMAR_WORD.source}=${GRAMMAR_WORD.source}|${GRAMMAR_WORD.source})`,
);
const ALLOWLIST_COMMAND_RE = new RegExp(
  `^${GRAMMAR_TOKEN.source}(?: +${GRAMMAR_TOKEN.source})*$`,
);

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

function matchesAllowlistGrammar(text) {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return ALLOWLIST_COMMAND_RE.test(trimmed);
}

function grammarTokens(text) {
  return text.trim().split(/ +/).filter(Boolean);
}

function isNodeExecutable(token) {
  return token === 'node' || token.endsWith('/node');
}

function isDashFlag(token) {
  return token.startsWith('-');
}

function longOptionName(token) {
  if (!token.startsWith('--')) return null;
  const eq = token.indexOf('=');
  if (eq === -1) return null;
  return token.slice(2, eq);
}

function removeKeyfileOptions(text) {
  const tokens = grammarTokens(text);
  const kept = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (token === '--keyfile') {
      i += 1;
      continue;
    }
    if (longOptionName(token) === 'keyfile') {
      continue;
    }
    kept.push(token);
  }
  return kept.join(' ');
}

function hasKeyfileOption(text) {
  const tokens = grammarTokens(text);
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i] === '--keyfile' && i + 1 < tokens.length) return true;
    if (longOptionName(tokens[i]) === 'keyfile') return true;
  }
  return false;
}

function isAllowedSignerCommand(text) {
  if (referencesRawKey(text)) return false;
  if (!referencesKeyPath(text)) return false;
  if (!hasKeyfileOption(text)) return false;
  if (!matchesAllowlistGrammar(text)) return false;

  const tokens = grammarTokens(text);
  if (tokens.length === 0) return false;

  const firstBase = executableBase(tokens[0]);

  if (firstBase === 'lnurl-auth' || firstBase === 'lnurl_auth.js') {
    // ok
  } else if (isNodeExecutable(tokens[0])) {
    if (tokens.length < 2) return false;
    if (isDashFlag(tokens[1])) return false;
    if (executableBase(tokens[1]) !== 'lnurl_auth.js') return false;
  } else {
    return false;
  }

  const stripped = removeKeyfileOptions(text);
  if (referencesKeyPath(stripped)) return false;

  return true;
}

function collectPreStrings(event) {
  const strings = [];

  function addValues(container) {
    if (container == null) return;
    if (typeof container === 'object' && !Array.isArray(container)) {
      for (const value of Object.values(container)) {
        const s = stringifyValue(value);
        if (s) strings.push(s);
      }
    } else {
      const s = stringifyValue(container);
      if (s) strings.push(s);
    }
  }

  addValues(event.tool_input);
  addValues(event.tool_profile?.input);
  return strings;
}

function preStringShouldDeny(str) {
  if (referencesRawKey(str)) return true;
  if (referencesKeyPath(str)) return !isAllowedSignerCommand(str);
  return false;
}

function handlePreToolUse(event) {
  for (const str of collectPreStrings(event)) {
    if (preStringShouldDeny(str)) {
      process.stdout.write(`${JSON.stringify({ decision: 'deny', reason: PRE_DENY_REASON })}\n`);
      return;
    }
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