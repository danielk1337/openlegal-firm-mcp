#!/usr/bin/env node
// OpenLegal: the firm's shared legal-sources MCP server.
//
// One computer in the firm's network (for example a spare laptop) runs every legal-source MCP server, so lawyers'
// laptops do not keep 8–14 Node/Python processes in memory. OpenLegal reaches it through its gate
// (`ol-mcp-gate --source <id> -- ol-mcp-gate`, `crates/ol-sources/src/firm.rs`), which keeps every client-side check on
// the lawyer's laptop (the registry's tool list and argument shapes, the per-source mode, the PESEL and client-data
// checks, the audit) and relays the checked JSON-RPC lines here over MCP Streamable HTTP:
//
//   GET    /health          {"ok":true,"sources":[...],"running":[...],"unavailable":[{id,reason}]}
//   POST   /mcp/<source>    one JSON-RPC message (or an array); answers JSON, sets `Mcp-Session-Id` on `initialize`
//   GET    /mcp[/<source>]  405 (no server-sent event stream; OpenLegal's probe accepts 405 as "an MCP server")
//   DELETE /mcp/<source>    ends the session named by `Mcp-Session-Id`
//
// A remote source (W12-A, `runtime: "remote-http"` in sources.mjs: the Terms Monitor) runs no process here: its
// requests are forwarded with Node's fetch to the source's own MCP Streamable HTTP endpoint with the source's key as
// the bearer token (TERMS_MONITOR_MCP_TOKEN; URL override TERMS_MONITOR_MCP_URL, https only). Only initialize, ping,
// tools/list, tools/call of the listed tools and the client's notifications are forwarded; the answer is relayed as
// JSON. The upstream key and its answers are never logged.
//
// With FIRM_MCP_TOKEN (or FIRM_MCP_TOKEN_FILE) every endpoint, /health included, needs `Authorization: Bearer <token>`.
// Zero dependencies: Node.js 22+ built-ins only. Nothing a lawyer asks (arguments, answers, session ids, the token) is
// ever logged; the sources' own stderr is drained and dropped for the same reason.
//
// Settings (environment; flags in brackets):
//   PORT (--port)               8443 (0: any free port, printed on start)
//   HOST (--host, --public)     127.0.0.1; --public = 0.0.0.0 (needs a token, see ALLOW_NO_TOKEN)
//   SOURCES_DIR (--sources-dir) the built `mcp-legal-data` folder (default ./mcp-legal-data)
//   SOURCES                     comma list of source ids to serve (default: every installed one)
//   FIRM_MCP_TOKEN / FIRM_MCP_TOKEN_FILE   bearer token (visible ASCII, no spaces, 16–4096 characters)
//   TLS_CERT, TLS_KEY           PEM files: serve HTTPS natively
//   NODE_BIN                    Node for the Node sources (default: this Node)
//   GATE_BIN                    optional `ol-mcp-gate`: run each source behind the gate here too (defence in depth)
//   CALL_TIMEOUT_MS             290000 (OpenLegal's bridge waits 300 s; a remote source's request too)
//   TERMS_MONITOR_MCP_TOKEN     the Terms Monitor's key (without it the source is not served: needs-key)
//   TERMS_MONITOR_MCP_URL       optional override of https://monitor-polityk-mcp.byst.re/mcp (https; http only loopback)
//   IDLE_SHUTDOWN_MS            0 = keep sources running; >0 stops a source idle that long (restarted on demand)
//   SESSION_IDLE_MS             7200000 (2 h) before an unused session is forgotten
//   MAX_SESSIONS                1024;  MAX_STATEFUL_PROCESSES 16;  MAX_IN_FLIGHT 64 calls per source process
//                               (at a limit only an idle session is let go; when every session is busy a new one gets
//                               HTTP 503; a stateful session let go answers 404 "session expired" afterwards)
//   ALLOW_NO_TOKEN=1            allow a non-loopback address without a token (not recommended)
//   LOG_REQUESTS=1              log method, status and duration of each call (never its content; the method only
//                               from a fixed list of MCP method names, anything else is logged as "unknown")

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { resolveSources, SOURCE_ID } from './sources.mjs';

const VERSION = '1.1.0';
const NAME = 'openlegal-firm-mcp-server';
// W12-A: what a remote source sees (Cloudflare in front of some remote MCP servers refuses library defaults).
const UPSTREAM_USER_AGENT = 'OpenLegal-Firm-MCP/1.0';
// The MCP methods a remote source is sent (requests); notifications are forwarded only from this list too.
const REMOTE_REQUESTS = new Set(['initialize', 'ping', 'tools/list', 'tools/call']);
const REMOTE_NOTIFICATIONS = new Set(['notifications/initialized', 'notifications/cancelled']);
const MAX_BODY_BYTES = 16 * 1024 * 1024; // as OpenLegal's bridge (`firm.rs` MAX_ANSWER_BYTES)
const MAX_ANSWER_BYTES = 16 * 1024 * 1024;
const MAX_CHILD_LINE_BYTES = 32 * 1024 * 1024;
const MAX_TOKEN = 4096;
const MIN_TOKEN = 16;
const MAX_SESSION_ID = 256;
const AUTH_FAILURES_PER_MINUTE = 30;
const DEFAULT_PROTOCOL = '2025-06-18';
// The JSON-RPC method names LOG_REQUESTS may write (a client's method string is never copied into a log: it could hold
// client data or a line break). Anything else is logged as "unknown".
const LOGGED_METHODS = new Set([
  'initialize',
  'ping',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'resources/subscribe',
  'resources/unsubscribe',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
]);
// Stateful session ids let go at a limit, the idle sweep or a client's DELETE (bounded): a later request with one of
// them is answered 404 "session expired" instead of silently getting a fresh process.
const MAX_EXPIRED_REMEMBERED = 4096;
// Variables a source may inherit from the server's environment (by name; never the token, never anything else).
const KEPT_ENV = [
  'PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ', 'TMPDIR', 'TEMP', 'TMP',
  'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY', 'https_proxy', 'http_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'REQUESTS_CA_BUNDLE',
  'SystemRoot', 'SYSTEMROOT', 'windir', 'WINDIR', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'COMSPEC',
];

