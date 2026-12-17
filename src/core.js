const axios = require('axios');
const https = require('https');
const fs = require('fs-extra');
const fsp = require('fs').promises;
const path = require('path');
const { Readable, Transform, pipeline } = require('stream');
const { execSync, spawn } = require('child_process');
const { JSONPath } = require('jsonpath-plus');
const diff = require('deep-diff').diff;
const yaml = require('js-yaml');
const net = require('net');
const { groupSpawnOptions, trackChild, recordCommand } = require('./attempt');

/**
 * Debug logging helper - only logs when DEBUG_MODE env var is set to 'true'
 */
function debugLog(...args) {
  if (process.env.DEBUG_MODE === 'true') {
    console.debug(...args);
  }
}

// Monotonic counter for unique temp script filenames within a single process.
let __localCommandSeq = 0;
function nextLocalCommandId() {
  __localCommandSeq += 1;
  return __localCommandSeq;
}

/**
 * Attach an "observed" snapshot (the actual request/response or command result)
 * to an Error so callers can surface *why* a test failed without re-running it
 * under DEBUG_MODE. Only attaches once and never overwrites an existing snapshot
 * (the innermost failure wins).
 */
function attachObserved(error, observed) {
  if (error && typeof error === 'object' && observed && !error.observed) {
    try { error.observed = observed; } catch (_) { /* frozen error - ignore */ }
  }
  return error;
}

/**
 * Extract the most specific error code from a (possibly wrapped) error.
 * @param {*} error
 * @returns {string|undefined}
 */
function errorCode(error) {
  if (!error) return undefined;
  return error.code || (error.cause && error.cause.code) || undefined;
}

/**
 * Determine whether an error represents a transport/connection-level failure
 * (DNS resolution, TCP connect, or TLS handshake) rather than a completed HTTP
 * response or a configuration error (e.g. an unreadable cert file).
 *
 * HTTP requests are made with `validateStatus: () => true`, so axios only rejects
 * when no response was received — i.e. the connection itself failed. Any
 * AxiosError without a `.response` is therefore a connection failure. (Config
 * errors such as an unreadable cert are plain Errors, not AxiosErrors, so they
 * correctly fail the test instead of being treated as an expected failure.)
 * @param {*} error
 * @returns {boolean}
 */
function isConnectionError(error) {
  return !!(error && error.isAxiosError && !error.response);
}

/**
 * Validate that a caught connection error satisfies the test's `connectionError`
 * expectation. `spec` is either `true` (any connection failure passes) or an
 * object with optional `code` / `contains` / `matches` constraints on the error.
 * Throws with a descriptive message if the failure does not match.
 * @param {*} error - The caught transport-level error
 * @param {boolean|object} spec - The `expect.connectionError` value
 * @param {string} testName
 */
function validateConnectionError(error, spec, testName) {
  const message = error?.message || String(error);
  const code = errorCode(error);
  debugLog(`Connection failed for ${testName}: code=${code || 'n/a'}, message="${message}"`);

  if (spec === null || typeof spec !== 'object') {
    // `true` (or any non-object truthy value): any connection failure passes.
    return;
  }

  if (spec.code !== undefined && spec.code !== code) {
    throw new Error(`Connection failed as expected, but error code "${code || '(none)'}" did not equal "${spec.code}"`);
  }
  if (spec.contains !== undefined && !message.includes(spec.contains)) {
    throw new Error(`Connection failed as expected, but error message did not contain "${spec.contains}" (got: "${message}")`);
  }
  if (spec.matches !== undefined && !new RegExp(spec.matches).test(message)) {
    throw new Error(`Connection failed as expected, but error message did not match /${spec.matches}/ (got: "${message}")`);
  }
  debugLog(`✓ Connection error matched expectation for: ${testName}`);
}

/**
 * Builds kubectl command argument parts for resource selection
 * @param {object} selector - The Kubernetes selector
 * @returns {object} - Object containing command argument parts
 */
const buildSelectorArgs = (selector) => {
  // Determine the resource kind, optionally qualified with API group
  let kindArg = selector.kind.toLowerCase();
  if (selector.apiVersion) {
    const parts = selector.apiVersion.split('/');
    if (parts.length === 2) {
      // e.g. "apps/v1" → qualify as "deployments.apps" to disambiguate
      kindArg = `${kindArg}.${parts[0]}`;
    }
    // core group (e.g. "v1") needs no qualification
  }

  // Add namespace if specified
  const namespaceArg = selector.metadata.namespace ? `-n ${selector.metadata.namespace}` : '';

  // Add context if specified
  const contextArg = selector.context ? `--context=${resolveEnvVarsInString(selector.context)}` : '';

  // Determine the selection method (name or labels)
  let selectorArg = '';
  if (selector.metadata.name) {
    selectorArg = selector.metadata.name;
  } else if (selector.metadata.labels && Object.keys(selector.metadata.labels).length > 0) {
    const labelSelectors = Object.entries(selector.metadata.labels)
      .map(([key, value]) => `${key}=${value}`)
      .join(',');
    selectorArg = `-l ${labelSelectors}`;
  } else {
    throw new Error('Either metadata.name or metadata.labels must be provided in Kubernetes selector');
  }

  return {
    kindArg,
    namespaceArg,
    selectorArg,
    contextArg
  };
}

module.exports = {
  executeTest,
  executeHttpTest,
  executeKubectlWait,
  executeCommandTest,
  executeHttpBodyComparisonTest,
  filterJsonByJsonPath,
  executePodHttpRequestViaPodExec,
  applySetVars,
  isConnectionError,
  validateConnectionError,
  createGeneratedBodyStream,
  openRequestBody,
  responseBodyPlan,
  parseCurlResponse
};

/**
 * Generic test executor - parses YAML test definition and dispatches to the appropriate test function
 * @param {string} yamlDefinition - The YAML string containing the test definition
 * @returns {Promise<boolean>} - Promise resolving to true when test passes, rejecting when it fails
 */
async function executeTest(yamlDefinition) {
  let testConfig;
  
  try {
    testConfig = yaml.load(yamlDefinition);
  } catch (parseError) {
    throw new Error(`Failed to parse test YAML definition: ${parseError.message}`);
  }

  if (!testConfig || typeof testConfig !== 'object') {
    throw new Error('Invalid test definition: expected a YAML object');
  }

  // Validate against schema before execution
  const { validateTestDefinitions } = require('./validate');
  validateTestDefinitions([testConfig]);

  // Dispatch to the appropriate test function based on what's defined
  if (testConfig.http) {
    debugLog('Detected HTTP test, dispatching to executeHttpTest');
    return executeHttpTest(testConfig);
  }
  
  if (testConfig.command) {
    debugLog('Detected command test, dispatching to executeCommandTest');
    return executeCommandTest(testConfig);
  }
  
  if (testConfig.wait) {
    debugLog('Detected wait test, dispatching to executeKubectlWait');
    return executeKubectlWait(testConfig.wait, testConfig.setVars);
  }
  
  if (testConfig.httpBodyComparison) {
    debugLog('Detected HTTP body comparison test, dispatching to executeHttpBodyComparisonTest');
    return executeHttpBodyComparisonTest(testConfig);
  }

  throw new Error('Unknown test type: test definition must contain one of: http, command, wait, httpBodyComparison');
}

/**
 * Helper function to get value at a given path array
 * @param {object} obj - The object to navigate
 * @param {Array} pathArray - Array of keys representing the path
 * @returns {any} - The value at the path, or undefined if not found
 */
function getValueAtPath(obj, pathArray) {
  return pathArray.reduce((acc, key) => (acc && acc[key] !== undefined) ? acc[key] : undefined, obj);
}

/**
 * Format differences into a human-readable string for HTTP body comparison
 * @param {Array} differences - Array of differences from deep-diff
 * @param {object} body1 - The first body (previous)
 * @param {object} body2 - The second body (current)
 * @returns {string} - Formatted difference string
 */
function formatHttpBodyDifferences(differences, body1, body2) {
  let output = '';
  const handledArrayPaths = new Set();

  differences.forEach(d => {
    const path = d.path.join('.');
    if (d.kind === 'A') {
      const arrayPath = d.path.join('.');
      if (!handledArrayPaths.has(arrayPath)) {
        const beforeArray = getValueAtPath(body1, d.path);
        const afterArray = getValueAtPath(body2, d.path);

        output += `• ${arrayPath}:\n\nBefore:\n${yaml.dump(beforeArray).trim().split('\n').join('\n')}\nAfter:\n${yaml.dump(afterArray).trim().split('\n').join('\n')}\n\n`;
        handledArrayPaths.add(arrayPath);
      }
    } else {
      // Check if this change is part of an already handled array
      const isPartOfHandledArray = Array.from(handledArrayPaths).some(arrayPath => path.startsWith(arrayPath));

      if (!isPartOfHandledArray) {
        switch (d.kind) {
          case 'E': // Edit
            output += `• ${path}: ${JSON.stringify(d.lhs)} => ${JSON.stringify(d.rhs)}\n`;
            break;
          case 'N': // New
            output += `• ${path}: Added ${JSON.stringify(d.rhs)}\n`;
            break;
          case 'D': // Deleted
            output += `• ${path}: Removed ${JSON.stringify(d.lhs)}\n`;
            break;
          default:
            output += `• ${path}: Changed\n`;
        }
      }
    }
  });

  return output;
}

/**
 * Filter JSON object by removing items specified by JSONPath expressions
 * @param {object} jsonObject - The JSON object to filter
 * @param {string[]} jsonPathsToRemove - Array of JSONPath expressions for items to remove
 * @returns {object} - A new object with specified items removed
 */
function filterJsonByJsonPath(jsonObject, jsonPathsToRemove) {
  if (!Array.isArray(jsonPathsToRemove) || jsonPathsToRemove.length === 0) {
    return jsonObject;
  }

  // Deep clone the object to avoid modifying the original
  let filteredObject = JSON.parse(JSON.stringify(jsonObject));

  for (const jsonPath of jsonPathsToRemove) {
    try {
      // Find all matches for this JSONPath
      const matches = JSONPath({ path: jsonPath, json: filteredObject, resultType: 'pointer' });

      // Sort pointers in reverse order to avoid index shifting issues when deleting
      matches.sort().reverse();

      for (const pointer of matches) {
        // Convert JSONPath pointer to property path array
        const pathSegments = pointer.replace(/^\//, '').split('/').filter(segment => segment !== '');

        if (pathSegments.length === 0) continue;

        // Navigate to parent object/array
        let current = filteredObject;
        let parent = null;
        let lastKey = null;

        for (let i = 0; i < pathSegments.length; i++) {
          parent = current;
          lastKey = pathSegments[i];

          // Handle array indices
          if (Array.isArray(current) && /^\d+$/.test(lastKey)) {
            lastKey = parseInt(lastKey, 10);
          }

          if (i === pathSegments.length - 1) {
            // This is the final key, delete it
            if (Array.isArray(parent) && typeof lastKey === 'number') {
              parent.splice(lastKey, 1);
            } else if (typeof parent === 'object' && parent !== null) {
              delete parent[lastKey];
            }
            break;
          } else {
            current = current[lastKey];
            if (current === undefined || current === null) {
              break;
            }
          }
        }
      }
    } catch (error) {
      debugLog(`Warning: Failed to remove JSONPath "${jsonPath}": ${error.message}`);
    }
  }

  return filteredObject;
}

/**
 * Deep comparison of two values (objects, arrays, primitives)
 */
function deepCompare(obj1, obj2) {
  // Direct equality
  if (obj1 === obj2) return true;

  // If either value is not an object or is null
  if (typeof obj1 !== 'object' || obj1 === null ||
    typeof obj2 !== 'object' || obj2 === null) {
    return false;
  }

  // Check if both are arrays
  if (Array.isArray(obj1) && Array.isArray(obj2)) {
    if (obj1.length !== obj2.length) return false;

    for (let i = 0; i < obj1.length; i++) {
      if (!deepCompare(obj1[i], obj2[i])) return false;
    }

    return true;
  }

  // If one is an array but the other isn't
  if (Array.isArray(obj1) || Array.isArray(obj2)) return false;

  // Compare object properties
  const keys1 = Object.keys(obj1);
  const keys2 = Object.keys(obj2);

  if (keys1.length !== keys2.length) return false;

  for (const key of keys1) {
    if (!keys2.includes(key)) return false;
    if (!deepCompare(obj1[key], obj2[key])) return false;
  }

  return true;
}

/**
 * Sleep function for async/await
 */
async function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Find a free port on the local machine
 * @returns {Promise<number>} - A free port number
 */
async function findFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
    server.on('error', reject);
  });
}

/**
 * Compare a value against an expected value using specified comparator
 * @param {any} actual - The actual value to check
 * @param {object} comparison - The comparison configuration
 * @param {string} description - Optional description for logging
 * @throws {Error} - Throws error if comparison fails
 */
