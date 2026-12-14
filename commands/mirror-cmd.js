import { mkdtempSync, rmSync } from 'fs';
import path from 'path';

import chalk from 'chalk';
import isURL from 'validator/lib/isURL.js';

import UpdateCmd from './update-cmd.js';
import AssetFiles from '../models/asset-files.js';
import Importer from '../models/importer.js';
import Libraries from '../models/libraries.js';
import Manifest from '../models/manifest.js';
import { cleanUpTempFiles } from '../services/fs-utils.js';
import { fetchContentTypeCache, fetchH5PContentType } from '../services/h5p-content-type-hub-utils.js';
import { compareVersions, getMirrorSettings, loadConfig } from '../services/utils.js';
import { decomposeUberName, isValidMachineName } from '../services/h5p-utils.js';

export default class MirrorCmd {

  /**
   * @class
   */
  constructor() {
    this.config = loadConfig();
    this.libraries = new Libraries();
    this.importer = new Importer();
    this.assetFiles = new AssetFiles();
    this.manifest = new Manifest();
  }

  /**
   * Mirror content types from a remote URL. Does not automaticy update the Hub registry and exports!
   * @param {string} url URL to mirror content types from.
   * @param {boolean} referToOrigin If true, does not copy assets locally.
   * @returns {Promise<string[]|null>} Updated uberNames, or null if the mirror could not be fetched.
   */
  async mirror(url, referToOrigin = false) {
    // Instances may be long-lived (server cron), so re-read state that other processes may have changed meanwhile.
    this.libraries.update();
    this.manifest = new Manifest();

    if (!isURL(url)) {
      console.error(chalk.red('Invalid URL for mirroring'));
      return null;
    }

    console.log(chalk.blue(`Mirroring content types from ${url}`));
    const settings = getMirrorSettings(url, this.config);
    const contentTypes = await this.fetchContentTypes(url, referToOrigin, settings);
    if (!contentTypes) {
      return null;
    }

    // Sequentially: items may share dependencies and all of them modify manifest.json and assets/libraries.
    const uberNamesUpdated = [];
    for (const item of contentTypes) {
      // eslint-disable-next-line no-await-in-loop
      const uberName = await this.processContentType(item, url, settings);
      if (uberName !== undefined) {
        uberNamesUpdated.push(uberName);
      }
    }

    const updateCmd = new UpdateCmd();
    // Does not automatically update the Hub registry and exports!
    updateCmd.updateManifest();

    console.log(chalk.blue('Done mirroring content types'));

    cleanUpTempFiles();

    return uberNamesUpdated;
  }

  /**
   * Fetch content types from the remote URL.
   * @param {string} url URL to fetch content types from.
   * @param {boolean} referToOrigin If true, does not copy assets locally.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<object[]>} List of content types.
   */
  async fetchContentTypes(url, referToOrigin, settings) {
    let contentTypes = await fetchContentTypeCache(url, {
      allowedHosts: settings.allowedHosts,
      protocols: settings.protocols,
      allowPrivateNetworks: settings.allowPrivateNetworks,
      maxBytes: settings.limits.registryMaxBytes,
      timeoutMS: settings.limits.registryTimeoutMS,
    });
    if (typeof contentTypes === 'string') {
      console.error(chalk.red(contentTypes));
      return null;
    }

    contentTypes = contentTypes.map((item) => {
      if (referToOrigin) {
        item.referToOrigin = true;
      }
      item.origin = url;
      return item;
    });

    return contentTypes;
  }

  /**
   * Process a single content type.
   * @param {object} item Content type item.
   * @param {string} url URL to mirror content types from.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<string|undefined>} Uber name of the updated content type or undefined if not updated.
   */
  async processContentType(item, url, settings) {
    // item.id is used in URLs and file names, so it must be a safe machine name. TODO: schema validation (B6/B7).
    if (!isValidMachineName(item?.id)) {
      console.error(chalk.red('Skipping content type with invalid machine name'));
      return;
    }

    const remoteVersion = `${item.version.major}.${item.version.minor}.${item.version.patch}`;
    const localVersions = this.libraries
      .getList({ filter: { machineName: item.id } })
      .map((uberName) => {
        const { majorVersion, minorVersion, patchVersion } = decomposeUberName(uberName);
        return `${majorVersion}.${minorVersion}.${patchVersion}`;
      })
      .sort((a, b) => compareVersions(a, b));

    const remoteVersionIsOlder = localVersions.some((localVersion) => compareVersions(remoteVersion, localVersion) < 0);
    if (remoteVersionIsOlder) {
      const manifestEntry = this.manifest.getEntry(item.id);
      manifestEntry.referToOrigin = false;
      this.manifest.updateEntry(manifestEntry);
    }

    const remoteVersionIsNewer = localVersions.length === 0 ||
      localVersions.every((localVersion) => compareVersions(remoteVersion, localVersion) > 0);
    if (!remoteVersionIsNewer) {
      await this.updateLocalMetadata(item, settings);
      return;
    }

    const result = await this.importContentType(item, url, settings);
    if (!result.ok) {
      return;
    }

    // The content type itself may have been kept as installed (e.g. local origin); then keep its metadata as well.
    if (!result.mainInstalled) {
      console.warn(chalk.yellow(`Warning: ${item.id} ${remoteVersion} was not installed, keeping local version`));
      return;
    }

    await this.updateLocalMetadata(item, settings);
    return `${item.id} ${remoteVersion}`;
  }

