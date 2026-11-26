'use strict';
// The gowish-api-v2 checkout go-local works on, and the services it can run there.
const fs = require('node:fs');
const path = require('node:path');

// The folder go-local is started in, or the nearest one above it that is a gowish-api-v2 checkout.
function findApiDir(start) {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, 'nest-cli.json')) && fs.existsSync(path.join(dir, 'scripts', 'openbao.sh'))) {
      return dir;
    }
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// KEY=value lines of a .env file. Enough of dotenv's rules for what go-local reads (ports).
function readEnvFile(file) {
  const values = {};
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return values;
  }
  for (const line of text.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/);
    if (!match) continue;
    let value = match[2].trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    else value = value.replace(/\s+#.*$/, '');
    values[match[1]] = value;
  }
  return values;
}

const { SERVICE_PORTS, portKey } = require('./defaults.cjs');

// The repository's Nest applications go-local can run, each with its local port: the one in
// .env (<NAME>_SERVICE_PORT) if set, else go-local's default. No .env file is needed.
function loadServices(apiDir) {
  const nest = JSON.parse(fs.readFileSync(path.join(apiDir, 'nest-cli.json'), 'utf8'));
  const env = readEnvFile(path.join(apiDir, '.env'));
  const services = [];
  for (const [name, app] of Object.entries(nest.projects ?? {})) {
    if (app.type !== 'application') continue;
    const port = Number(env[portKey(name)] ?? SERVICE_PORTS[name]);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
    services.push({ name, port });
  }
  return services.sort((a, b) => (a.name === 'gateway' ? -1 : b.name === 'gateway' ? 1 : a.name.localeCompare(b.name)));
}

// users.activation-service.svc.cluster.local -> users
function localName(url) {
  const host = url.split('://')[1]?.split('/')[0] ?? '';
  return host.split(':')[0].split('.')[0];
}

module.exports = { findApiDir, readEnvFile, loadServices, localName, portKey };
