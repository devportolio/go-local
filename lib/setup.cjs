'use strict';
// go-local install / go-local uninstall.
//
// install: checks what go-local needs, lists what is missing, and installs it (after one "yes")
// with each tool's own installer, then sets up the Mac for the tunnel (one password dialog).
// What it installs is noted in installed.json.
// uninstall: removes go-local's setup on this Mac (the /etc/hosts block, loopback addresses and
// port-80 forwarder it shares with dev-gateway, its state, the go-local command) and offers to
// remove, one by one, only the packages go-local install put there. Tools you had before
// (bao, envconsul, gcloud…) are what yarn run-gateway and the rest of gowish-api-v2 use.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const { spawnSync } = require('node:child_process');
const c = require('./colors.cjs');
const project = require('./project.cjs');
const openbao = require('./openbao.cjs');
const tunnel = require('./tunnel.cjs');

const TOOL_DIR = path.join(__dirname, '..');
const STATE_HOME = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state');
const STATE_DIR = path.join(STATE_HOME, 'go-local');
const SHARED_STATE_DIR = path.join(STATE_HOME, 'dev-gateway'); // disconnected data stores
const MANIFEST = path.join(STATE_DIR, 'installed.json');
const KUBE_CONTEXT = 'gke_gowish-devx_europe-west1_api-eu';
const BAO_ADDR = process.env.BAO_ADDR || 'https://openbao.dev.gwos.dev';
const HOSTS_BEGIN = '# >>> dev-gateway tunnel (managed by dev-gateway.sh; changes here are overwritten)';
const HOSTS_END = '# <<< dev-gateway tunnel';

// ---- small helpers ------------------------------------------------------------------

const say = (text) => console.log(`${c.dim('go-local')} ${text}`);
const has = (command) => spawnSync('sh', ['-c', `command -v ${command}`], { encoding: 'utf8' }).status === 0;

function output(command, args, options = {}) {
  const result = spawnSync(command, args, { encoding: 'utf8', ...options });
  return result.status === 0 ? result.stdout.trim() : null;
}

// Runs where you can see it (and answer it); `shown` replaces the command line when it holds a token.
function runLoud(command, args, { shown, ...options } = {}) {
  console.log(c.dim(`  $ ${shown ?? [command, ...args].join(' ')}`));
  return spawnSync(command, args, { stdio: 'inherit', ...options }).status === 0;
}

async function ask(question, defaultYes) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = await new Promise((resolve) => rl.question(`${question} ${c.dim(defaultYes ? '[Y/n]' : '[y/N]')} `, resolve));
  rl.close();
  const text = answer.trim().toLowerCase();
  return text ? text.startsWith('y') : defaultYes;
}

function readManifest() {
  try {
    return JSON.parse(fs.readFileSync(MANIFEST, 'utf8')).items ?? [];
  } catch {
    return [];
  }
}

function remember(item) {
  const items = readManifest().filter((entry) => entry.id !== item.id);
  items.push({ ...item, at: new Date().toISOString() });
  fs.mkdirSync(STATE_DIR, { recursive: true });
  fs.writeFileSync(MANIFEST, `${JSON.stringify({ items }, null, 2)}\n`);
}

const npmRoot = () => output('npm', ['root', '-g']);

const PACKAGE = '@gowish/go-local';

// The go-local command on PATH runs this copy: installed from Artifact Registry
// (npm install -g @gowish/go-local) or linked from a checkout (npm link).
function commandIsThisCopy() {
  const found = output('sh', ['-c', 'command -v go-local']);
  if (!found) return false;
  try {
    return fs.realpathSync(found) === fs.realpathSync(path.join(TOOL_DIR, 'bin', 'go-local.cjs'));
  } catch {
    return false;
  }
}

