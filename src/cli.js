#!/usr/bin/env node
'use strict';

/**
 * YAMLTest CLI
 *
 * Usage:
 *   YAMLTest -f <file.yaml>
 *   YAMLTest -f -                    # read from stdin
 *   YAMLTest -f <<EOF
 *   - name: test
 *     http: { url: "http://...", method: GET, path: "/" }
 *     source: { type: local }
 *     expect: { statusCode: 200 }
 *   EOF
 *
 * Exit codes:
 *   0  – all tests passed
 *   1  – one or more tests failed / usage error
 */

const fs = require('fs');
const path = require('path');
const { runTests } = require('./runner');
const { signalAllLive } = require('./attempt');

// ── ANSI colours (disabled when NO_COLOR is set or stdout is not a TTY) ──────
const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const c = {
  green: (s) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  red: (s) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  yellow: (s) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  bold: (s) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
};

// ── Argument parsing ──────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = argv.slice(2); // strip node + script
  const opts = { file: null, check: false };

  for (let i = 0; i < args.length; i++) {
    if (args[i] === '-f' || args[i] === '--file') {
      opts.file = args[i + 1] || null;
      i++;
    } else if (args[i].startsWith('-f=')) {
      opts.file = args[i].slice(3);
    } else if (args[i] === '--retries') {
      opts.retries = parseInt(args[i + 1], 10);
      i++;
    } else if (args[i].startsWith('--retries=')) {
      opts.retries = parseInt(args[i].slice('--retries='.length), 10);
    } else if (args[i] === '--help' || args[i] === '-h') {
      opts.help = true;
    } else if (args[i] === '--version' || args[i] === '-v') {
      opts.version = true;
    } else if (args[i] === '--check') {
      opts.check = true;
    } else if (args[i] === '--passing-output') {
      opts.passingOutput = true;
    }
  }

  return opts;
}

function printUsage() {
  process.stdout.write(
    [
      '',
      c.bold('YAMLTest') + ' – declarative YAML test runner',
      '',
      c.bold('USAGE'),
      '  YAMLTest -f <file.yaml>',
      '  YAMLTest -f -              # read YAML from stdin',
      '  YAMLTest -f <<EOF',
      '  - name: my-test',
      '    http:',
      '      url: "http://example.com"',
      '      method: GET',
      '      path: "/"',
      '    source:',
      '      type: local',
      '    expect:',
      '      statusCode: 200',
      '  EOF',
      '',
      c.bold('OPTIONS'),
      '  -f, --file <path|->   YAML file to run, or - for stdin',
      '  --retries <n>         Force the retry count for every test, overriding the',
      '                        per-test `retries` and the default. Use --retries 0 to',
      '                        run once when debugging a failure.',
      '  --passing-output      Also print the exit code, stdout and stderr of passing',
      '                        command tests (failing tests always show them)',
      '  --check               Validate YAML structure only; do not run tests',
      '  -v, --version         Show the version number',
      '  -h, --help            Show this help',
      '',
      c.bold('ENVIRONMENT'),
      '  DEBUG_MODE=true       Enable verbose debug logging',
      '  YAMLTEST_PASSING_OUTPUT=true  Same as --passing-output',
      '  YAMLTEST_KILL_GRACE_MS=<ms>   After an attempt times out, how long its commands',
      '                        get to exit on SIGTERM before SIGKILL (default 2000)',
      '  NO_COLOR=1            Disable ANSI colour output',
      '',
    ].join('\n')
  );
}

// ── Input reading ─────────────────────────────────────────────────────────────
function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk) => (data += chunk));
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

async function readInput(filePath) {
  if (filePath === '-') {
    return readStdin();
  }

  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`File not found: ${resolved}`);
  }

  return fs.readFileSync(resolved, 'utf8');
}

