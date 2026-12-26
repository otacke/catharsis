import { spawn } from 'child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

/** @constant {string} REPO_ROOT Absolute path of the Catharsis repository root. */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** @constant {string[]} COPIED_FILES Files copied into every sandbox. */
const COPIED_FILES = ['catharsis.js', 'package.json'];

/** @constant {string[]} COPIED_DIRS Directories copied into every sandbox. */
const COPIED_DIRS = ['commands', 'models', 'services', 'schemas'];

/** @constant {string[]} ASSET_FOLDERS Asset folders created in every sandbox. */
const ASSET_FOLDERS = ['assets', 'assets/libraries', 'assets/exports', 'assets/temp', 'assets/files'];

/** @constant {number} DEFAULT_TIMEOUT_MS Default timeout for a CLI run in milliseconds. */
const DEFAULT_TIMEOUT_MS = 30000;

/** @constant {RegExp} REGEXP_ANSI ANSI escape sequences (colors and cursor movement). */
const REGEXP_ANSI = /\x1b\[[0-9;]*[A-Za-z]/g;

/**
 * Remove ANSI escape sequences from text, so assertions work with and without colors.
 * @param {string} text Text to clean.
 * @returns {string} Text without ANSI escape sequences.
 */
export const stripAnsi = (text) => {
  return text.replace(REGEXP_ANSI, '');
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

/**
 * Create an isolated sandbox: a temporary project root with a copy of the Catharsis code, a symlinked
 * node_modules, an optional .catharsis-config.json and the asset folders. Tests must never touch the real
 * assets/ or config; everything resolves against the sandbox root.
 * @param {object} [options] Options.
 * @param {object} [options.config] Configuration written to .catharsis-config.json; omit for no config file.
 * @returns {{
 *   root: string,
 *   run: function(string[]=, object=): Promise<{ code: number|null, stdout: string, stderr: string }>,
 *   importFromSandbox: function(string): Promise<object>,
 *   cleanup: function(): void,
 * }} Sandbox handle.
 */
export const createSandbox = ({ config } = {}) => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'catharsis-test-'));
  const childPids = new Set();

  COPIED_FILES.forEach((file) => {
    cpSync(path.join(REPO_ROOT, file), path.join(root, file));
  });
  COPIED_DIRS.forEach((dir) => {
    cpSync(path.join(REPO_ROOT, dir), path.join(root, dir), { recursive: true });
  });
  symlinkSync(path.join(REPO_ROOT, 'node_modules'), path.join(root, 'node_modules'), 'dir');

  if (config !== undefined) {
    writeFileSync(path.join(root, '.catharsis-config.json'), JSON.stringify(config, null, 2));
  }

  ASSET_FOLDERS.forEach((folder) => {
    mkdirSync(path.join(root, folder), { recursive: true });
  });

  /**
   * Run the CLI in the sandbox and wait for it to finish.
   * @param {string[]} [args] CLI arguments, e.g. ["libraries", "list"].
   * @param {object} [options] Options.
   * @param {number} [options.timeoutMS] Timeout in milliseconds; the child is killed when it expires.
   * @param {object} [options.env] Extra environment variables for the child process.
   * @returns {Promise<{ code: number|null, stdout: string, stderr: string }>} Exit code and stripped output.
   */
  const run = (args = [], { timeoutMS = DEFAULT_TIMEOUT_MS, env = {} } = {}) => {
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['catharsis.js', ...args], {
        cwd: root,
        env: { ...process.env, NO_COLOR: '1', ...env },
      });
      childPids.add(child.pid);

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk) => {
        stderr += chunk;
      });

      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        reject(new Error(
          `CLI run timed out after ${timeoutMS} ms: node catharsis.js ${args.join(' ')}\n` +
          `stdout: ${stripAnsi(stdout)}\nstderr: ${stripAnsi(stderr)}`,
        ));
      }, timeoutMS);

      child.on('error', (error) => {
        clearTimeout(timer);
        childPids.delete(child.pid);
        reject(error);
      });
      child.on('close', (code) => {
        clearTimeout(timer);
        childPids.delete(child.pid);
        resolve({ code, stdout: stripAnsi(stdout), stderr: stripAnsi(stderr) });
      });
    });
  };

  /**
   * Import a module from the sandbox in-process, so it reads the sandbox config and assets, not the developer's.
   * @param {string} relPath Module path relative to the sandbox root, e.g. "models/manifest.js".
   * @returns {Promise<object>} The imported module.
   */
  const importFromSandbox = (relPath) => {
    return import(pathToFileURL(path.join(root, relPath)).href);
  };

  /**
   * Remove the sandbox and kill any process it started (CLI children and the server PID file).
   */
  const cleanup = () => {
    // A detached server writes its PID to the PID file; kill it so no process is left behind.
    const pidFile = config?.pidFile ? path.resolve(root, config.pidFile) : path.join(root, '.server.pid');
    try {
      const pid = Number.parseInt(readFileSync(pidFile, 'utf8').trim(), 10);
      if (Number.isInteger(pid) && pid > 0 && isProcessAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    }
    catch {
      // No PID file: nothing to kill.
    }

    childPids.forEach((pid) => {
      if (isProcessAlive(pid)) {
        process.kill(pid, 'SIGKILL');
      }
    });
    childPids.clear();

    rmSync(root, { recursive: true, force: true });
  };

  return { root, run, importFromSandbox, cleanup };
};