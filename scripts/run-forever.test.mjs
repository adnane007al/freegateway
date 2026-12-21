import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import {
  DEFAULT_SERVER_ENTRY,
  createSupervisor,
  installSignalHandlers,
  nextRestartDelayMs,
  readSupervisorConfig,
} from './run-forever.mjs';

class FakeChild extends EventEmitter {
  constructor() {
    super();
    this.kills = [];
  }
  kill(signal) {
    this.kills.push(signal);
    return true;
  }
}

function makeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    now: () => now,
    setTimeout(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    advance(ms) {
      now += ms;
      let fired = true;
      while (fired) {
        fired = false;
        for (const [id, timer] of [...timers.entries()].sort((a, b) => a[1].at - b[1].at)) {
          if (timer.at <= now) {
            timers.delete(id);
            timer.fn();
            fired = true;
            break;
          }
        }
      }
    },
    pending: () => timers.size,
  };
}

function makeFakeSpawn() {
  const spawned = [];
  const calls = [];
  const spawn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const child = new FakeChild();
    spawned.push(child);
    return child;
  };
  return { spawn, spawned, calls };
}

test('readSupervisorConfig uses defaults and resolves the entry', () => {
  const config = readSupervisorConfig({});
  assert.equal(config.entry, DEFAULT_SERVER_ENTRY);
  assert.equal(config.baseDelayMs, 1000);
  assert.equal(config.maxDelayMs, 30000);
  assert.equal(config.healthyResetMs, 60000);
  assert.equal(config.maxRestarts, 0);
  assert.equal(config.shutdownGraceMs, 10000);
});

test('readSupervisorConfig honors env overrides and ignores invalid values', () => {
  const config = readSupervisorConfig({
    FREEGATEWAY_SERVER_ENTRY: 'dist/custom.js',
    FREEGATEWAY_RESTART_BASE_MS: '250',
    FREEGATEWAY_RESTART_MAX_MS: '5000',
    FREEGATEWAY_RESTART_HEALTHY_MS: '120000',
    FREEGATEWAY_RESTART_MAX: '3',
    FREEGATEWAY_SHUTDOWN_GRACE_MS: '1500',
  });
  assert.equal(config.entry, path.resolve('dist/custom.js'));
  assert.equal(config.baseDelayMs, 250);
  assert.equal(config.maxDelayMs, 5000);
  assert.equal(config.healthyResetMs, 120000);
  assert.equal(config.maxRestarts, 3);
  assert.equal(config.shutdownGraceMs, 1500);

  const invalid = readSupervisorConfig({
    FREEGATEWAY_RESTART_BASE_MS: 'abc',
    FREEGATEWAY_RESTART_MAX_MS: '-5',
    FREEGATEWAY_RESTART_MAX: '-1',
  });
  assert.equal(invalid.baseDelayMs, 1000);
  assert.equal(invalid.maxDelayMs, 30000);
  assert.equal(invalid.maxRestarts, 0);

  // maxDelay never drops below baseDelay.
  const clamped = readSupervisorConfig({ FREEGATEWAY_RESTART_BASE_MS: '5000', FREEGATEWAY_RESTART_MAX_MS: '1000' });
  assert.equal(clamped.maxDelayMs, 5000);
});

test('nextRestartDelayMs doubles from the base delay and caps at max', () => {
  assert.equal(nextRestartDelayMs(1, 1000, 30000), 1000);
  assert.equal(nextRestartDelayMs(2, 1000, 30000), 2000);
  assert.equal(nextRestartDelayMs(3, 1000, 30000), 4000);
  assert.equal(nextRestartDelayMs(6, 1000, 30000), 30000);
  assert.equal(nextRestartDelayMs(100, 1000, 30000), 30000);
  assert.equal(nextRestartDelayMs(0, 1000, 30000), 1000);
});

