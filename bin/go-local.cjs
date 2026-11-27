#!/usr/bin/env node
'use strict';
// go-local: run gowish-api-v2 on your Mac against devx. The gateway and the services you name
// run here; every other subgraph, and the data stores, come from devx through the tunnel.
//
//   cd ~/gowish/gowish-api-v2
//   go-local wishlists search     # gateway + wishlists + search here
//   go-local search --debug=wishlists   # wishlists with the debugger (yarn start:debug), search as usual
//   go-local --exclude=wishlists  # wishlists is yours to start; go-local prints the command
//   go-local                      # gateway here, every subgraph from devx
//   go-local --port=4800 search   # the page on another port (default 4700)
//   go-local --lan search         # the page on your network too (http://<this Mac's IP>:4700)
//
// The page shows the run, the tunnel, the logs, and every request the services handle with its
// queries, HTTP calls and console output. Ctrl-C stops go-local and everything it started.
const { findApiDir, loadServices } = require('../lib/project.cjs');

const USAGE = `Usage: go-local [--port=4700] [--lan] [--debug=service,...] [--exclude=service,...] [--go-debug=gateway] [service ...]
       go-local install     install or set up what go-local needs (asks first)
       go-local uninstall   remove go-local's setup from this Mac (asks first)
Run it from your gowish-api-v2 folder. The gateway and the services you name run on this Mac;
every other subgraph comes from devx. --debug runs those services with the debugger (as
yarn start:debug), each on its own port from 9229; they join the run, no need to name them twice.
--exclude: those services are part of the run, but you start them yourself in another terminal;
go-local prints the command (yarn start:debug with go-local's port and recorder) and starts the
gateway once they answer.
Every service of the run except the gateway has its requests recorded (queries, HTTP calls,
console.log('godebug', ...)); --go-debug=gateway records the gateway too.
--lan: the page answers on this Mac's network address too, so other devices on the network can
open it (anyone on that network can then use it). Without it, only this Mac can.
Ctrl-C stops go-local and everything it started.
Example: go-local search --debug=wishlists`;

const c = require('../lib/colors.cjs');
const fail = (text) => console.error(`${c.dim('go-local')} ${c.red(text)}`);

// go-local install / go-local uninstall: work from any folder, take nothing else.
const command = process.argv[2];
if (command === 'install' || command === 'uninstall') {
  if (process.argv.length > 3) {
    fail(`${command} takes no other arguments.`);
    process.exit(2);
  }
  require('../lib/setup.cjs')
    [command]()
    .then((code) => process.exit(code))
    .catch((error) => {
      fail(error.message);
      process.exit(1);
    });
  return;
}

let port = 4700;
let lan = false;
const names = [];
const debugNames = [];
const excludeNames = [];
const goDebugExtra = [];
for (const arg of process.argv.slice(2)) {
  if (arg === '--help' || arg === '-h') {
    console.log(USAGE);
    process.exit(0);
  } else if (/^--port=\d+$/.test(arg)) {
    port = Number(arg.slice('--port='.length));
  } else if (arg === '--lan') {
    lan = true;
  } else if (arg.startsWith('--debug=')) {
    const list = arg.slice('--debug='.length).split(',').filter(Boolean);
    if (!list.length) {
      fail('--debug needs service names, e.g. --debug=wishlists or --debug=wishlists,search');
      process.exit(2);
    }
    for (const name of list) if (!debugNames.includes(name)) debugNames.push(name);
  } else if (arg.startsWith('--exclude=')) {
    const list = arg.slice('--exclude='.length).split(',').filter(Boolean);
    if (!list.length) {
      fail('--exclude needs service names, e.g. --exclude=wishlists or --exclude=wishlists,search');
      process.exit(2);
    }
    for (const name of list) if (!excludeNames.includes(name)) excludeNames.push(name);
  } else if (arg.startsWith('--go-debug=')) {
    const list = arg.slice('--go-debug='.length).split(',').filter(Boolean);
    if (!list.length || list.some((name) => name !== 'gateway')) {
      fail('--go-debug only takes gateway (every other service of the run is recorded already): --go-debug=gateway');
      process.exit(2);
    }
    if (!goDebugExtra.includes('gateway')) goDebugExtra.push('gateway');
  } else if (arg.startsWith('-')) {
    fail(`unknown option ${arg} (see --help)`);
    process.exit(2);
  } else if (!names.includes(arg)) {
    names.push(arg);
  }
}

