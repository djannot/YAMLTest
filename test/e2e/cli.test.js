'use strict';

/**
 * End-to-end tests for the YAMLTest CLI binary.
 *
 * Spawns the actual `node src/cli.js` process and asserts on exit code + stdout.
 * The HTTP server is started as a separate child process to avoid conflicts
 * with Vitest's worker thread stdin/stdout management.
 */

import { spawn, spawnSync } from 'child_process';
import net from 'net';
import os from 'os';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '../..');
const CLI = path.join(ROOT, 'src/cli.js');
const NODE = process.execPath;

// ── Embedded test HTTP server (written to a temp file and spawned) ────────────

let serverProcess;
let serverPort;

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on('error', reject);
  });
}

beforeAll(async () => {
  serverPort = await getFreePort();

  // Write a minimal HTTP server script to a temp file
  const serverScript = `
const http = require('http');
const server = http.createServer((req, res) => {
  if (req.url === '/health') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('healthy');
    return;
  }
  if (req.url === '/v1/chat/completions') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    res.end('data: {"id":"1"}\\ndata: [DONE]\\n');
    return;
  }
  res.writeHead(404);
  res.end('not found');
});
server.listen(${serverPort}, '127.0.0.1', () => {
  process.stdout.write('READY\\n');
});
process.on('SIGTERM', () => { server.close(); process.exit(0); });
`;
  const tmpScript = path.join(os.tmpdir(), `yamltest-e2e-server-${Date.now()}.js`);
  fs.writeFileSync(tmpScript, serverScript);

  await new Promise((resolve, reject) => {
    serverProcess = spawn(NODE, [tmpScript], {
      stdio: ['ignore', 'pipe', 'ignore'],
      detached: false,
    });
    serverProcess.__tmpScript = tmpScript;

    const timeout = setTimeout(() => reject(new Error('Server start timeout')), 10000);

    serverProcess.stdout.on('data', (chunk) => {
      if (chunk.toString().includes('READY')) {
        clearTimeout(timeout);
        resolve();
      }
    });
    serverProcess.on('error', (err) => { clearTimeout(timeout); reject(err); });
  });
}, 15000);

afterAll(() => {
  if (serverProcess) {
    serverProcess.kill('SIGTERM');
    if (serverProcess.__tmpScript) {
      try { fs.unlinkSync(serverProcess.__tmpScript); } catch (_) {}
    }
  }
});

// ── CLI invocation helper ─────────────────────────────────────────────────────

function runCli(yaml, args = ['-f', '-'], env = {}) {
  return spawnSync(NODE, [CLI, ...args], {
    input: yaml,
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', ...env },
    timeout: 15000,
  });
}

function base() {
  return `http://127.0.0.1:${serverPort}`;
}

// ── Help / usage ──────────────────────────────────────────────────────────────