test('supervisor spawns the server and restarts it with backoff after exit', () => {
  const clock = makeClock();
  const { spawn, spawned, calls } = makeFakeSpawn();
  const exit = [];
  const logs = [];
  const supervisor = createSupervisor({
    config: { entry: '/srv/server/dist/index.js', baseDelayMs: 100, maxDelayMs: 400, healthyResetMs: 10000 },
    env: { PATH: '/bin' },
    nodeExecPath: '/usr/bin/node',
    spawn,
    exit: (code) => exit.push(code),
    log: (msg) => logs.push(msg),
    error: (msg) => logs.push(msg),
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].cmd, '/usr/bin/node');
  assert.deepEqual(calls[0].args, ['/srv/server/dist/index.js']);
  assert.equal(calls[0].opts.stdio, 'inherit');
  assert.equal(calls[0].opts.env.FREEGATEWAY_SUPERVISED, '1');
  assert.equal(calls[0].opts.env.PATH, '/bin');

  // First crash: 100ms delay.
  spawned[0].emit('exit', 1, null);
  assert.equal(supervisor.child, null);
  assert.equal(clock.pending(), 1);
  clock.advance(99);
  assert.equal(spawned.length, 1);
  clock.advance(1);
  assert.equal(spawned.length, 2);
  assert.equal(supervisor.child, spawned[1]);

  // Second crash: 200ms delay.
  spawned[1].emit('exit', 1, null);
  clock.advance(100);
  assert.equal(spawned.length, 2);
  clock.advance(100);
  assert.equal(spawned.length, 3);

  // Third crash: 400ms delay.
  spawned[2].emit('exit', null, 'SIGSEGV');
  clock.advance(399);
  assert.equal(spawned.length, 3);
  clock.advance(1);
  assert.equal(spawned.length, 4);

  // Fourth crash: still capped at 400ms.
  spawned[3].emit('exit', 1, null);
  clock.advance(400);
  assert.equal(spawned.length, 5);
  assert.equal(supervisor.restarts, 4);
  assert.equal(exit.length, 0);
  assert.ok(logs.some((line) => line.includes('restarting in 400ms')));
});

