import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createFakeMirror } from '../helpers/fake-mirror.js';
import { createSandbox } from '../helpers/sandbox.js';

/**
 * Build a hub registry item (hub content type format) from a fixture library definition.
 * @param {object} library Fixture library definition from standardLibraries.
 * @returns {object} Registry item with id, version and title.
 */
const registryItemFromLibrary = (library) => {
  const [major, minor, patch] = String(library.version).split('.').map(Number);
  return {
    id: library.machineName,
    version: { major, minor, patch },
    title: library.title,
  };
};

/**
 * Read the manifest from a sandbox.
 * @param {object} sandbox Sandbox handle.
 * @returns {object} The parsed manifest data.
 */
const readManifest = (sandbox) => {
  return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
};

/**
 * Read the library origins from a sandbox.
 * @param {object} sandbox Sandbox handle.
 * @returns {object} The parsed origins data.
 */
const readOrigins = (sandbox) => {
  return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
};

/**
 * List the library folders in a sandbox, sorted.
 * @param {object} sandbox Sandbox handle.
 * @returns {string[]} Sorted folder names.
 */
const listLibraryFolders = (sandbox) => {
  return readdirSync(path.join(sandbox.root, 'assets/libraries')).sort();
};

/**
 * Count recorded mirror requests matching a method and pathname.
 * @param {object} mirror Fake mirror handle.
 * @param {string} method HTTP method.
 * @param {string} pathname Path.
 * @returns {number} Number of matching requests.
 */
const countRequests = (mirror, method, pathname) => {
  return mirror.requests.filter((request) => request.method === method && request.pathname === pathname).length;
};

/**
 * Build a configuration that registers the fake mirror as an insecure mirror on a private network.
 * @param {object} mirror Fake mirror handle.
 * @returns {object} Configuration object for createSandbox.
 */
const mirrorConfig = (mirror) => {
  return {
    mirrors: [{
      url: `${mirror.origin}/registry`,
      cron: '* * * * *',
      allowInsecure: true,
      allowPrivateNetworks: true,
    }],
  };
};

