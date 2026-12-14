import { existsSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';

/** @constant {number} MACHINE_NAME_MAX_LENGTH Maximum length of an H5P machine name. */
export const MACHINE_NAME_MAX_LENGTH = 255;

/** @constant {string} MACHINE_NAME_SAFE_CORE Pattern for machine names that are safe path segments. */
// Alphanumeric/underscore segments separated by single `.` or `-`. Rejects `.`, `..`, dotfiles, `a..b`, trailing `.`.
export const MACHINE_NAME_SAFE_CORE = String.raw`[A-Za-z0-9_]+(?:[.\-][A-Za-z0-9_]+)*`;

/** @constant {RegExp} REGEXP_MACHINE_NAME_SAFE Safe H5P machine names (length is checked separately). */
export const REGEXP_MACHINE_NAME_SAFE = new RegExp(`^${MACHINE_NAME_SAFE_CORE}$`);

/** @constant {RegExp} REGEXP_LIBRARY_FOLDER_NAME Library folder names `<machineName>-<major>.<minor>`. */
export const REGEXP_LIBRARY_FOLDER_NAME = new RegExp(`^${MACHINE_NAME_SAFE_CORE}-[0-9]+\\.[0-9]+$`);

/** @constant {RegExp} REGEXP_LIBRARY_FILE_NAME Regular expression for H5P library file names. */
export const REGEXP_LIBRARY_FILE_NAME = new RegExp(
  `^${MACHINE_NAME_SAFE_CORE}-[0-9]+\\.[0-9]+(?:\\.[0-9]+)?\\.h5p$`,
  'i',
);

/** @constant {string[]} CONTENT_FILE_EXTENSIONS File extensions allowed for content files (H5P core default). */
export const CONTENT_FILE_EXTENSIONS = [
  'json', 'png', 'jpg', 'jpeg', 'gif', 'bmp', 'tif', 'tiff', 'eot', 'ttf', 'woff', 'woff2', 'otf', 'webm', 'mp4', 'ogg',
  'mp3', 'm4a', 'wav', 'txt', 'pdf', 'rtf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'csv',
  'diff', 'patch', 'swf', 'md', 'textile', 'vtt', 'webvtt', 'gltf', 'glb',
];

/** @constant {string[]} LIBRARY_FILE_EXTENSIONS File extensions allowed for library files (H5P core default). */
export const LIBRARY_FILE_EXTENSIONS = [...CONTENT_FILE_EXTENSIONS, 'js', 'css', 'svg', 'xml'];

/**
 * Get the nesting depth of a JSON value without recursion, so deeply nested data cannot overflow the stack.
 * @param {object|Array|string|number|boolean|null} value Parsed JSON value.
 * @returns {number} Nesting depth (0 for primitives, 1 for a flat object or array).
 */
export const getJsonDepth = (value) => {
  let maxDepth = 0;
  const stack = [{ value, depth: 0 }];

  while (stack.length > 0) {
    const { value: current, depth } = stack.pop();
    if (current === null || typeof current !== 'object') {
      continue;
    }

    maxDepth = Math.max(maxDepth, depth + 1);
    Object.values(current).forEach((child) => stack.push({ value: child, depth: depth + 1 }));
  }

  return maxDepth;
};

/**
 * Get all library folders from a specified base path.
 * @param {string} basepath The base path where the library folders are located.
 * @returns {string[]} An array of library folder names.
 */
export const getLibraryFolderNames = (basepath) => {
  return readdirSync(basepath)
    .filter((folder) => {
      const isDirectory = statSync(path.join(basepath, folder)).isDirectory();
      const hasLibraryJson = existsSync(path.join(basepath, folder, 'library.json'));
      return isDirectory && hasLibraryJson;
    });
};

/**
 * Read the library.json file from a specified folder.
 * @param {string} basepath The base path where the library folders are located.
 * @param {string} folder The folder name to read the library.json from.
 * @returns {object} The parsed content of the library.json file.
 */
export const readLibraryJson = (basepath, folder) => {
  const filePath = path.join(basepath, folder, 'library.json');
  return JSON.parse(readFileSync(filePath, 'utf8'));
};

/**
 * Decompose a library file name into its machine name, major version, and minor version.
 * @param {string} fileName The library file name to decompose.
 * @returns {object} The decomposed parts.
 */
export const decomposeLibraryFileName = (fileName = '') => {
  const parts = fileName.split('-');
  const versionPart = parts.pop();
  const [majorVersion, minorVersion, patchVersion] = versionPart.split('.');
  const machineName = parts.join('-');

  return {
    machineName,
    majorVersion,
    minorVersion,
    patchVersion,
  };
};

/**
 * Decompose an Uber name into its machine name, major version, and minor version.
 * @param {string} uberName The Uber name to decompose.
 * @returns {object} The decomposed parts.
 */
export const decomposeUberName = (uberName = '') => {
  const parts = uberName.split(' ');

  return {
    machineName: parts[0] || null,
    majorVersion: parts[1]?.split('.')[0] ?? null,
    minorVersion: parts[1]?.split('.')[1] ?? null,
    patchVersion: parts[1]?.split('.')[2] ?? null,
  };
};

/**
 * Find H5P dependencies in a semantics chunk.
 * @param {object} semanticsChunk The semantics chunk to search in.
 * @returns {string[]} An array of found H5P dependencies.
 */
export const findH5PDependenciesInSemantics = (semanticsChunk) => {
  let results = [];

  const search = (semanticsChunk) => {
    if (Array.isArray(semanticsChunk)) {
      semanticsChunk.forEach((item) => search(item));
    }
    else if (typeof semanticsChunk === 'object' && semanticsChunk !== null) {
      if (Object.hasOwn(semanticsChunk, 'options') && Array.isArray(semanticsChunk.options)) {
        const uberNames = semanticsChunk.options.filter((option) => /H5P\.[a-zA-Z]+ [0-9]+\.[0-9]+/.test(option));

        results = [...results, ...uberNames];
      }

      for (let key in semanticsChunk) {
        if (Object.hasOwn(semanticsChunk, key)) {
          search(semanticsChunk[key]);
        }
      }
    }
  };

  search(semanticsChunk);
  return results;
};

/**
 * Check whether an H5P machine name is valid.
 * @param {string} machineName The machine name to validate.
 * @returns {boolean} True if valid, false otherwise.
 */
export const isValidMachineName = (machineName) => {
  return typeof machineName === 'string' &&
    machineName.length <= MACHINE_NAME_MAX_LENGTH &&
    REGEXP_MACHINE_NAME_SAFE.test(machineName);
};

/**
 * Check whether library folder name `<machineName>-<major>.<minor>` is valid.
 * @param {string} folderName The folder name to validate.
 * @returns {boolean} True if valid, false otherwise.
 */
export const isValidLibraryFolderName = (folderName) => {
  return typeof folderName === 'string' &&
    REGEXP_LIBRARY_FOLDER_NAME.test(folderName) &&
    isValidMachineName(decomposeLibraryFileName(folderName).machineName);
};

/**
 * Check whether library file or folder name belongs to given library.
 * @param {string} name Library file name (`<machineName>-<major>.<minor>[.<patch>].h5p`) or folder name.
 * @param {string} machineName Machine name to match.
 * @param {string|number} [majorVersion] Major version to match, if given.
 * @param {string|number} [minorVersion] Minor version to match, if given.
 * @returns {boolean} True if the name belongs to the library, false otherwise.
 */
export const matchesLibrary = (name, machineName, majorVersion, minorVersion) => {
  const parts = decomposeLibraryFileName(name);
  if (parts.machineName !== machineName) {
    return false;
  }

  if (majorVersion !== undefined && majorVersion !== null && `${parts.majorVersion}` !== `${majorVersion}`) {
    return false;
  }

  return minorVersion === undefined || minorVersion === null || `${parts.minorVersion}` === `${minorVersion}`;
};

/**
 * Check whether an H5P library file name is valid.
 * @param {string} fileName The library file name to validate.
 * @returns {boolean} True if valid, false otherwise.
 */
export const isValidLibraryFileName = (fileName) => {
  return REGEXP_LIBRARY_FILE_NAME.test(fileName);
};

/**
 * Check whether a machine name matches a pattern: exact name, or prefix with a trailing `*` (e.g. `H5P.*`).
 * @param {string} machineName Machine name to check.
 * @param {string} pattern Pattern to match.
 * @returns {boolean} True if the machine name matches.
 */
export const matchesNamePattern = (machineName, pattern) => {
  return pattern.endsWith('*') ? machineName.startsWith(pattern.slice(0, -1)) : machineName === pattern;
};

/**
 * Check whether a machine name may be installed under an allow/deny policy. Deny wins; no allow list allows all.
 * @param {string} machineName Machine name to check.
 * @param {object} [policy] Policy.
 * @param {string[]} [policy.allow] Allow list; if set (even empty), only matching names are allowed.
 * @param {string[]} [policy.deny] Deny list.
 * @returns {boolean} True if the machine name is allowed.
 */
export const isAllowedByPolicy = (machineName, { allow, deny } = {}) => {
  if ((deny ?? []).some((pattern) => matchesNamePattern(machineName, pattern))) {
    return false;
  }

  return !Array.isArray(allow) || allow.some((pattern) => matchesNamePattern(machineName, pattern));
};
