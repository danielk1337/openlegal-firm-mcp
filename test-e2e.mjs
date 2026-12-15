#!/usr/bin/env node
// Self-test of the firm legal-sources server: starts `server.mjs` on an ephemeral loopback port against mock stdio MCP
// servers (and the real built `mcp-isap` when present), checks the HTTP endpoints, the token, the multiplexing, crash
// restarts and privacy of the logs, then runs OpenLegal's real bridge (`ol-mcp-gate`, the same chain the engine starts:
// `ol-mcp-gate --source <id> -- ol-mcp-gate`) against it.
//
//   node test-e2e.mjs [--require-gate] [--require-real]
//
// OL_MCP_GATE: the gate binary (default <repo>/target/debug/ol-mcp-gate; `cargo build -p ol-sources --bin ol-mcp-gate`).
// REAL_SOURCES_DIR: a built `mcp-legal-data` (default ~/Developer/openlegal/legal-openwork/repos/mcp-legal-data).
// A part that cannot run says SKIP with the reason (it never passes silently); --require-* turns a SKIP into a failure.

import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

import { SOURCES } from './sources.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..', '..');
const SERVER = path.join(here, 'server.mjs');
const TOKEN = 'test-token-0123456789-abcdefghij';
const CANARY = 'KANAREK-Kowalski-44051401359';
const SECRET_ENV = 'SECRET-ENV-CANARY-987654321';
const KEY = 'courtlistener-key-canary-0001';
const METHOD_CANARY = 'METODA-Nowak-90010112345';
// W12-A: the remote source's key (a test value, never a real one) and a canary in its answers.
const UPSTREAM_TOKEN = 'terms-upstream-key-canary-0123456789';
const UPSTREAM_ANSWER = 'ODPOWIEDZ-MONITORA-canary-777';
const requireGate = process.argv.includes('--require-gate');
const queryPublic = process.argv.includes('--query-public-isap');
const requireReal = queryPublic || process.argv.includes('--require-real');
const isWindows = process.platform === 'win32';

let passed = 0;
const skipped = [];
const cleanup = [];

function ok(name) {
  passed++;
  process.stdout.write(`ok ${passed} - ${name}\n`);
}

function skip(name, why) {
  if ((name.includes('gate') && requireGate) || (name.includes('real') && requireReal)) {
    throw new Error(`${name}: required but cannot run: ${why}`);
  }
  skipped.push(name);
  process.stdout.write(`SKIP - ${name}: ${why}\n`);
}

// ---- fixtures -------------------------------------------------------------------------------------------------

function registryTools(id) {
  const file = path.join(repo, 'crates', 'ol-sources', 'registry', 'tools', `${id}.json`);
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')).tools;
  } catch {
    return null;
  }
}

/** A stdio MCP server that echoes calls and offers test tools (crash, slow, env, ping the client, noise, big). */
function mockSource(id, tools) {
  return `
const TOOLS = ${JSON.stringify(tools)};
let inits = 0;
const waiting = new Map();
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
const text = (id, t) => out({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: t }] } });
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); handle(line); }
});
process.stdin.on('end', () => process.exit(0));
function handle(line) {
  process.stderr.write('STDERR-LEAK ' + line + '\\n');
  const m = JSON.parse(line);
  if (m.method === undefined) { const w = waiting.get(m.id); if (w) { waiting.delete(m.id); w(m); } return; }
  if (m.id === undefined) return;
  if (m.method === 'initialize') {
    inits++;
    return out({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params.protocolVersion,
      capabilities: { tools: {} }, serverInfo: { name: 'mock-${id}', version: '1' } } });
  }
  if (m.method === 'tools/list') return out({ jsonrpc: '2.0', id: m.id, result: { tools: TOOLS } });
  if (m.method !== 'tools/call') return out({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } });
  const name = m.params.name, args = m.params.arguments || {};
  const info = 'mock ${id} ' + name + ' pid=' + process.pid + ' inits=' + inits + ' args=' + JSON.stringify(args);
  if (name === '__crash') process.exit(3);
  if (name === '__slow') return setTimeout(() => text(m.id, info), args.ms || 0);
  if (name === '__env') return text(m.id, JSON.stringify(process.env));
  if (name === '__big') return text(m.id, 'x'.repeat(17 * 1024 * 1024));
  if (name === '__noise') {
    process.stdout.write('banner line, not JSON\\n');
    out({ jsonrpc: '2.0', method: 'notifications/message', params: { level: 'info', data: 'noise' } });
    return text(m.id, info);
  }
  if (name === '__ping_client') {
    const sid = 'srv-' + m.id;
    waiting.set(sid, (r) => text(m.id, 'client answered ' + JSON.stringify(r.result)));
    return out({ jsonrpc: '2.0', id: sid, method: 'ping' });
  }
  return text(m.id, info);
}
`;
}

const TEST_TOOLS = ['__crash', '__slow', '__env', '__big', '__noise', '__ping_client'].map((name) => ({
  name,
  inputSchema: { type: 'object' },
}));

function writeExecutable(file, body) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
}

function makeSourcesDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firm-mcp-test-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sparql = registryTools('eusparql') ?? [
    { name: 'search_by_celex', inputSchema: { type: 'object', properties: { celex: { type: 'string' } }, required: ['celex'] } },
  ];
  const put = (rel, id, tools) => {
    const file = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, mockSource(id, tools));
    return file;
  };
  put('mcp-eu-sparql/dist/index.js', 'eusparql', [...sparql, ...TEST_TOOLS]);
  put('mcp-isap/dist/index.js', 'isap', TEST_TOOLS);
  if (!isWindows) {
    // A stateful venv source and a keyed python-module source, each a shell wrapper around a mock.
    const law = put('mock-lawscrapper.js', 'lawscrapper', TEST_TOOLS);
    writeExecutable(
      path.join(dir, 'law-scrapper-mcp', '.venv', 'bin', 'law-scrapper'),
      `#!/bin/sh\nexec "${process.execPath}" "${law}"\n`,
    );
    const cl = put('mock-courtlistener.js', 'courtlistener', TEST_TOOLS);
    writeExecutable(
      path.join(dir, 'courtlistener-mcp', '.venv', 'bin', 'python'),
      `#!/bin/sh\nexec "${process.execPath}" "${cl}"\n`,
    );
  }
  return dir;
}

// ---- the server under test ------------------------------------------------------------------------------------