// ---- settings ---------------------------------------------------------------------------------------------------

function fail(message) {
  process.stderr.write(`${NAME}: ${message}\n`);
  process.exit(2);
}

function log(message) {
  process.stderr.write(`${new Date().toISOString()} ${message}\n`);
}

function intSetting(name, fallback, { min = 0, max = Number.MAX_SAFE_INTEGER } = {}) {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) fail(`${name} must be an integer between ${min} and ${max}`);
  return n;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const value = () => {
      const v = argv[++i];
      if (v === undefined) fail(`${a} needs a value`);
      return v;
    };
    if (a === '--public') out.host = '0.0.0.0';
    else if (a === '--host') out.host = value();
    else if (a === '--port') out.port = value();
    else if (a === '--sources-dir') out.sourcesDir = value();
    else if (a === '--check') out.check = true;
    else if (a === '--help' || a === '-h') out.help = true;
    else fail(`unknown argument ${a} (see --help)`);
  }
  return out;
}

function readToken() {
  let token = process.env.FIRM_MCP_TOKEN;
  if (process.env.FIRM_MCP_TOKEN_FILE) {
    try {
      token = fs.readFileSync(process.env.FIRM_MCP_TOKEN_FILE, 'utf8');
    } catch {
      fail('FIRM_MCP_TOKEN_FILE cannot be read');
    }
  }
  if (token === undefined) return null;
  token = token.trim();
  if (token === '') return null;
  // As OpenLegal sends it (`firm::valid_token`): visible ASCII, no spaces. Never printed.
  if (token.length > MAX_TOKEN || !/^[\x21-\x7e]+$/.test(token)) {
    fail('the token must be visible ASCII characters without spaces, at most 4096');
  }
  if (token.length < MIN_TOKEN) fail(`the token must have at least ${MIN_TOKEN} characters`);
  return token;
}

function isLoopback(host) {
  return host === 'localhost' || host === '::1' || /^127\./.test(host);
}

const args = parseArgs(process.argv.slice(2));
if (args.help) {
  process.stdout.write(
    `${NAME} ${VERSION}\nusage: node server.mjs [--public | --host <addr>] [--port <n>] [--sources-dir <dir>] [--check]\n` +
      'See README.md (Polish) for every setting.\n',
  );
  process.exit(0);
}

const config = {
  host: args.host ?? process.env.HOST ?? '127.0.0.1',
  port: (() => {
    const raw = args.port ?? process.env.PORT ?? '8443';
    const n = Number(raw);
    if (!Number.isInteger(n) || n < 0 || n > 65535) fail('PORT must be 0–65535');
    return n;
  })(),
  sourcesDir: path.resolve(args.sourcesDir ?? process.env.SOURCES_DIR ?? 'mcp-legal-data'),
  token: readToken(),
  tlsCert: process.env.TLS_CERT || null,
  tlsKey: process.env.TLS_KEY || null,
  nodeBin: process.env.NODE_BIN || process.execPath,
  gateBin: process.env.GATE_BIN || null,
  callTimeoutMs: intSetting('CALL_TIMEOUT_MS', 290_000, { min: 1000 }),
  idleShutdownMs: intSetting('IDLE_SHUTDOWN_MS', 0),
  sessionIdleMs: intSetting('SESSION_IDLE_MS', 2 * 60 * 60 * 1000, { min: 60_000 }),
  maxSessions: intSetting('MAX_SESSIONS', 1024, { min: 1 }),
  maxStateful: intSetting('MAX_STATEFUL_PROCESSES', 16, { min: 1 }),
  maxInFlight: intSetting('MAX_IN_FLIGHT', 64, { min: 1 }),
  allowNoToken: process.env.ALLOW_NO_TOKEN === '1',
  logRequests: process.env.LOG_REQUESTS === '1',
};

const only = process.env.SOURCES
  ? new Set(
      process.env.SOURCES.split(',')
        .map((s) => s.trim())
        .filter(Boolean),
    )
  : null;
if (only) {
  for (const id of only) if (!SOURCE_ID.test(id)) fail(`SOURCES: invalid source id`);
}

if (!fs.existsSync(config.sourcesDir) || !fs.statSync(config.sourcesDir).isDirectory()) {
  fail(`SOURCES_DIR is not a folder: ${config.sourcesDir}`);
}
if ((config.tlsCert === null) !== (config.tlsKey === null)) fail('TLS_CERT and TLS_KEY go together');
if (!isLoopback(config.host) && !config.token && !config.allowNoToken) {
  fail(
    `listening on ${config.host} without a token would let anyone in the network use the sources; ` +
      'set FIRM_MCP_TOKEN (or ALLOW_NO_TOKEN=1 if the network itself is the guard)',
  );
}
if (config.gateBin && !fs.existsSync(config.gateBin)) fail('GATE_BIN does not exist');

