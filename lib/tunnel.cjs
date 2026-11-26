'use strict';
// The tunnel: the Mac's part (loopback addresses, the /etc/hosts block, the port-80 forwarder,
// set up once per boot with the macOS password dialog) and cluster-proxy.js under mirrord.
// Same addresses, hosts block, fingerprint and proxy as dev-gateway.sh, so a tunnel started by
// either one counts as running for both.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const dns = require('node:dns');
const { run, delay } = require('./processes.cjs');

const HTTP_ADDRESS = '127.0.80.1';
const TCP_PREFIX = '127.0.81';
const PORT_OFFSET = 18000;
const HEALTH_PATH = '/__dev-gateway-tunnel';
const HOSTS_BEGIN = '# >>> dev-gateway tunnel (managed by dev-gateway.sh; changes here are overwritten)';
const HOSTS_END = '# <<< dev-gateway tunnel';
const KUBE_CONTEXT = process.env.KUBE_CONTEXT || 'gke_gowish-devx_europe-west1_api-eu';
const NAMESPACE = process.env.MIRRORD_NAMESPACE || 'graphql-gateway';
const PROXY = path.join(__dirname, '..', 'tunnel', 'cluster-proxy.js');
const FORWARDER = path.join(__dirname, '..', 'tunnel', 'low-port-forward.js');

const listenPort = (port) => (port < 1024 ? PORT_OFFSET + port : port);
const isIp = (host) => /^\d+\.\d+\.\d+\.\d+$/.test(host);
const shellQuote = (text) => `'${String(text).replace(/'/g, `'\\''`)}'`;

function request(method, url, { body, headers = {}, timeout = 3000 } = {}) {
  return new Promise((resolve) => {
    let req;
    try {
      req = http.request(url, { method, headers, timeout, agent: false }, (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ status: res.statusCode, body: data }));
        res.on('error', () => resolve(null));
      });
    } catch {
      return resolve(null);
    }
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', () => resolve(null));
    if (body) req.write(body);
    req.end();
  });
}

// Only the default route leads there (or lo0 already has it): putting the address on lo0
// hides nothing this Mac reaches directly (LAN, VPN, container networks).
async function ipFreeForLoopback(ip) {
  const { stdout } = await run('route', ['-n', 'get', ip]);
  return /^\s*destination: default$/m.test(stdout) || /^\s*interface: lo0$/m.test(stdout);
}

// dev-gateway.sh's fingerprint: cksum of these four lines.
async function cksum(lines) {
  const { stdout } = await run('sh', ['-c', 'printf "%s\\n" "$@" | cksum', 'cksum', ...lines]);
  return stdout.trim().split(/\s+/)[0];
}

async function makePlan(secret) {
  const httpHosts = [];
  const httpPorts = [];
  const remote = [];
  const skipped = [];
  const addHttp = (host, port) => {
    if (!httpHosts.includes(host)) httpHosts.push(host);
    if (!remote.includes(`${host}:${port}`)) remote.push(`${host}:${port}`);
    if (!httpPorts.includes(port)) httpPorts.push(port);
  };
  for (const { key, url } of secret.urls) {
    const scheme = url.split('://')[0];
    if (scheme !== 'http' && scheme !== 'ws') {
      skipped.push(`GATEWAY_SERVICE_${key} is ${scheme}://, which the tunnel cannot pass on.`);
      continue;
    }
    const hostPort = (url.split('://')[1] ?? '').split('/')[0];
    const colon = hostPort.lastIndexOf(':');
    addHttp(colon > 0 ? hostPort.slice(0, colon) : hostPort, colon > 0 ? Number(hostPort.slice(colon + 1)) : 80);
  }
  for (const host of secret.httpHosts) addHttp(host, 80);

  // Data stores: each hostname gets its own address (127.0.81.1, .2, … by hostname); a private
  // IP keeps its own address, unless that would hide a network this Mac reaches directly.
  const stores = [];
  const addressOf = new Map();
  let n = 0;
  for (const { host, port } of secret.tcpTargets) {
    if (isIp(host) && !(await ipFreeForLoopback(host))) {
      skipped.push(`${host}:${port} is on a network this Mac reaches directly, so it is left out.`);
      continue;
    }
    remote.push(`${host}:${port}`);
    if (!addressOf.has(host)) addressOf.set(host, isIp(host) ? host : `${TCP_PREFIX}.${++n}`);
    stores.push({ target: `${host}:${port}`, host, port, address: addressOf.get(host) });
  }
  const portMap = httpPorts.map((port) => `${listenPort(port)}:${port}`).join(',');
  const tcpMap = stores.map((store) => `${store.address}:${store.port}=${store.target}`).join(',');
  const signature = await cksum([HTTP_ADDRESS, portMap, httpHosts.join(' '), tcpMap]);
  return {
    httpHosts,
    httpPorts,
    remote,
    stores,
    addresses: [HTTP_ADDRESS, ...new Set(stores.map((store) => store.address))],
    portMap,
    tcpMap,
    signature,
    skipped,
  };
}

