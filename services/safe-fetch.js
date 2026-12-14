import { createWriteStream } from 'fs';
import dns from 'dns';
import net from 'net';
import { pipeline } from 'stream/promises';

import { Agent, fetch } from 'undici';

/** @constant {number} MAX_REDIRECTS Maximum number of redirects to follow. */
const MAX_REDIRECTS = 3;

/** @constant {number} DOWNLOAD_FILE_PERMISSIONS File permissions for downloaded files. */
const DOWNLOAD_FILE_PERMISSIONS = 0o600; // rw-------

/** @constant {number} KILOBYTE Bytes in a kilobyte */
const KILOBYTE = 1024;

/** @constant {number} MEGABYTE Bytes in a megabyte */
const MEGABYTE = KILOBYTE * KILOBYTE;

/** @constant {number} DEFAULT_RESPONSE_MEGABYTES Megabytes to reserve for response body. */
const DEFAULT_RESPONSE_MEGABYTES = 5;

/** @constant {number} DEFAULT_MAX_BYTES Default maximum number of bytes to read from a response body. */
const DEFAULT_MAX_BYTES = DEFAULT_RESPONSE_MEGABYTES * MEGABYTE;

/** @constant {number} DEFAULT_TIMEOUT_MS Default overall timeout for a fetch, in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30000;

/** @constant {number} HTTP 301: Moved Permanently. */
const HTTP_STATUS_MOVED_PERMANENTLY = 301;

/** @constant {number} HTTP 302: Found. */
const HTTP_STATUS_FOUND = 302;

/** @constant {number} HTTP 303: See Other. */
const HTTP_STATUS_SEE_OTHER = 303;

/** @constant {number} HTTP 307: Temporary Redirect. */
const HTTP_STATUS_TEMPORARY_REDIRECT = 307;

/** @constant {number} HTTP 308: Permanent Redirect. */
const HTTP_STATUS_PERMANENT_REDIRECT = 308;

/** @constant {number[]} HTTP status codes that indicate a redirect. */
const REDIRECT_STATUS_CODES = [
  HTTP_STATUS_MOVED_PERMANENTLY,
  HTTP_STATUS_FOUND,
  HTTP_STATUS_SEE_OTHER,
  HTTP_STATUS_TEMPORARY_REDIRECT,
  HTTP_STATUS_PERMANENT_REDIRECT,
];

/* eslint-disable no-magic-numbers */
/**
 * @constant {Array<[string, number, string]>} BLOCKED_SUBNETS Non-public IP ranges as [address, prefix, family].
 */
const BLOCKED_SUBNETS = [
  // IPv4: this network, private, CGNAT, loopback, link-local, private, private, multicast, reserved.
  ['0.0.0.0', 8, 'ipv4'],
  ['10.0.0.0', 8, 'ipv4'],
  ['100.64.0.0', 10, 'ipv4'],
  ['127.0.0.0', 8, 'ipv4'],
  ['169.254.0.0', 16, 'ipv4'],
  ['172.16.0.0', 12, 'ipv4'],
  ['192.168.0.0', 16, 'ipv4'],
  ['224.0.0.0', 4, 'ipv4'],
  ['240.0.0.0', 4, 'ipv4'],
  // IPv6: unspecified, loopback, unique local, link-local, NAT64 well-known and local-use prefixes.
  ['::', 128, 'ipv6'],
  ['::1', 128, 'ipv6'],
  ['fc00::', 7, 'ipv6'],
  ['fe80::', 10, 'ipv6'],
  ['64:ff9b::', 96, 'ipv6'],
  ['64:ff9b:1::', 48, 'ipv6'],
];
/* eslint-enable no-magic-numbers */

/** @constant {number} IP_FAMILY_V6 Address family number for IPv6. */
const IP_FAMILY_V6 = 6;

/** @type {net.BlockList|null} Shared block list of non-public IP ranges, built lazily. */
let blockList = null;

/**
 * Build the block list of non-public IP ranges. Built once and reused.
 * @returns {net.BlockList} The block list.
 */
const getBlockList = () => {
  if (blockList) {
    return blockList;
  }

  blockList = new net.BlockList();

  BLOCKED_SUBNETS.forEach(([address, prefix, type]) => {
    blockList.addSubnet(address, prefix, type);
  });

  return blockList;
};

/**
 * Check whether an IP address is in a non-public range.
 * @param {string} address IP address.
 * @param {number} family Address family (4 or 6).
 * @returns {boolean} True if the address is non-public and must be blocked.
 */
const isBlockedAddress = (address, family) => {
  return getBlockList().check(address, family === IP_FAMILY_V6 ? 'ipv6' : 'ipv4');
};

