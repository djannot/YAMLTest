'use strict';

/**
 * Attempt scope: what one test attempt started, so the runner can stop it.
 *
 * The runner caps each attempt at `timeout`, but a command an attempt spawned
 * does not stop when the attempt's promise loses the race: the shell (and every
 * process it started) keeps running and can still write files or send requests
 * while the next attempt, or the next test, runs. So each command is spawned in
 * its own process group (`detached: true` on POSIX), registered with the scope
 * of the attempt that started it, and on timeout the runner signals the whole
 * group: SIGTERM, then SIGKILL after a grace period.
 *
 * Only commands started inside a runner attempt are detached. A detached group
 * no longer receives the terminal's SIGINT, so whoever runs the attempts has to
 * stop them on interruption: the CLI does, and a program that calls runTests
 * can with stopRunningCommands(). A plain executeTest() call has no attempt to
 * time out, so its command stays in the caller's group and Ctrl-C reaches it.
 *
 * The scope also records the result of the last command test, so the CLI can
 * print the output of a passing test when asked to.
 */

const { AsyncLocalStorage } = require('async_hooks');

const isWin = process.platform === 'win32';
const store = new AsyncLocalStorage();

// Every tracked child that is still running, across all scopes: the CLI kills
// these when it is interrupted, since a detached group no longer receives the
// terminal's SIGINT.
const live = new Set();

function newScope() {
  return { cancelled: false, children: new Set(), lastCommand: null };
}

function currentScope() {
  return store.getStore() || null;
}

function runInScope(scope, fn) {
  return store.run(scope, fn);
}

/**
 * Spawn options for a command: its own process group (POSIX only) when it runs
 * inside an attempt, so the runner can kill it on timeout; otherwise none.
 */
function groupSpawnOptions() {
  return !isWin && currentScope() ? { detached: true } : {};
}

function signalGroup(child, signal) {
  try {
    if (isWin) {
      child.kill(signal);
    } else {
      process.kill(-child.pid, signal);
    }
    return true;
  } catch (_) {
    return false; // ESRCH: the whole group is gone
  }
}

function groupAlive(child) {
  if (isWin) return child.exitCode === null && child.signalCode === null;
  try {
    process.kill(-child.pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM';
  }
}

/**
 * Register a child spawned with groupSpawnOptions() with the current attempt.
 * A child started after its attempt was cancelled is killed at once. Outside an
 * attempt the child shares the caller's group and is not tracked.
 */
function trackChild(child) {
  if (!child || !child.pid) return child;
  const scope = currentScope();
  if (!scope) return child;
  live.add(child);
  scope.children.add(child);
  child.once('exit', () => {
    live.delete(child);
  });
  if (scope.cancelled) killGroup(child, 0);
  return child;
}

/**
 * SIGTERM the child's process group, wait up to `graceMs` for every process in
 * it to exit, then SIGKILL whatever is left. Resolves once the signals are sent.
 */
async function killGroup(child, graceMs) {
  if (!signalGroup(child, 'SIGTERM')) return;
  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline && groupAlive(child)) {
    await new Promise((r) => setTimeout(r, 25));
  }
  if (groupAlive(child)) signalGroup(child, 'SIGKILL');
}

/** Cancel an attempt: no new command starts, and every one it started is killed. */
async function cancelScope(scope, graceMs) {
  scope.cancelled = true;
  await Promise.all([...scope.children].map((child) => killGroup(child, graceMs)));
}

/** Synchronously signal every running group (for signal and exit handlers). */
function signalAllLive(signal) {
  for (const child of live) signalGroup(child, signal);
}

/** Record a command test's result on the current attempt. */
function recordCommand(command, result) {
  const scope = currentScope();
  if (!scope) return;
  scope.lastCommand = {
    type: 'command',
    command,
    result: result ? { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr } : null,
  };
}

module.exports = {
  newScope,
  currentScope,
  runInScope,
  groupSpawnOptions,
  trackChild,
  killGroup,
  cancelScope,
  signalAllLive,
  recordCommand,
};
