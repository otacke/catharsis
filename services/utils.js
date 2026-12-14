import { existsSync, readFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import Ajv from 'ajv';
import chalk from 'chalk';
import cron from 'node-cron';
import sanitizeHtml from 'sanitize-html';
import validator from 'validator';

/** @constant {string} DEFAULT_PROTOCOL Default protocol for the server. */
const DEFAULT_PROTOCOL = 'https';

/** @constant {string} DEFAULT_HOSTNAME Default hostname for the server. */
const DEFAULT_HOSTNAME = 'localhost';

/** @constant {number} DEFAULT_PORT Default port for the server. */
const DEFAULT_PORT = 8080;

/** @constant {string} DEFAULT_PID_FILE Default PID file path. */
const DEFAULT_PID_FILE = '.server.pid';

/** @constant {boolean} DEFAULT_DETACHED Default detached mode for the server. */
const DEFAULT_DETACHED = false;

/** @constant {Array} DEFAULT_MIRRORS Default mirrors configuration. */
const DEFAULT_MIRRORS = [];

/** @constant {number} DEFAULT_RATE_LIMIT_WINDOW_MS Default rate limit window in milliseconds. */
const DEFAULT_RATE_LIMIT_WINDOW_MS = 3600000; // 1 hour

/** @constant {number} DEFAULT_RATE_LIMIT_MAX_REQUESTS Default max requests per rate limit window. */
const DEFAULT_RATE_LIMIT_MAX_REQUESTS = 250;

/**
 * Compare two semantic version strings.
 * @param {string} v1 The first version string.
 * @param {string} v2 The second version string.
 * @returns {number} 1 if v1 > v2, -1 if v1 < v2, 0 if v1 === v2.
 */
export const compareVersions = (v1, v2) => {
  const v1Parts = v1.split('.').map(Number);
  const v2Parts = v2.split('.').map(Number);

  for (let i = 0; i < Math.max(v1Parts.length, v2Parts.length); i++) {
    const part1 = v1Parts[i] || 0;
    const part2 = v2Parts[i] || 0;

    if (part1 > part2) {
      return 1;
    }
    if (part1 < part2) {
      return -1;
    }
  }

  return 0;
};

/**
 * Check if a string is a valid UUID.
 * @param {string} uuid The UUID to validate.
 * @returns {boolean} True if the UUID is valid, false otherwise.
 */
export const isValidUUID = (uuid) => {
  const uuidRegex = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
  return uuidRegex.test(uuid);
};

/**
 * Get the local IP address of the machine.
 * @returns {string} The local IP address or hostname.
 */
export const getLocalIPAddress = () => {
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const iface of interfaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }

  return 'localhost'; // Fallback to localhost if no external IP is found
};

/** @constant {string} CONFIG_SCHEMA_PATH Path to the configuration JSON schema. */
const CONFIG_SCHEMA_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'schemas',
  'config-schema.json',
);

/**
 * Validate mirror entries that JSON schema cannot express: cron expressions and http/https policy for mirror URLs.
 * @param {object[]} mirrors List of mirror configuration entries.
 * @returns {string[]} List of error messages, empty if all mirrors are valid.
 */
const validateMirrors = (mirrors) => {
  const errors = [];

  // No TLD required, so intranet mirrors like https://hub/ or https://localhost:8443/ remain possible.
  const urlOptions = { require_protocol: true, require_valid_protocol: true, require_tld: false };

  mirrors.forEach((mirror, index) => {
    if (!cron.validate(mirror.cron)) {
      errors.push(`mirrors[${index}].cron: "${mirror.cron}" is not a valid cron expression`);
    }

    if (!validator.isURL(mirror.url, { ...urlOptions, protocols: ['http', 'https'] })) {
      errors.push(`mirrors[${index}].url: "${mirror.url}" is not a valid http(s) URL`);
    }
    else if (!mirror.allowInsecure && !validator.isURL(mirror.url, { ...urlOptions, protocols: ['https'] })) {
      errors.push(`mirrors[${index}].url: "${mirror.url}" must use https (set "allowInsecure": true to allow http)`);
    }
  });

  return errors;
};

/**
 * Resolve the security-relevant settings for mirroring from a mirror URL.
 * @param {string} url Mirror URL (the configured endpoint, not a derived package/screenshot URL).
 * @param {object} [config] Configuration object (with mirrors); loaded from file if not given.
 * @param {object} [options] Options.
 * @param {boolean} [options.insecure] If true, allow http as if the mirror were configured with allowInsecure.
 * @returns {object} Settings: { allowedHosts, protocols, allowPrivateNetworks, policy, limits }.
 */
export const getMirrorSettings = (url, config, { insecure = false } = {}) => {
  const loadedConfig = config ?? loadConfig();
  const mirrors = loadedConfig.mirrors ?? [];
  const limits = loadedConfig.limits ?? {};

  const entry = mirrors.find((mirror) => mirror.url === url);

  const mirrorHost = new URL(url).hostname;
  const allowedHosts = entry ? [mirrorHost, ...(entry.assetHosts ?? [])] : [mirrorHost];
  const protocols = (entry?.allowInsecure || insecure) ? ['http', 'https'] : ['https'];

  return {
    allowedHosts,
    protocols,
    allowPrivateNetworks: entry?.allowPrivateNetworks ?? false,
    policy: { allow: entry?.allow, deny: entry?.deny, adoptUnknown: entry?.adoptUnknown ?? false },
    limits,
  };
};