// go-local's global npm packages: @gowish/go-local, and plain "go-local" (the name an npm link
// had before the package got its scope). Links count even when their folder is gone.
function globalPackages() {
  const root = npmRoot();
  if (!root) return [];
  return [PACKAGE, 'go-local'].filter((name) => {
    try {
      fs.lstatSync(path.join(root, name));
      return true;
    } catch {
      return false;
    }
  });
}

// ---- the Mac setup ------------------------------------------------------------------
// What "Set up" on go-local's page does, in one macOS password dialog: the tunnel's loopback
// addresses, its block in /etc/hosts and the port-80 forwarder. It needs the devx addresses,
// read from OpenBao in the gowish-api-v2 folder (this one, or ~/gowish/gowish-api-v2). macOS
// forgets the addresses and the forwarder when it restarts; go-local install puts them back.

const DEFAULT_API_DIR = path.join(os.homedir(), 'gowish', 'gowish-api-v2');
const mac = { apiDir: null, plan: null, status: null, problem: null };

async function readMac() {
  mac.apiDir = project.findApiDir(process.cwd()) ?? project.findApiDir(DEFAULT_API_DIR);
  if (!mac.apiDir) {
    mac.problem = 'needs your gowish-api-v2 folder: run go-local install from it';
    return false;
  }
  if (!has('bao') || !has('envconsul')) {
    mac.problem = 'once the OpenBao CLI and envconsul are installed';
    return false;
  }
  if (!(await openbao.checkLogin()).ok) {
    mac.problem = 'once you are logged in to OpenBao';
    return false;
  }
  if (!mac.plan) {
    console.log(c.dim(`  reading the devx addresses from OpenBao (${mac.apiDir})…`));
    try {
      mac.plan = await tunnel.makePlan(await openbao.readSecret(mac.apiDir));
    } catch (error) {
      mac.problem = `could not read the devx addresses: ${error.message}`;
      return false;
    }
  }
  mac.status = await tunnel.macStatus(mac.plan);
  mac.problem = null;
  return mac.status.ready && !mac.status.conflicts.length;
}

// What the password dialog will do, as far as it is known yet.
function macHow() {
  if (!mac.status) {
    return [`one macOS password dialog for the tunnel's loopback addresses, /etc/hosts block and port-80 forwarder (${mac.problem})`];
  }
  const { plan, status } = mac;
  const lines = ['one macOS password dialog, which:'];
  if (status.missingAddresses.length) {
    const shown = status.missingAddresses.slice(0, 3).join(', ') + (status.missingAddresses.length > 3 ? ', …' : '');
    lines.push(`  adds ${status.missingAddresses.length} loopback address(es) on lo0 (${shown})`);
  }
  if (!status.hostsCurrent) {
    const stores = new Set(plan.stores.filter((store) => !tunnel.isIp(store.host)).map((store) => store.host)).size;
    lines.push(`  writes the "dev-gateway tunnel" block in /etc/hosts (${plan.httpHosts.length} HTTP hostnames, ${stores} data stores)`);
  }
  for (const conflict of status.conflicts) {
    lines.push(`  removes /etc/hosts line ${conflict.line} (${conflict.address} ${conflict.host}): it sends a tunnel hostname elsewhere`);
  }
  if (!status.forwarder.running && plan.httpPorts.some((port) => port < 1024)) {
    lines.push('  starts the port-80 forwarder (tunnel/low-port-forward.js; it gives up root once it listens)');
  }
  return lines;
}

async function setUpMac() {
  if (!mac.status && !(await readMac()) && !mac.status) {
    say(c.red(`the Mac setup can run ${mac.problem}.`));
    return false;
  }
  if (mac.status.ready && !mac.status.conflicts.length) return true;
  for (const line of macHow()) console.log(c.dim(`  ${line}`));
  console.log(c.dim('  (the macOS password dialog opens now)'));
  try {
    await tunnel.setupMac(mac.plan, mac.status, { removeConflicts: true, forwarderLog: path.join(STATE_DIR, 'forwarder.log') });
    return true;
  } catch (error) {
    say(c.red(error.message));
    return false;
  }
}

