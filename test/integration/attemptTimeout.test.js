'use strict';

/**
 * A timed-out attempt kills what it started.
 *
 * Each command runs in its own process group; when the attempt's `timeout`
 * expires, the runner sends SIGTERM to the group, then SIGKILL after
 * YAMLTEST_KILL_GRACE_MS, and only then reports the timeout. These tests use
 * commands that would write a file after their timeout.
 *
 * The guarantee is that nothing is written AFTER the attempt returns. A shell
 * can still write at the moment it is signalled: bash catches SIGTERM, and when
 * it lands while bash waits for `sleep`, bash may run its next builtin
 * (`echo late > file`) before it exits. That write happens during the kill,
 * before the next attempt starts, so the tests discard whatever exists when the
 * attempt returns and check that nothing appears afterwards.
 */

import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runSingleTest } from '../../src/runner.js';

const posixOnly = process.platform === 'win32' ? it.skip : it;

let dir;
let savedGrace;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yamltest-timeout-'));
  savedGrace = process.env.YAMLTEST_KILL_GRACE_MS;
  process.env.YAMLTEST_KILL_GRACE_MS = '300';
});

afterEach(() => {
  if (savedGrace === undefined) delete process.env.YAMLTEST_KILL_GRACE_MS;
  else process.env.YAMLTEST_KILL_GRACE_MS = savedGrace;
  fs.rmSync(dir, { recursive: true, force: true });
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function commandDef(command, extra = {}) {
  return {
    name: 'slow',
    command: { command },
    source: { type: 'local' },
    expect: { exitCode: 0 },
    retries: 0,
    timeout: 400,
    ...extra,
  };
}

/** Discard what the kill itself wrote, wait past the late write, and check it never came. */
async function expectNoWriteAfterReturn(file, waitMs = 1500) {
  fs.rmSync(file, { force: true });
  await sleep(waitMs);
  expect(fs.existsSync(file)).toBe(false);
}

describe('attempt timeout – the command is killed', () => {
  posixOnly('a command that outlives its timeout writes nothing after the attempt returns', async () => {
    const late = path.join(dir, 'late');
    const result = await runSingleTest(commandDef(`sleep 1; echo late > "${late}"`), 0);

    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/attempt timed out after 400ms/);
    await expectNoWriteAfterReturn(late);
  });

  posixOnly('a node script that outlives its timeout is stopped', async () => {
    // The shape of the original failure: a script that keeps working and writes
    // its output file late. Node exits on SIGTERM without running more code.
    const late = path.join(dir, 'late-node');
    const script = `setTimeout(() => require('fs').writeFileSync(${JSON.stringify(late)}, 'late'), 1000)`;
    const result = await runSingleTest(commandDef(`"${process.execPath}" -e "${script.replace(/"/g, '\\"')}"`), 0);

    expect(result.passed).toBe(false);
    expect(result.error).toMatch(/attempt timed out/);
    expect(fs.existsSync(late)).toBe(false);
    await sleep(1500);
    expect(fs.existsSync(late)).toBe(false);
  });

  posixOnly('a background process the command started is killed with it', async () => {
    const late = path.join(dir, 'late-bg');
    // The subshell is a grandchild of the runner, in the command's process group.
    const result = await runSingleTest(
      commandDef(`(sleep 1; echo late > "${late}") & sleep 5`),
      0
    );

    expect(result.passed).toBe(false);
    await expectNoWriteAfterReturn(late);
  });

  posixOnly('a command that ignores SIGTERM is SIGKILLed after the grace period', async () => {
    const late = path.join(dir, 'late-trap');
    const started = Date.now();
    // `trap '' TERM` sets SIGTERM to ignored, and `sleep` inherits that.
    const result = await runSingleTest(
      commandDef(`trap '' TERM; sleep 1; echo late > "${late}"`),
      0
    );

    expect(result.passed).toBe(false);
    // The attempt waited for the grace period before reporting.
    expect(Date.now() - started).toBeGreaterThanOrEqual(400 + 250);
    // SIGKILL cannot be caught, so not even the kill writes here.
    expect(fs.existsSync(late)).toBe(false);
    await sleep(1500);
    expect(fs.existsSync(late)).toBe(false);
  });

  posixOnly('a timed-out attempt starts no further consecutive run', async () => {
    const runs = path.join(dir, 'runs');
    // The expectation ignores the exit code, so the killed run still passes and,
    // without the cancel check, the loop would start the next consecutive run.
    const def = {
      name: 'consecutive',
      command: { command: `echo run | tee -a "${runs}"; sleep 0.4` },
      source: { type: 'local' },
      expect: { stdout: { contains: 'run' } },
      retries: 0,
      timeout: 600,
      consecutive: 3,
    };
    const result = await runSingleTest(def, 0);

    expect(result.passed).toBe(false);
    await sleep(1000);
    const count = fs.readFileSync(runs, 'utf8').trim().split('\n').length;
    expect(count).toBe(2);
  });

  posixOnly('the next attempt does not overlap the killed one', async () => {
    const log = path.join(dir, 'attempts');
    // Each attempt appends "start <pid>", sleeps past its timeout, then appends
    // "end <pid>". An "end" may come from the kill itself (see the header), but
    // then it directly follows its own "start": an attempt still running during
    // the next one would put its "end" after another attempt's "start".
    const def = commandDef(`echo "start $$" >> "${log}"; sleep 1; echo "end $$" >> "${log}"`, { retries: 2 });
    const result = await runSingleTest(def, 0);

    expect(result.passed).toBe(false);
    expect(result.attempts).toBe(3);
    const atReturn = fs.readFileSync(log, 'utf8');
    await sleep(1500);
    expect(fs.readFileSync(log, 'utf8')).toBe(atReturn);

    const lines = atReturn.trim().split('\n');
    expect(lines.filter((l) => l.startsWith('start ')).length).toBe(3);
    lines.forEach((line, i) => {
      if (line.startsWith('end ')) {
        expect(lines[i - 1]).toBe(`start ${line.slice(4)}`);
      }
    });
  });
});

describe('passing test output', () => {
  it('a passing command test carries its exit code, stdout and stderr', async () => {
    const result = await runSingleTest(
      commandDef('echo forwarded=5; echo note >&2', { timeout: 5000 }),
      0
    );

    expect(result.passed).toBe(true);
    expect(result.output).toEqual({
      type: 'command',
      command: 'echo forwarded=5; echo note >&2',
      result: { exitCode: 0, stdout: 'forwarded=5', stderr: 'note' },
    });
  });

  it('a passing command with empty stdout still carries its result', async () => {
    const result = await runSingleTest(
      {
        name: 'silent',
        command: { command: 'true' },
        source: { type: 'local' },
        expect: { exitCode: 0 },
        retries: 0,
      },
      0
    );
    expect(result.passed).toBe(true);
    expect(result.output.result.stdout).toBe('');
  });
});

/**
 * Ctrl-C in a program that uses yamltest as a library: the terminal sends
 * SIGINT to the foreground process group. Each case starts such a program in a
 * group of its own and sends SIGINT to that group.
 */
describe('library callers interrupted with Ctrl-C', () => {
  const indexPath = fileURLToPath(new URL('../../src/index.js', import.meta.url));

  async function interruptLibraryCall(body, late) {
    const program = `const y = require(${JSON.stringify(indexPath)});\n${body}`;
    const child = spawn(process.execPath, ['-e', program], { detached: true, stdio: 'ignore' });
    const exited = new Promise((r) => child.once('exit', r));
    await sleep(400);
    process.kill(-child.pid, 'SIGINT');
    await exited;
    // Discard what a shell may write at the moment it is signalled (see the header).
    await sleep(100);
    await expectNoWriteAfterReturn(late);
  }

  const yamlFor = (late) =>
    JSON.stringify(
      `name: lib\ncommand:\n  command: "sleep 1; echo late > ${late}"\nsource:\n  type: local\nexpect:\n  exitCode: 0\n`
    );

  posixOnly('executeTest: the command stays in the caller\'s group and gets the SIGINT', async () => {
    const late = path.join(dir, 'late');
    await interruptLibraryCall(`y.executeTest(${yamlFor(late)});`, late);
  });

  posixOnly('runTests: stopRunningCommands() in a SIGINT handler stops the command', async () => {
    const late = path.join(dir, 'late');
    await interruptLibraryCall(
      `process.on('SIGINT', () => { y.stopRunningCommands(); process.exit(130); });\n` +
        `y.runTests(${yamlFor(late)});`,
      late
    );
  });
});
