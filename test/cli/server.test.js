import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';
import { getFreePort, startServer } from '../helpers/server.js';

/** @constant {string} UUID_V4 A valid version 4 UUID. */
const UUID_V4 = '550e8400-e29b-41d4-a716-446655440000';

/** @constant {string} UUID_V7 A valid version 7 UUID (as used by hub-api.h5p.org). */
const UUID_V7 = '550e8400-e29b-71d4-a716-446655440000';

/**
 * Build a minimal manifest content type entry.
 * @param {string} id Machine name.
 * @param {object} [extra] Extra properties (referToOrigin, origin, ...).
 * @returns {object} Manifest entry.
 */
const manifestEntry = (id, extra = {}) => {
  return { id, title: id, version: { major: 1, minor: 0, patch: 0 }, ...extra };
};

/**
 * Build a form-encoded request body carrying a uuid.
 * @param {string} uuid UUID value.
 * @returns {object} Fetch options for a form-encoded POST.
 */
const formPost = (uuid) => {
  return {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `uuid=${uuid}`,
  };
};

/**
 * Build a multipart request body.
 * @param {object} fields Field values keyed by name.
 * @returns {object} Fetch options for a multipart POST.
 */
const multipartPost = (fields) => {
  const body = new FormData();
  Object.entries(fields).forEach(([name, value]) => body.append(name, value));
  return { method: 'POST', body };
};

/**
 * Create a sandbox with the standard fixture installed, the manifest updated, and a screenshot file present.
 * @param {object} [config] Extra configuration values.
 * @returns {object} Sandbox handle.
 */
const setupSandbox = async (config = {}) => {
  const sandbox = createSandbox({ config });
  const packagePath = path.join(sandbox.root, 'main.h5p');
  writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
  await sandbox.run(['libraries', 'add', 'main.h5p']);
  await sandbox.run(['update']);

  // A screenshot image and a library icon, so the static routes have something to serve.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  writeFileSync(path.join(sandbox.root, 'assets/files/H5P.Main-screenshot-0.png'), png);
  const iconPath = path.join(sandbox.root, 'assets/libraries/H5P.Main-1.0/icon.svg');
  writeFileSync(iconPath, '<svg xmlns="http://www.w3.org/2000/svg"/>');
  return sandbox;
};

/**
 * Wait until a file exists.
 * @param {string} filePath Path to watch.
 * @param {number} [timeoutMS] Maximum time to wait.
 * @returns {Promise<void>} Resolves when the file exists.
 */
const waitForFile = (filePath, timeoutMS = 15000) => {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const check = () => {
      if (existsSync(filePath)) {
        resolve();
        return;
      }
      if (Date.now() - startedAt > timeoutMS) {
        reject(new Error(`File ${filePath} did not appear within ${timeoutMS} ms`));
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
};

/**
 * Check whether a process is running.
 * @param {number} pid Process id.
 * @returns {boolean} True if the process exists.
 */
const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  }
  catch {
    return false;
  }
};

