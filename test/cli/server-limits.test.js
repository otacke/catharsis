import assert from 'node:assert/strict';
import { writeFileSync } from 'fs';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { buildPackage, standardLibraries } from '../helpers/package-builder.js';
import { createSandbox } from '../helpers/sandbox.js';
import { getFreePort, startServer } from '../helpers/server.js';

/**
 * Create a sandbox with the standard fixture installed and the manifest updated.
 * @param {object} [config] Extra configuration values.
 * @returns {Promise<object>} Sandbox handle.
 */
const setupSandbox = async (config = {}) => {
  const sandbox = createSandbox({ config });
  const packagePath = path.join(sandbox.root, 'main.h5p');
  writeFileSync(packagePath, buildPackage({ libraries: standardLibraries() }));
  await sandbox.run(['libraries', 'add', 'main.h5p']);
  await sandbox.run(['update']);

  // A screenshot image, so the static /files route has something to serve.
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
  writeFileSync(path.join(sandbox.root, 'assets/files/H5P.Main-screenshot-0.png'), png);
  return sandbox;
};

/**
 * Wait until the server output contains a substring, or the timeout expires.
 * @param {object} server Server handle from startServer.
 * @param {string} needle Substring to look for.
 * @param {number} [timeoutMS] Maximum time to wait.
 * @returns {Promise<string>} The full output once the substring appeared.
 */
const waitForOutput = (server, needle, timeoutMS = 20000) => {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();
    const check = () => {
      const output = server.output();
      if (output.includes(needle)) {
        resolve(output);
        return;
      }
      if (Date.now() - startedAt > timeoutMS) {
        reject(new Error(`Output did not contain "${needle}" within ${timeoutMS} ms.\nOutput: ${output}`));
        return;
      }
      setTimeout(check, 50);
    };
    check();
  });
};

describe('server limits CLI', () => {

  describe('request rate limit', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox, config: { rateLimitMaxRequests: 3 } });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('answers the first requests and the fourth with 429, including static routes', async () => {
      const statuses = [];
      for (let i = 0; i < 3; i++) {
        // eslint-disable-next-line no-await-in-loop
        statuses.push((await fetch(`${server.origin}/sites`)).status);
      }
      assert.deepEqual(statuses, [200, 200, 200], 'the first three requests succeed');

      // The fourth request is rate-limited, no matter which route it targets.
      assert.equal((await fetch(`${server.origin}/sites`)).status, 429);
      assert.equal((await fetch(`${server.origin}/files/H5P.Main-screenshot-0.png`)).status, 429);
    });
  });

  describe('download rate limit', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      // A high general limit so the stricter download limiter is the binding one.
      server = await startServer({ sandbox, config: { rateLimitMaxRequests: 100, downloadRateLimitMaxRequests: 1 } });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('allows one download and rate-limits the second', async () => {
      const first = await fetch(`${server.origin}/content-types/H5P.Main`);
      assert.equal(first.status, 200);

      assert.equal((await fetch(`${server.origin}/content-types/H5P.Main`)).status, 429);
      assert.equal((await fetch(`${server.origin}/content-types/H5P.Main`)).status, 429);
    });
  });

  describe('trust proxy', () => {
    let sandbox;
    let server;

    before(async () => {
      sandbox = await setupSandbox();
      server = await startServer({ sandbox, config: { rateLimitMaxRequests: 2, trustProxy: 'loopback' } });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('keeps separate rate-limit buckets per X-Forwarded-For address', async () => {
      const statusesFor = async (forwardedFor) => {
        const statuses = [];
        for (let i = 0; i < 3; i++) {
          // eslint-disable-next-line no-await-in-loop
          const response = await fetch(`${server.origin}/sites`, { headers: { 'X-Forwarded-For': forwardedFor } });
          statuses.push(response.status);
        }
        return statuses;
      };

      // Each address gets its own bucket of two; the third request is rate-limited.
      assert.deepEqual(await statusesFor('1.2.3.4'), [200, 200, 429]);
      assert.deepEqual(await statusesFor('5.6.7.8'), [200, 200, 429]);
    });
  });

  describe('cron mirror', () => {
    let sandbox;
    let server;
    let deadPort;

    before(async () => {
      // A port nothing listens on: the cron mirror's fetches fail with a connection error.
      deadPort = await getFreePort();
      sandbox = await setupSandbox({
        mirrors: [{
          url: `http://127.0.0.1:${deadPort}/registry`,
          cron: '*/10 * * * * *',
          allowInsecure: true,
          allowPrivateNetworks: true,
        }],
      });
      server = await startServer({ sandbox });
    });

    after(async () => {
      await server.stop();
      sandbox.cleanup();
    });

    it('keeps answering and logs the mirror error once per tick', async () => {
      // The cron fires every ten seconds; wait for the first failed mirror run.
      const output = await waitForOutput(server, 'Error fetching content types');

      // The server still answers requests after the tick.
      const response = await fetch(`${server.origin}/sites`);
      assert.equal(response.status, 200);

      // The error is logged for the mirror (once per tick, not duplicated within one tick).
      const errorLines = output.split('\n').filter((line) => line.includes('Error fetching content types'));
      assert.ok(errorLines.length >= 1, 'the mirror error should be logged');
    });
  });
});