// ---- install ------------------------------------------------------------------------

// In order: later steps rely on earlier ones (kubectl on gcloud, the context on the login…).
// check() is true when the piece is there; install() returns true on success; record is what
// uninstall may offer to remove later (null: nothing to remove, like a login).
const STEPS = [
  {
    id: 'brew',
    how: "not installed for you: see https://brew.sh",
    label: 'Homebrew',
    check: () => has('brew'),
    manual: 'Install Homebrew first (https://brew.sh), then run go-local install again.',
  },
  {
    id: 'mirrord',
    how: "brew install metalbear-co/mirrord/mirrord",
    label: 'mirrord',
    needs: ['brew'],
    check: () => has('mirrord'),
    install: () => runLoud('brew', ['install', 'metalbear-co/mirrord/mirrord']),
    record: { kind: 'brew', name: 'mirrord' },
  },
  {
    id: 'bao',
    how: "brew install openbao",
    label: 'OpenBao CLI (bao)',
    needs: ['brew'],
    check: () => has('bao'),
    install: () => runLoud('brew', ['install', 'openbao']),
    record: { kind: 'brew', name: 'openbao' },
  },
  {
    id: 'envconsul',
    how: "brew tap hashicorp/tap && brew install hashicorp/tap/envconsul",
    label: 'envconsul',
    needs: ['brew'],
    check: () => has('envconsul'),
    install: () => runLoud('brew', ['tap', 'hashicorp/tap']) && runLoud('brew', ['install', 'hashicorp/tap/envconsul']),
    record: { kind: 'brew', name: 'hashicorp/tap/envconsul' },
  },
  {
    id: 'gcloud',
    how: "brew install --cask google-cloud-sdk",
    label: 'Google Cloud CLI (gcloud)',
    needs: ['brew'],
    check: () => has('gcloud'),
    install: () => runLoud('brew', ['install', '--cask', 'google-cloud-sdk']),
    record: { kind: 'brew-cask', name: 'google-cloud-sdk' },
  },
  {
    id: 'kubectl',
    how: "gcloud components install kubectl",
    label: 'kubectl',
    needs: ['gcloud'],
    check: () => has('kubectl'),
    install: () => runLoud('gcloud', ['components', 'install', 'kubectl', '--quiet']),
    record: { kind: 'gcloud-component', name: 'kubectl' },
  },
  {
    id: 'gke-auth',
    how: "gcloud components install gke-gcloud-auth-plugin",
    label: 'GKE login plugin (gke-gcloud-auth-plugin)',
    needs: ['gcloud'],
    check: () => has('gke-gcloud-auth-plugin'),
    install: () => runLoud('gcloud', ['components', 'install', 'gke-gcloud-auth-plugin', '--quiet']),
    record: { kind: 'gcloud-component', name: 'gke-gcloud-auth-plugin' },
  },
  {
    id: 'gcloud-login',
    how: "gcloud auth login (opens your browser)",
    label: 'gcloud login',
    needs: ['gcloud'],
    check: () => Boolean(output('gcloud', ['auth', 'list', '--filter=status:ACTIVE', '--format=value(account)'])),
    install: () => runLoud('gcloud', ['auth', 'login']),
    record: null,
  },
  {
    id: 'kube-context',
    how: "gcloud container clusters get-credentials api-eu --region europe-west1 --project gowish-devx",
    label: 'devx kube context',
    needs: ['kubectl', 'gke-auth', 'gcloud-login'],
    check: () => (output('kubectl', ['config', 'get-contexts', '-o', 'name']) ?? '').split('\n').includes(KUBE_CONTEXT),
    install: () =>
      runLoud('gcloud', ['container', 'clusters', 'get-credentials', 'api-eu', '--region', 'europe-west1', '--project', 'gowish-devx']),
    record: { kind: 'kube-context', name: KUBE_CONTEXT },
  },
  {
    id: 'yarn',
    how: "npm install -g yarn",
    label: 'yarn',
    check: () => has('yarn'),
    install: () => runLoud('npm', ['install', '-g', 'yarn']),
    record: { kind: 'npm-global', name: 'yarn' },
  },
  {
    id: 'bao-login',
    how: "bao login -method=oidc (opens your browser, like yarn secrets:login)",
    label: 'OpenBao login',
    needs: ['bao'],
    check: () => spawnSync('bao', ['token', 'lookup'], { env: { ...process.env, BAO_ADDR }, stdio: 'ignore' }).status === 0,
    install: () => runLoud('bao', ['login', '-method=oidc', '-no-print'], { env: { ...process.env, BAO_ADDR } }),
    record: null,
  },
  {
    id: 'go-local',
    how: "npm link (in this go-local folder)",
    label: 'go-local command',
    check: () => commandIsThisCopy(),
    install: () => runLoud('npm', ['link'], { cwd: TOOL_DIR }),
    record: null, // uninstall removes the go-local command however it got there
  },
  {
    id: 'mac-setup',
    how: macHow,
    label: 'Mac setup for the tunnel',
    missing: 'not set up: needed again after each restart',
    needs: ['bao', 'envconsul', 'bao-login'],
    check: readMac,
    install: setUpMac,
    record: null, // uninstall removes it
  },
];

