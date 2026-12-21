#!/usr/bin/env node
// Keep the FreeGateway API server running 24/7.
//
// The in-process failover loop already moves a request to the next model when
// a provider fails or stalls. This supervisor covers the layer beneath it: if
// the Node server process itself dies (uncaught bug, OOM kill, crash on boot,
// manual kill of the child), it is respawned automatically with an exponential
// backoff so a transient crash loop cannot spin the CPU.
//
// Usage:
//   npm run start:forever             # builds server/, then supervises it
//   node scripts/run-forever.mjs      # supervise an already-built server
//
// Environment knobs (all optional):
//   FREEGATEWAY_SERVER_ENTRY        entry script (default: server/dist/index.js)
//   FREEGATEWAY_RESTART_BASE_MS     first restart delay (default: 1000)
//   FREEGATEWAY_RESTART_MAX_MS      maximum restart delay (default: 30000)
//   FREEGATEWAY_RESTART_HEALTHY_MS  uptime after which the backoff resets (default: 60000)
//   FREEGATEWAY_RESTART_MAX         max consecutive restarts, 0 = unlimited (default: 0)
//   FREEGATEWAY_SHUTDOWN_GRACE_MS   wait before force-killing on stop (default: 10000)
//
// Works on Windows, macOS and Linux; forwards Ctrl+C / SIGTERM to the child and
// does NOT restart it when the supervisor itself is being stopped.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
export const DEFAULT_SERVER_ENTRY = path.join(REPO_ROOT, 'server', 'dist', 'index.js');

function intFromEnv(raw, fallback, { allowZero = false } = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 0) return fallback;
  if (n === 0 && !allowZero) return fallback;
  return n;
}

/** Read the supervisor configuration from an env object. Pure; exported for tests. */
export function readSupervisorConfig(env = process.env) {
  const rawEntry = env.FREEGATEWAY_SERVER_ENTRY?.trim();
  const baseDelayMs = intFromEnv(env.FREEGATEWAY_RESTART_BASE_MS, 1000);
  const maxDelayMs = Math.max(baseDelayMs, intFromEnv(env.FREEGATEWAY_RESTART_MAX_MS, 30000));
  return {
    entry: rawEntry ? path.resolve(rawEntry) : DEFAULT_SERVER_ENTRY,
    baseDelayMs,
    maxDelayMs,
    healthyResetMs: intFromEnv(env.FREEGATEWAY_RESTART_HEALTHY_MS, 60000),
    // 0 = unlimited restarts (the default for unattended 24/7 operation).
    maxRestarts: intFromEnv(env.FREEGATEWAY_RESTART_MAX, 0, { allowZero: true }),
    shutdownGraceMs: intFromEnv(env.FREEGATEWAY_SHUTDOWN_GRACE_MS, 10000),
  };
}

/** Exponential backoff for the Nth consecutive crash (1-based), capped at maxMs. */
export function nextRestartDelayMs(consecutiveFailures, baseMs, maxMs) {
  const exponent = Math.max(0, Math.min(consecutiveFailures - 1, 30));
  return Math.min(maxMs, baseMs * 2 ** exponent);
}

/**
 * Create a supervisor. Dependencies are injectable so the restart/backoff/stop
 * behavior can be unit-tested with a fake child process and fake timers.
 */