const resolved = resolveSources(config.sourcesDir, { nodeBin: config.nodeBin, environment: process.env, only });
const available = new Map(resolved.filter((s) => s.ready).map((s) => [s.id, s]));
const unavailable = resolved.filter((s) => !s.ready).map((s) => ({ id: s.id, reason: s.reason }));

if (args.check) {
  for (const s of resolved) {
    const how = s.runtime === 'remote-http' && s.ready ? 'ready (remote)' : s.ready ? 'ready' : s.reason;
    process.stdout.write(`${s.id.padEnd(14)} ${how}\n`);
  }
  process.exit(available.size > 0 ? 0 : 1);
}
if (available.size === 0) fail(`no legal-source server is installed under ${config.sourcesDir} (see --check)`);

// ---- one source process ---------------------------------------------------------------------------------------

class RpcFailure extends Error {
  constructor(code, message, httpStatus = null) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

/** A method label safe for the request log (see LOGGED_METHODS). */
function methodLabel(method) {
  return typeof method === 'string' && LOGGED_METHODS.has(method) ? method : 'unknown';
}

function rpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

/** A stdio MCP server, started lazily, initialised once, shared by every request routed to it. */
class SourceProcess {
  constructor(source, label) {
    this.source = source;
    this.label = label;
    this.proc = null;
    this.starting = null;
    this.initResult = null;
    this.pending = new Map(); // child id -> { resolve, timer, key }
    this.byClient = new Map(); // `${session}\0${client id}` -> child id (for notifications/cancelled)
    this.nextId = 1;
    this.crashes = 0;
    this.retryAt = 0;
    this.startedAt = 0;
    this.lastUsed = Date.now();
    this.stopping = false;
    this.protocol = DEFAULT_PROTOCOL;
  }

  get running() {
    return this.proc !== null && this.initResult !== null;
  }

  /** Starts and initialises the process if it is not running (one start at a time). */
  ensure(clientParams) {
    this.lastUsed = Date.now();
    if (typeof clientParams?.protocolVersion === 'string' && clientParams.protocolVersion.length < 64) {
      this.protocol = clientParams.protocolVersion;
    }
    if (this.running) return Promise.resolve(this.initResult);
    if (this.starting) return this.starting;
    if (Date.now() < this.retryAt) {
      return Promise.reject(new RpcFailure(-32000, 'The legal-source server is restarting; try again shortly.'));
    }
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async start() {
    const s = this.source;
    const env = {};
    for (const k of KEPT_ENV) if (process.env[k] !== undefined) env[k] = process.env[k];
    Object.assign(env, s.env);
    let command = s.command;
    let argv = s.args;
    if (config.gateBin) {
      argv = ['--source', s.id, '--', s.command, ...s.args];
      command = config.gateBin;
    }
    const proc = spawn(command, argv, {
      cwd: s.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stopping = false;
    this.startedAt = Date.now();
    proc.stderr.on('data', () => {}); // drained, never logged (it may hold a query)
    proc.stdin.on('error', () => {});
    let buffered = [];
    let size = 0;
    proc.stdout.on('data', (chunk) => {
      let start = 0;
      for (let i = chunk.indexOf(10); i !== -1; i = chunk.indexOf(10, start)) {
        buffered.push(chunk.subarray(start, i));
        const line = Buffer.concat(buffered).toString('utf8');
        buffered = [];
        size = 0;
        start = i + 1;
        this.onLine(line);
      }
      if (start < chunk.length) {
        buffered.push(chunk.subarray(start));
        size += chunk.length - start;
        if (size > MAX_CHILD_LINE_BYTES) {
          log(`${this.label}: an answer exceeded ${MAX_CHILD_LINE_BYTES} bytes; restarting the source`);
          buffered = [];
          size = 0;
          proc.kill('SIGKILL');
        }
      }
    });
    const exited = new Promise((resolve) => {
      let done = false;
      const finish = (how) => {
        if (done) return;
        done = true;
        this.onExit(proc, how);
        resolve();
      };
      proc.on('error', (e) => finish(`could not start (${e.code ?? 'error'})`));
      proc.on('exit', (code, signal) => finish(signal ? `stopped by ${signal}` : `exited with code ${code}`));
    });
    proc.exited = exited;
    log(`${this.label}: starting`);
    const init = this.send(
      {
        method: 'initialize',
        params: {
          protocolVersion: this.protocol,
          capabilities: {},
          clientInfo: { name: NAME, version: VERSION },
        },
      },
      Math.max(s.startupMs, 5000),
      null,
    );
    const reply = await init;
    if (reply.error || !reply.result || typeof reply.result !== 'object') {
      this.stop('initialisation failed');
      throw new RpcFailure(-32000, 'The legal-source server could not start.');
    }
    this.write({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.initResult = reply.result;
    log(`${this.label}: ready (pid ${proc.pid})`);
    return this.initResult;
  }

  write(message) {
    if (!this.proc || !this.proc.stdin.writable) return false;
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
    return true;
  }

  /** Sends a request with a fresh id; resolves with the child's answer (its id put back by the caller). */
  send(message, timeoutMs, key) {
    if (this.pending.size >= config.maxInFlight) {
      return Promise.reject(new RpcFailure(-32000, 'The legal-source server is busy; try again shortly.'));
    }
    const id = this.nextId++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        if (key) this.byClient.delete(key);
        this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: id, reason: 'timeout' } });
        resolve(rpcError(id, -32001, 'The legal-source server did not answer in time.'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { resolve, timer, key });
      if (key) this.byClient.set(key, id);
      if (!this.write({ jsonrpc: '2.0', id, ...message })) {
        clearTimeout(timer);
        this.pending.delete(id);
        if (key) this.byClient.delete(key);
        resolve(rpcError(id, -32000, 'The legal-source server is not running.'));
      }
    });
  }

  async request(message, sessionId) {
    await this.ensure();
    this.lastUsed = Date.now();
    const key = sessionId !== null && message.id !== undefined ? `${sessionId}\0${JSON.stringify(message.id)}` : null;
    const { id: _clientId, jsonrpc: _v, ...rest } = message;
    const answer = await this.send(rest, config.callTimeoutMs, key);
    this.lastUsed = Date.now();
    return answer;
  }

  /** A client's `notifications/cancelled`, with its request id mapped to ours. Other notifications are dropped. */
  cancel(sessionId, params) {
    if (!this.running || sessionId === null || !params || params.requestId === undefined) return;
    const childId = this.byClient.get(`${sessionId}\0${JSON.stringify(params.requestId)}`);
    if (childId === undefined) return;
    this.write({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: childId } });
  }

