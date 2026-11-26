'use strict';
// go-local's side of the recorder (capture/register.cjs): finds every service that records, asks
// each for its data, and combines it into one list for the page, as go-debug's page did. A stopped
// service is read from its saved file. One client operation that the gateway sent to the services
// as several requests is shown as one request.
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const shared = require('../capture/shared.cjs');

const { MAX_LIST, round } = shared;
const MAX_MERGED_CACHE = 300;
// A browser can keep one trace id for a whole page, so the trace alone is not enough: the requests
// must also carry the same operation name and follow each other without a pause.
const MAX_STEP_GAP_MS = 3000;

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const readDir = (dir) => {
  try {
    return fs.readdirSync(dir).filter((name) => name.endsWith('.json'));
  } catch {
    return [];
  }
};

// "createOrder__orders__3" is the gateway's name for step 3 of createOrder, sent to the orders service.
const clientOperation = (name) => (name ? String(name).replace(/__[A-Za-z0-9-]+__\d+$/, '') : name);

// Ids are only unique within a service, so the combined view prefixes them: "wishlists-124".
function tag(service, value, top = true) {
  if (Array.isArray(value)) {
    return value.map((item) => tag(service, item, top));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  const result = {};
  for (const [key, inner] of Object.entries(value)) {
    const isId = key === 'uid' || key === 'requestId' || (top && key === 'id');
    result[key] = isId && inner !== null && inner !== undefined ? `${service}-${inner}` : tag(service, inner, false);
  }
  if (top) {
    result.service = service;
  }
  return result;
}

function groupOperations(summaries) {
  const candidates = new Map();
  const groups = [];
  for (const summary of summaries) {
    const name = clientOperation(summary.operationName);
    if (!summary.trace || !name) {
      groups.push([summary]);
      continue;
    }
    const key = `${summary.trace}|${name}`;
    candidates.set(key, [...(candidates.get(key) ?? []), summary]);
  }
  const startOf = (summary) => new Date(summary.startedAt).getTime();
  for (const list of candidates.values()) {
    list.sort((a, b) => startOf(a) - startOf(b));
    let run = [];
    let runEnd = 0;
    for (const summary of list) {
      if (run.length && startOf(summary) - runEnd > MAX_STEP_GAP_MS) {
        groups.push(run);
        run = [];
      }
      run.push(summary);
      runEnd = Math.max(runEnd, startOf(summary) + (summary.durationMs ?? 0));
    }
    groups.push(run);
  }
  return groups;
}

function mergeDetails(parts) {
  const [root] = parts;
  const sum = (key) => parts.reduce((total, part) => total + (part[key] ?? 0), 0);
  const start = new Date(root.startedAt).getTime();
  const ends = parts.filter((part) => part.durationMs !== null).map((part) => new Date(part.startedAt).getTime() + part.durationMs);
  const statements = new Map();
  const timeline = [];
  const transactions = [];
  const logs = [];
  parts.forEach((part, index) => {
    // Transaction numbers restart in every service, so they are made unique here.
    const txId = (tx) => (tx ? `${part.id}:${tx}` : undefined);
    const offset = timeline.length;
    for (const entry of part.timeline) {
      timeline.push({ ...entry, order: offset + entry.order, part: index, ...(entry.tx && { tx: txId(entry.tx) }) });
    }
    for (const statement of part.statements) {
      const merged = statements.get(statement.sql) ?? { sql: statement.sql, raw: statement.raw, calls: 0, ms: 0, executions: [] };
      merged.calls += statement.calls;
      merged.ms += statement.ms;
      for (const execution of statement.executions) {
        const raw = execution.raw ?? statement.raw;
        merged.executions.push({
          ...execution,
          order: offset + execution.order,
          ...(raw !== merged.raw && { raw }),
          ...(execution.tx && { tx: txId(execution.tx) }),
        });
      }
      statements.set(statement.sql, merged);
    }
    for (const transaction of part.transactions ?? []) {
      transactions.push({ ...transaction, id: txId(transaction.id) });
    }
    for (const entry of part.logs ?? []) {
      logs.push({ ...entry, part: index });
    }
  });
  const grouped = [...statements.values()]
    .map((statement) => ({ ...statement, ms: round(statement.ms), executions: statement.executions.sort((a, b) => a.order - b.order) }))
    .sort((a, b) => b.calls - a.calls || b.ms - a.ms);
  return {
    id: root.id,
    service: root.service,
    services: [...new Set(parts.map((part) => part.service))],
    startedAt: root.startedAt,
    method: root.method,
    url: root.url,
    operationName: clientOperation(root.operationName),
    operationType: parts.some((part) => part.operationType === 'mutation') ? 'mutation' : root.operationType,
    status: parts.some((part) => part.status === null) ? null : Math.max(...parts.map((part) => part.status)),
    durationMs: ends.length === parts.length ? Math.max(...ends) - start : null,
    trace: root.trace,
    dbCalls: sum('dbCalls'),
    writes: sum('writes'),
    dbMs: round(sum('dbMs')),
    repeated: grouped.filter((statement) => statement.calls > 1).reduce((total, statement) => total + statement.calls, 0),
    httpCalls: sum('httpCalls'),
    httpMs: round(sum('httpMs')),
    logCount: sum('logCount'),
    logsDropped: sum('logsDropped'),
    headers: root.headers,
    query: root.query,
    variables: root.variables,
    statements: grouped,
    timeline,
    transactions,
    http: parts.flatMap((part) => part.http),
    logs: logs.sort((a, b) => a.at - b.at),
    parts: parts.map((part) => ({
      id: part.id,
      service: part.service,
      operationName: part.operationName,
      operationType: part.operationType,
      status: part.status,
      durationMs: part.durationMs,
      dbCalls: part.dbCalls,
      writes: part.writes,
      query: part.query,
      variables: part.variables,
    })),
  };
}

const withoutDetail = ({ headers, query, variables, statements, timeline, transactions, http: calls, logs, logsDropped, parts, ...summary }) => ({
  ...summary,
  parts: parts.length,
});

function createCapture(dir) {
  const instancesDir = path.join(dir, 'instances');
  const mergedCache = new Map();
  let summariesCache = null;

  // Services recording now, then services that are stopped but have saved requests.
  function discover() {
    const services = new Map();
    for (const name of readDir(instancesDir)) {
      try {
        const info = JSON.parse(fs.readFileSync(path.join(instancesDir, name), 'utf8'));
        if (isAlive(info.pid)) {
          services.set(info.service, { service: info.service, live: true, port: info.port, pid: info.pid });
        } else {
          fs.rmSync(path.join(instancesDir, name), { force: true }); // ended without cleaning up
        }
      } catch {
        // Half-written file; skip it.
      }
    }
    for (const name of readDir(dir)) {
      const service = name.slice(0, -'.json'.length);
      if (!services.has(service)) {
        services.set(service, { service, live: false, port: null, file: path.join(dir, name) });
      }
    }
    return [...services.values()];
  }

  const fetchPeer = (port, method, url) =>
    new Promise((resolve) => {
      const peer = http.request(
        { host: '127.0.0.1', port, path: `/api/local${url}`, method, timeout: 1500, headers: method === 'POST' ? { 'x-go-local': '1' } : {} },
        (res) => {
          let text = '';
          res.setEncoding('utf8');
          res.on('data', (chunk) => {
            text += chunk;
          });
          res.on('end', () => {
            try {
              resolve(res.statusCode === 200 ? JSON.parse(text) : undefined);
            } catch {
              resolve(undefined);
            }
          });
        },
      );
      peer.on('timeout', () => peer.destroy());
      peer.on('error', () => resolve(undefined));
      peer.end();
    });

  async function askService(target, method, url) {
    if (target.live) {
      return fetchPeer(target.port, method, url);
    }
    try {
      if (method === 'POST' && url === '/clear') {
        fs.writeFileSync(target.file, JSON.stringify({ requests: [] }));
        return { ok: true };
      }
      return shared.serviceApi(method, url, shared.storeFromSaved(JSON.parse(fs.readFileSync(target.file, 'utf8'))));
    } catch {
      return undefined;
    }
  }

  // Every service's requests, newest first; asked at most once per moment for the page's polls.
  function allSummaries(services) {
    if (summariesCache && Date.now() - summariesCache.at < 500) return summariesCache.promise;
    const promise = Promise.all(
      services.map(async (target) => tag(target.service, (await askService(target, 'GET', '/requests')) ?? [])),
    ).then((lists) => lists.flat());
    summariesCache = { at: Date.now(), promise };
    return promise;
  }

  // The whole operation that the given requests belong to. Finished requests never change, so the result is kept.
  async function mergedOperation(group, services) {
    const key = group.map((summary) => summary.id).join(',');
    if (mergedCache.has(key)) {
      return mergedCache.get(key);
    }
    const details = await Promise.all(
      group.map(async (summary) => {
        const local = summary.id.slice(summary.service.length + 1);
        const target = services.find((candidate) => candidate.service === summary.service);
        const found = target && (await askService(target, 'GET', `/requests/${local}`));
        return found ? tag(summary.service, found) : null;
      }),
    );
    if (details.some((detail) => detail === null)) {
      return null;
    }
    const merged = mergeDetails(details);
    if (merged.status !== null) {
      mergedCache.set(key, merged);
      if (mergedCache.size > MAX_MERGED_CACHE) {
        mergedCache.delete(mergedCache.keys().next().value);
      }
    }
    return merged;
  }

  async function requests(services) {
    const rows = await Promise.all(
      groupOperations(await allSummaries(services)).map(async (group) => {
        const merged = group.length > 1 ? await mergedOperation(group, services) : null;
        return merged ? [withoutDetail(merged)] : group;
      }),
    );
    return rows.flat().sort((a, b) => new Date(b.startedAt) - new Date(a.startedAt));
  }

  async function logs(services) {
    const lists = await Promise.all(services.map(async (target) => tag(target.service, (await askService(target, 'GET', '/logs')) ?? [])));
    return lists
      .flat()
      .sort((a, b) => b.at - a.at)
      .slice(0, MAX_LIST);
  }

  // url is the part after /go-local/api/capture. undefined: not found.
  async function api(method, url) {
    const services = discover();
    let match;
    if (method === 'GET' && url === '/services') {
      return services.map(({ service, live }) => ({ service, live }));
    }
    if (method === 'GET' && url === '/requests') {
      return requests(services);
    }
    if (method === 'GET' && url === '/logs') {
      return logs(services);
    }
    if (method === 'GET' && (match = url.match(/^\/requests\/(.+)-(\d+)$/))) {
      // Any request of an operation opens the whole operation.
      const id = `${match[1]}-${match[2]}`;
      const group = groupOperations(await allSummaries(services)).find((candidates) => candidates.some((summary) => summary.id === id));
      const merged = group && group.length > 1 ? await mergedOperation(group, services) : null;
      if (merged) {
        return merged;
      }
    }
    if (method === 'GET' && (match = url.match(/^\/(requests|queries|http|logs)\/(.+)-(\d+)$/))) {
      const target = services.find((candidate) => candidate.service === match[2]);
      const found = target && (await askService(target, 'GET', `/${match[1]}/${match[3]}`));
      return found ? tag(target.service, found) : undefined;
    }
    if (method === 'POST' && url === '/clear') {
      mergedCache.clear();
      summariesCache = null;
      await Promise.all(services.map((target) => askService(target, 'POST', '/clear')));
      return { ok: true };
    }
    return undefined;
  }

  // Requests, console output, newest first: what the page's lists are made of.
  async function feed() {
    const services = discover();
    const [requestRows, logRows] = await Promise.all([requests(services), logs(services)]);
    return { services: services.map(({ service, live }) => ({ service, live })), requests: requestRows, logs: logRows };
  }

  return { dir, discover, api, feed };
}

module.exports = { createCapture, clientOperation };
