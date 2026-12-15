import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, buildPackageWithEntries, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

/** @constant {string} Minimal valid library.json for H5P.Main 1.0, used in crafted-entry fixtures. */
const MINIMAL_LIBRARY_JSON = JSON.stringify({ machineName: 'H5P.Main', majorVersion: 1, minorVersion: 0 });

describe('libraries import rejections', () => {

  describe('add rejections', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    /**
     * Add a crafted package and expect the import to fail with the given reason, leaving no trace.
     * @param {Buffer} packageBuffer The package to add.
     * @param {RegExp} reason Expected error reason in stderr.
     */
    const expectRejection = async (packageBuffer, reason) => {
      const packagePath = path.join(sandbox.root, 'crafted.h5p');
      writeFileSync(packagePath, packageBuffer);

      const result = await sandbox.run(['libraries', 'add', 'crafted.h5p']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Import failed/);
      assert.match(result.stderr, reason);

      // Nothing new in the libraries folder, and the temp folder is empty.
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/libraries')).sort(), []);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')).sort(), []);
    };

    it('rejects a symlink entry', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/evil.js', content: 'x', symlink: true },
        ]),
        /Symbolic link not allowed in ZIP/,
      );
    });

    it('rejects a ../ entry', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: '../evil.txt', content: 'x' },
        ]),
        /Path traversal detected in ZIP/,
      );
    });

    it('rejects a backslash in an entry name', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/back\\slash.txt', content: 'x' },
        ]),
        /Invalid file name in ZIP/,
      );
    });

    it('rejects a control character in an entry name', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/ctrl\u0001name.txt', content: 'x' },
        ]),
        /Invalid file name in ZIP/,
      );
    });

    it('rejects a .php file', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/evil.php', content: '<?php ?>' },
        ]),
        /File type not allowed in ZIP/,
      );
    });

    it('rejects a .html file', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/evil.html', content: '<html></html>' },
        ]),
        /File type not allowed in ZIP/,
      );
    });

    it('rejects a file without an extension', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/evil', content: 'x' },
        ]),
        /File type not allowed in ZIP/,
      );
    });

    it('rejects a library.json that is null', async () => {
      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: 'null' },
        ]),
        /Invalid library.json in H5P\.Main-1\.0/,
      );
    });

    it('rejects an invalid machine name', async () => {
      await expectRejection(
        buildPackageWithEntries([
          // eslint-disable-next-line @stylistic/js/max-len
          { name: 'H5P..Main-1.0/library.json', content: JSON.stringify({ machineName: 'H5P..Main', majorVersion: 1, minorVersion: 0, patchVersion: 0 }) },
        ]),
        /Invalid library.json in/,
      );
    });

    it('rejects a preloadedJs path with ../', async () => {
      await expectRejection(
        buildPackageWithEntries([
          {
            name: 'H5P.Main-1.0/library.json',
            content: JSON.stringify({
              machineName: 'H5P.Main',
              majorVersion: 1,
              minorVersion: 0,
              preloadedJs: [{ path: '../x.js' }],
            }),
          },
        ]),
        /Invalid library.json in/,
      );
    });

    it('rejects a preloadedJs path with .html', async () => {
      await expectRejection(
        buildPackageWithEntries([
          {
            name: 'H5P.Main-1.0/library.json',
            content: JSON.stringify({
              machineName: 'H5P.Main',
              majorVersion: 1,
              minorVersion: 0,
              preloadedJs: [{ path: 'x.html' }],
            }),
          },
        ]),
        /Invalid library.json in/,
      );
    });

    it('rejects a folder that does not match its library.json', async () => {
      await expectRejection(
        buildPackageWithEntries([
          // eslint-disable-next-line @stylistic/js/max-len
          { name: 'H5P.Main-1.0/library.json', content: JSON.stringify({ machineName: 'H5P.Other', majorVersion: 1, minorVersion: 0, patchVersion: 0 }) },
        ]),
        /does not match its library.json/,
      );
    });

    it('rejects a semantics.json over 2 MB', async () => {
      // A JSON array of many small objects: valid JSON, but over the 2 MB limit.
      const bigSemantics = JSON.stringify(
        Array.from({ length: 200000 }, (_, index) => ({ type: 'text', name: `field${index}` })),
      );
      assert.ok(Buffer.byteLength(bigSemantics) > 2 * 1024 * 1024, 'fixture must exceed 2 MB');

      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/semantics.json', content: bigSemantics },
        ]),
        /File exceeds the limit of/,
      );
    });

    it('rejects a semantics.json nested deeper than 64 levels', async () => {
      // Build a JSON value nested 65 levels deep.
      let deep = 'leaf';
      for (let index = 0; index < 65; index++) {
        deep = { field: deep };
      }

      await expectRejection(
        buildPackageWithEntries([
          { name: 'H5P.Main-1.0/library.json', content: MINIMAL_LIBRARY_JSON },
          { name: 'H5P.Main-1.0/semantics.json', content: JSON.stringify(deep) },
        ]),
        /nested deeper than 64 levels/,
      );
    });
  });

  describe('add rejections over configured limits', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox({ config: { limits: { zipMaxEntries: 2 } } });
    });

    after(() => {
      sandbox.cleanup();
    });

    it('rejects a package with too many entries', async () => {
      const packagePath = path.join(sandbox.root, 'many.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));

      const result = await sandbox.run(['libraries', 'add', 'many.h5p']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Import failed/);
      assert.match(result.stderr, /exceeding the limit of 2/);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/libraries')).sort(), []);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')).sort(), []);
    });
  });

  describe('add rejections over per-file and total size limits', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox({ config: { limits: { zipMaxFileBytes: 100, zipMaxTotalBytes: 100 } } });
    });

    after(() => {
      sandbox.cleanup();
    });

    it('rejects a file over the per-file limit', async () => {
      const packagePath = path.join(sandbox.root, 'big.h5p');
      writeFileSync(packagePath, buildPackage({
        libraries: [{ machineName: 'H5P.Main', version: '1.0.0', files: { 'big.txt': 'x'.repeat(500) } }],
      }));

      const result = await sandbox.run(['libraries', 'add', 'big.h5p']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Import failed/);
      assert.match(result.stderr, /exceeding the limit of 100/);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/libraries')).sort(), []);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')).sort(), []);
    });
  });

  describe('add rejections over the compression ratio limit', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox({ config: { limits: { zipMaxRatio: 1 } } });
    });

    after(() => {
      sandbox.cleanup();
    });

    it('rejects a highly compressible file', async () => {
      // 100 KB of the same character compresses to almost nothing; the ratio is far above 1.
      const packagePath = path.join(sandbox.root, 'bomb.h5p');
      writeFileSync(packagePath, buildPackage({
        libraries: [{ machineName: 'H5P.Main', version: '1.0.0', files: { 'bomb.txt': 'a'.repeat(100 * 1024) } }],
      }));

      const result = await sandbox.run(['libraries', 'add', 'bomb.h5p']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Import failed/);
      assert.match(result.stderr, /compression ratio above 1/);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/libraries')).sort(), []);
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')).sort(), []);
    });
  });

  describe('skipped entries', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('imports a package with dotfiles, __MACOSX and content entries without extracting them', async () => {
      const packagePath = path.join(sandbox.root, 'skipped.h5p');
      writeFileSync(packagePath, buildPackageWithEntries([
        // eslint-disable-next-line @stylistic/js/max-len
        { name: 'H5P.Main-1.0/library.json', content: JSON.stringify({ machineName: 'H5P.Main', majorVersion: 1, minorVersion: 0, patchVersion: 0, runnable: 1 }) },
        { name: 'H5P.Main-1.0/.hidden', content: 'x' },
        { name: '__MACOSX/._library.json', content: 'x' },
        { name: 'content/x.html', content: '<html></html>' },
      ]));

      const result = await sandbox.run(['libraries', 'add', 'skipped.h5p']);
      assert.equal(result.code, 0);
      assert.doesNotMatch(result.stderr, /Import failed/);

      // The library is installed, but the skipped entries are not extracted.
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0/library.json')));
      assert.ok(!existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0/.hidden')));
      assert.ok(!existsSync(path.join(sandbox.root, 'assets/libraries/__MACOSX')));
      assert.ok(!existsSync(path.join(sandbox.root, 'assets/libraries/content')));
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')).sort(), []);
    });
  });

  describe('broken installed library', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('warns about a broken library.json and lists the rest', async () => {
      // Install a valid library first.
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      // Break one library.json by hand.
      writeFileSync(path.join(sandbox.root, 'assets/libraries/H5P.Dep-1.0/library.json'), '{ broken');

      const list = await sandbox.run(['libraries', 'list']);
      assert.equal(list.code, 0);
      assert.match(list.stderr, /Warning: Skipping library H5P\.Dep-1\.0 with invalid library\.json/);
      assert.ok(list.stdout.includes('H5P.Main 1.0.0'));
      assert.ok(!list.stdout.includes('H5P.Dep 1.0.0'));
    });
  });

  describe('invalid library-origins.json', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('refuses add and remove without changing libraries', async () => {
      // Install a valid library first.
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      const librariesBefore = readdirSync(path.join(sandbox.root, 'assets/libraries')).sort();

      // Write an invalid origins file: the schema requires an "origin" property per entry.
      writeFileSync(
        path.join(sandbox.root, 'assets/library-origins.json'),
        JSON.stringify({ 'H5P.Main-1.0': { version: '1.0.0' } }),
      );

      // add refuses
      const addResult = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(addResult.code, 0);
      assert.match(addResult.stderr, /Import failed/);
      assert.match(addResult.stderr, /Invalid library-origins\.json/);

      // remove refuses
      const removeResult = await sandbox.run(['libraries', 'remove', 'H5P.Extra']);
      assert.equal(removeResult.code, 0);
      assert.match(removeResult.stderr, /Invalid library-origins\.json|Error/);

      // Libraries are unchanged.
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/libraries')).sort(), librariesBefore);
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Extra-1.0')));
    });
  });
});