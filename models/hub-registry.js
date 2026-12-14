import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import Libraries from './libraries.js';
import { isValidManifestEntry } from './manifest.js';
import { assertPathInside, writeFileAtomic } from '../services/fs-utils.js';
import { formatErrors, validate } from '../services/schema-utils.js';
import { safeText } from '../services/utils.js';

/** @constant {number} REGISTRY_FILE_PERMISSIONS File permissions for registry files. */
const REGISTRY_FILE_PERMISSIONS = 0o644; // rw-r--r--

export default class HubRegistry {

  /**
   * @class
   * @param {string} registryPath Relative path to hub registry file.
   * @param {boolean} amend Whether to amend existing data or start fresh.
   */
  constructor(registryPath = 'assets/hub-registry.json', amend = false) {
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    const baseDir = path.join(dirname, '..');
    this.filePath = path.join(dirname, '..', ...registryPath.split('/'));

    assertPathInside(baseDir, this.filePath);

    if (amend) {
      this.data = this.read();
    }
    else {
      this.data = {
        contentTypes: [],
      };
    }
  }

  /**
   * Read the hub-registry.json file.
   * @returns {object} The hub registry data object.
   */
  read() {
    let hubRegistryData;
    try {
      hubRegistryData = JSON.parse(readFileSync(this.filePath, 'utf8'));
    }
    catch (error) {
      // eslint-disable-next-line @stylistic/js/max-len
      throw new Error(`Error: Unable to read Hub Registry at ${this.filePath} (${error.message}). Please ensure the file exists and is valid JSON.`);
    }

    return hubRegistryData;
  }

  /**
   * Feed in data from the manifest and libraries.
   * @param {object} manifestData Manifest data.
   * @param {Libraries} libraries Libraries instance.
   */
  feed(manifestData, libraries) {
    manifestData.contentTypes.forEach((contentType) => {
      // Invalid (e.g. hand-edited) entries stay in manifest.json, but are not served.
      if (!isValidManifestEntry(contentType)) {
        const id = safeText(contentType?.id);
        console.warn(chalk.yellow(`Warning: Not serving ${id} because its manifest entry is invalid`));
        return;
      }

      const libraryJson = libraries.getLibraryJson(contentType.id);
      if (!libraryJson) {
        const id = safeText(contentType.id);
        console.warn(chalk.yellow(`Warning: Not serving ${id} because its library is not installed`));
        return;
      }

      contentType.version = {
        major: libraryJson.majorVersion,
        minor: libraryJson.minorVersion,
        patch: libraryJson.patchVersion,
      };

      contentType.coreApiVersionNeeded = {
        major: libraryJson.coreApi?.majorVersion ?? 1,
        minor: libraryJson.coreApi?.minorVersion ?? 0,
      };

      /*
       * We could track the number of downloads (in H5PServer.handleGetContentType), but that's not the same as
       * the H5P integrations reporting the number of times a content type is actually used for creating content.
       */
      contentType.popularity = manifestData.contentTypes.length;

      // Not part of H5P Hub spec, but useful to have in manifest
      delete contentType.referToOrigin;
      delete contentType.origin;

      const existingIndex = this.data.contentTypes.findIndex((ct) => ct.id === contentType.id);
      if (existingIndex !== -1) {
        this.data.contentTypes[existingIndex] = contentType;
      }
      else {
        this.data.contentTypes.push(contentType);
      }
    });
  }

  /**
   * Write the hub registry to file.
   */
  write() {
    // Only serve entries that hub clients can rely on; this also drops invalid entries of an amended registry.
    this.data.contentTypes = (this.data.contentTypes ?? []).filter((contentType) => {
      const result = validate('hub-content-types-local-schema', { contentTypes: [contentType] });
      if (!result.valid) {
        console.warn(chalk.yellow(`Warning: Dropping invalid registry entry for ${safeText(contentType?.id)}:`));
        formatErrors(result.errors).forEach((message) => console.warn(chalk.yellow(`- ${message}`)));
      }
      return result.valid;
    });

    try {
      writeFileAtomic(this.filePath, JSON.stringify(this.data), REGISTRY_FILE_PERMISSIONS);
    }
    catch (error) {
      console.error(chalk.red(
        'Error: Unable to write to hub-registry.json. Please check permissions on the assets directory.',
      ));
    }
  }
}
