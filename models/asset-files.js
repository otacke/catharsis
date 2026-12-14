
import crypto from 'crypto';
import { readdirSync, unlinkSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import { assertPathInside, writeFileAtomic } from '../services/fs-utils.js';
import { safeFetchBuffer } from '../services/safe-fetch.js';
import { decomposeUberName } from '../services/h5p-utils.js';
import { loadConfig } from '../services/utils.js';

/** @constant {number} ASSET_FILE_PERMISSIONS File permissions for asset files. */
const ASSET_FILE_PERMISSIONS = 0o644; // rw-r--r--

/** @constant {RegExp} REGEXP_ASSET_NAME Allowed asset file base names (no path separators). */
const REGEXP_ASSET_NAME = /^[A-Za-z0-9_.-]+$/;

/** @constant {RegExp} REGEXP_ASSET_EXTENSION Allowed asset file extensions. */
const REGEXP_ASSET_EXTENSION = /^[A-Za-z0-9]{1,10}$/;

/**
 * Check whether a name is safe to use as an asset file base name.
 * @param {string} name Name to check.
 * @returns {boolean} True if the name is a single, harmless path segment.
 */
const isSafeAssetName = (name) => {
  return typeof name === 'string' && REGEXP_ASSET_NAME.test(name) && !name.includes('..');
};

const MIME_TYPES_TO_EXTENSIONS = {
  'image/jpeg': 'jpg',
  'image/svg+xml': 'svg',
  'video/ogg': 'ogv',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'application/x-zip-compressed': 'zip',
  'application/x-zip': 'zip',
};

/**
 * Get the file extension from a URL or MIME type.
 * @param {string} url The URL to extract the extension from.
 * @param {string} [mimeType] The MIME type to use if the URL does not have an extension.
 * @returns {string} The file extension.
 */
const getExtensionFromURL = (url, mimeType) => {
  const urlNameParts = url.split('/').pop().split('?')[0].split('#')[0].split('.');

  let extension;
  if (urlNameParts.length > 1) {
    extension = urlNameParts.pop();
  }
  else if (mimeType) {
    extension = MIME_TYPES_TO_EXTENSIONS[mimeType];

    if (!extension) {
      extension = mimeType.split('/')[1];
    }
  }
  else {
    extension = '';
  }

  return extension;
};

export default class AssetFiles {

  /**
   * @class
   * @param {string} filesPath Relative path to files directory.
   */
  constructor(filesPath = 'assets/files') {
    this.filesPath = filesPath;
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    this.basepath = path.join(dirname, '..', ...filesPath.split('/'));

    this.config = loadConfig();
  }

  /**
   * Add file from URL to files directory.
   * @param {string} url URL of file to be added.
   * @param {string} [name] Name of file to be saved. If not provided, random UUID will be used.
   * @param {object} [fetchSettings] Fetch settings for safe-fetch.
   * @returns {Promise<string|undefined>} Name of the saved file, or undefined on failure.
   */
  async addFromURL(url, name = crypto.randomUUID(), fetchSettings = {}) {
    try {
      // Names may derive from mirror data (machine names), so they must never contain path parts.
      if (!isSafeAssetName(name)) {
        throw new Error(`Invalid asset file name: ${name}`);
      }

      const buffer = await safeFetchBuffer(url, fetchSettings);

      // TODO: B10 replaces this with an extension derived from the sniffed file type.
      const extension = getExtensionFromURL(url);
      if (extension && REGEXP_ASSET_EXTENSION.test(extension)) {
        name = `${name}.${extension}`;
      }

      const filePath = assertPathInside(this.basepath, path.join(this.basepath, name));
      writeFileAtomic(filePath, buffer, ASSET_FILE_PERMISSIONS);

      const base = `${this.config.protocol}://${this.config.domain ?? this.config.hostname}`;
      const fileURL = `${base}/files/${name}`;

      return fileURL;
    }
    catch (error) {
      console.error(chalk.red('Error: Unable to add file from URL', error));
      return;
    }
  }

  /**
   * Remove all files related to a specific machine name.
   * @param {string} uberName Uber name of the files to be removed.
   */
  remove(uberName) {
    const { machineName } = decomposeUberName(uberName);

    const files = readdirSync(this.basepath);
    // Screenshots are stored as `<machineName>-screenshot-<index>[.<extension>]`, see MirrorCmd.
    const relevantFiles = files.filter((fileName) => {
      const match = fileName.match(/^(.+)-screenshot-\d+(?:\.[A-Za-z0-9]+)?$/);
      return match?.[1] === machineName;
    });
    relevantFiles.forEach((fileName) => {
      unlinkSync(path.join(this.basepath, fileName));
    });
  }
}
