import assert from 'node:assert/strict';
import { spawn } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import net from 'net';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { createSandbox } from '../helpers/sandbox.js';
import { startServer } from '../helpers/server.js';

/** @constant {object} MIRROR Mirror that is never due during a test run. */
const MIRROR = { url: 'https://mirror.invalid/content-types', cron: '0 0 1 1 *' };

/**
 * Run server-process.js in a sandbox until it exits. It is killed if it does not exit in time.
 * @param {object} sandbox Sandbox handle.
 * @returns {Promise<{ code: number|null, output: string }>} Exit code (null if killed) and output.
 */
const runServerProcess = (sandbox) => {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(sandbox.root, 'commands/server-process.js')], {
      cwd: sandbox.root,
      env: { ...process.env, NO_COLOR: '1' },
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 10000);

    let output = '';
    child.stdout.on('data', (chunk) => {
      output += chunk;
    });
    child.stderr.on('data', (chunk) => {
      output += chunk;
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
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

describe('server start CLI', () => {

  describe('port in use', () => {
    let blocker;
    let port;

    before(async () => {
      blocker = net.createServer();
      await new Promise((resolve) => blocker.listen(0, '127.0.0.1', resolve));
      port = blocker.address().port;
    });

    after(() => {
      blocker.close();
    });

    [['without mirrors', []], ['with mirrors', [MIRROR]]].forEach(([name, mirrors]) => {
      it(`ends the server process ${name}`, async () => {
        const sandbox = createSandbox({ config: { port, listen: '127.0.0.1', mirrors } });
        try {
          const { code, output } = await runServerProcess(sandbox);
          assert.equal(code, 1);
          assert.match(output, new RegExp(`Unable to listen on 127\\.0\\.0\\.1, port ${port}: .*EADDRINUSE`));
          assert.doesNotMatch(output, /Scheduling mirroring/);
          assert.ok(!existsSync(path.join(sandbox.root, '.server.pid')), 'no PID file should be written');
        }
        finally {
          sandbox.cleanup();
        }
      });
    });

    it('reports a failed attached start with the reason', async () => {
      const sandbox = createSandbox({ config: { port, listen: '127.0.0.1', mirrors: [MIRROR] } });
      try {
        const result = await sandbox.run(['server', 'start', 'attached']);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /EADDRINUSE/);
        assert.match(result.stderr, /Error: H5P Content Type Hub Server failed to start \(exit code 1\)\./);
        assert.doesNotMatch(result.stdout, /is running/);
      }
      finally {
        sandbox.cleanup();
      }
    });

    it('reports a failed detached start and how to see the reason', async () => {
      const sandbox = createSandbox({ config: { port, listen: '127.0.0.1', detached: true } });
      try {
        const result = await sandbox.run(['server', 'start', 'detached']);
        assert.equal(result.code, 1);
        assert.match(result.stderr, /Error: H5P Content Type Hub Server failed to start \(exit code 1\)\./);
        assert.match(result.stderr, /server start attached/);
        assert.doesNotMatch(result.stdout, /is running/);
      }
      finally {
        sandbox.cleanup();
      }
    });
  });

  describe('second server process', () => {
    it('keeps the PID file of the running server, which can still be stopped', async () => {
      const sandbox = createSandbox();
      const server = await startServer({ sandbox });
      try {
        const pidFile = path.join(sandbox.root, '.server.pid');
        assert.equal(readFileSync(pidFile, 'utf8'), `${server.pid}`);

        const second = await runServerProcess(sandbox);
        assert.equal(second.code, 1);
        assert.equal(readFileSync(pidFile, 'utf8'), `${server.pid}`);

        const result = await sandbox.run(['server', 'stop']);
        assert.match(result.stdout, new RegExp(`Stop signal sent .*PID: ${server.pid}`));
        assert.ok(!isProcessAlive(server.pid), 'the first server should be gone');
        assert.ok(!existsSync(pidFile), 'the PID file should be removed');
      }
      finally {
        await server.stop();
        sandbox.cleanup();
      }
    });
  });

  describe('server that does not listen', () => {
    it('prints a warning with the PID and leaves the process running', async () => {
      const sandbox = createSandbox({ config: { detached: true } });
      writeFileSync(path.join(sandbox.root, 'commands/server-process.js'), 'setInterval(() => {}, 1000);\n');

      let pid;
      try {
        const result = await sandbox.run(['server', 'start', 'detached']);
        pid = Number(result.stderr.match(/Could not confirm .* Please check PID (\d+)\./)?.[1]);
        assert.ok(pid > 0, `the warning should name the PID, got: ${result.stderr}`);
        assert.equal(result.code, 0);
        assert.doesNotMatch(result.stdout, /is running/);
        assert.ok(isProcessAlive(pid), 'the process should be left running');
      }
      finally {
        if (pid > 0) {
          process.kill(pid, 'SIGKILL');
        }
        sandbox.cleanup();
      }
    });
  });
});
