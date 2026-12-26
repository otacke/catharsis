import { spawn } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';

import { stripAnsi } from './sandbox.js';

/**
 * Get a free TCP port on 127.0.0.1 by briefly binding to port 0.
 * @returns {Promise<number>} The port number.
 */
export const getFreePort = () => {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
};

/**
 * Wait until a TCP port accepts connections, or the timeout expires, or the process exits.
 * @param {number} port Port to probe.
 * @param {number} timeoutMS Maximum time to wait in milliseconds.
 * @param {object} child The server child process; waiting stops early if it exits.
 * @param {function(): string} getOutput Returns the process output so far, for the error message.
 * @returns {Promise<void>} Resolves when the port accepts connections.
 */
const waitForPort = (port, timeoutMS, child, getOutput) => {
  return new Promise((resolve, reject) => {
    const startedAt = Date.now();

    const tryConnect = () => {
      const socket = net.connect(port, '127.0.0.1');
      socket.once('connect', () => {
        socket.end();
        resolve();
      });
      socket.once('error', () => {
        socket.destroy();
        if (Date.now() - startedAt > timeoutMS) {
          reject(new Error(
            `Server did not become ready on port ${port} within ${timeoutMS} ms.\nOutput: ${getOutput()}`,
          ));
          return;
        }
        setTimeout(tryConnect, 50);
      });
    };

    child.once('exit', (code, signal) => {
      reject(new Error(`Server process exited early (code ${code}, signal ${signal}).\nOutput: ${getOutput()}`));
    });

    tryConnect();
  });
};

/**
 * Start commands/server-process.js from a sandbox on a free port and wait until it is ready.
 * The sandbox config is amended with the port and listen address.
 * @param {object} options Options.
 * @param {object} options.sandbox Sandbox from test/helpers/sandbox.js.
 * @param {object} [options.config] Config values merged into the sandbox config (port is set automatically).
 * @param {number} [options.timeoutMS] Maximum time to wait for readiness in milliseconds.
 * @returns {Promise<object>} Server handle: { port, pid, origin, output(), stop() }.
 */
export const startServer = async ({ sandbox, config = {}, timeoutMS = 15000 }) => {
  const port = config.port ?? await getFreePort();

  const configPath = path.join(sandbox.root, '.catharsis-config.json');
  const existingConfig = existsSync(configPath) ? JSON.parse(readFileSync(configPath, 'utf8')) : {};
  writeFileSync(configPath, JSON.stringify({ ...existingConfig, ...config, port, listen: '127.0.0.1' }, null, 2));

  const child = spawn(process.execPath, [path.join(sandbox.root, 'commands', 'server-process.js')], {
    cwd: sandbox.root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, NO_COLOR: '1', NODE_ENV: 'production' },
  });

  /** @type {string[]} Process output, kept for debugging failed readiness. */
  const output = [];
  child.stdout.on('data', (chunk) => {
    output.push(chunk.toString());
  });
  child.stderr.on('data', (chunk) => {
    output.push(chunk.toString());
  });

  await waitForPort(port, timeoutMS, child, () => output.join(''));

  return {
    port,
    pid: child.pid,
    origin: `http://127.0.0.1:${port}`,
    output: () => stripAnsi(output.join('')),

    /**
     * Stop the server with SIGTERM and wait for it to exit.
     * @returns {Promise<void>} Resolves when the process has exited.
     */
    stop() {
      return new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) {
          resolve();
          return;
        }

        child.once('exit', resolve);
        child.kill('SIGTERM');

        // Safety net: force-kill if the server ignores SIGTERM.
        const forceKill = setTimeout(() => {
          child.kill('SIGKILL');
        }, 5000);
        forceKill.unref();
        child.once('exit', () => clearTimeout(forceKill));
      });
    },
  };
};