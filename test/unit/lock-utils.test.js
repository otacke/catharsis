import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'fs';
import path from 'path';
import { after, beforeEach, describe, it } from 'node:test';

import {
  acquireLock,
  getLockPath,
  getLockedMessage,
  releaseAllLocks,
  releaseLock,
  withLock,
} from '../../services/lock-utils.js';

describe('services/lock-utils', () => {

  const lockName = 'test-lock';
  const lockPath = getLockPath(lockName);

  beforeEach(() => {
    // Start every test without a lock file.
    rmSync(lockPath, { force: true });
  });

  after(() => {
    releaseAllLocks();
    rmSync(lockPath, { force: true });
  });

  describe('acquireLock / releaseLock', () => {
    it('creates the lock file with the process id', () => {
      const lock = acquireLock(lockName);
      assert.equal(lock.acquired, true);
      assert.equal(lock.lockPath, lockPath);
      assert.equal(readFileSync(lockPath, 'utf8').trim(), String(process.pid));
      releaseLock(lockName);
    });

    it('removes the lock file on release', () => {
      acquireLock(lockName);
      releaseLock(lockName);
      assert.equal(existsSync(lockPath), false);
    });

    it('is not reentrant: the same process cannot acquire it twice', () => {
      acquireLock(lockName);
      const second = acquireLock(lockName);
      assert.equal(second.acquired, false);
      assert.equal(second.pid, process.pid);
      releaseLock(lockName);
    });

    it('releaseLock is a no-op when the lock is not held', () => {
      // Must not throw and must not create a file.
      releaseLock(lockName);
      assert.equal(existsSync(lockPath), false);
    });
  });

  describe('stale locks', () => {
    it('takes over a lock of a process that is gone', () => {
      // A PID that is almost certainly not running: a very high, unused one.
      const deadPid = 999999;
      writeFileSync(lockPath, `${deadPid}\n`);

      const lock = acquireLock(lockName);
      assert.equal(lock.acquired, true);
      assert.equal(readFileSync(lockPath, 'utf8').trim(), String(process.pid));
      releaseLock(lockName);
    });

    it('does not take over a lock of a live process', () => {
      // The test runner process itself is alive.
      writeFileSync(lockPath, `${process.pid}\n`);

      const lock = acquireLock(lockName);
      assert.equal(lock.acquired, false);
      assert.equal(lock.pid, process.pid);

      // The live lock must survive.
      assert.equal(readFileSync(lockPath, 'utf8').trim(), String(process.pid));
      rmSync(lockPath, { force: true });
    });
  });

  describe('withLock', () => {
    it('runs the callback while holding the lock and releases afterwards', async () => {
      const result = await withLock(lockName, () => {
        // The lock file exists and holds this process's PID while the callback runs.
        assert.equal(existsSync(lockPath), true);
        assert.equal(readFileSync(lockPath, 'utf8').trim(), String(process.pid));
        return 'done';
      });

      assert.equal(result.acquired, true);
      assert.equal(result.result, 'done');
      assert.equal(existsSync(lockPath), false);
    });

    it('releases the lock even when the callback throws', async () => {
      await assert.rejects(
        withLock(lockName, () => {
          throw new Error('callback failed');
        }),
        /callback failed/,
      );
      assert.equal(existsSync(lockPath), false);
    });

    it('does not run the callback when the lock is held by another process', async () => {
      writeFileSync(lockPath, '999999\n');
      // Replace with a live foreign PID: use a spawned sleep process.
      const { spawn } = await import('child_process');
      const sleeper = spawn('sleep', ['30']);
      try {
        writeFileSync(lockPath, `${sleeper.pid}\n`);

        let callbackRan = false;
        const result = await withLock(lockName, () => {
          callbackRan = true;
        });

        assert.equal(callbackRan, false);
        assert.equal(result.acquired, false);
        assert.equal(result.pid, sleeper.pid);
      }
      finally {
        sleeper.kill();
        rmSync(lockPath, { force: true });
      }
    });
  });

  describe('getLockedMessage', () => {
    it('mentions the holder PID when known', () => {
      const message = getLockedMessage({ pid: 4242, lockPath });
      assert.match(message, /process 4242/);
      assert.match(message, new RegExp(lockPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    });

    it('works without a holder PID', () => {
      const message = getLockedMessage({ lockPath });
      assert.match(message, /Assets are locked/);
      assert.doesNotMatch(message, /process/);
    });
  });
});