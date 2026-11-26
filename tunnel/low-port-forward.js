#!/usr/bin/env node
// low-port-forward — part of the dev-gateway tunnel. macOS lets only root listen on a
// port below 1024 of one address, so dev-gateway.sh starts this with sudo: it listens on
// <address>:<port> (80), drops root at once, and passes every connection on to
// <address>:<targetPort> (18080), where cluster-proxy.js listens. It keeps running until
// it is killed or the Mac restarts, whether the proxy is up or not.
//
//   sudo node low-port-forward.js <address> <port:targetPort,...>
//   node low-port-forward.js --detach <log file> <address> <port:targetPort,...>
//
// --detach (go-local's Mac setup, from the macOS password dialog): starts the forwarder again in
// a session of its own, writing to the log file, and returns at once. A forwarder started in the
// background of the dialog's shell would otherwise end with it (nohup cannot help there: it exits
// with "can't detach from console").
'use strict';
const net = require('node:net');

if (process.argv[2] === '--detach') {
  const { spawn } = require('node:child_process');
  const fs = require('node:fs');
  const [log, ...rest] = process.argv.slice(3);
  const out = fs.openSync(log, 'a');
  spawn(process.execPath, [__filename, ...rest], { detached: true, stdio: ['ignore', out, out] }).unref();
  process.exit(0);
}
// Not tied to a terminal or a dialog: a hangup is not a reason to stop.
process.on('SIGHUP', () => {});

const [address, portMap] = process.argv.slice(2);
if (!address || !portMap) {
  console.error('usage: sudo node low-port-forward.js <address> <port:targetPort,...>');
  process.exit(2);
}

function dropRoot() {
  if (process.getuid() !== 0) return;
  const uid = Number(process.env.SUDO_UID);
  const gid = Number(process.env.SUDO_GID);
  if (!uid || !gid || !process.env.SUDO_USER) {
    console.error('low-port-forward: run it with sudo from your own account (SUDO_UID is missing)');
    process.exit(1);
  }
  process.initgroups(process.env.SUDO_USER, gid);
  process.setgid(gid);
  process.setuid(uid);
}

const pairs = portMap.split(',').map((pair) => pair.split(':').map(Number));
let listening = 0;
for (const [port, targetPort] of pairs) {
  // allowHalfOpen: a client that stops sending can still receive the answer.
  const server = net.createServer({ allowHalfOpen: true }, (client) => {
    const upstream = net.connect({ port: targetPort, host: address, allowHalfOpen: true });
    client.pipe(upstream);
    upstream.pipe(client);
    const close = () => {
      client.destroy();
      upstream.destroy();
    };
    client.on('error', close);
    upstream.on('error', close);
  });
  server.on('error', (error) => {
    console.error(`low-port-forward: cannot listen on ${address}:${port}: ${error.message}`);
    process.exit(1);
  });
  server.listen(port, address, () => {
    if (++listening < pairs.length) return;
    dropRoot();
    for (const [p, t] of pairs) console.log(`low-port-forward: ${address}:${p} -> ${address}:${t} (uid ${process.getuid()})`);
  });
}