describe('CLI e2e – help', () => {
  it('prints usage with --help and exits 0', () => {
    const r = runCli('', ['--help']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('YAMLTest');
    expect(r.stdout).toContain('-f');
  });

  it('exits 1 and prints error when no -f flag is given', () => {
    const r = runCli('', []);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('No input specified');
  });
});

// ── Passing tests ─────────────────────────────────────────────────────────────

describe('CLI e2e – passing tests', () => {
  it('exits 0 when a single HTTP test passes', () => {
    const yaml = JSON.stringify({
      name: 'health-check',
      http: { url: base(), method: 'GET', path: '/health' },
      source: { type: 'local' },
      expect: { statusCode: 200, bodyContains: 'healthy' },
    });
    const r = runCli(yaml);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('health-check');
    expect(r.stdout).toContain('1 passed');
  });

  it('exits 0 when multiple tests all pass', () => {
    const yaml = JSON.stringify([
      { name: 'test-1', http: { url: base(), method: 'GET', path: '/health' }, source: { type: 'local' }, expect: { statusCode: 200 } },
      { name: 'test-2', http: { url: base(), method: 'GET', path: '/health' }, source: { type: 'local' }, expect: { statusCode: 200 } },
    ]);
    const r = runCli(yaml);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('2 passed');
  });

  it('exits 0 when a command test passes', () => {
    const yaml = JSON.stringify({
      name: 'cmd-test',
      command: { command: 'echo hello' },
      source: { type: 'local' },
      expect: { exitCode: 0, stdout: { contains: 'hello' } },
    });
    const r = runCli(yaml);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('cmd-test');
  });

  it('simulates the README streaming chat completions example', () => {
    const yaml = JSON.stringify({
      name: 'streaming-chat',
      retries: 1,
      http: {
        url: base(),
        method: 'POST',
        path: '/v1/chat/completions',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-5-nano', messages: [{ role: 'user', content: 'Hello' }], stream: true }),
      },
      source: { type: 'local' },
      expect: { statusCode: 200, bodyContains: 'data:' },
    });
    const r = runCli(yaml);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 passed');
  });
});

// ── Output of passing tests (opt-in) ──────────────────────────────────────────

describe('CLI e2e – --passing-output', () => {
  const yaml = JSON.stringify({
    name: 'count-check',
    command: { command: 'echo forwarded=5; echo retried=2 >&2' },
    source: { type: 'local' },
    expect: { exitCode: 0 },
  });

  it('does not print a passing test\'s output by default', () => {
    const r = runCli(yaml);
    expect(r.status).toBe(0);
    expect(r.stdout).not.toContain('forwarded=5');
  });

  it('prints the exit code, stdout and stderr of a passing command test with --passing-output', () => {
    const r = runCli(yaml, ['-f', '-', '--passing-output']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('$ echo forwarded=5');
    expect(r.stdout).toContain('exit 0');
    expect(r.stdout).toContain('stdout forwarded=5');
    expect(r.stdout).toContain('stderr retried=2');
  });

  it('YAMLTEST_PASSING_OUTPUT=true does the same', () => {
    const r = runCli(yaml, ['-f', '-'], { YAMLTEST_PASSING_OUTPUT: 'true' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('stdout forwarded=5');
  });
});

// ── Interruption ──────────────────────────────────────────────────────────────

describe('CLI e2e – interruption', () => {
  const posixOnly = process.platform === 'win32' ? it.skip : it;

  posixOnly('SIGTERM to the CLI stops the running command, which is in its own process group', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yamltest-cli-sig-'));
    const late = path.join(dir, 'late');
    const started = path.join(dir, 'started');
    const yaml = JSON.stringify({
      name: 'slow',
      command: { command: `touch "${started}"; sleep 2; echo late > "${late}"` },
      source: { type: 'local' },
      expect: { exitCode: 0 },
      retries: 0,
      timeout: 10000,
    });
    try {
      const child = spawn(NODE, [CLI, '-f', '-'], { stdio: ['pipe', 'ignore', 'ignore'] });
      child.stdin.end(yaml);
      const deadline = Date.now() + 5000;
      while (!fs.existsSync(started) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(fs.existsSync(started)).toBe(true);
      const exited = new Promise((resolve) => child.on('exit', (code) => resolve(code)));
      child.kill('SIGTERM');
      expect(await exited).toBe(143);
      // A shell can still write while it is being signalled (bash may run its
      // next builtin first); what matters is that nothing is written afterwards.
      fs.rmSync(late, { force: true });
      await new Promise((r) => setTimeout(r, 2500));
      expect(fs.existsSync(late)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

// ── Failing tests ─────────────────────────────────────────────────────────────

describe('CLI e2e – failing tests', () => {
  it('exits 1 when a test fails', () => {
    const yaml = JSON.stringify({
      name: 'should-fail',
      http: { url: base(), method: 'GET', path: '/health' },
      source: { type: 'local' },
      expect: { statusCode: 404 },
    });
    const r = runCli(yaml);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('1 failed');
    expect(r.stdout).toContain('should-fail');
  });

  it('prints the observed request/response on failure (no DEBUG_MODE re-run)', () => {
    const yaml = JSON.stringify({
      name: 'observed-http',
      http: { url: base(), method: 'GET', path: '/health' },
      source: { type: 'local' },
      expect: { statusCode: 404 }, // /health returns 200 → fails
    });
    const r = runCli(yaml);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('1 failed');
    // The actual status that caused the failure is surfaced inline.
    expect(r.stdout).toContain('status 200');
    expect(r.stdout).toContain('/health');
  });

  it('exits 1 and shows skipped count on fail-fast', () => {
    const yaml = JSON.stringify([
      { name: 'pass',    http: { url: base(), method: 'GET', path: '/health' }, source: { type: 'local' }, expect: { statusCode: 200 } },
      { name: 'fail',    http: { url: base(), method: 'GET', path: '/health' }, source: { type: 'local' }, expect: { statusCode: 999 } },
      { name: 'skipped', http: { url: base(), method: 'GET', path: '/health' }, source: { type: 'local' }, expect: { statusCode: 200 } },
    ]);
    const r = runCli(yaml);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('1 passed');
    expect(r.stdout).toContain('1 failed');
    expect(r.stdout).toContain('1 skipped');
  });

  it('shows the attempt count when a test passes only after retrying', () => {
    // A command that fails on its first run and passes on the second, driven by
    // a counter file, so the runner needs exactly one retry to go green.
    const counter = path.join(os.tmpdir(), `yt-cli-retry-${process.pid}-${Date.now()}`);
    try { fs.unlinkSync(counter); } catch (_) {}
    const yaml = JSON.stringify({
      name: 'passes-after-one-retry',
      command: { command: `c=$(cat ${counter} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${counter}; [ $c -ge 2 ]` },
      source: { type: 'local' },
      expect: { exitCode: 0 },
      retries: 3,
    });
    const r = runCli(yaml, ['-f', '-'], { YAMLTEST_RETRY_INTERVAL_MS: '0' });
    try { fs.unlinkSync(counter); } catch (_) {}
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('1 passed');
    expect(r.stdout).toContain('[2 attempts]'); // passed on the 2nd attempt
  });

  it('--retries 0 forces a single attempt, overriding the test\'s own retries', () => {
    // A command that would pass on its 2nd run; with the test's retries:5 it would
    // normally go green, but --retries 0 forces one attempt so it fails fast.
    const counter = path.join(os.tmpdir(), `yt-cli-override-${process.pid}-${Date.now()}`);
    try { fs.unlinkSync(counter); } catch (_) {}
    const yaml = JSON.stringify({
      name: 'passes-on-second-run',
      command: { command: `c=$(cat ${counter} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${counter}; [ $c -ge 2 ]` },
      source: { type: 'local' },
      expect: { exitCode: 0 },
      retries: 5,
    });
    const r = runCli(yaml, ['-f', '-', '--retries', '0']);
    try { fs.unlinkSync(counter); } catch (_) {}
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('1 failed');
  });

  it('exits 1 on empty stdin', () => {
    const r = runCli('');
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Empty input');
  });

  it('exits 1 on invalid YAML', () => {
    const r = runCli('{ broken yaml: [');
    expect(r.status).toBe(1);
  });
});

// ── setVars / env-var chaining ───────────────────────────────────────────────
//
// When YAMLTest is invoked via a shell heredoc (<<EOF ... EOF), the shell
// expands $VAR references in the heredoc body BEFORE passing the text to
// YAMLTest.  This means $AUTH_TOKEN in the heredoc is replaced by the
// parent shell's value of that variable (typically empty), so YAMLTest never
// sees the literal string "$AUTH_TOKEN".
//
// The fix is either:
//   1. Escape the dollar sign:  \$AUTH_TOKEN
//   2. Quote the heredoc delimiter:  <<'EOF' ... EOF
//   3. Use a YAML file (-f file.yaml) — no shell expansion at all.
//
// The programmatic API (runTests / executeTest) is unaffected because the
// YAML string is never passed through a shell.

describe('CLI e2e – setVars heredoc expansion', () => {
  it('unescaped $VAR in heredoc is expanded by the shell before YAMLTest sees it', () => {
    // The parent shell expands $YAMLTEST_HEREDOC_VAR to "" (unset),
    // so YAMLTest receives `echo ` and stdout is empty — the contains check fails.
    const key = 'YAMLTEST_HEREDOC_VAR';
    const yaml = JSON.stringify([
      {
        name: 'set-env',
        command: { command: `export IGNORE=1` },
        source: { type: 'local' },
        expect: { exitCode: 0 },
      },
      {
        name: 'read-env-unescaped',
        // When this JSON is built in JS (not a shell heredoc) the literal string
        // $YAMLTEST_HEREDOC_VAR reaches YAMLTest intact — the JS string is NOT
        // subject to shell expansion.  The spawned sh then expands it from its
        // inherited process.env, which does NOT contain the key (we deleted it).
        command: { command: `echo $${key}` },
        source: { type: 'local' },
        // stdout will be empty because the key is not in process.env
        expect: { exitCode: 0, stdout: { equals: '' } },
      },
    ]);

    // Ensure the key is absent from the environment we pass to the CLI process
    const r = runCli(yaml, ['-f', '-'], { [key]: undefined });
    // The test passes (exit 0) — but stdout of the echo was empty,
    // confirming the var was not set in the child's environment.
    expect(r.status).toBe(0);
  });

  it('escaped \\$VAR in a shell heredoc reaches YAMLTest as a literal dollar sign', () => {
    // This test uses the programmatic JSON path (not a real heredoc), but
    // we embed the literal string \$KEY so that when it IS used in a heredoc
    // the shell passes it through correctly.
    // Here we verify the literal `$KEY` string reaches the spawned sh and is
    // expanded from the env we inject.
    const key = 'YAMLTEST_ESCAPED_VAR';
    const yaml = JSON.stringify({
      name: 'escaped-dollar',
      command: { command: `echo $${key}` },
      source: { type: 'local' },
      expect: { exitCode: 0, stdout: { contains: 'escaped-value' } },
    });

    // Inject the var into the CLI child process environment
    const r = runCli(yaml, ['-f', '-'], { [key]: 'escaped-value' });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('escaped-dollar');
  });

  it('reading a $VAR from a YAML file avoids heredoc expansion entirely', () => {
    const key = 'YAMLTEST_FILE_VAR';
    // Write YAML to a temp file — no shell is involved, so $KEY is preserved literally
    const tmpFile = path.join(os.tmpdir(), `yamltest-targetenv-${Date.now()}.yaml`);
    const yaml = JSON.stringify({
      name: 'file-env-read',
      command: { command: `echo $${key}` },
      source: { type: 'local' },
      expect: { exitCode: 0, stdout: { contains: 'file-value' } },
    });
    fs.writeFileSync(tmpFile, yaml);
    try {
      const r = runCli('', ['-f', tmpFile], { [key]: 'file-value' });
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('file-env-read');
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });
});

// ── --check (schema validation only) ─────────────────────────────────────────

describe('CLI e2e – --check', () => {
  it('exits 0 and prints "ok" for a valid HTTP test definition', () => {
    const yaml = JSON.stringify({
      name: 'valid-http',
      http: { url: 'https://example.com', method: 'GET', path: '/get' },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
  });

  it('exits 0 and prints "ok" for a valid command test definition', () => {
    const yaml = JSON.stringify({
      name: 'valid-cmd',
      command: { command: 'echo hello' },
      source: { type: 'local' },
      expect: { exitCode: 0 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
  });

  it('exits 0 when the YAML contains unresolved ${ENV_VAR} references', () => {
    const yaml = JSON.stringify({
      name: 'env-ref',
      http: { url: 'https://${PROXY_IP}', method: 'GET', path: '/get' },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
  });

  it('exits 1 and reports the unknown property for an invalid expect field', () => {
    const yaml = JSON.stringify({
      name: 'bad-expect',
      http: { url: 'https://example.com', method: 'GET', path: '/' },
      source: { type: 'local' },
      expect: { status: 200 },   // "status" is not a valid field
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid');
    expect(r.stderr).toContain('status');
  });

  it('exits 1 and reports the missing test-type when none is defined', () => {
    const yaml = JSON.stringify({
      name: 'no-type',
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('invalid');
  });

  it('exits 1 on multiple tests where one has an invalid schema', () => {
    const yaml = JSON.stringify([
      { name: 'ok', http: { url: 'https://example.com', method: 'GET', path: '/' }, source: { type: 'local' }, expect: { statusCode: 200 } },
      { name: 'bad', http: { url: 'https://example.com', method: 'GET', path: '/' }, source: { type: 'local' }, expect: { status: 200 } },
    ]);
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('bad');
  });

  it('exits 1 on empty input', () => {
    const r = runCli('', ['--check', '-f', '-']);
    expect(r.status).toBe(1);
  });

  it('exits 1 on invalid YAML syntax', () => {
    const r = runCli('{ broken: [', ['--check', '-f', '-']);
    expect(r.status).toBe(1);
  });

  it('does not execute tests — no HTTP requests are made', () => {
    // Points at a port that is definitely not listening
    const yaml = JSON.stringify({
      name: 'unreachable',
      http: { url: 'http://127.0.0.1:1', method: 'GET', path: '/' },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    // Structure is valid → 0, and no connection error in stderr
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
    expect(r.stderr).toBe('');
  });

  it('exits 1 when body is set together with bodyFile', () => {
    const yaml = JSON.stringify({
      name: 'body-and-file',
      http: { url: 'https://example.com', method: 'POST', body: 'inline', bodyFile: '/data/body.bin' },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Test #1 ("body-and-file") /http: body, bodyFile and bodyGenerate are mutually exclusive');
  });

  it('exits 1 when body is set together with bodyGenerate', () => {
    const yaml = JSON.stringify({
      name: 'body-and-generate',
      http: { url: 'https://example.com', method: 'POST', body: 'inline', bodyGenerate: { size: 10 } },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('Test #1 ("body-and-generate") /http: body, bodyFile and bodyGenerate are mutually exclusive');
  });

  it('accepts bodyFile, bodyGenerate and bodySize without touching the file', () => {
    // --check validates structure only: the bodyFile need not exist yet.
    const yaml = JSON.stringify([
      { name: 'file', http: { url: 'https://example.com', method: 'PUT', bodyFile: '${BODIES}/missing.bin' }, source: { type: 'local' }, expect: { statusCode: 200 } },
      { name: 'generated', http: { url: 'https://example.com', method: 'POST', bodyGenerate: { size: 5000000, suffix: 'blocked-request-body' } }, source: { type: 'local' }, expect: { statusCode: 406 } },
      { name: 'sized', http: { url: 'https://example.com', path: '/bytes/20000000' }, source: { type: 'local' }, expect: { statusCode: 200, bodySize: 20000000 } },
    ]);
    const r = runCli(yaml, ['--check', '-f', '-']);
    expect(r.status).toBe(0);
    expect(r.stdout).toContain('ok');
  });
});

// ── Large bodies ──────────────────────────────────────────────────────────────

describe('CLI e2e – large bodies', () => {
  it('reports a missing bodyFile after one attempt, naming the path', () => {
    const missing = path.join(os.tmpdir(), `yamltest-missing-${process.pid}-${Date.now()}.bin`);
    const yaml = JSON.stringify({
      name: 'missing-body-file',
      http: { url: base(), method: 'POST', path: '/health', bodyFile: missing },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    const r = runCli(yaml, ['-f', '-', '--retries', '3'], { YAMLTEST_RETRY_INTERVAL_MS: '1000' });
    expect(r.status).toBe(1);
    expect(r.stdout).toContain(`http.bodyFile not found: ${missing}`);
    expect(r.stdout).toContain(`→ bodyFile ${missing}`);
    expect(r.stdout).not.toContain('attempts]'); // one attempt: no retries
  });

  it('prints the body size of the observed response on a bodySize mismatch', () => {
    const yaml = JSON.stringify({
      name: 'size-mismatch',
      http: { url: base(), method: 'GET', path: '/health' },
      source: { type: 'local' },
      expect: { statusCode: 200, bodySize: 6 }, // "healthy" is 7 bytes
    });
    const r = runCli(yaml);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain('Body size mismatch: expected 6 bytes, got 7 bytes');
    expect(r.stdout).toContain('← body size 7 bytes');
    expect(r.stdout).toContain('← body healthy');
  });
});

// ── File input ────────────────────────────────────────────────────────────────

describe('CLI e2e – reading from a file', () => {
  it('reads YAML from a file path and exits 0 on success', () => {
    const tmpFile = path.join(os.tmpdir(), `yamltest-e2e-${Date.now()}.yaml`);
    const yaml = JSON.stringify({
      name: 'file-test',
      http: { url: base(), method: 'GET', path: '/health' },
      source: { type: 'local' },
      expect: { statusCode: 200 },
    });
    fs.writeFileSync(tmpFile, yaml);
    try {
      const r = runCli('', ['-f', tmpFile]);
      expect(r.status).toBe(0);
      expect(r.stdout).toContain('file-test');
    } finally {
      fs.unlinkSync(tmpFile);
    }
  });

  it('exits 1 when file does not exist', () => {
    const r = runCli('', ['-f', '/nonexistent/path/file.yaml']);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('File not found');
  });
});