  onLine(line) {
    const text = line.trim();
    if (!text) return;
    let msg;
    try {
      msg = JSON.parse(text);
    } catch {
      return; // not JSON-RPC (some servers print banners); never logged
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return;
    if (typeof msg.method === 'string') {
      // A request from the source to its client: answered here (no stream back to OpenLegal); notifications dropped.
      if (msg.id === undefined || msg.id === null) return;
      if (msg.method === 'ping') this.write({ jsonrpc: '2.0', id: msg.id, result: {} });
      else if (msg.method === 'roots/list') this.write({ jsonrpc: '2.0', id: msg.id, result: { roots: [] } });
      else this.write(rpcError(msg.id, -32601, 'Method not available through the firm server.'));
      return;
    }
    const entry = this.pending.get(msg.id);
    if (!entry) return;
    this.pending.delete(msg.id);
    clearTimeout(entry.timer);
    if (entry.key) this.byClient.delete(entry.key);
    entry.resolve(msg);
  }

  onExit(proc, how) {
    if (this.proc !== proc) return;
    this.proc = null;
    this.initResult = null;
    for (const [id, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.resolve(rpcError(id, -32000, 'The legal-source server stopped while answering.'));
    }
    this.pending.clear();
    this.byClient.clear();
    if (this.stopping) {
      log(`${this.label}: stopped`);
      return;
    }
    const lived = Date.now() - this.startedAt;
    this.crashes = lived > 60_000 ? 1 : this.crashes + 1;
    const delay = this.crashes <= 1 ? 0 : Math.min(30_000, 500 * 2 ** (this.crashes - 2));
    this.retryAt = Date.now() + delay;
    log(`${this.label}: ${how}; next start ${delay ? `in ${delay} ms` : 'on the next call'}`);
  }

  stop(why) {
    const proc = this.proc;
    if (!proc) return Promise.resolve();
    this.stopping = true;
    if (why) log(`${this.label}: stopping (${why})`);
    try {
      proc.stdin.end();
    } catch {
      /* already closed */
    }
    proc.kill('SIGTERM');
    const hard = setTimeout(() => proc.kill('SIGKILL'), 2000);
    hard.unref?.();
    return proc.exited.finally(() => clearTimeout(hard));
  }
}

// ---- sources and sessions -------------------------------------------------------------------------------------

const shared = new Map(); // source id -> SourceProcess (stateless sources)
// session id -> { source, lastSeen, proc (stateful sources only), active (requests being handled now) }
const sessions = new Map();
const expired = new Map(); // stateful session id -> source id (see MAX_EXPIRED_REMEMBERED)
// Sol W11 P2 #3: every session minted in this server boot starts with this 8-hex-char epoch prefix (keeping the
// standard 36-char UUID shape). Sol W12 #6: an unknown stateful id is refused whatever its prefix (see `session`);
// the prefix still tells this boot's ids from an earlier one's.
const EPOCH_PREFIX = `${crypto.randomBytes(4).toString('hex')}-`;

function sharedProcess(source) {
  let p = shared.get(source.id);
  if (!p) {
    p = new SourceProcess(source, source.id);
    shared.set(source.id, p);
  }
  return p;
}

function statefulCount() {
  let n = 0;
  for (const s of sessions.values()) if (s.proc) n++;
  return n;
}

function forgetSession(id, why) {
  const s = sessions.get(id);
  if (!s) return;
  sessions.delete(id);
  if (s.proc) {
    // Its state is gone: the id answers "session expired" from now on (never a fresh process under the old id).
    expired.delete(id);
    expired.set(id, s.source);
    while (expired.size > MAX_EXPIRED_REMEMBERED) expired.delete(expired.keys().next().value);
    void s.proc.stop(why);
  }
}

/** Nothing of the session is in flight: no request being handled, no call waiting for its process, no start. */
function idle(s) {
  return s.active === 0 && (!s.proc || (s.proc.pending.size === 0 && s.proc.starting === null));
}

function oldestSession(filter) {
  let oldest = null;
  for (const [id, s] of sessions) if (filter(s) && (!oldest || s.lastSeen < oldest[1].lastSeen)) oldest = [id, s];
  return oldest?.[0] ?? null;
}

const BUSY = 'The firm server is serving as many sessions as it may; try again shortly.';

/** Lets go of the oldest idle session matching `filter`; a busy session is never ended (its call would be lost). */
function evictIdle(filter, why) {
  const id = oldestSession((x) => filter(x) && idle(x));
  if (id === null) throw new RpcFailure(-32000, BUSY, 503);
  forgetSession(id, why);
}

/**
 * The session `id` of `source` (created when new: an `initialize`, or, for a stateless source only, a session this
 * server forgot on its own restart). `null`: the id belongs to another source. Throws RpcFailure 404 for any stateful
 * session id it does not hold (let go, or from before a restart: send initialize again), 503 when a limit is reached
 * and every session is busy.
 */
function session(id, source, create = false) {
  let s = sessions.get(id);
  if (s && s.source !== source.id) return null;
  if (!s) {
    // Sol W12 #6: a stateful session is only ever created by `initialize`. An id this server does not hold (let go,
    // its tombstone evicted, or minted before a restart) answers 404 and the client initialises again; a fresh
    // process under an old id would have lost the session's state. Stateless sources keep no per-session state, so
    // their unknown ids are still adopted (a restart is transparent for them).
    if (expired.has(id) || (source.stateful && !create)) {
      throw new RpcFailure(-32001, 'Session expired: send initialize again.', 404);
    }
    while (sessions.size >= config.maxSessions) evictIdle(() => true, 'too many sessions');
    s = { source: source.id, lastSeen: Date.now(), proc: null, active: 0 };
    if (source.stateful) {
      while (statefulCount() >= config.maxStateful) {
        evictIdle((x) => x.proc !== null, 'too many stateful sessions');
      }
      s.proc = new SourceProcess(source, `${source.id} (session)`);
    }
    sessions.set(id, s);
  }
  s.lastSeen = Date.now();
  return s;
}

/** Marks `s` busy for the request of `ctx` (released when the request ends). */
function hold(ctx, s) {
  if (!s) return s;
  s.active++;
  ctx.held.push(s);
  return s;
}

function processFor(source, sess) {
  return source.stateful ? sess?.proc ?? null : sharedProcess(source);
}

const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [id, s] of sessions) {
    if (now - s.lastSeen > config.sessionIdleMs && idle(s)) forgetSession(id, 'session idle');
  }
  if (config.idleShutdownMs > 0) {
    for (const p of shared.values()) {
      if (p.proc && p.pending.size === 0 && now - p.lastUsed > config.idleShutdownMs) void p.stop('idle');
    }
  }
}, 30_000);
sweeper.unref();

