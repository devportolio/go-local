'use strict';
// go-local's recorder, loaded into the services go-local starts (NODE_OPTIONS --require). It
// records the HTTP requests a service receives and, for each one, the Postgres statements it ran,
// the HTTP requests it sent out, and console calls marked with the word godebug. It is go-debug's
// recorder (register.cjs) without go-debug's page: go-local collects the data of every service
// and shows it on its own page.
//
// Each service answers on a port of its own on 127.0.0.1, announced in
// <dir>/instances/<service>.json, and keeps its requests in <dir>/<service>.json so they survive
// watch-mode restarts. <dir> is GO_LOCAL_CAPTURE_DIR (go-local sets it), by default
// ~/.local/state/go-local/capture. Nothing is shared with a standalone go-debug (~/.go-debug, port 4600).
//
// It only does something in the service's own process (node dist/apps/<service>/main), not in
// the yarn, nest or compiler processes around it, and only for local environments
// (NODE_ENV local, development, dev, test or unset; GO_LOCAL_CAPTURE_FORCE=1 overrides).
const { AsyncLocalStorage } = require('node:async_hooks');
const diagnostics = require('node:diagnostics_channel');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const util = require('node:util');
const { fileURLToPath } = require('node:url');
const zlib = require('node:zlib');
const shared = require('./shared.cjs');

const LOADED = Symbol.for('go-local.capture');
const SERVICE = shared.SERVICE_PATH.exec(process.argv[1] ?? '')?.[1];
const LOCAL_ENVIRONMENTS = ['local', 'development', 'dev', 'test'];
const environment = process.env.NODE_ENV;
const enabled = process.env.GO_LOCAL_CAPTURE_FORCE === '1' || !environment || LOCAL_ENVIRONMENTS.includes(environment);

if (SERVICE && !globalThis[LOADED]) {
  globalThis[LOADED] = true;
  if (enabled) {
    install();
  } else {
    console.warn(`[go-local] not recording ${SERVICE}: NODE_ENV is "${environment}". It only records in local environments.`);
  }
}