function compareValue(actual, comparison, description = 'Value') {
  // Convert non-string values to string for contains and matches operations
  const actualAsString = typeof actual === 'string' ? actual : JSON.stringify(actual);
  let result = false;

  switch (comparison.comparator) {
    case 'exists':
      result = actual !== undefined && actual !== null;
      debugLog(`${description} ${comparison.negate ? 'should not exist' : 'should exist'}: ${result ? 'exists' : 'does not exist'}`);
      break;

    case 'equals':
      result = deepCompare(actual, comparison.value);
      debugLog(`${description} ${comparison.negate ? 'should not equal' : 'should equal'} ${JSON.stringify(comparison.value)} (found ${actual}): ${result ? 'match' : 'no match'}`);
      break;

    case 'contains':
      result = actualAsString.includes(String(comparison.value));
      debugLog(`${description} ${comparison.negate ? 'should not contain' : 'should contain'} "${comparison.value}" (found ${actual}): ${result ? 'contains' : 'does not contain'}`);
      break;

    case 'matches':
      result = new RegExp(comparison.value).test(actualAsString);
      debugLog(`${description} ${comparison.negate ? 'should not match' : 'should match'} /${comparison.value}/ (found ${actual}): ${result ? 'matches' : 'does not match'}`);
      break;

    case 'greaterThan':
      result = Number(actual) > Number(comparison.value);
      debugLog(`${description} ${comparison.negate ? 'should not be greater than' : 'should be greater than'} ${comparison.value} (found ${actual}): ${result ? 'greater than' : 'not greater than'}`);
      break;

    case 'lessThan':
      result = Number(actual) < Number(comparison.value);
      debugLog(`${description} ${comparison.negate ? 'should not be less than' : 'should be less than'} ${comparison.value} (found ${actual}): ${result ? 'less than' : 'not less than'}`);
      break;

    default:
      throw new Error(`Unknown comparator: ${comparison.comparator}`);
  }

  // If negate is true, invert the result
  const finalResult = comparison.negate ? !result : result;

  if (!finalResult) {
    const operation = comparison.negate ? `not ${comparison.comparator}` : comparison.comparator;
    const valueStr = comparison.comparator !== 'exists' ? ` ${JSON.stringify(comparison.value)}` : '';
    throw new Error(`${description} comparison failed: expected to ${operation}${valueStr}, found ${actualAsString}`);
  }
}

/**
 * Resolve environment variables in a URL
 * @param {*} url
 * @returns
 */
function resolveEnvVarsInString(value) {
  return value.replace(/\$\{?([A-Z_][A-Z0-9_]*)\}?/gi, (match, varName) => {
    const resolved = process.env[varName];
    if (resolved === undefined) {
      console.warn(`Warning: Environment variable ${varName} is not set`);
      return match;
    }
    return resolved;
  });
}

function resolveEnvVarsInUrl(url) {
  return resolveEnvVarsInString(url);
}

/**
 * Apply setVars rules to extract values from test response data and store them in process.env.
 *
 * Supported extraction sources by test type:
 *
 *   HTTP:    jsonPath, header, statusCode, body, regex
 *   Command: jsonPath, stdout, stderr, exitCode, regex
 *   Wait:    value
 *
 * @param {object} setVars - Map of variable names to extraction rules
 * @param {object} data    - The response/result data from the test execution
 * @param {string} testType - One of 'http', 'command', 'wait'
 */
function applySetVars(setVars, data, testType) {
  if (!setVars || typeof setVars !== 'object') return;

  for (const [varName, rule] of Object.entries(setVars)) {
    let value;

    if (rule.jsonPath) {
      // HTTP: extract from body; Command: extract from parsed JSON stdout
      if (testType !== 'http' && testType !== 'command') {
        throw new Error(`setVars "${varName}": "jsonPath" source is not valid for ${testType} tests`);
      }
      const jsonData = testType === 'http'
        ? (typeof data.body === 'string' ? JSON.parse(data.body) : data.body)
        : data.json;
      if (!jsonData) {
        throw new Error(`setVars "${varName}": no JSON data available for jsonPath extraction`);
      }
      const results = JSONPath({ path: rule.jsonPath, json: jsonData });
      if (!results.length) {
        throw new Error(`setVars "${varName}": jsonPath "${rule.jsonPath}" returned no results`);
      }
      value = results.length === 1 ? results[0] : results;

    } else if (rule.header) {
      if (testType !== 'http') {
        throw new Error(`setVars "${varName}": "header" source is only valid for http tests`);
      }
      value = data.headers?.[rule.header.toLowerCase()];

    } else if (rule.statusCode === true) {
      if (testType !== 'http') {
        throw new Error(`setVars "${varName}": "statusCode" source is only valid for http tests`);
      }
      value = data.statusCode;

    } else if (rule.body === true) {
      if (testType !== 'http') {
        throw new Error(`setVars "${varName}": "body" source is only valid for http tests`);
      }
      value = typeof data.body === 'string' ? data.body : JSON.stringify(data.body);

    } else if (rule.stdout === true) {
      if (testType !== 'command') {
        throw new Error(`setVars "${varName}": "stdout" source is only valid for command tests`);
      }
      value = data.stdout;

    } else if (rule.stderr === true) {
      if (testType !== 'command') {
        throw new Error(`setVars "${varName}": "stderr" source is only valid for command tests`);
      }
      value = data.stderr;

    } else if (rule.exitCode === true) {
      if (testType !== 'command') {
        throw new Error(`setVars "${varName}": "exitCode" source is only valid for command tests`);
      }
      value = data.exitCode;

    } else if (rule.value === true) {
      if (testType !== 'wait') {
        throw new Error(`setVars "${varName}": "value" source is only valid for wait tests`);
      }
      value = data.extractedValue;

    } else if (rule.regex) {
      if (testType === 'wait') {
        throw new Error(`setVars "${varName}": "regex" source is not valid for wait tests`);
      }

      // Determine the text to search
      let text;
      if (testType === 'http') {
        text = typeof data.body === 'string' ? data.body : JSON.stringify(data.body);
      } else if (testType === 'command') {
        const source = rule.regex.source || 'stdout';
        if (source !== 'stdout' && source !== 'stderr') {
          throw new Error(`setVars "${varName}": regex source must be "stdout" or "stderr", got "${source}"`);
        }
        text = data[source];
      }

      if (text === undefined || text === null) {
        throw new Error(`setVars "${varName}": no text available for regex extraction`);
      }

      const re = new RegExp(rule.regex.pattern);
      const match = re.exec(text);
      if (!match) {
        throw new Error(`setVars "${varName}": regex "${rule.regex.pattern}" did not match`);
      }
      const group = rule.regex.group ?? 1;
      value = match[group];
      if (value === undefined) {
        throw new Error(`setVars "${varName}": regex capture group ${group} not found in match`);
      }

    } else {
      throw new Error(`setVars "${varName}": unknown extraction rule: ${JSON.stringify(rule)}`);
    }

    if (value === undefined || value === null) {
      throw new Error(`setVars "${varName}": extracted value is null or undefined`);
    }

    const strValue = typeof value === 'string' ? value : JSON.stringify(value);
    process.env[varName] = strValue.trim();
    debugLog(`setVars: ${varName}=${strValue}`);
  }
}

/**
 * Discover the LoadBalancer IP and port for a Kubernetes service
 * @param {object} selector - The Kubernetes selector for the service
 * @param {number|string} portSpec - Optional port specification (port number, name, or index)
 * @returns {Promise<object>} - Object with { ip, port } properties
 */
async function discoverServiceLoadBalancerIpAndPort(selector, portSpec) {
  if (!selector || selector.kind !== 'Service') {
    throw new Error('Selector must be of kind "Service" for LoadBalancer IP discovery');
  }

  const selectorArgs = buildSelectorArgs(selector);
  const { kindArg, namespaceArg, selectorArg, contextArg } = selectorArgs;

  // Build kubectl command to get the service in JSON format
  const cmd = `kubectl ${contextArg} ${namespaceArg} get ${kindArg} ${selectorArg} -o json`;
  debugLog(`Discovering LoadBalancer IP and port: ${cmd}`);

  try {
    const result = execSync(cmd, { encoding: 'utf8' });
    const service = JSON.parse(result);

    // Extract LoadBalancer IP
    const ip = service.status?.loadBalancer?.ingress?.[0]?.ip ||
      service.status?.loadBalancer?.ingress?.[0]?.hostname;

    if (!ip) {
      throw new Error(`No LoadBalancer IP/hostname found for service ${selector.metadata.namespace || 'default'}/${selector.metadata.name || '<selector>'}`);
    }

    // Extract port
    const ports = service.spec?.ports || [];

    if (ports.length === 0) {
      throw new Error(`No ports defined for service ${selector.metadata.namespace || 'default'}/${selector.metadata.name || '<selector>'}`);
    }

    let port;

    if (portSpec !== undefined) {
      // Port specified - find the matching port
      if (typeof portSpec === 'number') {
        // Port specified as a number - match by port number
        const matchedPort = ports.find(p => p.port === portSpec);
        if (matchedPort) {
          port = matchedPort.port;
        } else {
          // Maybe it's an index?
          if (portSpec >= 0 && portSpec < ports.length) {
            port = ports[portSpec].port;
          } else {
            throw new Error(`Port ${portSpec} not found in service`);
          }
        }
      } else if (typeof portSpec === 'string') {
        // Port specified as a string - match by name
        const matchedPort = ports.find(p => p.name === portSpec);
        if (matchedPort) {
          port = matchedPort.port;
        } else {
          throw new Error(`Port with name "${portSpec}" not found in service`);
        }
      }
    } else {
      // No port specified - use the first port
      port = ports[0].port;
      if (ports.length > 1) {
        debugLog(`Multiple ports available, using first port: ${port}`);
      }
    }

    debugLog(`Discovered LoadBalancer IP: ${ip}, port: ${port}`);
    return { ip, port };
  } catch (error) {
    if (error.message.includes('Port') || error.message.includes('LoadBalancer')) {
      throw error;
    }
    throw new Error(`Failed to discover LoadBalancer IP and port: ${error.message}`);
  }
}

// ── Large request and response bodies ──────────────────────────────────────

/**
 * Mark an error as permanent: retrying the test cannot fix it (e.g. a missing
 * http.bodyFile), so the runner reports it after the first attempt instead of
 * retrying until the retries/maxtime budget runs out.
 */
function nonRetryable(error) {
  error.retryable = false;
  return error;
}

/**
 * The error for an http.bodyFile that cannot be sent. It names the resolved
 * path and is non-retryable.
 */
function bodyFileError(filePath, cause) {
  if (!cause) {
    return nonRetryable(new Error(`http.bodyFile is not a regular file: ${filePath}`));
  }
  if (cause.code === 'ENOENT') {
    return nonRetryable(new Error(`http.bodyFile not found: ${filePath}`));
  }
  return nonRetryable(new Error(`http.bodyFile cannot be read: ${filePath} (${cause.code || cause.message})`));
}

const GENERATED_BODY_BLOCK_BYTES = 64 * 1024;

/**
 * Stream exactly `size` bytes: `fill` repeated, ending with `suffix`. Sizes
 * are UTF-8 bytes, and the last repetition of `fill` is cut short to fit.
 * Every chunk is a slice of one block holding a whole number of `fill`
 * repetitions, so the pattern runs on across chunks and memory stays at one
 * block whatever `size` is.
 */
function createGeneratedBodyStream({ size, fill = 'a', suffix = '' }) {
  const suffixBytes = Buffer.from(suffix, 'utf8');
  const fillBytes = Buffer.from(fill, 'utf8');
  let fillerLeft = size - suffixBytes.length;
  if (!Number.isSafeInteger(size) || fillerLeft < 0 || (fillerLeft > 0 && fillBytes.length === 0)) {
    throw nonRetryable(new Error(
      `http.bodyGenerate cannot produce ${size} bytes from fill ${JSON.stringify(fill)} and a ${suffixBytes.length}-byte suffix`
    ));
  }
  const repetitions = Math.max(1, Math.floor(GENERATED_BODY_BLOCK_BYTES / Math.max(1, fillBytes.length)));
  const block = Buffer.alloc(repetitions * fillBytes.length, fillBytes);
  let suffixPending = suffixBytes.length > 0;

  return new Readable({
    read() {
      if (fillerLeft > 0) {
        const n = Math.min(fillerLeft, block.length);
        fillerLeft -= n;
        this.push(n === block.length ? block : block.subarray(0, n));
      } else if (suffixPending) {
        suffixPending = false;
        this.push(suffixBytes);
      } else {
        this.push(null);
      }
    },
  });
}

/**
 * Open the body named by http.bodyFile or http.bodyGenerate. Returns null
 * when the test has neither (an inline `body` is sent as before), otherwise
 * { stream, size, source }: the bytes to send, their exact length (for
 * Content-Length) and a label for messages. The file is opened here, before
 * any request, so a missing or unreadable file is reported as a
 * configuration error rather than mistaken for a connection failure.
 * The caller must destroy the stream when the request is over.
 */
async function openRequestBody(httpConfig) {
  if (typeof httpConfig.bodyFile === 'string') {
    const filePath = path.resolve(httpConfig.bodyFile);
    let handle;
    try {
      handle = await fsp.open(filePath, 'r');
    } catch (error) {
      throw bodyFileError(filePath, error);
    }
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw bodyFileError(filePath);
      }
      return { stream: handle.createReadStream(), size: stat.size, source: `bodyFile ${filePath}` };
    } catch (error) {
      await handle.close().catch(() => {});
      throw error.retryable === false ? error : bodyFileError(filePath, error);
    }
  }

  if (httpConfig.bodyGenerate) {
    const spec = httpConfig.bodyGenerate;
    return { stream: createGeneratedBodyStream(spec), size: spec.size, source: `bodyGenerate (${spec.size} bytes)` };
  }

  return null;
}

