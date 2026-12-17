import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const ROOT = path.join(import.meta.dirname, '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'agent-plugins-1.1.0');

function readJSON(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), 'utf8'));
}

function compileSchema(name) {
  const ajv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(ajv);
  const schema = JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf8'));
  return ajv.compile(schema);
}

describe('Agent Plugins 1.1.0 package identity', () => {
  it('plugin.json validates against the official schema', () => {
    const validate = compileSchema('plugin.schema.json');
    const manifest = readJSON('plugin.json');
    expect(validate(manifest), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it('mcp.json validates against the official schema', () => {
    const validate = compileSchema('mcp.schema.json');
    const manifest = readJSON('mcp.json');
    expect(validate(manifest), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it('hooks.json validates against the official schema', () => {
    const validate = compileSchema('hooks.schema.json');
    const manifest = readJSON('hooks.json');
    expect(validate(manifest), JSON.stringify(validate.errors, null, 2)).toBe(true);
  });

  it('every shipped version field agrees on VERSION', () => {
    const version = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    expect(version).toBe('1.5.0');
    const paths = [
      'package.json',
      'plugin.json',
      '.claude-plugin/plugin.json',
      '.codex-plugin/plugin.json',
      '.cursor-plugin/plugin.json',
      'openclaw.plugin.json',
    ];
    for (const rel of paths) {
      expect(readJSON(rel).version, rel).toBe(version);
    }
    const lock = readJSON('package-lock.json');
    expect(lock.version).toBe(version);
    expect(lock.packages[''].version).toBe(version);
  });
});