/**
 * Create a DNS lookup function that rejects non-public addresses.
 * Used as the undici Agent's connect.lookup, so the check runs on the IP actually connected to
 * (this closes DNS rebinding). Node does not call the lookup for IP-literal hosts, so fetchWithChecks checks those
 * separately; the literal handling here is only a fallback.
 * @param {object} [options] Options.
 * @param {boolean} [options.allowPrivateNetworks] If true, do not block private ranges (intranet mirrors).
 * @returns {function(string, object, function): void} A lookup function compatible with net.connect / undici.
 */
export const createLookup = ({ allowPrivateNetworks = false } = {}) => {
  return (hostname, options, callback) => {
    // IP literals never reach a real resolver; reject them here if they are non-public.
    const family = net.isIP(hostname);
    if (family !== 0) {
      if (!allowPrivateNetworks && isBlockedAddress(hostname, family)) {
        return callback(new Error(`Blocked non-public address: ${hostname}`));
      }
      return callback(null, options.all ? [{ address: hostname, family }] : hostname);
    }

    if (allowPrivateNetworks) {
      return dns.lookup(hostname, options, callback);
    }

    dns.lookup(hostname, { ...options, all: true }, (error, addresses) => {
      if (error) {
        return callback(error);
      }

      const publicAddresses = addresses.filter((entry) => !isBlockedAddress(entry.address, entry.family));
      if (publicAddresses.length === 0) {
        return callback(new Error(`Blocked non-public address for host: ${hostname}`));
      }

      callback(null, options.all ? publicAddresses : publicAddresses[0].address);
    });
  };
};

/**
 * Create an undici Agent whose connections go through the IP filter.
 * @param {object} [options] Options.
 * @param {boolean} [options.allowPrivateNetworks] If true, allow private/internal addresses.
 * @returns {Agent} The undici Agent.
 */
export const createAgent = ({ allowPrivateNetworks = false } = {}) => {
  return new Agent({ connect: { lookup: createLookup({ allowPrivateNetworks }) } });
};

/**
 * Create an async generator transform that passes chunks through and throws once the byte limit is exceeded.
 * @param {number} maxBytes Maximum number of bytes to pass through.
 * @returns {function(AsyncIterable<Uint8Array>): AsyncGenerator<Uint8Array>} Transform for stream.pipeline.
 */
const createByteLimiter = (maxBytes) => {
  return async function* limitBytes(source) {
    let total = 0;
    for await (const chunk of source) {
      total += chunk.length;
      if (total > maxBytes) {
        throw new Error(`Response body exceeds the limit of ${maxBytes} bytes`);
      }
      yield chunk;
    }
  };
};

/**
 * Read a response body up to a byte limit, aborting when the limit is exceeded.
 * @param {ReadableStream} body The response body stream.
 * @param {number} maxBytes Maximum number of bytes to read.
 * @returns {Promise<Uint8Array>} The collected bytes.
 */
const readBody = async (body, maxBytes) => {
  const chunks = [];
  for await (const chunk of createByteLimiter(maxBytes)(body)) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
};

/**
 * Write a response body to a file, aborting when the byte limit is exceeded.
 * A partially written file is left behind on error; the caller is responsible for cleaning it up.
 * @param {ReadableStream} body The response body stream.
 * @param {string} filePath Path of the file to write.
 * @param {number} maxBytes Maximum number of bytes to write.
 * @returns {Promise<void>} Resolves when the body has been written.
 */
const writeBodyToFile = async (body, filePath, maxBytes) => {
  await pipeline(body, createByteLimiter(maxBytes), createWriteStream(filePath, { mode: DOWNLOAD_FILE_PERMISSIONS }));
};

/**
 * Fetch a URL with scheme enforcement, a host allowlist and a redirect limit. Every redirect hop is re-checked.
 * @param {string} url URL to fetch.
 * @param {object} options Options, see safeFetchBuffer.
 * @param {Agent} agent undici Agent that enforces the IP filter.
 * @param {AbortSignal} signal Signal for the overall timeout.
 * @returns {Promise<Response>} The final, non-redirect response (body not yet consumed).
 */
