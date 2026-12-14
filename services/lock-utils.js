import crypto from 'crypto';
import { closeSync, linkSync, openSync, readFileSync, unlinkSync, writeSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** @constant {string} PROJECT_ROOT Absolute path of the project root. */
const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** @constant {string} ASSETS_LOCK Name of the lock that guards everything that modifies assets. */
export const ASSETS_LOCK = 'assets';

/** @constant {number} LOCK_FILE_PERMISSIONS File permissions for lock files. */
const LOCK_FILE_PERMISSIONS = 0o644; // rw-r--r--

/** @constant {number} MAX_ACQUIRE_ATTEMPTS Attempts to acquire a lock (second one only after removing a stale lock). */
const MAX_ACQUIRE_ATTEMPTS = 2;

/** @constant {Set<string>} heldLocks Names of locks held by this process. */
const heldLocks = new Set();

/**
 * Get the absolute path of a lock file.
 * @param {string} name Name of the lock.
 * @returns {string} Absolute path of the lock file.
 */
export const getLockPath = (name) => {
  return path.join(PROJECT_ROOT, `.${name}.lock`);
};

/**
 * Read the process id from a lock file.
 * @param {string} lockPath Path of the lock file.
 * @returns {number|null} Process id or null if the file is missing or invalid.
 */
const readLockPid = (lockPath) => {
  try {
    const pid = Number.parseInt(readFileSync(lockPath, 'utf8').trim(), 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  }
  catch (error) {
    return null;
  }
};

/**
 * Check whether a process is running.
 * @param {number} pid Process id.
 * @returns {boolean} True if the process is running.
 */
const isProcessAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  }
  catch (error) {
    // EPERM: process exists, but belongs to another user.
    return error.code === 'EPERM';
  }
};

/**
 * Create the lock file atomically.
 * @param {string} lockPath Path of the lock file.
 * @returns {boolean} True if the lock file was created, false if it already exists.
 */
const createLockFile = (lockPath) => {
  // Write PID to temp file, then hard link it: lock always holds a complete PID, and link fails if it exists.
  const tempPath = `${lockPath}.${process.pid}.${crypto.randomUUID()}.tmp`;

  const fd = openSync(tempPath, 'wx', LOCK_FILE_PERMISSIONS);
  try {
    writeSync(fd, `${process.pid}\n`);
  }
  finally {
    closeSync(fd);
  }

  try {
    linkSync(tempPath, lockPath);
    return true;
  }
  catch (error) {
    if (error.code === 'EEXIST') {
      return false;
    }
    throw error;
  }
  finally {
    unlinkSync(tempPath);
  }
};

/**
 * Acquire a lock (not reentrant). A stale lock of a process that is gone is taken over.
 * @param {string} name Name of the lock.
 * @returns {{ acquired: boolean, pid?: number, lockPath: string }} Result, with PID of the holder if not acquired.
 */
export const acquireLock = (name) => {
  const lockPath = getLockPath(name);

  if (heldLocks.has(name)) {
    return { acquired: false, pid: process.pid, lockPath };
  }

  for (let attempt = 0; attempt < MAX_ACQUIRE_ATTEMPTS; attempt++) {
    if (createLockFile(lockPath)) {
      heldLocks.add(name);
      return { acquired: true, lockPath };
    }

    const pid = readLockPid(lockPath);
    if (pid !== null && (pid === process.pid || isProcessAlive(pid))) {
      return { acquired: false, pid, lockPath };
    }

    // Stale lock: holder is gone. Re-check right before removing to keep the window for races small.
    if (readLockPid(lockPath) !== pid) {
      continue;
    }

    try {
      unlinkSync(lockPath);
    }
    catch (error) {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    }
  }

  const pid = readLockPid(lockPath) ?? undefined;
  return { acquired: false, pid, lockPath };
};

/**
 * Release a lock if it is held by this process.
 * @param {string} name Name of the lock.
 */
export const releaseLock = (name) => {
  if (!heldLocks.has(name)) {
    return;
  }

  heldLocks.delete(name);

  const lockPath = getLockPath(name);
  if (readLockPid(lockPath) !== process.pid) {
    return;
  }

  try {
    unlinkSync(lockPath);
  }
  catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }
};

/**
 * Release all locks held by this process.
 */
export const releaseAllLocks = () => {
  [...heldLocks].forEach((name) => releaseLock(name));
};

/**
 * Run a function while holding a lock.
 * @param {string} name Name of the lock.
 * @param {function} callback Function to run. May be async.
 * @returns {Promise<{ acquired: boolean, result?: unknown, pid?: number, lockPath: string }>} Result.
 */
export const withLock = async (name, callback) => {
  const lock = acquireLock(name);
  if (!lock.acquired) {
    return lock;
  }

  try {
    const result = await callback();
    return { acquired: true, result, lockPath: lock.lockPath };
  }
  finally {
    releaseLock(name);
  }
};

/**
 * Create a message for a lock that could not be acquired.
 * @param {{ pid?: number, lockPath: string }} lock Lock result.
 * @returns {string} Message.
 */
export const getLockedMessage = (lock) => {
  const holder = lock.pid ? ` by process ${lock.pid}` : '';
  return `Assets are locked${holder} (another update, mirror or library operation is running). ` +
    `If you are sure that no such operation is running, remove "${lock.lockPath}".`;
};