/**
 * Pass a request body through one chunk per event-loop turn. Piped straight
 * into a request, each chunk is written as soon as it is read; when a server
 * answers before reading the whole body (a 413, a WAF block) and closes the
 * connection, the next write then fails with EPIPE / ECONNRESET before Node
 * reads the response, and the test sees a "connection error" instead of the
 * status code. Handing each chunk on from setImmediate (the check phase) lets
 * the poll phase read a response that has arrived first.
 */
function yieldBetweenChunks(source) {
  return pipeline(
    source,
    new Transform({
      transform(chunk, _encoding, callback) {
        setImmediate(callback, null, chunk);
      },
    }),
    () => {} // errors surface on the returned stream
  );
}

/**
 * Copy of `headers` with Content-Length set for a streamed body, unless the
 * test sets Content-Length or Transfer-Encoding itself (e.g. to send the body
 * chunked).
 */
function withContentLength(headers, size) {
  const names = Object.keys(headers).map((name) => name.toLowerCase());
  if (names.includes('content-length') || names.includes('transfer-encoding')) {
    return headers;
  }
  return { ...headers, 'Content-Length': String(size) };
}

// The response body is read in full (buffered), as before expect.bodySize.
const BUFFERED_RESPONSE = { measureSize: false, keepBody: true };

/**
 * How much of the response body a test needs. With expect.bodySize the body
 * is streamed and its bytes counted; it is also kept (and decoded) only when
 * a body assertion or a setVars rule reads it. Otherwise it is never held in
 * memory, so a test that asserts only statusCode, headers and bodySize can
 * receive a response of any size.
 * @param {object} test - Test (or httpBodyComparison request) config
 * @returns {{measureSize: boolean, keepBody: boolean}}
 */
function responseBodyPlan(test) {
  const expect = test.expect || {};
  if (expect.bodySize === undefined) {
    return BUFFERED_RESPONSE;
  }
  const readsBody = ['body', 'bodyContains', 'bodyRegex', 'bodyJsonPath'].some((key) => expect[key] !== undefined)
    || Object.values(test.setVars || {}).some((rule) =>
      rule && (rule.jsonPath !== undefined || rule.body === true || rule.regex !== undefined));
  return { measureSize: true, keepBody: readsBody };
}

// Bytes of an unbuffered response body kept for the failure report.
const BODY_PREVIEW_BYTES = 4096;

/**
 * Decode a response body the way axios decodes a buffered one: UTF-8 text
 * without a BOM, parsed as JSON when it is JSON.
 */
function decodeResponseBody(bytes) {
  let text = bytes.toString('utf8');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  if (!text) {
    return text;
  }
  try {
    return JSON.parse(text);
  } catch (_) {
    return text;
  }
}

/**
 * Read a streamed response body and count its bytes. With keepBody the body
 * is collected and decoded; otherwise only its first BODY_PREVIEW_BYTES are
 * kept, for the failure report, and `truncated` says whether that is all of it.
 */
async function readResponseBody(stream, keepBody) {
  const chunks = [];
  let size = 0;
  let kept = 0;
  try {
    for await (const chunk of stream) {
      size += chunk.length;
      if (keepBody) {
        chunks.push(chunk);
      } else if (kept < BODY_PREVIEW_BYTES) {
        const part = Buffer.from(chunk.subarray(0, BODY_PREVIEW_BYTES - kept));
        chunks.push(part);
        kept += part.length;
      }
    }
  } catch (error) {
    throw new Error(`Response body failed after ${size} bytes: ${error.message}`);
  }
  const bytes = Buffer.concat(chunks);
  if (keepBody) {
    return { size, body: decodeResponseBody(bytes), truncated: false };
  }
  return { size, body: bytes.toString('utf8'), truncated: size > kept };
}

/**
 * Async counterpart of execSync(cmd, { encoding: 'utf8' }) that streams
 * `input` to the command's stdin. Resolves with stdout; a non-zero exit
 * rejects with an error carrying `status`, `stdout` and `stderr`, like
 * execSync's, so callers can parse a partial response the same way. A failure
 * to read `input` rejects with an error flagged `inputError`.
 */
function execWithStdin(cmd, input) {
  return new Promise((resolve, reject) => {
    // Own process group, registered with the attempt: a timed-out attempt kills it.
    const child = trackChild(spawn(cmd, { shell: true, stdio: ['pipe', 'pipe', 'pipe'], ...groupSpawnOptions() }));
    const stdout = [];
    const stderr = [];
    let inputError = null;

    child.stdout.on('data', (chunk) => stdout.push(chunk));
    child.stderr.on('data', (chunk) => stderr.push(chunk));
    // EPIPE: the command exited before reading all of its input. Its exit
    // status, handled below, says why.
    child.stdin.on('error', () => input.unpipe(child.stdin));
    input.once('error', (error) => {
      inputError = error;
      child.kill();
    });
    input.pipe(child.stdin);

    child.on('error', (error) => {
      input.destroy();
      reject(error);
    });
    child.on('close', (status, signal) => {
      input.destroy();
      if (inputError) {
        reject(Object.assign(new Error(`Failed to read the request body: ${inputError.message}`), { inputError: true }));
        return;
      }
      const out = Buffer.concat(stdout).toString('utf8');
      const err = Buffer.concat(stderr).toString('utf8');
      if (status === 0) {
        resolve(out);
        return;
      }
      reject(Object.assign(new Error(`Command failed: ${cmd}${err ? `\n${err}` : ''}`), { status, signal, stdout: out, stderr: err }));
    });
  });
}

/**
 * HTTP test executor - throws on failure following Mocha conventions
 * @param {object} test - The test configuration
 * @returns {Promise<void>} - Promise resolving when test passes, rejecting when it fails
 */
async function executeHttpTest(test) {
  if (!test.http) {
    throw new Error('HTTP configuration missing for HTTP test');
  }

  // setVars requires expect to be present
  if (test.setVars && !test.expect) {
    throw new Error('setVars requires "expect" to be defined on the test');
  }

  // Auto-discover LoadBalancer IP and port if URL is not set, source type is local, and kind is Service
  if (!test.http.url && test.source.type === 'local' && test.source.selector && test.source.selector.kind === 'Service') {
    debugLog('Auto-discovering LoadBalancer IP and port for Service');
    const { ip, port } = await discoverServiceLoadBalancerIpAndPort(test.source.selector, test.http.port);
    const scheme = test.http.scheme || 'http';
    test.http.url = `${scheme}://${ip}:${port}`;
    debugLog(`Auto-discovered URL: ${test.http.url}`);
  }

  test.http.url = resolveEnvVarsInUrl(test.http.url);// Resolve environment variables in URL
  // Resolve environment variables in the path (consistent with url/headers/body/params)
  if (typeof test.http.path === 'string') {
    test.http.path = resolveEnvVarsInString(test.http.path);
  }
  test.http.method = test.http.method || 'GET';

  // If the url contains a path component (beyond '/'), extract it and prepend it to the explicit
  // path field so that both forms below are equivalent:
  //   form 1:  url: "http://host:80"    path: /post
  //   form 2:  url: "http://host:80/post"              (no explicit path)
  if (test.http.url) {
    const parsedUrl = new URL(test.http.url);
    const urlPath = parsedUrl.pathname + (parsedUrl.search || '');
    if (urlPath && urlPath !== '/') {
      // Strip the path/query from the base url
      test.http.url = `${parsedUrl.protocol}//${parsedUrl.host}`;
      // Prepend the extracted path to any explicit path (avoid double slashes)
      const explicitPath = test.http.path || '';
      test.http.path = urlPath.replace(/\/$/, '') + (explicitPath ? (explicitPath.startsWith('/') ? explicitPath : '/' + explicitPath) : '');
    }
  }

  test.http.path = test.http.path || '/';

  // Resolve environment variables in headers
  if (test.http.headers && typeof test.http.headers === 'object') {
    for (const [key, value] of Object.entries(test.http.headers)) {
      if (typeof value === 'string') {
        test.http.headers[key] = resolveEnvVarsInString(value);
      }
    }
  }

  // Resolve environment variables in the request body
  if (typeof test.http.body === 'string') {
    test.http.body = resolveEnvVarsInString(test.http.body);
  }

  // Resolve environment variables in the bodyFile path. The file's contents
  // are never substituted: they are sent byte for byte.
  if (typeof test.http.bodyFile === 'string') {
    test.http.bodyFile = resolveEnvVarsInString(test.http.bodyFile);
  }

  // Resolve environment variables in query params (keys and string values)
  if (test.http.params && typeof test.http.params === 'object') {
    const resolvedParams = {};
    for (const [key, value] of Object.entries(test.http.params)) {
      const resolvedKey = resolveEnvVarsInString(key);
      resolvedParams[resolvedKey] = typeof value === 'string' ? resolveEnvVarsInString(value) : value;
    }
    test.http.params = resolvedParams;
  }

  // Create a descriptive test name
  let testName = `${test.http.method} ${test.http.url}${test.http.path}`;
  if (test.source.type === 'pod' && test.source.selector) {
    testName += ` (via pod ${test.source.selector.metadata.namespace || 'default'}/${test.source.selector.metadata.name || '<selector>'})`;
  }

  let response;
  const expectConnErr = test.expect && test.expect.connectionError;

  try {
    debugLog(`Executing HTTP test: ${testName}`);
    debugLog(`Request details: ${JSON.stringify({
      method: test.http.method,
      url: test.http.url + test.http.path,
      headers: test.http.headers || {},
      params: test.http.params || {},
      body: test.http.body || null,
      bodyFile: test.http.bodyFile,
      bodyGenerate: test.http.bodyGenerate,
      sourceType: test.source.type
    }, null, 2)}`);

    // Check a bodyFile before any request or kubectl call: a missing file
    // fails at once, with a non-retryable error. The executors open it again
    // to send it.
    const requestBody = await openRequestBody(test.http);
    if (requestBody) {
      requestBody.stream.destroy();
    }

    // Dispatch the request. When `expect.connectionError` is set, a thrown
    // transport-level failure (DNS/TCP/TLS) is the success condition rather than
    // a test error, so we intercept it here before the outer catch records a
    // failure. Configuration errors (e.g. an unreadable cert) are NOT connection
    // errors and still fail loudly.
    try {
      if (test.source.type === 'local') {
        debugLog('Using local HTTP client');
        response = await executeLocalHttpRequest(test.http, responseBodyPlan(test));
      } else if (test.source.type === 'pod') {
        if (!test.source.selector) {
          throw new Error('Kubernetes selector is required for pod-based tests');
        }

        debugLog(`Using kubectl debug to access pod ${JSON.stringify(test.source.selector)}`);
        response = await executePodHttpRequest(test);
      } else {
        throw new Error(`Unsupported source type: ${test.source.type}`);
      }
    } catch (requestError) {
      if (expectConnErr && isConnectionError(requestError)) {
        // The connection failed, which is exactly what the test asserted.
        validateConnectionError(requestError, test.expect.connectionError, testName);
        debugLog(`Test passed (connection failed as expected): ${testName}`);
        return true;
      }
      throw requestError;
    }

    // A response was received. If a connection error was expected, that's a failure.
    if (expectConnErr) {
      throw new Error(
        `Expected the connection to fail, but the request succeeded with status code ${response.statusCode}`
      );
    }

    // Log the response details at debug level
    debugLog(`Response received: ${JSON.stringify({
      statusCode: response.statusCode,
      headers: response.headers,
      body: response.body,
      bodySize: response.bodySize
    }, null, 2)}`);

    // Validate expectations - this will throw if validation fails
    validateHttpExpectations(response, test.expect, testName);

    // Apply setVars after successful validation
    if (test.setVars) {
      applySetVars(test.setVars, response, 'http');
    }

    debugLog(`Test passed: ${testName}`);
  } catch (error) {
    debugLog(`Test failed: ${testName}`);
    debugLog(error?.message || String(error));
    attachObserved(error, {
      type: 'http',
      request: {
        method: test.http.method,
        url: (test.http.url || '') + (test.http.path || ''),
        headers: test.http.headers || {},
        body: test.http.body || null,
        ...(test.http.bodyFile !== undefined && { bodyFile: test.http.bodyFile }),
        ...(test.http.bodyGenerate !== undefined && { bodyGenerate: test.http.bodyGenerate }),
      },
      response: response
        ? {
          statusCode: response.statusCode,
          headers: response.headers,
          body: response.body,
          // An unbuffered body (expect.bodySize alone) is only a preview.
          ...(response.bodySize !== undefined && { bodySize: response.bodySize, bodyTruncated: !!response.bodyTruncated }),
        }
        : null,
    });
    throw error; // Re-throw so the runner records the failure (and the observed snapshot)
  }
  return true;
}

/**
 * Execute an HTTP request locally
 * @param {object} httpConfig - The HTTP request configuration
 * @param {object} [plan] - How to read the response body (see responseBodyPlan)
 * @returns {Promise<object>} - The response object
 */