// ---- HTTP -----------------------------------------------------------------------------------------------------

const tokenDigest = config.token ? crypto.createHash('sha256').update(config.token).digest() : null;
const authFailures = new Map(); // remote address -> { count, since }

function authorised(req) {
  if (!tokenDigest) return true;
  const header = req.headers.authorization;
  const match = typeof header === 'string' ? /^Bearer +(\S+)\s*$/i.exec(header) : null;
  const given = crypto.createHash('sha256').update(match ? match[1] : '').digest();
  return crypto.timingSafeEqual(given, tokenDigest) && match !== null;
}

function throttled(address) {
  const f = authFailures.get(address);
  if (!f) return false;
  if (Date.now() - f.since > 60_000) {
    authFailures.delete(address);
    return false;
  }
  return f.count >= AUTH_FAILURES_PER_MINUTE;
}

function noteAuthFailure(address) {
  const f = authFailures.get(address);
  if (!f || Date.now() - f.since > 60_000) authFailures.set(address, { count: 1, since: Date.now() });
  else f.count++;
  if (authFailures.size > 10_000) authFailures.clear();
}

function send(res, status, body, headers = {}) {
  const text = body === null ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...(text ? { 'content-type': 'application/json' } : {}),
    'content-length': Buffer.byteLength(text),
    ...headers,
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const declared = Number(req.headers['content-length']);
    if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
      reject(Object.assign(new Error('too large'), { status: 413 }));
      return;
    }
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        req.pause();
        reject(Object.assign(new Error('too large'), { status: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function validSessionId(v) {
  return typeof v === 'string' && v.length > 0 && v.length <= MAX_SESSION_ID && /^[\x21-\x7e]+$/.test(v);
}

/** One JSON-RPC message from a client: its answer (a request), or null (a notification or a reply). */
async function handleMessage(msg, source, ctx) {
  if (!msg || typeof msg !== 'object' || Array.isArray(msg)) return rpcError(null, -32600, 'Invalid request.');
  const isRequest = typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null;
  if (typeof msg.method !== 'string') return null; // a reply to a request this server never sends
  // Never the client's string itself (Sol W10 P2 #7): only a known method name reaches the log.
  if (!ctx.batch) ctx.method = methodLabel(msg.method);
  if (!isRequest) {
    if (msg.method === 'notifications/cancelled') {
      const p = processFor(source, ctx.session);
      p?.cancel(ctx.sessionId, msg.params);
    }
    return null; // notifications/initialized was sent by this server when it started the source
  }
  try {
    if (msg.method === 'initialize') {
      const sessionId = `${EPOCH_PREFIX}${crypto.randomUUID().slice(9)}`;
      ctx.session = hold(ctx, session(sessionId, source, true));
      ctx.sessionId = sessionId;
      ctx.newSession = true;
      const result = await processFor(source, ctx.session).ensure(msg.params);
      return { jsonrpc: '2.0', id: msg.id, result };
    }
    if (msg.method === 'ping') return { jsonrpc: '2.0', id: msg.id, result: {} };
    const p = processFor(source, ctx.session);
    if (!p) return rpcError(msg.id, -32000, 'No session: send initialize first.');
    const answer = await p.request(msg, ctx.sessionId);
    return { ...answer, jsonrpc: '2.0', id: msg.id };
  } catch (e) {
    if (e instanceof RpcFailure) {
      if (e.httpStatus) ctx.httpStatus = e.httpStatus;
      return rpcError(msg.id, e.code, e.message);
    }
    return rpcError(msg.id, -32603, 'Internal error of the firm server.');
  }
}

async function handleMcp(req, res, sourceId, ctx) {
  const source = available.get(sourceId);
  if (!source) return send(res, 404, { error: 'unknown source' });
  ctx.source = sourceId;
  const headerSession = req.headers['mcp-session-id'];
  if (headerSession !== undefined && !validSessionId(headerSession)) {
    return send(res, 400, rpcError(null, -32600, 'Invalid Mcp-Session-Id.'));
  }
  if (source.runtime === 'remote-http') return handleRemote(req, res, source, ctx, headerSession);
  if (req.method === 'GET') return send(res, 405, null, { allow: 'POST, DELETE' });
  if (req.method === 'DELETE') {
    const s = headerSession !== undefined ? sessions.get(headerSession) : undefined;
    if (!s || s.source !== sourceId) return send(res, 404, { error: 'unknown session' });
    forgetSession(headerSession, 'closed by the client');
    return send(res, 204, null);
  }
  if (req.method !== 'POST') return send(res, 405, null, { allow: 'POST, DELETE' });
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) return send(res, 415, { error: 'application/json expected' });
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, e.status ?? 400, rpcError(null, -32600, 'Request too large.'), { connection: 'close' });
  }
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return send(res, 400, rpcError(null, -32700, 'Parse error.'));
  }
  const batch = Array.isArray(parsed);
  ctx.batch = batch;
  if (batch) ctx.method = 'batch';
  ctx.sessionId = headerSession ?? null;
  // A stateless session this server does not know (it restarted) is adopted; an unknown stateful one answers 404 (its
  // state is gone: initialize again, Sol W12 #6), and at a limit with every session busy the answer is 503.
  try {
    ctx.session = ctx.sessionId !== null ? hold(ctx, session(ctx.sessionId, source)) : null;
  } catch (e) {
    if (!(e instanceof RpcFailure)) throw e;
    const status = e.httpStatus ?? 500;
    return send(res, status, rpcError(null, e.code, e.message), status === 503 ? { 'retry-after': '5' } : {});
  }
  try {
    if (ctx.sessionId !== null && !ctx.session) return send(res, 404, rpcError(null, -32001, 'Session not found.'));
    const messages = batch ? parsed : [parsed];
    if (messages.length === 0 || messages.length > 64) {
      return send(res, 400, rpcError(null, -32600, 'Invalid request.'));
    }
    if (batch && messages.some((m) => m?.method === 'initialize')) {
      return send(res, 400, rpcError(null, -32600, 'initialize must be sent alone.'));
    }
    const answers = (await Promise.all(messages.map((m) => handleMessage(m, source, ctx)))).filter((a) => a !== null);
    if (ctx.httpStatus === 503 && !batch) {
      // No session was created: no Mcp-Session-Id, and the client may retry later.
      return send(res, 503, answers[0] ?? rpcError(null, -32000, BUSY), { 'retry-after': '5' });
    }
    const headers = ctx.sessionId !== null ? { 'mcp-session-id': ctx.sessionId } : {};
    if (answers.length === 0) return send(res, 202, null, headers);
    let text = JSON.stringify(batch ? answers : answers[0]);
    if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) {
      const tooLarge = answers.map((a) => rpcError(a.id, -32000, 'The answer of the legal source is too large.'));
      text = JSON.stringify(batch ? tooLarge : tooLarge[0]);
    }
    return send(res, 200, text, headers);
  } finally {
    for (const s of ctx.held) s.active--;
    ctx.held = [];
  }
}

