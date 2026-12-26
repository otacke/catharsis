import { readFileSync, statSync, existsSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';

import LibraryOrigins from './library-origins.js';
import { removeDirectorySync } from '../services/fs-utils.js';
import {
  decomposeLibraryFileName,
  decomposeUberName,
  findH5PDependenciesInSemantics,
  getLibraryFolderNames,
  readLibraryJson,
} from '../services/h5p-utils.js';
import { formatErrors, validate } from '../services/schema-utils.js';
import { compareVersions, loadConfig, safeText } from '../services/utils.js';

/**
 * Get the full version of a library. library.json only holds its parts.
 * @param {object} libraryJson Parsed library.json.
 * @param {number} libraryJson.majorVersion Major version.
 * @param {number} libraryJson.minorVersion Minor version.
 * @param {number} libraryJson.patchVersion Patch version.
 * @returns {string} Version, e.g. "1.11.2".
 */
const getVersion = ({ majorVersion, minorVersion, patchVersion }) => {
  return `${majorVersion}.${minorVersion}.${patchVersion}`;
};

export default class Libraries {

  /**
   * @class
   * @param {string} librariesPath Relative path to libraries directory.
   */
  constructor(librariesPath = 'assets/libraries') {
    const dirname = path.dirname(fileURLToPath(import.meta.url));
    this.basepath = path.join(dirname, '..', ...librariesPath.split('/'));
    this.config = loadConfig();

    this.update();
  }

  /**
   * Update library data from the filesystem.
   */
  update() {
    this.data = this.read();
  }

  /**
   * Get the folder names of H5P libraries.
   * @returns {string[]} An array of library folder names.
   */
  getLibraryFolderNames() {
    return getLibraryFolderNames(this.basepath);
  }

  /**
   * Get the base path to the libraries directory.
   * @returns {string} Base path to libraries directory.
   */
  getBasePath() {
    return this.basepath;
  }

  /**
   * Read library.json files from the library folders.
   * @returns {object[]} An array of parsed library.json objects.
   */
  read() {
    // One broken library.json must not break every command, so broken libraries are skipped with a warning.
    return this.getLibraryFolderNames()
      .map((folder) => {
        try {
          const libraryJson = readLibraryJson(this.basepath, folder);
          const result = validate('library-json-security-schema', libraryJson);
          if (!result.valid) {
            throw new Error(formatErrors(result.errors).join('; '));
          }
          return libraryJson;
        }
        catch (error) {
          console.warn(chalk.yellow(
            `Warning: Skipping library ${safeText(folder)} with invalid library.json: ${safeText(error.message)}`,
          ));
          return undefined;
        }
      })
      .filter((libraryJson) => libraryJson !== undefined);
  }

  /**
   * Get the list of libraries in a specific format.
   * @param {object} options Options for filtering the list.
   * @param {boolean} options.runnableOnly If true, only include runnable libraries.
   * @param {object} options.filter Filter options.
   * @param {string} options.filter.machineName Filter by machine name.
   * @returns {string[]} An array of formatted library strings.
   */
  getList(options = {}) {
    options.runnableOnly = options.runnableOnly ?? false;

    let list = this.data;
    if (options.runnableOnly) {
      list = list.filter((libraryJson) => libraryJson.runnable === 1);
    }
    if (options.filter?.machineName) {
      list = list.filter((libraryJson) => libraryJson.machineName === options.filter.machineName);
    }

    return list.map((libraryJson) => {
      const versionString = `${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`;
      return `${libraryJson.machineName} ${versionString}`;
    });
  }

  /**
   * Compile a complete list of dependencies for a given uber name.
   * @param {string} uberName Uber name of the library.
   * @param {string[]} checked List of already checked uber names.
   * @param {string[]} dependencies Accumulated list of dependencies.
   * @returns {string[]} Complete list of dependencies.
   */
  compileTotalDependencyList(uberName, checked = [], dependencies = []) {
    const uberNameForMinorVersion = this.getUbernameForMinorVersion(uberName);
    if (checked.includes(uberNameForMinorVersion)) {
      return dependencies;
    }

    checked.push(uberNameForMinorVersion);

    const myDependencies = this.getDependencies(uberName);
    dependencies.push(...myDependencies);
    dependencies = [...new Set(dependencies)];

    if (checked.length === dependencies.length) {
      return dependencies;
    }

    const toCheck = dependencies.filter((dependency) => !checked.includes(dependency));

    let all = [...dependencies, ...this.compileTotalDependencyList(toCheck[0], checked, dependencies)];
    all = [...new Set(all)];

    return all;
  }

  /**
   * Get direct dependencies for a given uber name.
   * @param {string} uberName Uber name of the library.
   * @param {object} options Options for filtering dependencies.
   * @returns {string[]} List of direct dependencies.
   */
  getDependencies(uberName, options = {}) {
    options.type = options.type ?? 'all';
    const dependencies = [];

    const uberNameForMinorVersion = this.getUbernameForMinorVersion(uberName);
    if (options.type === 'all' || options.type === 'mandatory') {
      dependencies.push(uberNameForMinorVersion);

      const libraryJson = this.getLibraryJson(uberName, { exact: true });
      if (!libraryJson) {
        return [];
      }

      const preloadedDependencies = (libraryJson?.preloadedDependencies ?? []).map(
        (dependency) => `${dependency.machineName} ${dependency.majorVersion}.${dependency.minorVersion}`,
      );
      dependencies.push(...preloadedDependencies);

      const editorDependencies = (libraryJson?.editorDependencies ?? []).map(
        (dependency) => `${dependency.machineName} ${dependency.majorVersion}.${dependency.minorVersion}`,
      );
      dependencies.push(...editorDependencies);
    }

    if (options.type === 'all' || options.type === 'optional') {
      const semantics = this.getSemanticsJson(uberName);
      if (semantics) {
        const semanticsDependencies = findH5PDependenciesInSemantics(semantics);
        dependencies.push(...semanticsDependencies);
      }
    }

    return [...new Set(dependencies)];
  }

  /**
   * Get the uber name formatted for minor version.
   * @param {string} uberName Uber name of the library.
   * @returns {string} Uber name formatted for minor version.
   */
  getUbernameForMinorVersion(uberName) {
    const { machineName, majorVersion, minorVersion } = decomposeUberName(uberName);
    if (!majorVersion || !minorVersion) {
      const library = this.getLibraryJson(uberName);
      return `${machineName} ${library.majorVersion}.${library.minorVersion}`;
    }

    return `${machineName} ${majorVersion}.${minorVersion}`;
  }

  /**
   * Check whether the library is an editor library.
   * @param {string} uberName Uber name of the library.
   * @returns {boolean} True if the library is an editor library, false otherwise.
   */
  isEditorLibrary(uberName) {
    // Starting the ubername with H5PEditor is merely a convention.
    if (!uberName.startsWith('H5PEditor.')) {
      return false;
    }

    const libraryJson = this.getLibraryJson(uberName);
    if (!libraryJson) {
      return false;
    }

    if (libraryJson.runnable === 1) {
      return false;
    }

    const semantics = this.getSemanticsJson(uberName);
    if (!semantics) {
      return true;
    }

    return false;
  }

  /**
   * Remove a library folder from the filesystem.
   * @param {string} libraryFileName The name of the library file to remove.
   */
  remove(libraryFileName) {
    const { machineName, majorVersion, minorVersion } = decomposeLibraryFileName(libraryFileName);
    // The caller names the exact folder to remove, so resolve the exact version, not the latest one.
    const folderPath = this.getFolderPath(`${machineName} ${majorVersion}.${minorVersion}`, { exact: true });
    if (!folderPath) {
      return;
    }

    // Read first, so an invalid provenance store stops the removal before anything is deleted.
    // An invalid store throws here; the caller catches it and reports the error without deleting anything.
    const origins = new LibraryOrigins();

    removeDirectorySync(folderPath);

    origins.remove(path.basename(folderPath));
    origins.write();

    this.update();
  }

  /**
   * Get the date of the library folder.
   * @param {string} machineName The machine name of the library.
   * @returns {Date|undefined} The date of the library folder or undefined if not found.
   */
  getFileDate(machineName) {
    const libraryJson = this.getLibraryJson(machineName);
    if (!libraryJson) {
      return;
    }

    let folder = `${machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`;
    if (!existsSync(path.join(this.basepath, folder))) {
      folder = `${machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}`;
    }
    if (!existsSync(path.join(this.basepath, folder))) {
      return;
    }

    return statSync(path.join(this.basepath, folder)).mtime;
  }

  /**
   * Get the list of machine names of all content types.
   * @returns {string[]} An array of unique machine names.
   */
  getMachineNamesOfContentTypes() {
    return this.data
      .filter((library) => library.runnable === 1 && library.machineName)
      .map((library) => library.machineName)
      .filter((machineName, index, self) => self.indexOf(machineName) === index); // Remove duplicates
  }

  /**
   * Get library.json for the uber name or latest version found for machine name.
   * @param {string} uberName Uber name or machine name of the library.
   * @param {object} options Options for getting the library.json.
   * @param {boolean} options.exact If true, return the exact version specified in the uber name.
   * @returns {object} Library.json of the requested/latest version.
   */
  getLibraryJson(uberName, options = {}) {
    options.exact = options.exact ?? false;

    const { machineName, majorVersion, minorVersion } = decomposeUberName(uberName);

    let libraryJson;
    if (majorVersion && minorVersion) {
      libraryJson = this.data.find((library) => {
        return library.machineName === machineName &&
          library.majorVersion.toString() === majorVersion &&
          library.minorVersion.toString() === minorVersion;
      });
    }

    if (libraryJson) {
      return libraryJson;
    }
    else if (options.exact) {
      return undefined;
    }

    return this.data
      .filter((library) => library.machineName === machineName)
      .reduce((latestLibrary, library) => {
        if (!latestLibrary || compareVersions(getVersion(library), getVersion(latestLibrary)) > 0) {
          return library;
        }

        return latestLibrary;
      }, undefined);
  }

  /**
   * Get library.json objects for multiple machine names.
   * @param {string[]} machineNames An array of machine names.
   * @returns {object[]} An array of library.json objects.
   */
  getLibraryJsons(machineNames) {
    return machineNames
      .map((machineName) => this.getLibraryJson(machineName))
      .filter((libraryJson) => libraryJson !== undefined);
  }

  /**
   * Get the semantics.json file for the library specified by the uber name.
   * @param {string} uberName Uber name of the library.
   * @returns {object|undefined} Parsed semantics.json object or undefined if not found.
   */
  getSemanticsJson(uberName) {
    const { machineName, majorVersion, minorVersion } = decomposeUberName(uberName);

    const libraryJson = this.getLibraryJson(machineName);
    if (!libraryJson) {
      return;
    }

    let folder =
      `${machineName}-${majorVersion ?? libraryJson.majorVersion}.${minorVersion ?? libraryJson.minorVersion}`;

    let filePath = path.join(this.basepath, folder, 'semantics.json');

    if (!existsSync(filePath)) {
      folder = `${machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`;
      filePath = path.join(this.basepath, folder, 'semantics.json');
    }

    if (!existsSync(filePath)) {
      return;
    }

    return JSON.parse(readFileSync(filePath, 'utf8'));
  }

  /**
   * Check whether the library provides an icon.
   * @param {string} machineName Machine name of the library.
   * @returns {boolean} True if the library has an icon, false otherwise.
   */
  hasIcon(machineName) {
    const libraryJson = this.getLibraryJson(machineName);
    if (!libraryJson) {
      return false;
    }

    const folder = `${machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}`;

    return existsSync(path.join(this.basepath, folder, 'icon.svg'));
  }

  /**
   * Get the icon URL for the library specified by the machine name.
   * @param {string} machineName Machine name of the library.
   * @returns {string|undefined} Icon URL or undefined if not found.
   */
  getIconURL(machineName) {
    const libraryJson = this.getLibraryJson(machineName);
    if (!libraryJson) {
      return;
    }

    let iconURL;
    if (this.hasIcon(machineName)) {
      const base = `${this.config.protocol}://${this.config.domain ?? this.config.hostname}`;
      iconURL = `${base}/libraries/${machineName}-${libraryJson.majorVersion}.${libraryJson.minorVersion}/icon.svg`;
    }

    return iconURL;
  }

  /**
   * Get the folder path for the library specified by the uber name.
   * @param {string} uberName Uber name of the library.
   * @param {object} options Options for getting the folder path.
   * @param {boolean} options.exact If true, return the folder path only if the exact version exists.
   * @returns {string|undefined} Folder path or undefined if not found.
   */
  getFolderPath(uberName, options = {}) {
    const { machineName, majorVersion, minorVersion } = decomposeUberName(uberName);

    const libraryJson = options.exact ?
      this.getLibraryJson(uberName, { exact: true }) :
      this.getLibraryJson(machineName);

    if (!libraryJson) {
      return;
    }

    // TODO: Would be safer to have this.
    // if (
    //   majorVersion !== libraryJson.majorVersion.toString() ||
    //   minorVersion !== libraryJson.minorVersion.toString()
    // ) {
    //   return;
    // }

    const version = `${libraryJson.majorVersion}.${libraryJson.minorVersion}`;
    const folderPath = path.join(this.basepath, `${machineName}-${version}`);
    if (!existsSync(folderPath)) {
      return;
    }

    return folderPath;
  }

  /**
   * Get the latest library version that is served for the machine name.
   * @param {string} machineName Machine name of the library.
   * @returns {string|undefined} Latest version string or undefined if not found.
   */
  getLatestVersion(machineName) {
    const libraryJson = this.getLibraryJson(machineName);
    if (!libraryJson) {
      return;
    }

    return `${libraryJson.majorVersion}.${libraryJson.minorVersion}.${libraryJson.patchVersion}`;
  }
}
