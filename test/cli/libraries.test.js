import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

describe('libraries CLI', () => {

  describe('main paths', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('lists nothing on empty libraries', async () => {
      const result = await sandbox.run(['libraries', 'list']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /No libraries found/);
    });

    it('adds a package with the standard fixture', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));

      const result = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(result.code, 0);
      assert.doesNotMatch(result.stdout, /Import failed/);
      assert.match(result.stdout, /Updating manifest/);
      assert.match(result.stdout, /Done updating manifest/);

      // All four libraries are installed; a local add installs everything in the package.
      const list = await sandbox.run(['libraries', 'list']);
      assert.equal(list.code, 0);
      ['H5P.Main 1.0.0', 'H5P.Dep 1.0.0', 'H5P.Opt 1.0.0', 'H5P.Extra 1.0.0'].forEach((entry) => {
        assert.ok(list.stdout.includes(entry), `list should contain ${entry}`);
      });

      // Only the runnable library becomes a manifest entry.
      const manifest = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
      assert.equal(manifest.contentTypes.length, 1);
      assert.equal(manifest.contentTypes[0].id, 'H5P.Main');
      assert.deepEqual(manifest.contentTypes[0].version, { major: 1, minor: 0, patch: 0 });

      // The provenance store records local origins with version, installedAt and sha256.
      const origins = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
      ['H5P.Main-1.0', 'H5P.Dep-1.0', 'H5P.Opt-1.0', 'H5P.Extra-1.0'].forEach((folder) => {
        assert.equal(origins[folder].origin, 'local');
        assert.equal(origins[folder].version, '1.0.0');
        assert.ok(origins[folder].installedAt, `${folder} should have an installedAt`);
        assert.match(origins[folder].sha256, /^[0-9a-f]{64}$/, `${folder} should have a sha256`);
      });

      // The temp folder is empty after a successful add.
      assert.deepEqual(readTempEntries(sandbox), []);
    });

    it('lists all and only runnable libraries, and rejects an unknown list command', async () => {
      const all = await sandbox.run(['libraries', 'list']);
      assert.equal(all.code, 0);
      ['H5P.Main 1.0.0', 'H5P.Dep 1.0.0', 'H5P.Opt 1.0.0', 'H5P.Extra 1.0.0'].forEach((entry) => {
        assert.ok(all.stdout.includes(entry), `list should contain ${entry}`);
      });

      const runnable = await sandbox.run(['libraries', 'list', 'runnable']);
      assert.equal(runnable.code, 0);
      assert.ok(runnable.stdout.includes('H5P.Main 1.0.0'));
      assert.ok(!runnable.stdout.includes('H5P.Dep 1.0.0'));
      assert.ok(!runnable.stdout.includes('H5P.Opt 1.0.0'));
      assert.ok(!runnable.stdout.includes('H5P.Extra 1.0.0'));

      const invalid = await sandbox.run(['libraries', 'list', 'foo']);
      assert.equal(invalid.code, 0);
      assert.match(invalid.stderr, /> Invalid library command/);
    });

    it('replaces the installed version when adding a newer and then an older patch', async () => {
      // Add patch 1 (newer than the installed patch 0).
      const newerPath = path.join(sandbox.root, 'main-p1.h5p');
      writeFileSync(newerPath, buildPackage({ libraries: standardLibraries(1) }));

      const newer = await sandbox.run(['libraries', 'add', 'main-p1.h5p']);
      assert.equal(newer.code, 0);
      assert.doesNotMatch(newer.stdout, /Import failed/);

      let list = await sandbox.run(['libraries', 'list']);
      assert.ok(list.stdout.includes('H5P.Main 1.0.1'));
      assert.ok(!list.stdout.includes('H5P.Main 1.0.0'));

      let origins = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
      assert.equal(origins['H5P.Main-1.0'].origin, 'local');
      assert.equal(origins['H5P.Main-1.0'].version, '1.0.1');

      // Add patch 0 again (older than the installed patch 1); a local add replaces anything.
      const olderPath = path.join(sandbox.root, 'main-p0.h5p');
      writeFileSync(olderPath, buildPackage({ libraries: standardLibraries(0) }));

      const older = await sandbox.run(['libraries', 'add', 'main-p0.h5p']);
      assert.equal(older.code, 0);
      assert.doesNotMatch(older.stdout, /Import failed/);

      list = await sandbox.run(['libraries', 'list']);
      assert.ok(list.stdout.includes('H5P.Main 1.0.0'));
      assert.ok(!list.stdout.includes('H5P.Main 1.0.1'));

      origins = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
      assert.equal(origins['H5P.Main-1.0'].origin, 'local');
      assert.equal(origins['H5P.Main-1.0'].version, '1.0.0');

      assert.deepEqual(readTempEntries(sandbox), []);
    });

    it('fails to add a missing file and reports a missing argument', async () => {
      const missing = await sandbox.run(['libraries', 'add', 'does-not-exist.h5p']);
      assert.equal(missing.code, 0);
      assert.match(missing.stderr, /Import failed/);

      const noArg = await sandbox.run(['libraries', 'add']);
      assert.equal(noArg.code, 0);
      assert.match(noArg.stderr, /> Missing archive name/);

      assert.deepEqual(readTempEntries(sandbox), []);
    });

    it('lists direct and total dependencies', async () => {
      const direct = await sandbox.run(['libraries', 'dependencies', 'H5P.Main', '1.0']);
      assert.equal(direct.code, 0);
      assert.match(direct.stdout, /Dependencies for H5P.Main 1.0:/);
      assert.ok(direct.stdout.includes('- H5P.Dep 1.0'));
      assert.ok(direct.stdout.includes('- H5P.Opt 1.0'));

      const total = await sandbox.run(['libraries', 'dependencies-total', 'H5P.Main', '1.0']);
      assert.equal(total.code, 0);
      // The total list contains the direct dependencies and their own dependencies, each once.
      assert.ok(total.stdout.includes('- H5P.Dep 1.0'));
      assert.ok(total.stdout.includes('- H5P.Opt 1.0'));
      assert.equal(countOccurrences(total.stdout, '- H5P.Dep 1.0'), 1);
      assert.equal(countOccurrences(total.stdout, '- H5P.Opt 1.0'), 1);
    });

    it('reports missing arguments for dependencies, dependencies-total and remove', async () => {
      const dependencies = await sandbox.run(['libraries', 'dependencies']);
      assert.equal(dependencies.code, 0);
      assert.match(dependencies.stderr, /> Missing machine name\/uber name/);

      const total = await sandbox.run(['libraries', 'dependencies-total']);
      assert.equal(total.code, 0);
      assert.match(total.stderr, /> Missing machine name\/uber name/);

      const remove = await sandbox.run(['libraries', 'remove']);
      assert.equal(remove.code, 0);
      assert.match(remove.stderr, /> Missing machine name\/uber name/);
    });

    it('removes an unreachable library', async () => {
      const result = await sandbox.run(['libraries', 'remove', 'H5P.Extra']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Library folder removed/);

      assert.ok(!existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Extra-1.0')));

      const origins = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
      assert.ok(!('H5P.Extra-1.0' in origins));

      const list = await sandbox.run(['libraries', 'list']);
      assert.ok(!list.stdout.includes('H5P.Extra 1.0.0'));

      assert.deepEqual(readTempEntries(sandbox), []);
    });

    it('refuses to remove an ambiguous machine name, then removes the exact version', async () => {
      // Install a second major.minor version of H5P.Main next to the existing one.
      const otherPath = path.join(sandbox.root, 'main-other.h5p');
      writeFileSync(otherPath, buildPackage({ libraries: standardLibrariesWithExtraMajor() }));

      const added = await sandbox.run(['libraries', 'add', 'main-other.h5p']);
      assert.equal(added.code, 0);
      assert.doesNotMatch(added.stdout, /Import failed/);

      const ambiguous = await sandbox.run(['libraries', 'remove', 'H5P.Main']);
      assert.equal(ambiguous.code, 0);
      assert.match(ambiguous.stderr, /There are multiple library folders for H5P.Main:/);
      assert.match(ambiguous.stderr, /Please specify the major\.minor version to remove\./);
      // Both folders are still there.
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0')));
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-2.0')));

      const removed = await sandbox.run(['libraries', 'remove', 'H5P.Main', '1.0']);
      assert.equal(removed.code, 0);
      assert.match(removed.stdout, /Library folder removed/);

      assert.ok(!existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0')));
      assert.ok(existsSync(path.join(sandbox.root, 'assets/libraries/H5P.Main-2.0')));

      assert.deepEqual(readTempEntries(sandbox), []);
    });

    it('suggests the H5P prefix when removing a machine name without it', async () => {
      const result = await sandbox.run(['libraries', 'remove', 'Main']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /No library folder found for Main\./);
      assert.match(result.stderr, /Did you mean H5P\.Main\?/);
    });

    it('removes the manifest entry and screenshots when the last version of a content type goes', async () => {
      // Put a screenshot file in place, as a mirror would.
      writeFileSync(path.join(sandbox.root, 'assets/files/H5P.Main-screenshot-0.png'), Buffer.from('fake png'));

      const result = await sandbox.run(['libraries', 'remove', 'H5P.Main', '2.0']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Library folder removed/);

      // The last H5P.Main version is gone now: the manifest entry and the screenshots are removed.
      const manifest = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
      assert.ok(!manifest.contentTypes.some((entry) => entry.id === 'H5P.Main'));
      assert.ok(!existsSync(path.join(sandbox.root, 'assets/files/H5P.Main-screenshot-0.png')));

      assert.deepEqual(readTempEntries(sandbox), []);
    });
  });
});