/**
 * Load and validate configuration from file, or return defaults.
 * @param {object} defaults Default configuration values
 * @param {number} defaults.port Default port to use
 * @param {string} defaults.pidFile Default PID file path
 * @param {string} [configFileName] Name of the config file
 * @returns {object} Configuration object with defaults applied
 */
export const loadConfig = (
  defaults = {
    protocol: DEFAULT_PROTOCOL,
    hostname: DEFAULT_HOSTNAME,
    port: DEFAULT_PORT,
    pidFile: DEFAULT_PID_FILE,
    detached: DEFAULT_DETACHED,
    mirrors: DEFAULT_MIRRORS,
    rateLimitWindowMS: DEFAULT_RATE_LIMIT_WINDOW_MS,
    rateLimitMaxRequests: DEFAULT_RATE_LIMIT_MAX_REQUESTS,
  },
  configFileName = '.catharsis-config.json',
) => {
  const currentFilePath = fileURLToPath(import.meta.url);
  const projectRoot = path.resolve(path.dirname(currentFilePath), '..');

  const configPath = path.join(projectRoot, configFileName);

  // Without a config file, still run the schema on an empty object, so schema defaults (e.g. trustProxy) apply.
  let loadedConfig = {};

  if (existsSync(configPath)) {
    // Fail fast on invalid configuration: print every error and exit non-zero, so broken config is never used.
    try {
      loadedConfig = JSON.parse(readFileSync(configPath, 'utf8'));
    }
    catch (error) {
      console.error(chalk.red(`Error: Configuration file "${configFileName}" is not valid JSON: ${error.message}`));
      process.exit(1);
    }

    if (typeof loadedConfig !== 'object' || loadedConfig === null || Array.isArray(loadedConfig)) {
      console.error(chalk.red(`Error: Configuration file "${configFileName}" must contain a JSON object`));
      process.exit(1);
    }

    // JSON.parse creates "__proto__" as own property; reject explicitly so it can never reach config object.
    if (Object.hasOwn(loadedConfig, '__proto__')) {
      console.error(chalk.red(`Error: Configuration file "${configFileName}" must not contain a "__proto__" key`));
      process.exit(1);
    }
  }

  const schema = JSON.parse(readFileSync(CONFIG_SCHEMA_PATH, 'utf8'));
  const ajv = new Ajv({ allErrors: true, useDefaults: true });
  const validate = ajv.compile(schema);

  if (!validate(loadedConfig)) {
    const messages = validate.errors.map((error) => {
      const detail = error.keyword === 'additionalProperties' ? `: "${error.params.additionalProperty}"` : '';
      return `${error.instancePath || '/'} ${error.message}${detail}`;
    });
    console.error(chalk.red(`Error: Configuration file "${configFileName}" is invalid:`));
    messages.forEach((message) => {
      console.error(chalk.red(`- ${message}`));
    });
    process.exit(1);
  }

  // Unknown top-level keys are reported as warnings instead of failing the run.
  const knownKeys = Object.keys(schema.properties);
  Object.keys(loadedConfig).forEach((key) => {
    if (!knownKeys.includes(key)) {
      console.warn(chalk.yellow(`Warning: Unknown configuration key "${key}" in "${configFileName}" is ignored`));
      delete loadedConfig[key];
    }
  });

  const mirrorErrors = validateMirrors(loadedConfig.mirrors ?? []);
  if (mirrorErrors.length > 0) {
    console.error(chalk.red(`Error: Configuration file "${configFileName}" contains invalid mirrors:`));
    mirrorErrors.forEach((message) => {
      console.error(chalk.red(`- ${message}`));
    });
    process.exit(1);
  }

  const config = { ...defaults, ...loadedConfig };

  // Resolve the PID file against the project root, so CLI runs from any directory use the same file.
  config.pidFile = path.resolve(projectRoot, config.pidFile);

  return config;
};

/**
 * Normalize untrusted text for display: remove all HTML tags, control characters and surrounding whitespace.
 * @param {string} text Text to normalize.
 * @returns {string} Normalized text; HTML special characters stay escaped as entities.
 */
export const normalizeText = (text) => {
  const withoutTags = sanitizeHtml(String(text), { allowedTags: [], allowedAttributes: {} });
  return withoutTags.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
};

/** @constant {number} SAFE_TEXT_MAX_LENGTH Default maximum length of untrusted text in logs. */
const SAFE_TEXT_MAX_LENGTH = 200;

/** @constant {RegExp} REGEXP_UNSAFE_TERMINAL_CHARS C0/C1 control characters (incl. ANSI escapes) and bidi controls. */
const REGEXP_UNSAFE_TERMINAL_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

/**
 * Make an untrusted value safe for logs and the terminal: strip control characters and truncate.
 * @param {string|number|boolean|object|null|undefined} value Value to print; non-strings are converted with String().
 * @param {number} [max] Maximum length; longer text is cut and ends in "…".
 * @returns {string} Safe text.
 */
export const safeText = (value, max = SAFE_TEXT_MAX_LENGTH) => {
  const text = String(value).replace(REGEXP_UNSAFE_TERMINAL_CHARS, '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
};
