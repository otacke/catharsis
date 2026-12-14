import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import { writeFileAtomic } from '../services/fs-utils.js';
import { formatErrors, validate } from '../services/schema-utils.js';

/** @constant {string} ORIGIN_LOCAL Origin of libraries added by the admin via the CLI. */
export const ORIGIN_LOCAL = 'local';

/** @constant {number} ORIGINS_FILE_PERMISSIONS File permissions for the provenance store. */
const ORIGINS_FILE_PERMISSIONS = 0o644; // rw-r--r--

/** @constant {number} JSON_INDENT Indentation of the stored JSON. */
const JSON_INDENT = 2;

/**
 * Provenance store recording where each installed library folder came from; no entry means unknown origin.
 */
export default class LibraryOrigins {

  /**
   * @class
   * @param {string} filePath Relative path to the provenance store file.
   */
  constructor(filePath = 'assets/library-origins.json') {
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    this.filePath = path.join(dirname, '..', ...filePath.split('/'));
    this.data = this.read();
  }

  /**
   * Read and validate the provenance store. Throws on an invalid file, so origins are never silently lost.
   * @returns {object} Entries keyed by library folder name.
   */
  read() {
    // Null prototype, so folder names can never collide with Object.prototype members.
    const data = Object.create(null);
    if (!existsSync(this.filePath)) {
      return data;
    }

    const json = JSON.parse(readFileSync(this.filePath, 'utf8'));
    const result = validate('library-origins-schema', json);
    if (!result.valid) {
      throw new Error(`Invalid ${path.basename(this.filePath)}: ${formatErrors(result.errors).join('; ')}`);
    }

    return Object.assign(data, json);
  }

  /**
   * Get the origin entry of a library folder.
   * @param {string} folderName Library folder name (`<machineName>-<major>.<minor>`).
   * @returns {object|undefined} Entry with origin, version, installedAt and sha256, or undefined if unknown.
   */
  get(folderName) {
    return this.data[folderName];
  }

  /**
   * Record the origin of a library folder.
   * @param {string} folderName Library folder name (`<machineName>-<major>.<minor>`).
   * @param {object} entry Entry.
   * @param {string} entry.origin "local" or the mirror URL.
   * @param {string} entry.version Full version of the installed library, e.g. "1.2.7".
   * @param {string} [entry.sha256] SHA-256 of the package the library was installed from.
   */
  set(folderName, { origin, version, sha256 }) {
    this.data[folderName] = { origin, version, installedAt: new Date().toISOString(), ...(sha256 && { sha256 }) };
  }

  /**
   * Remove the origin entry of a library folder.
   * @param {string} folderName Library folder name.
   */
  remove(folderName) {
    delete this.data[folderName];
  }

  /**
   * Write the provenance store atomically.
   */
  write() {
    writeFileAtomic(this.filePath, `${JSON.stringify(this.data, null, JSON_INDENT)}\n`, ORIGINS_FILE_PERMISSIONS);
  }
}