const apiDir = findApiDir(process.cwd());
if (!apiDir) {
  fail('run it from your gowish-api-v2 folder (no nest-cli.json and scripts/openbao.sh here or above).');
  process.exit(1);
}

if (excludeNames.includes('gateway')) {
  fail('go-local always runs the gateway itself (it points it at this run\'s services). Leave gateway out of --exclude.');
  process.exit(2);
}
const both = debugNames.filter((name) => excludeNames.includes(name));
if (both.length) {
  fail(`${both.join(', ')} is in both --debug and --exclude. Use --debug to have go-local run it with the debugger, or --exclude to start it yourself (with yarn start:debug).`);
  process.exit(2);
}
for (const name of [...debugNames, ...excludeNames]) if (!names.includes(name)) names.push(name); // they join the run

const available = loadServices(apiDir).map((service) => service.name).filter((name) => name !== 'gateway');
const unknown = names.filter((name) => name !== 'gateway' && !available.includes(name));
if (unknown.length) {
  const hint = unknown.some((name) => /[,|]/.test(name)) ? ' Separate the names with spaces: go-local wishlists search.' : '';
  fail(`there is no service ${unknown.join(', ')} go-local can run (it needs a default port or one in .env).${hint}`);
  console.error(`${c.dim('Services you can run here:')} ${available.join(' ')}`);
  process.exit(2);
}

const { App } = require('../lib/app.cjs');
const { createServer, lanAddresses } = require('../lib/server.cjs');
const app = new App({ apiDir, port, names, debugNames, excludeNames, goDebugExtra });
const server = createServer(app, { lan });
const url = `http://127.0.0.1:${port}`;

server.on('error', (error) => {
  if (error.code === 'EADDRINUSE') {
    fail(`port ${port} is in use. Is go-local already running? Open ${url}, or pick another port with --port=.`);
  } else {
    fail(error.message);
  }
  process.exit(1);
});

server.listen(port, lan ? '0.0.0.0' : '127.0.0.1', () => {
  const list = (items) => items.map((name) => c.bold(name)).join(', ');
  console.log('');
  console.log(`  ${c.green('go-local is running at')} ${c.link(url)}`);
  if (!lan) {
    console.log(c.dim('  On your network: add --lan to open the page there'));
  } else {
    const addresses = lanAddresses();
    if (!addresses.length) console.log(`  ${c.green('On your network:')} ${c.yellow('this Mac has no network address right now')}`);
    // Padded so the links line up under the one above.
    for (const ip of addresses) console.log(`  ${c.green('On your network:'.padEnd('go-local is running at'.length))} ${c.link(`http://${ip}:${port}`)}`);
  }
  console.log(`  On this Mac: ${list(app.runNames)}. ${c.dim('Every other subgraph comes from devx.')}`);
  if (debugNames.length) {
    console.log(`  With the debugger: ${list(debugNames)} ${c.dim('(ports from 9229; go-local prints each one when it starts)')}`);
  }
  const recorded = app.runNames.filter((name) => app.records(name));
  const note = goDebugExtra.includes('gateway') ? '' : c.dim(' (the gateway too: --go-debug=gateway)');
  console.log(`  Recording requests of: ${recorded.length ? list(recorded) : c.dim('nothing in this run')}${note}`);
  if (excludeNames.length) {
    console.log(`  Yours to start: ${list(excludeNames)}. ${c.dim('go-local starts the gateway once they answer. In another terminal, in this folder:')}`);
    for (const name of excludeNames) console.log(`    ${c.cyan(app.ownCommand(name))}`);
  }
  console.log(c.dim(`  Project: ${apiDir}`));
  console.log(c.dim('  Cmd-click the link to open it. Ctrl-C stops go-local and everything it started.'));
  console.log('');
  app.init().catch((error) => fail(error.message));
});

let stopping = false;
async function shutdown() {
  if (stopping) {
    // A second Ctrl-C: stop everything at once rather than leave it running.
    app.killAllNow();
    console.log(`${c.dim('go-local')} ${c.yellow('stopped everything at once.')}`);
    process.exit(1);
  }
  stopping = true;
  console.log(`\n${c.dim('go-local')} ${c.yellow('stopping what it started… (Ctrl-C again to stop everything at once)')}`);
  await app.shutdown().catch((error) => fail(error.message));
  console.log(`${c.dim('go-local')} ${c.green('stopped.')}`);
  process.exit(0);
}
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, shutdown);