function install() {
  const STATE_HOME = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
  const DATA_DIR = process.env.GO_LOCAL_CAPTURE_DIR || path.join(STATE_HOME, 'go-local', 'capture');
  const MAX_REQUESTS = 100;
  const MAX_BACKGROUND = 300;
  const MAX_BODY_BYTES = 512 * 1024;
  // Parameter values are kept whole, so a copied query runs as it ran: a list of a thousand ids is one
  // value. A request that has already kept this much gets short values from then on.
  const MAX_PARAMS = 2000;
  const MAX_PARAM_LENGTH = 100000;
  const MAX_REQUEST_PARAM_CHARS = 4000000;
  const SHORT_PARAM_LENGTH = 300;
  const MAX_PREVIEW_LENGTH = 300;
  // Per outgoing request or response body. Kept small because bodies are saved to disk with the request.
  const MAX_CAPTURED_BODY = 20000;
  // Marked console output is saved with its request, so what one call and one request may keep is bounded.
  const MAX_LOGS = 200;
  const MAX_LOG_NODES = 2000;
  const MAX_REQUEST_LOG_NODES = 10000;
  const MAX_LOG_DEPTH = 6;
  const MAX_LOG_ITEMS = 100;
  const MAX_LOG_STRING = 5000;
  // How many of the project's own frames are kept for where a query was built, and how far down the
  // stack they are looked for: a resolver sits many library frames below the repository it calls.
  const MAX_ORIGIN_FRAMES = 5;
  const ORIGIN_STACK_DEPTH = 40;
  const MAX_KNOWN_STACKS = 2000;
  const TEXT_BODY = /json|text|xml|graphql|x-www-form-urlencoded|javascript/i;
  const SENSITIVE_HEADER = /authorization|cookie|token|secret|api-?key|password/i;
  const fromApp = (name) => require(require.resolve(name, { paths: [process.cwd()] }));
  const { transactionStep } = shared;

  let pg;
  try {
    pg = fromApp('pg');
  } catch {
    pg = null;
  }

  const requestContext = new AsyncLocalStorage();
  let requests = [];
  let nextRequestId = 1;
  let nextEntryId = 1;
  let nextTransactionId = 1;
  // The open transaction of each database connection, so every statement can be tied to its transaction.
  const openTransactions = new WeakMap();
  // Work done outside any incoming request (polling, startup). Kept in memory only, except console output.
  const background = { calls: [], http: [], logs: [] };
  // The recorder's own server; requests to it are not the service's traffic.
  const ownServers = new WeakSet();

  // Timers and batchers created while a request is handled keep its context after it has responded
  // (a log exporter flushing every few seconds, for example). That later work is not the request's.
  const currentRequest = () => {
    const request = requestContext.getStore();
    return request && request.status === null ? request : undefined;
  };
  // The service's own telemetry exports are noise in a list of calls to other services.
  const isTelemetryExport = (url) =>
    /\/v1\/(logs|traces|metrics)(\?|$)/.test(url) || /\/\/pyroscope[^/]*\/ingest/.test(url) || url.includes('/api/local/');

  // ---- saved requests ----
  // Kept on disk so they survive service restarts (watch mode restarts often).
  const dataPath = path.join(DATA_DIR, `${shared.safeName(SERVICE)}.json`);
  try {
    const saved = JSON.parse(fs.readFileSync(dataPath, 'utf8'));
    if (Array.isArray(saved.requests)) {
      requests = saved.requests.slice(-MAX_REQUESTS).map((request) => ({ calls: [], http: [], logs: [], ...request }));
      background.logs = Array.isArray(saved.logs) ? saved.logs.slice(-MAX_BACKGROUND) : [];
      nextRequestId = requests.reduce((max, request) => Math.max(max, request.id), 0) + 1;
      const uids = (list) => list.map((entry) => entry.uid ?? 0);
      nextEntryId =
        requests.reduce(
          (max, request) => Math.max(max, ...uids(request.calls), ...uids(request.http), ...uids(request.logs)),
          Math.max(0, ...uids(background.logs)),
        ) + 1;
    }
  } catch {
    // No saved data yet, or it is unreadable; start empty.
  }
  const saveRequests = () => {
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(dataPath, JSON.stringify({ requests, logs: background.logs }));
    } catch (error) {
      console.warn(`[go-local] could not save the recorded requests of ${SERVICE}: ${error.message}`);
    }
  };
  // Marked console output outside a request has no request to be saved with, so it is saved shortly after.
  let saveTimer = null;
  const saveSoon = () => {
    if (saveTimer) {
      return;
    }
    saveTimer = setTimeout(() => {
      saveTimer = null;
      saveRequests();
    }, 500);
    saveTimer.unref();
  };

  const pushCapped = (list, item, max) => {
    list.push(item);
    if (list.length > max) {
      list.shift();
    }
  };

  const normalize = (text) =>
    String(text)
      .replace(/\s+/g, ' ')
      .replace(/\(\s*(\$\d+\s*,\s*)+\$\d+\s*\)/g, '($…)')
      .trim();

  const requestParamChars = new WeakMap();
  const describeParams = (values, request) => {
    if (!Array.isArray(values)) {
      return [];
    }
    let used = request ? (requestParamChars.get(request) ?? 0) : MAX_REQUEST_PARAM_CHARS;
    const params = values.slice(0, MAX_PARAMS).map((value) => {
      let text;
      try {
        text = value instanceof Date ? value.toISOString() : JSON.stringify(value);
      } catch {
        text = String(value);
      }
      text = text === undefined ? String(value) : text;
      const limit = used < MAX_REQUEST_PARAM_CHARS ? MAX_PARAM_LENGTH : SHORT_PARAM_LENGTH;
      const kept = text.length > limit ? `${text.slice(0, limit)}…` : text;
      used += kept.length;
      return kept;
    });
    if (request) {
      requestParamChars.set(request, used);
    }
    return params;
  };

  const describeHeaders = (headers) => {
    const result = {};
    for (const [name, value] of Object.entries(headers ?? {})) {
      const text = Array.isArray(value) ? value.join(', ') : String(value);
      result[name] = SENSITIVE_HEADER.test(name) ? '[hidden]' : text.length > 500 ? `${text.slice(0, 500)}…` : text;
    }
    return result;
  };

  // undici hands headers over as a flat [name, value, name, value] list or as one raw string.
  const describeRawHeaders = (raw) => {
    const result = {};
    if (Array.isArray(raw)) {
      for (let i = 0; i + 1 < raw.length; i += 2) {
        result[String(raw[i]).toLowerCase()] = String(raw[i + 1]);
      }
    } else if (typeof raw === 'string') {
      for (const line of raw.split('\r\n')) {
        const at = line.indexOf(':');
        if (at > 0) {
          result[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
        }
      }
    }
    return describeHeaders(result);
  };

  // ---- the service's answers for go-local ----
  // Only on 127.0.0.1, on a port of its own, and only to go-local: a page in a browser cannot read
  // it (no CORS) or reach it under another name (the Host is checked), and clearing needs a header
  // that a browser does not send without asking first.
  function localApi(method, url) {
    if (method === 'POST' && url === '/clear') {
      requests = [];
      background.calls = [];
      background.http = [];
      background.logs = [];
      saveRequests();
      return { ok: true };
    }
    return shared.serviceApi(method, url, { requests, background });
  }

  const instancesDir = path.join(DATA_DIR, 'instances');
  const instancePath = path.join(instancesDir, `${shared.safeName(SERVICE)}.json`);
  function announce(port) {
    try {
      fs.mkdirSync(instancesDir, { recursive: true });
      fs.writeFileSync(instancePath, JSON.stringify({ service: SERVICE, port, pid: process.pid }));
      process.once('exit', () => {
        try {
          if (JSON.parse(fs.readFileSync(instancePath, 'utf8')).pid === process.pid) {
            fs.unlinkSync(instancePath);
          }
        } catch {
          // Already gone.
        }
      });
    } catch (error) {
      console.warn(`[go-local] could not announce ${SERVICE} to go-local: ${error.message}`);
    }
  }

  function startServer() {
    let port = null;
    const server = http.createServer((req, res) => {
      let result;
      try {
        const allowed =
          req.headers.host === `127.0.0.1:${port}` &&
          req.url.startsWith('/api/local/') &&
          (req.method === 'GET' || (req.method === 'POST' && req.headers['x-go-local'] === '1'));
        result = allowed ? localApi(req.method, req.url.slice('/api/local'.length)) : undefined;
      } catch {
        result = undefined;
      }
      res.writeHead(result ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(result ?? { error: 'Not found. It may have been cleared or pushed out of the list.' }));
    });
    ownServers.add(server);
    server.on('error', (error) => console.warn(`[go-local] ${SERVICE}: recorder not available: ${error.message}`));
    server.on('listening', () => {
      port = server.address().port;
      announce(port);
    });
    server.listen(0, '127.0.0.1');
    // A service must never stay alive just for this.
    server.unref();
  }
  // The service shows as recording as soon as it boots, before its first request.
  setImmediate(startServer);

  // ---- incoming requests ----

  function describeBody(request, raw) {
    try {
      const body = JSON.parse(raw);
      const first = Array.isArray(body) ? body[0] : body;
      if (!first || typeof first.query !== 'string') {
        return;
      }
      const header = first.query.match(/^\s*(query|mutation|subscription)\b\s*([A-Za-z_][A-Za-z0-9_]*)?/);
      request.operationType = header?.[1] ?? 'query';
      request.operationName = first.operationName ?? header?.[2] ?? null;
      request.query = first.query.length > 20000 ? `${first.query.slice(0, 20000)}…` : first.query;
      const variables = JSON.stringify(first.variables ?? {}, null, 2);
      request.variables = variables.length > 20000 ? `${variables.slice(0, 20000)}…` : variables;
    } catch {
      // Not JSON; leave the request described by method and URL only.
    }
  }

  // Every incoming HTTP request gets its own context, so its work can be traced back to it.
  const originalServerEmit = http.Server.prototype.emit;
  http.Server.prototype.emit = function patchedServerEmit(event, req, res) {
    if (event !== 'request' || ownServers.has(this)) {
      return originalServerEmit.apply(this, arguments);
    }

    const request = {
      id: nextRequestId++,
      startedAt: new Date().toISOString(),
      method: req.method,
      url: req.url,
      headers: describeHeaders(req.headers),
      operationName: null,
      operationType: null,
      query: null,
      variables: null,
      status: null,
      durationMs: null,
      calls: [],
      http: [],
      logs: [],
    };
    const started = performance.now();
    const chunks = [];
    let size = 0;

    // Body events fire from the socket, outside the request's context. Re-entering it here keeps
    // everything that continues after the body is read (the resolvers) attributed to this request.
    const originalReqEmit = req.emit;
    req.emit = function patchedReqEmit(reqEvent, chunk) {
      if (reqEvent === 'data' && chunk && size < MAX_BODY_BYTES) {
        size += chunk.length;
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      } else if (reqEvent === 'end' && chunks.length) {
        describeBody(request, Buffer.concat(chunks).toString('utf8'));
      }
      return requestContext.run(request, () => originalReqEmit.apply(this, arguments));
    };

    res.once('finish', () => {
      request.status = res.statusCode;
      request.durationMs = Math.round(performance.now() - started);
      // The gateway polls every subgraph for its schema every few seconds; keeping those would push real requests out.
      if (/^__Apollo/.test(request.operationName ?? '')) {
        return;
      }
      pushCapped(requests, request, MAX_REQUESTS);
      saveRequests();
    });

    return requestContext.run(request, () => originalServerEmit.apply(this, arguments));
  };

  // ---- marked console output ----
  // console.log('godebug', value, ...) shows the values on go-local's page, with the request that was
  // being handled, as values that can be unfolded. Console output without that first word is left alone.

  const verbatim = (text) => ({ $: 'raw', v: text });
  const className = (value) => {
    try {
      const name = Object.getPrototypeOf(value)?.constructor?.name;
      return name && name !== 'Object' && name !== 'Array' ? name : null;
    } catch {
      return null;
    }
  };
  // The value as it is at the time of the call: it may be changed afterwards, so it cannot be read later.
  function describeValue(value, budget, depth, ancestors) {
    budget.left--;
    if (value === null || typeof value === 'boolean') {
      return value;
    }
    if (typeof value === 'string') {
      return value.length > MAX_LOG_STRING ? `${value.slice(0, MAX_LOG_STRING)}…` : value;
    }
    if (typeof value === 'number') {
      return Number.isFinite(value) ? value : verbatim(String(value));
    }
    if (typeof value === 'undefined') {
      return verbatim('undefined');
    }
    if (typeof value === 'bigint') {
      return verbatim(`${value}n`);
    }
    if (typeof value === 'symbol') {
      return verbatim(String(value));
    }
    if (typeof value === 'function') {
      return verbatim(`[Function${value.name ? `: ${value.name}` : ''}]`);
    }
    try {
      if (value instanceof Date) {
        return verbatim(Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString());
      }
      if (value instanceof RegExp) {
        return verbatim(String(value));
      }
      if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) {
        return verbatim(`${className(value) ?? 'ArrayBuffer'} (${value.byteLength} bytes)`);
      }
      if (ancestors.includes(value)) {
        return verbatim('[Circular]');
      }
      const name = className(value);
      const isList = Array.isArray(value) || value instanceof Set;
      if (depth >= MAX_LOG_DEPTH || budget.left <= 0) {
        return verbatim(isList ? `[${name ?? 'Array'}, not kept]` : `[${name ?? 'Object'}, not kept]`);
      }
      const inner = (child) => describeValue(child, budget, depth + 1, ancestors);
      const hasRoom = (kept) => kept.length < MAX_LOG_ITEMS && budget.left > 0;
      ancestors.push(value);
      try {
        if (isList) {
          const items = [];
          for (const item of value) {
            if (!hasRoom(items)) {
              break;
            }
            items.push(inner(item));
          }
          const total = Array.isArray(value) ? value.length : value.size;
          return { $: 'array', ...(name && { name }), items, more: total - items.length };
        }
        const entries = [];
        let total;
        if (value instanceof Map) {
          total = value.size;
          for (const [key, item] of value) {
            if (!hasRoom(entries)) {
              break;
            }
            entries.push([typeof key === 'string' ? key : util.inspect(key, { depth: 0, breakLength: Infinity }), inner(item)]);
          }
        } else {
          const keys = Object.keys(value);
          if (value instanceof Error) {
            // message, stack and cause are not listed among an error's own keys.
            keys.unshift(...['message', 'stack', 'cause'].filter((key) => value[key] !== undefined && !keys.includes(key)));
          }
          total = keys.length;
          for (const key of keys) {
            if (!hasRoom(entries)) {
              break;
            }
            let item;
            try {
              item = inner(value[key]);
            } catch (error) {
              item = verbatim(`[could not be read: ${error?.message ?? error}]`);
            }
            entries.push([key, item]);
          }
        }
        return { $: 'object', ...(name && { name }), entries, more: total - entries.length };
      } finally {
        ancestors.pop();
      }
    } catch {
      return verbatim('[could not be read]');
    }
  }
  const previewOf = (args) => {
    let text;
    try {
      text = util.formatWithOptions({ depth: 1, breakLength: Infinity, compact: true, maxArrayLength: 5, maxStringLength: 120 }, ...args);
    } catch {
      text = '[could not be shown]';
    }
    text = text.replace(/\s+/g, ' ').trim();
    return text.length > MAX_PREVIEW_LENGTH ? `${text.slice(0, MAX_PREVIEW_LENGTH)}…` : text;
  };

  // A bundled service is one file, so a line in it says little. Webpack marks where each source file
  // starts ('/***/ "./apps/x/src/y.ts":'), which gives the source file a line belongs to.
  const bundles = new Map();
  function bundledSource(file, line) {
    let bundle = bundles.get(file);
    if (bundle === undefined) {
      bundle = null;
      try {
        const starts = [];
        let end = Infinity;
        fs.readFileSync(file, 'utf8')
          .split('\n')
          .forEach((text, index) => {
            const header = /^\/\*\*\*\/ "(.+)":$/.exec(text);
            if (header) {
              starts.push({ line: index + 1, source: header[1].replace(/^\.\//, '') });
            } else if (starts.length && end === Infinity && /^\/\*{6}\/\s*\}\);?$/.test(text)) {
              end = index + 1;
            }
          });
        if (starts.length) {
          bundle = { starts, end };
        }
      } catch {
        // Not a readable file (an eval, a built-in); the frame is shown as it is.
      }
      bundles.set(file, bundle);
    }
    if (!bundle || line > bundle.end) {
      return null;
    }
    let found = null;
    for (const start of bundle.starts) {
      if (start.line > line) {
        break;
      }
      found = start.source;
    }
    return found;
  }
  const LIBRARY_FRAME = /[\\/]node_modules[\\/]/;
  function stackOf(calledThrough, depth) {
    const holder = {};
    const limit = Error.stackTraceLimit;
    Error.stackTraceLimit = depth;
    Error.captureStackTrace(holder, calledThrough);
    Error.stackTraceLimit = limit;
    return String(holder.stack);
  }
  function readFrame(text) {
    const match = /^\s*at (?:async )?(?:(.+?) \()?(.+?):(\d+):\d+\)?$/.exec(text);
    if (!match || match[2].startsWith('node:')) {
      return null;
    }
    return {
      file: match[2].startsWith('file://') ? fileURLToPath(match[2]) : match[2],
      line: Number(match[3]),
      fn: match[1] && !match[1].includes('<anonymous>') ? match[1] : null,
    };
  }
  // A file of the project is named from the project folder; one outside it keeps its whole path.
  const fileName = (file) => {
    const relative = path.isAbsolute(file) ? path.relative(process.cwd(), file) : file;
    return relative.startsWith('..') ? file : relative;
  };
  const placeOf = (frame, source) =>
    source ? { file: source, fn: frame.fn } : { file: fileName(frame.file), line: frame.line, fn: frame.fn };

  // Tools that wrap the console themselves (error reporting, tracing) are not where the call was made.
  const WRAPPER_FRAME = /[\\/]node_modules[\\/](@sentry|@opentelemetry|dd-trace|newrelic)[\\/]/;
  function originOf(calledThrough) {
    for (const text of stackOf(calledThrough, 8).split('\n').slice(1)) {
      const frame = readFrame(text);
      if (!frame || WRAPPER_FRAME.test(frame.file)) {
        continue;
      }
      return placeOf(frame, LIBRARY_FRAME.test(frame.file) ? null : bundledSource(frame.file, frame.line));
    }
    return null;
  }

  // ---- where a query was built ----
  // When pg is handed a statement, the code that asked for it is no longer on the stack: drizzle starts
  // a query in a later microtask. So the place is noted when the query is built, and travels to pg in
  // this context, which also survives pool wrappers that wait before they pass the statement on.
  // An empty list means it was looked for and none of the project's code was found.
  const originContext = new AsyncLocalStorage();
  const builtAt = new WeakMap();
  const knownStacks = new Map();
  function chainOf(calledThrough) {
    try {
      const stack = stackOf(calledThrough, ORIGIN_STACK_DEPTH);
      const known = knownStacks.get(stack);
      if (known) {
        return known;
      }
      const chain = [];
      for (const text of stack.split('\n').slice(1)) {
        const frame = readFrame(text);
        if (!frame || frame.file === __filename || LIBRARY_FRAME.test(frame.file)) {
          continue;
        }
        const source = bundledSource(frame.file, frame.line);
        if (!source && frame.fn?.startsWith('__webpack_')) {
          continue;
        }
        const place = placeOf(frame, source);
        const last = chain.at(-1);
        // Without line numbers, a callback inside a method says no more than the method's own frame.
        if (last && !last.line && last.file === place.file) {
          if (last.fn === null) {
            chain[chain.length - 1] = place;
            continue;
          }
          if (place.fn === null || place.fn === last.fn) {
            continue;
          }
        }
        chain.push(place);
        if (chain.length === MAX_ORIGIN_FRAMES) {
          break;
        }
      }
      if (knownStacks.size >= MAX_KNOWN_STACKS) {
        knownStacks.clear();
      }
      knownStacks.set(stack, chain);
      return chain;
    } catch {
      return [];
    }
  }
  // Runs a call with a place noted, unless one is noted already.
  function withOrigin(calledThrough, run) {
    return originContext.getStore() === undefined ? originContext.run(chainOf(calledThrough), run) : run();
  }
  // Wraps a method that returns a query, so the query remembers where it was built.
  function noteBuilt(owner, method) {
    const original = owner?.[method];
    if (typeof original !== 'function') {
      return;
    }
    owner[method] = function built(...args) {
      const query = original.apply(this, args);
      try {
        if (query && typeof query === 'object' && !builtAt.has(query)) {
          const origin = chainOf(built);
          builtAt.set(query, origin);
          if (Object.hasOwn(query, 'execute') && typeof query.execute === 'function') {
            const execute = query.execute;
            query.execute = function executeWhereBuilt(...values) {
              return originContext.run(origin, () => execute.apply(this, values));
            };
          }
        }
      } catch {
        // Noting the place must never break the query.
      }
      return query;
    };
  }
  function runWhereBuilt(owner, method) {
    const original = owner?.[method];
    if (typeof original !== 'function') {
      return;
    }
    owner[method] = function ranWhereBuilt(...args) {
      const origin = builtAt.get(this);
      return origin === undefined ? original.apply(this, args) : originContext.run(origin, () => original.apply(this, args));
    };
  }
  const drizzlePart = (name) => {
    try {
      return fromApp(`drizzle-orm/${name}`);
    } catch {
      return {};
    }
  };
  if (pg !== null) {
    const builders = 'pg-core/query-builders';
    noteBuilt(drizzlePart(`${builders}/select`).PgSelectBuilder?.prototype, 'from');
    noteBuilt(drizzlePart(`${builders}/insert`).PgInsertBuilder?.prototype, 'values');
    noteBuilt(drizzlePart(`${builders}/insert`).PgInsertBuilder?.prototype, 'select');
    noteBuilt(drizzlePart(`${builders}/update`).PgUpdateBuilder?.prototype, 'set');
    runWhereBuilt(drizzlePart(`${builders}/query`).PgRelationalQuery?.prototype, 'execute');
    noteBuilt(drizzlePart(`${builders}/query`).RelationalQueryBuilder?.prototype, 'findMany');
    noteBuilt(drizzlePart(`${builders}/query`).RelationalQueryBuilder?.prototype, 'findFirst');
    runWhereBuilt(drizzlePart(`${builders}/count`).PgCountBuilder?.prototype, 'then');
    const database = drizzlePart('pg-core/db').PgDatabase?.prototype;
    for (const method of ['delete', 'execute', '$count', 'refreshMaterializedView']) {
      noteBuilt(database, method);
    }
    const originalWith = database?.with;
    if (typeof originalWith === 'function') {
      database.with = function withQueries(...queries) {
        const scoped = originalWith.apply(this, queries);
        noteBuilt(scoped, 'delete');
        return scoped;
      };
    }
    // A prepared statement is run where the code calls it, so that is its place.
    const prepared = drizzlePart('node-postgres/session').NodePgPreparedQuery?.prototype;
    const originalExecute = prepared?.execute;
    if (typeof originalExecute === 'function') {
      prepared.execute = function executePrepared(...args) {
        return withOrigin(executePrepared, () => originalExecute.apply(this, args));
      };
    }
  }

  const requestLogNodes = new WeakMap();
  function record(level, args, calledThrough) {
    const request = currentRequest();
    if (request && request.logs.length >= MAX_LOGS) {
      request.logsDropped = (request.logsDropped ?? 0) + 1;
      return;
    }
    const used = request ? (requestLogNodes.get(request) ?? 0) : 0;
    const budget = { left: Math.min(MAX_LOG_NODES, MAX_REQUEST_LOG_NODES - used) };
    const allowed = budget.left;
    const entry = {
      uid: nextEntryId++,
      at: Date.now(),
      level,
      preview: previewOf(args),
      origin: originOf(calledThrough),
      // null: the request had already shown so much that only the one-line preview is kept.
      values: allowed > 0 ? args.map((value) => describeValue(value, budget, 0, [])) : null,
    };
    if (request) {
      requestLogNodes.set(request, used + (allowed - Math.max(budget.left, 0)));
      request.logs.push(entry);
    } else {
      pushCapped(background.logs, entry, MAX_BACKGROUND);
      saveSoon();
    }
  }
  const isMarker = (value) => typeof value === 'string' && /^godebug:?$/i.test(value.trim());
  for (const level of ['log', 'info', 'warn', 'error', 'debug']) {
    const original = console[level];
    if (typeof original !== 'function') {
      continue;
    }
    console[level] = function markedConsole(...args) {
      if (isMarker(args[0])) {
        try {
          record(level, args.slice(1), markedConsole);
        } catch {
          // Showing a value must never break the code that logs it.
        }
      }
      return original.apply(this, args);
    };
  }

  // ---- Postgres ----

  if (pg !== null) {
    // A pooled query waits for a free connection; the pool then calls back from whichever request
    // released one. Pinning the callback to the caller's context keeps the statement with its request.
    const originalConnect = pg.Pool.prototype.connect;
    pg.Pool.prototype.connect = function patchedConnect(callback) {
      if (typeof callback !== 'function') {
        return originalConnect.apply(this, arguments);
      }
      const request = requestContext.getStore();
      const origin = originContext.getStore();
      return originalConnect.call(this, function pinnedCallback() {
        return requestContext.run(request, () => originContext.run(origin, () => callback.apply(this, arguments)));
      });
    };

    // A statement given straight to the pool, without a query builder, was written where it is called.
    const originalPoolQuery = pg.Pool.prototype.query;
    pg.Pool.prototype.query = function patchedPoolQuery(...args) {
      return withOrigin(patchedPoolQuery, () => originalPoolQuery.apply(this, args));
    };

    const originalQuery = pg.Client.prototype.query;
    pg.Client.prototype.query = function patchedQuery(config, ...rest) {
      const text = typeof config === 'string' ? config : config && config.text;
      if (!text) {
        return originalQuery.call(this, config, ...rest);
      }

      const request = currentRequest();
      const values = config && typeof config === 'object' && Array.isArray(config.values) ? config.values : rest[0];
      const call = {
        uid: nextEntryId++,
        at: Date.now(),
        sql: normalize(text),
        raw: String(text),
        params: describeParams(values, request),
        ms: null,
      };
      const origin = originContext.getStore() ?? chainOf(patchedQuery);
      if (origin.length > 0) {
        call.origin = origin;
      }
      const step = transactionStep(text);
      let open = openTransactions.get(this);
      // A connection handed back without a commit must not lend its transaction to the next request.
      if (open && open.request !== request) {
        open = undefined;
        openTransactions.delete(this);
      }
      if (step === 'begin') {
        open = { id: nextTransactionId++, request };
        openTransactions.set(this, open);
      }
      if (open) {
        call.tx = open.id;
        if (step === 'committed' || step === 'rolled back') {
          openTransactions.delete(this);
        }
      }
      if (request) {
        request.calls.push(call);
      } else {
        pushCapped(background.calls, call, MAX_BACKGROUND);
      }
      const started = performance.now();
      const done = () => {
        call.ms = performance.now() - started;
      };

      const last = rest.length - 1;
      if (last >= 0 && typeof rest[last] === 'function') {
        const callback = rest[last];
        rest[last] = function timedCallback() {
          done();
          return callback.apply(this, arguments);
        };
        return originalQuery.call(this, config, ...rest);
      }

      const result = originalQuery.call(this, config, ...rest);
      if (result && typeof result.then === 'function') {
        result.then(done, done);
      }
      return result;
    };
  }

  // ---- outgoing HTTP ----
  // Calls are detected through events Node publishes itself: one set for the http/https modules
  // (axios, got, most SDKs) and one for fetch and undici. Bodies need small hooks on top of that.

  const newCollector = () => ({ chunks: [], kept: 0, size: 0 });
  const collect = (collector, chunk, encoding) => {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : chunk instanceof Uint8Array
        ? Buffer.from(chunk)
        : Buffer.from(String(chunk), typeof encoding === 'string' ? encoding : 'utf8');
    collector.size += buffer.length;
    if (collector.kept < MAX_BODY_BYTES) {
      collector.chunks.push(buffer);
      collector.kept += buffer.length;
    }
  };
  const describeText = (text, bytes) => ({
    text: text.length > MAX_CAPTURED_BODY ? text.slice(0, MAX_CAPTURED_BODY) : text,
    bytes,
    truncated: text.length > MAX_CAPTURED_BODY,
    note: null,
  });
  const describeCollected = (collector, headers) => {
    if (!collector || collector.size === 0) {
      return null;
    }
    const type = String(headers?.['content-type'] ?? '');
    const encoding = String(headers?.['content-encoding'] ?? '').toLowerCase();
    if (type && !TEXT_BODY.test(type)) {
      return { text: null, bytes: collector.size, truncated: false, note: `${type}, not shown` };
    }
    let data = Buffer.concat(collector.chunks);
    try {
      if (encoding.includes('gzip')) {
        data = zlib.gunzipSync(data);
      } else if (encoding.includes('br')) {
        data = zlib.brotliDecompressSync(data);
      } else if (encoding.includes('deflate')) {
        data = zlib.inflateSync(data);
      }
    } catch {
      return { text: null, bytes: collector.size, truncated: false, note: `${encoding} body could not be decoded` };
    }
    return describeText(data.toString('utf8'), collector.size);
  };

  const pending = new WeakMap();
  const startOutgoing = (key, fields) => {
    if (isTelemetryExport(fields.url)) {
      return undefined;
    }
    const request = currentRequest();
    const call = {
      uid: nextEntryId++,
      at: Date.now(),
      status: null,
      error: null,
      ms: null,
      responseHeaders: {},
      requestBody: null,
      responseBody: null,
      ...fields,
    };
    if (request) {
      request.http.push(call);
    } else {
      pushCapped(background.http, call, MAX_BACKGROUND);
    }
    pending.set(key, { call, started: performance.now(), request });
    return call;
  };
  const saveIfParentDone = (entry) => {
    // The parent request may already be saved if this call outlived it.
    if (entry.request && entry.request.status !== null) {
      saveRequests();
    }
  };
  const finishOutgoing = (key, fields) => {
    const entry = pending.get(key);
    if (!entry) {
      return;
    }
    Object.assign(entry.call, fields, { ms: performance.now() - entry.started });
    saveIfParentDone(entry);
  };
  const subscribe = (name, handler) => {
    diagnostics.subscribe(name, (message) => {
      try {
        handler(message);
      } catch {
        // Capturing must never break the request being observed.
      }
    });
  };

  // http / https modules. The body is written before Node announces the request, so it is collected
  // as it is written and attached once the request is known.
  const writtenBodies = new WeakMap();
  for (const method of ['write', 'end']) {
    const original = http.ClientRequest.prototype[method];
    http.ClientRequest.prototype[method] = function capturedWrite(chunk, encoding) {
      try {
        if (chunk && typeof chunk !== 'function') {
          let collector = writtenBodies.get(this);
          if (!collector) {
            collector = newCollector();
            writtenBodies.set(this, collector);
          }
          collect(collector, chunk, encoding);
        }
      } catch {
        // Never interfere with the request itself.
      }
      return original.apply(this, arguments);
    };
  }

  subscribe('http.client.request.start', ({ request }) => {
    const host = request.getHeader('host') ?? request.host;
    const headers = request.getHeaders();
    startOutgoing(request, {
      via: 'http',
      method: request.method,
      url: `${request.protocol}//${host}${request.path}`,
      requestHeaders: describeHeaders(headers),
      requestBody: describeCollected(writtenBodies.get(request), headers),
    });
  });
  subscribe('http.client.response.finish', ({ request, response }) => {
    finishOutgoing(request, { status: response.statusCode, responseHeaders: describeHeaders(response.headers) });
    const entry = pending.get(request);
    if (!entry) {
      return;
    }
    // Watches the body as Node feeds it to the response stream, without reading the stream itself.
    const collector = newCollector();
    const originalPush = response.push;
    response.push = function capturedPush(chunk) {
      try {
        if (chunk) {
          collect(collector, chunk);
        } else {
          entry.call.responseBody = describeCollected(collector, response.headers);
          entry.call.ms = performance.now() - entry.started;
          saveIfParentDone(entry);
        }
      } catch {
        // Never interfere with the response itself.
      }
      return originalPush.apply(this, arguments);
    };
  });
  subscribe('http.client.request.error', ({ request, error }) => {
    finishOutgoing(request, { error: error?.message ?? 'Request failed' });
  });

  // fetch / undici. The events carry no bodies, so fetch itself is wrapped to read them: the request
  // body from its arguments, the response body from a copy so the caller's response is untouched.
  const fetchContext = new AsyncLocalStorage();
  const describeFetchBody = (body, contentType) => {
    if (body === null || body === undefined) {
      return null;
    }
    if (contentType && !TEXT_BODY.test(contentType)) {
      return { text: null, bytes: null, truncated: false, note: `${contentType}, not shown` };
    }
    if (typeof body === 'string') {
      return describeText(body, Buffer.byteLength(body));
    }
    if (body instanceof URLSearchParams) {
      return describeText(body.toString(), null);
    }
    if (body instanceof Uint8Array) {
      return describeText(Buffer.from(body).toString('utf8'), body.length);
    }
    return { text: null, bytes: null, truncated: false, note: 'stream or form data, not shown' };
  };
  if (typeof globalThis.fetch === 'function') {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = function capturedFetch(input, init) {
      const holder = { calls: [], entries: [], requestBody: null };
      try {
        const contentType = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).get('content-type');
        holder.requestBody = describeFetchBody(init?.body, contentType ?? '');
      } catch {
        // Unusual arguments; the call is still recorded without a body.
      }
      const promise = fetchContext.run(holder, () => originalFetch.apply(this, arguments));
      promise.then(
        (response) => {
          try {
            const call = holder.calls.at(-1);
            const type = response.headers.get('content-type') ?? '';
            const length = Number(response.headers.get('content-length') ?? 0);
            if (!call || !response.body || response.bodyUsed) {
              return;
            }
            if ((type && !TEXT_BODY.test(type)) || /event-stream/i.test(type) || length > MAX_BODY_BYTES) {
              call.responseBody = { text: null, bytes: length || null, truncated: false, note: `${type || 'large body'}, not shown` };
              return;
            }
            response
              .clone()
              .text()
              .then(
                (text) => {
                  call.responseBody = describeText(text, Buffer.byteLength(text));
                  const entry = holder.entries.at(-1);
                  if (entry) {
                    saveIfParentDone(entry);
                  }
                },
                () => {},
              );
          } catch {
            // Never interfere with the caller's response.
          }
        },
        () => {},
      );
      return promise;
    };
  }

  subscribe('undici:request:create', ({ request }) => {
    const call = startOutgoing(request, {
      via: 'fetch',
      method: request.method,
      url: `${request.origin}${request.path}`,
      requestHeaders: describeRawHeaders(request.headers),
    });
    const holder = fetchContext.getStore();
    if (call && holder) {
      // A redirect makes one fetch produce several requests: the body went out with the first.
      if (holder.calls.length === 0) {
        call.requestBody = holder.requestBody;
      }
      holder.calls.push(call);
      holder.entries.push(pending.get(request));
    }
  });
  subscribe('undici:request:headers', ({ request, response }) => {
    finishOutgoing(request, {
      status: response.statusCode,
      responseHeaders: describeRawHeaders((response.headers ?? []).map(String)),
    });
  });
  subscribe('undici:request:trailers', ({ request }) => {
    finishOutgoing(request, {});
  });
  subscribe('undici:request:error', ({ request, error }) => {
    finishOutgoing(request, { error: error?.message ?? 'Request failed' });
  });
}
