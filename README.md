# go-local

Run gowish-api-v2 on your Mac against the **devx** cluster. The gateway and the services you
name run on your Mac; every other subgraph, and the data stores, come from devx through a tunnel.
One page shows the run as it happens: every request your services handle with its queries, HTTP
calls and console output, the services, the tunnel and the logs.

```bash
cd ~/gowish/gowish-api-v2
go-local wishlists search     # gateway + wishlists + search on this Mac
go-local wishlists            # gateway + wishlists
go-local search --debug=wishlists   # wishlists with the debugger, search as usual
go-local --exclude=wishlists  # wishlists is yours to start (yarn start:debug); go-local prints the command
go-local wishlists --go-debug=gateway   # record the gateway's requests too
go-local                      # the gateway only; every subgraph from devx
go-local --port=4800 search   # the page on another port (default 4700)
go-local --lan search         # the page on your network too, at http://<this Mac's IP>:4700
```

![go-local's Requests page: the requests of a run with their queries, repeats, writes, HTTP calls and duration](docs/requests.png)

Separate the names with spaces (`wishlists|search` would pipe into a command called `search`).
Any app with a default port (below) or a `<NAME>_SERVICE_PORT` in `.env` can be named, workers too. go-local prints the
page's link; Cmd-click it. Ctrl-C stops go-local and everything it started.

**On your network.** By default only this Mac can open the page. With `--lan`, go-local prints
the page's address on your network under the local one (`On your network: http://192.168.…:4700`),
and other devices on that network can open it. Anyone on that network can then see the recorded
requests and use the page's buttons, so leave it off on networks you don't trust. The first time,
macOS may ask whether node may accept incoming connections: allow it.

The terminal output is coloured: the link in cyan, service names in bold, done in green, what
waits for you (Mac setup, OpenBao login) in yellow, errors in red. Colours are off when the output
is not a terminal, or with `NO_COLOR=1`.

**No `.env` needed.** OpenBao gives every service port 3000 and `NODE_ENV=development`, which is
right inside the cluster. go-local brings the local defaults: `NODE_ENV=local` and a port per
service (gateway 3010, users 3020, wishlists 3030 … product-reporting 3220, all in
`lib/defaults.cjs`). They reach each app through a small preload (`preload/defaults.cjs`) that
sets them after OpenBao and before the app reads its config; the app then loads
gowish-api-v2's `.env` on top. So `.env` is only for what you override on purpose, for example
`USERS_SERVICE_PORT=3999`, or `REDIS_HOST=redis://localhost:6379` to use a local Redis. Which
variables point at which data store (`CLOUD_SQL_CORE_PRIMARY`, `ALLOYDB_HOST` and `ALLOYDB_PORT`,
`KAFKA_BROKERS`…), and the lines to copy, are on the page under **Tunnel → Data stores**.
Started without go-local (plain `yarn start:dev`), the services still need those values in `.env`.

**Requests are recorded** for every service of the run except the gateway: each client request
passes through the gateway, so it mostly adds noise to the list. Add `--go-debug=gateway` to
record it too. The start-up output says which ones are recorded, and the page shows the gateway as
"off · --go-debug=gateway". The recorder is go-debug's, built into go-local (`capture/`): nothing
else to install, and it does not clash with a go-debug you run yourself (it keeps its own folder
and uses no fixed port). `console.log('godebug', value)` works as with go-debug.

**Debugger.** `--debug=wishlists` (or `--debug=wishlists,search`, or `--debug=gateway`) runs
those services as `yarn start:debug` does, and adds them to the run.
Each gets its own debugger port, from 9229 up (`yarn start:debug` always takes 9229, so two would
clash); go-local prints it when the service starts, and the page shows it. Attach VS Code,
WebStorm or `chrome://inspect` to `127.0.0.1:<port>`; in VS Code, gowish-api-v2's **Attach NestJS
WS** configuration attaches to 9229 and reattaches after each rebuild. OpenIDEA imports the same
configuration from `.vscode/launch.json` (it uses VS Code's JavaScript debugger), so it works
there too. A restart keeps the port.
Their requests are recorded as usual.

**Starting a service yourself.** `--exclude=wishlists` (or `--exclude=wishlists,search`) keeps
wishlists in the run (the gateway points at it on `127.0.0.1:3030`) but leaves starting it to you,
for example to run it in your own terminal or from your editor. go-local prints the command, and
the Services page shows it with a Copy button:

```bash
NODE_OPTIONS='--require "<go-local>/preload/defaults.cjs" --require "<go-local>/capture/register.cjs"' yarn start:debug wishlists
```

That is `yarn start:debug wishlists` with go-local's two preloads, so it gets go-local's port and
`NODE_ENV=local` and is recorded, with no `.env` (a plain `yarn start:debug wishlists` would take
OpenBao's port 3000). go-local starts the gateway once it answers, however long that takes. A
service can be in `--debug` or `--exclude`, not both, and the gateway is always go-local's.

## Preview

From a demo run (two services, made-up devx hosts).

**A request**: its queries, grouped. The products query ran 5 times (an N+1): unfolded, it shows
the code that built it, from the resolver down to the repository, and each call's values, with
**Copy** for the SQL with the values filled in.

![A request's Queries tab with a repeated statement unfolded](docs/request.png)

**Console**: `console.log('godebug', value)` from every service, unfolded to the value as it was at
the call, with the file, line and request it came from.

![The Console page with one entry unfolded](docs/console.png)

**Tunnel**: the Mac setup, the tunnel, and the data stores. Unfolded, a data store shows the
variables that point at it, which services use them, and the `.env` lines for a local instance.

![The Tunnel page with REDIS_HOST unfolded](docs/tunnel.png)

**Services**: what runs on this Mac, the exact command for each, the debugger port, and what is
recorded.

![The Services page](docs/services.png)

## What a run does

1. Reads the devx addresses from OpenBao. With an expired login it says so in the terminal and
   on the page ("Log in to OpenBao"), and carries on once you are logged in.
2. Starts the tunnel. If your Mac needs its once-per-boot setup (after a restart), it says so and
   carries on once you have run `go-local install` or clicked **Set up** on the page (one macOS
   password dialog).
3. Starts the services you named together, each with `yarn start:dev <name>` (with the
   debugger for `--debug`) and the recorder loaded (the gateway only with `--go-debug=gateway`).
   Services in `--exclude` are left to you: it prints the command to start them yourself.
4. Starts the gateway once their subgraphs answer (yours from `--exclude` too, however long that
   takes), with those subgraphs on `127.0.0.1:<port>` and every other one at its devx address. It
   reads their schemas from your Mac straight away.

## The page

Dark by default, light one click away. The bar at the top works on every page:

- **Filter**: words to look for, `-word` to leave one out (`/` jumps to it, Esc empties it). It
  filters what the page lists: requests, statements, console output, data stores, log lines.
- **Live / Paused**: stops the lists from updating while you read.
- **Clear** (⌘K): clears the screen. What was listed is hidden, not deleted ("Show them" brings it
  back); on the Logs page it clears the log view.

On the left: the pages, the services on this Mac (a red **rec** when recorded; click one for its
requests), services recorded in earlier runs, and the OpenBao, Mac and tunnel status. What go-local
itself does (starting things, a service up or crashed, the tunnel ready) is printed in its terminal.

Requests and console output have a coloured label. Green: answered requests. Orange: 4xx answers,
`console.warn`. Red: 5xx answers, `console.error`. Purple: other console output. Grey: requests
still waiting for an answer.

- **Requests** (the first page): the recorded requests as a table, newest first, updating as
  they come. Tick two to **compare** them (queries, distinct statements, repeats, DB time, HTTP
  calls, duration, and each statement's count). A request opens
  on its **Overview** (received, ran, responded), **Queries** (grouped or in the order they ran, with
  transactions, the code each was built in, and **Copy** with the parameter values filled in),
  **HTTP client** (each call with its payload, response and headers), **Console**, **Payload** (the
  GraphQL operation and variables) and **Headers**. One client operation that the gateway sent to
  several services shows as one request with its steps.
- **Console**: every `console.log('godebug', …)` (also `info`, `warn`, `error`, `debug`), with its
  service, the file and line, and the request it was made in.
- **Services**: the services of this run with their status, the exact command go-local runs for
  each (`$ yarn start:dev gateway`, or for `--debug` `$ yarn with-secrets --service wishlists nest
  start wishlists --debug 9229 --watch` with "debugger on 127.0.0.1:9229"), whether they are
  recorded, **Restart** (also brings back one that crashed) and **Logs**; the subgraphs that come
  from devx; and the recorder, with **Delete recorded requests**. A service from `--exclude` shows
  "Start it yourself" with its command and **Copy** until it answers, then "Running (yours)"; its
  logs and restarts stay in your own terminal. To run another service here, stop go-local and
  start it with that name.
- **Tunnel**: the Mac setup, the tunnel (stop, restart), the data stores, and a check that calls
  every subgraph and data store from your Mac. Each data store unfolds to show the OpenBao
  variables that point at it (with the database each one uses), which services use them (this
  run's highlighted), whether `.env` already sends them elsewhere, and the `.env` lines to use a
  local instance instead (**Copy**), with a button that restarts this run's services that use it.
  Disconnect a data store to make sure nothing uses the devx copy; that is kept until you connect
  it again.
- **Logs**: the live output of every process go-local started.

Every page has its own address (`/requests/wishlists-12`, `/console`, `/tunnel`…), so links can be
opened in a new tab and reloaded.

## Install

go-local is in the shared npm repository in Google Artifact Registry, next to go-debug
(`gowish-devx/npm-packages`, `europe-west1`). Your Google account needs read access to it, and you
need to be signed in to `gcloud`:

```bash
npm install -g @gowish/go-local \
  --@gowish:registry=https://europe-west1-npm.pkg.dev/gowish-devx/npm-packages/ \
  --//europe-west1-npm.pkg.dev/gowish-devx/npm-packages/:_authToken=$(gcloud auth print-access-token)

go-local install      # then: checks the rest, installs what is missing
```

Run the same `npm install` again to update to the newest version. From a checkout of this folder
instead, `node bin/go-local.cjs install` links the `go-local` command to it (`npm link`).

`go-local install` checks what go-local needs, lists what is there and what is missing, with the exact command
under each missing piece, asks once, then installs them with each tool's own installer (you see
each command and its output; logins open your browser), and last sets up your Mac for the tunnel:

| Piece | Installed with |
|---|---|
| Homebrew | not installed for you: see https://brew.sh |
| mirrord | `brew install metalbear-co/mirrord/mirrord` |
| OpenBao CLI (`bao`), envconsul | `brew install openbao`, `brew install hashicorp/tap/envconsul` (as gowish-api-v2's README) |
| gcloud, kubectl, GKE login plugin | `brew install --cask google-cloud-sdk`, `gcloud components install kubectl gke-gcloud-auth-plugin` |
| gcloud login, devx kube context | `gcloud auth login`, `gcloud container clusters get-credentials api-eu …` |
| yarn | `npm install -g yarn` |
| OpenBao login | `bao login -method=oidc` (as `yarn secrets:login`) |
| the `go-local` command | already there when installed from Artifact Registry; from a checkout, `npm link` in this folder |
| Mac setup for the tunnel | one macOS password dialog: the tunnel's loopback addresses, its `/etc/hosts` block (and the removal of lines there that send a tunnel hostname elsewhere, listed first) and the port-80 forwarder, as **Set up** on the page does |

The Mac setup needs the devx addresses, so it reads them from OpenBao in your gowish-api-v2
folder: the one you run `go-local install` from, or else `~/gowish/gowish-api-v2`. macOS forgets
the loopback addresses and the forwarder when it restarts: run `go-local install` again then (it
only redoes what is missing), or click **Set up** on go-local's page.

What it installs is noted in `~/.local/state/go-local/installed.json`. Nothing else is needed: go-local
itself has no npm dependencies. A global npm package belongs to the Node version you installed it
with; after switching Node versions (nvm), install it again with the new one.

## Release

Set the new version in `package.json`, then publish to Artifact Registry (a version number can be
published only once):

```bash
npm publish --//europe-west1-npm.pkg.dev/gowish-devx/npm-packages/:_authToken=$(gcloud auth print-access-token)
```

What gets published is in `package.json` under `files`; `npm pack --dry-run` lists it.

## Uninstall

```bash
go-local uninstall
```

Stop go-local first, and a dev-gateway tunnel if one runs (uninstall refuses while either does:
removing the setup would cut everything connected through it). It changes nothing in devx, so
other people's tunnels and agent pods carry on. It lists what it removes and asks before doing
anything, then shows each command as it runs:

- a tunnel an earlier go-local left running after ending abruptly, which also ends its mirrord
  agent pod in devx;

- the Mac setup: the `dev-gateway tunnel` block in `/etc/hosts`, the tunnel's loopback addresses
  (`127.0.80.1`, `127.0.81.x`, the data stores' private IPs; kftray's `127.0.0.2` and up stay)
  and the port-80 forwarder (one sudo password). dev-gateway uses the same setup;
- go-local's state (`~/.local/state/go-local`, with the recorded requests, and the
  disconnected-data-stores file);
- the `go-local` command;
- mirrord and its files in `~/.mirrord`, however it was installed (Homebrew, with its tap, or a
  binary): only the tunnel uses it, go-local's and dev-gateway's;
- other packages, only the ones `go-local install` put here, each asked separately (default:
  keep). Tools you had before (bao, envconsul, gcloud…) are never touched: `yarn run-gateway`
  and the rest of gowish-api-v2 use them too.

## How it works

- **Addresses** come from the gateway's OpenBao secret: the `GATEWAY_SERVICE_*_URL` subgraph
  URLs, every `<host>.devx.internal:<port>` and private `IP:port` (data stores), and other
  internal `http://` hosts. A filter inside the pipe keeps only hostnames and ports; no
  credential reaches go-local.
- **The tunnel** is the same one `tools/dev-gateway` builds (same `/etc/hosts` block,
  addresses, proxy and disconnected-stores file), so a tunnel started by either one works for
  both. `/etc/hosts` points HTTP hostnames at `127.0.80.1` and each data store at its own
  `127.0.81.N` (a private IP keeps its own address on lo0). `tunnel/low-port-forward.js` passes
  port 80 to `tunnel/cluster-proxy.js`, which runs under mirrord and reaches the real hosts
  inside devx.
- **The gateway** gets the run's subgraphs as `127.0.0.1:<port>` through its own
  `OVERRIDE_SERVICE_GATEWAY_<KEY>` hook. Nothing in gowish-api-v2 is changed.
- **The recorder** (`capture/register.cjs`, go-debug's) is a preload, like the defaults, and only
  acts in the service's own process (`dist/apps/<name>/main`), only with a local `NODE_ENV`. It
  records each incoming request, the Postgres statements it ran (pg, with where drizzle built them),
  its outgoing HTTP calls (http/https and fetch) and console calls marked `godebug`. Secrets in
  headers are hidden as they are recorded. Each service keeps its last 100 requests in
  `~/.local/state/go-local/capture/<name>.json` (so they survive watch-mode restarts) and answers
  on a port of its own on 127.0.0.1, announced in `capture/instances/`. go-local asks each one and
  combines the answers (`lib/capture.cjs`); a stopped service is read from its file.
- **Services** run as their own process groups. Stopping one stops everything it started
  (yarn, openbao.sh, envconsul, nest, node) and waits until its port is free. Ctrl-C stops them
  in order; a second Ctrl-C stops everything at once. If go-local still ends abruptly (a closed
  terminal tab), the next go-local stops the tunnel it left behind and starts
  its own.
- **Services you start yourself** (`--exclude`) get the same two preloads through the
  `NODE_OPTIONS` in the printed command; the defaults preload then uses go-local's built-in
  defaults (`lib/defaults.cjs`), so your own run matches go-local's. go-local never stops them.
- **The page** is served on 127.0.0.1 only; only the page itself can restart things or delete
  recordings. It loads nothing from the internet.

## Files

| Path | What |
|---|---|
| `bin/go-local.cjs` | the command |
| `lib/app.cjs` | the run, its state and actions |
| `lib/server.cjs` | the page and its API |
| `lib/capture.cjs` | combines what every recorded service answers |
| `lib/stores.cjs` | the data stores' variables, who uses them, `.env` overrides, local lines |
| `lib/tunnel.cjs` | Mac setup, tunnel, data stores, check |
| `lib/openbao.cjs` | reads the addresses from OpenBao |
| `lib/processes.cjs` | starting and stopping process trees |
| `lib/defaults.cjs` | the local defaults: a port per service, `NODE_ENV=local` |
| `lib/setup.cjs` | `go-local install` and `go-local uninstall` |
| `preload/defaults.cjs` | puts those defaults into each app, under `.env` |
| `capture/register.cjs` | the recorder, loaded into each recorded service |
| `capture/shared.cjs` | what a service answers about its recorded requests |
| `page.html` | the page |
| `tunnel/` | `cluster-proxy.js` and `low-port-forward.js` (from dev-gateway) |

Kept in `~/.local/state/go-local/`: `mirrord.json`, `forwarder.log` and `capture/` (the recorded
requests). Disconnected data stores: `~/.local/state/dev-gateway/disconnected.json`.

## Undo the Mac setup

`go-local uninstall` does it (see Uninstall). A reboot removes the loopback addresses and the
forwarder by itself; only the `/etc/hosts` block stays until then.