async function executeLocalHttpRequest(httpConfig, plan = BUFFERED_RESPONSE) {
  debugLog(`Executing local HTTP request: ${httpConfig.method} ${httpConfig.url}${httpConfig.path}`);

  // Configure HTTPS Agent with certificates if provided
  let httpsAgent;
  if (httpConfig.url.startsWith('https://')) {
    const agentOptions = {
      rejectUnauthorized: !httpConfig.skipSslVerification
    };

    // Add certificate and key if provided
    if (httpConfig.cert || httpConfig.key || httpConfig.ca) {
      debugLog('Using SSL certificates for HTTPS request');

      if (httpConfig.cert) {
        try {
          agentOptions.cert = fs.readFileSync(httpConfig.cert);
          debugLog(`Loaded certificate from ${httpConfig.cert}`);
        } catch (error) {
          debugLog(`Failed to read certificate file: ${error}`);
          throw new Error(`Failed to read certificate file: ${error}`);
        }
      }

      if (httpConfig.key) {
        try {
          agentOptions.key = fs.readFileSync(httpConfig.key);
          debugLog(`Loaded key from ${httpConfig.key}`);
        } catch (error) {
          debugLog(`Failed to read key file: ${error}`);
          throw new Error(`Failed to read key file: ${error}`);
        }
      }

      if (httpConfig.ca) {
        try {
          agentOptions.ca = fs.readFileSync(httpConfig.ca);
          debugLog(`Loaded CA certificate from ${httpConfig.ca}`);
        } catch (error) {
          debugLog(`Failed to read CA certificate file: ${error}`);
          throw new Error(`Failed to read CA certificate file: ${error}`);
        }
      }
    }

    httpsAgent = new https.Agent(agentOptions);
  }

  if (httpConfig.skipSslVerification) {
    debugLog(`SSL certificate verification is disabled`);
  }

  // A bodyFile / bodyGenerate body is streamed, never read into memory.
  const requestBody = await openRequestBody(httpConfig);
  let requestBodyError = null;
  if (requestBody) {
    debugLog(`Streaming request body from ${requestBody.source}`);
    requestBody.stream.once('error', (error) => { requestBodyError = error; });
  }

  // The response is read as a stream to count its size (expect.bodySize),
  // and whenever the request body is streamed: axios then settles as soon as
  // the response headers arrive, so a server that answers before reading the
  // whole body (and closes the connection) is still reported with its status
  // instead of an EPIPE from the unfinished upload.
  const streamResponse = plan.measureSize || requestBody !== null;

  try {
    const response = await axios({
      method: httpConfig.method.toLowerCase(),
      url: `${httpConfig.url}${httpConfig.path}`,
      headers: requestBody
        ? withContentLength(httpConfig.headers || {}, requestBody.size)
        : httpConfig.headers || {},
      params: httpConfig.params || {},
      maxRedirects: httpConfig.maxRedirects || 0,
      data: requestBody ? yieldBetweenChunks(requestBody.stream) : httpConfig.body,
      // -1 (no limit, also axios' default) so a large body is never capped
      maxBodyLength: -1,
      maxContentLength: -1,
      ...(streamResponse && { responseType: 'stream' }),
      httpsAgent,
      validateStatus: () => true // Don't throw error on non-2xx status codes
    });

    debugLog(`Response received with status code: ${response.status}`);

    if (streamResponse) {
      const { size, body, truncated } = await readResponseBody(response.data, plan.keepBody);
      // Destroyed so that aborting an unfinished upload below cannot make
      // axios emit an unhandled 'error' on this stream.
      response.data.destroy();
      debugLog(`Response body: ${size} bytes${plan.keepBody ? '' : ' (counted, not buffered)'}`);
      return {
        statusCode: response.status,
        headers: response.headers,
        body,
        ...(plan.measureSize && { bodySize: size }),
        ...(truncated && { bodyTruncated: true }),
      };
    }

    return {
      statusCode: response.status,
      headers: response.headers,
      body: response.data,
    };
  } catch (error) {
    debugLog(`Request failed: ${error.message}`);
    // axios reports a failed body read as a failed request (no response),
    // which would pass for a connection error. Report it as what it is.
    if (requestBodyError) {
      throw new Error(`Failed to read the request body from ${requestBody.source}: ${requestBodyError.message}`);
    }
    throw error;
  } finally {
    if (requestBody) {
      requestBody.stream.destroy();
    }
  }
}

/**
 * Execute an HTTP request from within a Kubernetes pod
 * @param {object} test - The test configuration
 * @returns {Promise<object>} - The response object
 */
async function executePodHttpRequest(test) {
  if (!test.source.selector || !test.http) {
    throw new Error('Kubernetes selector and HTTP configuration are required for pod tests');
  }

  // Check if port-forward mode is requested
  if (test.source.usePortForward) {
    debugLog('Using port-forward mode for pod HTTP request');
    return executePodHttpRequestViaPortForward(test);
  }

  // Check if pod-exec mode is requested
  if (test.source.usePodExec) {
    debugLog('Using pod-exec mode for pod HTTP request');
    return executePodHttpRequestViaPodExec(test);
  }

  const selector = test.source.selector;
  const container = test.source.container;
  const httpConfig = test.http;

  try {
    debugLog(`Executing HTTP request via pod: ${httpConfig.method} ${httpConfig.url}${httpConfig.path}`);

    // Execute the Node.js HTTP request in the pod
    const stdout = await debugPodWithHttpRequest(
      { ...selector, kind: 'Pod' }, // Ensure kind is set to Pod
      httpConfig,
      container,
      responseBodyPlan(test)
    );

    debugLog(`Debug output raw length: ${stdout.length} bytes`);

    try {
      // Find the JSON response in the output using regex to be more robust
      const responseRegex = /HTTP_RESPONSE_START\s+([\s\S]*?)\s+HTTP_RESPONSE_END/;
      const match = stdout.match(responseRegex);

      if (!match || !match[1]) {
        debugLog(`Full pod debug output:\n${stdout}`);
        throw new Error('Could not find HTTP response markers in the output');
      }

      const jsonResponse = match[1].trim();
      debugLog(`Extracted JSON response (${jsonResponse.length} bytes)`);

      try {
        const response = JSON.parse(jsonResponse);
        debugLog(`Successfully parsed response from pod execution`);
        return response;
      } catch (jsonError) {
        debugLog(`Failed to parse JSON: ${jsonError.message}`);
        debugLog(`JSON content: ${jsonResponse}`);
        throw new Error(`Failed to parse JSON response: ${jsonError.message}`);
      }
    } catch (parseError) {
      debugLog(`Failed to parse response: ${parseError.message || String(parseError)}`);
      throw new Error(`Failed to parse response: ${parseError.message || String(parseError)}`);
    }
  } catch (error) {
    debugLog(`Failed to execute pod-based request: ${error?.message || String(error)}`);
    throw new Error(`Failed to execute pod-based request: ${error?.message || String(error)}`);
  }
}

/**
 * Execute an HTTP request via kubectl port-forward
 * This avoids creating ephemeral containers and is more reliable for repeated calls
 * @param {object} test - The test configuration
 * @returns {Promise<object>} - The response object
 */
async function executePodHttpRequestViaPortForward(test) {
  const selector = test.source.selector;
  const httpConfig = test.http;
  const namespace = selector.metadata.namespace;
  const context = selector.context ? resolveEnvVarsInString(selector.context) : selector.context;

  // Parse the URL to extract the target port
  const url = require('url');
  const parsedUrl = url.parse(httpConfig.url);
  const targetPort = parsedUrl.port || (parsedUrl.protocol === 'https:' ? 443 : 80);

  debugLog(`Executing HTTP request via port-forward: ${httpConfig.method} ${httpConfig.url}${httpConfig.path}`);

  // Find the resource to port-forward to
  // kubectl port-forward supports: pod/name, deployment/name, service/name, etc.
  let portForwardTarget;
  const kind = selector.kind ? selector.kind.toLowerCase() : 'pod';
  
  if (selector.metadata.name) {
    // Use the kind prefix for non-pod resources (deployment/, service/, etc.)
    if (kind === 'pod') {
      portForwardTarget = selector.metadata.name;
    } else {
      portForwardTarget = `${kind}/${selector.metadata.name}`;
    }
    debugLog(`Using port-forward target: ${portForwardTarget}`);
  } else if (selector.metadata.labels && Object.keys(selector.metadata.labels).length > 0) {
    // For label selectors, we need to find an actual pod name
    const labelSelector = labelsToSelectorString(selector.metadata.labels);
    const getPodCmd = `kubectl ${context ? `--context=${context}` : ''} -n ${namespace} get pods -l ${labelSelector} -o jsonpath='{.items[0].metadata.name}'`;
    debugLog(`Pod finder command: ${getPodCmd}`);

    try {
      const podOutput = execSync(getPodCmd, { encoding: 'utf8' });
      portForwardTarget = podOutput.trim().replace(/^'|'$/g, '');
    } catch (e) {
      throw new Error(`Failed to find pod with labels ${labelSelector} in namespace ${namespace}: ${e.message}`);
    }

    if (!portForwardTarget) {
      throw new Error(`No pods found matching labels ${labelSelector} in namespace ${namespace}`);
    }

    debugLog(`Found pod ${portForwardTarget} for port-forward`);
  } else {
    throw new Error('Either metadata.name or metadata.labels must be provided in Kubernetes selector');
  }

  // Find a free local port
  const localPort = await findFreePort();
  debugLog(`Using local port ${localPort} for port-forward to ${targetPort}`);

  // Build port-forward command arguments
  const args = [];
  if (context) {
    args.push(`--context=${context}`);
  }
  args.push('-n', namespace, 'port-forward', portForwardTarget, `${localPort}:${targetPort}`);

  debugLog(`Starting port-forward: kubectl ${args.join(' ')}`);

  // Start port-forward process
  const portForward = spawn('kubectl', args, {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let portForwardReady = false;
  let portForwardError = null;

  // Wait for port-forward to be ready
  const readyPromise = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (!portForwardReady) {
        reject(new Error('Port-forward timed out waiting to become ready'));
      }
    }, 30000);

    portForward.stdout.on('data', (data) => {
      const output = data.toString();
      debugLog(`Port-forward stdout: ${output}`);
      if (output.includes('Forwarding from')) {
        portForwardReady = true;
        clearTimeout(timeout);
        resolve();
      }
    });

    portForward.stderr.on('data', (data) => {
      const output = data.toString();
      debugLog(`Port-forward stderr: ${output}`);
      // Some kubectl versions output "Forwarding from" to stderr
      if (output.includes('Forwarding from')) {
        portForwardReady = true;
        clearTimeout(timeout);
        resolve();
      }
      if (output.includes('error') || output.includes('Error')) {
        portForwardError = output;
      }
    });

    portForward.on('error', (err) => {
      clearTimeout(timeout);
      reject(new Error(`Port-forward process error: ${err.message}`));
    });

    portForward.on('close', (code) => {
      if (!portForwardReady) {
        clearTimeout(timeout);
        reject(new Error(`Port-forward exited with code ${code}${portForwardError ? `: ${portForwardError}` : ''}`));
      }
    });
  });

  try {
    await readyPromise;
    debugLog('Port-forward is ready');

    // Small delay to ensure port-forward is fully established
    await sleep(100);

    // Modify the URL to use localhost with the forwarded port
    const localUrl = `${parsedUrl.protocol}//localhost:${localPort}`;
    const modifiedHttpConfig = {
      ...httpConfig,
      url: localUrl
    };

    debugLog(`Executing local HTTP request to ${localUrl}${httpConfig.path}`);

    // Execute the request locally
    const response = await executeLocalHttpRequest(modifiedHttpConfig, responseBodyPlan(test));

    debugLog('Successfully executed HTTP request via port-forward');
    return response;

  } finally {
    // Clean up port-forward process
    debugLog('Cleaning up port-forward process');
    try {
      portForward.kill('SIGTERM');
      // Give it a moment to clean up gracefully
      await sleep(100);
      if (!portForward.killed) {
        portForward.kill('SIGKILL');
      }
    } catch (killError) {
      debugLog(`Error killing port-forward process: ${killError.message}`);
    }
  }
}

/**
 * Execute an HTTP request via kubectl exec from a pod using curl
 * @param {object} test - The test configuration
 * @returns {Promise<object>} - The response object
 */
