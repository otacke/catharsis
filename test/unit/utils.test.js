import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  compareVersions,
  getMirrorSettings,
  isValidUUID,
  normalizeText,
  safeText,
} from '../../services/utils.js';

describe('services/utils', () => {

  describe('compareVersions', () => {
    it('compares versions of equal length', () => {
      assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
      assert.equal(compareVersions('1.0.1', '1.0.0'), 1);
      assert.equal(compareVersions('1.0.0', '1.0.1'), -1);
      assert.equal(compareVersions('2.0.0', '1.9.9'), 1);
    });

    it('compares versions of different length, treating missing parts as 0', () => {
      assert.equal(compareVersions('1.0', '1.0.0'), 0);
      assert.equal(compareVersions('1.0.1', '1.0'), 1);
      assert.equal(compareVersions('1.0', '1.0.1'), -1);
    });
  });

  describe('isValidUUID', () => {
    it('accepts valid UUIDs of versions 1 to 8', () => {
      // Version 4 (random) and version 7 (hub-api.h5p.org uses these).
      ['550e8400-e29b-41d4-a716-446655440000', '550e8400-e29b-71d4-a716-446655440000'].forEach((uuid) => {
        assert.equal(isValidUUID(uuid), true, `${uuid} should be valid`);
      });
    });

    it('accepts uppercase UUIDs', () => {
      assert.equal(isValidUUID('550E8400-E29B-41D4-A716-446655440000'), true);
    });

    it('rejects malformed UUIDs', () => {
      ['', 'not-a-uuid', '550e8400e29b41d4a716446655440000', '550e8400-e29b-41d4-a716', null, 42].forEach((uuid) => {
        assert.equal(isValidUUID(uuid), false, `${JSON.stringify(uuid)} should be invalid`);
      });
    });

    it('rejects UUIDs of version 9 and above', () => {
      assert.equal(isValidUUID('550e8400-e29b-91d4-a716-446655440000'), false);
    });
  });

  describe('normalizeText', () => {
    it('removes HTML tags', () => {
      // sanitize-html drops the content of script and style elements entirely.
      assert.equal(normalizeText('<script>alert(1)</script>Hello'), 'Hello');
      assert.equal(normalizeText('<b>bold</b>'), 'bold');
    });

    it('removes control characters', () => {
      assert.equal(normalizeText('a\u0000b\u001fc'), 'a b c');
    });

    it('trims surrounding whitespace', () => {
      assert.equal(normalizeText('  hello  '), 'hello');
    });

    it('handles non-string input', () => {
      assert.equal(normalizeText(42), '42');
      assert.equal(normalizeText(null), 'null');
    });
  });

  describe('safeText', () => {
    it('removes control characters and bidi controls', () => {
      assert.equal(safeText('a\u0000b‮ c'), 'ab c');
    });

    it('truncates long text with an ellipsis', () => {
      const long = 'a'.repeat(300);
      const result = safeText(long);
      assert.equal(result.length, 201); // 200 characters plus the ellipsis
      assert.ok(result.endsWith('…'));
    });

    it('honours a custom maximum length', () => {
      assert.equal(safeText('abcdef', 3), 'abc…');
    });

    it('converts non-strings', () => {
      assert.equal(safeText(42), '42');
      assert.equal(safeText(null), 'null');
    });
  });

  describe('getMirrorSettings', () => {
    const config = {
      mirrors: [
        {
          url: 'https://mirror.example.com/registry',
          cron: '* * * * *',
          allowInsecure: true,
          allowPrivateNetworks: true,
          assetHosts: ['assets.example.com'],
          allow: ['H5P.*'],
          deny: ['H5P.Blocked'],
          adoptUnknown: true,
        },
        { url: 'https://secure.example.com/registry', cron: '* * * * *' },
      ],
      limits: { registryMaxBytes: 1234 },
    };

    it('resolves settings for a configured mirror', () => {
      const settings = getMirrorSettings('https://mirror.example.com/registry', config);
      assert.deepEqual(settings.allowedHosts, ['mirror.example.com', 'assets.example.com']);
      assert.deepEqual(settings.protocols, ['http', 'https']);
      assert.equal(settings.allowPrivateNetworks, true);
      assert.deepEqual(settings.policy, { allow: ['H5P.*'], deny: ['H5P.Blocked'], adoptUnknown: true });
      assert.deepEqual(settings.limits, { registryMaxBytes: 1234 });
    });

    it('resolves settings for a mirror without extra options', () => {
      const settings = getMirrorSettings('https://secure.example.com/registry', config);
      assert.deepEqual(settings.allowedHosts, ['secure.example.com']);
      assert.deepEqual(settings.protocols, ['https']);
      assert.equal(settings.allowPrivateNetworks, false);
      assert.deepEqual(settings.policy, { allow: undefined, deny: undefined, adoptUnknown: false });
    });

    it('resolves settings for an unconfigured URL', () => {
      const settings = getMirrorSettings('https://other.example.com/registry', config);
      assert.deepEqual(settings.allowedHosts, ['other.example.com']);
      assert.deepEqual(settings.protocols, ['https']);
      assert.equal(settings.allowPrivateNetworks, false);
    });

    it('allows http for an unconfigured URL with the insecure option', () => {
      const settings = getMirrorSettings('http://other.example.com/registry', config, { insecure: true });
      assert.deepEqual(settings.protocols, ['http', 'https']);
    });

    it('still requires https for a configured mirror without allowInsecure', () => {
      const settings = getMirrorSettings('https://secure.example.com/registry', config);
      assert.deepEqual(settings.protocols, ['https']);
    });
  });
});