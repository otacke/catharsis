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
import LibraryOrigins, { ORIGIN_LOCAL } from './library-origins.js';
import {
  LIBRARY_FILE_EXTENSIONS,
  decomposeUberName,
  findH5PDependenciesInSemantics,
  getJsonDepth,
  getLibraryFolderNames,
  isAllowedByPolicy,
  readLibraryJson,
} from '../services/h5p-utils.js';
import { formatErrors, validate } from '../services/schema-utils.js';
import { compareVersions, loadConfig, safeText } from '../services/utils.js';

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

/** @constant {number} IMPORT_ERROR_MAX_LENGTH Maximum length of an import error message in logs. */
const IMPORT_ERROR_MAX_LENGTH = 500;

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
      libraryJson,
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
    const result = validate('library-json-security-schema', libraryJson);
    if (!result.valid) {
      throw new Error(`Invalid library.json in ${folderName}: ${formatErrors(result.errors).join('; ')}`);
    }

    // Other code builds folder names from library.json, so both must agree (H5P core convention).
    const expectedFolderName = `${libraryJson.machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}`;
    if (folderName !== expectedFolderName) {
      throw new Error(`Library folder ${folderName} does not match its library.json (${expectedFolderName})`);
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
 * Read the full version of an installed library folder.
 * @param {string} librariesPath Path of the local libraries.
 * @param {string} folderName Library folder name.
 * @returns {string|null|undefined} Version, null if installed but unreadable, undefined if not installed.
 */
const getInstalledVersion = (librariesPath, folderName) => {
  if (!existsSync(path.join(librariesPath, folderName))) {
    return undefined;
  }

  try {
    const libraryJson = readLibraryJson(librariesPath, folderName);
    return `${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`;
  }
  catch {
    return null;
  }
};

/**
 * Get folder names of archive libraries reachable from the main library via dependencies and semantics options.
 * @param {string} tempFolderPath Folder that holds the extracted library folders.
 * @param {object[]} identityMapping Identity mapping of the extracted libraries.
 * @param {string} mainFolderName Folder name of the main library.
 * @returns {Set<string>} Folder names of reachable libraries, including the main library.
 */
const getReachableFolderNames = (tempFolderPath, identityMapping, mainFolderName) => {
  const archiveFolderNames = new Set(identityMapping.map((identity) => identity.folderName));
  const reachable = new Set();
  const queue = [mainFolderName];

  while (queue.length > 0) {
    const folderName = queue.shift();
    if (reachable.has(folderName) || !archiveFolderNames.has(folderName)) {
      continue;
    }
    reachable.add(folderName);

    const { libraryJson } = identityMapping.find((identity) => identity.folderName === folderName);
    [...(libraryJson.preloadedDependencies ?? []), ...(libraryJson.editorDependencies ?? [])].forEach((dependency) => {
      queue.push(`${dependency.machineName}-${dependency.majorVersion}.${dependency.minorVersion}`);
    });

    const semanticsPath = path.join(tempFolderPath, folderName, 'semantics.json');
    if (existsSync(semanticsPath)) {
      findH5PDependenciesInSemantics(JSON.parse(readFileSync(semanticsPath, 'utf8'))).forEach((uberName) => {
        const { machineName, majorVersion, minorVersion } = decomposeUberName(uberName);
        queue.push(`${machineName}-${majorVersion}.${minorVersion}`);
      });
    }
  }

  return reachable;
};

/**
 * Plan which libraries of a mirror package to install, applying the mirror's policy and the provenance rules.
 * @param {object} params Parameters.
 * @param {string} params.tempFolderPath Folder that holds the extracted library folders.
 * @param {string} params.librariesPath Path of the local libraries.
 * @param {object[]} params.identityMapping Identity mapping of the extracted libraries.
 * @param {LibraryOrigins} params.origins Provenance store.
 * @param {object} params.mirror Mirror options, see Importer.import.
 * @returns {object[]} Identities of the libraries to install.
 * @throws {Error} If the package does not contain the announced library or needs a blocked library.
 */
const planMirrorInstall = ({ tempFolderPath, librariesPath, identityMapping, origins, mirror }) => {
  const { machineName, version } = mirror.expected;
  const expectedVersion = [version.major, version.minor, version.patch].map(Number).join('.');

  const main = identityMapping.find((identity) => {
    return identity.machineName === machineName && identity.version === expectedVersion;
  });
  if (!main) {
    throw new Error(`Package does not contain ${machineName} ${expectedVersion}`);
  }

  const reachable = getReachableFolderNames(tempFolderPath, identityMapping, main.folderName);
  const toInstall = [];

  identityMapping
    .filter((identity) => reachable.has(identity.folderName))
    .forEach((identity) => {
      const installedVersion = getInstalledVersion(librariesPath, identity.folderName);

      if (!isAllowedByPolicy(identity.machineName, mirror.policy)) {
        if (installedVersion === undefined) {
          throw new Error(`Package needs ${identity.folderName}, which this mirror may not install`);
        }
        console.warn(chalk.yellow(`Warning: Keeping installed ${identity.folderName}, blocked for this mirror`));
        return;
      }

      if (installedVersion === undefined) {
        toInstall.push(identity);
        return;
      }

      // Never downgrade and skip identical versions.
      if (installedVersion !== null && compareVersions(identity.version, installedVersion) <= 0) {
        return;
      }

      const origin = origins.get(identity.folderName)?.origin;
      if (origin === mirror.origin || (origin === undefined && mirror.policy?.adoptUnknown)) {
        toInstall.push(identity);
        return;
      }

      const reason = origin === undefined ? 'unknown origin (see "adoptUnknown")' : `origin "${origin}"`;
      console.warn(chalk.yellow(`Warning: Keeping installed ${identity.folderName} with ${reason}`));
    });

  return toInstall;
};

/**
 * Plan which libraries of a local package to install: everything that differs from the installed version.
 * @param {string} librariesPath Path of the local libraries.
 * @param {object[]} identityMapping Identity mapping of the extracted libraries.
 * @returns {object[]} Identities of the libraries to install.
 */
const planLocalInstall = (librariesPath, identityMapping) => {
  return identityMapping.filter((identity) => {
    const installedVersion = getInstalledVersion(librariesPath, identity.folderName);
    return installedVersion === null || installedVersion === undefined ||
      compareVersions(identity.version, installedVersion) !== 0;
  });
};

/**
 * Move the planned libraries from the temp folder into the local libraries, replacing existing folders.
 * @param {string} tempFolderPath Folder that holds the extracted library folders.
 * @param {string} librariesPath Path of the local libraries.
 * @param {object[]} identities Identities of the libraries to install.
 */
const installLibraries = (tempFolderPath, librariesPath, identities) => {
  identities.forEach((identity) => {
    const targetPath = path.join(librariesPath, identity.folderName);
    if (existsSync(targetPath)) {
      removeDirectorySync(targetPath);
    }

    renameSync(path.join(tempFolderPath, identity.folderName), targetPath);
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
   * Import an H5P content type file and update the local libraries. Nothing is installed if any check fails.
   * @param {string} input Path of the H5P content type file.
   * @param {object} [options] Options.
   * @param {object} [options.mirror] For mirror packages: { origin, expected: { machineName, version }, policy }.
   * @returns {Promise<{ ok: boolean, installed: string[], mainInstalled: boolean }>} Result of the import.
   */
  async import(input, { mirror } = {}) {
    const failure = { ok: false, installed: [], mainInstalled: false };
    if (typeof input !== 'string') {
      return failure;
    }

    let tempFolderPath;
    try {
      tempFolderPath = createTempFolder(this.tempPath);

      // Copy validated file to temp directory to prevent TOCTOU
      const zipFilePath = path.join(tempFolderPath, 'uploaded.zip');
      copyFileSync(input, zipFilePath);

      const sha256 = crypto.createHash('sha256').update(readFileSync(zipFilePath)).digest('hex');
      if (mirror) {
        console.log(chalk.blue(`Package SHA-256 for ${mirror.expected.machineName}: ${sha256}`));
      }

      extractZip(zipFilePath, tempFolderPath, this.config.limits);
      validateExtractedLibraries(tempFolderPath);

      // Read before installing, so an invalid provenance store stops the import instead of losing origins.
      const origins = new LibraryOrigins();
      const identityMapping = getIdentityMapping(tempFolderPath);

      const toInstall = mirror ?
        planMirrorInstall({ tempFolderPath, librariesPath: this.librariesPath, identityMapping, origins, mirror }) :
        planLocalInstall(this.librariesPath, identityMapping);

      installLibraries(tempFolderPath, this.librariesPath, toInstall);

      const origin = mirror?.origin ?? ORIGIN_LOCAL;
      toInstall.forEach((identity) => origins.set(identity.folderName, { origin, version: identity.version, sha256 }));
      origins.write();

      removeDirectorySync(tempFolderPath);

      const mainName = mirror?.expected.machineName;
      return {
        ok: true,
        installed: toInstall.map((identity) => identity.folderName),
        mainInstalled: toInstall.some((identity) => identity.machineName === mainName),
      };
    }
    catch (error) {
      // Messages may contain archive data (file names, JSON), so they are made safe for the terminal.
      console.error(chalk.red(`Error: Import failed: ${safeText(error?.message ?? error, IMPORT_ERROR_MAX_LENGTH)}`));
      if (tempFolderPath && existsSync(tempFolderPath)) {
        removeDirectorySync(tempFolderPath);
      }

      return failure;
    }
  }
}