async function executePodHttpRequestViaPodExec(test) {
  const sourceSelector = test.source.selector;
  const httpConfig = test.http;
  const plan = responseBodyPlan(test);
  // A bodyFile / bodyGenerate body is piped to curl's stdin through
  // `kubectl exec -i`, never put on the command line: argv is capped (128 KiB
  // per argument on Linux) and the shell would rewrite quotes and `$`.
  const streamsBody = httpConfig.bodyFile !== undefined || httpConfig.bodyGenerate !== undefined;

  if (!sourceSelector) {
    throw new Error('Source selector is required for pod-exec mode');
  }

  debugLog(`Executing HTTP request via pod-exec: ${httpConfig.method} ${httpConfig.url}${httpConfig.path}`);

  try {
    // Get source pod name
    const sourceSelectorArgs = buildSelectorArgs(sourceSelector);
    const { kindArg: sourceKindArg, namespaceArg: sourceNamespaceArg, selectorArg: sourceSelectorArg, contextArg: sourceContextArg } = sourceSelectorArgs;

    let sourcePodName;
    if (sourceSelector.metadata.name) {
      sourcePodName = `${sourceKindArg}/${sourceSelector.metadata.name}`;
    } else {
      const getSourcePodCmd = `kubectl ${sourceContextArg} ${sourceNamespaceArg} get ${sourceKindArg} ${sourceSelectorArg} -o jsonpath='{.items[0].metadata.name}'`;
      debugLog(`Getting source pod name: ${getSourcePodCmd}`);
      try {
        const result = execSync(getSourcePodCmd, { encoding: 'utf8' });
        sourcePodName = result.trim();
        if (!sourcePodName) {
          throw new Error('No source pod found matching the selector');
        }
      } catch (error) {
        throw new Error(`Failed to find source pod: ${error.message}`);
      }
    }

    // Construct the curl command - use -i to include headers in response.
    // For expect.bodySize, -w also prints the body's size after the marker,
    // and when nothing else reads the body it is dropped in the pod
    // (-o /dev/null) with only the headers dumped (-D -).
    let curlCmd;
    if (!plan.measureSize) {
      curlCmd = `curl -s -i -w '\\n---RESPONSE_END---\\n'`;
    } else if (plan.keepBody) {
      curlCmd = `curl -s -i -w '\\n---RESPONSE_END---\\n%{size_download}'`;
    } else {
      curlCmd = `curl -s -D - -o /dev/null -w '\\n---RESPONSE_END---\\n%{size_download}'`;
    }

    // Add method if not GET. A streamed body always names it: curl would
    // otherwise turn a GET with --data-binary into a POST.
    if (httpConfig.method && (streamsBody || httpConfig.method.toUpperCase() !== 'GET')) {
      curlCmd += ` -X ${httpConfig.method.toUpperCase()}`;
    }

    // Add headers
    if (httpConfig.headers) {
      Object.entries(httpConfig.headers).forEach(([key, value]) => {
        curlCmd += ` -H '${key}: ${value}'`;
      });
    }

    // Add request body if present
    if (httpConfig.body) {
      const bodyData = typeof httpConfig.body === 'string' ? httpConfig.body : JSON.stringify(httpConfig.body);
      curlCmd += ` -d '${bodyData.replace(/'/g, "\\'")}'`;
    }

    // A streamed body is read from stdin, byte for byte
    if (streamsBody) {
      curlCmd += ' --data-binary @-';
    }

    // Add skip SSL verification if requested
    if (httpConfig.skipSslVerification) {
      curlCmd += ' -k';
    }

    // Construct the target URL - use the http.url directly like local requests
    let targetUrl = httpConfig.url;
    if (httpConfig.path) {
      targetUrl += httpConfig.path;
    }

    // If the URL is an IP address and a Host header is set, use --resolve so curl
    // uses the hostname for TLS SNI — matching how axios behaves for local requests.
    const parsedTargetUrl = new URL(targetUrl);
    const hostHeader = httpConfig.headers && Object.entries(httpConfig.headers).find(
      ([k]) => k.toLowerCase() === 'host'
    );
    const urlHostIsIp = net.isIP(parsedTargetUrl.hostname) !== 0;
    if (urlHostIsIp && hostHeader) {
      const sniHostname = hostHeader[1];
      const originalIp = parsedTargetUrl.hostname;
      const port = parsedTargetUrl.port || (parsedTargetUrl.protocol === 'https:' ? '443' : '80');
      // Rewrite the URL to use the hostname so curl sends SNI correctly
      parsedTargetUrl.hostname = sniHostname;
      parsedTargetUrl.port = port;
      targetUrl = parsedTargetUrl.toString();
      // --resolve maps hostname:port to the original IP so the connection still goes to the right place
      curlCmd += ` --resolve '${sniHostname}:${port}:${originalIp}'`;
      debugLog(`Added --resolve for SNI: ${sniHostname}:${port}:${originalIp}`);
    }

    curlCmd += ` '${targetUrl}'`;

    // Build kubectl exec command (-i forwards our stdin for a streamed body)
    let kubectlCmd = `kubectl ${sourceContextArg} ${sourceNamespaceArg} exec${streamsBody ? ' -i' : ''} ${sourcePodName}`;
    if (test.source.container) {
      kubectlCmd += ` -c ${test.source.container}`;
    }
    kubectlCmd += ` -- sh -c "${curlCmd}"`;

    debugLog(`Executing curl via pod-exec: ${kubectlCmd}`);

    const requestBody = streamsBody ? await openRequestBody(httpConfig) : null;
    if (requestBody) {
      debugLog(`Streaming request body from ${requestBody.source} to curl's stdin`);
    }

    try {
      const stdout = requestBody
        ? await execWithStdin(kubectlCmd, requestBody.stream)
        : execSync(kubectlCmd, { encoding: 'utf8' });
      debugLog(`Pod-exec curl command completed successfully`);
      debugLog(`Raw output: ${stdout}`);

      // Parse the curl response (with -i for headers)
      const responseParts = parseCurlResponse(stdout);
      const { statusCode, headers, body } = responseParts;

      // Try to parse body as JSON
      let parsedBody;
      try {
        parsedBody = JSON.parse(body);
      } catch (e) {
        parsedBody = body;
      }

      const response = {
        statusCode,
        headers,
        body: parsedBody
      };
      if (plan.measureSize) {
        Object.assign(response, curlBodySizeFields(stdout, plan));
      }

      debugLog(`Parsed response: status=${statusCode}, headers=${Object.keys(headers).length}, body length=${JSON.stringify(parsedBody).length}`);
      return response;

    } catch (error) {
      // Not a curl failure: the request body could not be read
      if (error.inputError) {
        throw error;
      }
      debugLog(`Pod-exec curl command failed: ${error.message}`);

      // Try to parse response from stdout even on error
      let statusCode = 500;
      let headers = {};
      let body = '';

      if (error.stdout) {
        const stdout = error.stdout.toString();
        try {
          const responseParts = parseCurlResponse(stdout);
          statusCode = responseParts.statusCode;
          headers = responseParts.headers;
          body = responseParts.body;
        } catch (parseError) {
          debugLog(`Failed to parse curl response from error output: ${parseError.message}`);
          body = stdout.trim();
        }
      }

      if (error.stderr) {
        body += '\n' + error.stderr.toString();
      }

      let parsedBody;
      try {
        parsedBody = JSON.parse(body);
      } catch (e) {
        parsedBody = body;
      }

      const response = {
        statusCode,
        headers,
        body: parsedBody
      };
      if (plan.measureSize && error.stdout) {
        Object.assign(response, curlBodySizeFields(error.stdout.toString(), plan));
      }

      debugLog(`Parsed error response: status=${statusCode}, headers=${Object.keys(headers).length}`);
      return response;
    }

  } catch (error) {
    debugLog(`Failed to execute pod-exec HTTP request: ${error?.message || String(error)}`);
    const wrapped = new Error(`Failed to execute pod-exec HTTP request: ${error?.message || String(error)}`);
    throw error?.retryable === false ? nonRetryable(wrapped) : wrapped;
  }
}

/**
 * bodySize (and bodyTruncated) from curl output whose -w format printed
 * %{size_download} after the end marker.
 */
function curlBodySizeFields(curlOutput, plan) {
  const bodySize = parseInt((curlOutput.split('---RESPONSE_END---')[1] || '').trim(), 10);
  if (Number.isNaN(bodySize)) {
    return {};
  }
  // Without keepBody the body was dropped in the pod: none of it is here.
  return { bodySize, ...(!plan.keepBody && bodySize > 0 && { bodyTruncated: true }) };
}

/**
 * Parse curl response output with headers (-i flag)
 * @param {string} curlOutput - Raw curl output
 * @returns {object} - Parsed response with statusCode, headers, and body
 */
function parseCurlResponse(curlOutput) {
  // Split by our custom marker
  const parts = curlOutput.split('---RESPONSE_END---');
  const responseData = parts[0].trim();

  if (!responseData) {
    throw new Error('No response data found in curl output');
  }

  const lines = responseData.split('\n');
  let statusCode = 200;
  const headers = {};
  let bodyStartIndex = -1;

  // Skip interim 1xx responses, such as the "100 Continue" a server sends
  // when curl uploads a large body with "Expect: 100-continue": the status
  // and headers that count are the final response's.
  let start = 0;
  while (/^HTTP\/\d+(?:\.\d+)?\s+1\d\d\b/.test(lines[start] || '')) {
    const blankLine = lines.findIndex((line, i) => i > start && line.trim() === '');
    if (blankLine === -1) break;
    start = blankLine + 1;
  }

  // Parse status line
  if (lines.length > start && lines[start].startsWith('HTTP/')) {
    const statusMatch = lines[start].match(/HTTP\/\d+(?:\.\d+)?\s+(\d+)/);
    if (statusMatch) {
      statusCode = parseInt(statusMatch[1], 10);
    }
  }

  // Parse headers
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];

    // Empty line separates headers from body
    if (line.trim() === '') {
      bodyStartIndex = i + 1;
      break;
    }

    // Parse header line (key: value)
    const colonIndex = line.indexOf(':');
    if (colonIndex > 0) {
      const headerName = line.substring(0, colonIndex).trim().toLowerCase();
      const headerValue = line.substring(colonIndex + 1).trim();
      headers[headerName] = headerValue;
    }
  }

  // Extract body
  let body = '';
  if (bodyStartIndex >= 0 && bodyStartIndex < lines.length) {
    body = lines.slice(bodyStartIndex).join('\n');
  }

  return {
    statusCode,
    headers,
    body: body.trim()
  };
}

/**
 * Execute a kubectl debug with a Node.js HTTP request
 * @param {object} selector - The Kubernetes selector
 * @param {object} httpConfig - The HTTP configuration
 * @param {string} container - Optional target container name
 * @param {object} [plan] - How to read the response body (see responseBodyPlan)
 * @returns {Promise<string>} - The command output
 */
async function debugPodWithHttpRequest(selector, httpConfig, container, plan = BUFFERED_RESPONSE) {
  if (!selector.metadata.namespace) {
    throw new Error('Namespace is required in the Kubernetes selector');
  }

  const namespace = selector.metadata.namespace;
  const context = selector.context ? resolveEnvVarsInString(selector.context) : selector.context;

  try {
    // Get a human-readable resource description for logs
    const resourceDescription = getResourceDescription(selector);
    debugLog(`Finding pod for ${resourceDescription}`);

    let podName;

    // If a specific pod name is given
    if (selector.metadata.name) {
      podName = selector.metadata.name;
      debugLog(`Using specified pod name: ${podName}`);
    }
    // Otherwise, use label selectors to find a pod
    else if (selector.metadata.labels && Object.keys(selector.metadata.labels).length > 0) {
      // Build kubectl command to get pod name
      const labelSelector = labelsToSelectorString(selector.metadata.labels);
      const getPodCmd = `kubectl ${context ? `--context=${context}` : ''} -n ${namespace} get pods -l ${labelSelector} -o jsonpath='{.items[0].metadata.name}'`;
      debugLog(`Pod finder command: ${getPodCmd}`);

      try {
        const podOutput = execSync(getPodCmd, { encoding: 'utf8' });
        podName = podOutput.trim().replace(/^'|'$/g, ''); // Remove any quotes
      } catch (e) {
        throw new Error(`Failed to find pod with labels ${labelSelector} in namespace ${namespace}: ${e.message}`);
      }

      if (!podName) {
        throw new Error(`No pods found matching labels ${labelSelector} in namespace ${namespace}`);
      }

      debugLog(`Found pod ${podName} for ${resourceDescription}`);
    } else {
      throw new Error('Either metadata.name or metadata.labels must be provided in Kubernetes selector for pod debug');
    }

    // Create a temporary file with the Node.js HTTP request script
    const tempScriptPath = `/tmp/pod-http-request-${Date.now()}.js`;
    const script = createHttpRequestScript(httpConfig, plan);

    fs.writeFileSync(tempScriptPath, script, 'utf8');
    debugLog(`Created temporary script at ${tempScriptPath}`);

    try {
      // Execute debug command on the found pod with the script
      return await debugPodWithScript(namespace, podName, tempScriptPath, context, container);
    } finally {
      // Clean up the temporary file
      try {
        fs.unlinkSync(tempScriptPath);
        debugLog(`Removed temporary script ${tempScriptPath}`);
      } catch (cleanupError) {
        debugLog(`Failed to clean up temporary script: ${cleanupError.message}`);
      }
    }
  } catch (error) {
    debugLog(`Failed to debug pod for selector ${selector.kind}/${selector.metadata.namespace || 'default'}: ${error?.message || String(error)}`);
    throw new Error(`Failed to debug pod for selector: ${error?.message || String(error)}`);
  }
}

/**
 * Create a Node.js script for HTTP request
 * @param {object} httpConfig - The HTTP configuration
 * @param {object} [plan] - How to read the response body (see responseBodyPlan)
 * @returns {string} - The script content
 */
