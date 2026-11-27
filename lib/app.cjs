'use strict';
// go-local's state and actions: one run of gowish-api-v2 on this Mac (the gateway and the
// services named on the command line), the tunnel to devx for everything else, and the recorder
// that captures each service's requests (capture/).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const project = require('./project.cjs');
const openbao = require('./openbao.cjs');
const tunnel = require('./tunnel.cjs');
const { Supervisor, listeners, processTable, descendants, isAlive, signalAll, delay } = require('./processes.cjs');
const { createCapture } = require('./capture.cjs');
const { describeStores, usageOf } = require('./stores.cjs');
const c = require('./colors.cjs');
const defaults = require('./defaults.cjs');

const DEFAULTS_PRELOAD = path.join(__dirname, '..', 'preload', 'defaults.cjs');
const CAPTURE_PRELOAD = path.join(__dirname, '..', 'capture', 'register.cjs');

const STATE_HOME = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
const STATE_DIR = path.join(STATE_HOME, 'go-local');
// What the recorder keeps: each service's requests, and the services recording now.
const CAPTURE_DIR = path.join(STATE_DIR, 'capture');
// Shared with dev-gateway.sh: data stores disconnected in either one stay disconnected.
const STORES_FILE = path.join(STATE_HOME, 'dev-gateway', 'disconnected.json');
const START_SCRIPT = 'start:dev'; // yarn start:dev <name>: the service in watch mode
const POLL_MS = 2000;

