import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import Libraries from './libraries.js';
import { writeFileAtomic } from '../services/fs-utils.js';

/** @constant {number} REGISTRY_FILE_PERMISSIONS File permissions for registry files. */
const REGISTRY_FILE_PERMISSIONS = 0o644; // rw-r--r--

/**
 * Validate that a registry path is within allowed directories.
 * @param {string} filePath The resolved file path to validate.
 * @param {string} allowedDirectory The allowed base directory.
 * @throws {Error} If path traversal is detected.
 */
const validateRegistryPath = (filePath, allowedDirectory) => {
  const resolvedPath = path.resolve(filePath);
  const resolvedAllowed = path.resolve(allowedDirectory);

  if (!resolvedPath.startsWith(resolvedAllowed + path.sep)) {
    throw new Error('Registry path is outside allowed directory');
  }
};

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

    validateRegistryPath(this.filePath, baseDir);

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

    // TODO: Would be nice to validate the data here.

    return hubRegistryData;
  }

  /**
   * Feed in data from the manifest and libraries.
   * @param {object} manifestData Manifest data.
   * @param {Libraries} libraries Libraries instance.
   */
  feed(manifestData, libraries) {
    manifestData.contentTypes.forEach((contentType) => {
      const libraryJson = libraries.getLibraryJson(contentType.id);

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
