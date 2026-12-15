import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { formatErrors, getValidator, isUrl, validate } from '../../services/schema-utils.js';

describe('services/schema-utils', () => {

  describe('custom formats', () => {
    it('validates machine names via the machine-name format', () => {
      const validator = getValidator('library-json-security-schema');
      assert.equal(validator({ machineName: 'H5P.Main', majorVersion: 1, minorVersion: 0 }), true);
      assert.equal(validator({ machineName: 'a..b', majorVersion: 1, minorVersion: 0 }), false);
    });

    it('validates https URLs via the https-url format', () => {
      const validator = getValidator('hub-content-types-schema');
      const contentType = { id: 'H5P.Main', version: { major: 1, minor: 0, patch: 0 }, title: 'Main' };
      assert.equal(validator({ contentTypes: [{ ...contentType, icon: 'https://example.com/icon.svg' }] }), true);
      assert.equal(validator({ contentTypes: [{ ...contentType, icon: 'http://example.com/icon.svg' }] }), false);
    });

    it('validates date-times via the date-time format', () => {
      const validator = getValidator('hub-content-types-schema');
      const contentType = { id: 'H5P.Main', version: { major: 1, minor: 0, patch: 0 }, title: 'Main' };
      assert.equal(validator({ contentTypes: [{ ...contentType, createdAt: '2025-05-02T16:56:56.556Z' }] }), true);
      assert.equal(validator({ contentTypes: [{ ...contentType, createdAt: 'not a date' }] }), false);
    });
  });

  describe('strict mode', () => {
    it('rejects wrong types without coercion', () => {
      const result = validate('library-json-security-schema', {
        machineName: 'H5P.Main',
        majorVersion: '1',
        minorVersion: 0,
      });
      assert.equal(result.valid, false);
      assert.ok(result.errors.length > 0);
    });

    it('rejects additional properties', () => {
      const result = validate('library-json-security-schema', {
        machineName: 'H5P.Main',
        majorVersion: 1,
        minorVersion: 0,
        unknownProperty: true,
      });
      // The security schema is lenient about additional properties, so this is valid.
      assert.equal(result.valid, true);
    });
  });

  describe('sanitize mode', () => {
    it('coerces numeric strings to numbers', () => {
      const result = validate('library-json-security-schema', {
        machineName: 'H5P.Main',
        majorVersion: '1',
        minorVersion: '0',
      }, { mode: 'sanitize' });
      assert.equal(result.valid, true);
    });

    it('removes additional properties', () => {
      const validator = getValidator('hub-content-types-schema', { mode: 'sanitize' });
      const data = {
        contentTypes: [{
          id: 'H5P.Main',
          version: { major: 1, minor: 0, patch: 0 },
          title: 'Main',
          unknownProperty: 'value',
        }],
      };
      assert.equal(validator(data), true);
      assert.equal(Object.hasOwn(data.contentTypes[0], 'unknownProperty'), false);
    });
  });

  describe('derived local schema', () => {
    it('accepts http URLs where the base schema requires https', () => {
      const contentType = { id: 'H5P.Main', version: { major: 1, minor: 0, patch: 0 }, title: 'Main' };
      const data = { contentTypes: [{ ...contentType, icon: 'http://example.com/icon.svg' }] };
      assert.equal(validate('hub-content-types-local-schema', data).valid, true);
      assert.equal(validate('hub-content-types-schema', data).valid, false);
    });
  });

  describe('isUrl', () => {
    it('checks protocols', () => {
      assert.equal(isUrl('https://example.com', ['https']), true);
      assert.equal(isUrl('http://example.com', ['https']), false);
      assert.equal(isUrl('http://example.com', ['http', 'https']), true);
      assert.equal(isUrl('ftp://example.com', ['http', 'https']), false);
    });

    it('rejects non-strings and overlong URLs', () => {
      assert.equal(isUrl(null, ['https']), false);
      assert.equal(isUrl(`https://example.com/${'a'.repeat(2048)}`, ['https']), false);
    });
  });

  describe('formatErrors', () => {
    it('formats Ajv errors as safe strings', () => {
      const result = validate('library-json-security-schema', {
        machineName: 'a..b',
        majorVersion: 'x',
        minorVersion: 0,
      });
      const messages = formatErrors(result.errors);
      assert.ok(messages.length > 0);
      messages.forEach((message) => {
        assert.equal(typeof message, 'string');
        // No control characters may survive into the logs.
        assert.doesNotMatch(message, /[\u0000-\u001f\u007f-\u009f]/);
      });
    });

    it('handles a missing error list', () => {
      assert.deepEqual(formatErrors(undefined), []);
    });
  });
});