async function install() {
  if (process.platform !== 'darwin') {
    say(c.red('go-local runs on macOS only.'));
    return 1;
  }
  console.log('');
  say('checking what go-local needs…');
  const state = new Map();
  // What is there, and for what is missing, exactly what install will run.
  for (const step of STEPS) {
    const ok = Boolean(await step.check());
    state.set(step.id, ok);
    if (ok) {
      console.log(`  ${c.green('✓')} ${step.label}`);
    } else {
      console.log(`  ${c.yellow('✗')} ${step.label} ${c.dim(`(${step.missing ?? 'missing'})`)}`);
      const how = typeof step.how === 'function' ? step.how() : [step.how];
      how.forEach((line, index) => console.log(`      ${index ? ' ' : c.dim('→')} ${c.cyan(line)}`));
    }
  }
  const missing = STEPS.filter((step) => !state.get(step.id));
  if (!missing.length) {
    console.log('');
    say(c.green('everything is in place. Start it from your gowish-api-v2 folder, e.g. go-local wishlists'));
    say(c.dim('After your Mac restarts, run go-local install again for the Mac setup (or click Set up on go-local\'s page).'));
    return 0;
  }
  const manual = missing.filter((step) => step.manual);
  if (manual.length) {
    for (const step of manual) say(c.yellow(step.manual));
    return 1;
  }
  console.log('');
  if (!process.stdin.isTTY) {
    say(c.red('run go-local install in a terminal: it asks before installing, and some steps open your browser.'));
    return 1;
  }
  if (!(await ask(`Install or set up the ${missing.length} missing item(s)?`, true))) {
    say('nothing changed.');
    return 0;
  }
  const failed = [];
  for (const step of missing) {
    const blocked = (step.needs ?? []).filter((id) => !state.get(id));
    if (blocked.length) {
      failed.push(`${step.label} (needs ${blocked.map((id) => STEPS.find((s) => s.id === id).label).join(', ')})`);
      continue;
    }
    console.log('');
    say(`${c.bold(step.label)}…`);
    const ok = (await step.install()) && (await step.check());
    state.set(step.id, ok);
    if (ok) {
      if (step.record) remember({ id: step.id, ...step.record });
      say(c.green(`${step.label}: done`));
    } else {
      failed.push(step.label);
      say(c.red(`${step.label}: did not work (the output above says why)`));
    }
  }
  console.log('');
  if (failed.length) {
    say(c.red(`not done: ${failed.join(', ')}. Fix what the output says, then run go-local install again.`));
    return 1;
  }
  say(c.green('everything is in place. Start it from your gowish-api-v2 folder, e.g. go-local wishlists'));
  say(c.dim('After your Mac restarts, run go-local install again for the Mac setup (or click Set up on go-local\'s page).'));
  return 0;
}