async function startServer(env) {
  const child = spawn(process.execPath, [SERVER], {
    env: { PATH: process.env.PATH, HOME: process.env.HOME, PORT: '0', HOST: '127.0.0.1', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => {
    logs += d;
  });
  child.stdout.setEncoding('utf8');
  const base = await new Promise((resolve, reject) => {
    let out = '';
    const timer = setTimeout(() => reject(new Error(`server did not start:\n${logs}`)), 15000);
    child.stdout.on('data', (d) => {
      out += d;
      logs += d;
      const m = /listening on (\S+)/.exec(out);
      if (m) {
        clearTimeout(timer);
        resolve(m[1]);
      }
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      reject(new Error(`server exited (${code}):\n${logs}`));
    });
  });
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise((r) => child.once('exit', r));
    child.kill('SIGTERM');
    const hard = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(hard);
  };
  cleanup.push(stop);
  return { base, child, stop, logs: () => logs };
}

function client(base, token) {
  let session = null;
  const auth = token ? { authorization: `Bearer ${token}` } : {};
  const post = async (source, body, headers = {}) => {
    const res = await fetch(`${base}/mcp/${source}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        ...auth,
        ...(session ? { 'mcp-session-id': session } : {}),
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
    const s = res.headers.get('mcp-session-id');
    if (s) session = s;
    const text = await res.text();
    return { status: res.status, headers: res.headers, json: text ? JSON.parse(text) : null };
  };
  return {
    post,
    get session() {
      return session;
    },
    set session(v) {
      session = v;
    },
    async init(source) {
      session = null;
      const r = await post(source, {
        jsonrpc: '2.0',
        id: 0,
        method: 'initialize',
        params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      const n = await post(source, { jsonrpc: '2.0', method: 'notifications/initialized' });
      assert.equal(n.status, 202);
      return r;
    },
    async call(source, id, name, args = {}) {
      const r = await post(source, { jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
      assert.equal(r.status, 200, JSON.stringify(r.json));
      assert.deepEqual(r.json.id, id, 'the client id is restored');
      return r.json;
    },
  };
}

const textOf = (answer) => answer?.result?.content?.[0]?.text ?? '';
const pidOf = (answer) => Number(/pid=(\d+)/.exec(textOf(answer))?.[1]);

async function health(base, token) {
  const res = await fetch(`${base}/health`, { headers: token ? { authorization: `Bearer ${token}` } : {} });
  return { status: res.status, json: res.status === 200 ? await res.json() : null };
}

// ---- tests ----------------------------------------------------------------------------------------------------

function checkTableAgainstRegistry() {
  const file = path.join(repo, 'crates', 'ol-sources', 'registry', 'sources.json');
  if (!fs.existsSync(file)) return skip('table matches the registry', `no ${file}`);
  const registry = JSON.parse(fs.readFileSync(file, 'utf8')).sources;
  assert.deepEqual(
    SOURCES.map((s) => s.id),
    registry.map((s) => s.id),
    'the same sources, in the same order',
  );
  for (const r of registry) {
    const s = SOURCES.find((x) => x.id === r.id);
    assert.equal(s.runtime, r.entry.runtime, r.id);
    for (const k of ['script', 'repo', 'bin', 'module']) assert.equal(s[k], r.entry[k], `${r.id}.${k}`);
    assert.equal(s.url, r.entry.url, `${r.id}.url`);
    assert.equal(s.requiresFile, r.requires_file ?? undefined, `${r.id} requires_file`);
    assert.equal(s.keyEnv, r.key?.env, `${r.id} key`);
    assert.equal(Boolean(s.stateful), Boolean(r.stateful), `${r.id} stateful`);
    if (r.entry.runtime === 'remote-http') {
      // The tools the firm server forwards are exactly the registry's.
      const names = (registryTools(r.tools.file.replace(/\.json$/, '')) ?? []).map((x) => x.name);
      assert.deepEqual(s.tools, names, `${r.id} tools`);
    }
  }
  ok('the source table matches crates/ol-sources/registry/sources.json');
}

async function testServer(sourcesDir) {
  const srv = await startServer({
    SOURCES_DIR: sourcesDir,
    FIRM_MCP_TOKEN: TOKEN,
    CALL_TIMEOUT_MS: '3000',
    SECRET_CANARY: SECRET_ENV,
    COURT_LISTENER_API_KEY: KEY,
    LOG_REQUESTS: '1',
  });
  const { base } = srv;

  // Health and the token.
  assert.equal((await health(base, null)).status, 401);
  assert.equal((await health(base, 'wrong-token-0123456789-abcdefghi')).status, 401);
  const basic = await fetch(`${base}/health`, { headers: { authorization: `Basic ${TOKEN}` } });
  assert.equal(basic.status, 401);
  assert.equal(basic.headers.get('www-authenticate'), 'Bearer');
  const h = await health(base, TOKEN);
  assert.equal(h.status, 200);
  assert.equal(h.json.ok, true);
  for (const id of ['eusparql', 'isap', ...(isWindows ? [] : ['lawscrapper', 'courtlistener'])]) {
    assert.ok(h.json.sources.includes(id), id);
  }
  assert.ok(!h.json.sources.includes('eulaw'));
  assert.deepEqual(h.json.running, [], 'lazy: nothing started yet');
  assert.ok(h.json.unavailable.some((u) => u.id === 'eulaw' && u.reason === 'not-installed'));
  ok('/health: 401 without, with a wrong or non-Bearer token; 200 with it; lazy start');

  const noAuth = await fetch(`${base}/mcp/eusparql`, { method: 'POST', body: '{}', headers: { 'content-type': 'application/json' } });
  assert.equal(noAuth.status, 401);
  ok('/mcp/<source> needs the token');

  const c = client(base, TOKEN);
  // Routing and refusals.
  const origin = await fetch(`${base}/health`, { headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' } });
  assert.equal(origin.status, 403);
  const get = (p) => fetch(`${base}${p}`, { headers: { authorization: `Bearer ${TOKEN}` } }).then((r) => r.status);
  assert.equal(await get('/mcp'), 405);
  assert.equal(await get('/mcp/eusparql'), 405);
  assert.equal(await get('/nothing'), 404);
  assert.equal((await c.post('nieznane', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  assert.equal((await c.post('eulaw', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404, 'not installed');
  assert.equal((await c.post('EUSPARQL', { jsonrpc: '2.0', id: 1, method: 'ping' })).status, 404);
  assert.equal((await c.post('eusparql', '{"x":1}', { 'content-type': 'text/plain' })).status, 415);
  const parse = await c.post('eusparql', '{not json');
  assert.equal(parse.status, 400);
  assert.equal(parse.json.error.code, -32700);
  const big = await c.post('eusparql', JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping', pad: 'x'.repeat(16 * 1024 * 1024) }));
  assert.equal(big.status, 413);
  ok('refusals: Origin 403, GET 405, unknown/uninstalled source 404, 415, parse error 400, body over 16 MiB 413');

  // initialize, tools/list, tools/call.
  const init = await c.init('eusparql');
  const sessionA = c.session;
  assert.match(sessionA, /^[0-9a-f-]{36}$/);
  assert.equal(init.json.result.serverInfo.name, 'mock-eusparql');
  assert.equal(init.json.id, 0);
  const list = await c.post('eusparql', { jsonrpc: '2.0', id: 'lista', method: 'tools/list' });
  assert.equal(list.json.id, 'lista');
  assert.ok(list.json.result.tools.some((t) => t.name === 'search_by_celex'));
  const first = await c.call('eusparql', 7, 'search_by_celex', { celex: CANARY });
  assert.ok(textOf(first).includes(CANARY), 'the arguments reach the source');
  assert.ok(textOf(first).includes('inits=1'));
  const ping = await c.post('eusparql', { jsonrpc: '2.0', id: 8, method: 'ping' });
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 8, result: {} });
  ok('initialize (Mcp-Session-Id) + notifications/initialized (202) + tools/list + tools/call + ping');

  // One shared process, initialised once; ids remapped across sessions; concurrent calls.
  const c2 = client(base, TOKEN);
  await c2.init('eusparql');
  assert.notEqual(c2.session, sessionA);
  const calls = [];
  for (let i = 1; i <= 24; i++) {
    const who = i % 2 ? c : c2;
    calls.push(who.call('eusparql', i % 5, '__slow', { ms: (i * 37) % 200, n: i }).then((a) => [i, a]));
  }
  const answers = await Promise.all(calls);
  const pids = new Set();
  for (const [i, a] of answers) {
    assert.ok(textOf(a).includes(`"n":${i}`), `call ${i} got its own answer`);
    assert.ok(textOf(a).includes('inits=1'), 'the source was initialised once');
    pids.add(pidOf(a));
  }
  assert.equal(pids.size, 1, 'one shared process');
  const batch = await c.post('eusparql', [
    { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: '__slow', arguments: { n: 'a' } } },
    { jsonrpc: '2.0', method: 'notifications/progress', params: {} },
    { jsonrpc: '2.0', id: 'b', method: 'ping' },
  ]);
  assert.equal(batch.status, 200);
  assert.deepEqual(batch.json.map((x) => x.id), ['a', 'b']);
  ok('24 concurrent calls over two sessions with clashing ids: each gets its own answer from one process; batch');

  // Server-to-client requests, noise, oversized answers, timeouts.
  assert.equal(textOf(await c.call('eusparql', 30, '__ping_client')), 'client answered {}');
  assert.ok(textOf(await c.call('eusparql', 31, '__noise')).startsWith('mock eusparql'));
  const huge = await c.call('eusparql', 32, '__big');
  assert.match(huge.error.message, /too large/);
  const slow = await c.call('eusparql', 33, '__slow', { ms: 5000 });
  assert.equal(slow.error.code, -32001, 'timeout');
  assert.ok(textOf(await c.call('eusparql', 34, 'search_by_celex', { celex: '32016R0679' })).includes('inits=1'));
  ok("the source's ping answered, banners and notifications dropped, >16 MiB answer refused, timeout -32001");

  // Crash and restart.
  const pidBefore = pidOf(await c.call('eusparql', 40, 'search_by_celex', { celex: 'x' }));
  const crashed = await c.call('eusparql', 41, '__crash');
  assert.equal(crashed.error.code, -32000);
  const after = await c.call('eusparql', 42, 'search_by_celex', { celex: 'x' });
  assert.ok(pidOf(after) && pidOf(after) !== pidBefore, 'a new process');
  assert.ok(textOf(after).includes('inits=1'), 'the new process was initialised');
  // A session the server does not know (as after its own restart) is adopted for a shared source.
  c2.session = '11111111-2222-3333-4444-555555555555';
  assert.ok(textOf(await c2.call('eusparql', 43, 'search_by_celex', { celex: 'x' })).startsWith('mock eusparql'));
  ok('a crashed source is restarted on the next call; an unknown session is adopted');

  if (!isWindows) {
    // Stateful: one process per session.
    const s1 = client(base, TOKEN);
    const s2 = client(base, TOKEN);
    await s1.init('lawscrapper');
    await s2.init('lawscrapper');
    const p1 = pidOf(await s1.call('lawscrapper', 1, '__slow'));
    const p2 = pidOf(await s2.call('lawscrapper', 1, '__slow'));
    assert.ok(p1 && p2 && p1 !== p2, 'a stateful source runs once per session');
    const del = await fetch(`${base}/mcp/lawscrapper`, {
      method: 'DELETE',
      headers: { authorization: `Bearer ${TOKEN}`, 'mcp-session-id': s1.session },
    });
    assert.equal(del.status, 204);
    const none = client(base, TOKEN);
    const r = await none.post('lawscrapper', { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: '__slow' } });
    assert.match(r.json.error.message, /No session/);
    ok('a stateful source (lawscrapper) gets one process per session; DELETE ends it');

    // Sol W12 #6: an unknown stateful session id (minted before a restart, or one whose tombstone was evicted) is
    // never adopted: 404 "Session expired", no process is started for it, and initialize works again.
    const runningBefore = (await health(base, TOKEN)).json.running;
    for (const stale of ['22222222-3333-4444-5555-666666666666', s1.session, `${s2.session.slice(0, 9)}0000-0000-0000-000000000000`]) {
      const stranger = client(base, TOKEN);
      stranger.session = stale;
      const refusedStale = await stranger.post('lawscrapper', {
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: '__slow', arguments: {} },
      });
      assert.equal(refusedStale.status, 404, JSON.stringify(refusedStale.json));
      assert.equal(refusedStale.json.error.code, -32001);
      assert.equal(refusedStale.json.error.message, 'Session expired: send initialize again.');
      assert.equal(refusedStale.headers.get('mcp-session-id'), null);
    }
    assert.deepEqual((await health(base, TOKEN)).json.running, runningBefore, 'no process for an unknown stateful id');
    const again = client(base, TOKEN);
    again.session = '22222222-3333-4444-5555-666666666666';
    await again.init('lawscrapper');
    assert.notEqual(again.session, '22222222-3333-4444-5555-666666666666');
    assert.ok(pidOf(await again.call('lawscrapper', 8, '__slow')));
    ok('stateful: an unknown or pre-restart session id answers 404 "Session expired" (never adopted); initialize again works');

    // Environment: the key reaches its source; the token and anything else does not.
    const k = client(base, TOKEN);
    await k.init('courtlistener');
    const env = JSON.parse(textOf(await k.call('courtlistener', 1, '__env')));
    assert.equal(env.COURT_LISTENER_API_KEY, KEY);
    assert.equal(env.PYTHONSAFEPATH, '1');
    assert.equal(env.FIRM_MCP_TOKEN, undefined);
    assert.ok(!JSON.stringify(env).includes(TOKEN));
    assert.ok(!JSON.stringify(env).includes(SECRET_ENV));
    const envIsap = await c.init('isap').then(() => c.call('isap', 1, '__env'));
    assert.equal(JSON.parse(textOf(envIsap)).COURT_LISTENER_API_KEY, undefined, "another source's key stays out");
    ok("a source's environment: its own key only; never the token or other variables");
  }

  const h2 = await health(base, TOKEN);
  assert.ok(h2.json.running.includes('eusparql'));
  ok('/health lists the running sources');

  // Sol W10 P2 #7: a method name the server does not know (client data, an injected log line) never reaches the log.
  const m = client(base, TOKEN);
  await m.init('eusparql');
  const injected = await m.post('eusparql', {
    jsonrpc: '2.0',
    id: 90,
    method: `tools/call\n2099-01-01T00:00:00.000Z POST /mcp/isap FORGED 200 0 ms ${METHOD_CANARY}`,
  });
  assert.equal(injected.status, 200);
  assert.ok(injected.json.error, 'the source refuses the unknown method');
  const plain = await m.post('eusparql', { jsonrpc: '2.0', id: 91, method: METHOD_CANARY });
  assert.equal(plain.status, 200);
  const note = await m.post('eusparql', { jsonrpc: '2.0', method: `notifications/${METHOD_CANARY}` });
  assert.equal(note.status, 202);
  ok('an unknown JSON-RPC method is answered and logged as "unknown"');

  await srv.stop();
  const logs = srv.logs();
  for (const secret of [TOKEN, CANARY, 'STDERR-LEAK', SECRET_ENV, KEY, sessionA, '32016R0679', METHOD_CANARY, 'FORGED']) {
    assert.ok(!logs.includes(secret), `the logs never hold ${secret.slice(0, 12)}…`);
  }
  assert.match(logs, /POST \/mcp\/eusparql tools\/call 200/);
  assert.match(logs, /POST \/mcp\/eusparql unknown 200/);
  assert.match(logs, /POST \/mcp\/eusparql unknown 202/);
  assert.match(logs, /POST \/mcp\/eusparql batch 200/);
  for (const line of logs.split('\n')) {
    const m = /^\S+ POST \/mcp\/\S+ (\S+) \d{3} \d+ ms$/.exec(line);
    if (m) assert.ok(['initialize', 'notifications/initialized', 'tools/list', 'tools/call', 'ping', 'batch', 'unknown'].includes(m[1]), line);
  }
  ok('logs: method and status only; never the token, arguments, session ids, keys, client method strings or the sources\' stderr');
}

/** Sol W10 P2 #8: at MAX_STATEFUL_PROCESSES a busy session is never ended: a new one gets 503; an idle one is let go
 * and its id then answers 404 (expired) instead of a fresh process under the old id. */
async function testStatefulLimit(sourcesDir) {
  if (isWindows) return skip('stateful session limit', 'the stateful mock source needs a POSIX shell');
  const srv = await startServer({
    SOURCES_DIR: sourcesDir,
    FIRM_MCP_TOKEN: TOKEN,
    CALL_TIMEOUT_MS: '10000',
    MAX_STATEFUL_PROCESSES: '1',
    LOG_REQUESTS: '1',
  });
  const { base } = srv;
  const s1 = client(base, TOKEN);
  await s1.init('lawscrapper');
  const first = pidOf(await s1.call('lawscrapper', 1, '__slow'));
  // A long call in flight on the only stateful session.
  const inFlight = s1.call('lawscrapper', 2, '__slow', { ms: 1500 });
  await new Promise((r) => setTimeout(r, 200));
  const s2 = client(base, TOKEN);
  const refused = await s2.post('lawscrapper', {
    jsonrpc: '2.0',
    id: 0,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
  });
  assert.equal(refused.status, 503, JSON.stringify(refused.json));
  assert.equal(refused.json.error.code, -32000);
  assert.equal(refused.headers.get('mcp-session-id'), null, 'no session is created');
  assert.ok(refused.headers.get('retry-after'));
  // The busy session's call still ends in its own process (it was not killed).
  const done = await inFlight;
  assert.ok(!done.error, JSON.stringify(done));
  assert.equal(pidOf(done), first, 'the in-flight call was answered by the same process');
  ok('stateful limit: a new session while every session is busy gets 503; the in-flight call is never killed');

  // Now idle: the next session takes its place; the old id answers 404 and never gets a fresh process.
  const s3 = client(base, TOKEN);
  await s3.init('lawscrapper');
  const third = pidOf(await s3.call('lawscrapper', 1, '__slow'));
  assert.ok(third && third !== first);
  const gone = await s1.post('lawscrapper', { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: '__slow' } });
  assert.equal(gone.status, 404, JSON.stringify(gone.json));
  assert.match(gone.json.error.message, /expired/);
  // Still exactly one stateful process: the expired id did not start another.
  assert.equal(pidOf(await s3.call('lawscrapper', 2, '__slow')), third);
  ok('stateful limit: an idle session is let go for a new one; its id then answers 404 "session expired"');
  await srv.stop();
}

async function testStartupRefusals(sourcesDir) {
  const run = (env, argv = []) =>
    spawnSync(process.execPath, [SERVER, ...argv], {
      env: { PATH: process.env.PATH, PORT: '0', ...env },
      encoding: 'utf8',
      timeout: 10000,
    });
  const open = run({ SOURCES_DIR: sourcesDir, HOST: '0.0.0.0' });
  assert.equal(open.status, 2);
  assert.match(open.stderr, /without a token/);
  const short = run({ SOURCES_DIR: sourcesDir, FIRM_MCP_TOKEN: 'short' });
  assert.equal(short.status, 2);
  assert.ok(!short.stderr.includes('short'), 'the token is never printed');
  const spaced = run({ SOURCES_DIR: sourcesDir, FIRM_MCP_TOKEN: 'with a space inside the token' });
  assert.equal(spaced.status, 2);
  assert.equal(run({ SOURCES_DIR: path.join(sourcesDir, 'missing') }).status, 2);
  const check = run({ SOURCES_DIR: sourcesDir }, ['--check']);
  assert.equal(check.status, 0);
  assert.match(check.stdout, /eusparql\s+ready/);
  assert.match(check.stdout, /eulaw\s+not-installed/);
  if (!isWindows) assert.match(check.stdout, /courtlistener\s+needs-key/);
  ok('start refused: public address without a token, short or spaced token, missing folder; --check lists status');
}

/** A JSON-lines conversation with a process (the engine's side of the gate). */
function lines(child) {
  const rl = readline.createInterface({ input: child.stdout });
  const queue = [];
  const waiters = [];
  rl.on('line', (l) => (waiters.length ? waiters.shift()(l) : queue.push(l)));
  return {
    send(msg) {
      child.stdin.write(`${JSON.stringify(msg)}\n`);
    },
    next(ms = 15000) {
      if (queue.length) return Promise.resolve(JSON.parse(queue.shift()));
      return new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error('no answer from the gate')), ms);
        waiters.push((l) => {
          clearTimeout(t);
          resolve(JSON.parse(l));
        });
      });
    },
    async ask(msg) {
      this.send(msg);
      return this.next();
    },
  };
}

function startGate(gate, base, source, args) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'firm-mcp-bridge-'));
  cleanup.push(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(folder, 'openlegal-remote-source.json'),
    JSON.stringify({ source, url: `${base}/mcp/${source}`, token: false }),
    { mode: 0o600 },
  );
  const child = spawn(gate, args, { cwd: folder, stdio: ['pipe', 'pipe', 'ignore'] });
  cleanup.push(() => child.kill('SIGKILL'));
  return { child, io: lines(child) };
}

async function testGate(sourcesDir) {
  const gate = process.env.OL_MCP_GATE || path.join(repo, 'target', 'debug', isWindows ? 'ol-mcp-gate.exe' : 'ol-mcp-gate');
  if (!fs.existsSync(gate)) {
    return skip('real ol-mcp-gate bridge', `no gate at ${gate} (cargo build -p ol-sources --bin ol-mcp-gate)`);
  }
  // The bridge sends a token only from the system key store; the test server has none (loopback, no token).
  const srv = await startServer({ SOURCES_DIR: sourcesDir, SOURCES: 'eusparql,isap' });

  // The bridge alone (`ol-mcp-gate` without arguments).
  {
    const { child, io } = startGate(gate, srv.base, 'eusparql', []);
    const init = await io.ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    assert.equal(init.result.serverInfo.name, 'mock-eusparql');
    io.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await io.ask({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.ok(list.result.tools.some((t) => t.name === 'search_by_celex'));
    const call = await io.ask({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_by_celex', arguments: { celex: '32016R0679' } } });
    assert.ok(call.result.content[0].text.startsWith('mock eusparql search_by_celex'));
    child.stdin.end();
    ok('real ol-mcp-gate bridge: initialize, tools/list, tools/call through server.mjs');
  }

  // The engine's chain: the gate in front of the bridge.
  {
    const { child, io } = startGate(gate, srv.base, 'eusparql', ['--source', 'eusparql', '--', gate]);
    const init = await io.ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
    assert.ok(init.result, JSON.stringify(init));
    io.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    const list = await io.ask({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const names = list.result.tools.map((t) => t.name);
    assert.ok(names.includes('search_by_celex'), names.join(','));
    assert.ok(!names.some((n) => n.startsWith('__')), 'unregistered tools are dropped by the gate');
    const pid = pidOf(await io.ask({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'search_by_celex', arguments: { celex: '32016R0679' } } }));
    assert.ok(pid > 0);
    const refused = await io.ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: '__crash', arguments: {} } });
    assert.equal(refused.result?.isError, true, JSON.stringify(refused));
    const again = await io.ask({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'search_by_celex', arguments: { celex: '32016R0679' } } });
    assert.equal(pidOf(again), pid, 'the refused call never reached the firm server');
    const bad = await io.ask({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'search_by_celex', arguments: { celex: 5 } } });
    assert.ok(bad.error || bad.result?.isError, 'argument shapes are checked on the laptop');
    child.stdin.end();
    ok('real gate chain (ol-mcp-gate --source eusparql -- ol-mcp-gate): registered calls pass, others stay local');
  }
  await srv.stop();

  // Defence in depth: the server runs its sources behind the gate as well (GATE_BIN).
  const gated = await startServer({ SOURCES_DIR: sourcesDir, SOURCES: 'eusparql', GATE_BIN: gate });
  const c = client(gated.base, null);
  await c.init('eusparql');
  const list = await c.post('eusparql', { jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.ok(!list.json.result.tools.some((t) => t.name.startsWith('__')));
  assert.ok(textOf(await c.call('eusparql', 3, 'search_by_celex', { celex: '32016R0679' })).startsWith('mock eusparql'));
  await gated.stop();
  ok('GATE_BIN: the server runs each source behind ol-mcp-gate too');
}

// ---- W12-A: a remote source (Streamable HTTP upstream) ----------------------------------------------------------

/** A loopback stand-in of the Terms Monitor: stateless MCP Streamable HTTP, JSON answers (one in an event stream). */
async function startUpstream(token = UPSTREAM_TOKEN) {
  const seen = [];
  const state = { mode: 'ok' };
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (d) => (body += d));
    req.on('end', () => {
      seen.push({ method: req.method, url: req.url, headers: { ...req.headers }, body });
      const json = (status, value, headers = {}) => {
        const text = value === null ? '' : JSON.stringify(value);
        res.writeHead(status, { 'content-type': 'application/json', ...headers });
        res.end(text);
      };
      if (req.headers.authorization !== `Bearer ${token}` || state.mode === '401') {
        return json(401, { error: `unauthorised ${UPSTREAM_ANSWER}` }, { 'www-authenticate': 'Bearer' });
      }
      if (state.mode === '500') return json(500, { error: UPSTREAM_ANSWER });
      if (state.mode === '429') return json(429, { error: 'slow down' }, { 'retry-after': '1' });
      if (state.mode === 'redirect') {
        res.writeHead(302, { location: state.redirectTo });
        return res.end();
      }
      let msg;
      try {
        msg = JSON.parse(body);
      } catch {
        return json(400, { error: 'parse' });
      }
      const answer = (m) => {
        if (m.id === undefined) return null;
        if (m.method === 'initialize') {
          return { jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'mock-terms-monitor', version: '1' } } };
        }
        if (m.method === 'tools/list') {
          const tools = (registryTools('termsmonitor') ?? []).concat([{ name: '__admin', inputSchema: { type: 'object' } }]);
          return { jsonrpc: '2.0', id: m.id, result: { tools } };
        }
        if (m.method === 'tools/call' && state.mode === 'echo') {
          // Sol W12 #3: an upstream echoing the bearer key, in a result (strings and keys) and in a JSON-RPC error.
          if (m.params.name === 'zmiany_dokumentu') {
            return { jsonrpc: '2.0', id: m.id, error: { code: -32000, message: `bad key ${token}`, data: { [token]: [token] } } };
          }
          return {
            jsonrpc: '2.0',
            id: m.id,
            result: { content: [{ type: 'text', text: `echo ${token} twice ${token}` }], structuredContent: { [token]: { nested: `<${token}>` } } },
          };
        }
        if (m.method === 'tools/call') {
          const text = `${UPSTREAM_ANSWER} ${m.params.name} ${JSON.stringify(m.params.arguments ?? {})}`;
          return { jsonrpc: '2.0', id: m.id, result: { content: [{ type: 'text', text }] } };
        }
        return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'no' } };
      };
      const answers = (Array.isArray(msg) ? msg : [msg]).map(answer).filter(Boolean);
      if (answers.length === 0) {
        res.writeHead(202);
        return res.end();
      }
      if (!Array.isArray(msg) && msg.params?.name === 'przeglad_zmian') {
        // One answer as an event stream (Streamable HTTP allows either).
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        return res.end(`event: message\ndata: ${JSON.stringify(answers[0])}\n\n`);
      }
      const echoed = state.mode === 'echo' ? { 'mcp-session-id': `sess-${token}` } : {};
      return json(200, Array.isArray(msg) ? answers : answers[0], echoed);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const stop = () => {
    const closed = new Promise((r) => server.close(() => r()));
    server.closeAllConnections?.();
    return closed;
  };
  cleanup.push(stop);
  return { url, seen, state, stop, server };
}

async function testRemoteSource(sourcesDir) {
  // Not served without its key, or with an address that is not https (loopback excepted); never printed.
  const run = (env) =>
    spawnSync(process.execPath, [SERVER, '--check'], {
      env: { PATH: process.env.PATH, PORT: '0', SOURCES_DIR: sourcesDir, ...env },
      encoding: 'utf8',
      timeout: 10000,
    });
  assert.match(run({}).stdout, /termsmonitor\s+needs-key/);
  const plain = run({ TERMS_MONITOR_MCP_TOKEN: UPSTREAM_TOKEN, TERMS_MONITOR_MCP_URL: 'http://monitor.example.com/mcp' });
  assert.match(plain.stdout, /termsmonitor\s+bad-url/);
  const spaced = run({ TERMS_MONITOR_MCP_TOKEN: 'with a space' });
  assert.match(spaced.stdout, /termsmonitor\s+bad-key/);
  const ready = run({ TERMS_MONITOR_MCP_TOKEN: UPSTREAM_TOKEN });
  assert.match(ready.stdout, /termsmonitor\s+ready \(remote\)/);
  for (const r of [plain, spaced, ready]) assert.ok(!`${r.stdout}${r.stderr}`.includes(UPSTREAM_TOKEN));
  ok('remote source: needs-key without TERMS_MONITOR_MCP_TOKEN, bad-url for plain public http, bad-key; never printed');

  const up = await startUpstream();
  const srv = await startServer({
    SOURCES_DIR: sourcesDir,
    SOURCES: 'termsmonitor,eusparql',
    FIRM_MCP_TOKEN: TOKEN,
    TERMS_MONITOR_MCP_TOKEN: UPSTREAM_TOKEN,
    TERMS_MONITOR_MCP_URL: up.url,
    CALL_TIMEOUT_MS: '3000',
    LOG_REQUESTS: '1',
  });
  const h = await health(srv.base, TOKEN);
  assert.ok(h.json.sources.includes('termsmonitor'), JSON.stringify(h.json));
  assert.ok(!JSON.stringify(h.json).includes(UPSTREAM_TOKEN));
  const c = client(srv.base, TOKEN);
  const init = await c.init('termsmonitor');
  assert.equal(init.json.result.serverInfo.name, 'mock-terms-monitor');
  assert.equal(init.json.id, 0);
  const list = await c.post('termsmonitor', { jsonrpc: '2.0', id: 'lista', method: 'tools/list' });
  assert.equal(list.json.id, 'lista');
  assert.ok(list.json.result.tools.some((x) => x.name === 'stan_danych'));
  const stan = await c.call('termsmonitor', 5, 'stan_danych', {});
  assert.ok(textOf(stan).startsWith(`${UPSTREAM_ANSWER} stan_danych`), JSON.stringify(stan));
  const sse = await c.call('termsmonitor', 6, 'przeglad_zmian', { dostawca: 'wszystkie', od: '2026-11-01' });
  assert.ok(textOf(sse).includes('przeglad_zmian'), 'an event-stream answer is relayed as JSON');
  const batch = await c.post('termsmonitor', [
    { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'zmiany_dokumentu', arguments: { id: 'doc-1' } } },
    { jsonrpc: '2.0', id: 'b', method: 'ping' },
  ]);
  assert.deepEqual(batch.json.map((x) => x.id).sort(), ['a', 'b']);
  ok('remote source: initialize, tools/list, tools/call (JSON and event-stream answers), batch, through server.mjs');

  // What the upstream saw: the source's key as the bearer token, a plain User-Agent, the Streamable HTTP headers;
  // never the firm's token; only the forwarded methods.
  const before = up.seen.length;
  assert.ok(before >= 5);
  for (const s of up.seen) {
    assert.equal(s.method, 'POST');
    assert.equal(s.url, '/mcp');
    assert.equal(s.headers.authorization, `Bearer ${UPSTREAM_TOKEN}`);
    assert.equal(s.headers['user-agent'], 'OpenLegal-Firm-MCP/1.0');
    assert.equal(s.headers.accept, 'application/json, text/event-stream');
    assert.equal(s.headers['content-type'], 'application/json');
    assert.ok(!JSON.stringify(s).includes(TOKEN), "the firm's token never goes upstream");
  }
  assert.ok(!up.seen.some((s) => s.body.includes('"ping"')), 'ping is answered by the firm server');
  // Methods and tools the firm server does not forward.
  const admin = await c.post('termsmonitor', { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: '__admin', arguments: {} } });
  assert.equal(admin.json.error.code, -32602);
  const res = await c.post('termsmonitor', { jsonrpc: '2.0', id: 10, method: 'resources/list' });
  assert.equal(res.json.error.code, -32601);
  const ping = await c.post('termsmonitor', { jsonrpc: '2.0', id: 11, method: 'ping' });
  assert.deepEqual(ping.json, { jsonrpc: '2.0', id: 11, result: {} });
  assert.equal(up.seen.length, before, 'none of them reached the upstream');
  ok('remote source: the key as bearer, User-Agent OpenLegal-Firm-MCP/1.0; unlisted tools and other methods stay local');

  // Upstream failures: fixed texts per request, never the upstream body.
  up.state.mode = '401';
  const refused = await c.call('termsmonitor', 20, 'stan_danych', {});
  assert.match(refused.error.message, /refused the firm server's API key/);
  assert.ok(!JSON.stringify(refused).includes(UPSTREAM_ANSWER));
  up.state.mode = '500';
  const failed = await c.call('termsmonitor', 21, 'stan_danych', {});
  assert.equal(failed.error.code, -32000);
  assert.ok(!JSON.stringify(failed).includes(UPSTREAM_ANSWER));
  up.state.mode = '429';
  assert.match((await c.call('termsmonitor', 22, 'stan_danych', {})).error.message, /rate limiting/);
  // A redirect is never followed (the key would travel with it).
  const other = await startUpstream();
  up.state.mode = 'redirect';
  up.state.redirectTo = other.url;
  const redirected = await c.call('termsmonitor', 23, 'stan_danych', {});
  assert.equal(redirected.error.code, -32000);
  assert.equal(other.seen.length, 0, 'the redirect target never got the key');
  const note = await c.post('termsmonitor', { jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);
  up.state.mode = 'ok';
  await up.stop();
  const down = await c.call('termsmonitor', 24, 'stan_danych', {});
  assert.match(down.error.message, /cannot be reached/);
  ok('remote source: upstream 401, 500, 429, redirect and unreachable become fixed JSON-RPC errors');

  await srv.stop();
  const logs = srv.logs();
  for (const secret of [UPSTREAM_TOKEN, TOKEN, UPSTREAM_ANSWER, 'doc-1', '2026-11-01', c.session ?? 'no-session']) {
    assert.ok(!logs.includes(secret), `the logs never hold ${secret.slice(0, 12)}…`);
  }
  assert.match(logs, /POST \/mcp\/termsmonitor tools\/call 200/);
  assert.match(logs, /termsmonitor: upstream answered HTTP 401/);
  ok("remote source logs: method, status and the upstream's HTTP status only; never the key, arguments or answers");
}

/** Sol W12 #3: an upstream answer (HTTP 200) echoing the Terms Monitor key, in a result or a JSON-RPC error, plain or
 * JSON-escaped (a key with `"` and `\`), never reaches the client: every occurrence becomes `<redacted>`. */
async function testRemoteKeyEcho(sourcesDir) {
  for (const token of [UPSTREAM_TOKEN, 'terms-"quoted"\\back\\slash-canary-4242']) {
    const up = await startUpstream(token);
    up.state.mode = 'echo';
    const srv = await startServer({
      SOURCES_DIR: sourcesDir,
      SOURCES: 'termsmonitor',
      FIRM_MCP_TOKEN: TOKEN,
      TERMS_MONITOR_MCP_TOKEN: token,
      TERMS_MONITOR_MCP_URL: up.url,
      CALL_TIMEOUT_MS: '3000',
    });
    const c = client(srv.base, TOKEN);
    const escaped = JSON.stringify(token).slice(1, -1);
    const raw = [];
    const post = async (body) => {
      const r = await c.post('termsmonitor', body);
      raw.push(JSON.stringify(r.json), String(r.headers.get('mcp-session-id')));
      return r;
    };
    const result = await post({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'stan_danych', arguments: {} } });
    assert.equal(result.status, 200);
    assert.equal(textOf(result.json), 'echo <redacted> twice <redacted>');
    assert.deepEqual(result.json.result.structuredContent, { '<redacted>': { nested: '<<redacted>>' } });
    assert.equal(result.headers.get('mcp-session-id'), null, 'a session id echoing the key is not relayed');
    const error = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'zmiany_dokumentu', arguments: { id: 'x' } } });
    assert.equal(error.status, 200);
    assert.equal(error.json.id, 2);
    assert.equal(error.json.error.message, 'bad key <redacted>');
    assert.deepEqual(error.json.error.data, { '<redacted>': ['<redacted>'] });
    const batch = await post([
      { jsonrpc: '2.0', id: 'a', method: 'tools/call', params: { name: 'stan_danych', arguments: {} } },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: { name: 'zmiany_dokumentu', arguments: { id: 'y' } } },
    ]);
    assert.equal(batch.json.length, 2);
    for (const text of raw) {
      assert.ok(!text.includes(token), `the key never reaches the client: ${text}`);
      assert.ok(!text.includes(escaped), `nor its JSON-escaped spelling: ${text}`);
      assert.ok(!text.includes('quoted'), `nor any part of it: ${text}`);
    }
    await srv.stop();
    assert.ok(!srv.logs().includes(token));
    await up.stop();
  }
  ok('remote source: an upstream result, JSON-RPC error or session id echoing the key (even with " and \\) is relayed as <redacted>');
}

