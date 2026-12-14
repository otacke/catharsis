import crypto from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
} from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import AdmZip from 'adm-zip';
import chalk from 'chalk';

import { assertPathInside, removeDirectorySync } from '../services/fs-utils.js';
import {
  LIBRARY_FILE_EXTENSIONS,
  getJsonDepth,
  getLibraryFolderNames,
  readLibraryJson,
} from '../services/h5p-utils.js';
import { formatErrors, validate } from '../services/schema-utils.js';
import { compareVersions, isNewerPatchVersion, loadConfig } from '../services/utils.js';

/** @constant {number} LIBRARY_FILE_PERMISSIONS File permissions for library files. */
export const LIBRARY_FILE_PERMISSIONS = 0o644; // rw-r--r--

/** @constant {number} LIBRARY_DIRECTORY_PERMISSIONS File permissions for library directories. */
export const LIBRARY_DIRECTORY_PERMISSIONS = 0o755; // rwxr-xr-x

/** @constant {number} JSON_FILE_MAX_BYTES Maximum size of semantics.json, language and library.json files. */
const JSON_FILE_MAX_BYTES = 2 * 1024 * 1024; // eslint-disable-line no-magic-numbers

/** @constant {number} JSON_MAX_DEPTH Maximum nesting depth of semantics.json, language and library.json files. */
const JSON_MAX_DEPTH = 64;

/** @constant {number} UNIX_FILE_TYPE_MASK Mask for the file type bits of a Unix file mode. */
const UNIX_FILE_TYPE_MASK = 0o170000;

/** @constant {number} UNIX_FILE_TYPE_SYMLINK File type bits of a symbolic link. */
const UNIX_FILE_TYPE_SYMLINK = 0o120000;

/** @constant {RegExp} REGEXP_CONTROL_CHARS Control characters, including NUL. */
const REGEXP_CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

/** @constant {number} TEMP_DIRECTORY_PERMISSIONS File permissions for temporary directories. */
export const TEMP_DIRECTORY_PERMISSIONS = 0o700; // rwx------

/**
 * Create identity mapping for a library including machine name, folder name and version.
 * @param {string} folderPath Folder path to create identity mapping for.
 * @returns {object} Identity mapping object with machine name as key and version and folder name as value.
 */
const getIdentityMapping = (folderPath) => {
  const identityMapping = [];

  const libraryFolders = getLibraryFolderNames(folderPath);

  libraryFolders.forEach((folderName) => {
    const libraryJson = readLibraryJson(folderPath, folderName);

    identityMapping.push({
      machineName: libraryJson.machineName,
      folderName: folderName,
      version: `${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`,
    });
  });

  return identityMapping;
};

/**
 * Create a temporary folder with a unique name.
 * @param {string} basePath The base path where the temporary folder will be created.
 * @returns {string} The path of the created temporary folder.
 */
const createTempFolder = (basePath) => {
  const tempFolderName = `temp-${crypto.randomUUID()}`;
  const tempFolderPath = path.join(basePath, tempFolderName);
  mkdirSync(tempFolderPath, { mode: TEMP_DIRECTORY_PERMISSIONS });
  return tempFolderPath;
};

/**
 * Extract a ZIP file to a specified directory.
 * @param {string} zipFilePath The path of the ZIP file to extract.
 * @param {string} extractTo The directory to extract the contents to.
 * @param {object} limits Resource limits from the config (zipMax* keys).
 */
const extractZip = (zipFilePath, extractTo, limits) => {
  const zip = new AdmZip(zipFilePath);

  validateZipLimits(zip, limits);
  validateZipEntries(zip, extractTo);
  zip.extractAllTo(extractTo, true);

  setPermissions(extractTo);
};

/**
 * Check whether a ZIP entry is skipped: names starting with "." or "_" (as in H5P core) and content (never installed).
 * @param {string} entryName ZIP entry name.
 * @returns {boolean} True if the entry is skipped (neither validated by type nor extracted).
 */
const isSkippedEntry = (entryName) => {
  const segments = entryName.split('/');
  return segments[0] === 'content' || segments.some((segment) => segment.startsWith('.') || segment.startsWith('_'));
};

/**
 * Validate ZIP entries before extraction (names, symlinks, file types) and drop entries that H5P core skips.
 * @param {AdmZip} zip The AdmZip instance; skipped entries are removed from it.
 * @param {string} extractTo The directory to extract to.
 * @throws {Error} If an entry is not allowed.
 */
