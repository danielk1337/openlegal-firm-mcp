// The legal-source MCP servers the firm server can host: the same ids, entries, data files and key variables as the
// OpenLegal registry (`crates/ol-sources/registry/sources.json`). `test-e2e.mjs` checks this table against the registry
// when the repository is present, so the two cannot drift apart unnoticed.
//
// runtime "node":          <NODE_BIN> <SOURCES_DIR>/<script>                         (cwd: the script's repository)
// runtime "venv":          <SOURCES_DIR>/<repo>/.venv/bin/<bin>                      (cwd: the repository)
// runtime "python-module": <SOURCES_DIR>/<repo>/.venv/bin/python -m <module>         (cwd: the repository,
//                          PYTHONPATH=<SOURCES_DIR>/<repo>, PYTHONSAFEPATH=1)
// runtime "remote-http":   no process: requests are forwarded over MCP Streamable HTTP to <url> (or the override in
//                          `urlEnv`) with `Authorization: Bearer <keyEnv>`; only the listed `tools` may be called.

import fs from 'node:fs';
import path from 'node:path';

export const SOURCES = Object.freeze([
  { id: 'isap', runtime: 'node', script: 'mcp-isap/dist/index.js' },
  { id: 'saos', runtime: 'node', script: 'mcp-saos/dist/index.js' },
  { id: 'nsa', runtime: 'node', script: 'mcp-nsa/dist/index.js' },
  { id: 'krs', runtime: 'node', script: 'mcp-krs/dist/index.js' },
  { id: 'eureka', runtime: 'node', script: 'mcp-eureka/dist/index.js' },
  { id: 'kio', runtime: 'venv', repo: 'kio-orzeczenia-mcp', bin: 'kio-orzeczenia-mcp', startupMs: 30000 },
  { id: 'lawscrapper', runtime: 'venv', repo: 'law-scrapper-mcp', bin: 'law-scrapper', startupMs: 30000, stateful: true },
  { id: 'euaiact', runtime: 'node', script: 'eu-ai-act-mcp/dist/index.js' },
  { id: 'eucompliance', runtime: 'node', script: 'mcp-eu-compliance/dist/index.js' },
  { id: 'eusparql', runtime: 'node', script: 'mcp-eu-sparql/dist/index.js' },
  { id: 'eurlex', runtime: 'node', script: 'mcp-eur-lex/bin/cli.js' },
  {
    id: 'eulaw',
    runtime: 'node',
    script: 'comprehensive-eu-law-mcp/dist/src/index.js',
    requiresFile: 'comprehensive-eu-law-mcp/dist/data/database.db',
  },
  { id: 'legalize', runtime: 'venv', repo: 'legalize-mcp', bin: 'legalize-mcp', startupMs: 30000 },
  {
    id: 'courtlistener',
    runtime: 'python-module',
    repo: 'courtlistener-mcp',
    module: 'app',
    startupMs: 30000,
    keyEnv: 'COURT_LISTENER_API_KEY',
  },
  {
    // W12-A: the Terms Monitor (read-only policies & terms monitor of AI providers), a remote MCP server.
    id: 'termsmonitor',
    runtime: 'remote-http',
    url: 'https://monitor-polityk-mcp.byst.re/mcp',
    urlEnv: 'TERMS_MONITOR_MCP_URL',
    keyEnv: 'TERMS_MONITOR_MCP_TOKEN',
    startupMs: 30000,
    tools: ['stan_danych', 'przeglad_zmian', 'zmiany_dokumentu', 'tekst_dokumentu'],
  },
]);

/** Source ids as OpenLegal accepts them (`ol_sources::registry::valid_server_id`). */
export const SOURCE_ID = /^[a-z0-9]{1,32}$/;

const isWindows = process.platform === 'win32';

function rel(base, relative) {
  return path.join(base, ...relative.split('/'));
}

function venvProgram(sourcesDir, repo, name) {
  const venv = path.join(sourcesDir, repo, '.venv');
  return isWindows ? path.join(venv, 'Scripts', `${name}.exe`) : path.join(venv, 'bin', name);
}

