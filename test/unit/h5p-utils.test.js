import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  decomposeLibraryFileName,
  decomposeUberName,
  findH5PDependenciesInSemantics,
  getJsonDepth,
  isAllowedByPolicy,
  isValidLibraryFileName,
  isValidLibraryFolderName,
  isValidMachineName,
  matchesLibrary,
  matchesNamePattern,
} from '../../services/h5p-utils.js';

describe('services/h5p-utils', () => {

  describe('isValidMachineName', () => {
    it('accepts safe machine names', () => {
      ['H5P.Main', 'H5P.Main-Sidebar', 'H5P.CoursePresentation', 'foo_bar', 'a1.b2-c3'].forEach((name) => {
        assert.equal(isValidMachineName(name), true, `${name} should be valid`);
      });
    });

    it('rejects unsafe machine names', () => {
      const invalid = ['', '.', '..', 'a..b', '.hidden', 'trailing.', 'with space', 'with/slash', 'with\\backslash'];
      invalid.forEach((name) => {
        assert.equal(isValidMachineName(name), false, `${JSON.stringify(name)} should be invalid`);
      });
      [null, 42].forEach((name) => {
        assert.equal(isValidMachineName(name), false);
      });
    });

    it('rejects machine names longer than the maximum length', () => {
      assert.equal(isValidMachineName('a'.repeat(256)), false);
      assert.equal(isValidMachineName('a'.repeat(255)), true);
    });
  });

  describe('isValidLibraryFolderName', () => {
    it('accepts folder names in the form <machineName>-<major>.<minor>', () => {
      ['H5P.Main-1.0', 'H5P.Main-10.20', 'foo-0.1'].forEach((name) => {
        assert.equal(isValidLibraryFolderName(name), true, `${name} should be valid`);
      });
    });

    it('rejects folder names that are not <machineName>-<major>.<minor>', () => {
      ['H5P.Main', 'H5P.Main-1', 'H5P.Main-1.0.0', 'H5P.Main-x.y', '', null].forEach((name) => {
        assert.equal(isValidLibraryFolderName(name), false, `${JSON.stringify(name)} should be invalid`);
      });
    });
  });

  describe('isValidLibraryFileName', () => {
    it('accepts library file names', () => {
      ['H5P.Main-1.0.h5p', 'H5P.Main-1.0.0.h5p', 'H5P.Main-1.0.H5P'].forEach((name) => {
        assert.equal(isValidLibraryFileName(name), true, `${name} should be valid`);
      });
    });

    it('rejects file names that are not library files', () => {
      ['H5P.Main-1.0.zip', 'H5P.Main.h5p', 'H5P.Main-1.0', ''].forEach((name) => {
        assert.equal(isValidLibraryFileName(name), false, `${JSON.stringify(name)} should be invalid`);
      });
    });
  });

  describe('decomposeLibraryFileName', () => {
    it('splits a file name into its parts', () => {
      assert.deepEqual(decomposeLibraryFileName('H5P.Main-1.0.0.h5p'), {
        machineName: 'H5P.Main',
        majorVersion: '1',
        minorVersion: '0',
        patchVersion: '0',
      });
    });

    it('handles names without a patch version', () => {
      // The file extension ends up as the patch version; callers only use machineName and the major/minor versions.
      assert.deepEqual(decomposeLibraryFileName('H5P.Main-1.0.h5p'), {
        machineName: 'H5P.Main',
        majorVersion: '1',
        minorVersion: '0',
        patchVersion: 'h5p',
      });
    });
  });

  describe('decomposeUberName', () => {
    it('splits an uber name into its parts', () => {
      assert.deepEqual(decomposeUberName('H5P.Main 1.0.0'), {
        machineName: 'H5P.Main',
        majorVersion: '1',
        minorVersion: '0',
        patchVersion: '0',
      });
    });

    it('handles uber names without a version', () => {
      assert.deepEqual(decomposeUberName('H5P.Main'), {
        machineName: 'H5P.Main',
        majorVersion: null,
        minorVersion: null,
        patchVersion: null,
      });
    });

    it('handles an empty string', () => {
      assert.deepEqual(decomposeUberName(''), {
        machineName: null,
        majorVersion: null,
        minorVersion: null,
        patchVersion: null,
      });
    });
  });

  describe('getJsonDepth', () => {
    it('returns 0 for primitives', () => {
      assert.equal(getJsonDepth('string'), 0);
      assert.equal(getJsonDepth(42), 0);
      assert.equal(getJsonDepth(null), 0);
    });

    it('returns 1 for a flat object or array', () => {
      assert.equal(getJsonDepth({ a: 1 }), 1);
      assert.equal(getJsonDepth([1, 2]), 1);
    });

    it('counts nested depth', () => {
      assert.equal(getJsonDepth({ a: { b: { c: 1 } } }), 3);
      // The outer array counts as one level, so the nesting is one deeper than for a plain object.
      assert.equal(getJsonDepth([{ a: [{ b: 1 }] }]), 4);
    });
  });

  describe('findH5PDependenciesInSemantics', () => {
    it('finds uber names in options arrays', () => {
      const semantics = [{ type: 'library', name: 'lib', options: ['H5P.Opt 1.0', 'H5P.Other 2.3'] }];
      assert.deepEqual(findH5PDependenciesInSemantics(semantics), ['H5P.Opt 1.0', 'H5P.Other 2.3']);
    });

    it('finds options in nested structures', () => {
      const semantics = [{ type: 'group', fields: [{ type: 'library', options: ['H5P.Opt 1.0'] }] }];
      assert.deepEqual(findH5PDependenciesInSemantics(semantics), ['H5P.Opt 1.0']);
    });

    it('ignores inherited options properties', () => {
      // Object.hasOwn must be used, so a prototype "options" is not picked up.
      const semantics = Object.create({ options: ['H5P.Opt 1.0'] });
      assert.deepEqual(findH5PDependenciesInSemantics(semantics), []);
    });

    it('ignores options that are not uber names', () => {
      const semantics = [{ type: 'select', options: ['not an uber name', 'H5P.Opt 1.0'] }];
      assert.deepEqual(findH5PDependenciesInSemantics(semantics), ['H5P.Opt 1.0']);
    });
  });

  describe('matchesLibrary', () => {
    it('matches by machine name only', () => {
      assert.equal(matchesLibrary('H5P.Main-1.0.h5p', 'H5P.Main'), true);
      assert.equal(matchesLibrary('H5P.Main-2.0.h5p', 'H5P.Main'), true);
      assert.equal(matchesLibrary('H5P.Other-1.0.h5p', 'H5P.Main'), false);
    });

    it('matches by machine name and major version', () => {
      assert.equal(matchesLibrary('H5P.Main-1.0.h5p', 'H5P.Main', 1), true);
      assert.equal(matchesLibrary('H5P.Main-2.0.h5p', 'H5P.Main', 1), false);
    });

    it('matches by machine name, major and minor version', () => {
      assert.equal(matchesLibrary('H5P.Main-1.0.h5p', 'H5P.Main', 1, 0), true);
      assert.equal(matchesLibrary('H5P.Main-1.1.h5p', 'H5P.Main', 1, 0), false);
    });
  });

  describe('matchesNamePattern', () => {
    it('matches exact names', () => {
      assert.equal(matchesNamePattern('H5P.Main', 'H5P.Main'), true);
      assert.equal(matchesNamePattern('H5P.Other', 'H5P.Main'), false);
    });

    it('matches wildcard patterns', () => {
      assert.equal(matchesNamePattern('H5P.Main', 'H5P.*'), true);
      assert.equal(matchesNamePattern('H5P.Other', 'H5P.*'), true);
      assert.equal(matchesNamePattern('Other.Main', 'H5P.*'), false);
    });
  });

  describe('isAllowedByPolicy', () => {
    it('allows everything without a policy', () => {
      assert.equal(isAllowedByPolicy('H5P.Main'), true);
      assert.equal(isAllowedByPolicy('H5P.Main', {}), true);
    });

    it('allows only matching names with an allow list', () => {
      assert.equal(isAllowedByPolicy('H5P.Main', { allow: ['H5P.*'] }), true);
      assert.equal(isAllowedByPolicy('Other.Main', { allow: ['H5P.*'] }), false);
    });

    it('rejects everything with an empty allow list', () => {
      assert.equal(isAllowedByPolicy('H5P.Main', { allow: [] }), false);
    });

    it('rejects denied names even when allowed', () => {
      assert.equal(isAllowedByPolicy('H5P.Dep', { allow: ['H5P.*'], deny: ['H5P.Dep'] }), false);
      assert.equal(isAllowedByPolicy('H5P.Main', { allow: ['H5P.*'], deny: ['H5P.Dep'] }), true);
    });
  });
});