import { readFileSync, readdirSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import Ajv from 'ajv';
import validator from 'validator';

import { MACHINE_NAME_MAX_LENGTH, MACHINE_NAME_SAFE_CORE } from './h5p-utils.js';

/** @constant {string} SCHEMAS_DIR Directory holding the JSON schema files. */
const SCHEMAS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'schemas');

/** @constant {number} URL_MAX_LENGTH Maximum length of a URL string. */
const URL_MAX_LENGTH = 2048;

/** @constant {string} MACHINE_NAME_FORMAT Ajv format name for safe H5P machine names. */
const MACHINE_NAME_FORMAT = 'machine-name';

/** @constant {string} HTTPS_URL_FORMAT Ajv format name for https URLs. */
const HTTPS_URL_FORMAT = 'https-url';

/** @constant {string} HTTP_URL_FORMAT Ajv format name for http(s) URLs. */
const HTTP_URL_FORMAT = 'http-url';

/** @constant {string} DATE_TIME_FORMAT Ajv format name for ISO 8601 date-times. */
const DATE_TIME_FORMAT = 'date-time';

// Cache of compiled validators, keyed by schema name then mode.
const validatorCache = new Map();

/**
 * Check whether a value is a safe H5P machine name (alphanumeric/underscore segments separated by single `.` or `-`).
 * @param {string} value Value to check.
 * @returns {boolean} True if the value is a safe machine name.
 */
const isMachineName = (value) => {
  return typeof value === 'string'
    && value.length <= MACHINE_NAME_MAX_LENGTH
    && new RegExp(`^${MACHINE_NAME_SAFE_CORE}$`).test(value);
};

/**
 * Check whether a value is a URL with an allowed protocol.
 * @param {string} value Value to check.
 * @param {string[]} protocols Allowed protocols.
 * @returns {boolean} True if the value is a valid URL with an allowed protocol.
 */
const isUrl = (value, protocols) => {
  return typeof value === 'string'
    && value.length <= URL_MAX_LENGTH
    && validator.isURL(value, {
      protocols,
      require_protocol: true,
      require_valid_protocol: true,
      require_tld: false,
    });
};

/**
 * Check whether a value is a strict ISO 8601 date-time.
 * @param {string} value Value to check.
 * @returns {boolean} True if the value is a valid ISO 8601 date-time.
 */
const isDateTime = (value) => {
  return typeof value === 'string' && validator.isISO8601(value, { strict: true });
};

/**
 * Register the custom formats on an Ajv instance.
 * @param {Ajv} ajv Ajv instance.
 */
const addFormats = (ajv) => {
  ajv.addFormat(MACHINE_NAME_FORMAT, isMachineName);
  ajv.addFormat(HTTPS_URL_FORMAT, (value) => isUrl(value, ['https']));
  ajv.addFormat(HTTP_URL_FORMAT, (value) => isUrl(value, ['http', 'https']));
  ajv.addFormat(DATE_TIME_FORMAT, isDateTime);
};

/**
 * Register all schema files with an Ajv instance, keyed by file name, so cross-file $refs resolve.
 * @param {Ajv} ajv Ajv instance.
 */
const addSchemas = (ajv) => {
  readdirSync(SCHEMAS_DIR)
    .filter((file) => file.endsWith('.json'))
    .forEach((file) => {
      const schemaName = file.replace(/\.json$/, '');
      const schema = JSON.parse(readFileSync(path.join(SCHEMAS_DIR, file), 'utf8'));
      ajv.addSchema(schema, `${schemaName}.json`);
    });
};

/**
 * Create an Ajv instance for the given mode.
 * @param {'strict'|'sanitize'} mode Validation mode.
 * @returns {Ajv} Ajv instance.
 */
const createAjv = (mode) => {
  const options = mode === 'sanitize'
    ? { allErrors: true, removeAdditional: 'all', useDefaults: true }
    : { allErrors: true };

  const ajv = new Ajv(options);
  addFormats(ajv);
  addSchemas(ajv);
  return ajv;
};

/**
 * Get the compiled validator for a schema, building and caching it on first use.
 * @param {string} schemaName Schema file name without extension, e.g. "library-json-schema".
 * @param {object} [options] Options.
 * @param {'strict'|'sanitize'} [options.mode] Validation mode, defaults to "strict".
 * @returns {function(object): boolean} The compiled Ajv validation function.
 */
export const getValidator = (schemaName, { mode = 'strict' } = {}) => {
  if (!validatorCache.has(schemaName)) {
    validatorCache.set(schemaName, new Map());
  }

  const modeCache = validatorCache.get(schemaName);
  if (modeCache.has(mode)) {
    return modeCache.get(mode);
  }

  const schemaPath = path.join(SCHEMAS_DIR, `${schemaName}.json`);
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8'));
  const validate = createAjv(mode).compile(schema);

  modeCache.set(mode, validate);
  return validate;
};

/**
 * Validate data against a schema.
 * @param {string} schemaName Schema file name without extension.
 * @param {object} data Data to validate.
 * @param {object} [options] Options.
 * @param {'strict'|'sanitize'} [options.mode] Validation mode, defaults to "strict".
 * @returns {{ valid: boolean, errors: object[], data: object }} Validation result.
 */
export const validate = (schemaName, data, { mode = 'strict' } = {}) => {
  const isValid = getValidator(schemaName, { mode })(data);
  return {
    valid: isValid,
    errors: isValid ? [] : (getValidator(schemaName, { mode }).errors ?? []),
    data,
  };
};

/**
 * Format Ajv validation errors for logging.
 * @param {object[]} errors Ajv error list.
 * @returns {string[]} Human-readable error messages.
 */
export const formatErrors = (errors) => {
  return (errors ?? []).map((error) => {
    const detail = error.keyword === 'additionalProperties' ? `: "${error.params.additionalProperty}"` : '';
    return `${error.instancePath || '/'} ${error.message}${detail}`;
  });
};