/** Loopback hosts (plain http:// is allowed only for them, e.g. a test stand-in of a remote source). */
export function isLoopbackHost(host) {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(h);
}

/** A remote source's address: https:// (http:// only on loopback), no credentials, query or fragment. */
export function validRemoteUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048 || /[\s\x00-\x1f]/.test(raw)) return null;
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const plain = url.protocol === 'http:';
  if (url.protocol !== 'https:' && !plain) return null;
  if (plain && !isLoopbackHost(url.hostname)) return null;
  if (url.username || url.password || url.search || url.hash) return null;
  return url.href;
}

/** A bearer token as an HTTP header value: visible ASCII, no spaces, at most 4096 characters. */
export function validBearer(token) {
  return typeof token === 'string' && token.length > 0 && token.length <= 4096 && /^[\x21-\x7e]+$/.test(token);
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * How each source starts from `sourcesDir`, and whether it can: `{ id, runtime, ready, reason, command, args, cwd,
 * env, stateful, startupMs, keyEnv }`. `reason` (when not ready): `not-installed`, `needs-data` or `needs-key` (a
 * remote source also `bad-url`, `bad-key`). `env` holds only the source's own variables (never the server's token);
 * the key comes from `environment`. A remote source (`runtime: "remote-http"`) has `remote: { url, tools }` and its
 * key in the non-enumerable `upstreamToken` (never serialised, never logged).
 */
export function resolveSources(sourcesDir, { nodeBin, environment = process.env, only = null } = {}) {
  return SOURCES.filter((s) => !only || only.has(s.id)).map((s) => {
    if (s.runtime === 'remote-http') return resolveRemote(s, environment);
    const env = {};
    let command;
    let args = [];
    let cwd;
    let entry;
    if (s.runtime === 'node') {
      entry = rel(sourcesDir, s.script);
      command = nodeBin;
      args = [entry];
      const repo = s.script.includes('/') ? s.script.split('/')[0] : '';
      cwd = repo ? path.join(sourcesDir, repo) : sourcesDir;
    } else if (s.runtime === 'venv') {
      entry = venvProgram(sourcesDir, s.repo, s.bin);
      command = entry;
      cwd = path.join(sourcesDir, s.repo);
    } else {
      entry = venvProgram(sourcesDir, s.repo, 'python');
      command = entry;
      args = ['-m', s.module];
      cwd = path.join(sourcesDir, s.repo);
      env.PYTHONPATH = path.join(sourcesDir, s.repo);
      env.PYTHONSAFEPATH = '1';
    }
    let reason = null;
    if (!isFile(entry)) reason = 'not-installed';
    else if (s.requiresFile && !isFile(rel(sourcesDir, s.requiresFile))) reason = 'needs-data';
    else if (s.keyEnv && !(environment[s.keyEnv] || '').trim()) reason = 'needs-key';
    if (s.keyEnv && !reason) env[s.keyEnv] = environment[s.keyEnv].trim();
    return {
      id: s.id,
      runtime: s.runtime,
      ready: reason === null,
      reason,
      command,
      args,
      cwd,
      env,
      stateful: Boolean(s.stateful),
      startupMs: s.startupMs ?? 20000,
      keyEnv: s.keyEnv ?? null,
    };
  });
}

function resolveRemote(s, environment) {
  const override = (environment[s.urlEnv] || '').trim();
  const url = validRemoteUrl(override || s.url);
  const token = (environment[s.keyEnv] || '').trim();
  let reason = null;
  if (!url) reason = 'bad-url';
  else if (!token) reason = 'needs-key';
  else if (!validBearer(token)) reason = 'bad-key';
  const out = {
    id: s.id,
    runtime: s.runtime,
    ready: reason === null,
    reason,
    remote: { url, tools: Object.freeze([...s.tools]) },
    env: {},
    stateful: false,
    startupMs: s.startupMs ?? 20000,
    keyEnv: s.keyEnv,
  };
  // Not enumerable: JSON.stringify, console.log and object spreads never carry it.
  Object.defineProperty(out, 'upstreamToken', { value: reason === null ? token : null, enumerable: false });
  return out;
}