function createHttpRequestScript(httpConfig, plan = BUFFERED_RESPONSE) {
  return `
const http = require('http');
const https = require('https');
const url = require('url');
const fs = require('fs');

// Debug logging helper - only logs when DEBUG_MODE env var is set to 'true'
function debugLog(...args) {
  if (process.env.DEBUG_MODE === 'true') {
    console.log(...args);
  }
}

// Process URL
const fullUrl = "${httpConfig.url}${httpConfig.path}";
const parsedUrl = url.parse(fullUrl);
const isHttps = parsedUrl.protocol === 'https:';

// Prepare request options
const options = {
  hostname: parsedUrl.hostname,
  port: parsedUrl.port || (isHttps ? 443 : 80),
  path: parsedUrl.pathname + (parsedUrl.search || ''),
  method: "${httpConfig.method.toUpperCase()}",
  headers: ${JSON.stringify(httpConfig.headers || {})},
  params: ${JSON.stringify(httpConfig.params || {})},
};

${httpConfig.skipSslVerification ? 'options.rejectUnauthorized = false;' : ''}

${httpConfig.cert ? `// Certificate handling would go here in production code` : ''}
${httpConfig.key ? `// Key handling would go here in production code` : ''}
${httpConfig.ca ? `// CA certificate handling would go here in production code` : ''}

debugLog("Starting HTTP request to " + fullUrl);

// Create request
const req = (isHttps ? https : http).request(options, (res) => {
  let data = "";
  let bodySize = 0;

  // Collect response data${plan.keepBody ? '' : ' (only counted: the test asserts just its size)'}
  res.on("data", (chunk) => {
    bodySize += chunk.length;
    ${plan.keepBody ? 'data += chunk;' : ''}
  });

  // Process complete response
  res.on("end", () => {
    const headers = res.headers;
    let body;

    // Try to parse as JSON
    try {
      body = JSON.parse(data);
      debugLog("Parsed response as JSON");
    } catch (e) {
      body = data;
      debugLog("Keeping response as string");
    }

    // Create response object
    const response = {
      statusCode: res.statusCode,
      headers: headers,
      body: body
    };
    ${plan.measureSize ? `response.bodySize = bodySize;${plan.keepBody ? '' : ' response.bodyTruncated = bodySize > 0;'}` : ''}

    // Output the response with markers for easy extraction
    console.log("HTTP_RESPONSE_START");
    console.log(JSON.stringify(response));
    console.log("HTTP_RESPONSE_END");
  });
});

// Handle errors
req.on("error", (error) => {
  console.error("Error making request:", error.message);
  console.log("HTTP_RESPONSE_START");
  console.log(JSON.stringify({
    error: true,
    message: error.message,
    statusCode: 0,
    headers: {},
    body: null
  }));
  console.log("HTTP_RESPONSE_END");
});

// Add body if applicable
${httpConfig.body ?
      `const bodyData = ${JSON.stringify(typeof httpConfig.body === 'string' ?
        httpConfig.body :
        JSON.stringify(httpConfig.body))};
req.write(bodyData);
debugLog("Added request body");` :
      '// No body to add'}

// Send the request
req.end();
debugLog("Request sent, waiting for response...");
`;
}

/**
 * Execute a kubectl debug command on a pod with the provided script
 * @param {string} namespace - The namespace of the pod
 * @param {string} podName - The name of the pod
 * @param {string} scriptPath - Path to the script file
 * @param {string} context - Optional Kubernetes context
 * @param {string} container - Optional target container name
 * @returns {Promise<string>} - The command output
 */
async function debugPodWithScript(namespace, podName, scriptPath, context, container) {
  try {
    debugLog(`Debugging pod ${namespace}/${podName} to execute HTTP request`);

    // Copy the script to the pod using kubectl cp
    const tempPodScript = '/tmp/http-request.js';

    // Build debug command
    let debugCmd = `kubectl debug -it`;

    if (context) {
      debugCmd += ` --context=${context}`;
    }

    debugCmd += ` -n ${namespace} ${podName}`;
    debugCmd += ` --image=node:slim`;
    debugCmd += ` --profile=general`;

    if (container) {
      debugCmd += ` --target=${container}`;
    }

    // Create a safe command that copies our script into the pod and runs it
    debugCmd += ` -- /bin/bash -c "cat > ${tempPodScript} << 'EOFSCRIPT'
$(cat ${scriptPath})
EOFSCRIPT
node ${tempPodScript}"`;

    debugLog(`Executing debug command with script`);

    const stdout = execSync(debugCmd, {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024 // 10MB buffer for potentially large responses
    });

    return stdout;
  } catch (error) {
    debugLog(`Failed to debug pod ${namespace}/${podName}: ${error?.message || String(error)}`);
    throw new Error(`Failed to debug pod ${namespace}/${podName}: ${error?.message || String(error)}`);
  }
}

/**
 * Validate HTTP expectations against a response - throws on failure
 * @param {object} response - The HTTP response
 * @param {object} expect - The expectations
 * @param {string} testName - The test name for logging
 * @throws {Error} - Throws error if any expectation fails
 */
function validateHttpExpectations(response, expect, testName) {
  debugLog(`Validating expectations for: ${testName}`);

  // 1) Status code
  if (expect.statusCode !== undefined && expect.statusCode !== response.statusCode && !Array.isArray(expect.statusCode)
    || Array.isArray(expect.statusCode) && !expect.statusCode.includes(response.statusCode)) {
    throw new Error(`Status code mismatch: expected ${expect.statusCode}, got ${response.statusCode}`);
  }
  debugLog(`✓ Status code matches: ${response.statusCode}`);

  // 1b) Body size, in bytes as received (after any content decoding)
  if (expect.bodySize !== undefined) {
    if (response.bodySize !== expect.bodySize) {
      throw new Error(`Body size mismatch: expected ${expect.bodySize} bytes, got ${response.bodySize === undefined ? 'an unknown size' : `${response.bodySize} bytes`}`);
    }
    debugLog(`✓ Body size matches: ${response.bodySize} bytes`);
  }

  const rawBody = typeof response.body === 'string'
    ? response.body
    : JSON.stringify(response.body);

  // 2) Exact body
  if (expect.body !== undefined) {
    if (!deepCompare(response.body, expect.body)) {
      throw new Error(`Body mismatch: expected ${JSON.stringify(expect.body)}, got ${JSON.stringify(response.body)}`);
    }
    debugLog(`✓ Body exactly matches`);
  }

  // 3) Substring
  if (expect.bodyContains) {

    const validateBodyContains = (bodyContainsItem) => {
      debugLog(`Validating bodyContains item: ${JSON.stringify(bodyContainsItem)}`);
      const containsNegate = typeof bodyContainsItem === 'object' && 'negate' in bodyContainsItem && bodyContainsItem.negate;
      const matchWord = typeof bodyContainsItem === 'object' && 'matchword' in bodyContainsItem && bodyContainsItem.matchword;
      let containsValue = bodyContainsItem.value || bodyContainsItem;
      debugLog(`negate: ${containsNegate}, matchWord: ${matchWord}, containsValue: ${containsValue}`);
      if (containsValue.startsWith('$')) {
        containsValue = process.env[containsValue.replace('$', '')];
      }

      const negate = containsNegate ? bodyContainsItem.negate : false;
      const contains = matchWord ? RegExp(`\\b${containsValue}\\b`).test(rawBody) : rawBody.includes(containsValue);

      if (negate ? contains : !contains) {
        const message = negate
          ? `Body should not contain substring but does: "${containsValue}"`
          : `Body does not contain substring: "${containsValue}"`;
        throw new Error(message);
      }

      const successMsg = negate
        ? `✓ Body does not contain "${containsValue}"`
        : `✓ Body contains "${containsValue}"`;
      debugLog(successMsg);
    }

    if (Array.isArray(expect.bodyContains)) {
      expect.bodyContains.forEach(validateBodyContains);
    } else {
      validateBodyContains(expect.bodyContains);
    }
  }

  // 4) Regex
  if (expect.bodyRegex) {
    const validateBodyRegex = (bodyRegexItem) => {
      debugLog(`Validating bodyRegex item: ${JSON.stringify(bodyRegexItem)}`);
      const regexNegate = typeof bodyRegexItem === 'object' && 'negate' in bodyRegexItem && bodyRegexItem.negate;
      const regexValue = bodyRegexItem.value || bodyRegexItem;
      const negate = regexNegate ? bodyRegexItem.negate : false;
      const caseInsensitive = typeof bodyRegexItem === 'object' && bodyRegexItem.caseInsensitive === true;

      const re = new RegExp(regexValue, caseInsensitive ? 'i' : '');
      const matches = re.test(rawBody);

      if (negate ? matches : !matches) {
        const message = negate
          ? `Body should not match regex but does: ${regexValue}`
          : `Body does not match regex: ${regexValue}`;
        throw new Error(message);
      }

      const successMsg = negate
        ? `✓ Body does not match regex ${regexValue}`
        : `✓ Body matches regex ${regexValue}`;
      debugLog(successMsg);
    }

    if (Array.isArray(expect.bodyRegex)) {
      expect.bodyRegex.forEach(validateBodyRegex);
    } else {
      validateBodyRegex(expect.bodyRegex);
    }
  }

  // 5) JSONPath expectations
  if (expect.bodyJsonPath) {
    for (const jp of expect.bodyJsonPath) {
      const results = JSONPath({ path: jp.path, json: response.body });
      if (results.length === 0) {
        if (jp.negate && jp.comparator === 'exists') {
          debugLog(`✓ JSONPath "${jp.path}" does not exist, as expected`);
          continue;
        }
        throw new Error(`JSONPath "${jp.path}" did not return any results`);
      }

      // Use the comparison utility (which now throws on failure)
      compareValue(results[0], jp, `JSONPath ${jp.path}`);

      const successMsg = jp.negate
        ? `✓ JSONPath ${jp.path} ${jp.comparator} NOT ${jp.value}`
        : `✓ JSONPath ${jp.path} ${jp.comparator} ${jp.value}`;
      debugLog(successMsg);
    }
  }

  // 6) Header validation with operators
  if (expect.headers && expect.headers.length > 0) {
    for (const headerExp of expect.headers) {
      const headerName = headerExp.name.toLowerCase(); // Headers are case-insensitive
      const headerValue = response.headers[headerName];

      // For 'exists' comparator, check if the header exists
      if (headerExp.comparator === 'exists') {
        compareValue(headerValue, headerExp, `Header "${headerExp.name}"`);

        const existsSuccessMsg = headerExp.negate
          ? `✓ Header "${headerExp.name}" does not exist, as expected`
          : `✓ Header "${headerExp.name}" exists`;
        debugLog(existsSuccessMsg);
        continue;
      }

      // For other comparators, first check if the header exists
      if (headerValue === undefined) {
        throw new Error(`Header "${headerExp.name}" not found in response`);
      }

      // Use the comparison utility (which now throws on failure)
      compareValue(headerValue, headerExp, `Header "${headerExp.name}"`);

      const opString = headerExp.negate ? `does not ${headerExp.comparator}` : headerExp.comparator;
      debugLog(`✓ Header "${headerExp.name}" ${opString} "${headerExp.value}"`);
    }
  }

  debugLog(`✓ All expectations validated successfully for: ${testName}`);
}

/**
 * Converts labels to a selector string for kubectl
 * @param {object} labels - The labels object
 * @returns {string} - The selector string
 */
function labelsToSelectorString(labels) {
  return Object.entries(labels)
    .map(([key, value]) => `${key}=${value}`)
    .join(',');
}

/**
 * Gets a human-readable description of the resource being selected
 * @param {object} selector - The Kubernetes selector
 * @returns {string} - The resource description
 */
function getResourceDescription(selector) {
  const kind = selector.kind;
  const namespace = selector.metadata.namespace || 'default';
  const name = selector.metadata.name ||
    (selector.metadata.labels ?
      `with labels ${Object.entries(selector.metadata.labels)
        .map(([k, v]) => `${k}=${v}`).join(',')}` :
      'unknown');

  return `${kind}/${namespace}/${name}`;
}

/**
 * Renders a wait expectation as an operator + value phrase, e.g. `equals "Running"`
 * or `not contains "x"`, for log and error output.
 * @param {object} expectation - { comparator, value, negate }
 * @returns {string} - The rendered phrase
 */
function describeWaitExpectation(expectation) {
  const op = expectation.negate ? `not ${expectation.comparator}` : expectation.comparator;
  const valueStr = expectation.comparator !== 'exists'
    ? ` ${JSON.stringify(expectation.value)}`
    : '';
  return `${op}${valueStr}`;
}

/**
 * Waits for a Kubernetes resource to match a condition - throws on failure/timeout
 * @param {object} config - Configuration for the wait operation
 * @returns {Promise<void>} - Promise that resolves when the condition is met or rejects with an error
 */
