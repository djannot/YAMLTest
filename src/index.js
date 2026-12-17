'use strict';

/**
 * YAMLTest – public API
 *
 * Programmatic usage:
 *
 *   const { runTests, executeTest } = require('yamltest');
 *
 *   // Run one or more tests from a YAML string
 *   const result = await runTests(yamlString);
 *   console.log(result.passed, result.failed);
 *
 *   // Run a single test object (low-level, v2.js API)
 *   await executeTest(yamlString);
 *
 *   // runTests runs each command in its own process group, out of reach of
 *   // the terminal's Ctrl-C: stop them when your program is interrupted.
 *   process.on('SIGINT', () => { stopRunningCommands(); process.exit(130); });
 */

// Multi-test orchestration layer
const { runTests, parseTestDefinitions, runSingleTest } = require('./runner');

// Stop the commands runTests started (signal and exit handlers)
const { signalAllLive } = require('./attempt');

/**
 * Send `signal` (default SIGTERM) to the process group of every command that a
 * runTests / runSingleTest attempt started and that is still running.
 * Synchronous, so it can run in a signal or 'exit' handler.
 */
function stopRunningCommands(signal = 'SIGTERM') {
  signalAllLive(signal);
}

// Schema validation
const { validateTestDefinitions } = require('./validate');

// Low-level core exports (single-test API)
const {
  executeTest,
  executeHttpTest,
  executeKubectlWait,
  executeCommandTest,
  executeHttpBodyComparisonTest,
  filterJsonByJsonPath,
  executePodHttpRequestViaPodExec,
  applySetVars,
} = require('./core');

module.exports = {
  // High-level runner
  runTests,
  parseTestDefinitions,
  runSingleTest,
  validateTestDefinitions,
  stopRunningCommands,

  // Low-level single-test API (v2.js re-exports)
  executeTest,
  executeHttpTest,
  executeKubectlWait,
  executeCommandTest,
  executeHttpBodyComparisonTest,
  filterJsonByJsonPath,
  executePodHttpRequestViaPodExec,
  applySetVars,
};