const fetchWithChecks = async (url, options, agent, signal) => {
  const { allowedHosts, protocols = ['https'], allowPrivateNetworks = false, headers } = options;
  let { method = 'GET', body } = options;

  const normalizedHosts = (allowedHosts ?? []).map((host) => host.toLowerCase());

  let currentUrl = url;

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    const parsed = new URL(currentUrl);

    if (!protocols.includes(parsed.protocol.replace(':', ''))) {
      throw new Error(`Blocked protocol: ${parsed.protocol}`);
    }

    if (normalizedHosts.length > 0 && !normalizedHosts.includes(parsed.hostname.toLowerCase())) {
      throw new Error(`Blocked host not in allowlist: ${parsed.hostname}`);
    }

    // IP-literal hosts are connected to directly without the lookup, so they must be checked here.
    const literal = parsed.hostname.replace(/^\[(.*)\]$/, '$1');
    const literalFamily = net.isIP(literal);
    if (!allowPrivateNetworks && literalFamily !== 0 && isBlockedAddress(literal, literalFamily)) {
      throw new Error(`Blocked non-public address: ${literal}`);
    }

    // eslint-disable-next-line no-await-in-loop
    const response = await fetch(currentUrl, { method, body, headers, dispatcher: agent, signal, redirect: 'manual' });

    if (!REDIRECT_STATUS_CODES.includes(response.status)) {
      return response;
    }

    const location = response.headers.get('location');
    // eslint-disable-next-line no-await-in-loop
    await response.body?.cancel();

    if (!location) {
      throw new Error(`Redirect without Location header from ${currentUrl}`);
    }

    // Same as the fetch standard: 303, and 301/302 after POST, continue as GET without a body.
    const switchToGet = response.status === HTTP_STATUS_SEE_OTHER ||
      ([HTTP_STATUS_MOVED_PERMANENTLY, HTTP_STATUS_FOUND].includes(response.status) && method === 'POST');
    if (switchToGet && method !== 'HEAD') {
      method = 'GET';
      body = undefined;
    }

    currentUrl = new URL(location, currentUrl).toString();
  }

  throw new Error(`Too many redirects (more than ${MAX_REDIRECTS})`);
};

/**
 * Fetch a URL with all checks and hand the successful response to a consumer.
 * The consumer runs inside the overall timeout; the agent is closed afterwards.
 * @param {string} url URL to fetch.
 * @param {object} options Options, see safeFetchBuffer.
 * @param {function(ReadableStream, number): Promise<Uint8Array|void>} consume Consumer for the body and the byte limit.
 * @returns {Promise<Uint8Array|void>} Result of the consumer.
 */
const safeFetch = async (url, options, consume) => {
  const {
    allowPrivateNetworks = false,
    maxBytes = DEFAULT_MAX_BYTES,
    timeoutMS = DEFAULT_TIMEOUT_MS,
  } = options;

  const agent = createAgent({ allowPrivateNetworks });
  const signal = AbortSignal.timeout(timeoutMS);

  try {
    const response = await fetchWithChecks(url, options, agent, signal);

    if (!response.ok) {
      await response.body?.cancel();
      throw new Error(`HTTP status ${response.status}`);
    }

    const contentLength = Number(response.headers.get('content-length'));
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await response.body?.cancel();
      throw new Error(`Response body exceeds the limit of ${maxBytes} bytes`);
    }

    // A response without body (e.g. 204) is consumed as empty.
    return await consume(response.body ?? [], maxBytes);
  }
  finally {
    agent.destroy().catch(() => {});
  }
};

/**
 * Fetch a URL with SSRF protection and return the body as a Buffer, enforcing the byte cap and timeout.
 * @param {string} url URL to fetch.
 * @param {object} [options] Options.
 * @param {string[]} [options.allowedHosts] Hostnames that may be fetched (also on redirects). Empty means any host.
 * @param {string[]} [options.protocols] Allowed URL protocols, defaults to ["https"].
 * @param {boolean} [options.allowPrivateNetworks] If true, allow private/internal addresses.
 * @param {number} [options.maxBytes] Maximum number of bytes to read from the body.
 * @param {number} [options.timeoutMS] Overall timeout in milliseconds, including reading the body.
 * @param {string} [options.method] HTTP method, defaults to "GET".
 * @param {object} [options.body] Request body.
 * @param {object} [options.headers] Request headers.
 * @returns {Promise<Uint8Array>} The response body (a Buffer).
 */
export const safeFetchBuffer = async (url, options = {}) => {
  return await safeFetch(url, options, readBody);
};

/**
 * Fetch a URL with SSRF protection and stream the body to a file, enforcing the byte cap and timeout.
 * @param {string} url URL to fetch.
 * @param {string} filePath Path of the file to write.
 * @param {object} [options] Options, see safeFetchBuffer.
 * @returns {Promise<void>} Resolves when the body has been written.
 */
export const safeFetchToFile = async (url, filePath, options = {}) => {
  await safeFetch(url, options, (body, maxBytes) => writeBodyToFile(body, filePath, maxBytes));
};
