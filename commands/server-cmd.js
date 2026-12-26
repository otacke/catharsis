import { spawn } from 'child_process';
import { existsSync, readFileSync, unlinkSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import { cleanUpTempFiles, readPidFile, removePidFile } from '../services/fs-utils.js';
import { loadConfig } from '../services/utils.js';

/** @constant {number} KILL_TIMEOUT_MS Timeout for killing the process in ms. */
const KILL_TIMEOUT_MS = 2000;

/** @constant {number} START_TIMEOUT_MS Maximum time to wait for the server to listen in ms. */
const START_TIMEOUT_MS = 10000;

/** @constant {number} START_POLL_INTERVAL_MS Interval for checking whether the server listens in ms. */
const START_POLL_INTERVAL_MS = 50;

/** @constant {string} SERVER_PROCESS_SCRIPT Name of the server process script, used to verify a PID belongs to it. */
const SERVER_PROCESS_SCRIPT = 'server-process.js';

export default class ServerCmd {

  /**
   * @class
   */
  constructor() {
    this.config = loadConfig();
  }

  /**
   * Check whether a PID belongs to a running Catharsis server process.
   * On Linux this reads /proc/<pid>/cmdline; elsewhere it falls back to a plain existence check.
   * @param {number} pid Process id to check.
   * @returns {boolean} True if the process exists and (on Linux) is a Catharsis server process.
   */
  isServerProcess(pid) {
    try {
      process.kill(pid, 0);
    }
    catch (error) {
      return false;
    }

    const cmdlinePath = `/proc/${pid}/cmdline`;
    if (!existsSync(cmdlinePath)) {
      return true;
    }

    try {
      return readFileSync(cmdlinePath, 'utf8').includes(SERVER_PROCESS_SCRIPT);
    }
    catch (error) {
      // The process may have exited between the check and the read; treat it as gone.
      return false;
    }
  }

  /**
   * Wait until the server process listens (it then writes its PID file), ends, or the timeout expires.
   * @param {object} child Server child process.
   * @returns {Promise<{ state: 'ready'|'ended'|'timeout', reason?: string }>} Outcome, with the reason if it ended.
   */
  waitForStart(child) {
    return new Promise((resolve) => {
      const startedAt = Date.now();
      let timer;

      const settle = (outcome) => {
        clearInterval(timer);
        child.off('exit', onExit);
        resolve(outcome);
      };
      const onExit = (code, signal) => {
        settle({ state: 'ended', reason: signal ? `signal ${signal}` : `exit code ${code}` });
      };

      child.once('exit', onExit);
      child.once('error', (error) => settle({ state: 'ended', reason: error.message }));

      timer = setInterval(() => {
        if (readPidFile(this.config.pidFile) === child.pid) {
          settle({ state: 'ready' });
        }
        else if (Date.now() - startedAt >= START_TIMEOUT_MS) {
          settle({ state: 'timeout' });
        }
      }, START_POLL_INTERVAL_MS);
    });
  }

  /**
   * Start the server and report whether it is listening.
   * @param {boolean} [detached] If true, start the server in detached mode.
   * @returns {Promise<void>} Resolves when the outcome of the start has been reported.
   */
  async start(detached = true) {
    if (existsSync(this.config.pidFile)) {
      const pid = parseInt(readFileSync(this.config.pidFile, 'utf8'), 10);
      if (this.isServerProcess(pid)) {
        console.log(chalk.yellow(`H5P Content Type Hub Server is already running with PID: ${pid}`));
        return;
      }
      unlinkSync(this.config.pidFile);
    }

    const dirname = path.dirname(fileURLToPath(import.meta.url));
    const serverScript = path.join(dirname, 'server-process.js');

    const spawnOptions = {
      cwd: path.join(dirname, '..'),
      stdio: this.config.detached ? 'ignore' : 'inherit',
      detached: this.config.detached,
      // Default to production so Express never sends stack traces to clients.
      env: { ...process.env, NODE_ENV: process.env.NODE_ENV ?? 'production' },
    };

    const child = spawn(process.execPath, [serverScript], spawnOptions);

    const runDetached = detached ?? this.config.detached;

    const { state, reason } = await this.waitForStart(child);

    if (state === 'ended') {
      console.error(chalk.red(`Error: H5P Content Type Hub Server failed to start (${reason}).`));
      if (this.config.detached) {
        // The output of the server process was discarded, see stdio above.
        console.error(chalk.red('Set "detached" to false and use \'server start attached\' to see the reason.'));
      }
      process.exitCode = 1;
      return;
    }

    // If in detached mode, unref the child process to allow parent to exit
    if (runDetached) {
      child.unref();
    }
    else {
      child.on('exit', (code, signal) => {
        console.log(chalk.yellow(`H5P Content Type Hub Server process exited with code ${code} and signal ${signal}`));

        // The server may still have failed to listen after the timeout.
        if (state === 'timeout' && code !== 0) {
          process.exitCode = 1;
        }

        // Clean up PID file when the server exits
        removePidFile(this.config.pidFile, child.pid);
      });
    }

    if (state === 'timeout') {
      console.warn(chalk.yellow(
        `Warning: Could not confirm that the H5P Content Type Hub Server started. Please check PID ${child.pid}.`,
      ));
      return;
    }

    console.log(chalk.blue(
      [
        'H5P Content Type Hub Server is running on',
        `http://${this.config.domain ?? this.config.hostname}:${this.config.port} with PID ${child.pid}`,
      ].join(' '),
    ));

    if (runDetached) {
      console.log(chalk.blue('Use \'node catharsis.js server stop\' to stop the server.'));
    }
    else {
      console.log(chalk.blue('Press Ctrl+C to stop the server.'));
    }
  }

  /**
   * Stop the server.
   */
  stop() {
    if (!existsSync(this.config.pidFile)) {
      console.log(chalk.blue('H5P Content Type Hub Server is not running.'));
      return;
    }

    const pid = parseInt(readFileSync(this.config.pidFile, 'utf8'), 10);

    if (!this.isServerProcess(pid)) {
      console.log(chalk.yellow(`No Catharsis server process found with PID: ${pid}. Cleaning up.`));
      unlinkSync(this.config.pidFile);
      return;
    }

    try {
      // Send SIGTERM signal to the process
      process.kill(pid, 'SIGTERM');
      console.log(chalk.blue(`Stop signal sent to H5P Content Type Hub Server (PID: ${pid}).`));

      setTimeout(() => {
        try {
          process.kill(pid, 0);
          console.error(chalk.red('Server did not stop gracefully. Force killing...'));
          process.kill(pid, 'SIGKILL');
        }
        catch (error) {
          // Process doesn't exist anymore, which means it stopped successfully
        }

        if (existsSync(this.config.pidFile)) {
          unlinkSync(this.config.pidFile);
        }

        // Clean up temporary files only after the server has stopped, so a running import is not broken.
        cleanUpTempFiles();
      }, KILL_TIMEOUT_MS);
    }
    catch (error) {
      console.log(chalk.yellow(`No process found with PID: ${pid}. Cleaning up.`));
      unlinkSync(this.config.pidFile);
    }
  }
}
