import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { createSandbox } from '../helpers/sandbox.js';

describe('general CLI behaviour', () => {

  describe('command dispatch', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('prints an error without a command', async () => {
      const result = await sandbox.run([]);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /> Please provide a command/);
    });

    it('prints an error for an unknown command', async () => {
      const result = await sandbox.run(['foo']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /> 'foo' is not a valid command/);
    });

    it('creates the asset folders and initial files on the first run', async () => {
      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);

      ['assets/libraries', 'assets/exports', 'assets/temp', 'assets/files'].forEach((folder) => {
        assert.ok(existsSync(path.join(sandbox.root, folder)), `${folder} should exist`);
      });

      const manifest = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
      assert.deepEqual(manifest, { contentTypes: [] });
      assert.ok(existsSync(path.join(sandbox.root, 'assets/hub-registry.json')));
    });
  });

  describe('configuration validation', () => {
    const runWithConfig = async (config) => {
      const sandbox = createSandbox({ config });
      try {
        return await sandbox.run(['check']);
      }
      finally {
        sandbox.cleanup();
      }
    };

    it('exits with 1 when the config is not valid JSON', async () => {
      const sandbox = createSandbox();
      try {
        writeFileSync(path.join(sandbox.root, '.catharsis-config.json'), '{not json');
        const result = await sandbox.run(['check']);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /is not valid JSON/);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('exits with 1 when the config is not an object', async () => {
      const result = await runWithConfig([]);
      assert.equal(result.code, 1);
      assert.match(result.stderr, /must contain a JSON object/);
    });

    it('exits with 1 when the config contains a __proto__ key', async () => {
      // JSON.parse creates "__proto__" as an own property; the loader must reject it.
      const sandbox = createSandbox();
      try {
        writeFileSync(path.join(sandbox.root, '.catharsis-config.json'), '{"__proto__": {"polluted": true}}');
        const result = await sandbox.run(['check']);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /must not contain a "__proto__" key/);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('exits with 1 and lists every schema error for a config with wrong types', async () => {
      const result = await runWithConfig({
        port: 'x',
        rateLimitMaxRequests: 0,
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /port must be integer/);
      assert.match(result.stderr, /rateLimitMaxRequests must be >= 1/);
    });

    it('exits with 1 for an invalid cron expression', async () => {
      const result = await runWithConfig({
        mirrors: [{ url: 'https://example.com/registry', cron: 'not a cron' }],
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /is not a valid cron expression/);
    });

    it('exits with 1 for an http mirror without allowInsecure', async () => {
      const result = await runWithConfig({
        mirrors: [{ url: 'http://127.0.0.1:9999/registry', cron: '* * * * *' }],
      });
      assert.equal(result.code, 1);
      assert.match(result.stderr, /must use https/);
    });

    it('warns about an unknown config key but still runs the command', async () => {
      const result = await runWithConfig({ unknownKey: true });
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Unknown configuration key "unknownKey"/);
      assert.match(result.stdout, /Running all checks/);
    });
  });
});