import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { createFakeMirror } from '../helpers/fake-mirror.js';
import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';
import { startServer } from '../helpers/server.js';

describe('test helpers', () => {

  describe('sandbox', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('runs the CLI and creates the initial assets on first run', async () => {
      const result = await sandbox.run([]);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /> Please provide a command/);

      ['assets/libraries', 'assets/exports', 'assets/temp', 'assets/files'].forEach((folder) => {
        assert.ok(existsSync(path.join(sandbox.root, folder)), `${folder} should exist`);
      });
      const manifest = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
      assert.deepEqual(manifest, { contentTypes: [] });
      assert.ok(existsSync(path.join(sandbox.root, 'assets/hub-registry.json')));
    });

    it('imports a built package through the CLI', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));

      const add = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(add.code, 0);
      assert.doesNotMatch(add.stdout, /Import failed/);

      const list = await sandbox.run(['libraries', 'list']);
      assert.equal(list.code, 0);
      ['H5P.Main 1.0.0', 'H5P.Dep 1.0.0', 'H5P.Opt 1.0.0', 'H5P.Extra 1.0.0'].forEach((entry) => {
        assert.ok(list.stdout.includes(entry), `list should contain ${entry}`);
      });

      const runnable = await sandbox.run(['libraries', 'list', 'runnable']);
      assert.ok(runnable.stdout.includes('H5P.Main 1.0.0'));
      assert.ok(!runnable.stdout.includes('H5P.Dep 1.0.0'));

      const origins = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
      assert.equal(origins['H5P.Main-1.0'].origin, 'local');
    });

    it('exits with code 1 on an invalid config', async () => {
      const broken = createSandbox({ config: { port: 'x' } });
      try {
        const result = await broken.run(['check']);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /is invalid/);
      }
      finally {
        broken.cleanup();
      }
    });

    it('imports sandbox modules in-process', async () => {
      // A fresh sandbox, so the assertion does not depend on what earlier tests installed.
      const fresh = createSandbox();
      try {
        const { default: Manifest } = await fresh.importFromSandbox('models/manifest.js');
        const manifest = new Manifest();
        assert.deepEqual(manifest.getData(), { contentTypes: [] });
      }
      finally {
        fresh.cleanup();
      }
    });
  });

  describe('fake-mirror', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('serves registered routes and records requests', async () => {
      mirror.serveJSON('POST', '/registry', { contentTypes: [] });

      const response = await fetch(`${mirror.origin}/registry`, {
        method: 'POST',
        body: new URLSearchParams({ uuid: 'test' }),
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { contentTypes: [] });

      assert.equal(mirror.requests.length, 1);
      assert.equal(mirror.requests[0].method, 'POST');
      assert.equal(mirror.requests[0].pathname, '/registry');
      assert.equal(mirror.requests[0].body.toString(), 'uuid=test');
    });

    it('answers unregistered routes with 404', async () => {
      const response = await fetch(`${mirror.origin}/nope`);
      assert.equal(response.status, 404);
    });
  });

  describe('server', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = createSandbox();
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('answers requests on the free port', async () => {
      const response = await fetch(`${server.origin}/sites`);
      assert.equal(response.status, 200);

      const body = await response.json();
      assert.match(body.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('stops cleanly', async () => {
      await server.stop();
      // The process is gone; a second stop must not throw.
      await server.stop();
    });
  });
});