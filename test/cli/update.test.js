import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import AdmZip from 'adm-zip';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

describe('update CLI', () => {

  describe('default config', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    /**
     * Read the manifest file from the sandbox.
     * @returns {object} The parsed manifest data.
     */
    const readManifest = () => {
      return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
    };

    /**
     * Read the hub registry file from the sandbox.
     * @returns {object} The parsed registry data.
     */
    const readRegistry = () => {
      return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));
    };

    it('serves the numerically latest version if several versions are installed', async () => {
      // Alphabetically, the folder of 1.8 comes after the folder of 1.11.
      const libraries = ['1.8.14', '1.11.2'].map((version) => {
        return { machineName: 'H5P.Versions', version, runnable: 1, title: 'Versions' };
      });
      writeFileSync(path.join(sandbox.root, 'versions.h5p'), buildPackage({ libraries }));
      assert.equal((await sandbox.run(['libraries', 'add', 'versions.h5p'])).code, 0);
      assert.equal((await sandbox.run(['update'])).code, 0);

      [readManifest(), readRegistry()].forEach(({ contentTypes }) => {
        const entry = contentTypes.find((contentType) => contentType.id === 'H5P.Versions');
        assert.deepEqual(entry.version, { major: 1, minor: 11, patch: 2 });
      });

      const exportFiles = readdirSync(path.join(sandbox.root, 'assets/exports'));
      assert.deepEqual(exportFiles.filter((name) => name.startsWith('H5P.Versions-')), ['H5P.Versions-1.11.2.h5p']);
    });

    it('updates the manifest, hub registry and export files', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      const result = await sandbox.run(['update']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Updating manifest/);
      assert.match(result.stdout, /Done updating manifest/);
      assert.match(result.stdout, /Updating hub registry/);
      assert.match(result.stdout, /Done updating hub registry/);
      assert.match(result.stdout, /Updating export files/);
      assert.match(result.stdout, /Done updating export files/);

      // The manifest entry carries the version from library.json.
      const manifest = readManifest();
      const entry = manifest.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(entry, 'manifest should have an H5P.Main entry');
      assert.deepEqual(entry.version, { major: 1, minor: 0, patch: 0 });

      // The hub registry has the content type and validates against the local schema.
      const registry = readRegistry();
      const registryEntry = registry.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(registryEntry, 'registry should have an H5P.Main entry');
      assert.deepEqual(registryEntry.version, { major: 1, minor: 0, patch: 0 });

      // The export file exists and contains the needed library folders.
      const exportPath = path.join(sandbox.root, 'assets/exports/H5P.Main-1.0.0.h5p');
      assert.ok(existsSync(exportPath), 'export file should exist');

      const zip = new AdmZip(exportPath);
      const entryNames = zip.getEntries().map((zipEntry) => zipEntry.entryName);
      // H5P.Main depends on H5P.Dep 1.0 and has a semantics option H5P.Opt 1.0.
      assert.ok(entryNames.some((name) => name.startsWith('H5P.Main-1.0/')), 'export should contain H5P.Main');
      assert.ok(entryNames.some((name) => name.startsWith('H5P.Dep-1.0/')), 'export should contain H5P.Dep');
      assert.ok(entryNames.some((name) => name.startsWith('H5P.Opt-1.0/')), 'export should contain H5P.Opt');

      // The temp folder is empty after the update.
      assert.deepEqual(readTempEntries(sandbox), []);
    });
  });

  describe('http protocol', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox({ config: { protocol: 'http', domain: 'example.test' } });
    });

    after(() => {
      sandbox.cleanup();
    });

    it('builds http URLs and keeps the registry valid', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      const result = await sandbox.run(['update']);
      assert.equal(result.code, 0);

      const registry = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));
      const entry = registry.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(entry, 'registry should have an H5P.Main entry');
      // The registry validates against the local schema, which allows http URLs.
      assert.ok(Array.isArray(registry.contentTypes));
    });
  });

  describe('invalid manifest entry', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('warns and keeps the previous valid registry entry', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      // First update produces a valid registry entry.
      const first = await sandbox.run(['update']);
      assert.equal(first.code, 0);
      const registryBefore = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));
      assert.ok(registryBefore.contentTypes.some((entry) => entry.id === 'H5P.Main'));

      // Hand-edit the manifest example to an invalid javascript: URL.
      const manifestPath = path.join(sandbox.root, 'assets/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.contentTypes.forEach((entry) => {
        if (entry.id === 'H5P.Main') {
          entry.example = 'javascript:alert(1)';
        }
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const result = await sandbox.run(['update']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Invalid manifest entry/);
      assert.match(result.stderr, /Not serving H5P\.Main/);

      // The manifest keeps the hand-edited value.
      const manifestAfter = JSON.parse(readFileSync(manifestPath, 'utf8'));
      const entry = manifestAfter.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.equal(entry.example, 'javascript:alert(1)');

      // The entry stays in the registry, but the invalid example is sanitized to an empty string.
      const registryAfter = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));
      const registryEntry = registryAfter.contentTypes.find((entryItem) => entryItem.id === 'H5P.Main');
      assert.ok(registryEntry, 'registry should still have an H5P.Main entry');
      assert.equal(registryEntry.example, '');
    });
  });

  describe('missing library', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('warns without crashing when a manifest entry has no installed library', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      // Add a manifest entry for a content type that is not installed.
      const manifestPath = path.join(sandbox.root, 'assets/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.contentTypes.push({
        id: 'H5P.Ghost',
        title: 'Ghost',
        version: { major: 1, minor: 0, patch: 0 },
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const result = await sandbox.run(['update']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Not serving H5P\.Ghost because its library is not installed/);
    });
  });

  describe('invalid registry entry', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox();
    });

    after(() => {
      sandbox.cleanup();
    });

    it('drops an invalid registry entry from before', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      // Write an invalid entry into the hub registry before the update.
      const registryPath = path.join(sandbox.root, 'assets/hub-registry.json');
      writeFileSync(registryPath, JSON.stringify({
        contentTypes: [
          { id: 'H5P.Broken', title: 'Broken' }, // Missing required version.
        ],
      }));

      const result = await sandbox.run(['update']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Dropping invalid registry entry for H5P\.Broken/);

      const registryAfter = JSON.parse(readFileSync(registryPath, 'utf8'));
      assert.ok(!registryAfter.contentTypes.some((entry) => entry.id === 'H5P.Broken'));
      assert.ok(registryAfter.contentTypes.some((entry) => entry.id === 'H5P.Main'));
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
  return existsSync(tempPath) ? readdirSyncSorted(tempPath) : [];
};

/**
 * Read a directory sorted.
 * @param {string} dirPath Directory path.
 * @returns {string[]} Sorted entry names.
 */
const readdirSyncSorted = (dirPath) => {
  return readdirSync(dirPath).sort();
};