// The Mac's IPv4 addresses on its networks (Wi-Fi, Ethernet, VPN). Not the bridges (bridge100…):
// those are the Mac's own VMs and containers, other devices cannot reach them.
function lanAddresses() {
  return Object.entries(os.networkInterfaces())
    .filter(([name]) => !name.startsWith('bridge'))
    .flatMap(([, list]) => list)
    .filter((it) => it.family === 'IPv4' && !it.internal && !it.address.startsWith('169.254.'))
    .map((it) => it.address);
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function exitText(exit) {
  if (!exit) return null;
  return exit.signal ? `Stopped by ${exit.signal}` : `Exited with code ${exit.code}`;
}

class App extends EventEmitter {
  // names: the services to run on this Mac besides the gateway, as given on the command line;
  // debugNames: those of them (or the gateway) to run with the debugger; excludeNames: those of
  // them you start yourself (go-local points the gateway at them and waits, but does not start
  // them); goDebugExtra: 'gateway' when the recorder should record the gateway too (it records
  // every other service by default).
  constructor({ apiDir, port, names, debugNames = [], excludeNames = [], goDebugExtra = [] }) {
    super();
    this.apiDir = apiDir;
    this.port = port;
    this.url = `http://127.0.0.1:${port}`;
    this.runNames = ['gateway', ...names.filter((name) => name !== 'gateway')];
    this.debugNames = new Set(debugNames);
    this.excludeNames = new Set(excludeNames);
    this.goDebugExtra = new Set(goDebugExtra);
    fs.mkdirSync(STATE_DIR, { recursive: true });
    this.supervisor = new Supervisor();
    this.supervisor.on('log', (id, entry) => this.emit('log', id, entry));
    this.supervisor.on('change', () => this.refreshSoon());
    this.capture = createCapture(CAPTURE_DIR);
    this.recorders = [];
    this.services = project.loadServices(apiDir);
    this.subgraphNames = new Set();
    this.secret = null;
    this.plan = null;
    this.openbao = { ok: null, reason: null };
    this.config = { loading: true, error: null, loadedAt: null };
    this.phase = { state: 'preparing', message: null };
    this.mac = null;
    this.tunnelInfo = { status: 'unknown', managed: false, message: 'Waiting for the devx config.' };
    this.lastStatuses = new Map();
    this.ports = new Map();
    this.table = [];
    this.busy = {};
    this.lastJson = '';
  }

  // A line in go-local's terminal. kind: 'info', 'ok' (green), 'wait' (yellow: needs you) or 'error' (red).
  notice(text, kind = 'info') {
    const paint = { ok: c.green, wait: c.yellow, error: c.red }[kind] ?? ((plain) => plain);
    console.log(`${c.dim('go-local')} ${paint(text)}`);
  }

  async init() {
    await this.cleanUpLeftovers();
    this.timer = setInterval(() => this.refresh(), POLL_MS);
    await this.loadConfig();
    await this.run();
  }

  // A go-local that was stopped abruptly (closed terminal) leaves its tunnel proxy running,
  // re-parented to launchd. Only go-local starts it, so with no parent left it is stopped here
  // and started again by this run. A go-local that is still running keeps its own.
  async cleanUpLeftovers() {
    const proxy = path.join(__dirname, '..', 'tunnel', 'cluster-proxy.js');
    const leftovers = (await processTable()).filter(({ ppid, command }) => ppid === 1 && command.includes(` ${proxy} `));
    if (!leftovers.length) return;
    this.notice('stopping the tunnel an earlier go-local left running', 'wait');
    const pids = leftovers.map(({ pid }) => pid);
    signalAll(pids, 'SIGTERM');
    for (let i = 0; i < 20 && pids.some(isAlive); i++) await delay(150);
    signalAll(pids.filter(isAlive), 'SIGKILL');
  }

  // ---- the run: tunnel, the named services, then the gateway ----

  setPhase(state, message = null) {
    this.phase = { state, message };
    this.publish();
  }

  // Waits for what only you can do (the OpenBao login, the Mac setup on the page), then starts.
  async run() {
    const told = new Set();
    const tell = (key, text, kind) => {
      if (!told.has(key)) {
        told.add(key);
        this.notice(text, kind);
      }
    };
    for (let round = 0; ; round++) {
      if (this.plan) {
        this.mac = await tunnel.macStatus(this.plan);
        if (this.mac.ready) break;
        this.setPhase('setup', 'Your Mac needs its once-per-boot setup.');
        tell('mac', `your Mac needs its once-per-boot setup: run go-local install in another terminal, or open ${c.link(this.url)}${c.yellow(' and click Set up. go-local carries on by itself.')}`, 'wait');
      } else if (this.openbao.ok === false) {
        this.setPhase('login', this.openbao.reason);
        tell('login', `${this.openbao.reason} Click "Log in to OpenBao" on ${c.link(this.url)}${c.yellow(' (or run yarn secrets:login), and go-local carries on.')}`, 'wait');
        if (round % 5 === 4) await this.loadConfig(); // also picks up a login done in a terminal
      } else if (this.config.error) {
        this.setPhase('config', this.config.error);
        tell('config', `could not read the devx config: ${this.config.error} Retrying.`, 'error');
        if (round % 5 === 4) await this.loadConfig();
      }
      await delay(2000);
    }
    await this.startRun();
  }

  async startRun() {
    this.setPhase('starting');
    this.notice(`starting ${this.runNames.map((name) => c.bold(name)).join(', ')} ${c.dim('(every other subgraph from devx)')}`);
    try {
      await this.startAll(this.runNames);
      const gateway = this.services.find((service) => service.name === 'gateway');
      this.setPhase('running');
      this.notice(`started; the gateway answers on ${c.link(`http://localhost:${gateway.port}/graphql`)}${c.green(' once it is up')}`, 'ok');
      // The gateway listens on every interface (gowish-api-v2's APP_HOSTNAME is 0.0.0.0), so a
      // phone or another computer on the same network reaches it on the Mac's address.
      for (const ip of lanAddresses()) this.notice(`the gateway on your network: ${c.link(`http://${ip}:${gateway.port}/graphql`)}`, 'ok');
    } catch (error) {
      this.setPhase('failed', error.message);
      this.notice(`could not start everything: ${error.message}`, 'error');
    }
  }

  // The others first, all together; the gateway once their subgraphs answer, so it reads their
  // schemas from this Mac.
  async startAll(names) {
    const members = names.filter((name) => name !== 'gateway');
    const portOf = (name) => this.services.find((service) => service.name === name).port;
    const errors = [];
    const attempt = async (name, step) => {
      try {
        await step();
      } catch (error) {
        errors.push(`${name}: ${error.message}`);
      }
    };
    await this.ensureTunnel();
    await this.refresh();
    const idle = members.filter((name) => !this.excludeNames.has(name) && ['stopped', 'crashed'].includes(this.status(name, portOf(name)).status));
    await Promise.all(idle.map((name) => attempt(name, () => this.withBusy(name, 'starting', () => this.startService(name)))));
    if (names.includes('gateway')) {
      await attempt('gateway', () =>
        this.withBusy('gateway', 'waiting', async () => {
          // Up to 3 minutes for the ones go-local started; as long as it takes for the ones you start.
          let told = false;
          for (let i = 0; !this.stopping; i++) {
            await this.refresh();
            const starting = members.filter((name) => this.subgraphNames.has(name) && this.status(name, portOf(name)).status === 'starting');
            const yours = members.filter(
              (name) => this.excludeNames.has(name) && this.subgraphNames.has(name) && !['external', 'running'].includes(this.status(name, portOf(name)).status),
            );
            if (!yours.length && (!starting.length || i >= 180)) break;
            if (yours.length && !told) {
              told = true;
              this.notice(`waiting for ${yours.map((name) => c.bold(name)).join(', ')} before starting the gateway: start ${yours.length > 1 ? 'them' : 'it'} yourself, with the command above`, 'wait');
            }
            await delay(1000);
          }
          if (this.stopping) return;
          const status = this.status('gateway', portOf('gateway')).status;
          if (status === 'external') throw new Error('the gateway port is used by a process started outside go-local.');
          if (status === 'stopped' || status === 'crashed') await this.startService('gateway');
        }),
      );
    }
    await this.refresh();
    if (errors.length) throw new Error(errors.join(' · '));
  }

  async retryRun() {
    if (this.phase.state === 'starting') throw new Error('go-local is already starting the services.');
    await this.startRun();
    return { ok: true };
  }

  // ---- config from OpenBao ----

  async loadConfig() {
    this.config = { ...this.config, loading: true, error: null };
    this.publish();
    try {
      this.services = project.loadServices(this.apiDir);
      this.openbao = await openbao.checkLogin();
      if (!this.openbao.ok) {
        this.config = { loading: false, error: this.openbao.reason, loadedAt: null };
        return;
      }
      this.secret = await openbao.readSecret(this.apiDir);
      const names = new Set(this.services.map((service) => service.name));
      this.subgraphNames = new Set(this.secret.urls.map(({ url }) => project.localName(url)).filter((name) => names.has(name) && name !== 'gateway'));
      this.plan = await tunnel.makePlan(this.secret);
      // Which services use each data store's variables, for the Tunnel page.
      const keys = [...new Set(this.secret.storeVars.flatMap((variable) => [variable.key, variable.portKey].filter(Boolean)))];
      this.storeUsage = await usageOf(this.apiDir, keys);
      this.config = { loading: false, error: null, loadedAt: Date.now() };
    } catch (error) {
      this.config = { loading: false, error: error.message, loadedAt: null };
    } finally {
      await this.refresh();
    }
  }

  async login() {
    if (this.supervisor.running('openbao-login')) return { ok: true };
    const item = this.supervisor.start('openbao-login', {
      command: 'bash',
      args: ['scripts/openbao.sh', 'login'],
      cwd: this.apiDir,
      env: { ...process.env },
    });
    item.child.once('exit', (code) => {
      if (code === 0) this.loadConfig();
    });
    this.publish();
    return { ok: true };
  }

  // ---- polling ----

  refreshSoon() {
    clearTimeout(this.soon);
    this.soon = setTimeout(() => this.refresh(), 150);
  }

  // One read at a time. A call during a read waits for a fresh one that starts after it, so
  // the state shown after an action never comes from before it.
  refresh() {
    if (this.reading) {
      this.queued =
        this.queued ||
        this.reading.then(() => {
          this.queued = null;
          return this.refresh();
        });
      return this.queued;
    }
    this.reading = this.read().finally(() => {
      this.reading = null;
    });
    return this.reading;
  }

  async read() {
    try {
      [this.ports, this.table] = await Promise.all([listeners(), processTable()]);
      const [tunnelInfo, mac] = await Promise.all([this.computeTunnel(), this.plan ? tunnel.macStatus(this.plan) : null]);
      Object.assign(this, { tunnelInfo, mac, recorders: this.capture.discover() });
      this.publish();
    } catch (error) {
      this.notice(`could not read the state: ${error.message}`, 'error');
    }
  }

  publish() {
    const snapshot = this.snapshot();
    this.noteChanges(snapshot.services);
    const json = JSON.stringify(snapshot);
    if (json !== this.lastJson) {
      this.lastJson = json;
      this.emit('state', snapshot);
    }
  }

  async computeTunnel() {
    if (!this.plan) return { status: 'unknown', managed: false, message: 'Waiting for the devx config.' };
    const managed = this.supervisor.running('tunnel');
    const item = this.supervisor.get('tunnel');
    const ok = `dev-gateway-tunnel ok ${this.plan.signature}`;
    const { direct, public: viaPort } = await tunnel.health(this.plan);
    if (viaPort === ok) return { status: 'running', managed, message: managed ? null : 'Started outside go-local (dev-gateway.sh).' };
    if (direct === ok) {
      return { status: 'degraded', managed, message: 'Port 80 does not reach the proxy: the port-80 forwarder is missing. Set up your Mac again.' };
    }
    if ((direct ?? '').startsWith('dev-gateway-tunnel ok')) {
      return {
        status: 'other',
        managed,
        message: 'Another tunnel with a different setup is running, probably from an older dev-gateway.sh. Stop it, then start the tunnel here.',
      };
    }
    if (managed) return { status: 'starting', managed, message: null };
    if (item?.exit && !item.exit.expected) return { status: 'failed', managed, message: 'The tunnel stopped by itself. Its log (Logs, tunnel) says why.' };
    return { status: 'stopped', managed, message: null };
  }

  // A service that comes up, crashes or stops by itself is told in the terminal and the feed.
  noteChanges(services) {
    for (const service of services) {
      const before = this.lastStatuses.get(service.name);
      if (before === service.status) continue;
      this.lastStatuses.set(service.name, service.status);
      if (service.status === 'running' && before) {
        this.notice(`${c.bold(service.name)} is up on ${c.link(`127.0.0.1:${service.port}`)}`, 'ok');
      } else if (service.status === 'crashed') {
        const why = [service.exitText, service.lastLine].filter(Boolean).join(': ');
        this.notice(`${c.bold(service.name)} stopped by itself${why ? ` (${why})` : ''}. Restart it on the page.`, 'error');
      } else if (service.excluded && service.status === 'external') {
        this.notice(`${c.bold(service.name)} (yours) is up on ${c.link(`127.0.0.1:${service.port}`)}`, 'ok');
      } else if (service.excluded && service.status === 'stopped' && before === 'external') {
        this.notice(`${c.bold(service.name)} (yours) stopped. Start it again with: ${service.ownCommand}`, 'wait');
      } else if (service.status === 'external' && before !== undefined) {
        this.notice(`${c.bold(service.name)}'s port ${service.port} is used by a process started outside go-local`, 'wait');
      }
    }
  }

  // ---- services ----

  status(name, port) {
    const item = this.supervisor.get(name);
    const managed = Boolean(item?.child);
    const owners = this.ports.get(port) ?? [];
    const tree = managed ? descendants(this.table, item.pid) : null;
    const ours = tree && owners.find((owner) => tree.has(owner.pid));
    const foreign = owners.find((owner) => !tree || !tree.has(owner.pid));
    let status = 'stopped';
    if (managed) status = ours ? 'running' : 'starting';
    else if (foreign) status = 'external';
    else if (item?.exit && !item.exit.expected) status = 'crashed';
    return { managed, status, owner: !managed && foreign ? { pid: foreign.pid, command: foreign.command } : null, item };
  }

  snapshot() {
    const kindOf = (name) => (name === 'gateway' ? 'gateway' : this.subgraphNames.has(name) ? 'subgraph' : 'worker');
    const recordingNow = new Set(this.recorders.filter((entry) => entry.live).map((entry) => entry.service));
    const services = this.runNames
      .map((name) => this.services.find((service) => service.name === name))
      .filter(Boolean)
      .map(({ name, port }) => {
        const { managed, status, owner, item } = this.status(name, port);
        const lastLine =
          status === 'crashed'
            ? [...(item?.logs ?? [])].reverse().find((entry) => entry.stream !== 'go-local' && entry.line.trim())?.line ?? null
            : null;
        return {
          name,
          port,
          kind: kindOf(name),
          status,
          managed,
          owner,
          records: this.records(name),
          recording: recordingNow.has(name) && (managed ? Boolean(item.recorder) : this.excludeNames.has(name)),
          excluded: this.excludeNames.has(name),
          ownCommand: this.excludeNames.has(name) ? this.ownCommand(name) : null,
          debug: this.debugNames.has(name),
          inspector: managed ? item.inspector ?? null : null,
          command: managed ? item.command ?? null : null,
          exitText: status === 'crashed' ? exitText(item.exit) : null,
          lastLine,
        };
      });
    const plan = this.plan;
    const fromDevx = [...this.subgraphNames].filter((name) => !this.runNames.includes(name)).sort();
    return {
      apiDir: this.apiDir,
      port: this.port,
      openbao: this.openbao,
      config: this.config,
      phase: this.phase,
      mac: this.mac,
      plan: plan && {
        httpHosts: plan.httpHosts.length,
        storeHosts: new Set(plan.stores.filter((store) => !tunnel.isIp(store.host)).map((store) => store.host)).size,
        stores: plan.stores.length,
        skipped: plan.skipped,
      },
      tunnel: this.tunnelInfo,
      recorder: {
        dir: this.capture.dir,
        recordsGateway: this.records('gateway'),
        services: this.recorders.map(({ service, live }) => ({ service, live })),
      },
      services,
      fromDevx,
      busy: this.busy,
      logIds: [...new Set([...this.runNames, 'tunnel', ...this.supervisor.items.keys()])],
    };
  }

  async withBusy(id, label, action) {
    if (this.busy[id]) throw new Error(`${id} is already ${this.busy[id]}.`);
    this.busy = { ...this.busy, [id]: label };
    this.publish();
    try {
      return await action();
    } finally {
      const { [id]: _, ...rest } = this.busy;
      this.busy = rest;
      await this.refresh();
    }
  }

  // The command for a service you start yourself (--exclude): yarn start:debug with go-local's
  // two preloads, so it gets go-local's port and NODE_ENV, and is recorded, without a .env.
  ownCommand(name) {
    const preloads = [DEFAULTS_PRELOAD, ...(this.records(name) ? [CAPTURE_PRELOAD] : [])];
    return `NODE_OPTIONS='${preloads.map((file) => `--require "${file}"`).join(' ')}' yarn start:debug ${name}`;
  }

  // Restart one service of this run (also brings back one that crashed).
  async restartService(name) {
    if (!this.runNames.includes(name)) throw new Error(`${name} is not part of this run. Start go-local with it: go-local ${name}`);
    if (this.excludeNames.has(name)) throw new Error(`${name} is yours to start (--exclude). Restart it in your own terminal: ${this.ownCommand(name)}`);
    const service = this.services.find((candidate) => candidate.name === name);
    await this.withBusy(name, 'restarting', async () => {
      if (this.supervisor.running(name)) await this.stopService(name);
      else if (this.status(name, service.port).status === 'external') {
        throw new Error(`${name} was started outside go-local. Restart it where you started it.`);
      }
      await this.ensureTunnel();
      await this.startService(name);
    });
    return { ok: true };
  }

  async stopService(name) {
    if (!this.supervisor.running(name)) return;
    this.notice(`stopping ${c.bold(name)}`, 'info');
    await this.supervisor.stop(name);
    // Wait until the port is free, so a restart can take it again.
    const port = this.services.find((candidate) => candidate.name === name)?.port;
    for (let i = 0; port && i < 40 && (await listeners()).has(port); i++) await delay(250);
  }

  async startService(name) {
    const service = this.services.find((candidate) => candidate.name === name);
    this.ports = await listeners();
    const owner = (this.ports.get(service.port) ?? [])[0];
    if (owner) throw new Error(`port ${service.port} is already used by ${owner.command} (pid ${owner.pid}).`);
    // go-local's defaults (ports, NODE_ENV) reach the app through a preload, since OpenBao's
    // values replace plain environment variables on the way; .env still wins over them. The
    // recorder is a preload too; both only act in the service's own process.
    const withRecorder = this.records(name);
    const preloads = [DEFAULTS_PRELOAD, ...(withRecorder ? [CAPTURE_PRELOAD] : [])];
    const env = {
      ...process.env,
      GO_LOCAL_DEFAULTS: JSON.stringify(defaults.environment()),
      GO_LOCAL_CAPTURE_DIR: CAPTURE_DIR,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, ...preloads.map((file) => `--require ${JSON.stringify(file)}`)].filter(Boolean).join(' '),
    };
    if (name === 'gateway') Object.assign(env, this.gatewayEnv(service.port));
    const recorderNote = withRecorder ? ', recording its requests' : '';
    let args = [START_SCRIPT, name];
    let inspector = null;
    if (this.debugNames.has(name)) {
      // What yarn start:debug runs, with a debugger port of its own (start:debug always takes
      // 9229, so two of them would clash). Nest turns --debug <port> into --inspect=<port>.
      inspector = await this.freeInspectorPort(name);
      args = ['with-secrets', '--service', name, 'nest', 'start', name, '--debug', String(inspector), '--watch'];
      this.notice(`starting ${c.bold(name)} with the debugger on ${c.link(`127.0.0.1:${inspector}`)} ${c.dim(`(as yarn start:debug${recorderNote})`)}`, 'info');
    } else {
      this.notice(`starting ${c.bold(name)} ${c.dim(`(yarn ${START_SCRIPT} ${name}${recorderNote})`)}`, 'info');
    }
    const item = this.supervisor.start(name, { command: 'yarn', args, cwd: this.apiDir, env });
    item.recorder = withRecorder;
    item.inspector = inspector;
  }

  // The recorder records every service of the run except the gateway (each client request passes
  // through it, which mostly adds noise), unless the run was started with --go-debug=gateway.
  records(name) {
    return name !== 'gateway' || this.goDebugExtra.has('gateway');
  }

  // 9229 upwards: the port this service had before if it is still free, else the first one no
  // process listens on and no other debug service of this run holds.
  async freeInspectorPort(name) {
    const ports = await listeners();
    const taken = new Set(
      [...this.debugNames]
        .filter((other) => other !== name && this.supervisor.running(other))
        .map((other) => this.supervisor.get(other).inspector),
    );
    const previous = this.supervisor.get(name)?.inspector;
    if (previous && !ports.has(previous) && !taken.has(previous)) return previous;
    for (let port = 9229; port < 9329; port++) if (!ports.has(port) && !taken.has(port)) return port;
    throw new Error('no free debugger port between 9229 and 9328.');
  }

  // The gateway's subgraph URLs: the subgraphs of this run at 127.0.0.1:<port>, every other
  // one as OpenBao has it (through the tunnel). Passed with the gateway's own
  // OVERRIDE_SERVICE_GATEWAY_<KEY> hook, which wins over .env for this run only.
  gatewayEnv(port) {
    if (!this.secret) throw new Error('The devx config is not loaded yet.');
    const local = this.runNames.filter((name) => this.subgraphNames.has(name));
    const portOf = (name) => this.services.find((service) => service.name === name)?.port;
    const env = { SERVICE_NAME: 'gateway', OVERRIDE_SERVICE_GATEWAY_GATEWAY_SERVICE_PORT: String(port) };
    for (const { key, url } of this.secret.urls) {
      let value = url;
      const name = project.localName(url);
      if (local.includes(name)) {
        const [scheme, rest] = url.split('://');
        const slash = rest.indexOf('/');
        value = `${scheme}://127.0.0.1:${portOf(name)}${slash >= 0 ? rest.slice(slash) : ''}`;
      }
      env[`OVERRIDE_SERVICE_GATEWAY_GATEWAY_SERVICE_${key}`] = value;
    }
    return env;
  }

  // ---- recorded requests ----

  // The page's lists: every service's recorded requests and console output.
  feed() {
    return this.capture.feed();
  }

  async clearRecorded() {
    await this.capture.api('POST', '/clear');
    this.notice('deleted the recorded requests and console output of every service');
    return { ok: true };
  }

  // ---- tunnel ----

  async ensureTunnel() {
    if (!this.plan) throw new Error(this.config.error || 'The devx config is not loaded yet.');
    for (let i = 0; i < 300 && this.busy.tunnel; i++) await delay(500); // someone else is starting it
    const info = await this.computeTunnel();
    if (info.status === 'running') return;
    await this.withBusy('tunnel', 'starting', () => this.startTunnel());
  }

  async startTunnel() {
    const info = await this.computeTunnel();
    if (info.status === 'running') return;
    if (info.status === 'other') throw new Error(info.message);
    if (this.supervisor.running('tunnel')) await this.supervisor.stop('tunnel');
    const mac = await tunnel.macStatus(this.plan);
    if (!mac.ready) throw new Error('Set up your Mac first (Tunnel tab). It needs your Mac password once per boot.');
    await tunnel.preflight();
    this.notice('starting the tunnel');
    const item = tunnel.start(this.supervisor, this.plan, { stateDir: STATE_DIR, storesFile: STORES_FILE });
    await tunnel.waitReady(this.supervisor, this.plan, item);
    this.notice('tunnel ready', 'ok');
  }

  async tunnelAction(action) {
    if (!this.plan) throw new Error(this.config.error || 'The devx config is not loaded yet.');
    const label = { start: 'starting', stop: 'stopping', restart: 'restarting' }[action];
    if (!label) throw new Error(`Unknown action ${action}.`);
    await this.withBusy('tunnel', label, async () => {
      if (action !== 'start') {
        if (this.supervisor.running('tunnel')) {
          this.notice('stopping the tunnel');
          await this.supervisor.stop('tunnel');
        } else if (['running', 'degraded', 'other'].includes((await this.computeTunnel()).status)) {
          throw new Error('This tunnel was started outside go-local (dev-gateway.sh). Stop it there.');
        }
      }
      if (action !== 'stop') await this.startTunnel();
    });
    return { ok: true };
  }

  async setupMac({ removeConflicts } = {}) {
    if (!this.plan) throw new Error(this.config.error || 'The devx config is not loaded yet.');
    await this.withBusy('mac', 'setting up', async () => {
      const status = await tunnel.macStatus(this.plan);
      await tunnel.setupMac(this.plan, status, { removeConflicts: Boolean(removeConflicts), forwarderLog: path.join(STATE_DIR, 'forwarder.log') });
    });
    return { ok: true };
  }

  // Every data store of the plan, also while the tunnel is stopped, with its variables and how
  // to point them at a local instance through .env.
  async stores() {
    if (!this.plan) return null;
    const envFile = path.join(this.apiDir, '.env');
    const live = await tunnel.getStores(this.plan);
    return {
      tunnel: Boolean(live),
      envFile,
      stores: describeStores({
        plan: this.plan,
        secret: this.secret,
        usage: this.storeUsage ?? {},
        env: project.readEnvFile(envFile),
        live,
        disconnected: readJson(STORES_FILE, {}).disconnected ?? [],
      }),
    };
  }

  async setStore(target, connected) {
    if (!this.plan) throw new Error('The devx config is not loaded yet.');
    if (typeof target !== 'string' || !target) throw new Error('No data store given.');
    await tunnel.setStores(this.plan, target, Boolean(connected));
    return this.stores();
  }

  async check() {
    if (!this.plan) throw new Error(this.config.error || 'The devx config is not loaded yet.');
    return tunnel.check(this.plan, this.secret);
  }

  // ---- shutting down ----

  async shutdown() {
    this.stopping = true;
    clearInterval(this.timer);
    const services = this.supervisor.runningIds().filter((id) => !['tunnel', 'openbao-login'].includes(id));
    await Promise.all(services.map((id) => this.supervisor.stop(id)));
    await Promise.all(['tunnel', 'openbao-login'].map((id) => this.supervisor.stop(id)));
  }

  killAllNow() {
    clearInterval(this.timer);
    this.supervisor.killAllNow();
  }

  logBacklog(id) {
    return this.supervisor.get(id)?.logs ?? [];
  }
}

module.exports = { App };