export function createSupervisor(options = {}) {
  const config = { ...readSupervisorConfig(options.env ?? process.env), ...(options.config ?? {}) };
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const spawnImpl = options.spawn ?? spawn;
  const env = options.env ?? process.env;
  const log = options.log ?? ((...args) => console.log(...args));
  const logError = options.error ?? ((...args) => console.error(...args));
  const exit = options.exit ?? ((code) => process.exit(code));
  const now = options.now ?? Date.now;
  const setTimer = options.setTimeout ?? setTimeout;
  const clearTimer = options.clearTimeout ?? clearTimeout;

  let child = null;
  let restartTimer = null;
  let graceTimer = null;
  let consecutiveFailures = 0;
  let restarts = 0;
  let stopping = false;

  function scheduleRestart(reason, livedMs) {
    if (stopping) return;
    if (livedMs >= config.healthyResetMs) consecutiveFailures = 0;
    consecutiveFailures += 1;

    if (config.maxRestarts > 0 && restarts >= config.maxRestarts) {
      logError(`[supervisor] ${reason}; restart limit ${config.maxRestarts} reached — giving up`);
      exit(1);
      return;
    }

    const delay = nextRestartDelayMs(consecutiveFailures, config.baseDelayMs, config.maxDelayMs);
    restarts += 1;
    log(
      `[supervisor] ${reason} after ${(Math.max(0, livedMs) / 1000).toFixed(1)}s — ` +
      `restarting in ${delay}ms (restart #${restarts}${config.maxRestarts > 0 ? `/${config.maxRestarts}` : ''})`,
    );
    restartTimer = setTimer(() => {
      restartTimer = null;
      start();
    }, delay);
  }

  function start() {
    if (stopping) return;
    const spawnedAt = now();
    let proc;
    try {
      proc = spawnImpl(nodeExecPath, [config.entry], {
        stdio: 'inherit',
        env: { ...env, FREEGATEWAY_SUPERVISED: '1' },
      });
    } catch (err) {
      scheduleRestart(`failed to spawn server: ${err?.message ?? err}`, 0);
      return;
    }
    child = proc;

    let settled = false;
    const onGone = (reason) => {
      if (settled) return;
      settled = true;
      if (child === proc) child = null;
      if (graceTimer) {
        clearTimer(graceTimer);
        graceTimer = null;
      }
      if (stopping) {
        log('[supervisor] server stopped');
        exit(0);
        return;
      }
      scheduleRestart(reason, now() - spawnedAt);
    };

    proc.once('error', (err) => onGone(`failed to run server: ${err?.message ?? err}`));
    proc.once('exit', (code, signal) => {
      onGone(code !== null && code !== undefined ? `server exited with code ${code}` : `server killed by signal ${signal}`);
    });
  }

  function stop(signal = 'SIGTERM') {
    if (stopping) return;
    stopping = true;
    if (restartTimer) {
      clearTimer(restartTimer);
      restartTimer = null;
    }
    const proc = child;
    if (!proc) {
      exit(0);
      return;
    }
    log(`[supervisor] received ${signal} — stopping server`);
    try {
      proc.kill(signal);
    } catch (err) {
      logError(`[supervisor] failed to signal server: ${err?.message ?? err}`);
    }
    // If the server does not honor the graceful signal (wedged process), force
    // it after the grace window so a stop request can never hang forever.
    graceTimer = setTimer(() => {
      graceTimer = null;
      if (child !== proc) return;
      logError(`[supervisor] server still running after ${config.shutdownGraceMs}ms — force killing`);
      try {
        proc.kill('SIGKILL');
      } catch {
        /* already gone */
      }
    }, config.shutdownGraceMs);
    graceTimer?.unref?.();
  }

  return {
    start,
    stop,
    get child() { return child; },
    get restarts() { return restarts; },
    get stopping() { return stopping; },
  };
}

/** Attach OS signal handlers that stop the child and supervisor cleanly. */
export function installSignalHandlers(supervisor, processRef = process) {
  const handler = (signal) => () => supervisor.stop(signal);
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
    try {
      processRef.on(signal, handler(signal));
    } catch {
      // Signal not supported on this platform (e.g. SIGBREAK outside Windows).
    }
  }
}

function isMainModule() {
  if (!process.argv[1]) return false;
  try {
    return pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  const config = readSupervisorConfig(process.env);
  if (!existsSync(config.entry)) {
    console.error(
      `[supervisor] server entry not found at ${config.entry}\n` +
      '  Build it first with `npm run build:server` (or run `npm run start:forever`).',
    );
    process.exit(1);
  }
  console.log(`[supervisor] starting ${config.entry} (auto-restart on exit, Ctrl+C to stop)`);
  const supervisor = createSupervisor({ config, env: process.env });
  installSignalHandlers(supervisor);
  supervisor.start();
}