// ---- uninstall ----------------------------------------------------------------------

// A node process running the go-local command (not install/uninstall). Only the program and its
// script count, so a shell or editor whose command line merely mentions go-local does not.
function goLocalRunning() {
  const table = output('ps', ['-axo', 'pid=,command=']) ?? '';
  return table
    .split('\n')
    // node (by name, as the command's own #!/usr/bin/env node starts it, or by path), then the
    // command itself: a script named go-local or go-local.cjs, not any file in a folder of that name.
    .map((line) => line.match(/^\s*(\d+)\s+((?:\S*[\\/])?node)\s+(\S*[\\/]go-local(?:\.cjs)?)(?=\s|$)(?:\s+(\S+))?/))
    .filter(Boolean)
    .some(([, pid, , , first]) => Number(pid) !== process.pid && first !== 'install' && first !== 'uninstall');
}

// Tunnel proxies (cluster-proxy.js) on this Mac: go-local's or dev-gateway's. One whose parent is
// gone (ppid 1) was left behind by a go-local or dev-gateway that ended abruptly; it still holds a
// mirrord agent pod in devx.
function tunnels() {
  return (output('ps', ['-axo', 'pid=,ppid=,command=']) ?? '')
    .split('\n')
    .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
    // The program is node and its script is a cluster-proxy.js (not a command line mentioning it).
    .filter((match) => match && /^\S*[\\/]?node \S*[\\/]cluster-proxy\.js 127\.0\.80\.1 /.test(match[3]))
    .map(([, pid, ppid, command]) => ({
      pid: Number(pid),
      leftover: Number(ppid) === 1,
      by: command.includes(`${path.sep}dev-gateway${path.sep}`) ? 'dev-gateway' : 'go-local',
    }));
}

function macSetup() {
  let hosts = '';
  try {
    hosts = fs.readFileSync('/etc/hosts', 'utf8');
  } catch {}
  const lo0 = output('ifconfig', ['lo0']) ?? '';
  // Only what the tunnel adds: 127.0.80.1, 127.0.81.x and the data stores' private IPs (no other
  // tool puts a non-127 address on lo0). kftray's 127.0.0.2 and up are left alone.
  const addresses = [...lo0.matchAll(/inet (\d+\.\d+\.\d+\.\d+) /g)]
    .map((match) => match[1])
    .filter((address) => address === '127.0.80.1' || address.startsWith('127.0.81.') || !address.startsWith('127.'));
  const forwarders = (output('pgrep', ['-f', 'low-port-forward\\.js']) ?? '').split('\n').filter(Boolean).map(Number);
  return { hosts, hostsBlock: hosts.includes(HOSTS_BEGIN), addresses, forwarders };
}

function withoutBlock(text) {
  const kept = [];
  let skip = false;
  for (const line of text.replace(/\n$/, '').split('\n')) {
    if (line === HOSTS_BEGIN) {
      skip = true;
      continue;
    }
    if (skip) {
      if (line === HOSTS_END) skip = false;
      continue;
    }
    kept.push(line);
  }
  return `${kept.join('\n')}\n`;
}

// mirrord: only the tunnel uses it (go-local and dev-gateway), unlike bao, envconsul or gcloud,
// so uninstall always removes it, however it was installed, with its files in ~/.mirrord.
const MIRRORD_HOME = path.join(os.homedir(), '.mirrord');

function mirrordInstall() {
  const viaBrew = has('brew') && spawnSync('brew', ['list', '--formula', 'mirrord'], { stdio: 'ignore' }).status === 0;
  const binary = viaBrew ? null : output('sh', ['-c', 'command -v mirrord']);
  return { viaBrew, binary, home: fs.existsSync(MIRRORD_HOME) };
}

