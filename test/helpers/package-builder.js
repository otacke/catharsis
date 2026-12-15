import AdmZip from 'adm-zip';

/**
 * Convert content to a Buffer.
 * @param {string|Buffer|Uint8Array} content Content.
 * @returns {Buffer} The content as a Buffer.
 */
const toBuffer = (content) => {
  return Buffer.isBuffer(content) ? content : Buffer.from(String(content));
};

/**
 * Build an H5P package (.h5p zip) in memory. Each library becomes a folder `<machineName>-<major>.<minor>`
 * with a library.json; semantics.json and extra files are added as given. No binary fixtures are committed.
 * @param {object} [options] Options.
 * @param {object[]} [options.libraries] Libraries to include. Each library: { machineName, version, deps,
 *   semantics, files, ...rest }. `version` is "major.minor.patch"; `deps` becomes preloadedDependencies;
 *   `semantics` becomes semantics.json; `files` maps relative paths to content; `...rest` is merged into
 *   library.json (e.g. runnable, title, coreApi).
 * @returns {Buffer} The package.
 */
export const buildPackage = ({ libraries = [] } = {}) => {
  const zip = new AdmZip();

  libraries.forEach((library) => {
    const { machineName, version, deps, semantics, files, ...rest } = library;
    const [major, minor, patch] = String(version).split('.').map(Number);
    const folderName = `${machineName}-${major}.${minor}`;

    const libraryJson = {
      machineName,
      majorVersion: major,
      minorVersion: minor,
      patchVersion: patch,
      ...rest,
    };
    if (deps !== undefined) {
      libraryJson.preloadedDependencies = deps;
    }

    zip.addFile(`${folderName}/library.json`, Buffer.from(JSON.stringify(libraryJson, null, 2)));

    if (semantics !== undefined) {
      zip.addFile(`${folderName}/semantics.json`, Buffer.from(JSON.stringify(semantics, null, 2)));
    }

    Object.entries(files ?? {}).forEach(([entryPath, content]) => {
      zip.addFile(`${folderName}/${entryPath}`, toBuffer(content));
    });
  });

  return zip.toBuffer();
};

/**
 * Standard fixture libraries: H5P.Main 1.0.x (runnable, depends on H5P.Dep 1.0, semantics option H5P.Opt 1.0)
 * plus H5P.Extra 1.0 (unreachable). A local `libraries add` installs all four.
 * @param {number} [patch] Patch version of H5P.Main, e.g. 1 for 1.0.1.
 * @returns {object[]} Library definitions for buildPackage.
 */
export const standardLibraries = (patch = 0) => {
  return [
    {
      machineName: 'H5P.Main',
      version: `1.0.${patch}`,
      runnable: 1,
      title: 'Main content type',
      deps: [{ machineName: 'H5P.Dep', majorVersion: 1, minorVersion: 0 }],
      semantics: [{ type: 'library', name: 'library', options: ['H5P.Opt 1.0'] }],
    },
    { machineName: 'H5P.Dep', version: '1.0.0', runnable: 0, title: 'Dependency' },
    { machineName: 'H5P.Opt', version: '1.0.0', runnable: 0, title: 'Optional widget' },
    { machineName: 'H5P.Extra', version: '1.0.0', runnable: 0, title: 'Unreachable library' },
  ];
};

/**
 * Build a package with raw ZIP entries, for importer rejection tests. adm-zip normalizes names passed to
 * addFile (it strips "../" and converts backslashes), so crafted names are set on the entry afterwards.
 * @param {object[]} entries Entries: { name, content, symlink?, compress? }. `symlink: true` sets the Unix
 *   symlink file-type bits; `compress: false` stores the entry uncompressed.
 * @returns {Buffer} The package.
 */
export const buildPackageWithEntries = (entries = []) => {
  const zip = new AdmZip();

  entries.forEach((entry) => {
    zip.addFile(entry.name, toBuffer(entry.content));
  });

  zip.getEntries().forEach((zipEntry, index) => {
    const entry = entries[index];
    if (entry.name !== undefined) {
      zipEntry.entryName = entry.name;
    }
    if (entry.symlink) {
      // The upper 16 bits of the external attributes hold the Unix file mode; 0o120777 is a symlink.
      zipEntry.header.attr = (0o120777 << 16) >>> 0;
    }
    if (entry.compress === false) {
      zipEntry.header.method = 0; // Stored, no compression.
    }
  });

  return zip.toBuffer();
};