describe('mirror CLI', () => {

  describe('happy path', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      const libraries = standardLibraries();
      // The registry announces the runnable content type; its dependencies are installed as reachable.
      const mainItem = registryItemFromLibrary(libraries.find((library) => library.machineName === 'H5P.Main'));
      mirror.serveJSON('POST', '/registry', { contentTypes: [mainItem] });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries }));

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('installs the announced content type and its reachable dependencies, but not unreachable ones', async () => {
      const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Mirroring content types from/);
      assert.match(result.stdout, /Done mirroring content types/);
      // The SHA-256 of the imported package is logged on the fresh import.
      assert.match(result.stdout, /Package SHA-256 for H5P\.Main: [0-9a-f]{64}/);

      // H5P.Main, H5P.Dep and H5P.Opt are installed; H5P.Extra is unreachable and stays out.
      const folders = listLibraryFolders(sandbox);
      assert.ok(folders.includes('H5P.Main-1.0'), 'H5P.Main should be installed');
      assert.ok(folders.includes('H5P.Dep-1.0'), 'H5P.Dep should be installed');
      assert.ok(folders.includes('H5P.Opt-1.0'), 'H5P.Opt should be installed');
      assert.ok(!folders.includes('H5P.Extra-1.0'), 'H5P.Extra should not be installed');
    });

    it('records the mirror origin and sha256 for every installed library', async () => {
      await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      const origins = readOrigins(sandbox);
      ['H5P.Main-1.0', 'H5P.Dep-1.0', 'H5P.Opt-1.0'].forEach((folder) => {
        assert.equal(origins[folder].origin, `${mirror.origin}/registry`, `${folder} origin should be the mirror URL`);
        assert.equal(origins[folder].version, '1.0.0', `${folder} version should be 1.0.0`);
        assert.match(origins[folder].sha256, /^[0-9a-f]{64}$/, `${folder} should have a sha256`);
      });
    });

    it('creates a manifest entry with the origin and no referToOrigin', async () => {
      await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      const manifest = readManifest(sandbox);
      const entry = manifest.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(entry, 'manifest should have an H5P.Main entry');
      assert.equal(entry.origin, `${mirror.origin}/registry`);
      assert.equal(entry.referToOrigin, undefined);
      assert.deepEqual(entry.version, { major: 1, minor: 0, patch: 0 });
    });

    it('requests the registry via URL-encoded POST and the package via GET', async () => {
      await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      // The registry request is a URL-encoded POST carrying a UUID.
      const registryRequests = mirror.requests.filter((request) => {
        return request.method === 'POST' && request.pathname === '/registry';
      });
      assert.ok(registryRequests.length > 0, 'the registry should be requested via POST');
      const uuidPattern = /^uuid=[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
      registryRequests.forEach((request) => {
        assert.match(request.body.toString(), uuidPattern, 'registry body should be a URL-encoded UUID');
      });
      // The package request is a GET.
      assert.ok(countRequests(mirror, 'GET', '/registry/H5P.Main') > 0, 'the package should be requested via GET');
    });

    it('warns about insecure http on every run', async () => {
      const first = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      const second = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.match(first.stderr, /WARNING.*Mirroring over insecure http/);
      assert.match(second.stderr, /WARNING.*Mirroring over insecure http/);
    });
  });

  describe('re-run', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      const libraries = standardLibraries();
      const mainItem = registryItemFromLibrary(libraries.find((library) => library.machineName === 'H5P.Main'));
      mirror.serveJSON('POST', '/registry', { contentTypes: [mainItem] });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries }));

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('downloads the package again only when the mirror offers a newer version', async () => {
      await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      const afterFirst = countRequests(mirror, 'GET', '/registry/H5P.Main');
      assert.equal(afterFirst, 1, 'the first run downloads the package once');

      // Same version: nothing is downloaded again.
      await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.equal(countRequests(mirror, 'GET', '/registry/H5P.Main'), 1, 'a re-run downloads nothing');
    });
  });

  describe('refer', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      const libraries = standardLibraries();
      const mainItem = registryItemFromLibrary(libraries.find((library) => library.machineName === 'H5P.Main'));
      mirror.serveJSON('POST', '/registry', { contentTypes: [mainItem] });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries }));

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('marks the manifest entry with referToOrigin and copies no assets', async () => {
      const result = await sandbox.run(['mirror', `${mirror.origin}/registry`, 'refer']);
      assert.equal(result.code, 0);

      const manifest = readManifest(sandbox);
      const entry = manifest.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(entry, 'manifest should have an H5P.Main entry');
      assert.equal(entry.referToOrigin, true);

      // No screenshots or icons are copied locally.
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/files')), []);
    });
  });

  describe('URL checks', () => {
    let sandbox;

    before(() => {
      sandbox = createSandbox({});
    });

    after(() => {
      sandbox.cleanup();
    });

    it('rejects a non-http(s) URL', async () => {
      const ftp = await sandbox.run(['mirror', 'ftp://example.com/x']);
      assert.equal(ftp.code, 0);
      assert.match(ftp.stderr, /Invalid URL for mirroring/);

      const javascript = await sandbox.run(['mirror', 'javascript:alert(1)']);
      assert.equal(javascript.code, 0);
      assert.match(javascript.stderr, /Invalid URL for mirroring/);
    });

    it('rejects an unconfigured http mirror URL', async () => {
      const result = await sandbox.run(['mirror', 'http://127.0.0.1:1/registry']);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Mirror URLs must use https/);
    });

    it('allows http for one run with the insecure option and warns', async () => {
      const result = await sandbox.run(['mirror', 'http://127.0.0.1:1/registry', 'insecure']);
      assert.equal(result.code, 0);
      // The http URL is accepted (no "must use https" rejection) and the warning banner is printed.
      assert.doesNotMatch(result.stderr, /Mirror URLs must use https/);
      assert.match(result.stderr, /WARNING.*Mirroring over insecure http/);
    });
  });

  describe('malformed responses', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    /**
     * Serve a raw body for the registry POST and run the mirror command.
     * @param {string} body Raw response body.
     * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>} The CLI result.
     */
    const serveRawRegistry = async (body) => {
      mirror.route('POST', '/registry', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(body);
      });
      return await sandbox.run(['mirror', `${mirror.origin}/registry`]);
    };

    it('reports a fetch error and installs nothing for a malformed registry', async () => {
      const bodies = ['{"contentTypes":"x"}', 'null', '{"foo":1}', '<html></html>'];
      for (const body of bodies) {
        // Each body is served and run sequentially; the route is shared state.
        // eslint-disable-next-line no-await-in-loop
        const result = await serveRawRegistry(body);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Error fetching content types/);
        assert.deepEqual(listLibraryFolders(sandbox), [], `nothing should be installed for body ${body}`);
      }
    });
  });

  describe('invalid items', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      const libraries = standardLibraries();
      const mainItem = registryItemFromLibrary(libraries.find((library) => library.machineName === 'H5P.Main'));

      // A mix of invalid and one valid item; the valid one must still be processed.
      const items = [
        null,
        'a string',
        ['array'],
        { id: '../evil', version: { major: 1, minor: 0, patch: 0 }, title: 'Evil' },
        { id: 'H5P.NoVersion', title: 'No version' },
        { id: 'H5P.JsExample', version: { major: 1, minor: 0, patch: 0 }, title: 'T', example: 'javascript:alert(1)' },
        { id: 'H5P.DataIcon', version: { major: 1, minor: 0, patch: 0 }, title: 'T', icon: 'data:text/html,x' },
        { id: 'H5P.ObjTitle', version: { major: 1, minor: 0, patch: 0 }, title: { nested: 'obj' } },
        mainItem,
      ];
      mirror.serveJSON('POST', '/registry', { contentTypes: items });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries }));

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('skips each invalid item with a reason and still processes the valid one', async () => {
      const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.equal(result.code, 0);

      // Non-object items are reported as "not an object".
      assert.match(result.stderr, /Skipping content type #0: not an object/);
      assert.match(result.stderr, /Skipping content type #1: not an object/);
      assert.match(result.stderr, /Skipping content type #2: not an object/);
      // Schema-invalid items are reported with reasons.
      assert.match(result.stderr, /Skipping invalid content type #3/);
      assert.match(result.stderr, /Skipping invalid content type #4/);
      assert.match(result.stderr, /Skipping invalid content type #5/);
      assert.match(result.stderr, /Skipping invalid content type #6/);
      assert.match(result.stderr, /Skipping invalid content type #7/);

      // The valid item is still installed.
      assert.ok(listLibraryFolders(sandbox).includes('H5P.Main-1.0'), 'the valid item should be installed');
    });
  });

  describe('sanitizing', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      // An item with untrusted values that must be sanitized before they reach the manifest.
      const item = {
        id: 'H5P.Main',
        version: { major: '1', minor: '0', patch: '0' }, // numeric strings, coerced
        title: '<script>alert(1)</script>Main & co',
        summary: '<b>bold</b>summary',
        description: 'desc',
        keywords: ['<i>kw</i>', ''],
        categories: ['<em>cat</em>'],
        tutorial: null, // becomes ""
        origin: 'http://evil.example/x', // mirror-supplied, dropped
        referToOrigin: true, // mirror-supplied, dropped
        unknownField: 'x', // dropped
        example: 'https://example.com/a b.html', // spaces encoded
        icon: 'https://example.com/icon.svg',
      };
      mirror.serveJSON('POST', '/registry', { contentTypes: [item] });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries: standardLibraries() }));

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('sanitizes untrusted mirror values in the manifest entry', async () => {
      const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.equal(result.code, 0);

      const manifest = readManifest(sandbox);
      const entry = manifest.contentTypes.find((contentType) => contentType.id === 'H5P.Main');
      assert.ok(entry, 'manifest should have an H5P.Main entry');

      // HTML is stripped and & is escaped.
      assert.equal(entry.title, 'Main &amp; co');
      assert.equal(entry.summary, 'boldsummary');
      // keywords/categories are sanitized and empty entries dropped.
      assert.deepEqual(entry.keywords, ['kw']);
      assert.deepEqual(entry.categories, ['cat']);
      // tutorial null becomes "".
      assert.equal(entry.tutorial, '');
      // numeric-string versions are coerced to numbers.
      assert.deepEqual(entry.version, { major: 1, minor: 0, patch: 0 });
      // The mirror-supplied origin/referToOrigin/unknown field are dropped; origin is the real mirror URL.
      assert.equal(entry.origin, `${mirror.origin}/registry`);
      assert.equal(entry.referToOrigin, undefined);
      assert.equal(entry.unknownField, undefined);
      // Spaces in URLs are encoded.
      assert.equal(entry.example, 'https://example.com/a%20b.html');
    });
  });

  describe('item failure', () => {
    let sandbox;
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
      const libraries = standardLibraries();
      const mainItem = registryItemFromLibrary(libraries.find((library) => library.machineName === 'H5P.Main'));

      // The first item's package 404s; the second (valid) one must still be mirrored.
      const items = [
        { id: 'H5P.Missing', version: { major: 1, minor: 0, patch: 0 }, title: 'Missing' },
        mainItem,
      ];
      mirror.serveJSON('POST', '/registry', { contentTypes: items });
      mirror.serveBuffer('GET', '/registry/H5P.Main', buildPackage({ libraries }));
      // /registry/H5P.Missing is not registered, so it 404s.

      sandbox = createSandbox({ config: mirrorConfig(mirror) });
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    it('reports the failed item and still mirrors the next one', async () => {
      const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
      assert.equal(result.code, 0);
      assert.match(result.stderr, /Error downloading content type/);

      // The valid item is still installed.
      assert.ok(listLibraryFolders(sandbox).includes('H5P.Main-1.0'), 'the valid item should be installed');
      assert.ok(!listLibraryFolders(sandbox).includes('H5P.Missing-1.0'), 'the failed item should not be installed');
    });
  });
});