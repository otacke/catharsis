import http from 'http';

/**
 * Create a fake H5P hub (registry, packages, screenshots) as a local HTTP server on 127.0.0.1 with a free port.
 * Routes are registered per test; every request is recorded for assertions.
 * @returns {Promise<{
 *   port: number,
 *   origin: string,
 *   requests: object[],
 *   route: function(string, string, function): void,
 *   serveJSON: function(string, string, object, object=): void,
 *   serveBuffer: function(string, string, Buffer, object=): void,
 *   redirect: function(string, string, string, number=): void,
 *   close: function(): Promise<void>,
 * }>} Mirror handle.
 */
export const createFakeMirror = async () => {
  /** @type {Map<string, function>} Routes keyed by "METHOD /pathname". */
  const routes = new Map();
  /** @type {object[]} Recorded requests: { method, pathname, search, headers, body }. */
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => {
      chunks.push(chunk);
    });
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, `http://${req.headers.host ?? '127.0.0.1'}`);
      requests.push({ method: req.method, pathname: url.pathname, search: url.search, headers: req.headers, body });

      const handler = routes.get(`${req.method} ${url.pathname}`);
      if (handler) {
        handler(req, res, { body, url });
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
    });
  });

  await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();

  const mirror = {
    port,
    origin: `http://127.0.0.1:${port}`,
    requests,

    /**
     * Register a handler for a method and path. The handler receives (req, res, { body, url }).
     * @param {string} method HTTP method.
     * @param {string} pathname Path, e.g. "/registry".
     * @param {function} handler Request handler.
     */
    route(method, pathname, handler) {
      routes.set(`${method} ${pathname}`, handler);
    },

    /**
     * Serve a JSON body for a method and path.
     * @param {string} method HTTP method.
     * @param {string} pathname Path.
     * @param {object} data Data to serialize.
     * @param {object} [options] Options.
     * @param {number} [options.status] Status code, defaults to 200.
     * @param {object} [options.headers] Extra response headers.
     */
    serveJSON(method, pathname, data, { status = 200, headers = {} } = {}) {
      mirror.route(method, pathname, (req, res) => {
        res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
        res.end(JSON.stringify(data));
      });
    },

    /**
     * Serve a binary body for a method and path, optionally slowly or in chunks (chunked encoding, no Content-Length).
     * @param {string} method HTTP method.
     * @param {string} pathname Path.
     * @param {Buffer} buffer Body.
     * @param {object} [options] Options.
     * @param {string} [options.contentType] Content type, defaults to "application/octet-stream".
     * @param {number} [options.status] Status code, defaults to 200.
     * @param {object} [options.headers] Extra response headers.
     * @param {number} [options.delayMS] Delay before sending the body, for timeout tests.
     * @param {number} [options.chunkSize] Send the body in chunks of this size (chunked transfer encoding).
     */
    serveBuffer(method, pathname, buffer, {
      contentType = 'application/octet-stream',
      status = 200,
      headers = {},
      delayMS = 0,
      chunkSize,
    } = {}) {
      mirror.route(method, pathname, (req, res) => {
        res.writeHead(status, { 'Content-Type': contentType, ...headers });

        const send = () => {
          if (chunkSize !== undefined && chunkSize > 0) {
            for (let offset = 0; offset < buffer.length; offset += chunkSize) {
              res.write(buffer.subarray(offset, offset + chunkSize));
            }
            res.end();
            return;
          }
          res.end(buffer);
        };

        if (delayMS > 0) {
          setTimeout(send, delayMS);
          return;
        }
        send();
      });
    },

    /**
     * Answer a method and path with a redirect.
     * @param {string} method HTTP method.
     * @param {string} pathname Path.
     * @param {string} location Location header value.
     * @param {number} [status] Status code, defaults to 302.
     */
    redirect(method, pathname, location, status = 302) {
      mirror.route(method, pathname, (req, res) => {
        res.writeHead(status, { Location: location });
        res.end();
      });
    },

    /**
     * Close the server and release its port.
     * @returns {Promise<void>} Resolves when the server is closed.
     */
    close() {
      return new Promise((resolve) => {
        server.closeAllConnections();
        server.close(resolve);
      });
    },
  };

  return mirror;
};