describe('server CLI', () => {

  describe('lifecycle', () => {
    let sandbox;
    let pidFile;
    let port;

    before(async () => {
      port = await getFreePort();
      sandbox = await setupSandbox({
        port,
        listen: '127.0.0.1',
        hostname: '127.0.0.1',
        protocol: 'http',
        pidFile: '.server.pid',
        detached: true,
      });
      pidFile = path.join(sandbox.root, '.server.pid');
    });

    after(() => {
      sandbox.cleanup();
    });

    it('starts detached, records the server PID and answers on the port', async () => {
      const result = await sandbox.run(['server', 'start', 'detached']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /H5P Content Type Hub Server is running on http:\/\/127\.0\.0\.1:\d+ with PID \d+/);

      // The server writes its PID to the PID file; it matches the printed PID and is a server-process.js process.
      await waitForFile(pidFile);
      const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      assert.ok(Number.isInteger(pid) && pid > 0, 'the PID file should hold the server PID');
      assert.match(readFileSync(`/proc/${pid}/cmdline`, 'utf8'), /server-process\.js/);

      // The port answers.
      const response = await fetch(`http://127.0.0.1:${port}/sites`);
      assert.equal(response.status, 200);
    });

    it('reports the running PID when started again', async () => {
      const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      const result = await sandbox.run(['server', 'start']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, new RegExp(`already running with PID: ${pid}`));
    });

    it('stops the server, removes the PID file and cleans the temp folder', async () => {
      const pid = parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      // A leftover temp file must be cleaned when the server shuts down.
      writeFileSync(path.join(sandbox.root, 'assets/temp/leftover.txt'), 'x');

      const result = await sandbox.run(['server', 'stop']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /Stop signal sent/);

      // The process is gone and the PID file removed within the kill timeout.
      const deadline = Date.now() + 5000;
      while (isProcessAlive(pid) && Date.now() < deadline) {
        // Poll until the server process has exited.
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      assert.ok(!isProcessAlive(pid), 'the server process should be gone');
      assert.ok(!existsSync(pidFile), 'the PID file should be removed');
      assert.deepEqual(readdirSync(path.join(sandbox.root, 'assets/temp')), []);
    });

    it('reports that no server is running when stopping without one', async () => {
      const result = await sandbox.run(['server', 'stop']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /is not running\./);
    });

    it('cleans up a stale PID file without signalling a foreign process', async () => {
      // A PID that is almost certainly not running.
      writeFileSync(pidFile, '999999\n');
      const result = await sandbox.run(['server', 'stop']);
      assert.equal(result.code, 0);
      assert.match(result.stdout, /No Catharsis server process found with PID: 999999\. Cleaning up\./);
      assert.ok(!existsSync(pidFile), 'the stale PID file should be removed');
    });
  });
});

describe('server routes', () => {

  describe('registry and sites', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('answers GET and POST /sites with a uuid', async () => {
      const get = await fetch(`${server.origin}/sites`);
      assert.equal(get.status, 200);
      const getData = await get.json();
      assert.match(getData.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

      const post = await fetch(`${server.origin}/sites`, { method: 'POST' });
      assert.equal(post.status, 200);
      const postData = await post.json();
      assert.match(postData.uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    });

    it('serves the hub registry for form-encoded, multipart, query and trailing-slash requests', async () => {
      const expected = JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));

      const formEncoded = await fetch(`${server.origin}/content-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `uuid=${UUID_V4}`,
      });
      assert.equal(formEncoded.status, 200);
      assert.deepEqual(await formEncoded.json(), expected);

      const multipart = new FormData();
      multipart.append('uuid', UUID_V4);
      const multipartResponse = await fetch(`${server.origin}/content-types`, { method: 'POST', body: multipart });
      assert.equal(multipartResponse.status, 200);
      assert.deepEqual(await multipartResponse.json(), expected);

      const query = await fetch(`${server.origin}/content-types?uuid=${UUID_V4}`, { method: 'POST' });
      assert.equal(query.status, 200);
      assert.deepEqual(await query.json(), expected);

      const trailingSlash = await fetch(`${server.origin}/content-types/?uuid=${UUID_V4}`, { method: 'POST' });
      assert.equal(trailingSlash.status, 200);
      assert.deepEqual(await trailingSlash.json(), expected);
    });

    it('rejects a missing or invalid uuid and accepts a version 7 uuid', async () => {
      const missing = await fetch(`${server.origin}/content-types`, { method: 'POST' });
      assert.equal(missing.status, 400);
      assert.match((await missing.json()).error, /Missing "uuid" field/);

      const invalid = await fetch(`${server.origin}/content-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'uuid=not-a-uuid',
      });
      assert.equal(invalid.status, 400);
      assert.match((await invalid.json()).error, /Invalid UUID/);

      const v7 = await fetch(`${server.origin}/content-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `uuid=${UUID_V7}`,
      });
      assert.equal(v7.status, 200);
    });

    it('returns updated registry data after the file changes on disk', async () => {
      const registryPath = path.join(sandbox.root, 'assets/hub-registry.json');
      writeFileSync(registryPath, JSON.stringify({ contentTypes: [manifestEntry('H5P.Changed')] }));
      // Ensure the modification time changes so the cache reloads.
      const { utimesSync } = await import('fs');
      utimesSync(registryPath, new Date(), new Date(Date.now() + 3000));
      await new Promise((resolve) => setTimeout(resolve, 50));

      const response = await fetch(`${server.origin}/content-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `uuid=${UUID_V4}`,
      });
      assert.equal(response.status, 200);
      const data = await response.json();
      assert.deepEqual(data.contentTypes.map((contentType) => contentType.id), ['H5P.Changed']);
    });
  });

  describe('package download', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('serves the export file for GET and POST', async () => {
      const [getResponse, postResponse] = await Promise.all(['GET', 'POST'].map((method) => {
        return fetch(`${server.origin}/content-types/H5P.Main`, { method });
      }));

      for (const response of [getResponse, postResponse]) {
        assert.equal(response.status, 200);
        assert.match(response.headers.get('content-type') ?? '', /octet-stream/);
        const disposition = response.headers.get('content-disposition') ?? '';
        assert.match(disposition, /H5P\.Main-1\.0\.0\.h5p/);
      }

      // The body is a valid zip (the export file).
      const buffer = Buffer.from(await getResponse.arrayBuffer());
      assert.ok(buffer.length > 0);
      assert.equal(buffer.subarray(0, 2).toString(), 'PK', 'the download should be a zip');
    });

    it('serves the numerically latest export file if there are several', async () => {
      // Scheduled mirroring keeps the export of an older minor version next to the new one.
      const versions = ['1.2.0', '1.9.3', '1.10.1', '1.10.0'];
      versions.forEach((version) => {
        writeFileSync(path.join(sandbox.root, `assets/exports/H5P.Versions-${version}.h5p`), version);
      });

      const response = await fetch(`${server.origin}/content-types/H5P.Versions`);
      assert.equal(response.status, 200);
      assert.equal(await response.text(), '1.10.1');
    });

    it('rejects an invalid machine name and reports an unknown name as not found', async () => {
      const traversal = await fetch(`${server.origin}/content-types/..%2Fx`);
      assert.equal(traversal.status, 400);
      assert.match((await traversal.json()).error, /Invalid machine name/);

      const dotted = await fetch(`${server.origin}/content-types/a..b`);
      assert.equal(dotted.status, 400);
      assert.match((await dotted.json()).error, /Invalid machine name/);

      const unknown = await fetch(`${server.origin}/content-types/H5P.Unknown`);
      assert.equal(unknown.status, 404);
      assert.match((await unknown.json()).error, /Export not found/);
    });

    it('redirects referToOrigin entries with a redirectable origin and serves them locally otherwise', async () => {
      const manifestPath = path.join(sandbox.root, 'assets/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.contentTypes.push(
        manifestEntry('H5P.HttpS', { referToOrigin: true, origin: 'https://origin.example.test/H5P.HttpS' }),
        manifestEntry('H5P.HttpPlain', { referToOrigin: true, origin: 'http://plain.example.test/H5P.HttpPlain' }),
        manifestEntry('H5P.Js', { referToOrigin: true, origin: 'javascript:alert(1)' }),
      );
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
      // The manifest is read per request, so no restart is needed.

      const httpsRedirect = await fetch(`${server.origin}/content-types/H5P.HttpS`, { redirect: 'manual' });
      assert.equal(httpsRedirect.status, 302);
      assert.equal(httpsRedirect.headers.get('location'), 'https://origin.example.test/H5P.HttpS/H5P.HttpS');

      // A plain-http origin is not redirectable (no allowInsecure mirror matches it), so it is served locally.
      const httpLocal = await fetch(`${server.origin}/content-types/H5P.HttpPlain`, { redirect: 'manual' });
      assert.notEqual(httpLocal.status, 302);
      assert.equal(httpLocal.headers.get('location'), null);

      const jsLocal = await fetch(`${server.origin}/content-types/H5P.Js`, { redirect: 'manual' });
      assert.notEqual(jsLocal.status, 302);
      assert.equal(jsLocal.headers.get('location'), null);
    });

    it('redirects a referToOrigin entry whose origin is an allowInsecure mirror', async () => {
      // A mirror with allowInsecure makes its http origin redirectable.
      const mirrorUrl = 'http://insecure-mirror.example.test/v1/content-types';
      const port = await getFreePort();
      const mirrorSandbox = await setupSandbox({
        port,
        listen: '127.0.0.1',
        hostname: '127.0.0.1',
        protocol: 'http',
        pidFile: '.server.pid',
        mirrors: [{ url: mirrorUrl, cron: '* * * * *', allowInsecure: true, allowPrivateNetworks: true }],
      });
      const manifestPath = path.join(mirrorSandbox.root, 'assets/manifest.json');
      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
      manifest.contentTypes.forEach((entry) => {
        if (entry.id === 'H5P.Main') {
          entry.referToOrigin = true;
          entry.origin = mirrorUrl;
        }
      });
      writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

      const mirrorServer = await startServer({ sandbox: mirrorSandbox });
      try {
        const response = await fetch(`${mirrorServer.origin}/content-types/H5P.Main`, { redirect: 'manual' });
        assert.equal(response.status, 302);
        assert.equal(response.headers.get('location'), `${mirrorUrl}/H5P.Main`);
      }
      finally {
        await mirrorServer.stop();
        mirrorSandbox.cleanup();
      }
    });
  });

  describe('static routes', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('serves only the library icon below /libraries', async () => {
      const icon = await fetch(`${server.origin}/libraries/H5P.Main-1.0/icon.svg`);
      assert.equal(icon.status, 200);
      assert.match(icon.headers.get('content-type') ?? '', /svg/);

      // Any other path below /libraries is not served.
      const libraryJson = await fetch(`${server.origin}/libraries/H5P.Main-1.0/library.json`);
      assert.equal(libraryJson.status, 404);
      assert.match((await libraryJson.json()).error, /File not found/);

      const traversal = await fetch(`${server.origin}/libraries/H5P.Main-1.0/..%2F..%2F..%2Fetc%2Fpasswd`);
      assert.equal(traversal.status, 404);
    });

    it('serves image files below /files and rejects everything else', async () => {
      const image = await fetch(`${server.origin}/files/H5P.Main-screenshot-0.png`);
      assert.equal(image.status, 200);
      assert.match(image.headers.get('content-type') ?? '', /png/);

      const html = await fetch(`${server.origin}/files/evil.html`);
      assert.equal(html.status, 404);

      const dotfile = await fetch(`${server.origin}/files/.hidden.png`);
      assert.equal(dotfile.status, 404);

      const traversal = await fetch(`${server.origin}/files/..%2F..%2Fetc%2Fpasswd`);
      assert.equal(traversal.status, 404);
    });
  });

  describe('security headers and errors', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('sends the security headers and hides X-Powered-By on every response', async () => {
      const responses = await Promise.all([
        fetch(`${server.origin}/sites`),
        fetch(`${server.origin}/content-types`, formPost(UUID_V4)),
        fetch(`${server.origin}/content-types/H5P.Main`),
        fetch(`${server.origin}/files/H5P.Main-screenshot-0.png`),
        fetch(`${server.origin}/nope`),
      ]);

      responses.forEach((response) => {
        assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
        assert.match(response.headers.get('content-security-policy') ?? '', /default-src 'none'/);
        assert.equal(response.headers.get('referrer-policy'), 'no-referrer');
        assert.equal(response.headers.get('x-powered-by'), null);
      });
    });

    it('answers an unknown route with a 404 JSON body', async () => {
      const response = await fetch(`${server.origin}/nope`);
      assert.equal(response.status, 404);
      assert.deepEqual(await response.json(), { error: 'Not found' });
    });

    it('accepts multipart requests up to the limits', async () => {
      const fields = Object.fromEntries(Array.from({ length: 49 }, (_, index) => [`field${index}`, 'x']));
      const manyFields = await fetch(`${server.origin}/content-types`, multipartPost({ uuid: UUID_V4, ...fields }));
      assert.equal(manyFields.status, 200);
      assert.ok(Array.isArray((await manyFields.json()).contentTypes));

      const largeField = multipartPost({ uuid: UUID_V4, libraries: 'x'.repeat(102400) });
      assert.equal((await fetch(`${server.origin}/content-types`, largeField)).status, 200);
    });

    it('answers malformed and oversized requests with a 4xx JSON body and does not log them', async () => {
      const fields = Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`field${index}`, 'x']));
      const file = new FormData();
      file.append('file', new Blob(['x']), 'file.txt');
      const rawPost = (contentType, body) => ({ method: 'POST', headers: { 'Content-Type': contentType }, body });
      const urlEncoded = 'application/x-www-form-urlencoded';

      const cases = [
        ['invalid percent-encoding', '/content-types/%E0%A4%A', {}, 400],
        ['too many fields', '/content-types', multipartPost({ uuid: UUID_V4, ...fields }), 413],
        ['too large field', '/content-types', multipartPost({ uuid: UUID_V4, libraries: 'x'.repeat(102401) }), 413],
        ['too large URL-encoded body', '/content-types', rawPost(urlEncoded, `uuid=${'x'.repeat(204800)}`), 413],
        ['unsupported charset', '/content-types', rawPost(`${urlEncoded}; charset=foo`, 'uuid=x'), 415],
        ['missing boundary', '/content-types', rawPost('multipart/form-data', 'x'), 400],
        ['truncated body', '/content-types', rawPost('multipart/form-data; boundary=x', '--x\r\nfoo'), 400],
        ['file upload', '/content-types', { method: 'POST', body: file }, 400],
      ];

      const outputBefore = server.output();
      for (const [name, route, options, status] of cases) {
        // eslint-disable-next-line no-await-in-loop
        const response = await fetch(`${server.origin}${route}`, options);
        assert.equal(response.status, status, name);
        const error = status === 413 ? 'Request too large' : 'Invalid request';
        // eslint-disable-next-line no-await-in-loop
        assert.deepEqual(await response.json(), { error }, name);
      }

      // Give output that is still in the pipe time to arrive.
      await new Promise((resolve) => setTimeout(resolve, 200));
      assert.equal(server.output(), outputBefore, 'client errors must not be logged');
    });

    it('answers a forced error with a 500 JSON body, no stack trace, and logs it', async () => {
      const registryPath = path.join(sandbox.root, 'assets/hub-registry.json');
      const original = readFileSync(registryPath, 'utf8');
      try {
        // Corrupt the registry so the handler throws while reading it.
        writeFileSync(registryPath, '{ this is not valid json');
        const { utimesSync } = await import('fs');
        utimesSync(registryPath, new Date(), new Date(Date.now() + 3000));
        await new Promise((resolve) => setTimeout(resolve, 50));

        const response = await fetch(`${server.origin}/content-types`, formPost(UUID_V4));
        assert.equal(response.status, 500);
        const body = await response.text();
        assert.deepEqual(JSON.parse(body), { error: 'Internal server error' });
        assert.doesNotMatch(body, /at\s+\w+.*\(.+:\d+:\d+\)/, 'the error body must not contain a stack trace');

        const deadline = Date.now() + 5000;
        while (!server.output().includes('Unhandled error:') && Date.now() < deadline) {
          // eslint-disable-next-line no-await-in-loop
          await new Promise((resolve) => setTimeout(resolve, 50));
        }
        assert.match(server.output(), /Unhandled error: SyntaxError/, 'the failure must be logged');
      }
      finally {
        writeFileSync(registryPath, original);
      }
    });
  });
});