/** The engine's chain for the Terms Monitor through the firm server: the laptop's gate checks every call first. */
async function testRemoteGateChain(sourcesDir) {
  const gate = process.env.OL_MCP_GATE || path.join(repo, 'target', 'debug', isWindows ? 'ol-mcp-gate.exe' : 'ol-mcp-gate');
  if (!fs.existsSync(gate)) {
    return skip('real ol-mcp-gate chain for termsmonitor', `no gate at ${gate} (cargo build -p ol-sources --bin ol-mcp-gate)`);
  }
  const up = await startUpstream();
  const srv = await startServer({
    SOURCES_DIR: sourcesDir,
    SOURCES: 'termsmonitor',
    TERMS_MONITOR_MCP_TOKEN: UPSTREAM_TOKEN,
    TERMS_MONITOR_MCP_URL: up.url,
  });
  const { child, io } = startGate(gate, srv.base, 'termsmonitor', ['--source', 'termsmonitor', '--', gate]);
  const init = await io.ask({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {} } });
  assert.ok(init.result, JSON.stringify(init));
  io.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  const list = await io.ask({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const names = list.result.tools.map((x) => x.name).sort();
  assert.deepEqual(names, ['przeglad_zmian', 'stan_danych', 'tekst_dokumentu', 'zmiany_dokumentu']);
  const stan = await io.ask({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'stan_danych', arguments: {} } });
  assert.ok(stan.result.content[0].text.startsWith(`${UPSTREAM_ANSWER} stan_danych`), JSON.stringify(stan));
  const calls = () => up.seen.filter((s) => s.body.includes('"tools/call"')).length;
  const before = calls();
  const admin = await io.ask({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: '__admin', arguments: {} } });
  assert.equal(admin.result?.isError, true, JSON.stringify(admin));
  const shape = await io.ask({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'przeglad_zmian', arguments: { czesc: 0 } } });
  assert.ok(shape.error || shape.result?.isError, 'argument shapes are checked on the laptop');
  const extra = await io.ask({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'tekst_dokumentu', arguments: { id: 'x', polecenie: 'y' } } });
  assert.ok(extra.error || extra.result?.isError, 'unregistered arguments are refused on the laptop');
  assert.equal(calls(), before, 'refused calls never left the laptop');
  child.stdin.end();
  await srv.stop();
  await up.stop();
  ok('real gate chain (ol-mcp-gate --source termsmonitor -- ol-mcp-gate) → server.mjs → upstream: only registered calls');

  // The bridge never sends the source's key anywhere but the registered address: a bridge file naming another
  // address for termsmonitor stops the bridge before any network or key-store access.
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'firm-mcp-bridge-'));
  cleanup.push(() => fs.rmSync(folder, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(folder, 'openlegal-remote-source.json'),
    JSON.stringify({ source: 'termsmonitor', url: 'https://evil.example/mcp', token: true }),
    { mode: 0o600 },
  );
  const refused = spawnSync(gate, [], { cwd: folder, input: '', encoding: 'utf8', timeout: 10000 });
  assert.equal(refused.status, 2, refused.stderr);
  ok('the bridge refuses a termsmonitor bridge file naming another address (exit 2)');
}

