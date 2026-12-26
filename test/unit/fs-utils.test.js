import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import os from 'os';
import path from 'path';
import { after, before, describe, it } from 'node:test';

import { assertPathInside, readPidFile, removePidFile, writeFileAtomic } from '../../services/fs-utils.js';

describe('services/fs-utils', () => {

  describe('PID files', () => {
    let dir;
    let pidFile;

    before(() => {
      dir = mkdtempSync(path.join(os.tmpdir(), 'catharsis-pid-'));
      pidFile = path.join(dir, '.server.pid');
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('removes a PID file that holds the given PID', () => {
      writeFileSync(pidFile, '1234\n');
      assert.equal(readPidFile(pidFile), 1234);
      assert.equal(removePidFile(pidFile, 1234), true);
      assert.ok(!existsSync(pidFile));
    });

    it('keeps a PID file that holds another PID', () => {
      writeFileSync(pidFile, '1234');
      assert.equal(removePidFile(pidFile, 123), false);
      assert.equal(readFileSync(pidFile, 'utf8'), '1234');
    });

    it('keeps an invalid PID file', () => {
      ['', 'abc', '12abc', '0', '-5'].forEach((content) => {
        writeFileSync(pidFile, content);
        assert.equal(readPidFile(pidFile), null);
        assert.equal(removePidFile(pidFile, 12), false);
        assert.ok(existsSync(pidFile));
      });
    });

    it('copes with a missing PID file', () => {
      const missing = path.join(dir, 'missing.pid');
      assert.equal(readPidFile(missing), null);
      assert.equal(removePidFile(missing, 1234), false);
    });
  });

  describe('assertPathInside', () => {
    const base = '/srv/assets';

    it('accepts paths inside the base directory', () => {
      assert.equal(assertPathInside(base, '/srv/assets/libraries/foo'), '/srv/assets/libraries/foo');
    });

    it('rejects relative target paths', () => {
      // Relative targets are rejected outright so callers must resolve them
      // explicitly instead of relying on the process cwd.
      assert.throws(() => assertPathInside(base, 'relative/file'), /must be absolute/);
      assert.throws(() => assertPathInside(base, './file'), /must be absolute/);
    });

    it('rejects the base directory itself by default', () => {
      assert.throws(() => assertPathInside(base, base), /is outside of/);
    });

    it('accepts the base directory itself with allowBase', () => {
      assert.equal(assertPathInside(base, base, { allowBase: true }), base);
    });

    it('rejects traversal outside the base directory', () => {
      assert.throws(() => assertPathInside(base, '/srv/assets/../secrets'), /is outside of/);
      assert.throws(() => assertPathInside(base, '/srv/other'), /is outside of/);
    });

    it('rejects a sibling directory whose name starts with the base name', () => {
      // /srv/assets-backup must not pass just because it starts with "/srv/assets".
      assert.throws(() => assertPathInside(base, '/srv/assets-backup/file'), /is outside of/);
    });
  });

  describe('writeFileAtomic', () => {
    let dir;

    before(() => {
      dir = path.join(os.tmpdir(), `catharsis-fs-utils-${process.pid}`);
      mkdirSync(dir, { recursive: true });
    });

    after(() => {
      rmSync(dir, { recursive: true, force: true });
    });

    it('writes the file content', () => {
      const filePath = path.join(dir, 'test.json');
      writeFileAtomic(filePath, '{"a":1}');
      assert.equal(readFileSync(filePath, 'utf8'), '{"a":1}');
    });

    it('applies the exact file mode', () => {
      const filePath = path.join(dir, 'private.txt');
      writeFileAtomic(filePath, 'secret', 0o600);
      const mode = statSync(filePath).mode & 0o777;
      assert.equal(mode, 0o600);
    });

    it('leaves no temp files behind', () => {
      const filePath = path.join(dir, 'atomic.txt');
      writeFileAtomic(filePath, 'data');
      const files = readdirSync(dir).filter((file) => file.includes('.tmp-'));
      assert.deepEqual(files, []);
    });

    it('replaces an existing file', () => {
      const filePath = path.join(dir, 'replace.txt');
      writeFileAtomic(filePath, 'first');
      writeFileAtomic(filePath, 'second');
      assert.equal(readFileSync(filePath, 'utf8'), 'second');
    });

    it('writes binary data', () => {
      const filePath = path.join(dir, 'binary.bin');
      const data = Buffer.from([0x00, 0xff, 0x10]);
      writeFileAtomic(filePath, data);
      assert.deepEqual(readFileSync(filePath), data);
    });
  });
});