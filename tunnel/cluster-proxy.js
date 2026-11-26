#!/usr/bin/env node
// cluster-proxy — the dev-gateway tunnel. dev-gateway.sh runs this under mirrord, so the
// hosts it connects to resolve and connect inside the devx cluster.
//
// HTTP (subgraphs and other internal http:// hosts): /etc/hosts points those hostnames at
// the tunnel address, low-port-forward.js passes its port 80 to <listenPort>, and each
// request goes on to the host its Host header names.
//
// TCP (Postgres, Redis, Kafka, …): no Host header to go by, so each data store hostname has
// its own loopback address. Every connection to <address>:<port> is passed on to <host>:<port>,
// unless that data store is disconnected (dev-gateway.sh --view). Disconnected stores are
// kept in <stateFile>, so they stay disconnected when the tunnel restarts.
//
//   node cluster-proxy.js <address> <listenPort:clusterPort,...> <host,...> \
//     [<address:port=host:port,...>] [<signature>] [<stateFile>]
//
// Control (on <address>:<listenPort>, for dev-gateway.sh and tunnel-view.js):
//   GET  /__dev-gateway-tunnel           health: "dev-gateway-tunnel ok <signature>"
//   GET  /__dev-gateway-tunnel/tcp       can each data store be reached in the cluster?
//   GET  /__dev-gateway-tunnel/state     data stores as JSON
//   POST /__dev-gateway-tunnel/state?target=<host:port|*>&connected=<0|1>
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const net = require('node:net');

const [address, portMap, hostList, tcpMap = '', signature = '', stateFile = ''] = process.argv.slice(2);
if (!address || !portMap || !hostList) {
  console.error(
    'usage: cluster-proxy.js <address> <listenPort:clusterPort,...> <host,...> [<address:port=host:port,...>] [<signature>] [<stateFile>]',
  );
  process.exit(2);
}

const hosts = new Set(hostList.split(','));
const HEALTH_PATH = '/__dev-gateway-tunnel';
// Set on every forwarded request. Seeing it on an incoming one means a cluster host
// resolved back to this tunnel instead of inside the cluster.
const LOOP_HEADER = 'x-dev-gateway-tunnel';
const agent = new http.Agent({ keepAlive: true });

function splitHostPort(hostPort) {
  const i = hostPort.lastIndexOf(':');
  return { host: hostPort.slice(0, i), port: Number(hostPort.slice(i + 1)) };
}

const stores = tcpMap
  ? tcpMap.split(',').map((entry) => {
      const [local, remote] = entry.split('=');
      return {
        id: remote,
        local: splitHostPort(local),
        remote: splitHostPort(remote),
        connected: true,
        open: new Set(), // { client, upstream } pairs
        total: 0,
        refused: 0,
        lastError: null,
      };
    })
  : [];

// --- disconnected stores, kept across restarts -------------------------------------
function loadState() {
  if (!stateFile) return;
  try {
    const { disconnected = [] } = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    for (const store of stores) if (disconnected.includes(store.id)) store.connected = false;
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`dev-gateway tunnel: ignoring ${stateFile}: ${error.message}`);
  }
}

function saveState() {
  if (!stateFile) return;
  // Keep entries for stores this setup does not have (another secret, another day).
  let kept = [];
  try {
    kept = JSON.parse(fs.readFileSync(stateFile, 'utf8')).disconnected || [];
  } catch {}
  const mine = new Set(stores.map((store) => store.id));
  const disconnected = [
    ...kept.filter((id) => !mine.has(id)),
    ...stores.filter((store) => !store.connected).map((store) => store.id),
  ];
  try {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, `${JSON.stringify({ disconnected }, null, 2)}\n`);
  } catch (error) {
    console.error(`dev-gateway tunnel: cannot save ${stateFile}: ${error.message}`);
  }
}

function setConnected(store, connected) {
  if (store.connected === connected) return;
  store.connected = connected;
  console.log(`dev-gateway tunnel: ${store.id} ${connected ? 'connected' : 'disconnected'}`);
  if (!connected) {
    for (const { client, upstream } of store.open) {
      client.destroy();
      upstream.destroy();
    }
  }
}

function stateJson() {
  return {
    stores: stores.map((store) => ({
      target: store.id,
      local: `${store.local.host}:${store.local.port}`,
      connected: store.connected,
      open: store.open.size,
      total: store.total,
      refused: store.refused,
      lastError: store.lastError,
    })),
    stateFile: stateFile || null,
  };
}

// --- listeners -----------------------------------------------------------------------
// The health check answers "ok" only once every listener is up.
let pendingListeners = 0;

function listen(server, port, host, what) {
  pendingListeners += 1;
  server.on('error', (error) => {
    console.error(`dev-gateway tunnel: cannot listen on ${host}:${port} (${what}): ${error.message}`);
    process.exit(1);
  });
  server.listen(port, host, () => {
    pendingListeners -= 1;
    console.log(`dev-gateway tunnel: listening on ${host}:${port} (${what})`);
  });
}