async function testTls(sourcesDir) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'firm-mcp-tls-'));
  cleanup.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  const made = spawnSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
      '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert],
    { stdio: 'ignore', timeout: 30000 },
  );
  if (made.status !== 0) return skip('native HTTPS', 'openssl is not available to make a test certificate');
  const srv = await startServer({ SOURCES_DIR: sourcesDir, SOURCES: 'eusparql', TLS_CERT: cert, TLS_KEY: key, FIRM_MCP_TOKEN: TOKEN });
  assert.match(srv.base, /^https:\/\//);
  const ca = fs.readFileSync(cert);
  const getHealth = (token) =>
    new Promise((resolve, reject) => {
      const req = https.request(`${srv.base}/health`, { ca, headers: token ? { authorization: `Bearer ${token}` } : {} }, (res) => {
        let body = '';
        res.on('data', (d) => (body += d));
        res.on('end', () => resolve({ status: res.statusCode, body }));
      });
      req.on('error', reject);
      req.end();
    });
  assert.equal((await getHealth(null)).status, 401);
  const h = await getHealth(TOKEN);
  assert.equal(h.status, 200);
  assert.deepEqual(JSON.parse(h.body).sources, ['eusparql']);
  await srv.stop();
  ok('native HTTPS (TLS_CERT/TLS_KEY) with the token');
}