const validateZipEntries = (zip, extractTo) => {
  const skippedEntries = [];

  for (const entry of zip.getEntries()) {
    const name = entry.entryName;

    if (name.startsWith('/') || /^[A-Za-z]:/.test(name) || name.includes('\\') || REGEXP_CONTROL_CHARS.test(name)) {
      throw new Error(`Invalid file name in ZIP: ${JSON.stringify(name)}`);
    }

    if (name.split('/').includes('..')) {
      throw new Error(`Path traversal detected in ZIP: ${name}`);
    }

    try {
      assertPathInside(extractTo, path.resolve(extractTo, name), { allowBase: true });
    }
    catch {
      throw new Error(`Path traversal detected in ZIP: ${name}`);
    }

    // The upper 16 bits of the external attributes hold the Unix file mode.
    // eslint-disable-next-line no-magic-numbers
    if (((entry.header.attr >>> 16) & UNIX_FILE_TYPE_MASK) === UNIX_FILE_TYPE_SYMLINK) {
      throw new Error(`Symbolic link not allowed in ZIP: ${name}`);
    }

    if (isSkippedEntry(name)) {
      skippedEntries.push(entry);
      continue;
    }

    // Root files (e.g. h5p.json) are not installed and, like in H5P core, not checked by type.
    if (entry.isDirectory || !name.includes('/')) {
      continue;
    }

    const extension = path.extname(name).slice(1).toLowerCase();
    if (!LIBRARY_FILE_EXTENSIONS.includes(extension)) {
      throw new Error(`File type not allowed in ZIP: ${name}`);
    }
  }

  skippedEntries.forEach((entry) => zip.deleteFile(entry.entryName));
};

/**
 * Validate ZIP archive entries against the configured resource limits (entry count, sizes, compression ratio).
 * @param {AdmZip} zip The AdmZip instance.
 * @param {object} limits The configured limits (zipMaxEntries, zipMaxTotalBytes, zipMaxFileBytes, zipMaxRatio).
 * @throws {Error} If a limit is exceeded.
 */
const validateZipLimits = (zip, limits) => {
  const entries = zip.getEntries();
  let totalUncompressed = 0;

  if (entries.length > limits.zipMaxEntries) {
    throw new Error(`ZIP has ${entries.length} entries, exceeding the limit of ${limits.zipMaxEntries}`);
  }

  for (const entry of entries) {
    const uncompressedSize = entry.header.size;
    const compressedSize = entry.header.compressedSize;

    if (uncompressedSize > limits.zipMaxFileBytes) {
      throw new Error(
        `ZIP entry "${entry.entryName}" is ${uncompressedSize} bytes uncompressed, ` +
        `exceeding the limit of ${limits.zipMaxFileBytes}`,
      );
    }

    // A compressedSize of 0 means stored (no compression); skip the ratio check for those.
    if (compressedSize > 0 && uncompressedSize / compressedSize > limits.zipMaxRatio) {
      throw new Error(`ZIP entry "${entry.entryName}" has a compression ratio above ${limits.zipMaxRatio}`);
    }

    totalUncompressed += uncompressedSize;
    if (totalUncompressed > limits.zipMaxTotalBytes) {
      throw new Error(`ZIP total uncompressed size exceeds the limit of ${limits.zipMaxTotalBytes}`);
    }
  }
};

/**
 * Recursively set permissions for files and directories.
 * @param {string} itemPath Item path to set permissions for.
 */
const setPermissions = (itemPath) => {
  const stats = lstatSync(itemPath);

  if (stats.isSymbolicLink()) {
    throw new Error(`Symbolic link not allowed in extracted content: ${itemPath}`);
  }

  if (stats.isDirectory()) {
    chmodSync(itemPath, LIBRARY_DIRECTORY_PERMISSIONS);
    const items = readdirSync(itemPath);
    items.forEach((item) => {
      setPermissions(path.join(itemPath, item));
    });
  }
  else {
    chmodSync(itemPath, LIBRARY_FILE_PERMISSIONS);
  }
};

/**
 * Read and parse a JSON file with a size and nesting depth limit.
 * @param {string} filePath Path of the JSON file.
 * @returns {object|Array|string|number|boolean|null} Parsed JSON value.
 * @throws {Error} If the file is too large, not valid JSON or nested too deeply.
 */
const readLimitedJson = (filePath) => {
  if (statSync(filePath).size > JSON_FILE_MAX_BYTES) {
    throw new Error(`File exceeds the limit of ${JSON_FILE_MAX_BYTES} bytes: ${filePath}`);
  }

  const json = JSON.parse(readFileSync(filePath, 'utf8'));
  if (getJsonDepth(json) > JSON_MAX_DEPTH) {
    throw new Error(`File is nested deeper than ${JSON_MAX_DEPTH} levels: ${filePath}`);
  }

  return json;
};

