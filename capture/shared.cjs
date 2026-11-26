'use strict';
// What the recorder answers about one service's data. Used in two places: inside each service,
// for its live data (capture/register.cjs), and in go-local, for a stopped service's saved file
// (lib/capture.cjs). Taken from go-debug's register.cjs.
const MAX_LIST = 500;

const round = (ms) => (ms === null || ms === undefined ? null : Math.round(ms * 10) / 10);

// Where a statement stands in its transaction: 'begin', 'committed', 'rolled back' or null.
const transactionStep = (text) => {
  const start = String(text).trimStart().slice(0, 40).toLowerCase();
  if (/^(begin|start\s+transaction)\b/.test(start)) {
    return 'begin';
  }
  if (/^(commit|end)\b/.test(start)) {
    return 'committed';
  }
  // "rollback to savepoint" undoes part of a transaction and leaves it open.
  if (/^(rollback|abort)\b/.test(start) && !/^rollback\s+(work\s+|transaction\s+)?to\b/.test(start)) {
    return 'rolled back';
  }
  return null;
};

// Keep in sync with verbOf in page.html, which labels the same statements.
const isWrite = (text) => {
  const start = String(text).replace(/^[\s(]+/, '');
  if (/^with\b/i.test(start)) {
    return /\b(insert\s+into|update\s+\S+\s+set|delete\s+from)\b/i.test(start);
  }
  return /^(insert|update|delete|merge|truncate)\b/i.test(start);
};

// The gateway sends one client operation to a service as several requests; they share a trace id.
const traceOf = (headers) => {
  const fromTraceparent = /^[0-9a-f]{2}-([0-9a-f]{32})-/i.exec(headers?.traceparent ?? '');
  const fromSentry = /^([0-9a-f]{32})-/i.exec(headers?.['sentry-trace'] ?? '');
  return (fromTraceparent ?? fromSentry)?.[1].toLowerCase() ?? null;
};

const operationOf = (request) =>
  request
    ? { requestId: request.id, operation: request.operationName ?? `${request.method} ${request.url}` }
    : { requestId: null, operation: null };

const summarize = (request) => {
  const counts = new Map();
  for (const call of request.calls) {
    counts.set(call.sql, (counts.get(call.sql) ?? 0) + 1);
  }
  return {
    id: request.id,
    startedAt: request.startedAt,
    method: request.method,
    url: request.url,
    operationName: request.operationName,
    operationType: request.operationType,
    status: request.status,
    durationMs: request.durationMs,
    trace: traceOf(request.headers),
    dbCalls: request.calls.length,
    writes: request.calls.filter((call) => isWrite(call.raw)).length,
    dbMs: round(request.calls.reduce((sum, call) => sum + (call.ms ?? 0), 0)),
    repeated: [...counts.values()].filter((n) => n > 1).reduce((sum, n) => sum + n, 0),
    httpCalls: request.http.length,
    httpMs: round(request.http.reduce((sum, call) => sum + (call.ms ?? 0), 0)),
    logCount: request.logs.length,
  };
};

// One entry per transaction the request ran, in the order they started.
function transactionsOf(calls) {
  const found = new Map();
  for (const call of calls) {
    if (!call.tx) {
      continue;
    }
    const entry = found.get(call.tx) ?? { id: call.tx, statements: 0, ms: 0, outcome: 'not finished' };
    entry.statements++;
    entry.ms += call.ms ?? 0;
    const step = transactionStep(call.raw);
    if (step === 'committed' || step === 'rolled back') {
      entry.outcome = step;
    }
    found.set(call.tx, entry);
  }
  return [...found.values()].map((entry) => ({ ...entry, ms: round(entry.ms) }));
}

function requestDetail(id, store) {
  const request = store.requests.find((candidate) => candidate.id === id);
  if (!request) {
    return null;
  }
  const grouped = new Map();
  request.calls.forEach((call, index) => {
    const entry = grouped.get(call.sql) ?? { sql: call.sql, raw: call.raw, calls: 0, ms: 0, executions: [] };
    entry.calls++;
    entry.ms += call.ms ?? 0;
    entry.executions.push({
      uid: call.uid,
      order: index + 1,
      ms: round(call.ms),
      params: call.params,
      // Lists of different lengths are grouped as one statement, so a call's SQL can differ from the group's.
      ...(call.raw !== entry.raw && { raw: call.raw }),
      ...(call.tx && { tx: call.tx }),
      ...(call.origin && { origin: call.origin }),
    });
    grouped.set(call.sql, entry);
  });
  return {
    ...summarize(request),
    headers: request.headers,
    query: request.query,
    variables: request.variables,
    statements: [...grouped.values()]
      .map((entry) => ({ ...entry, ms: round(entry.ms) }))
      .sort((a, b) => b.calls - a.calls || b.ms - a.ms),
    timeline: request.calls.map((call, index) => ({
      uid: call.uid,
      order: index + 1,
      raw: call.raw,
      ms: round(call.ms),
      ...(call.tx && { tx: call.tx }),
      ...(call.origin && { origin: call.origin }),
    })),
    transactions: transactionsOf(request.calls),
    http: request.http.map(({ requestBody, responseBody, ...call }) => ({ ...call, ms: round(call.ms) })),
    logs: request.logs,
    logsDropped: request.logsDropped ?? 0,
  };
}

// Newest first, across all requests and background work.
function listEntries(kind, store) {
  const rows = [];
  for (const call of store.background[kind]) {
    rows.push({ call, request: null });
  }
  for (const request of store.requests) {
    for (const call of request[kind]) {
      rows.push({ call, request });
    }
  }
  return rows.sort((a, b) => b.call.uid - a.call.uid).slice(0, MAX_LIST);
}

function findEntry(kind, uid, store) {
  for (const call of store.background[kind]) {
    if (call.uid === uid) {
      return { call, request: null };
    }
  }
  for (const request of store.requests) {
    const call = request[kind].find((candidate) => candidate.uid === uid);
    if (call) {
      return { call, request };
    }
  }
  return null;
}

// Answers for one service's data: { requests, background: { calls, http, logs } }.
function serviceApi(method, url, store) {
  let match;
  if (method === 'GET' && url === '/requests') {
    return store.requests.slice().reverse().map(summarize);
  }
  if (method === 'GET' && (match = url.match(/^\/requests\/(\d+)$/))) {
    return requestDetail(Number(match[1]), store);
  }
  if (method === 'GET' && url === '/queries') {
    return listEntries('calls', store).map(({ call, request }) => ({
      uid: call.uid,
      at: call.at,
      sql: call.raw.length > 400 ? `${call.raw.slice(0, 400)}…` : call.raw,
      ms: round(call.ms),
      ...operationOf(request),
    }));
  }
  if (method === 'GET' && (match = url.match(/^\/queries\/(\d+)$/))) {
    const found = findEntry('calls', Number(match[1]), store);
    return (
      found && {
        uid: found.call.uid,
        at: found.call.at,
        raw: found.call.raw,
        params: found.call.params,
        ms: round(found.call.ms),
        origin: found.call.origin ?? null,
        tx: found.call.tx ?? null,
        timesInRequest: found.request ? found.request.calls.filter((call) => call.sql === found.call.sql).length : null,
        ...operationOf(found.request),
      }
    );
  }
  if (method === 'GET' && url === '/http') {
    return listEntries('http', store).map(({ call, request }) => ({
      uid: call.uid,
      at: call.at,
      method: call.method,
      url: call.url,
      status: call.status,
      error: call.error,
      ms: round(call.ms),
      ...operationOf(request),
    }));
  }
  if (method === 'GET' && (match = url.match(/^\/http\/(\d+)$/))) {
    const found = findEntry('http', Number(match[1]), store);
    return found && { ...found.call, ms: round(found.call.ms), ...operationOf(found.request) };
  }
  if (method === 'GET' && url === '/logs') {
    return listEntries('logs', store).map(({ call: { values, ...entry }, request }) => ({
      ...entry,
      ...operationOf(request),
    }));
  }
  if (method === 'GET' && url === '/logs/count') {
    const inRequests = store.requests.reduce((sum, request) => sum + request.logs.length, 0);
    return { count: Math.min(MAX_LIST, inRequests + store.background.logs.length) };
  }
  if (method === 'GET' && (match = url.match(/^\/logs\/(\d+)$/))) {
    const found = findEntry('logs', Number(match[1]), store);
    return found && { ...found.call, ...operationOf(found.request) };
  }
  return undefined;
}

// A saved file back as a store: { requests: [...], logs: [...] } on disk.
function storeFromSaved(saved) {
  return {
    requests: (saved?.requests ?? []).map((request) => ({ calls: [], http: [], logs: [], ...request })),
    background: { calls: [], http: [], logs: Array.isArray(saved?.logs) ? saved.logs : [] },
  };
}

// "wishlists" from ".../dist/apps/wishlists/main" (the services' own process, not yarn or nest).
const SERVICE_PATH = /[\\/]apps[\\/]([^\\/]+)[\\/]/;
const safeName = (name) => String(name).replace(/[^a-z0-9_-]/gi, '_');

module.exports = {
  MAX_LIST,
  SERVICE_PATH,
  isWrite,
  operationOf,
  round,
  safeName,
  serviceApi,
  storeFromSaved,
  summarize,
  traceOf,
  transactionStep,
};