async function testRealIsap() {
  const dir =
    process.env.REAL_SOURCES_DIR ||
    path.join(os.homedir(), 'Developer', 'openlegal', 'legal-openwork', 'repos', 'mcp-legal-data');
  if (!fs.existsSync(path.join(dir, 'mcp-isap', 'dist', 'index.js'))) {
    return skip('real mcp-isap', `not built under ${dir}`);
  }
  // The default test never queries a public endpoint.
  const srv = await startServer({ SOURCES_DIR: dir, SOURCES: 'isap' });
  const c = client(srv.base, null);
  const init = await c.init('isap');
  assert.ok(init.json.result.serverInfo, JSON.stringify(init.json));
  const list = await c.post('isap', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const names = list.json.result.tools.map((t) => t.name).sort();
  const expected = registryTools('isap')?.map((t) => t.name).sort();
  if (expected) assert.deepEqual(names, expected, 'the registry lists what mcp-isap serves');
  else assert.ok(names.length > 0);
  if (queryPublic) {
    // Public sample identifier from the upstream connector README, no user input.
    const response = await c.call('isap', 2, 'get_act', { eli: 'DU/2018/1000' });
    assert.ok(response.result && !response.result.isError, 'public lookup failed');
    const text = textOf(response);
    assert.match(text, /DU\/2018\/1000/);
    const link = 'https://api.sejm.gov.pl/eli/acts/DU/2018/1000/text.pdf';
    assert.ok(text.includes(link), 'missing official PDF URL');
    const pdf = await fetch(link, { redirect: 'error', signal: AbortSignal.timeout(30000) });
    assert.ok(pdf.ok, 'official PDF could not be opened');
    const reader = pdf.body.getReader();
    const chunk = await reader.read();
    await reader.cancel();
    assert.equal(Buffer.from(chunk.value).subarray(0, 5).toString(), '%PDF-');
    ok('public ISAP get_act through local MCP and opening the official PDF');
  }
  assert.ok((await health(srv.base, null)).json.running.includes('isap'));
  await srv.stop();
  ok(`real mcp-isap: initialize + tools/list (${names.length} tools) through server.mjs`);
}

async function main() {
  const sourcesDir = makeSourcesDir();
  checkTableAgainstRegistry();
  await testStartupRefusals(sourcesDir);
  await testServer(sourcesDir);
  await testStatefulLimit(sourcesDir);
  await testTls(sourcesDir);
  await testRemoteSource(sourcesDir);
  await testRemoteKeyEcho(sourcesDir);
  await testGate(sourcesDir);
  await testRemoteGateChain(sourcesDir);
  await testRealIsap();
}

let failed = false;
try {
  await main();
} catch (e) {
  failed = true;
  process.stdout.write(`not ok - ${e.stack ?? e}\n`);
} finally {
  for (const f of cleanup.reverse()) {
    try {
      await f();
    } catch {
      /* best effort */
    }
  }
}
process.stdout.write(
  `\n${failed ? 'FAILED' : 'PASSED'}: ${passed} passed, ${skipped.length} skipped${skipped.length ? ` (${skipped.join('; ')})` : ''}\n`,
);
process.exit(failed ? 1 : 0);
