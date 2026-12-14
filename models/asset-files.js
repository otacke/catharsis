
import crypto from 'crypto';
import { readdirSync, unlinkSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import { FILE_MODE_PUBLIC_READ, IMAGE_FILE_EXTENSIONS } from '../services/constants.js';
import { assertPathInside, writeFileAtomic } from '../services/fs-utils.js';
import { safeFetchBuffer } from '../services/safe-fetch.js';
import { decomposeUberName } from '../services/h5p-utils.js';
import { loadConfig, safeText } from '../services/utils.js';

/** @constant {RegExp} REGEXP_ASSET_NAME Allowed asset file base names (no path separators). */
const REGEXP_ASSET_NAME = /^[A-Za-z0-9_.-]+$/;

/**
 * Check whether a name is safe to use as an asset file base name.
 * @param {string} name Name to check.
 * @returns {boolean} True if the name is a single, harmless path segment.
 */
const isSafeAssetName = (name) => {
  return typeof name === 'string' && REGEXP_ASSET_NAME.test(name) && !name.includes('..');
};

/* eslint-disable no-magic-numbers */
/** @constant {object[]} IMAGE_SIGNATURES Magic bytes of accepted image types, each part matched at its offset. */
const IMAGE_SIGNATURES = [
  { extension: 'png', parts: [{ offset: 0, bytes: [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A] }] },
  { extension: 'jpg', parts: [{ offset: 0, bytes: [0xFF, 0xD8, 0xFF] }] },
  { extension: 'gif', parts: [{ offset: 0, bytes: [...Buffer.from('GIF87a')] }] },
  { extension: 'gif', parts: [{ offset: 0, bytes: [...Buffer.from('GIF89a')] }] },
  {
    extension: 'webp',
    parts: [{ offset: 0, bytes: [...Buffer.from('RIFF')] }, { offset: 8, bytes: [...Buffer.from('WEBP')] }],
  },
];
/* eslint-enable no-magic-numbers */

/**
 * Detect PNG, JPEG, GIF or WebP from magic bytes; anything else (incl. SVG with scripts) is rejected.
 * @param {Uint8Array} buffer File content.
 * @returns {string|undefined} File extension for the detected image type, or undefined if not accepted.
 */
const sniffImageExtension = (buffer) => {
  const signature = IMAGE_SIGNATURES.find(({ parts }) => parts.every(({ offset, bytes }) => {
    return buffer.length >= offset + bytes.length && bytes.every((byte, index) => buffer[offset + index] === byte);
  }));

  // Only types the server delivers below /files.
  return IMAGE_FILE_EXTENSIONS.includes(signature?.extension) ? signature.extension : undefined;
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
   * Add PNG, JPEG, GIF or WebP image from URL to files directory, with the extension from the detected type.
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

      const extension = sniffImageExtension(buffer);
      if (!extension) {
        throw new Error('File is not a PNG, JPEG, GIF or WebP image');
      }
      name = `${name}.${extension}`;

      const filePath = assertPathInside(this.basepath, path.join(this.basepath, name));
      writeFileAtomic(filePath, buffer, FILE_MODE_PUBLIC_READ);

      const base = `${this.config.protocol}://${this.config.domain ?? this.config.hostname}`;
      const fileURL = `${base}/files/${name}`;

      return fileURL;
    }
    catch (error) {
      console.error(chalk.red(`Error: Unable to add file from URL: ${safeText(error?.message ?? error)}`));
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