test('supervisor resets the backoff after the child stayed up long enough', () => {
  const clock = makeClock();
  const { spawn, spawned } = makeFakeSpawn();
  const supervisor = createSupervisor({
    config: { entry: '/entry.js', baseDelayMs: 100, maxDelayMs: 10000, healthyResetMs: 500 },
    spawn,
    exit: () => {},
    log: () => {},
    error: () => {},
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  spawned[0].emit('exit', 1, null); // immediate crash → 100ms
  clock.advance(100);
  assert.equal(spawned.length, 2);
  spawned[1].emit('exit', 1, null); // immediate crash → 200ms
  clock.advance(200);
  assert.equal(spawned.length, 3);

  // Child #3 stays up 600ms (≥ healthyResetMs) before dying → back to 100ms.
  clock.advance(600);
  spawned[2].emit('exit', 1, null);
  clock.advance(100);
  assert.equal(spawned.length, 4);
});

test('supervisor gives up after FREEGATEWAY_RESTART_MAX restarts', () => {
  const clock = makeClock();
  const { spawn, spawned } = makeFakeSpawn();
  const exit = [];
  const supervisor = createSupervisor({
    config: { entry: '/entry.js', baseDelayMs: 10, maxDelayMs: 40, healthyResetMs: 1000, maxRestarts: 1 },
    spawn,
    exit: (code) => exit.push(code),
    log: () => {},
    error: () => {},
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  spawned[0].emit('exit', 1, null);
  clock.advance(10);
  assert.equal(spawned.length, 2);
  assert.equal(supervisor.restarts, 1);

  spawned[1].emit('exit', 1, null);
  assert.deepEqual(exit, [1]);
  assert.equal(clock.pending(), 0);
  assert.equal(spawned.length, 2);
});

test('supervisor treats a spawn error as a crash and retries', () => {
  const clock = makeClock();
  const { spawn, spawned } = makeFakeSpawn();
  let errorLogged = '';
  const supervisor = createSupervisor({
    config: { entry: '/entry.js', baseDelayMs: 50, maxDelayMs: 100, healthyResetMs: 1000 },
    spawn,
    exit: () => {},
    log: (msg) => { errorLogged += `${msg}\n`; },
    error: (msg) => { errorLogged += `${msg}\n`; },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  spawned[0].emit('error', new Error('ENOENT'));
  assert.match(errorLogged, /failed to run server/);
  // A late 'exit' after 'error' must not schedule a second restart.
  spawned[0].emit('exit', 1, null);
  assert.equal(clock.pending(), 1);
  clock.advance(50);
  assert.equal(spawned.length, 2);

  // A synchronous throw from spawn is contained the same way.
  errorLogged = '';
  const throwing = createSupervisor({
    config: { entry: '/entry.js', baseDelayMs: 50, maxDelayMs: 100, healthyResetMs: 1000 },
    spawn: () => { throw new Error('EACCES'); },
    exit: () => {},
    log: (msg) => { errorLogged += `${msg}\n`; },
    error: (msg) => { errorLogged += `${msg}\n`; },
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });
  throwing.start();
  assert.match(errorLogged, /failed to spawn server/);
  assert.equal(clock.pending(), 1);
});

test('stop() forwards the signal, does not restart, and force-kills after the grace window', () => {
  const clock = makeClock();
  const { spawn, spawned } = makeFakeSpawn();
  const exit = [];
  const supervisor = createSupervisor({
    config: { entry: '/entry.js', shutdownGraceMs: 500 },
    spawn,
    exit: (code) => exit.push(code),
    log: () => {},
    error: () => {},
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  const child = spawned[0];
  supervisor.stop('SIGINT');
  assert.deepEqual(child.kills, ['SIGINT']);
  assert.equal(supervisor.stopping, true);

  // Graceful exit before the grace timer fires: no SIGKILL, supervisor exits 0.
  child.emit('exit', 0, null);
  assert.deepEqual(exit, [0]);
  assert.equal(clock.pending(), 0);

  // A wedged child is force-killed once the grace window elapses.
  const clock2 = makeClock();
  const fake2 = makeFakeSpawn();
  const exit2 = [];
  const supervisor2 = createSupervisor({
    config: { entry: '/entry.js', shutdownGraceMs: 500 },
    spawn: fake2.spawn,
    exit: (code) => exit2.push(code),
    log: () => {},
    error: () => {},
    now: clock2.now,
    setTimeout: clock2.setTimeout,
    clearTimeout: clock2.clearTimeout,
  });
  supervisor2.start();
  supervisor2.stop('SIGTERM');
  assert.deepEqual(fake2.spawned[0].kills, ['SIGTERM']);
  clock2.advance(500);
  assert.deepEqual(fake2.spawned[0].kills, ['SIGTERM', 'SIGKILL']);
  fake2.spawned[0].emit('exit', null, 'SIGKILL');
  assert.deepEqual(exit2, [0]);
});

test('stop() while waiting to restart cancels the pending restart and exits 0', () => {
  const clock = makeClock();
  const { spawn, spawned } = makeFakeSpawn();
  const exit = [];
  const supervisor = createSupervisor({
    config: { entry: '/entry.js', baseDelayMs: 100 },
    spawn,
    exit: (code) => exit.push(code),
    log: () => {},
    error: () => {},
    now: clock.now,
    setTimeout: clock.setTimeout,
    clearTimeout: clock.clearTimeout,
  });

  supervisor.start();
  spawned[0].emit('exit', 1, null);
  assert.equal(clock.pending(), 1);
  supervisor.stop('SIGTERM');
  assert.equal(clock.pending(), 0);
  clock.advance(1000);
  assert.equal(spawned.length, 1);
  assert.deepEqual(exit, [0]);
});

test('installSignalHandlers wires SIGINT/SIGTERM to stop() and tolerates unsupported signals', () => {
  const handlers = new Map();
  const processRef = {
    on(signal, fn) {
      if (signal === 'SIGBREAK') throw new Error('unsupported');
      handlers.set(signal, fn);
    },
  };
  const stops = [];
  installSignalHandlers({ stop: (signal) => stops.push(signal) }, processRef);
  assert.ok(handlers.has('SIGINT'));
  assert.ok(handlers.has('SIGTERM'));
  handlers.get('SIGINT')();
  handlers.get('SIGTERM')();
  assert.deepEqual(stops, ['SIGINT', 'SIGTERM']);
});

test('real child process is respawned until the restart limit is reached', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'freegateway-supervisor-'));
  t.after(() => rm(dir, { force: true, recursive: true }));
  const logFile = path.join(dir, 'runs.log');
  const entry = path.join(dir, 'crash.mjs');
  await writeFile(
    entry,
    "import { appendFileSync } from 'node:fs';\n" +
    "appendFileSync(process.env.FREEGATEWAY_TEST_LOG, 'run\\n');\n" +
    'process.exit(3);\n',
  );

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('supervisor test timed out')), 10000);
    const supervisor = createSupervisor({
      config: { entry, baseDelayMs: 20, maxDelayMs: 40, healthyResetMs: 1000, maxRestarts: 2 },
      env: { ...process.env, FREEGATEWAY_TEST_LOG: logFile },
      log: () => {},
      error: () => {},
      exit: (code) => {
        clearTimeout(timer);
        resolve(code);
      },
    });
    supervisor.start();
  });

  assert.equal(exitCode, 1);
  const runs = (await readFile(logFile, 'utf8')).trim().split(/\r?\n/);
  assert.equal(runs.length, 3); // initial run + 2 restarts
  await delay(1);
});
