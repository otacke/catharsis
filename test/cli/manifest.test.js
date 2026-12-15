import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';

describe('manifest CLI', () => {

  describe('list', () => {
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

    it('lists the entry for an installed content type', async () => {
      const packagePath = path.join(sandbox.root, 'main.h5p');
      writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
      const added = await sandbox.run(['libraries', 'add', 'main.h5p']);
      assert.equal(added.code, 0);

      const updated = await sandbox.run(['update']);
      assert.equal(updated.code, 0);

      const result = await sandbox.run(['manifest', 'list', 'H5P.Main']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Manifest entry for H5P\.Main:/);
      assert.match(result.stdout, /"id": "H5P\.Main"/);
      assert.match(result.stdout, /"version"/);
    });

    it('lists a plain value for a path', async () => {
      const result = await sandbox.run(['manifest', 'list', 'H5P.Main', 'title']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Manifest entry for H5P\.Main at path title:/);
      // Strings are printed without surrounding quotes.
      assert.match(result.stdout, /Main content type/);
      assert.doesNotMatch(result.stdout, /"Main content type"/);
    });

    it('lists a nested value for a path', async () => {
      const result = await sandbox.run(['manifest', 'list', 'H5P.Main', 'version.major']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Manifest entry for H5P\.Main at path version\.major:/);
      assert.match(result.stdout, /1/);
    });

    it('lists a screenshot url for an array path', async () => {
      // Hand-set a screenshot in the manifest.
      const manifestPath = path.join(sandbox.root, 'assets/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.contentTypes.forEach((entry) => {
        if (entry.id === 'H5P.Main') {
          entry.screenshots = [{ url: 'https://example.com/shot.png', alt: 'A screenshot' }];
        }
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const result = await sandbox.run(['manifest', 'list', 'H5P.Main', 'screenshots[0].url']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Manifest entry for H5P\.Main at path screenshots\[0\]\.url:/);
      assert.match(result.stdout, /https:\/\/example\.com\/shot\.png/);
    });

    it('reports a missing path', async () => {
      const result = await sandbox.run(['manifest', 'list', 'H5P.Main', 'nope']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /No manifest entry found for H5P\.Main at path nope\./);
    });

    it('reports an unknown machine name', async () => {
      const result = await sandbox.run(['manifest', 'list', 'H5P.Unknown']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /No manifest entry found for H5P\.Unknown\./);
    });

    it('reports a missing machine name', async () => {
      const result = await sandbox.run(['manifest', 'list']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /> Missing machine name/);
    });

    it('reports an invalid manifest command', async () => {
      const result = await sandbox.run(['manifest', 'edit', 'H5P.Main', 'title', 'x']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Missing or invalid manifest command/);
    });
  });
});