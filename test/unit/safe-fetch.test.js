import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'fs';
import os from 'os';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { createLookup, safeFetchBuffer, safeFetchToFile } from '../../services/safe-fetch.js';
import { createFakeMirror } from '../helpers/fake-mirror.js';

describe('services/safe-fetch', () => {

  describe('createLookup', () => {
    const lookup = createLookup();

    /**
     * Run a lookup function and settle with its result.
     * @param {function} lookupFn Lookup function created by createLookup.
     * @param {string} hostname Hostname or IP literal to look up.
     * @param {object} [options] Lookup options, e.g. { all: true }.
     * @returns {Promise<object>} Resolves with the resolved address, rejects with the lookup error.
     */
    const lookupResult = (lookupFn, hostname, options = {}) => {
      return new Promise((resolve, reject) => {
        lookupFn(hostname, options, (error, address) => {
          if (error) {
            reject(error);
            return;
          }
          resolve(address);
        });
      });
    };

    it('rejects non-public IPv4 literals', async () => {
      // One address per blocked IPv4 range: this-network, private, CGNAT, loopback,
      // link-local, private, private, multicast, reserved.
      const addresses = [
        '0.0.0.0', '10.1.2.3', '100.64.0.1', '127.0.0.1', '169.254.10.1',
        '172.16.0.1', '192.168.1.1', '224.0.0.1', '240.0.0.1',
      ];
      await Promise.all(addresses.map((address) => {
        return assert.rejects(lookupResult(lookup, address), /Blocked non-public address/);
      }));
    });

    it('rejects non-public IPv6 literals', async () => {
      // Unspecified, loopback, unique local and link-local.
      const addresses = ['::', '::1', 'fc00::1', 'fe80::1'];
      await Promise.all(addresses.map((address) => {
        return assert.rejects(lookupResult(lookup, address), /Blocked non-public address/);
      }));
    });

    it('rejects special-purpose IPv4 literals', async () => {
      // Protocol assignments, documentation, benchmarking (both ends of the /15), documentation, documentation.
      const addresses = ['192.0.0.8', '192.0.2.1', '198.18.0.1', '198.19.255.254', '198.51.100.1', '203.0.113.1'];
      await Promise.all(addresses.map((address) => {
        return assert.rejects(lookupResult(lookup, address), /Blocked non-public address/);
      }));
    });

    it('rejects special-purpose IPv6 literals and prefixes that embed IPv4 addresses', async () => {
      // IPv4-compatible, 6to4, Teredo, site-local, multicast, discard, documentation.
      const addresses = [
        '::127.0.0.1', '2002:7f00:1::', '2001:0:7f00:1::', 'fec0::1', 'ff02::1', '100::1', '2001:db8::1',
      ];
      await Promise.all(addresses.map((address) => {
        return assert.rejects(lookupResult(lookup, address), /Blocked non-public address/);
      }));
    });

    it('accepts public addresses next to the special-purpose ranges', async () => {
      const addresses = ['198.17.255.255', '198.20.0.1', '192.0.1.1', '2606:4700::1111', '2001:4860:4860::8888'];
      const results = await Promise.all(addresses.map((address) => lookupResult(lookup, address)));
      assert.deepEqual(results, addresses);
    });

    it('rejects IPv4-mapped IPv6 literals of non-public addresses', async () => {
      // Node's BlockList matches ::ffff:x.x.x.x against the IPv4 subnets.
      await assert.rejects(lookupResult(lookup, '::ffff:127.0.0.1'), /Blocked non-public address/);
      await assert.rejects(lookupResult(lookup, '::ffff:10.0.0.1'), /Blocked non-public address/);
      await assert.rejects(lookupResult(lookup, '::ffff:198.18.0.1'), /Blocked non-public address/);
    });

    it('accepts IPv4-mapped IPv6 literals of public addresses', async () => {
      assert.equal(await lookupResult(lookup, '::ffff:8.8.8.8'), '::ffff:8.8.8.8');
    });

    it('rejects NAT64 prefixes', async () => {
      await assert.rejects(lookupResult(lookup, '64:ff9b::1'), /Blocked non-public address/);
      await assert.rejects(lookupResult(lookup, '64:ff9b:1::1'), /Blocked non-public address/);
    });

    it('accepts public IP literals', async () => {
      assert.equal(await lookupResult(lookup, '8.8.8.8'), '8.8.8.8');
    });

    it('allows private addresses with allowPrivateNetworks', async () => {
      const permissive = createLookup({ allowPrivateNetworks: true });
      assert.equal(await lookupResult(permissive, '127.0.0.1'), '127.0.0.1');
      assert.equal(await lookupResult(permissive, '192.168.1.1'), '192.168.1.1');
      assert.equal(await lookupResult(permissive, '198.18.0.1'), '198.18.0.1');
      assert.equal(await lookupResult(permissive, '2002:7f00:1::'), '2002:7f00:1::');
    });

    it('rejects hostnames that resolve to non-public addresses', async () => {
      // localhost resolves to the loopback address via /etc/hosts, no network needed.
      await assert.rejects(lookupResult(lookup, 'localhost'), /Blocked non-public address for host: localhost/);
    });

    it('supports the all option', async () => {
      const addresses = await lookupResult(lookup, '8.8.8.8', { all: true });
      assert.deepEqual(addresses, [{ address: '8.8.8.8', family: 4 }]);
    });
  });

  describe('protocol and host allowlist', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('rejects a protocol that is not allowed', async () => {
      mirror.serveJSON('GET', '/data', { ok: true });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/data`, { protocols: ['https'], allowPrivateNetworks: true }),
        /Blocked protocol: http:/,
      );
    });

    it('rejects a host that is not in the allowlist', async () => {
      mirror.serveJSON('GET', '/data', { ok: true });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/data`, {
          protocols: ['http'],
          allowedHosts: ['example.com'],
          allowPrivateNetworks: true,
        }),
        /Blocked host not in allowlist: 127.0.0.1/,
      );
    });

    it('fetches a host that is in the allowlist', async () => {
      mirror.serveJSON('GET', '/data', { ok: true });
      const body = await safeFetchBuffer(`${mirror.origin}/data`, {
        protocols: ['http'],
        allowedHosts: ['127.0.0.1'],
        allowPrivateNetworks: true,
      });
      assert.deepEqual(JSON.parse(body.toString()), { ok: true });
    });

    it('rejects a private IP literal even when the host is allowlisted', async () => {
      // The host allowlist does not lift the IP block; allowPrivateNetworks does.
      mirror.serveJSON('GET', '/data', { ok: true });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/data`, {
          protocols: ['http'],
          allowedHosts: ['127.0.0.1'],
        }),
        /Blocked non-public address: 127.0.0.1/,
      );
    });
  });

  describe('redirects', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('follows up to three redirects', async () => {
      // /chain?hop=0 redirects to hop=1, ... hop=2 redirects to hop=3, which serves content.
      mirror.route('GET', '/chain', (req, res, { url }) => {
        const hop = Number(url.searchParams.get('hop') ?? '0');
        if (hop < 3) {
          res.writeHead(302, { Location: `/chain?hop=${hop + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('final');
      });

      const body = await safeFetchBuffer(`${mirror.origin}/chain?hop=0`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
      });
      assert.equal(body.toString(), 'final');
    });

    it('rejects more than three redirects', async () => {
      // A chain of four redirects must be rejected.
      mirror.route('GET', '/loop', (req, res, { url }) => {
        const hop = Number(url.searchParams.get('hop') ?? '0');
        if (hop < 4) {
          res.writeHead(302, { Location: `/loop?hop=${hop + 1}` });
          res.end();
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('final');
      });

      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/loop?hop=0`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
        }),
        /Too many redirects \(more than 3\)/,
      );
    });

    it('re-checks the host allowlist on every hop', async () => {
      // The first hop is the allowlisted mirror; the redirect leaves the allowlist.
      mirror.redirect('GET', '/start', 'http://localhost:1/target');
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/start`, {
          protocols: ['http'],
          allowedHosts: ['127.0.0.1'],
          allowPrivateNetworks: true,
        }),
        /Blocked host not in allowlist: localhost/,
      );
    });

    it('re-checks the protocol on every hop', async () => {
      mirror.redirect('GET', '/start', 'ftp://example.com/file');
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/start`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
        }),
        /Blocked protocol: ftp:/,
      );
    });

    it('rejects a redirect without a Location header', async () => {
      mirror.route('GET', '/nolocation', (req, res) => {
        res.writeHead(302);
        res.end();
      });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/nolocation`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
        }),
        /Redirect without Location header/,
      );
    });

    it('switches POST to GET after 303', async () => {
      let targetMethod = null;
      mirror.route('GET', '/target', (req, res) => {
        targetMethod = req.method;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      mirror.redirect('POST', '/start', `${mirror.origin}/target`, 303);

      await safeFetchBuffer(`${mirror.origin}/start`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
        method: 'POST',
        body: 'payload',
      });
      assert.equal(targetMethod, 'GET');
    });

    it('switches POST to GET after 301 and 302', async () => {
      const methods = [];
      mirror.route('GET', '/target', (req, res) => {
        methods.push(req.method);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      });
      mirror.redirect('POST', '/start301', `${mirror.origin}/target`, 301);
      mirror.redirect('POST', '/start302', `${mirror.origin}/target`, 302);

      await safeFetchBuffer(`${mirror.origin}/start301`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
        method: 'POST',
        body: 'payload',
      });
      await safeFetchBuffer(`${mirror.origin}/start302`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
        method: 'POST',
        body: 'payload',
      });
      assert.deepEqual(methods, ['GET', 'GET']);
    });

    it('keeps POST after 307', async () => {
      let targetMethod = null;
      // A 307 keeps the method, so the target must answer POST as well as GET.
      const targetHandler = (req, res) => {
        targetMethod = req.method;
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      };
      mirror.route('GET', '/target', targetHandler);
      mirror.route('POST', '/target', targetHandler);
      mirror.redirect('POST', '/start', `${mirror.origin}/target`, 307);

      await safeFetchBuffer(`${mirror.origin}/start`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
        method: 'POST',
        body: 'payload',
      });
      assert.equal(targetMethod, 'POST');
    });
  });

  describe('byte cap and timeout', () => {
    let mirror;

    before(async () => {
      mirror = await createFakeMirror();
    });

    after(async () => {
      await mirror.close();
    });

    it('rejects a body larger than maxBytes announced by Content-Length', async () => {
      mirror.serveBuffer('GET', '/big', Buffer.alloc(1000));
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/big`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
          maxBytes: 100,
        }),
        /Response body exceeds the limit of 100 bytes/,
      );
    });

    it('rejects a streamed body larger than maxBytes', async () => {
      // Chunked encoding sends no Content-Length, so the streaming limiter must catch it.
      mirror.serveBuffer('GET', '/streamed', Buffer.alloc(1000), { chunkSize: 100 });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/streamed`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
          maxBytes: 100,
        }),
        /Response body exceeds the limit of 100 bytes/,
      );
    });

    it('accepts a body of exactly maxBytes', async () => {
      mirror.serveBuffer('GET', '/exact', Buffer.alloc(100));
      const body = await safeFetchBuffer(`${mirror.origin}/exact`, {
        protocols: ['http'],
        allowPrivateNetworks: true,
        maxBytes: 100,
      });
      assert.equal(body.length, 100);
    });

    it('aborts when the body arrives after the timeout', async () => {
      mirror.serveBuffer('GET', '/slow', Buffer.alloc(10), { delayMS: 500 });
      await assert.rejects(
        safeFetchBuffer(`${mirror.origin}/slow`, {
          protocols: ['http'],
          allowPrivateNetworks: true,
          timeoutMS: 100,
        }),
        /aborted due to timeout/,
      );
    });
  });

  describe('safeFetchToFile', () => {
    let mirror;
    let dir;

    before(async () => {
      mirror = await createFakeMirror();
      dir = mkdtempSync(path.join(os.tmpdir(), 'catharsis-safe-fetch-'));
    });

    after(async () => {
      await mirror.close();
      rmSync(dir, { recursive: true, force: true });
    });

    it('writes the response body to the file', async () => {
      mirror.serveBuffer('GET', '/package', Buffer.from('package-data'));
      const filePath = path.join(dir, 'package.h5p');
      await safeFetchToFile(`${mirror.origin}/package`, filePath, {
        protocols: ['http'],
        allowPrivateNetworks: true,
      });
      assert.equal(readFileSync(filePath).toString(), 'package-data');
    });

    it('creates the file with mode 0600', async () => {
      mirror.serveBuffer('GET', '/private', Buffer.from('secret'));
      const filePath = path.join(dir, 'private.bin');
      await safeFetchToFile(`${mirror.origin}/private`, filePath, {
        protocols: ['http'],
        allowPrivateNetworks: true,
      });
      assert.equal(statSync(filePath).mode & 0o777, 0o600);
    });
  });
});