async function executeKubectlWait(config, setVars) {
  if (!config.target) throw new Error('target block required for kubectl-wait');

  const { target, jsonPath, jsonPathExpectation, polling } = config;

  // `jsonPath` accepts two forms:
  //   string – one path, compared against the separate `jsonPathExpectation`
  //   array  – several self-contained assertions ({path, comparator, value,
  //            negate}), all of which must pass on the same poll attempt
  const multiPath = Array.isArray(jsonPath);

  // Normalised to { path, expectation } so both forms share one evaluation loop.
  let assertions = [];
  if (multiPath) {
    assertions = jsonPath.map(entry => ({ path: entry.path, expectation: entry }));
  } else if (jsonPath) {
    assertions = [{ path: jsonPath, expectation: jsonPathExpectation || null }];
  }

  // Validate setVars for wait: value extraction requires a single jsonPath
  if (setVars) {
    for (const [varName, rule] of Object.entries(setVars)) {
      if (rule.value !== true) continue;
      if (!jsonPath) {
        throw new Error(`setVars "${varName}": "value" extraction requires "jsonPath" to be defined in the wait config`);
      }
      if (multiPath) {
        throw new Error(`setVars "${varName}": "value" extraction requires the string form of "jsonPath" (the array form asserts several paths, so the value to capture is ambiguous)`);
      }
    }
  }

  // Get kubectl selector args
  const selectorArgs = buildSelectorArgs(target);
  const { kindArg, namespaceArg, selectorArg, contextArg } = selectorArgs;

  const timeout = polling?.timeoutSeconds ?? 60;
  const interval = polling?.intervalSeconds ?? 2;
  const maxRetries = polling?.maxRetries; // undefined means unlimited retries

  // Get a human-readable description of the resource
  const resourceDescription = getResourceDescription(target);

  // Log what we're waiting for — one line per test, however many assertions
  // it carries.
  const retryInfo = maxRetries !== undefined ? ` (max ${maxRetries} retries)` : '';
  if (assertions.some(a => a.expectation)) {
    const summary = assertions
      .map(a => (a.expectation ? `${a.path} ${describeWaitExpectation(a.expectation)}` : a.path))
      .join(' AND ');
    console.info(`Waiting for ${resourceDescription} until ${summary}${retryInfo}`);
  } else {
    console.info(`Waiting for ${resourceDescription}${retryInfo}`);
  }

  const deadline = Date.now() + timeout * 1000;
  let retryCount = 0;
  let lastFailure = null;

  while (Date.now() < deadline) {
    // Check if we've exceeded max retries
    if (maxRetries !== undefined && retryCount >= maxRetries) {
      throw new Error(`Maximum retries (${maxRetries}) exceeded while waiting for ${resourceDescription}`);
    }

    try {
      // Build kubectl command with the selector args
      const cmd = `kubectl ${contextArg} ${namespaceArg} get ${kindArg} ${selectorArg} -o json`;
      debugLog(`kubectl-get: ${cmd}`);

      // Execute the command
      const stdout = execSync(cmd, { encoding: 'utf8' });

      if (!stdout.trim()) {
        debugLog(`Attempt ${retryCount + 1}${maxRetries !== undefined ? `/${maxRetries}` : ''}: No output from kubectl command`);
        retryCount++;
        await sleep(interval * 1000);
        continue;
      }

      const json = JSON.parse(stdout);
      if (!json) {
        debugLog(`Attempt ${retryCount + 1}${maxRetries !== undefined ? `/${maxRetries}` : ''}: Invalid JSON response`);
        retryCount++;
        await sleep(interval * 1000);
        continue;
      }

      // Only extract values if jsonPath is provided. Every assertion is
      // evaluated against this single read; the attempt succeeds only when all
      // of them pass, and the first failure sends us to the next poll.
      if (assertions.length) {
        let failure = null;
        let extractedValue;

        for (const assertion of assertions) {
          let matches = JSONPath({ path: assertion.path, json: json });
          if (!matches.length) {
            matches = JSONPath({ path: `$${assertion.path}`, json: json }); // this will allow jq-style jsonPath
          }
          if (!matches.length || matches[0] === null || matches[0] === undefined) {
            failure = `jsonPath ${assertion.path} not found yet`;
            break;
          }

          extractedValue = matches[0];

          // Check against expected conditions if provided
          if (assertion.expectation) {
            try {
              // Use the compare value function (which now throws on failure)
              compareValue(
                extractedValue,
                assertion.expectation,
                `JSONPath ${assertion.path}`
              );

              debugLog(`Value meets expectation: ${JSON.stringify(extractedValue)}`);
            } catch (comparisonError) {
              failure = comparisonError.message;
              break;
            }
          } else if (extractedValue === '') {
            // No expectation - just checking if the value exists and is not empty
            failure = `Value for ${assertion.path} is empty string`;
            break;
          } else {
            debugLog(`Found value for ${assertion.path}: ${typeof extractedValue === 'string' ? extractedValue : JSON.stringify(extractedValue)}`);
          }
        }

        if (failure) {
          lastFailure = failure;
          debugLog(`Attempt ${retryCount + 1}${maxRetries !== undefined ? `/${maxRetries}` : ''}: ${failure}, retrying...`);
          retryCount++;
          await sleep(interval * 1000);
          continue;
        }

        // Apply setVars if provided. Only reachable for the string form —
        // "value" extraction against the array form is rejected up front.
        if (setVars) {
          applySetVars(setVars, { extractedValue }, 'wait');
        }
      } else {
        // If no jsonPath is provided, we just wait for the resource to exist
        debugLog(`Resource ${resourceDescription} exists`);
      }

      return true;
    } catch (err) {
      debugLog(`Attempt ${retryCount + 1}${maxRetries !== undefined ? `/${maxRetries}` : ''}: lookup failed, will retry: ${err.message}`);
      retryCount++;
      await sleep(interval * 1000);
    }
  }

  // Format a helpful error message for timeout
  let errorMessage = `Timed-out (${timeout}s) waiting for ${resourceDescription}`;
  if (assertions.length) {
    errorMessage += ` → ${assertions
      .map(a => (a.expectation ? `${a.path} to ${describeWaitExpectation(a.expectation)}` : a.path))
      .join(' AND ')}`;
    // Name the assertion that actually blocked us — with several paths in play
    // the list above alone doesn't say which one never settled.
    if (lastFailure) {
      errorMessage += ` (last failure: ${lastFailure})`;
    }
  }

  throw new Error(errorMessage);
}

/**
 * Command test executor - throws on failure following Mocha conventions
 * @param {object} test - The test configuration
 * @returns {Promise<boolean>} - Promise resolving to true when test passes, rejecting when it fails
 */
async function executeCommandTest(test) {
  if (!test.command) {
    throw new Error('Command configuration missing for command test');
  }

  // setVars requires expect to be present
  if (test.setVars && !test.expect) {
    throw new Error('setVars requires "expect" to be defined on the test');
  }

  // Only support object format
  if (typeof test.command === 'string') {
    throw new Error('Command must be an object with a "command" property. Use: { command: "your command here" }');
  }

  const commandConfig = test.command;

  if (!commandConfig.command) {
    throw new Error('Command object must have a "command" property with the command string');
  }

  // Create a descriptive test name
  let testName = `Command: ${commandConfig.command}`;
  if (test.source.type === 'pod' && test.source.selector) {
    testName += ` (via pod ${test.source.selector.metadata.namespace || 'default'}/${test.source.selector.metadata.name || '<selector>'})`;
  }

  let result;

  try {
    debugLog(`Executing command test: ${testName}`);
    debugLog(`Command details: ${JSON.stringify({
      command: commandConfig.command,
      env: commandConfig.env || {},
      workingDir: commandConfig.workingDir,
      sourceType: test.source.type,
      parseJson: commandConfig.parseJson || false
    }, null, 2)}`);

    if (test.source.type === 'local') {
      debugLog('Using local command execution');
      result = await executeLocalCommand(commandConfig);
    } else if (test.source.type === 'pod') {
      if (!test.source.selector) {
        throw new Error('Kubernetes selector is required for pod-based command tests');
      }

      // Live echo is only implemented for the local executor. On the pod path
      // the command runs via `kubectl exec` and its output is buffered until the
      // command completes.
      //
      // NOTE: In order to minimize noise, the YAMLTEST_ECHO will not have any effect here.
      // Warning will happen only when a pod test *explicitly* opts in with `echo: true`.
      if (commandConfig.echo === true) {
        const label = test.name || test.test_title;
        console.warn(
          `Warning: echo is not supported for pod command tests (source.type: pod)` +
          `${label ? ` in "${label}"` : ''}; output will only be shown after the command completes.`
        );
      }

      debugLog(`Using kubectl exec to run command in pod ${JSON.stringify(test.source.selector)}`);
      result = await executePodCommand(test, commandConfig);
    } else {
      throw new Error(`Unsupported source type: ${test.source.type}. Use 'local' or 'pod'`);
    }

    // Validate expectations if provided
    if (test.expect) {
      validateCommandExpectations(result, test.expect, testName);
    }

    // Apply setVars after successful validation
    if (test.setVars) {
      applySetVars(test.setVars, result, 'command');
    }

    // Kept on the attempt so the CLI can print a passing test's output on request.
    recordCommand(commandConfig.command, result);

    debugLog(`✓ Command test passed: ${testName}`);
    return true;

  } catch (error) {
    debugLog(`✗ Command test failed: ${testName}`);
    debugLog(`Error: ${error.message}`);
    attachObserved(error, {
      type: 'command',
      command: commandConfig.command,
      result: result
        ? { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr }
        : null,
    });
    throw error;
  }
}

/**
 * Execute command locally using child_process
 * @param {object} commandConfig - The command configuration
 * @returns {Promise<object>} - Promise resolving to command result with stdout, stderr, exitCode
 */
async function executeLocalCommand(commandConfig) {
  const { spawn } = require('child_process');
  const os = require('os');
  const path = require('path');

  const env = { ...process.env, ...(commandConfig.env || {}) };
  const cwd = commandConfig.workingDir || process.cwd();
  const isWin = process.platform === 'win32';

  // Run the command from a temp *script file* (`sh <file>`), rather than passing
  // the whole script inline as `sh -c "<script>"`. This keeps the script body OUT
  // of the shell process's command line. Otherwise a pattern-based process tool the
  // script itself runs — e.g. `pkill -f "some-server"` for cleanup — can match the
  // shell that is running the test (because its argv literally contains that text)
  // and kill it, making the command exit with a null code. Running from a file also
  // sidesteps ARG_MAX limits and argv quoting pitfalls for large commands.
  const ext = isWin ? 'cmd' : 'sh';
  const scriptPath = path.join(os.tmpdir(), `yamltest-cmd-${process.pid}-${Date.now()}-${nextLocalCommandId()}.${ext}`);
  fs.writeFileSync(scriptPath, commandConfig.command, { encoding: 'utf8' });

  const cleanup = () => {
    try { fs.unlinkSync(scriptPath); } catch (_) { /* already gone */ }
  };

  const cmd = isWin ? 'cmd' : 'sh';
  const args = isWin ? ['/c', scriptPath] : [scriptPath];

  debugLog(`Executing shell command (via ${scriptPath}): ${commandConfig.command}`);

  // When enabled, tee the child's stdout/stderr: every chunk is still captured
  // into the strings below (assertions and the `observed` failure snapshot depend
  // on that, always), AND simultaneously echoed to our own stdout/stderr as it
  // arrives so long-running tests show progress live instead of going silent
  // until they finish. Enable per-test with `command.echo: true` or globally with
  // YAMLTEST_ECHO=true.
  const echo = process.env.YAMLTEST_ECHO === 'true' || commandConfig.echo === true;

  return new Promise((resolve, reject) => {
    // Own process group (detached), registered with the attempt: when the
    // attempt times out, the runner kills the shell and everything it started,
    // so a late write cannot land during the next attempt or test.
    const child = trackChild(spawn(cmd, args, {
      env,
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...groupSpawnOptions(),
    }));

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (data) => {
      stdout += data.toString();
      if (echo) process.stdout.write(data);
    });

    child.stderr.on('data', (data) => {
      stderr += data.toString();
      if (echo) process.stderr.write(data);
    });

    child.on('close', (exitCode) => {
      cleanup();
      debugLog(`Command completed with exit code: ${exitCode}`);
      debugLog(`stdout: ${stdout}`);
      debugLog(`stderr: ${stderr}`);

      const result = {
        stdout: stdout.trim(),
        stderr: stderr.trim(),
        exitCode,
        output: stdout.trim(), // alias for backwards compatibility
      };

      // Parse JSON if requested and stdout is not empty
      if (commandConfig.parseJson && result.stdout) {
        try {
          result.json = JSON.parse(result.stdout);
          debugLog('Successfully parsed JSON output');
        } catch (parseError) {
          debugLog(`Failed to parse JSON: ${parseError.message}`);
          // Don't throw here - let the test decide if JSON parsing failure is an error
          result.jsonParseError = parseError.message;
        }
      }

      resolve(result);
    });

    child.on('error', (error) => {
      cleanup();
      debugLog(`Command execution error: ${error.message}`);
      reject(new Error(`Failed to execute command: ${error.message}`));
    });
  });
}

/**
 * Execute command in a Kubernetes pod using kubectl exec
 * @param {object} test - The test configuration
 * @param {object} commandConfig - The command configuration
 * @returns {Promise<object>} - Promise resolving to command result
 */
