# Changelog

## 1.5.0

- Adopt Agent Plugins 1.1.0 package identity at the repo root (`plugin.json`, `mcp.json`, `hooks.json`).
- Ship a portable `key-guard` hook on `PreToolUse` and `PostToolUse` to block reads of the default master key file and warn when tool output leaks the key.
- Restrict the signer `--keyfile` exception to bundled `lnurl_auth.js`, `node` running that script, or the `lnurl-auth` bin only; deny chained shell commands that touch the key path any other way.
- Scan each PreToolUse field string independently; allow the default key path only on one simple bundled-signer command with `--keyfile`, without shell chaining or `node` flags before the script.
- Extend the signer exception to direct `lnurl_auth.js` invocations when `argv[0]` basename is exactly `lnurl_auth.js`, with the same `--keyfile`-only constraints as `lnurl-auth` and `node` paths.
- Gate the signer `--keyfile` exception on a whole-command allowlist grammar so shell metacharacters cannot bypass the guard one character at a time.
- Treat the signer key-file option only when the option name is exactly `keyfile`, not when a larger token merely contains those letters.
- Document Agent Plugin install in README; CI syntax-checks `hooks/key-guard.mjs`.
- Bump release version to 1.5.0 across manifests; native client manifests unchanged in layout.

## 1.4.1

- fix(bundle): self-contain runtime + slim ClawHub bundle (v1.4.1)

## 1.4.0

- feat: publish ClawHub bundle-plugin (add openclaw.plugin.json, v1.4.0)