/**
 * Validate library.json, semantics.json and language files of all extracted libraries before installing them.
 * @param {string} folderPath Folder that holds the extracted library folders.
 * @throws {Error} If a library is invalid.
 */
const validateExtractedLibraries = (folderPath) => {
  getLibraryFolderNames(folderPath).forEach((folderName) => {
    const libraryPath = path.join(folderPath, folderName);

    const libraryJson = readLimitedJson(path.join(libraryPath, 'library.json'));
    const result = validate('library-json-import-schema', libraryJson);
    if (!result.valid) {
      throw new Error(`Invalid library.json in ${folderName}: ${formatErrors(result.errors).join('; ')}`);
    }

    const semanticsPath = path.join(libraryPath, 'semantics.json');
    if (existsSync(semanticsPath)) {
      // The semantics schema is stricter than real-world libraries, so violations only produce warnings.
      const semanticsResult = validate('semantics-schema', readLimitedJson(semanticsPath));
      if (!semanticsResult.valid) {
        console.warn(chalk.yellow(`Warning: semantics.json of ${folderName} does not match the schema`));
      }
    }

    const languagePath = path.join(libraryPath, 'language');
    if (existsSync(languagePath)) {
      readdirSync(languagePath)
        .filter((fileName) => fileName.endsWith('.json'))
        .forEach((fileName) => readLimitedJson(path.join(languagePath, fileName)));
    }
  });
};

/**
 * Update libraries in the local library path based on the new identity mapping.
 * @param {string} tempFolderPath The path of the temporary folder containing the new libraries.
 * @param {string} librariesPath The path of the local libraries.
 * @param {object} newIdentityMapping The new identity mapping of libraries.
 * @param {object} localIdentityMapping The local identity mapping of libraries.
 */
const updateLibraries = (tempFolderPath, librariesPath, newIdentityMapping, localIdentityMapping) => {
  newIdentityMapping.forEach((newIdentity) => {
    const newVersion = newIdentity.version;
    const [newMajor, newMinor] = newVersion.split('.');

    const localIdentity = localIdentityMapping.find((item) => {
      const [localMajor, localMinor] = item.version.split('.');
      return item.machineName === newIdentity.machineName && localMajor === newMajor && localMinor === newMinor;
    });

    if (localIdentity) {
      const localVersion = localIdentity.version;
      if (compareVersions(newVersion, localVersion) === 0) {
        return; // Versions are the same, skip
      }

      if (isNewerPatchVersion(localVersion, newVersion)) {
        removeDirectorySync(path.join(librariesPath, localIdentity.folderName));
      }
    }

    const existingLibraryPath = path.join(librariesPath, newIdentity.folderName);
    if (existsSync(existingLibraryPath)) {
      removeDirectorySync(existingLibraryPath);
    }

    renameSync(
      path.join(tempFolderPath, newIdentity.folderName),
      path.join(librariesPath, newIdentity.folderName),
    );
  });
};

export default class Importer {
  /**
   * Importer class to handle importing H5P content types.
   * @param {string} tempPath - Path to the temporary folder for extraction.
   * @param {string} libraryPath - Path to the local libraries.
   */
  constructor(tempPath = 'assets/temp', libraryPath = 'assets/libraries') {
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    this.tempPath = path.join(dirname, '..', ...tempPath.split('/'));
    this.librariesPath = path.join(dirname, '..', ...libraryPath.split('/'));
    this.config = loadConfig();
  }

  /**
   * Import an H5P content type file and update the local libraries.
   * @param {string} input Path of the H5P content type file.
   * @returns {Promise<boolean>} True if the import was successful, false otherwise.
   */
  async import(input) {
    if (typeof input !== 'string') {
      return false;
    }

    let tempFolderPath;
    try {
      tempFolderPath = createTempFolder(this.tempPath);

      // Copy validated file to temp directory to prevent TOCTOU
      const zipFilePath = path.join(tempFolderPath, 'uploaded.zip');
      copyFileSync(input, zipFilePath);

      extractZip(zipFilePath, tempFolderPath, this.config.limits);
      validateExtractedLibraries(tempFolderPath);

      const newIdentityMapping = getIdentityMapping(tempFolderPath);
      const localIdentityMapping = getIdentityMapping(this.librariesPath);

      updateLibraries(tempFolderPath, this.librariesPath, newIdentityMapping, localIdentityMapping);

      removeDirectorySync(tempFolderPath);
      return true;
    }
    catch (error) {
      console.log(error);
      if (tempFolderPath && existsSync(tempFolderPath)) {
        removeDirectorySync(tempFolderPath);
      }

      return false;
    }
  }
}