  /**
   * Import a content type from the remote URL.
   * @param {object} item Content type item from the mirror.
   * @param {string} url URL to mirror content types from.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<{ ok: boolean, installed: string[], mainInstalled: boolean }>} Result of the import.
   */
  async importContentType(item, url, settings) {
    const machineName = item.id;
    const contentTypeURL = url.endsWith('/') ? `${url}${machineName}` : `${url}/${machineName}`;

    // Stream the package into a private temp directory instead of buffering it in memory.
    const downloadFolderPath = mkdtempSync(path.join(this.importer.tempPath, 'download-'));
    const packageFilePath = path.join(downloadFolderPath, 'package.h5p');

    try {
      const error = await fetchH5PContentType(contentTypeURL, packageFilePath, {
        allowedHosts: settings.allowedHosts,
        protocols: settings.protocols,
        allowPrivateNetworks: settings.allowPrivateNetworks,
        maxBytes: settings.limits.packageMaxBytes,
        timeoutMS: settings.limits.packageTimeoutMS,
      });
      if (error) {
        console.error(chalk.red(error));
        return { ok: false, installed: [], mainInstalled: false };
      }

      return await this.importer.import(packageFilePath, {
        mirror: {
          origin: url,
          expected: { machineName, version: item.version },
          policy: settings.policy,
        },
      });
    }
    finally {
      rmSync(downloadFolderPath, { recursive: true, force: true });
    }
  }

  /**
   * Update local metadata for the content type.
   * @param {object} item Content type item.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<void>}
   */
  async updateLocalMetadata(item, settings) {
    this.libraries.update();

    if (!item.referToOrigin) {
      this.updateIconURL(item);
      await this.updateScreenshots(item, settings);
    }

    this.manifest.updateEntry(item);
  }

  /**
   * Update the icon URL for the content type.
   * @param {object} item Entry in manifest.json.
   */
  updateIconURL(item) {
    const localIconURL = this.libraries.getIconURL(item.id);
    if (localIconURL) {
      item.icon = localIconURL;
    }
  }

  /**
   * Update the screenshots for the content type.
   * @param {object} item Entry in manifest.json.
   * @param {object} settings Mirror security settings.
   */
  async updateScreenshots(item, settings) {
    if (!Array.isArray(item.screenshots)) {
      return;
    }

    const screenshots = await Promise.all(
      item.screenshots.map((screenshot, index) => this.updateScreenshotURL(screenshot, item.id, index, settings)),
    );

    // Screenshots that could not be stored locally are dropped instead of linking to the remote host.
    item.screenshots = screenshots.filter((screenshot) => screenshot !== null);
  }

  /**
   * Update the screenshot URL for the content type.
   * @param {object} screenshot Screenshot object.
   * @param {string} machineName Machine name of the content type.
   * @param {number} index Index of the screenshot.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<object|null>} Updated screenshot object, or null if it could not be stored locally.
   */
  async updateScreenshotURL(screenshot, machineName, index, settings) {
    const localName = `${machineName}-screenshot-${index}`;
    const localURL = await this.assetFiles.addFromURL(screenshot.url, localName, {
      allowedHosts: settings.allowedHosts,
      protocols: settings.protocols,
      allowPrivateNetworks: settings.allowPrivateNetworks,
      maxBytes: settings.limits.assetMaxBytes,
      timeoutMS: settings.limits.assetTimeoutMS,
    });
    if (!localURL) {
      return null;
    }

    screenshot.url = localURL;
    return screenshot;
  }
}
