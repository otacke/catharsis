import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

describe('check CLI', () => {

  describe('empty libraries', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('runs all checks on empty libraries', async () => {
      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Running all checks/);
      assert.match(result.stdout, /Done running all checks/);
    });
  });

  describe('valid fixture', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('reports no error lines for the standard fixture', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Running all checks/);
      assert.match(result.stdout, /Done running all checks/);
      // No error lines (errors go to stderr with a leading "- ").
      assert.doesNotMatch(result.stderr, /^- /m);
    });
  });

  describe('library problems', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    /**
     * Write a library folder into the sandbox libraries directory.
     * @param {string} folderName Folder name.
     * @param {object} libraryJson library.json content.
     * @param {object} [extraFiles] Extra files keyed by relative path.
     */
    const writeLibrary = (folderName, libraryJson, extraFiles = {}) => {
      const folderPath = path.join(sandbox.root, 'assets/libraries', folderName);
      mkdirSync(folderPath, { recursive: true });
      writeFileSync(path.join(folderPath, 'library.json'), JSON.stringify(libraryJson, null, 2));
      Object.entries(extraFiles).forEach(([relativePath, content]) => {
        const filePath = path.join(folderPath, relativePath);
        mkdirSync(path.dirname(filePath), { recursive: true });
        writeFileSync(filePath, content);
      });
    };

    it('reports a missing preloadedJs file', async () => {
      writeLibrary('H5P.Files-1.0', {
        machineName: 'H5P.Files',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 0,
        title: 'Files',
        preloadedJs: [{ path: 'missing.js' }],
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Preloaded JS file not found: "missing\.js"/);
    });

    it('removes control characters from messages and shortens long ones', async () => {
      const longPath = `${'a'.repeat(3000)}.js`;
      writeLibrary('H5P.Hostile-1.0', {
        machineName: 'H5P.Hostile',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 0,
        title: 'Hostile',
        preloadedJs: [
          { path: '\u001b]0;title\u0007osc.js' },
          { path: 'line\n- forged.js' },
          { path: 'bidi\u202e.js' },
          { path: longPath },
        ],
      });

      const result = await sandbox.run(['check']);
      const lines = result.stderr.split('\n').filter((line) => line.includes('H5P.Hostile'));
      const messageFor = (filePath) => `- H5P.Hostile 1.0: Preloaded JS file not found: "${filePath}"`;

      assert.ok(lines.includes(messageFor(']0;titleosc.js')), 'the escape sequence loses its control characters');
      assert.ok(lines.includes(messageFor('line- forged.js')), 'the line break is removed');
      assert.ok(lines.includes(messageFor('bidi.js')), 'the bidirectional character is removed');
      assert.doesNotMatch(result.stderr, /[\u0007\u001b\u202e]/);

      const longLine = lines.find((line) => line.includes('aaaa'));
      assert.equal(longLine, `- ${messageFor(longPath).slice(2, 2002)}…`);
    });

    it('reports invalid semantics', async () => {
      writeLibrary('H5P.BadSem-1.0', {
        machineName: 'H5P.BadSem',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 1,
        title: 'Bad semantics',
      }, {
        // A semantics field with an invalid type fails the schema.
        'semantics.json': JSON.stringify([{ type: 'not-a-type', name: 'field' }]),
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /semantics\.json/);
    });

    it('reports a missing icon for a runnable library', async () => {
      writeLibrary('H5P.NoIcon-1.0', {
        machineName: 'H5P.NoIcon',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 1,
        title: 'No icon',
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /File "icon\.svg" is missing/);
    });

    it('reports a missing mandatory dependency', async () => {
      // H5P.Main depends on H5P.Dep, but H5P.Dep is not installed.
      writeLibrary('H5P.Main-1.0', {
        machineName: 'H5P.Main',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 1,
        title: 'Main',
        preloadedDependencies: [{ machineName: 'H5P.Dep', majorVersion: 1, minorVersion: 0 }],
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Has a mandatory dependency to "H5P\.Dep 1\.0, but it is not installed/);
    });

    it('reports conflicting dependency versions', async () => {
      // One library depends on the same machine name in two different major
      // versions, so its dependency tree contains both versions.
      writeLibrary('H5P.Main-1.0', {
        machineName: 'H5P.Main',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 1,
        title: 'Main',
        preloadedDependencies: [
          { machineName: 'H5P.Shared', majorVersion: 1, minorVersion: 0 },
          { machineName: 'H5P.Shared', majorVersion: 2, minorVersion: 0 },
        ],
      });
      writeLibrary('H5P.Shared-1.0', {
        machineName: 'H5P.Shared',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 0,
        title: 'Shared v1',
      });
      writeLibrary('H5P.Shared-2.0', {
        machineName: 'H5P.Shared',
        majorVersion: 2,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 0,
        title: 'Shared v2',
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /conflicting dependencies throughout the dependency tree/);
    });

    it('reports an outdated dependency use', async () => {
      // H5P.Main depends on H5P.Dep 1.0, but H5P.Dep 2.0 is installed.
      writeLibrary('H5P.Main-1.0', {
        machineName: 'H5P.Main',
        majorVersion: 1,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 1,
        title: 'Main',
        preloadedDependencies: [{ machineName: 'H5P.Dep', majorVersion: 1, minorVersion: 0 }],
      });
      writeLibrary('H5P.Dep-2.0', {
        machineName: 'H5P.Dep',
        majorVersion: 2,
        minorVersion: 0,
        patchVersion: 0,
        runnable: 0,
        title: 'Dep v2',
      });

      const result = await sandbox.run(['check']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Has a dependency to "H5P\.Dep 1\.0" with version 1\.0/);
      assert.match(result.stdout, /but version 2\.0 is already available/);
    });
  });
});