// ---- W12-A: a remote source (Streamable HTTP upstream) ----------------------------------------------------------

/** The JSON-RPC messages of an upstream answer: a JSON body (one message or an array) or an event stream's `data:`. */
function upstreamMessages(contentType, text) {
  const out = [];
  const push = (raw) => {
    let v;
    try {
      v = JSON.parse(raw);
    } catch {
      return;
    }
    if (Array.isArray(v)) out.push(...v.filter((m) => m && typeof m === 'object' && !Array.isArray(m)));
    else if (v && typeof v === 'object') out.push(v);
  };
  if (contentType.toLowerCase().startsWith('text/event-stream')) {
    let data = [];
    for (const line of `${text}\n\n`.split(/\r?\n/)) {
      if (line === '') {
        if (data.length) push(data.join('\n'));
        data = [];
      } else if (line.startsWith('data:')) {
        data.push(line.slice(5).replace(/^ /, ''));
      }
    }
  } else if (text.trim()) {
    push(text);
  }
  return out;
}

/** Reads at most MAX_ANSWER_BYTES of an upstream body; `null` when larger. */
async function readCapped(response) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

const REDACTED = '<redacted>';

/**
 * Sol W12 #3: `value` (decoded JSON) with every occurrence of `secret` in its strings and object keys replaced by
 * `<redacted>`. Decoded values are searched, so a secret holding `"` or `\` (escaped in JSON text) is found too.
 */