// ── Output formatting ─────────────────────────────────────────────────────────
function formatDuration(ms) {
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

// Render an "observed" snapshot (attached to a failing test's error) into a few
// compact, readable lines. Bodies/outputs are truncated so a large response can
// never blow up the log.
function truncate(value, max = 2000) {
  let s = typeof value === 'string' ? value : JSON.stringify(value);
  if (s === undefined) s = String(value);
  if (s.length > max) return s.slice(0, max) + ` … (${s.length - max} more chars)`;
  return s;
}

function formatObserved(observed) {
  const lines = [];
  if (observed.type === 'http') {
    const req = observed.request || {};
    lines.push(`→ ${req.method || 'GET'} ${req.url || ''}`);
    if (req.bodyFile !== undefined) lines.push(`→ bodyFile ${req.bodyFile}`);
    if (req.bodyGenerate !== undefined) lines.push(`→ bodyGenerate ${truncate(req.bodyGenerate, 300)}`);
    const res = observed.response;
    if (res) {
      lines.push(`← status ${res.statusCode}`);
      if (res.bodySize !== undefined) {
        lines.push(`← body size ${res.bodySize} bytes`);
      }
      if (res.body !== undefined && res.body !== null && res.body !== '') {
        // bodyTruncated: the body was streamed, not buffered; only its start was kept
        lines.push(`← body ${res.bodyTruncated ? '(start) ' : ''}${truncate(res.body)}`);
      }
    } else {
      lines.push('← no response (request failed before a response was received)');
    }
  } else if (observed.type === 'command') {
    lines.push(`$ ${truncate(observed.command, 300)}`);
    const res = observed.result;
    if (res) {
      lines.push(`exit ${res.exitCode}`);
      if (res.stdout) lines.push(`stdout ${truncate(res.stdout)}`);
      if (res.stderr) lines.push(`stderr ${truncate(res.stderr)}`);
    } else {
      lines.push('(command did not run to completion)');
    }
  }
  return lines;
}

function printResults(result, { passingOutput = false } = {}) {
  const { total, passed, failed, skipped, results } = result;

  process.stdout.write('\n');

  for (const r of results) {
    if (r.skipped) {
      process.stdout.write(
        `  ${c.yellow('○')} ${c.dim(r.name)} ${c.dim('(skipped)')}\n`
      );
    } else if (r.passed) {
      process.stdout.write(
        `  ${c.green('✓')} ${r.name} ${c.dim(formatDuration(r.durationMs))}` +
          (r.attempts > 1 ? c.dim(` [${r.attempts} attempts]`) : '') +
          '\n'
      );
      // Opt-in: a value a passing test prints (a count, a retry number) is
      // otherwise lost, since only a failing test's output reaches the log.
      if (passingOutput && r.output) {
        for (const line of formatObserved(r.output)) {
          process.stdout.write(`      ${c.dim(line)}\n`);
        }
      }
    } else {
      const attemptInfo = r.attempts > 1 ? c.dim(` [${r.attempts} attempts]`) : '';
      process.stdout.write(
        `  ${c.red('✗')} ${c.bold(r.name)} ${c.dim(formatDuration(r.durationMs))}${attemptInfo}\n`
      );
      if (r.error) {
        const lines = r.error.split('\n');
        for (const line of lines) {
          process.stdout.write(`      ${c.red(line)}\n`);
        }
      }
      // Cleaner debug: surface the actual request/response (or command result)
      // from the last failing attempt instead of re-running under DEBUG_MODE.
      if (r.observed) {
        for (const line of formatObserved(r.observed)) {
          process.stdout.write(`      ${c.dim(line)}\n`);
        }
      }
    }
  }

  process.stdout.write('\n');

  const summaryParts = [];
  if (passed > 0) summaryParts.push(c.green(`${passed} passed`));
  if (failed > 0) summaryParts.push(c.red(`${failed} failed`));
  if (skipped > 0) summaryParts.push(c.yellow(`${skipped} skipped`));
  summaryParts.push(`${total} total`);

  process.stdout.write(`  ${summaryParts.join(c.dim(' | '))}\n\n`);
}

// ── Interruption ──────────────────────────────────────────────────────────────
// Each command runs in its own process group, which no longer receives the
// terminal's SIGINT: pass an interruption on to every command still running.
function onSignal(signal, code) {
  process.on(signal, () => {
    signalAllLive('SIGTERM');
    process.exit(code);
  });
}
onSignal('SIGINT', 130);
onSignal('SIGTERM', 143);
onSignal('SIGHUP', 129);
process.on('exit', () => signalAllLive('SIGTERM'));

// ── Main ──────────────────────────────────────────────────────────────────────
async function main() {
  const opts = parseArgs(process.argv);

  if (opts.version) {
    process.stdout.write(require('../package.json').version + '\n');
    process.exit(0);
  }

  if (opts.help) {
    printUsage();
    process.exit(0);
  }

  if (!opts.file) {
    process.stderr.write(
      c.red('Error: ') + 'No input specified. Use -f <file> or -f - for stdin.\n\n'
    );
    printUsage();
    process.exit(1);
  }

  let yamlContent;
  try {
    yamlContent = await readInput(opts.file);
  } catch (err) {
    process.stderr.write(c.red('Error: ') + err.message + '\n');
    process.exit(1);
  }

  if (!yamlContent || !yamlContent.trim()) {
    process.stderr.write(c.red('Error: ') + 'Empty input - no YAML content to run.\n');
    process.exit(1);
  }

  if (opts.check) {
    try {
      const { parseTestDefinitions } = require('./runner');
      const { validateTestDefinitions } = require('./validate');
      const defs = parseTestDefinitions(yamlContent);
      validateTestDefinitions(defs);
      process.stdout.write(c.green('ok') + '\n');
      process.exit(0);
    } catch (err) {
      process.stderr.write(c.red('invalid: ') + err.message + '\n');
      process.exit(1);
    }
  }

  const runOptions = {};
  if (Number.isFinite(opts.retries) && opts.retries >= 0) {
    runOptions.retries = opts.retries;
  }

  let result;
  try {
    result = await runTests(yamlContent, runOptions);
  } catch (err) {
    process.stderr.write(c.red('Error: ') + err.message + '\n');
    process.exit(1);
  }

  printResults(result, {
    passingOutput: opts.passingOutput || process.env.YAMLTEST_PASSING_OUTPUT === 'true',
  });

  process.exit(result.failed > 0 ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(c.red('Fatal: ') + (err.message || String(err)) + '\n');
  process.exit(1);
});