const controlUrl = (plan, suffix) => `http://${HTTP_ADDRESS}:${listenPort(plan.httpPorts[0])}${HEALTH_PATH}${suffix}`;

function expectedListeners(plan) {
  return [
    ...plan.httpPorts.map((port) => `${HTTP_ADDRESS}:${listenPort(port)}`),
    ...plan.stores.map((store) => `${store.address}:${store.port}`),
  ];
}

// ---- the Mac's part ---------------------------------------------------------------

function hostsBlock(plan) {
  const lines = [HOSTS_BEGIN, ...plan.httpHosts.map((host) => `${HTTP_ADDRESS} ${host}`)];
  const seen = new Set();
  for (const store of plan.stores) {
    if (isIp(store.host) || seen.has(store.host)) continue;
    seen.add(store.host);
    lines.push(`${store.address} ${store.host}`);
  }
  lines.push(HOSTS_END);
  return lines.join('\n');
}

function currentBlock(text) {
  const found = [];
  let on = false;
  for (const line of text.split('\n')) {
    if (line === HOSTS_BEGIN) on = true;
    if (on) found.push(line);
    if (line === HOSTS_END) on = false;
  }
  return found.join('\n');
}

// Lines outside the block that send one of the tunnel's hostnames elsewhere. macOS answers
// with such a line first, so that hostname would skip the tunnel.
function findConflicts(text, plan) {
  const want = new Map(plan.httpHosts.map((host) => [host, HTTP_ADDRESS]));
  for (const store of plan.stores) if (!isIp(store.host)) want.set(store.host, store.address);
  const conflicts = [];
  let inBlock = false;
  text.split('\n').forEach((line, index) => {
    if (line === HOSTS_BEGIN) inBlock = true;
    if (inBlock) {
      if (line === HOSTS_END) inBlock = false;
      return;
    }
    if (/^\s*(#|$)/.test(line)) return;
    const [address, ...names] = line.trim().split(/\s+/);
    for (const host of names) {
      if (want.has(host) && address !== want.get(host)) {
        conflicts.push({ line: index + 1, host, address, want: want.get(host) });
      }
    }
  });
  return conflicts;
}

function rewriteHosts(text, block, dropLines) {
  const kept = [];
  let skip = false;
  text
    .replace(/\n$/, '')
    .split('\n')
    .forEach((line, index) => {
      if (line === HOSTS_BEGIN) return void (skip = true);
      if (skip) {
        if (line === HOSTS_END) skip = false;
        return;
      }
      if (!dropLines.has(index + 1)) kept.push(line);
    });
  return `${kept.join('\n')}\n${block}\n`;
}

async function forwarderPid() {
  const { stdout } = await run('lsof', ['-nP', '-t', `-iTCP@${HTTP_ADDRESS}:80`, '-sTCP:LISTEN']);
  for (const pid of stdout.split('\n').filter(Boolean)) {
    const { stdout: command } = await run('ps', ['-o', 'command=', '-p', pid]);
    if (command.includes('low-port-forward.js')) return Number(pid);
  }
  return null;
}

async function macStatus(plan) {
  const [lo0, forwarder] = await Promise.all([run('ifconfig', ['lo0']), forwarderPid()]);
  const missingAddresses = plan.addresses.filter((address) => !lo0.stdout.includes(`inet ${address} `));
  let text = '';
  try {
    text = fs.readFileSync('/etc/hosts', 'utf8');
  } catch {}
  const hostsCurrent = currentBlock(text) === hostsBlock(plan);
  const needsForwarder = plan.httpPorts.some((port) => port < 1024);
  return {
    ready: !missingAddresses.length && hostsCurrent && (Boolean(forwarder) || !needsForwarder),
    missingAddresses,
    addressCount: plan.addresses.length,
    hostsCurrent,
    conflicts: findConflicts(text, plan),
    forwarder: { running: Boolean(forwarder), pid: forwarder },
  };
}

// One macOS password dialog for whatever is missing: loopback addresses (one /32 each; the
// default for 10.x would claim all of 10.0.0.0/8), the hosts block (and, if asked, the lines
// that bypass it) and the port-80 forwarder, which gives up root as soon as it listens.
async function setupMac(plan, status, { removeConflicts, forwarderLog }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'go-local-setup-'));
  try {
    const lines = ['#!/bin/sh', 'set -e'];
    for (const address of status.missingAddresses) {
      lines.push(`/sbin/ifconfig lo0 alias ${address} netmask 255.255.255.255 up`);
    }
    const dropLines = new Set(removeConflicts ? status.conflicts.map((conflict) => conflict.line) : []);
    if (!status.hostsCurrent || dropLines.size) {
      const next = rewriteHosts(fs.readFileSync('/etc/hosts', 'utf8'), hostsBlock(plan), dropLines);
      if (!/^\s*127\.0\.0\.1\s+localhost\b/m.test(next)) {
        throw new Error('Refusing to write /etc/hosts: the new version has no localhost line.');
      }
      const file = path.join(dir, 'hosts');
      fs.writeFileSync(file, next, { mode: 0o644 });
      lines.push(`/bin/cat ${shellQuote(file)} > /etc/hosts`, '/usr/bin/dscacheutil -flushcache', '/usr/bin/killall -HUP mDNSResponder || true');
    }
    const map = plan.httpPorts.filter((port) => port < 1024).map((port) => `${port}:${listenPort(port)}`).join(',');
    if (!status.forwarder.running && map) {
      fs.mkdirSync(path.dirname(forwarderLog), { recursive: true });
      fs.writeFileSync(forwarderLog, ''); // this attempt's output only; created as you, not as root
      const user = os.userInfo();
      // It detaches itself (--detach), so it outlives the dialog's shell.
      lines.push(
        `SUDO_UID=${user.uid} SUDO_GID=${user.gid} SUDO_USER=${shellQuote(user.username)} ` +
          `${shellQuote(process.execPath)} ${shellQuote(FORWARDER)} --detach ${shellQuote(forwarderLog)} ${HTTP_ADDRESS} ${map} </dev/null`,
      );
    }
    if (lines.length === 2) return { changed: false };
    const script = path.join(dir, 'setup.sh');
    fs.writeFileSync(script, `${lines.join('\n')}\n`, { mode: 0o700 });
    const result = await run(
      'osascript',
      ['-e', `do shell script "/bin/sh " & quoted form of "${script}" with administrator privileges`],
      { timeout: 180000 },
    );
    if (result.code !== 0) {
      if (/-128|cancel/i.test(result.stderr)) throw new Error('Setup cancelled: no password was given.');
      throw new Error(`Setup failed: ${result.stderr.trim() || 'unknown error'}`);
    }
    if (map && !status.forwarder.running) {
      for (let i = 0; i < 20 && !(await forwarderPid()); i++) await delay(250);
      if (!(await forwarderPid())) {
        let said = '';
        try {
          said = fs.readFileSync(forwarderLog, 'utf8').trim().split('\n').slice(-3).join(' · ');
        } catch {}
        throw new Error(
          `The port-80 forwarder did not start${said ? ` (its log, ${forwarderLog}: ${said})` : ''}. ` +
            'The loopback addresses and /etc/hosts are set up; run the setup again to retry the forwarder.',
        );
      }
    }
    return { changed: true };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---- the proxy ------------------------------------------------------------------------

async function preflight() {
  if ((await run('mirrord', ['--version'])).error) {
    throw new Error('mirrord is not installed: brew install metalbear-co/mirrord/mirrord');
  }
  const contexts = await run('kubectl', ['config', 'get-contexts', '-o', 'name']);
  if (contexts.error) throw new Error('kubectl is not installed.');
  if (!contexts.stdout.split('\n').includes(KUBE_CONTEXT)) {
    throw new Error(
      `The kube context ${KUBE_CONTEXT} is missing. Add it with: gcloud container clusters get-credentials api-eu --region europe-west1 --project gowish-devx`,
    );
  }
  const namespace = await run('kubectl', ['--context', KUBE_CONTEXT, 'get', 'namespace', NAMESPACE], { timeout: 20000 });
  if (namespace.code !== 0) throw new Error(`Cannot reach the cluster with ${KUBE_CONTEXT}. Try: gcloud auth login`);
}

function mirrordConfig(plan) {
  // mirrord binds a random port instead when binding the asked one fails, and tells the app it
  // got the one it asked for. The listeners must stay where /etc/hosts points, so it leaves them alone.
  const ignorePorts = [...new Set(expectedListeners(plan).map((address) => Number(address.slice(address.lastIndexOf(':') + 1))))];
  const label = os
    .userInfo()
    .username.replace(/[^a-zA-Z0-9._-]/g, '-')
    .slice(0, 63)
    .replace(/^[^a-zA-Z0-9]+|[^a-zA-Z0-9]+$/g, '');
  return {
    kube_context: KUBE_CONTEXT,
    telemetry: false,
    target: { path: 'targetless', namespace: NAMESPACE },
    agent: { labels: { 'dev-gateway/user': label } },
    feature: {
      network: {
        incoming: { mode: 'off', ignore_localhost: true, ignore_ports: ignorePorts.sort((a, b) => a - b) },
        outgoing: { filter: { remote: plan.remote } },
      },
      env: false,
      fs: 'local',
    },
  };
}

function start(supervisor, plan, { stateDir, storesFile }) {
  const configFile = path.join(stateDir, 'mirrord.json');
  fs.writeFileSync(configFile, `${JSON.stringify(mirrordConfig(plan), null, 2)}\n`);
  // A fresh file: mirrord would otherwise ask on the terminal about reporting Rosetta binaries.
  const rosetta = path.join(os.tmpdir(), `go-local-rosetta-${process.pid}-${Date.now()}.jsonl`);
  return supervisor.start('tunnel', {
    command: 'mirrord',
    args: [
      'exec', '-f', configFile, '--',
      process.execPath, PROXY, HTTP_ADDRESS, plan.portMap, plan.httpHosts.join(','), plan.tcpMap, plan.signature, storesFile,
    ],
    cwd: stateDir,
    env: { ...process.env, MIRRORD_ROSETTA_FALLBACKS_PATH: rosetta, MIRRORD_CHECK_VERSION: 'false' },
  });
}

async function health(plan) {
  const [direct, viaPort] = await Promise.all([
    request('GET', controlUrl(plan, ''), { timeout: 1200 }),
    request('GET', `http://${HTTP_ADDRESS}:${plan.httpPorts[0]}${HEALTH_PATH}`, { timeout: 1200 }),
  ]);
  return { direct: direct ? direct.body.trim() : null, public: viaPort ? viaPort.body.trim() : null };
}

async function waitReady(supervisor, plan, item) {
  const ok = `dev-gateway-tunnel ok ${plan.signature}`;
  let ready = false;
  for (let i = 0; i < 240 && !ready; i++) {
    if (!supervisor.running('tunnel')) {
      throw new Error('The tunnel stopped while starting. Its log (Logs, tunnel) says why.');
    }
    const res = await request('GET', controlUrl(plan, ''), { timeout: 1500 });
    ready = res?.body.trim() === ok;
    if (!ready) await delay(500);
  }
  if (!ready) {
    await supervisor.stop('tunnel');
    throw new Error('The tunnel did not answer within 2 minutes. Its log (Logs, tunnel) says why.');
  }
  // The proxy this start launched must itself listen on every address and port.
  const { stdout } = await run('lsof', ['-nP', '-a', '-p', String(item.pid), '-iTCP', '-sTCP:LISTEN', '-Fn']);
  const have = new Set(stdout.split('\n').filter((line) => line.startsWith('n')).map((line) => line.slice(1)));
  const missing = expectedListeners(plan).filter((address) => !have.has(address));
  if (missing.length) {
    await supervisor.stop('tunnel');
    throw new Error(`The tunnel does not listen on ${missing.join(', ')}.`);
  }
  const viaPort = await request('GET', `http://${HTTP_ADDRESS}:${plan.httpPorts[0]}${HEALTH_PATH}`, { timeout: 1500 });
  if (viaPort?.body.trim() !== ok) {
    throw new Error('The tunnel runs, but port 80 does not reach it: the port-80 forwarder is missing. Set up your Mac again.');
  }
}

async function getStores(plan) {
  const res = await request('GET', controlUrl(plan, '/state'), { timeout: 2000 });
  if (res?.status !== 200) return null;
  try {
    return JSON.parse(res.body);
  } catch {
    return null;
  }
}

async function setStores(plan, target, connected) {
  const query = `?target=${encodeURIComponent(target)}&connected=${connected ? 1 : 0}`;
  const res = await request('POST', controlUrl(plan, `/state${query}`), { timeout: 3000 });
  if (!res) throw new Error('The tunnel is not running.');
  if (res.status !== 200) throw new Error(res.body.replace(/^dev-gateway tunnel: /, '').trim());
  return JSON.parse(res.body);
}

// Every subgraph URL called from this Mac, and every data store: reachable inside the cluster,
// and does its hostname on this Mac point at the tunnel?
async function check(plan, secret) {
  const subgraphs = await Promise.all(
    secret.urls
      .filter(({ key }) => key.endsWith('_SUBGRAPH_URL'))
      .map(async ({ key, url }) => {
        const res = await request('POST', url, {
          body: '{"query":"{ __typename }"}',
          headers: { 'content-type': 'application/json' },
          timeout: 15000,
        });
        return { key, url, status: res ? res.status : 0 };
      }),
  );
  const report = await request('GET', controlUrl(plan, '/tcp'), { timeout: 30000 });
  const lines = report ? report.body.split('\n') : [];
  const stores = await Promise.all(
    plan.stores.map(async (store) => {
      const line = lines.find((candidate) => candidate.startsWith(`${store.target} `));
      const result = line ? line.slice(store.target.length + 1) : report ? 'no answer' : 'the tunnel is not running';
      const resolved = isIp(store.host)
        ? store.host
        : await dns.promises.lookup(store.host, { family: 4 }).then((found) => found.address, () => null);
      return {
        target: store.target,
        address: store.address,
        result: result.replace(/^fail /, ''),
        resolved,
        state: result === 'disconnected' ? 'off' : result === 'ok' && resolved === store.address ? 'ok' : 'fail',
      };
    }),
  );
  return { subgraphs, stores, at: Date.now() };
}

module.exports = {
  HTTP_ADDRESS,
  makePlan,
  macStatus,
  setupMac,
  preflight,
  start,
  waitReady,
  health,
  getStores,
  setStores,
  check,
  request,
  isIp,
};