/**
 * Read the entries of the sandbox temp folder.
 * @param {object} sandbox Sandbox instance.
 * @returns {string[]} Entry names, sorted.
 */
const readTempEntries = (sandbox) => {
  const tempPath = path.join(sandbox.root, 'assets/temp');
  return existsSync(tempPath) ? readDirSorted(tempPath) : [];
};

/**
 * Read a directory sorted.
 * @param {string} dirPath Directory path.
 * @returns {string[]} Sorted entry names.
 */
const readDirSorted = (dirPath) => {
  return readdirSync(dirPath).sort();
};

/**
 * Count non-overlapping occurrences of a substring.
 * @param {string} text Text to search.
 * @param {string} needle Substring to count.
 * @returns {number} Number of occurrences.
 */
const countOccurrences = (text, needle) => {
  return text.split(needle).length - 1;
};

/**
 * Standard fixture plus a second major version of H5P.Main (2.0), for the ambiguous-remove case.
 * @returns {object[]} Library definitions for buildPackage.
 */
const standardLibrariesWithExtraMajor = () => {
  return [
    ...standardLibraries(),
    {
      machineName: 'H5P.Main',
      version: '2.0.0',
      runnable: 1,
      title: 'Main content type, second major version',
      deps: [{ machineName: 'H5P.Dep', majorVersion: 1, minorVersion: 0 }],
    },
  ];
};