function clusterHost(req) {
  const host = (req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  return hosts.has(host) ? host : null;
}

function refuse(res, status, message) {
  res.writeHead(status, { 'content-type': 'text/plain' });
  res.end(`dev-gateway tunnel: ${message}\n`);
}

function sendJson(res, body) {
  res.writeHead(200, { 'content-type': 'application/json' });
  res.end(`${JSON.stringify(body)}\n`);
}

// Can the proxy reach each data store inside the cluster? One line per store.
function probeTcp(res) {
  const probe = (store) =>
    new Promise((resolve) => {
      if (!store.connected) return resolve(`${store.id} disconnected`);
      const socket = net.connect({ host: store.remote.host, port: store.remote.port, timeout: 5000 });
      const done = (result) => {
        socket.destroy();
        resolve(`${store.id} ${result}`);
      };
      socket.once('connect', () => done('ok'));
      socket.once('timeout', () => done('fail no answer within 5 seconds'));
      socket.once('error', (error) => done(`fail ${error.message}`));
    });
  Promise.all(stores.map(probe)).then((lines) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(lines.map((line) => `${line}\n`).join(''));
  });
}

function control(req, res) {
  const url = new URL(req.url, 'http://tunnel');
  if (url.pathname === HEALTH_PATH) {
    if (pendingListeners > 0) return refuse(res, 503, 'starting');
    return res.end(`dev-gateway-tunnel ok ${signature}\n`);
  }
  if (url.pathname === `${HEALTH_PATH}/tcp`) return probeTcp(res);
  if (url.pathname === `${HEALTH_PATH}/state` && req.method === 'GET') return sendJson(res, stateJson());
  if (url.pathname === `${HEALTH_PATH}/state` && req.method === 'POST') {
    const target = url.searchParams.get('target');
    const connected = url.searchParams.get('connected');
    if (connected !== '0' && connected !== '1') return refuse(res, 400, 'connected must be 0 or 1');
    const chosen = target === '*' ? stores : stores.filter((store) => store.id === target);
    if (!chosen.length) return refuse(res, 404, `no data store ${target}`);
    for (const store of chosen) setConnected(store, connected === '1');
    saveState();
    return sendJson(res, stateJson());
  }
  return refuse(res, 404, `unknown control path ${url.pathname}`);
}

function serveHttp(listenPort, clusterPort) {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith(HEALTH_PATH)) return control(req, res);
    const host = clusterHost(req);
    if (!host) return refuse(res, 502, `${req.headers.host || '(no Host header)'} is not a cluster host`);
    if (req.headers[LOOP_HEADER]) return refuse(res, 508, `${host} resolved back to the tunnel, not inside the cluster`);

    const upstream = http.request(
      {
        host,
        port: clusterPort,
        method: req.method,
        path: req.url,
        headers: { ...req.headers, [LOOP_HEADER]: '1' },
        agent,
      },
      (up) => {
        res.writeHead(up.statusCode, up.statusMessage, up.headers);
        up.pipe(res);
      },
    );
    upstream.on('error', (error) => {
      console.error(`${req.method} http://${host}${req.url}: ${error.message}`);
      if (res.headersSent) res.destroy();
      else refuse(res, 502, `${host}: ${error.message}`);
    });
    res.on('close', () => {
      if (!res.writableFinished) upstream.destroy();
    });
    req.pipe(upstream);
  });

  // WebSockets (ws://…/graphql): replay the upgrade request upstream, then pipe both ways.
  server.on('upgrade', (req, socket, head) => {
    const host = clusterHost(req);
    if (!host || req.headers[LOOP_HEADER]) return socket.destroy();
    const upstream = net.connect(clusterPort, host, () => {
      let raw = `${req.method} ${req.url} HTTP/${req.httpVersion}\r\n`;
      for (let i = 0; i < req.rawHeaders.length; i += 2) raw += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
      upstream.write(`${raw}${LOOP_HEADER}: 1\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', (error) => {
      console.error(`upgrade http://${host}${req.url}: ${error.message}`);
      socket.destroy();
    });
    socket.on('error', () => upstream.destroy());
  });

  listen(server, listenPort, address, `http, cluster port ${clusterPort}`);
}

function serveTcp(store) {
  const { local, remote } = store;
  // allowHalfOpen: a client that stops sending can still receive the answer.
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    if (!store.connected) {
      store.refused += 1;
      client.destroy();
      return;
    }
    store.total += 1;
    const upstream = net.connect({ port: remote.port, host: remote.host, allowHalfOpen: true });
    const pair = { client, upstream };
    store.open.add(pair);
    client.pipe(upstream);
    upstream.pipe(client);
    upstream.on('error', (error) => {
      store.lastError = { message: error.message, at: new Date().toISOString() };
      console.error(`tcp ${store.id}: ${error.message}`);
      client.destroy();
    });
    upstream.on('close', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => {
      upstream.destroy();
      store.open.delete(pair);
    });
  });
  listen(server, local.port, local.host, `tcp -> ${store.id}`);
}

loadState();
for (const store of stores) if (!store.connected) console.log(`dev-gateway tunnel: ${store.id} disconnected (from ${stateFile})`);
for (const pair of portMap.split(',')) {
  const [listenPort, clusterPort] = pair.split(':').map(Number);
  serveHttp(listenPort, clusterPort);
}
for (const store of stores) serveTcp(store);
