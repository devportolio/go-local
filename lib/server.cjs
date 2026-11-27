'use strict';
// One address for everything: go-local's API under /go-local/api/ (the run, the tunnel, and the
// recorded requests), and the page for every other address (it has its own routes, so any page
// address can be opened or reloaded directly).
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const os = require('node:os');

const PAGE = path.join(__dirname, '..', 'page.html');
const MAX_BODY = 1024 * 1024;

function sendJson(res, status, body) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(body));
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) return reject(new Error('Request body too large.'));
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (!text) return resolve({});
      try {
        resolve(JSON.parse(text));
      } catch {
        reject(new Error('The request body is not JSON.'));
      }
    });
    req.on('error', reject);
  });
}

// The Mac's IPv4 addresses on its networks (Wi-Fi, Ethernet, VPN), for --lan. Not the bridges
// (bridge100…): those are the Mac's own VMs and containers, other devices cannot reach them.
function lanAddresses() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !name.startsWith('bridge'))
    .flatMap(([, list]) => list)
    .filter((it) => it.family === 'IPv4' && !it.internal && !it.address.startsWith('169.254.'))
    .map((it) => it.address);
}

function createServer(app, { lan = false } = {}) {
  const port = app.port;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  // With --lan the page also answers on the Mac's network addresses, read when asked (they change
  // when the Mac changes network).
  const allowedHost = (host) => hosts.has(host) || (lan && lanAddresses().some((ip) => host === `${ip}:${port}`));
  const allowedOrigin = (origin) => origin.startsWith('http://') && allowedHost(origin.slice('http://'.length));
  const stateClients = new Set();
  const logClients = new Set();

  app.on('state', (snapshot) => {
    const data = `event: state\ndata: ${JSON.stringify(snapshot)}\n\n`;
    for (const res of stateClients) res.write(data);
  });
  app.on('log', (id, entry) => {
    const data = `data: ${JSON.stringify(entry)}\n\n`;
    for (const client of logClients) if (client.id === id) client.res.write(data);
  });
  setInterval(() => {
    for (const res of stateClients) res.write(': keep-alive\n\n');
    for (const { res } of logClients) res.write(': keep-alive\n\n');
  }, 20000).unref();

  function openStream(req, res, set, entry) {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    set.add(entry);
    req.on('close', () => set.delete(entry));
  }

  async function api(req, res, url) {
    const route = url.pathname.slice('/go-local/api'.length);
    if (req.method === 'GET') {
      if (route === '/state') return sendJson(res, 200, app.snapshot());
      if (route === '/events') {
        openStream(req, res, stateClients, res);
        return res.write(`event: state\ndata: ${JSON.stringify(app.snapshot())}\n\n`);
      }
      if (route === '/logs') {
        const id = url.searchParams.get('id') ?? '';
        openStream(req, res, logClients, { id, res });
        for (const entry of app.logBacklog(id)) res.write(`data: ${JSON.stringify(entry)}\n\n`);
        return undefined;
      }
      if (route === '/stores') return sendJson(res, 200, await app.stores());
      if (route === '/feed') return sendJson(res, 200, await app.feed());
      if (route.startsWith('/capture/')) {
        const found = await app.capture.api('GET', route.slice('/capture'.length)).catch(() => undefined);
        return sendJson(res, found ? 200 : 404, found ?? { error: 'Not found. It may have been deleted or pushed out by newer entries.' });
      }
      return sendJson(res, 404, { error: `No such page: ${url.pathname}` });
    }
    if (req.method !== 'POST') return sendJson(res, 405, { error: 'Use GET or POST.' });
    // Only go-local's own page may change things: a custom header needs a CORS preflight that
    // other sites cannot pass, and the origin must be this address.
    if (req.headers['x-go-local'] !== '1' || (req.headers.origin && !allowedOrigin(req.headers.origin))) {
      return sendJson(res, 403, { error: 'Only the go-local page can do this.' });
    }
    const body = await readJson(req);
    let match;
    try {
      if ((match = route.match(/^\/services\/([\w.-]+)\/restart$/))) return sendJson(res, 200, await app.restartService(match[1]));
      if (route === '/run/retry') return sendJson(res, 200, await app.retryRun());
      if (route === '/capture/clear') return sendJson(res, 200, await app.clearRecorded());
      if ((match = route.match(/^\/tunnel\/(start|stop|restart)$/))) return sendJson(res, 200, await app.tunnelAction(match[1]));
      if (route === '/mac/setup') return sendJson(res, 200, await app.setupMac(body));
      if (route === '/stores') return sendJson(res, 200, await app.setStore(body.target, body.connected));
      if (route === '/check') return sendJson(res, 200, await app.check());
      if (route === '/openbao/login') return sendJson(res, 200, await app.login());
      if (route === '/reload') {
        await app.loadConfig();
        return sendJson(res, 200, { ok: true });
      }
    } catch (error) {
      return sendJson(res, 409, { error: error.message });
    }
    return sendJson(res, 404, { error: `No such action: ${url.pathname}` });
  }

  return http.createServer(async (req, res) => {
    try {
      // Answer only to this address (a page elsewhere cannot reach go-local through DNS tricks).
      if (!allowedHost(req.headers.host)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        const others = lan ? lanAddresses().map((ip) => ` or http://${ip}:${port}`).join('') : '';
        return res.end(`go-local answers only on http://127.0.0.1:${port}${others}\n`);
      }
      const url = new URL(req.url, 'http://go-local');
      if (url.pathname.startsWith('/go-local/api/')) return await api(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return sendJson(res, 405, { error: 'Use GET.' });
      if (url.pathname === '/favicon.ico') {
        res.writeHead(204);
        return res.end();
      }
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        // The page loads nothing from elsewhere and is not framed by other sites.
        'content-security-policy': "default-src 'self'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
      });
      return res.end(req.method === 'HEAD' ? undefined : fs.readFileSync(PAGE));
    } catch (error) {
      if (!res.headersSent) return sendJson(res, 500, { error: error.message });
      return res.end();
    }
  });
}

module.exports = { createServer, lanAddresses };