function removeMirrord(found) {
  let ok = true;
  if (found.viaBrew) {
    ok = runLoud('brew', ['uninstall', 'mirrord']);
    // The tap too, unless something else still comes from it (brew then refuses, which is fine).
    if (ok) spawnSync('brew', ['untap', 'metalbear-co/mirrord'], { stdio: 'ignore' });
  } else if (found.binary) {
    try {
      fs.rmSync(found.binary);
      console.log(c.dim(`  $ rm ${found.binary}`));
    } catch {
      ok = runLoud('sudo', ['rm', found.binary]);
    }
  }
  if (found.home) {
    console.log(c.dim(`  $ rm -r ${MIRRORD_HOME.replace(os.homedir(), '~')}`));
    fs.rmSync(MIRRORD_HOME, { recursive: true, force: true });
  }
  return ok;
}

function removePackage(item) {
  switch (item.kind) {
    case 'brew':
      return runLoud('brew', ['uninstall', item.name]);
    case 'brew-cask':
      return runLoud('brew', ['uninstall', '--cask', item.name]);
    case 'gcloud-component':
      return runLoud('gcloud', ['components', 'remove', item.name, '--quiet']);
    case 'npm-global':
      return runLoud('npm', ['uninstall', '-g', item.name]);
    case 'kube-context':
      return (
        runLoud('kubectl', ['config', 'delete-context', item.name]) &&
        runLoud('kubectl', ['config', 'delete-cluster', item.name]) &&
        runLoud('kubectl', ['config', 'unset', `users.${item.name}`])
      );
    default:
      return false;
  }
}