function scrubSecrets(value, secret) {
  if (!secret) return value;
  if (typeof value === 'string') return value.split(secret).join(REDACTED);
  if (Array.isArray(value)) return value.map((v) => scrubSecrets(v, secret));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      // defineProperty: a `__proto__` key stays a plain property.
      Object.defineProperty(out, scrubSecrets(k, secret), {
        value: scrubSecrets(v, secret),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

/** The last line of defence on the encoded answer: `secret` raw and in its JSON-escaped spelling. */
function scrubText(text, secret) {
  if (!secret) return text;
  let out = text.split(secret).join(REDACTED);
  const escaped = JSON.stringify(secret).slice(1, -1);
  if (escaped !== secret) out = out.split(escaped).join(REDACTED);
  return out;
}

/** Sends `messages` upstream; resolves with `{ messages, sessionId }` or throws RpcFailure (a fixed English text). */
async function forwardUpstream(source, body, sessionId) {
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    authorization: `Bearer ${source.upstreamToken}`,
    'user-agent': UPSTREAM_USER_AGENT,
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  let response;
  try {
    response = await fetch(source.remote.url, {
      method: 'POST',
      headers,
      body,
      redirect: 'manual', // never follow: the key must not travel to another address
      signal: AbortSignal.timeout(config.callTimeoutMs),
    });
  } catch (e) {
    const timeout = e?.name === 'TimeoutError' || e?.name === 'AbortError';
    log(`${source.id}: upstream ${timeout ? 'timed out' : 'unreachable'}`);
    throw timeout
      ? new RpcFailure(-32001, 'The remote legal source did not answer in time.')
      : new RpcFailure(-32000, 'The remote legal source cannot be reached from the firm server.');
  }
  const status = response.status;
  const upstreamSession = response.headers.get('mcp-session-id');
  if (status < 200 || status > 299) {
    await response.body?.cancel().catch(() => {});
    // The status only: never the body (it may echo a query) nor the key.
    log(`${source.id}: upstream answered HTTP ${status}`);
    if (status === 401 || status === 403) {
      throw new RpcFailure(-32000, "The remote legal source refused the firm server's API key.");
    }
    if (status === 429) throw new RpcFailure(-32000, 'The remote legal source is rate limiting; try again shortly.');
    throw new RpcFailure(-32000, 'The remote legal source could not answer this call.');
  }
  const text = await readCapped(response);
  if (text === null) throw new RpcFailure(-32000, 'The answer of the legal source is too large.');
  const type = response.headers.get('content-type') ?? '';
  return {
    messages: upstreamMessages(type, text),
    // An upstream session id echoing the key is never relayed (Sol W12 #3).
    sessionId:
      validSessionId(upstreamSession) && !upstreamSession.includes(source.upstreamToken) ? upstreamSession : null,
  };
}

/** `POST /mcp/<remote source>`: checked locally, forwarded upstream, answered as JSON. */
async function handleRemote(req, res, source, ctx, headerSession) {
  if (req.method === 'GET') return send(res, 405, null, { allow: 'POST, DELETE' });
  if (req.method === 'DELETE') return send(res, 204, null); // stateless upstream: nothing to end
  if (req.method !== 'POST') return send(res, 405, null, { allow: 'POST, DELETE' });
  const type = String(req.headers['content-type'] ?? '').toLowerCase();
  if (!type.startsWith('application/json')) return send(res, 415, { error: 'application/json expected' });
  let body;
  try {
    body = await readBody(req);
  } catch (e) {
    return send(res, e.status ?? 400, rpcError(null, -32600, 'Request too large.'), { connection: 'close' });
  }
  let parsed;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return send(res, 400, rpcError(null, -32700, 'Parse error.'));
  }
  const batch = Array.isArray(parsed);
  ctx.batch = batch;
  ctx.method = batch ? 'batch' : methodLabel(parsed?.method);
  const messages = batch ? parsed : [parsed];
  if (messages.length === 0 || messages.length > 64) return send(res, 400, rpcError(null, -32600, 'Invalid request.'));
  const local = [];
  const forward = [];
  const requestIds = [];
  for (const m of messages) {
    if (!m || typeof m !== 'object' || Array.isArray(m) || typeof m.method !== 'string') {
      if (m && typeof m === 'object' && !Array.isArray(m) && m.method === undefined) continue; // a reply: dropped
      local.push(rpcError(null, -32600, 'Invalid request.'));
      continue;
    }
    const isRequest = m.id !== undefined && m.id !== null;
    if (!isRequest) {
      if (REMOTE_NOTIFICATIONS.has(m.method)) forward.push(m);
      continue;
    }
    if (!REMOTE_REQUESTS.has(m.method)) {
      local.push(rpcError(m.id, -32601, 'Method not available through the firm server.'));
    } else if (m.method === 'ping') {
      local.push({ jsonrpc: '2.0', id: m.id, result: {} });
    } else if (m.method === 'tools/call' && !source.remote.tools.includes(m.params?.name)) {
      local.push(rpcError(m.id, -32602, 'This tool of the legal source is not served by the firm server.'));
    } else {
      forward.push(m);
      requestIds.push(m.id);
    }
  }
  let answers = local;
  let sessionId = null;
  if (forward.length) {
    try {
      const sent = JSON.stringify(batch ? forward : forward[0]);
      const got = await forwardUpstream(source, sent, headerSession ?? null);
      sessionId = got.sessionId;
      const byId = new Map(got.messages.filter((a) => a.id !== undefined).map((a) => [JSON.stringify(a.id), a]));
      for (const id of requestIds) {
        const a = byId.get(JSON.stringify(id));
        answers.push(
          a && (a.result !== undefined || a.error !== undefined)
            ? { ...scrubSecrets(a, source.upstreamToken), jsonrpc: '2.0', id }
            : rpcError(id, -32000, 'The remote legal source did not answer this call.'),
        );
      }
    } catch (e) {
      const failure = e instanceof RpcFailure ? e : new RpcFailure(-32603, 'Internal error of the firm server.');
      answers = answers.concat(requestIds.map((id) => rpcError(id, failure.code, failure.message)));
    }
  }
  const headers = sessionId ? { 'mcp-session-id': sessionId } : {};
  if (answers.length === 0) return send(res, 202, null, headers);
  // Sol W12 #3: the upstream key never travels back, even when the upstream echoes it in an answer or an error.
  let text = scrubText(JSON.stringify(batch ? answers : answers[0]), source.upstreamToken);
  if (Buffer.byteLength(text) > MAX_ANSWER_BYTES) {
    const tooLarge = answers.map((a) => rpcError(a.id, -32000, 'The answer of the legal source is too large.'));
    text = JSON.stringify(batch ? tooLarge : tooLarge[0]);
  }
  return send(res, 200, text, headers);
}

function health() {
  return {
    ok: true,
    name: NAME,
    version: VERSION,
    sources: [...available.keys()],
    running: [...new Set([
      ...[...shared.values()].filter((p) => p.running).map((p) => p.source.id),
      ...[...sessions.values()].filter((s) => s.proc?.running).map((s) => s.source),
    ])],
    unavailable,
  };
}

async function route(req, res) {
  const started = Date.now();
  const ctx = { method: null, source: null, sessionId: null, session: null, held: [], batch: false, httpStatus: null };
  const address = req.socket.remoteAddress ?? '?';
  res.on('finish', () => {
    if (config.logRequests) {
      const what = ctx.source ? `/mcp/${ctx.source}${ctx.method ? ` ${ctx.method}` : ''}` : '';
      log(`${req.method} ${what || '-'} ${res.statusCode} ${Date.now() - started} ms`);
    }
  });
  // Browsers send Origin; OpenLegal's bridge never does. Refusing it closes DNS-rebinding and cross-site calls.
  if (req.headers.origin !== undefined) return send(res, 403, { error: 'origin not allowed' });
  if (throttled(address)) return send(res, 429, { error: 'too many failed attempts' }, { 'retry-after': '60' });
  if (!authorised(req)) {
    noteAuthFailure(address);
    return send(res, 401, { error: 'unauthorised' }, { 'www-authenticate': 'Bearer' });
  }
  let pathname;
  try {
    pathname = new URL(req.url ?? '/', 'http://x').pathname;
  } catch {
    return send(res, 400, { error: 'bad request' });
  }
  if (pathname === '/health' || pathname === '/health/') {
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, null, { allow: 'GET' });
    return send(res, 200, health());
  }
  if (pathname === '/mcp' || pathname === '/mcp/') return send(res, 405, null, { allow: 'POST, DELETE' });
  const m = /^\/mcp\/([^/]+)\/?$/.exec(pathname);
  if (m) {
    if (!SOURCE_ID.test(m[1])) return send(res, 404, { error: 'unknown source' });
    return handleMcp(req, res, m[1], ctx);
  }
  return send(res, 404, { error: 'not found' });
}

const handler = (req, res) => {
  route(req, res).catch(() => {
    if (!res.headersSent) send(res, 500, { error: 'internal error' });
    else res.destroy();
  });
};

let server;
if (config.tlsCert) {
  let cert;
  let key;
  try {
    cert = fs.readFileSync(config.tlsCert);
    key = fs.readFileSync(config.tlsKey);
  } catch {
    fail('TLS_CERT or TLS_KEY cannot be read');
  }
  server = https.createServer({ cert, key, minVersion: 'TLSv1.2' }, handler);
} else {
  server = http.createServer(handler);
}
server.headersTimeout = 30_000;
server.requestTimeout = 120_000;
server.keepAliveTimeout = 65_000;
server.maxHeadersCount = 64;
server.on('clientError', (_e, socket) => socket.destroy());

server.listen(config.port, config.host, () => {
  const a = server.address();
  const host = a.family === 'IPv6' ? `[${a.address}]` : a.address;
  const scheme = config.tlsCert ? 'https' : 'http';
  log(`${NAME} ${VERSION}: listening on ${scheme}://${host}:${a.port}`);
  log(`sources: ${[...available.keys()].join(', ')}`);
  if (unavailable.length) log(`not served: ${unavailable.map((u) => `${u.id} (${u.reason})`).join(', ')}`);
  log(`token: ${config.token ? 'required' : 'none'}; TLS: ${config.tlsCert ? 'on' : 'off'}${config.gateBin ? '; gate: on' : ''}`);
  if (!config.tlsCert && !isLoopback(config.host)) {
    log('warning: plain HTTP on the network; put it behind HTTPS (Tailscale, Caddy) or set TLS_CERT/TLS_KEY');
  }
  // The line the self-test reads (stdout, one line).
  process.stdout.write(`listening on ${scheme}://${host}:${a.port}\n`);
});
server.on('error', (e) => fail(`cannot listen on ${config.host}:${config.port} (${e.code ?? e.message})`));

let shuttingDown = false;
async function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${signal}: stopping`);
  server.close();
  server.closeAllConnections?.();
  const all = [...shared.values(), ...[...sessions.values()].map((s) => s.proc).filter(Boolean)];
  await Promise.race([Promise.all(all.map((p) => p.stop())), new Promise((r) => setTimeout(r, 3000))]);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
