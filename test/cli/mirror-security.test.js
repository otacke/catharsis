import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, buildPackageWithEntries, standardLibraries } from '../helpers/package-builder.js';
import { createFakeMirror } from '../helpers/fake-mirror.js';
import { createSandbox } from '../helpers/sandbox.js';

/** @constant {object} MAIN_ITEM Registry item announcing the runnable fixture content type. */
const MAIN_ITEM = { id: 'H5P.Main', version: { major: 1, minor: 0, patch: 0 }, title: 'Main' };

/**
 * Build a library.json content string for a crafted ZIP entry.
 * @param {string} machineName Machine name to record.
 * @returns {string} The serialized library.json.
 */
const libraryJsonString = (machineName) => {
  return JSON.stringify({ machineName, majorVersion: 1, minorVersion: 0, patchVersion: 0, runnable: 1, title: 'Main' });
};

/**
 * Build a registry item announcing H5P.Main at the given patch version.
 * @param {number} patch Patch version.
 * @returns {object} Registry item.
 */
const mainItemWithPatch = (patch) => {
  return { ...MAIN_ITEM, version: { major: 1, minor: 0, patch } };
};

/**
 * Build a configuration that registers a mirror on the fake mirror's origin.
 * @param {object} mirror Fake mirror handle.
 * @param {object} [extra] Extra mirror entry properties (allow, deny, adoptUnknown, ...).
 * @param {object} [limits] Limits override.
 * @returns {object} Configuration object for createSandbox.
 */
const mirrorConfig = (mirror, extra = {}, limits = {}) => {
  return {
    mirrors: [{
      url: `${mirror.origin}/registry`,
      cron: '* * * * *',
      allowInsecure: true,
      allowPrivateNetworks: true,
      ...extra,
    }],
    limits,
  };
};

/**
 * Serve a registry that announces the given items and serves the given package for H5P.Main.
 * @param {object} mirror Fake mirror handle.
 * @param {object[]} items Registry items.
 * @param {Buffer} [packageBuffer] Package served for H5P.Main.
 */
