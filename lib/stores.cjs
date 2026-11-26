'use strict';
// The data stores for the Tunnel page: for each one, the OpenBao variables that point at it, which
// services use them, whether gowish-api-v2's .env already points them elsewhere, and the .env lines
// that would use a local instance instead. Every app reads .env over OpenBao, so a line there wins.
// Nothing here shows a credential: OpenBao gives only names, hosts, ports, schemes and database
// names (lib/openbao.cjs), and of a .env value only its host and port are shown.
const { execFile } = require('node:child_process');

const LOCAL_PORT = { postgres: 5432, redis: 6379, kafka: 9092 };
const KIND_LABEL = { postgres: 'Postgres', redis: 'Redis', kafka: 'Kafka', other: 'data store' };

function kindOf(variable) {
  const scheme = variable.scheme ?? '';
  if (/^postgres/.test(scheme) || /ALLOY|_SQL_|PSQL|POSTGRES/.test(variable.key)) return 'postgres';
  if (/^rediss?$/.test(scheme) || /REDIS/.test(variable.key)) return 'redis';
  if (/KAFKA/.test(variable.key)) return 'kafka';
  if ([5432, 6432].includes(variable.port)) return 'postgres';
  if ([6379, 6378].includes(variable.port)) return 'redis';
  if ([9092, 9094].includes(variable.port)) return 'kafka';
  return 'other';
}

// The .env lines for a local instance: same variable, same database, this Mac's default port.
function exampleOf(variable, kind) {
  const port = LOCAL_PORT[kind] ?? variable.port;
  if (variable.portKey) return [[variable.key, 'localhost'], [variable.portKey, String(port)]];
  if (kind === 'postgres' && variable.scheme) {
    return [[variable.key, `${variable.scheme}://postgres:postgres@localhost:${port}${variable.path ?? '/postgres'}`]];
  }
  // A local Redis usually has no TLS, so rediss:// becomes redis://.
  if (kind === 'redis' && variable.scheme) return [[variable.key, `redis://localhost:${port}${variable.path ?? ''}`]];
  if (variable.scheme) return [[variable.key, `${variable.scheme}://localhost:${port}${variable.path ?? ''}`]];
  return [[variable.key, `localhost:${port}`]];
}

// Where .env sends this variable, as host:port only (never the rest of the value).
function overrideOf(variable, env) {
  if (!(variable.key in env)) return null;
  const value = env[variable.key].trim();
  if (variable.portKey) return { address: `${value}:${env[variable.portKey] ?? variable.port}` };
  const first = value.split(',')[0].trim();
  const match = /^(?:[a-z][a-z0-9+.-]*:\/\/)?(?:[^@/]*@)?(\[[^\]]+\]|[^/:?,\s]+)(?::(\d+))?/i.exec(first);
  if (!match || !match[1]) return { address: 'set' };
  return { address: match[2] ? `${match[1]}:${match[2]}` : match[1] };
}

// Which apps use which of the given variables, from their source (tests left out). One git grep.
function usageOf(apiDir, keys) {
  return new Promise((resolve) => {
    if (!keys.length) return resolve({});
    const args = ['grep', '-o', '-w', '-F', ...keys.flatMap((key) => ['-e', key]), '--', 'apps/*/src/*', ':!*.test.ts', ':!*.spec.ts', ':!*test-fixtures*'];
    execFile('git', args, { cwd: apiDir, maxBuffer: 16 * 1024 * 1024, timeout: 15000 }, (error, stdout) => {
      const usage = {};
      if (error && !stdout) return resolve(usage); // no match, or not a git checkout
      for (const line of stdout.split('\n')) {
        const match = /^apps\/([^/]+)\/[^:]*:([A-Z0-9_]+)$/.exec(line);
        if (!match) continue;
        (usage[match[2]] ??= new Set()).add(match[1]);
      }
      resolve(Object.fromEntries(Object.entries(usage).map(([key, apps]) => [key, [...apps].sort()])));
    });
  });
}

// live: the tunnel's own view (connections, connected), when it runs. disconnected: the stores
// kept disconnected, for when it does not.
function describeStores({ plan, secret, usage, env, live, disconnected }) {
  const liveByTarget = new Map((live?.stores ?? []).map((store) => [store.target, store]));
  const seen = new Set();
  const stores = [];
  for (const store of plan.stores) {
    if (seen.has(store.target)) continue;
    seen.add(store.target);
    const variables = (secret.storeVars ?? [])
      .filter((variable) => variable.host === store.host && variable.port === store.port)
      .map((variable) => {
        const kind = kindOf(variable);
        return {
          key: variable.key,
          portKey: variable.portKey,
          database: variable.path && variable.path !== '/' ? variable.path.slice(1) : null,
          tls: variable.scheme === 'rediss',
          kind,
          usedBy: [...new Set([...(usage[variable.key] ?? []), ...(variable.portKey ? usage[variable.portKey] ?? [] : [])])].sort(),
          related: secret.related?.[variable.key] ?? [],
          example: exampleOf(variable, kind),
          override: overrideOf(variable, env),
        };
      });
    const kinds = [...new Set(variables.map((variable) => variable.kind))];
    const kind = kinds.length === 1 ? kinds[0] : variables.length ? 'other' : kindOf({ key: '', port: store.port });
    const state = liveByTarget.get(store.target);
    stores.push({
      target: store.target,
      local: state?.local ?? `${store.address}:${store.port}`,
      kind,
      kindLabel: KIND_LABEL[kind],
      connected: state ? state.connected : !disconnected.includes(store.target),
      open: state?.open ?? null,
      total: state?.total ?? null,
      refused: state?.refused ?? null,
      variables,
    });
  }
  return stores;
}

module.exports = { describeStores, usageOf };
