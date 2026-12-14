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
import { formatErrors, validate } from '../services/schema-utils.js';
import { compareVersions, getMirrorSettings, loadConfig, normalizeText, safeText } from '../services/utils.js';
import { decomposeUberName, isValidMachineName } from '../services/h5p-utils.js';

/**
 * Normalize a URL from a mirror: null becomes "" and characters like spaces get encoded. Invalid URLs stay as they are.
 * @param {string|null} value URL to normalize.
 * @returns {string|null} Normalized URL; validation decides afterwards whether it is acceptable.
 */
const normalizeUrl = (value) => {
  if (value === null) {
    return '';
  }

  if (typeof value !== 'string' || value === '') {
    return value;
  }

  try {
    return new URL(value).href;
  }
  catch {
    return value;
  }
};

/**
 * Normalize URL fields of a mirror item in place before validation (hub-api.h5p.org sends spaces and null).
 * @param {object} item Content type item.
 */
const normalizeUrls = (item) => {
  ['icon', 'example', 'tutorial'].forEach((key) => {
    if (Object.hasOwn(item, key)) {
      item[key] = normalizeUrl(item[key]);
    }
  });

  if (Array.isArray(item.screenshots)) {
    item.screenshots.forEach((screenshot) => {
      if (screenshot !== null && typeof screenshot === 'object') {
        screenshot.url = normalizeUrl(screenshot.url);
      }
    });
  }
};

/**
 * Normalize the free-text fields of a content type item from a mirror in place, see normalizeText.
 * @param {object} item Content type item (already validated).
 */
const normalizeTexts = (item) => {
  ['title', 'summary', 'description', 'owner'].forEach((key) => {
    if (typeof item[key] === 'string') {
      item[key] = normalizeText(item[key]);
    }
  });

  ['keywords', 'categories'].forEach((key) => {
    if (Array.isArray(item[key])) {
      item[key] = item[key].map(normalizeText).filter((text) => text !== '');
    }
  });

  (item.screenshots ?? []).forEach((screenshot) => {
    if (typeof screenshot.alt === 'string') {
      screenshot.alt = normalizeText(screenshot.alt);
    }
  });
};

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
   * @param {object} [options] Options.
   * @param {boolean} [options.insecure] If true, allow http for a mirror that is not configured with allowInsecure.
   * @returns {Promise<string[]|null>} Updated uberNames, or null if the mirror could not be fetched.
   */
  async mirror(url, referToOrigin = false, { insecure = false } = {}) {
    // Instances may be long-lived (server cron), so re-read state that other processes may have changed meanwhile.
    this.libraries.update();
    this.manifest = new Manifest();

    // No TLD required, so intranet mirrors like https://hub/ remain possible.
    const urlOptions = { require_protocol: true, require_valid_protocol: true, require_tld: false };
    if (!isURL(url, { ...urlOptions, protocols: ['http', 'https'] })) {
      console.error(chalk.red('Invalid URL for mirroring'));
      return null;
    }

    const settings = getMirrorSettings(url, this.config, { insecure });
    if (!isURL(url, { ...urlOptions, protocols: settings.protocols })) {
      console.error(chalk.red(
        'Error: Mirror URLs must use https. To allow http anyway, set "allowInsecure" for this mirror ' +
        'or use the option "insecure".',
      ));
      return null;
    }

    if (new URL(url).protocol === 'http:') {
      console.warn(chalk.bgRed.white(' WARNING ') + chalk.red(
        ` Mirroring over insecure http from ${url}. Anyone on the network path can tamper with what gets installed!`,
      ));
    }

    console.log(chalk.blue(`Mirroring content types from ${url}`));
    const contentTypes = await this.fetchContentTypes(url, referToOrigin, settings);
    if (!contentTypes) {
      return null;
    }

    // Sequentially: items may share dependencies and all of them modify manifest.json and assets/libraries.
    const uberNamesUpdated = [];
    for (const item of contentTypes) {
      // One broken item must not stop the whole run.
      try {
        // eslint-disable-next-line no-await-in-loop
        const uberName = await this.processContentType(item, url, settings);
        if (uberName !== undefined) {
          uberNamesUpdated.push(uberName);
        }
      }
      catch (error) {
        console.error(chalk.red(`Error: Skipping content type ${safeText(item.id)}: ${safeText(error.message)}`));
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
   * @returns {Promise<object[]|null>} List of valid content types, or null if the list could not be fetched.
   */
  async fetchContentTypes(url, referToOrigin, settings) {
    const result = await fetchContentTypeCache(url, {
      allowedHosts: settings.allowedHosts,
      protocols: settings.protocols,
      allowPrivateNetworks: settings.allowPrivateNetworks,
      maxBytes: settings.limits.registryMaxBytes,
      timeoutMS: settings.limits.registryTimeoutMS,
    });
    if (!result.ok) {
      console.error(chalk.red(safeText(result.error)));
      return null;
    }

    return result.data
      .filter((item, index) => {
        if (item === null || typeof item !== 'object' || Array.isArray(item)) {
          console.warn(chalk.yellow(`Warning: Skipping content type #${index}: not an object`));
          return false;
        }

        // Local-only fields; only the admin (config/CLI) decides about them, never the mirror.
        delete item.origin;
        delete item.referToOrigin;

        normalizeUrls(item);

        // Coerces numeric strings, removes unknown properties and fills defaults in place.
        const result = validate('hub-content-types-schema', { contentTypes: [item] }, { mode: 'sanitize' });
        if (!result.valid) {
          console.warn(chalk.yellow(`Warning: Skipping invalid content type #${index}:`));
          formatErrors(result.errors).forEach((message) => console.warn(chalk.yellow(`- ${message}`)));
          return false;
        }

        return true;
      })
      .map((item) => {
        normalizeTexts(item);
        item.origin = url;
        if (referToOrigin) {
          item.referToOrigin = true;
        }
        return item;
      });
  }

  /**
   * Process a single content type.
   * @param {object} item Content type item.
   * @param {string} url URL to mirror content types from.
   * @param {object} settings Mirror security settings.
   * @returns {Promise<string|undefined>} Uber name of the updated content type or undefined if not updated.
   */
  async processContentType(item, url, settings) {
    // item.id is used in URLs and file names; checked again here in case items do not come from fetchContentTypes.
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
      if (manifestEntry) {
        manifestEntry.referToOrigin = false;
        this.manifest.updateEntry(manifestEntry);
      }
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
        console.error(chalk.red(safeText(error)));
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