async function executePodCommand(test, commandConfig) {
  const { selector } = test.source;

  // Build kubectl selector args
  const selectorArgs = buildSelectorArgs(selector);
  const { kindArg, namespaceArg, selectorArg, contextArg } = selectorArgs;

  // For pod execution, we need to get the actual pod name if using label selectors
  let podName;
  if (selector.metadata.name) {
    podName = selector.metadata.name;
  } else {
    // Use label selector to get pod name
    const listCmd = `kubectl ${contextArg} ${namespaceArg} get ${kindArg} ${selectorArg} -o jsonpath='{.items[0].metadata.name}'`;
    debugLog(`Getting pod name: ${listCmd}`);

    try {
      const result = execSync(listCmd, { encoding: 'utf8' });
      podName = result.trim();
      if (!podName) {
        throw new Error('No pod found matching the selector');
      }
      debugLog(`Found pod: ${podName}`);
    } catch (error) {
      throw new Error(`Failed to find pod: ${error.message}`);
    }
  }

  // Use the command string directly
  const fullCommand = commandConfig.command;

  // Prepare environment variables as export statements prepended to the command.
  // Values are single-quote escaped to survive the outer sh -c wrapping safely.
  let envPrefix = '';
  if (commandConfig.env && Object.keys(commandConfig.env).length > 0) {
    const envVars = Object.entries(commandConfig.env)
      .map(([key, value]) => {
        // Escape single quotes inside the value: ' → '\''
        const escaped = String(value).replace(/'/g, "'\\''");
        return `export ${key}='${escaped}'`;
      })
      .join('; ');
    envPrefix = `${envVars}; `;
  }

  // Prepare working directory
  let cdPrefix = '';
  if (commandConfig.workingDir) {
    // Single-quote escape the working dir path
    const escapedDir = commandConfig.workingDir.replace(/'/g, "'\\''");
    cdPrefix = `cd '${escapedDir}' && `;
  }

  const finalCommand = `${cdPrefix}${envPrefix}${fullCommand}`;

  // Wrap finalCommand in single quotes for `sh -c '...'` so that any double
  // quotes, dollar signs, or special characters in the command or env values
  // are passed through verbatim.  Any literal single quotes inside
  // finalCommand are escaped as '\''.
  const escapedFinalCommand = finalCommand.replace(/'/g, "'\\''");

  // Build kubectl exec command
  let kubectlCmd = `kubectl ${contextArg} ${namespaceArg} exec ${podName}`;
  if (test.source.container) {
    kubectlCmd += ` -c ${test.source.container}`;
  }
  kubectlCmd += ` -- sh -c '${escapedFinalCommand}'`;

  debugLog(`Executing pod command: ${kubectlCmd}`);

  try {
    const stdout = execSync(kubectlCmd, { encoding: 'utf8' });
    const result = {
      stdout: stdout.trim(),
      stderr: '', // kubectl exec combines stderr with stdout
      exitCode: 0,
      output: stdout.trim()
    };

    debugLog(`Pod command completed successfully`);
    debugLog(`stdout: ${result.stdout}`);

    // Parse JSON if requested and stdout is not empty
    if (commandConfig.parseJson && result.stdout) {
      try {
        result.json = JSON.parse(result.stdout);
        debugLog('Successfully parsed JSON output');
      } catch (parseError) {
        debugLog(`Failed to parse JSON: ${parseError.message}`);
        result.jsonParseError = parseError.message;
      }
    }

    return result;

  } catch (error) {
    debugLog(`Pod command failed: ${error.message}`);

    // Extract exit code from error if available
    let exitCode = 1;
    let stderr = '';

    if (error.status !== undefined) {
      exitCode = error.status;
    }

    if (error.stderr) {
      stderr = error.stderr.toString();
    }

    const result = {
      stdout: error.stdout ? error.stdout.toString().trim() : '',
      stderr: stderr.trim(),
      exitCode,
      output: error.stdout ? error.stdout.toString().trim() : ''
    };

    // Parse JSON if requested, even for failed commands
    if (commandConfig.parseJson && result.stdout) {
      try {
        result.json = JSON.parse(result.stdout);
        debugLog('Successfully parsed JSON output from failed command');
      } catch (parseError) {
        debugLog(`Failed to parse JSON from failed command: ${parseError.message}`);
        result.jsonParseError = parseError.message;
      }
    }

    return result;
  }
}

/**
 * Validate command test expectations
 * @param {object} result - The command execution result
 * @param {object} expect - The expectations configuration
 * @param {string} testName - The test name for error messages
 */
function validateCommandExpectations(result, expect, testName) {
  debugLog(`Validating expectations for: ${testName}`);

  // Validate exit code
  if (expect.exitCode !== undefined) {
    debugLog(`Checking exit code: expected=${expect.exitCode}, actual=${result.exitCode}`);
    if (result.exitCode !== expect.exitCode) {
      throw new Error(`Exit code mismatch: expected ${expect.exitCode}, got ${result.exitCode}`);
    }
    debugLog(`✓ Exit code matches: ${result.exitCode}`);
  }

  // Validate stdout expectations
  if (expect.stdout) {
    validateOutputExpectations(result.stdout, expect.stdout, 'stdout', testName);
  }

  // Validate stderr expectations
  if (expect.stderr) {
    validateOutputExpectations(result.stderr, expect.stderr, 'stderr', testName);
  }

  // Validate output expectations (alias for stdout)
  if (expect.output) {
    validateOutputExpectations(result.output, expect.output, 'output', testName);
  }

  // Validate JSON expectations
  if (expect.json) {
    if (!result.json) {
      if (result.jsonParseError) {
        throw new Error(`JSON parsing failed: ${result.jsonParseError}`);
      } else {
        throw new Error('No JSON output available for validation');
      }
    }
    validateJsonExpectations(result.json, expect.json, testName);
  }

  // Validate JSON path expectations
  if (expect.jsonPath && Array.isArray(expect.jsonPath)) {
    if (!result.json) {
      if (result.jsonParseError) {
        throw new Error(`JSON parsing failed, cannot validate jsonPath: ${result.jsonParseError}`);
      } else {
        throw new Error('No JSON output available for jsonPath validation');
      }
    }

    for (const pathExp of expect.jsonPath) {
      const matches = JSONPath({ path: pathExp.path, json: result.json });
      if (!matches.length) {
        throw new Error(`JSONPath "${pathExp.path}" not found in output`);
      }

      const extractedValue = matches[0];
      compareValue(extractedValue, pathExp, `JSONPath "${pathExp.path}"`);

      debugLog(`✓ JSONPath "${pathExp.path}" ${pathExp.comparator} "${pathExp.value}"`);
    }
  }

  debugLog(`✓ All expectations validated successfully for: ${testName}`);
}

/**
 * Validate output expectations (stdout/stderr/output)
 * @param {string} actualOutput - The actual output
 * @param {object|string} expectations - The output expectations
 * @param {string} outputType - Type of output (stdout/stderr/output)
 * @param {string} testName - The test name for error messages
 */
function validateOutputExpectations(actualOutput, expectations, outputType, testName) {
  // Handle simple string expectation (backwards compatibility)
  if (typeof expectations === 'string') {
    expectations = { contains: expectations };
  }

  // Handle array of expectations
  if (Array.isArray(expectations)) {
    for (const exp of expectations) {
      validateSingleOutputExpectation(actualOutput, exp, outputType);
    }
    return;
  }

  // Handle single expectation object
  validateSingleOutputExpectation(actualOutput, expectations, outputType);
}

/**
 * Validate a single output expectation
 * @param {string} actualOutput - The actual output
 * @param {object} expectation - The expectation configuration
 * @param {string} outputType - Type of output (stdout/stderr/output)
 */
function validateSingleOutputExpectation(actualOutput, expectation, outputType) {
  debugLog(`Validating ${outputType} expectation: ${JSON.stringify(expectation)}`);

  // Support different ways to specify the expectation
  if (expectation.contains !== undefined) {
    compareValue(actualOutput, { comparator: 'contains', value: expectation.contains, negate: expectation.negate }, `${outputType} contains`);
  } else if (expectation.matches !== undefined || expectation.regex !== undefined) {
    const pattern = expectation.matches || expectation.regex;
    compareValue(actualOutput, { comparator: 'matches', value: pattern, negate: expectation.negate }, `${outputType} matches`);
  } else if (expectation.equals !== undefined) {
    compareValue(actualOutput, { comparator: 'equals', value: expectation.equals, negate: expectation.negate }, `${outputType} equals`);
  } else if (expectation.exists !== undefined) {
    compareValue(actualOutput, { comparator: 'exists', negate: expectation.negate }, `${outputType} exists`);
  } else {
    // Support direct comparator format
    compareValue(actualOutput, expectation, outputType);
  }
}

/**
 * Validate JSON expectations
 * @param {object} actualJson - The parsed JSON output
 * @param {object} expectations - The JSON expectations
 * @param {string} testName - The test name for error messages
 */
function validateJsonExpectations(actualJson, expectations, testName) {
  debugLog(`Validating JSON expectations for: ${testName}`);

  if (Array.isArray(expectations)) {
    for (const exp of expectations) {
      validateSingleJsonExpectation(actualJson, exp);
    }
  } else {
    validateSingleJsonExpectation(actualJson, expectations);
  }
}

/**
 * Validate a single JSON expectation
 * @param {object} actualJson - The parsed JSON output
 * @param {object} expectation - The expectation configuration
 */
function validateSingleJsonExpectation(actualJson, expectation) {
  if (expectation.path) {
    // JSON path expectation
    const matches = JSONPath({ path: expectation.path, json: actualJson });
    if (!matches.length) {
      throw new Error(`JSONPath "${expectation.path}" not found in output`);
    }

    const extractedValue = matches[0];
    compareValue(extractedValue, expectation, `JSONPath "${expectation.path}"`);
  } else {
    // Direct JSON comparison
    compareValue(actualJson, expectation, 'JSON output');
  }
}

/**
 * HTTP body comparison test executor - compares bodies of two HTTP calls
 * @param {object} test - The test configuration
 * @returns {Promise<boolean>} - Promise resolving to true when test passes, rejecting when it fails
 */
async function executeHttpBodyComparisonTest(test) {
  if (!test.httpBodyComparison) {
    throw new Error('HTTP body comparison configuration missing for body comparison test');
  }

  const config = test.httpBodyComparison;

  if (!config.request1 || !config.request2) {
    throw new Error('Both request1 and request2 are required for HTTP body comparison');
  }

  // Create descriptive test name
  const testName = `HTTP Body Comparison: ${config.request1.http.method} ${config.request1.http.url}${config.request1.http.path} vs ${config.request2.http.method} ${config.request2.http.url}${config.request2.http.path}`;

  try {
    debugLog(`Executing HTTP body comparison test: ${testName}`);

    // Execute both HTTP requests using the existing HTTP request logic
    debugLog('Executing first HTTP request...');
    const response1 = await executeHttpRequestInternal(config.request1);

    // Apply delay between requests if specified
    if (config.delaySeconds && config.delaySeconds > 0) {
      debugLog(`Waiting ${config.delaySeconds} seconds before executing second request...`);
      await sleep(config.delaySeconds * 1000);
    }

    debugLog('Executing second HTTP request...');
    const response2 = await executeHttpRequestInternal(config.request2);

    // Get the bodies
    let body1 = response1.body;
    let body2 = response2.body;

    // Apply JSON filtering if specified
    if (config.parseAsJson) {
      debugLog('Parsing responses as JSON for comparison');

      // Parse bodies as JSON if they're strings
      if (typeof body1 === 'string') {
        try {
          body1 = JSON.parse(body1);
        } catch (error) {
          throw new Error(`Failed to parse response1 body as JSON: ${error.message}`);
        }
      }

      if (typeof body2 === 'string') {
        try {
          body2 = JSON.parse(body2);
        } catch (error) {
          throw new Error(`Failed to parse response2 body as JSON: ${error.message}`);
        }
      }

      // Apply JSONPath filtering to remove specified items
      if (config.removeJsonPaths && Array.isArray(config.removeJsonPaths)) {
        debugLog(`Applying JSONPath filtering to remove: ${config.removeJsonPaths.join(', ')}`);
        body1 = filterJsonByJsonPath(body1, config.removeJsonPaths);
        body2 = filterJsonByJsonPath(body2, config.removeJsonPaths);
      }
    }

    // Compare the bodies
    debugLog('Comparing response bodies...');
    const bodiesMatch = deepCompare(body1, body2);

    if (!bodiesMatch) {
      // Calculate differences using deep-diff
      const differences = diff(body1, body2);
      let errorMessage = 'HTTP response bodies do not match';

      if (differences && differences.length > 0) {
        const diffOutput = formatHttpBodyDifferences(differences, body1, body2);
        errorMessage += `:\n\nDifferences:\n${diffOutput}`;
      } else {
        // Fallback to showing both bodies if diff calculation fails
        const body1Str = typeof body1 === 'string' ? body1 : JSON.stringify(body1, null, 2);
        const body2Str = typeof body2 === 'string' ? body2 : JSON.stringify(body2, null, 2);
        errorMessage += `:\n\nResponse 1 body:\n${body1Str}\n\nResponse 2 body:\n${body2Str}`;
      }

      throw new Error(errorMessage);
    }

    debugLog(`✓ HTTP body comparison test passed: bodies match`);
    return true;

  } catch (error) {
    debugLog(`✗ HTTP body comparison test failed: ${testName}`);
    debugLog(`Error: ${error.message}`);
    throw error;
  }
}

/**
 * Execute a single HTTP request for body comparison (reuses existing HTTP test logic)
 * @param {object} requestConfig - The request configuration
 * @returns {Promise<object>} - The HTTP response
 */
async function executeHttpRequestInternal(requestConfig) {
  if (!requestConfig.http) {
    throw new Error('HTTP configuration missing in request config');
  }

  // Resolve environment variables in URL and path
  requestConfig.http.url = resolveEnvVarsInUrl(requestConfig.http.url);
  if (typeof requestConfig.http.path === 'string') {
    requestConfig.http.path = resolveEnvVarsInString(requestConfig.http.path);
  }

  // Resolve environment variables in headers and body
  if (requestConfig.http.headers && typeof requestConfig.http.headers === 'object') {
    for (const [key, value] of Object.entries(requestConfig.http.headers)) {
      if (typeof value === 'string') {
        requestConfig.http.headers[key] = resolveEnvVarsInString(value);
      }
    }
  }
  if (typeof requestConfig.http.body === 'string') {
    requestConfig.http.body = resolveEnvVarsInString(requestConfig.http.body);
  }
  if (typeof requestConfig.http.bodyFile === 'string') {
    requestConfig.http.bodyFile = resolveEnvVarsInString(requestConfig.http.bodyFile);
  }

  let response;

  if (requestConfig.source.type === 'local') {
    debugLog('Executing local HTTP request');
    response = await executeLocalHttpRequest(requestConfig.http);
  } else if (requestConfig.source.type === 'pod') {
    if (!requestConfig.source.selector) {
      throw new Error('Kubernetes selector is required for pod-based requests');
    }
    debugLog(`Executing HTTP request via pod ${JSON.stringify(requestConfig.source.selector)}`);
    response = await executePodHttpRequest(requestConfig);
  } else {
    throw new Error(`Unsupported source type: ${requestConfig.source.type}`);
  }

  return response;
}