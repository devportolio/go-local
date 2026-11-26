'use strict';
// Reads the gateway's OpenBao secret through gowish-api-v2's own scripts/openbao.sh. Every
// service's secret names the same hosts. The awk filter runs inside the pipe and prints only
// hostnames, ports and the GATEWAY_SERVICE_*_URL values, so no credential reaches go-local.
const { spawn, execFile } = require('node:child_process');

const BAO_ADDR = process.env.BAO_ADDR || 'https://openbao.dev.gwos.dev'; // as scripts/openbao.sh

// Prints, never a credential or any other part of a value:
//   U|<key after GATEWAY_SERVICE_>|<url>   each GATEWAY_SERVICE_*_URL
//   H|<host>                               an internal host in another http:// URL
//   T|<host>|<port>                        an internal host:port (port not 80 or 443), also
//                                          from a <X>_HOST + <X>_PORT pair (ALLOYDB_HOST)
//                                          or a private IP:port (rediss://10.252.x.x:6378)
//   V|<key>|<host>|<port>|<scheme>|<path>|<port key>
//                                          the variable that names a T target, with the URL's
//                                          scheme and path (a database name: letters, digits,
//                                          _ . / - only), and the <X>_PORT key of a pair
//   R|<key>|<other key>                    the other <X>_* names next to a <X>_HOST (its user,
//                                          password and database names; names only)
// For the tunnel (U, H and T) the same filter as dev-gateway.sh, so both build the same tunnel;
// V and R are go-local's, for the Tunnel page.
const FILTER = String.raw`
function pathOf(s) { return match(s, /^\/[A-Za-z0-9_.\/-]*/) ? substr(s, 1, RLENGTH) : "" }
/^[A-Z0-9_]+=/ {
  i = index($0, "="); key = substr($0, 1, i - 1); v = substr($0, i + 1)
  keys[key] = 1
  scheme = ""; if (match(v, /^[a-z][a-z0-9+.-]*:\/\//)) scheme = substr(v, 1, RLENGTH - 3)
  rest = v
  while (match(rest, /(^|[^0-9.])(10\.[0-9]+\.[0-9]+\.[0-9]+|172\.(1[6-9]|2[0-9]|3[01])\.[0-9]+\.[0-9]+|192\.168\.[0-9]+\.[0-9]+):[0-9]+/)) {
    hit = substr(rest, RSTART, RLENGTH); rest = substr(rest, RSTART + RLENGTH)
    sub(/^[^0-9]/, "", hit); c = index(hit, ":")
    print "T|" substr(hit, 1, c - 1) "|" substr(hit, c + 1)
    print "V|" key "|" substr(hit, 1, c - 1) "|" substr(hit, c + 1) "|" scheme "|" pathOf(rest) "|"
  }
  if (key ~ /^GATEWAY_SERVICE_[A-Z0-9_]+_URL$/) { print "U|" substr(key, 17) "|" v; next }
  if (key ~ /_PORT$/ && v ~ /^[0-9]+$/) port_of[substr(key, 1, length(key) - 5)] = v
  if (key ~ /_HOST$/ && v ~ /^[a-z0-9-]+(\.[a-z0-9-]+)*\.(devx\.internal|svc\.cluster\.local)$/) {
    bare_host[substr(key, 1, length(key) - 5)] = v; next
  }
  while (match(v, /[a-z0-9-]+(\.[a-z0-9-]+)*\.(devx\.internal|svc\.cluster\.local)(:[0-9]+)?/)) {
    before = substr(v, 1, RSTART - 1); hit = substr(v, RSTART, RLENGTH); v = substr(v, RSTART + RLENGTH)
    host = hit; port = ""
    if ((c = index(hit, ":")) > 0) { host = substr(hit, 1, c - 1); port = substr(hit, c + 1) }
    sub(/[^\/]*@$/, "", before)
    if (port == "" || port == "80") { if (before ~ /http:\/\/$/) print "H|" host }
    else if (port != "443") { print "T|" host "|" port; print "V|" key "|" host "|" port "|" scheme "|" pathOf(v) "|" }
  }
}
END {
  for (p in bare_host) if (p in port_of) {
    print "T|" bare_host[p] "|" port_of[p]
    print "V|" p "_HOST|" bare_host[p] "|" port_of[p] "|||" p "_PORT"
    for (k in keys) if (index(k, p "_") == 1 && k != p "_HOST" && k != p "_PORT") print "R|" p "_HOST|" k
  }
}
`;

// An expired login makes envconsul wait forever instead of failing, so this is checked first.
function checkLogin() {
  return new Promise((resolve) => {
    execFile('bao', ['token', 'lookup'], { env: { ...process.env, BAO_ADDR }, timeout: 15000 }, (error) => {
      if (error && error.code === 'ENOENT') {
        resolve({ ok: false, reason: 'The OpenBao CLI (bao) is not installed. See gowish-api-v2\'s README: OpenBao secrets.' });
      } else if (error) {
        resolve({ ok: false, reason: 'Your OpenBao login has expired.' });
      } else {
        resolve({ ok: true, reason: null });
      }
    });
  });
}

function readSecret(apiDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.OPENBAO_SKIP_SECRETS;
    // The filter goes in as $1, so it is not exported to the commands in the pipe.
    const child = spawn(
      'bash',
      // LC_ALL=C: the same order in every terminal. The order decides the /etc/hosts block and the
      // data stores' 127.0.81.N addresses, and a locale's order (en_US puts PRODUCT_ before PRODUCTS_,
      // C the other way round) would make a block written from one terminal look out of date in another.
      ['-c', 'set -o pipefail; bash scripts/openbao.sh run --service gateway env | awk "$1" | LC_ALL=C sort -u', 'go-local', FILTER],
      { cwd: apiDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr = (stderr + chunk).slice(-2000)));
    const timer = setTimeout(() => child.kill('SIGKILL'), 60000);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        const last = stderr.trim().split('\n').pop() || `exit code ${code}`;
        return reject(new Error(`Could not read the gateway's OpenBao secret: ${last}`));
      }
      const urls = [];
      const httpHosts = [];
      const tcpTargets = [];
      const storeVars = [];
      const related = {};
      const seen = new Set();
      for (const line of stdout.split('\n')) {
        if (!line) continue;
        const [kind, a, ...rest] = line.split('|');
        const b = rest.join('|');
        if (kind === 'U') urls.push({ key: a, url: b });
        else if (kind === 'H' && !httpHosts.includes(a)) httpHosts.push(a);
        else if (kind === 'T' && !seen.has(`${a}:${b}`)) {
          seen.add(`${a}:${b}`);
          tcpTargets.push({ host: a, port: Number(b) });
        } else if (kind === 'V') {
          const [host, port, scheme, pathPart, portKey] = rest;
          storeVars.push({ key: a, host, port: Number(port), scheme: scheme || null, path: pathPart || null, portKey: portKey || null });
        } else if (kind === 'R') {
          (related[a] ??= []).push(b);
        }
      }
      if (!urls.length) return reject(new Error("The gateway's OpenBao secret has no GATEWAY_SERVICE_*_URL values."));
      resolve({ urls, httpHosts, tcpTargets, storeVars, related });
    });
  });
}

module.exports = { checkLogin, readSecret, BAO_ADDR };
