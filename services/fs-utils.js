import crypto from 'crypto';
import {
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { FILE_MODE_DEFAULT } from './constants.js';


/**
 * Write a file atomically, so readers never see a partially written file.
 * @param {string} filePath Path of the file to write.
 * @param {string|Uint8Array} data Data to write.
 * @param {number} [mode] Exact file mode. If not set, the default mode minus umask is used.
 */
export const writeFileAtomic = (filePath, data, mode) => {
  // Temp file in same directory (same file system), fsync, then rename over the target, which is atomic.
  const tempPath = `${filePath}.tmp-${crypto.randomUUID()}`;

  let fd;
  try {
    fd = openSync(tempPath, 'wx', mode ?? FILE_MODE_DEFAULT);
    if (mode !== undefined) {
      fchmodSync(fd, mode);
    }

    const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
    let offset = 0;
    while (offset < buffer.length) {
      offset += writeSync(fd, buffer, offset, buffer.length - offset);
    }

    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;

    renameSync(tempPath, filePath);
  }
  catch (error) {
    if (fd !== undefined) {
      closeSync(fd);
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
};

/**
 * Assert that a resolved target path lies inside a base directory. Does not follow symlinks.
 * @param {string} basePath Base directory.
 * @param {string} targetPath Path to check. Must be absolute; relative paths are rejected so
 *   callers resolve them explicitly instead of relying on the process cwd.
 * @param {object} [options] Options.
 * @param {boolean} [options.allowBase] If true, the base directory itself is accepted as well.
 * @returns {string} The resolved target path.
 * @throws {Error} If the target is relative or outside the base directory.
 */
export const assertPathInside = (basePath, targetPath, { allowBase = false } = {}) => {
  if (!path.isAbsolute(targetPath)) {
    throw new Error(`Path "${targetPath}" must be absolute`);
  }
  const resolvedBase = path.resolve(basePath);
  const resolvedTarget = path.resolve(targetPath);

  const isInside = resolvedTarget.startsWith(`${resolvedBase}${path.sep}`);
  if (!isInside && !(allowBase && resolvedTarget === resolvedBase)) {
    throw new Error(`Path "${targetPath}" is outside of "${basePath}"`);
  }

  return resolvedTarget;
};

/**
 * Read the process id from a PID file.
 * @param {string} filePath Path of the PID file.
 * @returns {number|null} Process id, or null if the file is missing or does not hold a process id.
 */
export const readPidFile = (filePath) => {
  try {
    const content = readFileSync(filePath, 'utf8').trim();
    return /^[1-9][0-9]*$/.test(content) ? Number(content) : null;
  }
  catch {
    return null;
  }
};

/**
 * Remove a PID file, but only if it holds the given process id, so the file of another server is kept.
 * @param {string} filePath Path of the PID file.
 * @param {number} pid Process id that the file must hold.
 * @returns {boolean} True if the file was removed.
 */
export const removePidFile = (filePath, pid) => {
  if (readPidFile(filePath) !== pid) {
    return false;
  }

  rmSync(filePath, { force: true });
  return true;
};

/**
 * Clean up temporary files
 */
export const cleanUpTempFiles = () => {
  try {
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    clearDirectorySync(path.join(dirname, '..', 'assets', 'temp'));
  }
  catch (error) {
    console.error('Error cleaning up temporary files:', error);
  }
};

/**
 * Recursively remove a directory and its contents.
 * @param {string} dirPath The path to the directory to remove.
 */
export const removeDirectorySync = (dirPath) => {
  if (!existsSync(dirPath)) {
    return;
  }

  const items = readdirSync(dirPath);

  items.forEach((item) => {
    const itemPath = path.join(dirPath, item);
    const stats = lstatSync(itemPath);

    if (stats.isDirectory()) {
      removeDirectorySync(itemPath);
    }
    else {
      unlinkSync(itemPath);
    }
  });

  rmdirSync(dirPath);
};

/**
 * Remove all files and directories within a specified directory synchronously.
 * @param {string} dirPath The path to the directory to clear.
 */
export const clearDirectorySync = (dirPath) => {
  try {
    if (!existsSync(dirPath)) {
      return;
    }

    // Modern approach - much safer and handles edge cases
    rmSync(dirPath, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });

    // Recreate the empty directory
    mkdirSync(dirPath, { recursive: true });
  }
  catch (error) {
    console.error(`Error clearing directory ${dirPath}:`, error);
  }
};