async function uninstall() {
  if (goLocalRunning()) {
    say(c.red('go-local is running. Stop it (Ctrl-C in its terminal), then run go-local uninstall again.'));
    return 1;
  }
  // A running dev-gateway tunnel: removing the hosts block and addresses would cut everything
  // connected through it, so it is stopped first, where it was started.
  const running = tunnels();
  const attached = running.filter((tunnel) => !tunnel.leftover);
  if (attached.length) {
    say(c.red(`a tunnel is running (${attached.map((t) => `${t.by}, pid ${t.pid}`).join('; ')}). Stop it first (Ctrl-C where it runs), then run go-local uninstall again.`));
    return 1;
  }
  if (!process.stdin.isTTY) {
    say(c.red('run go-local uninstall in a terminal: it asks before removing anything.'));
    return 1;
  }
  const leftovers = running.filter((tunnel) => tunnel.leftover);
  const setup = macSetup();
  const manifest = readManifest();
  // mirrord is handled on its own below (always removed), so it is not asked about again.
  const packages = manifest.filter((item) => item.kind !== 'npm-link' && item.name !== 'mirrord');
  const mirrord = mirrordInstall();
  const link = globalPackages();
  const stateDirs = [STATE_DIR, SHARED_STATE_DIR].filter((dir) => fs.existsSync(dir));

  console.log('');
  say('this removes go-local\'s setup on this Mac:');
  const plan = [];
  if (leftovers.length) {
    plan.push(`the tunnel an earlier ${leftovers[0].by} left running (pid ${leftovers.map((t) => t.pid).join(', ')}), which ends its mirrord agent pod in devx`);
  }
  if (setup.hostsBlock) plan.push('the dev-gateway tunnel block in /etc/hosts (needs your password)');
  if (setup.addresses.length) plan.push(`loopback addresses ${setup.addresses.join(', ')} (needs your password)`);
  if (setup.forwarders.length) plan.push(`the port-80 forwarder (pid ${setup.forwarders.join(', ')})`);
  for (const dir of stateDirs) plan.push(`${dir.replace(os.homedir(), '~')} (settings, logs, disconnected data stores)`);
  if (link.length) plan.push(`the go-local command (npm: ${link.join(', ')})`);
  if (mirrord.viaBrew || mirrord.binary || mirrord.home) {
    const what = mirrord.viaBrew ? 'mirrord (Homebrew: metalbear-co/mirrord)' : mirrord.binary ? `mirrord (${mirrord.binary})` : 'mirrord';
    plan.push(`${what}${mirrord.home ? ' and its files in ~/.mirrord' : ''}; dev-gateway needs it too`);
  }
  for (const line of plan) console.log(`  ${c.yellow('−')} ${line}`);
  if (!plan.length) console.log(c.dim('  (nothing of it is left)'));
  console.log(c.dim('  dev-gateway uses the same tunnel setup, so it needs its Mac setup again afterwards.'));
  console.log(c.dim('  Nothing changes in devx: other people\'s tunnels and agent pods are their own.'));
  console.log('');
  if (packages.length) {
    say(`packages ${c.bold('go-local install')} put here; you are asked about each one:`);
    for (const item of packages) console.log(`  ${c.dim('?')} ${item.name} ${c.dim(`(${item.kind}, ${item.at.slice(0, 10)})`)}`);
  } else {
    say(c.dim('no other packages to remove: go-local install installed none of them, so bao, envconsul, gcloud and the rest stay.'));
  }
  console.log('');
  if (!plan.length && !packages.length && !leftovers.length) return 0;
  if (!(await ask('Go ahead?', false))) {
    say('nothing changed.');
    return 0;
  }

  // A leftover tunnel first: its mirrord agent pod in devx ends with it (its Job is removed a
  // second later).
  for (const tunnel of leftovers) {
    try {
      process.kill(tunnel.pid, 'SIGTERM');
      say(`stopped the leftover tunnel (pid ${tunnel.pid})`);
    } catch {}
  }

  // The Mac setup: one sudo password for the hosts file and the addresses.
  if (setup.hostsBlock || setup.addresses.length) {
    if (!runLoud('sudo', ['-v'], { shown: 'sudo -v   (your Mac password)' })) {
      say(c.red('no sudo: the hosts block and loopback addresses stay.'));
    } else {
      if (setup.hostsBlock) {
        const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'go-local-')), 'hosts');
        fs.writeFileSync(file, withoutBlock(setup.hosts));
        runLoud('sh', ['-c', `sudo tee /etc/hosts < "${file}" > /dev/null`], { shown: 'sudo tee /etc/hosts   (without the tunnel block)' });
        fs.rmSync(path.dirname(file), { recursive: true, force: true });
        runLoud('sudo', ['dscacheutil', '-flushcache']);
        spawnSync('sudo', ['killall', '-HUP', 'mDNSResponder'], { stdio: 'ignore' });
      }
      for (const address of setup.addresses) runLoud('sudo', ['ifconfig', 'lo0', '-alias', address]);
    }
  }
  for (const pid of setup.forwarders) {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      spawnSync('sudo', ['kill', String(pid)], { stdio: 'inherit' });
    }
  }

  // mirrord: part of the plan you said yes to. The tunnels using it are stopped by now.
  if (mirrord.viaBrew || mirrord.binary || mirrord.home) {
    say(removeMirrord(mirrord) ? c.green('mirrord: removed') : c.red('mirrord: not removed (the output above says why)'));
  }

  // Packages: only the ones go-local install put here, each asked separately (default: keep).
  for (const item of packages) {
    if (await ask(`Remove ${c.bold(item.name)}? Other tools may use it too.`, false)) {
      say(removePackage(item) ? c.green(`${item.name}: removed`) : c.red(`${item.name}: not removed (the output above says why)`));
    }
  }

  for (const dir of stateDirs) fs.rmSync(dir, { recursive: true, force: true });
  for (const name of link) runLoud('npm', ['rm', '-g', name]);
  console.log('');
  say(c.green(`go-local is uninstalled. To set it up again: npm install -g ${PACKAGE} (as its README shows), then go-local install`));
  return 0;
}

module.exports = { install, uninstall };