const serveRegistry = (mirror, items, packageBuffer) => {
  mirror.serveJSON('POST', '/registry', { contentTypes: items });
  if (packageBuffer !== undefined) {
    mirror.serveBuffer('GET', '/registry/H5P.Main', packageBuffer);
  }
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
 * Read the library origins from a sandbox.
 * @param {object} sandbox Sandbox handle.
 * @returns {object} The parsed origins data.
 */
const readOrigins = (sandbox) => {
  return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/library-origins.json'), 'utf8'));
};

describe('mirror security CLI', () => {

  describe('SSRF', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('blocks an unconfigured mirror on a non-public address even with the insecure option', async () => {
      serveRegistry(mirror, [MAIN_ITEM], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({});
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`, 'insecure']);
        assert.equal(result.code, 0);
        // The insecure option allows http but not private networks; 127.0.0.1 is blocked.
        assert.match(result.stderr, /Blocked non-public address: 127\.0\.0\.1/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('blocks a registry redirect to a host outside the allowlist', async () => {
      mirror.redirect('POST', '/registry', 'http://localhost:1/other');
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Blocked host not in allowlist: localhost/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('rejects more than three redirects', async () => {
      const chainHandler = (req, res, { url }) => {
        const hop = Number(url.searchParams.get('hop') ?? '0');
        if (hop < 10) {
          res.writeHead(302, { Location: `/registry?hop=${hop + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ contentTypes: [MAIN_ITEM] }));
      };
      // A 302 after POST switches the method to GET, so both must be served.
      mirror.route('POST', '/registry', chainHandler);
      mirror.route('GET', '/registry', chainHandler);
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Too many redirects \(more than 3\)/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('drops a screenshot served from a host outside the allowlist', async () => {
      // The schema requires https screenshot URLs; a non-allowlisted host is blocked before any fetch.
      const item = { ...MAIN_ITEM, screenshots: [{ url: 'https://evil.example.com/shot.png' }] };
      serveRegistry(mirror, [item], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Blocked host not in allowlist: evil\.example\.com/);
        // The content type is installed, but the screenshot is dropped.
        assert.ok(listLibraryFolders(sandbox).includes('H5P.Main-1.0'));
        assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/files')), []);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('limits', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('aborts a registry response over registryMaxBytes announced by Content-Length', async () => {
      mirror.route('POST', '/registry', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '5000' });
        res.end(Buffer.alloc(5000, 0x20));
      });
      const sandbox = createSandbox({ config: mirrorConfig(mirror, {}, { registryMaxBytes: 100 }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Error fetching content types: Response body exceeds the limit of 100 bytes/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('aborts a registry response over registryMaxBytes while streaming', async () => {
      mirror.route('POST', '/registry', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        for (let i = 0; i < 50; i++) {
          res.write(Buffer.alloc(100, 0x20));
        }
        res.end();
      });
      const sandbox = createSandbox({ config: mirrorConfig(mirror, {}, { registryMaxBytes: 100 }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Error fetching content types: Response body exceeds the limit of 100 bytes/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('aborts a package response over packageMaxBytes', async () => {
      mirror.route('POST', '/registry', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ contentTypes: [MAIN_ITEM] }));
      });
      mirror.route('GET', '/registry/H5P.Main', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': '5000' });
        res.end(Buffer.alloc(5000));
      });
      const sandbox = createSandbox({ config: mirrorConfig(mirror, {}, { packageMaxBytes: 100 }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Error downloading content type: Response body exceeds the limit of 100 bytes/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('aborts a slow registry body over registryTimeoutMS', async () => {
      mirror.route('POST', '/registry', (req, res) => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        setTimeout(() => {
          res.end(JSON.stringify({ contentTypes: [MAIN_ITEM] }));
        }, 1000);
      });
      const sandbox = createSandbox({ config: mirrorConfig(mirror, {}, { registryTimeoutMS: 100 }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Error fetching content types: The operation was aborted due to timeout/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('enforces zip entry limits before extraction', async () => {
      const entries = [];
      for (let i = 0; i < 10; i++) {
        entries.push({ name: `H5P.Main-1.0/file${i}.js`, content: 'x' });
      }
      entries.push({ name: 'H5P.Main-1.0/library.json', content: libraryJsonString('H5P.Main') });
      const crafted = buildPackageWithEntries(entries);
      serveRegistry(mirror, [MAIN_ITEM], crafted);
      const sandbox = createSandbox({ config: mirrorConfig(mirror, {}, { zipMaxEntries: 5 }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /ZIP has 11 entries, exceeding the limit of 5/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('package checks', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('rejects a package that lacks the announced version', async () => {
      // The registry announces 1.0.5 but the package contains 1.0.0.
      serveRegistry(mirror, [mainItemWithPatch(5)], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Package does not contain H5P\.Main 1\.0\.5/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('rejects a package whose library folder does not match its library.json', async () => {
      const crafted = buildPackageWithEntries([
        { name: 'H5P.Main-1.0/library.json', content: libraryJsonString('H5P.Other') },
      ]);
      serveRegistry(mirror, [MAIN_ITEM], crafted);
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Library folder H5P\.Main-1\.0 does not match its library\.json/);
        assert.match(result.stderr, /H5P\.Other-1\.0/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('provenance', () => {
    let mirrorOne;
    let mirrorTwo;

    before(async () => {
      mirrorOne = await createFakeMirror();
      mirrorTwo = await createFakeMirror();
    });

    after(async () => {
      await mirrorOne.close();
      await mirrorTwo.close();
    });

    it('keeps a library owned by another mirror when a second mirror offers a newer patch', async () => {
      serveRegistry(mirrorOne, [MAIN_ITEM], buildPackage({ libraries: standardLibraries(0) }));
      serveRegistry(mirrorTwo, [mainItemWithPatch(1)], buildPackage({ libraries: standardLibraries(1) }));

      const sandbox = createSandbox({
        config: {
          mirrors: [
            { url: `${mirrorOne.origin}/registry`, cron: '* * * * *', allowInsecure: true, allowPrivateNetworks: true },
            { url: `${mirrorTwo.origin}/registry`, cron: '* * * * *', allowInsecure: true, allowPrivateNetworks: true },
          ],
        },
      });
      try {
        await sandbox.run(['mirror', `${mirrorOne.origin}/registry`]);
        const result = await sandbox.run(['mirror', `${mirrorTwo.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /was not installed, keeping local version/);

        // The library keeps mirror one's origin and version.
        const origins = readOrigins(sandbox);
        assert.equal(origins['H5P.Main-1.0'].origin, `${mirrorOne.origin}/registry`);
        assert.equal(origins['H5P.Main-1.0'].version, '1.0.0');
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('keeps a locally added library when a mirror offers a newer version', async () => {
      serveRegistry(mirrorTwo, [mainItemWithPatch(1)], buildPackage({ libraries: standardLibraries(1) }));

      const sandbox = createSandbox({ config: mirrorConfig(mirrorTwo) });
      try {
        // A local add records origin "local".
        const packagePath = path.join(sandbox.root, 'main.h5p');
        writeFileSync(packagePath, buildPackage({ libraries: standardLibraries(0) }));
        await sandbox.run(['libraries', 'add', 'main.h5p']);

        const result = await sandbox.run(['mirror', `${mirrorTwo.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /was not installed, keeping local version/);

        const origins = readOrigins(sandbox);
        assert.equal(origins['H5P.Main-1.0'].origin, 'local');
        assert.equal(origins['H5P.Main-1.0'].version, '1.0.0');
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('keeps an unknown-origin library unless adoptUnknown is set', async () => {
      serveRegistry(mirrorTwo, [mainItemWithPatch(1)], buildPackage({ libraries: standardLibraries(1) }));

      // Without adoptUnknown: the unknown-origin library is kept.
      const sandbox = createSandbox({ config: mirrorConfig(mirrorTwo) });
      try {
        seedUnknownLibrary(sandbox);
        const result = await sandbox.run(['mirror', `${mirrorTwo.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /unknown origin \(see "adoptUnknown"\)/);
      }
      finally {
        sandbox.cleanup();
      }

      // With adoptUnknown: the mirror claims the unknown-origin library.
      const adopting = createSandbox({ config: mirrorConfig(mirrorTwo, { adoptUnknown: true }) });
      try {
        seedUnknownLibrary(adopting);
        await adopting.run(['mirror', `${mirrorTwo.origin}/registry`]);
        const origins = readOrigins(adopting);
        assert.equal(origins['H5P.Main-1.0'].origin, `${mirrorTwo.origin}/registry`);
        assert.equal(origins['H5P.Main-1.0'].version, '1.0.1');
      }
      finally {
        adopting.cleanup();
      }
    });

    it('never downgrades an installed library to an older version', async () => {
      serveRegistry(mirrorOne, [mainItemWithPatch(1)], buildPackage({ libraries: standardLibraries(1) }));
      serveRegistry(mirrorTwo, [MAIN_ITEM], buildPackage({ libraries: standardLibraries(0) }));

      const sandbox = createSandbox({
        config: {
          mirrors: [
            { url: `${mirrorOne.origin}/registry`, cron: '* * * * *', allowInsecure: true, allowPrivateNetworks: true },
            { url: `${mirrorTwo.origin}/registry`, cron: '* * * * *', allowInsecure: true, allowPrivateNetworks: true },
          ],
        },
      });
      try {
        await sandbox.run(['mirror', `${mirrorOne.origin}/registry`]);
        await sandbox.run(['mirror', `${mirrorTwo.origin}/registry`]);
        const origins = readOrigins(sandbox);
        assert.equal(origins['H5P.Main-1.0'].version, '1.0.1');
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('policy', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('rejects the package when a denied dependency is not installed', async () => {
      serveRegistry(mirror, [MAIN_ITEM], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror, { deny: ['H5P.Dep'] }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Package needs H5P\.Dep-1\.0, which this mirror may not install/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('keeps an installed denied dependency and installs the rest', async () => {
      serveRegistry(mirror, [MAIN_ITEM], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror, { deny: ['H5P.Dep'] }) });
      try {
        // Install H5P.Dep locally first, so the mirror keeps it instead of rejecting the package.
        const depPath = path.join(sandbox.root, 'dep.h5p');
        const depLibrary = [{ machineName: 'H5P.Dep', version: '1.0.0', runnable: 0, title: 'Dep' }];
        writeFileSync(depPath, buildPackage({ libraries: depLibrary }));
        await sandbox.run(['libraries', 'add', 'dep.h5p']);

        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Keeping installed H5P\.Dep-1\.0, blocked for this mirror/);

        // Dep is kept (local origin); Main and Opt are installed from the mirror.
        const folders = listLibraryFolders(sandbox);
        assert.ok(folders.includes('H5P.Dep-1.0'));
        assert.ok(folders.includes('H5P.Main-1.0'));
        assert.ok(folders.includes('H5P.Opt-1.0'));
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('allows all H5P machine names with an allow list of H5P.*', async () => {
      serveRegistry(mirror, [MAIN_ITEM], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror, { allow: ['H5P.*'] }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        const folders = listLibraryFolders(sandbox);
        assert.ok(folders.includes('H5P.Main-1.0'));
        assert.ok(folders.includes('H5P.Dep-1.0'));
        assert.ok(folders.includes('H5P.Opt-1.0'));
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('rejects the package when the allow list is empty', async () => {
      serveRegistry(mirror, [MAIN_ITEM], buildPackage({ libraries: standardLibraries() }));
      const sandbox = createSandbox({ config: mirrorConfig(mirror, { allow: [] }) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assert.match(result.stderr, /Package needs H5P\.Dep-1\.0, which this mirror may not install/);
        assert.deepEqual(listLibraryFolders(sandbox), []);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('logs', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('keeps ANSI and bidi characters out of the output for an invalid machine name', async () => {
      // The machine name carries a control character and a bidi override.
      const item = { id: 'H5P.\u0007Main', version: { major: 1, minor: 0, patch: 0 }, title: 'Main' };
      serveRegistry(mirror, [item]);
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assertNoTerminalControls(result.stdout);
        assertNoTerminalControls(result.stderr);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('keeps ANSI and bidi characters out of the output for a crafted ZIP entry name', async () => {
      const crafted = buildPackageWithEntries([
        { name: 'H5P.Main-1.0/library.json', content: libraryJsonString('H5P.Main') },
        { name: 'H5P.Main-1.0/evil\u0007.js', content: 'x' },
      ]);
      serveRegistry(mirror, [MAIN_ITEM], crafted);
      const sandbox = createSandbox({ config: mirrorConfig(mirror) });
      try {
        const result = await sandbox.run(['mirror', `${mirror.origin}/registry`]);
        assert.equal(result.code, 0);
        assertNoTerminalControls(result.stdout);
        assertNoTerminalControls(result.stderr);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  // The hub-content-types schema requires https screenshot URLs, so the CLI mirror flow cannot fetch a
  // screenshot from the http fake mirror. The magic-byte sniffing is therefore exercised in-process against
  // the sandbox's AssetFiles model; end-to-end screenshot storage is covered by the remote tests (T12).
  describe('screenshots', () => {
    let mirror;
    let sandbox;
    let AssetFiles;

    before(async () => {
      mirror = await createFakeMirror();
      sandbox = createSandbox({});
      const module = await sandbox.importFromSandbox('models/asset-files.js');
      AssetFiles = module.default;
    });

    after(async () => {
      await mirror.close();
      sandbox.cleanup();
    });

    /**
     * Fetch a screenshot from the fake mirror through the AssetFiles model.
     * @param {string} urlPath Path served by the fake mirror, e.g. "shot.png".
     * @param {string} name Asset base name passed to addFromURL.
     * @returns {Promise<string|undefined>} The stored file URL, or undefined when rejected.
     */
    const fetchScreenshot = async (urlPath, name) => {
      const assetFiles = new AssetFiles();
      return await assetFiles.addFromURL(`${mirror.origin}/${urlPath}`, name, {
        protocols: ['http'],
        allowPrivateNetworks: true,
      });
    };

    it('stores a PNG and names the file after the detected type, not the URL', async () => {
      const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
      mirror.serveBuffer('GET', '/shot.png', png, { contentType: 'image/png' });
      // The stored extension comes from the magic bytes, not the requested name.
      const url = await fetchScreenshot('shot.png', 'arbitrary-name');
      assert.ok(url, 'a PNG should be stored');
      assert.match(url, /\/files\/arbitrary-name\.png$/);
      assert.ok(existsSync(path.join(sandbox.root, 'assets/files/arbitrary-name.png')));
    });

    it('stores a JPEG served under a .png URL as .jpg', async () => {
      const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(64)]);
      mirror.serveBuffer('GET', '/mislabelled.png', jpeg, { contentType: 'image/png' });
      const url = await fetchScreenshot('mislabelled.png', 'mislabelled');
      assert.ok(url, 'a JPEG should be stored');
      // The extension follows the magic bytes (jpg), not the URL (.png).
      assert.match(url, /\/files\/mislabelled\.jpg$/);
      assert.ok(existsSync(path.join(sandbox.root, 'assets/files/mislabelled.jpg')));
      assert.ok(!existsSync(path.join(sandbox.root, 'assets/files/mislabelled.png')));
    });

    it('rejects SVG, HTML and WAV content served as an image', async () => {
      const imagePng = { contentType: 'image/png' };
      mirror.serveBuffer('GET', '/svg.png', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'), imagePng);
      mirror.serveBuffer('GET', '/html.png', Buffer.from('<html><body>x</body></html>'), imagePng);
      mirror.serveBuffer('GET', '/wav.png', Buffer.from('RIFF\u0000\u0000\u0000\u0000WAVEfmt '), imagePng);

      assert.equal(await fetchScreenshot('svg.png', 'svg'), undefined, 'SVG must be rejected');
      assert.equal(await fetchScreenshot('html.png', 'html'), undefined, 'HTML must be rejected');
      assert.equal(await fetchScreenshot('wav.png', 'wav'), undefined, 'WAV must be rejected');

      // None of the rejected content produced a file (the directory may hold files from earlier tests).
      const files = readdirSync(path.join(sandbox.root, 'assets/files'));
      ['svg', 'html', 'wav'].forEach((name) => {
        assert.ok(!files.some((file) => file.startsWith(`${name}.`)), `${name} must not be stored`);
      });
    });
  });
});

/**
 * Assert that text carries no ANSI escape sequences or bidi/terminal control characters.
 * @param {string} text Text to check.
 */
const assertNoTerminalControls = (text) => {
  assert.doesNotMatch(text, /\u001b\[/, 'output must not contain ANSI escape sequences');
  assert.doesNotMatch(text, /[\u202a-\u202e\u2066-\u2069]/, 'output must not contain bidi controls');
  assert.doesNotMatch(text, /[\u0000-\u0008\u000b-\u001f]/, 'output must not contain C0 control characters');
};

/**
 * Seed a library folder with an unknown origin (no entry in library-origins.json).
 * @param {object} sandbox Sandbox handle.
 */
const seedUnknownLibrary = (sandbox) => {
  const libDir = path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0');
  mkdirSync(libDir, { recursive: true });
  writeFileSync(path.join(libDir, 'library.json'), libraryJsonString('H5P.Main'));
};