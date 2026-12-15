import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

describe('locking', () => {

  describe('live lock', () => {
    let sandbox;
    let lockPath;

    before(() => {
      sandbox = createSandbox();
      lockPath = path.join(sandbox.root, '.assets.lock');
    });

    after(() => {
      sandbox.cleanup();
    });

    /**
     * Write a lock file holding the test runner's PID (a live process).
     */
    const writeLiveLock = () => {
      writeFileSync(lockPath, `${process.pid}\n`);
    };

    it('blocks update, mirror, libraries add and libraries remove with exit 1', async () => {
      writeLiveLock();

      const commands = [
        ['update'],
        ['mirror', 'https://example.test/v1/content-types'],
        ['libraries', 'add', 'main.h5p'],
        ['libraries', 'remove', 'H5P.Main'],
      ];

      for (const args of commands) {
        // eslint-disable-next-line no-await-in-loop
        const result = await sandbox.run(args);
        assert.equal(result.code, 1, `command ${args.join(' ')} should exit 1`);
        assert.match(result.stderr, /Assets are locked by process/);
        assert.match(result.stderr, /another update, mirror or library operation is running/);
      }
    });

    it('leaves the assets unchanged', async () => {
      writeLiveLock();

      const result = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(result.code, 1);

      // No library was installed.
      const librariesPath = path.join(sandbox.root, 'assets/libraries');
      const { readdirSync } = await import('fs');
      assert.deepEqual(readdirSync(librariesPath).sort(), []);
    });
  });

  describe('stale lock', () => {
    let sandbox;
    let lockPath;

    before(() => {
      sandbox = createSandbox();
      lockPath = path.join(sandbox.root, '.assets.lock');
    });

    after(() => {
      sandbox.cleanup();
    });

    it('takes over a lock of a dead process and removes it afterwards', async () => {
      // A PID that is almost certainly not running.
      const deadPid = 999999;
      writeFileSync(lockPath, `${deadPid}\n`);

      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));

      const result = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(result.code, 0);
      assert.doesNotMatch(result.stderr, /Assets are locked/);

      // The command ran and the lock was removed.
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0')));
      assert.equal(existsSync(lockPath), false);
    });
  });

  describe('read-only commands', () => {
    let sandbox;
    let lockPath;

    before(() => {
      sandbox = createSandbox();
      lockPath = path.join(sandbox.root, '.assets.lock');
    });

    after(() => {
      sandbox.cleanup();
    });

    it('runs libraries list, manifest list and check despite a live lock', async () => {
      writeFileSync(lockPath, `${process.pid}\n`);

      // Install a library first so the list commands have something to show.
      // Remove the lock temporarily for the install.
      const { rmSync } = await import('fs');
      rmSync(lockPath, { force: true });

      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      // Re-create the live lock.
      writeFileSync(lockPath, `${process.pid}\n`);

      const list = await sandbox.run(['libraries', 'list']);
      assert.equal(list.code, 0);
      assert.ok(list.stdout.includes('H5P.Main 1.0.0'));

      const manifestList = await sandbox.run(['manifest', 'list', 'H5P.Main']);
      assert.equal(manifestList.code, 0);
      assert.match(manifestList.stdout, /Manifest entry for H5P\.Main/);

      const check = await sandbox.run(['check']);
      assert.equal(check.code, 0);
      assert.match(check.stdout, /Running all checks/);
    });
  });
});