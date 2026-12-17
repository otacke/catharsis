import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { createSandbox } from '../helpers/sandbox.js';
import { startServer } from '../helpers/server.js';

/** @constant {string} HUB_URL URL of the public H5P hub content type registry. */
const HUB_URL = 'https://hub-api.h5p.org/v1/content-types';

/** @constant {number} PROBE_TIMEOUT_MS Timeout for the reachability probe in milliseconds. */
const PROBE_TIMEOUT_MS = 15000;

/** @constant {number} REMOTE_TIMEOUT_MS Generous timeout for CLI runs against the live hub in milliseconds. */
const REMOTE_TIMEOUT_MS = 300000;

/*
 * Probe the hub once when the module loads. A network-level failure (DNS, connection, timeout) means the hub is
 * unreachable, so the whole suite is skipped with a clear message. Any other outcome (including unexpected data)
 * is left to the tests below, which fail when the pipeline misbehaves.
 */
let hubContentTypes = null;
let skipReason = '';
try {
  // AbortSignal.timeout uses an unref'd timer, so a failed probe does not keep the process alive.
  const response = await fetch(HUB_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ uuid: crypto.randomUUID() }),
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  if (response.ok) {
    const data = await response.json();
    if (Array.isArray(data?.contentTypes)) {
      hubContentTypes = data.contentTypes;
    }
  }
}
catch (error) {
  skipReason = `H5P hub is unreachable, skipping remote tests: ${error.message}`;
}

/**
 * Read the manifest from a sandbox.
 * @param {object} sandbox Sandbox handle.
 * @returns {object} The parsed manifest data.
 */
const readManifest = (sandbox) => {
  return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/manifest.json'), 'utf8'));
};

/**
 * Read the hub registry from a sandbox.
 * @param {object} sandbox Sandbox handle.
 * @returns {object} The parsed hub registry data.
 */
const readHubRegistry = (sandbox) => {
  return JSON.parse(readFileSync(path.join(sandbox.root, 'assets/hub-registry.json'), 'utf8'));
};

describe('H5P hub remote', { skip: skipReason || false }, () => {

  let sandbox;
  let mirrorResult;
  let updateResult;
  let server;

  before(async () => {
    sandbox = createSandbox();
    mirrorResult = await sandbox.run(['mirror', HUB_URL], { timeoutMS: REMOTE_TIMEOUT_MS });
    updateResult = await sandbox.run(['update'], { timeoutMS: REMOTE_TIMEOUT_MS });
  });

  after(async () => {
    if (server) {
      await server.stop();
      server = null;
    }
    sandbox?.cleanup();
  });

  it('mirrors the hub registry without skipping any item', () => {
    assert.equal(mirrorResult.code, 0, 'mirror should exit successfully');
    assert.match(mirrorResult.stdout, /Mirroring content types from/);
    assert.match(mirrorResult.stdout, /Done mirroring content types/);

    // The live hub announces only valid content types, so nothing may be skipped.
    const combined = `${mirrorResult.stdout}\n${mirrorResult.stderr}`;
    assert.doesNotMatch(combined, /Skipping/, 'no content type should be skipped');
  });

  it('installs every content type announced by the hub', () => {
    assert.ok(Array.isArray(hubContentTypes) && hubContentTypes.length > 0, 'the hub should announce content types');

    const manifestIds = new Set(readManifest(sandbox).contentTypes.map((contentType) => contentType.id));
    hubContentTypes.forEach((item) => {
      assert.ok(manifestIds.has(item.id), `${item.id} should be installed`);
    });
  });

  it('stores screenshots as local files instead of linking to the hub', () => {
    const files = readdirSync(path.join(sandbox.root, 'assets/files'));
    assert.ok(files.length > 0, 'screenshots should be stored');

    // Stored files are screenshots named `<machineName>-screenshot-<index>.<extension>`.
    files.forEach((file) => {
      assert.match(file, /^.+?-screenshot-\d+\.[A-Za-z0-9]+$/, `${file} should be a screenshot file`);
    });

    // The manifest references the local /files route, never the remote hub, for screenshots.
    readManifest(sandbox).contentTypes.forEach((contentType) => {
      (contentType.screenshots ?? []).forEach((screenshot) => {
        assert.match(screenshot.url, /\/files\//, `screenshot URL should be local: ${screenshot.url}`);
        assert.ok(!screenshot.url.includes('hub-api.h5p.org'), 'screenshot URL should not point to the hub');
      });
    });
  });

  it('update produces a valid hub registry', () => {
    assert.equal(updateResult.code, 0, 'update should exit successfully');

    // Every registry entry passes the local schema, so none is dropped and none is withheld.
    const combined = `${updateResult.stdout}\n${updateResult.stderr}`;
    assert.doesNotMatch(combined, /Dropping invalid registry entry/, 'no registry entry should be dropped');
    assert.doesNotMatch(combined, /Not serving/, 'no registry entry should be withheld');

    const registry = readHubRegistry(sandbox);
    assert.ok(Array.isArray(registry.contentTypes), 'the registry should contain a list of content types');
    assert.ok(registry.contentTypes.length > 0, 'the registry should not be empty');
  });

  it('server serves the registry and a package download', async () => {
    server = await startServer({ sandbox, timeoutMS: 30000 });

    try {
      // The registry is served as it was written to disk by update.
      const registryResponse = await fetch(`${server.origin}/content-types`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ uuid: '11111111-1111-4111-8111-111111111111' }),
      });
      assert.equal(registryResponse.status, 200);
      assert.deepEqual(await registryResponse.json(), readHubRegistry(sandbox));

      // One announced content type is downloadable as a .h5p (zip) package.
      const machineName = hubContentTypes[0].id;
      const packageResponse = await fetch(`${server.origin}/content-types/${machineName}`);
      assert.equal(packageResponse.status, 200);
      const buffer = Buffer.from(await packageResponse.arrayBuffer());
      assert.equal(buffer.subarray(0, 2).toString('hex'), '504b', 'the package should be a zip file');
    }
    finally {
      await server.stop();
      server = null;
    }
  });
});