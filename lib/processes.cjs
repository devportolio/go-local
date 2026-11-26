'use strict';
// The processes go-local runs: started with their output kept, stopped together with everything
// they started (yarn -> openbao.sh -> envconsul -> nest -> node, which envconsul puts in its own
// process group).
const { spawn, execFile, execFileSync } = require('node:child_process');
const { EventEmitter } = require('node:events');

const ANSI = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const MAX_LINES = 4000;
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// A command's output; never throws. code is 0 on success; error is 'not found' when it is missing.
function run(command, args, options = {}) {
  return new Promise((resolve) => {
    execFile(command, args, { maxBuffer: 16 * 1024 * 1024, timeout: 30000, ...options }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : 1) : 0,
        stdout: String(stdout ?? ''),
        stderr: String(stderr ?? ''),
        error: error?.code === 'ENOENT' ? 'not found' : null,
      });
    });
  });
}

async function processTable() {
  const { stdout } = await run('ps', ['-axo', 'pid=,ppid=,command=']);
  const table = [];
  for (const line of stdout.split('\n')) {
    const match = line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
    if (match) table.push({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] });
  }
  return table;
}

// The process and everything below it.
function descendants(table, root) {
  const children = new Map();
  for (const { pid, ppid } of table) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const found = new Set([root]);
  const queue = [root];
  while (queue.length) {
    for (const child of children.get(queue.pop()) ?? []) {
      if (!found.has(child)) {
        found.add(child);
        queue.push(child);
      }
    }
  }
  return found;
}

// Listening TCP sockets of this user's processes: port -> [{ pid, command, address }].
async function listeners() {
  const { stdout } = await run('lsof', ['-nP', '-iTCP', '-sTCP:LISTEN', '-Fpcn']);
  const byPort = new Map();
  let pid = 0;
  let command = '';
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    if (line[0] === 'p') pid = Number(value);
    else if (line[0] === 'c') command = value;
    else if (line[0] === 'n') {
      const colon = value.lastIndexOf(':');
      const port = Number(value.slice(colon + 1));
      if (!byPort.has(port)) byPort.set(port, []);
      byPort.get(port).push({ pid, command, address: value.slice(0, colon) });
    }
  }
  return byPort;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

function signalAll(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {}
  }
}

class Supervisor extends EventEmitter {
  constructor() {
    super();
    this.items = new Map();
  }

  item(id) {
    if (!this.items.has(id)) {
      this.items.set(id, { id, child: null, pid: null, logs: [], seq: 0, exit: null, startedAt: null, stopping: false });
    }
    return this.items.get(id);
  }

  get(id) {
    return this.items.get(id);
  }

  running(id) {
    return Boolean(this.items.get(id)?.child);
  }

  runningIds() {
    return [...this.items.values()].filter((item) => item.child).map((item) => item.id);
  }

  log(id, raw, stream) {
    const item = this.item(id);
    const entry = { n: ++item.seq, at: Date.now(), stream, line: String(raw).replace(ANSI, '') };
    item.logs.push(entry);
    if (item.logs.length > MAX_LINES) item.logs.splice(0, item.logs.length - MAX_LINES);
    this.emit('log', id, entry);
  }

  start(id, { command, args = [], cwd, env }) {
    const item = this.item(id);
    if (item.child) throw new Error(`${id} is already running.`);
    Object.assign(item, { exit: null, stopping: false, startedAt: Date.now(), command: [command, ...args].join(' ') });
    this.log(id, `$ ${item.command}`, 'go-local');
    // detached: its own process group, so Ctrl-C in go-local's terminal does not reach it
    // and go-local stops it in order instead.
    const child = spawn(command, args, { cwd, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    item.child = child;
    item.pid = child.pid ?? null;
    const pipe = (stream, name) => {
      let partial = '';
      stream.setEncoding('utf8');
      stream.on('data', (chunk) => {
        const lines = (partial + chunk).split(/\r?\n|\r/);
        partial = lines.pop();
        for (const line of lines) this.log(id, line, name);
      });
      stream.on('end', () => {
        if (partial) this.log(id, partial, name);
        partial = '';
      });
    };
    pipe(child.stdout, 'out');
    pipe(child.stderr, 'err');
    const finish = (code, signal) => {
      if (item.child !== child) return;
      item.child = null;
      item.exit = { code, signal, at: Date.now(), expected: item.stopping };
      this.log(id, item.stopping ? 'Stopped.' : `Exited by itself (${signal ?? `code ${code}`}).`, 'go-local');
      this.emit('change', id);
    };
    child.on('error', (error) => {
      this.log(id, `Could not start: ${error.message}`, 'go-local');
      if (!child.pid) finish(null, null);
    });
    child.on('exit', finish);
    this.emit('change', id);
    return item;
  }

  // SIGTERM to the whole tree, then SIGKILL to whatever is left after timeoutMs.
  async stop(id, timeoutMs = 10000) {
    const item = this.items.get(id);
    if (!item?.child) return false;
    item.stopping = true;
    const child = item.child;
    const exited =
      child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise((resolve) => child.once('exit', resolve));
    // Collected first: once the top process exits, its children are re-parented and lost.
    const tree = [...descendants(await processTable(), item.pid)];
    try {
      process.kill(-item.pid, 'SIGTERM');
    } catch {}
    signalAll(tree, 'SIGTERM');
    const ended = await Promise.race([exited.then(() => true), delay(timeoutMs).then(() => false)]);
    if (!ended) {
      try {
        process.kill(-item.pid, 'SIGKILL');
      } catch {}
      signalAll(tree, 'SIGKILL');
      await Promise.race([exited, delay(3000)]);
    }
    for (let i = 0; i < 20 && tree.some(isAlive); i++) await delay(150);
    signalAll(tree.filter(isAlive), 'SIGKILL');
    return true;
  }

  // Everything at once, no waiting: for a second Ctrl-C.
  killAllNow() {
    let table = [];
    try {
      table = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' })
        .split('\n')
        .map((line) => line.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/))
        .filter(Boolean)
        .map((match) => ({ pid: Number(match[1]), ppid: Number(match[2]), command: match[3] }));
    } catch {}
    for (const item of this.items.values()) {
      if (!item.child) continue;
      try {
        process.kill(-item.pid, 'SIGKILL');
      } catch {}
      signalAll(descendants(table, item.pid), 'SIGKILL');
    }
  }
}

module.exports = { Supervisor, run, processTable, descendants, listeners, isAlive, signalAll, delay };
