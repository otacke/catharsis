import crypto from 'crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
} from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import AdmZip from 'adm-zip';

import { removeDirectorySync } from '../services/fs-utils.js';
import { getLibraryFolderNames, readLibraryJson } from '../services/h5p-utils.js';
import { compareVersions, isNewerPatchVersion, loadConfig } from '../services/utils.js';

/** @constant {number} LIBRARY_FILE_PERMISSIONS File permissions for library files. */
export const LIBRARY_FILE_PERMISSIONS = 0o644; // rw-r--r--

/** @constant {number} LIBRARY_DIRECTORY_PERMISSIONS File permissions for library directories. */
export const LIBRARY_DIRECTORY_PERMISSIONS = 0o755; // rwxr-xr-x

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

  validateZipEntries(zip, extractTo);
  validateZipLimits(zip, limits);
  zip.extractAllTo(extractTo, true);

  setPermissions(extractTo);
};

/**
 * Validate ZIP archive entries for path traversal attacks.
 * @param {AdmZip} zip The AdmZip instance.
 * @param {string} extractTo The directory to extract to.
 * @throws {Error} If path traversal is detected.
 */
const validateZipEntries = (zip, extractTo) => {
  const extractToReal = path.resolve(extractTo);
  const entries = zip.getEntries();

  for (const entry of entries) {
    const entryPath = path.resolve(extractTo, entry.entryName);
    if (!entryPath.startsWith(extractToReal + path.sep) && entryPath !== extractToReal) {
      throw new Error(`Path traversal detected in ZIP: ${entry.entryName}`);
    }
  }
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

/**
 * Validate that a file path is within allowed directories.
 * @param {string} filePath The file path to validate.
 * @param {string} allowedDirectory The allowed base directory.
 * @throws {Error} If path traversal or invalid file is detected.
 */
const validateFilePath = (filePath, allowedDirectory) => {
  const resolvedPath = path.resolve(filePath);
  const resolvedAllowed = path.resolve(allowedDirectory);

  if (!resolvedPath.startsWith(resolvedAllowed + path.sep)) {
    throw new Error('File path is outside allowed directory');
  }

  const stats = lstatSync(resolvedPath);

  if (stats.isSymbolicLink()) {
    throw new Error('Symbolic links are not allowed');
  }

  if (!stats.isFile()) {
    throw new Error('Path does not point to a file');
  }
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
