import crypto from 'crypto';

import { safeFetchBuffer, safeFetchToFile } from './safe-fetch.js';

/**
 * Fetch list of available content types from the specified URL.
 * @param {string} url URL to fetch the content types list from.
 * @param {object} [settings] Fetch settings (allowedHosts, protocols, allowPrivateNetworks, maxBytes, timeoutMS).
 * @returns {Promise<{ ok: true, data: object[] }|{ ok: false, error: string }>} Content types, or an error message.
 */
export const fetchContentTypeCache = async (url, settings = {}) => {
  const uuid = crypto.randomUUID();

  // URL-encoded like H5P core; hub-api.h5p.org answers multipart requests sent by fetch with 404.
  const body = new URLSearchParams({ uuid });

  try {
    const buffer = await safeFetchBuffer(url, { method: 'POST', body, ...settings });
    const data = JSON.parse(buffer.toString('utf8'));
    if (!Array.isArray(data?.contentTypes)) {
      return { ok: false, error: 'Error fetching content types: Response does not contain a list of content types' };
    }

    return { ok: true, data: data.contentTypes };
  }
  catch (error) {
    return { ok: false, error: `Error fetching content types: ${error.message}` };
  }
};

/**
 * Fetch H5P content type from specified URL and stream it to a file.
 * @async
 * @param {string} url URL to fetch the content type from.
 * @param {string} filePath Path of the file to write the package to.
 * @param {object} [settings] Fetch settings (allowedHosts, protocols, allowPrivateNetworks, maxBytes, timeoutMS).
 * @returns {Promise<string|undefined>} Undefined on success, or an error message.
 */
export const fetchH5PContentType = async (url, filePath, settings = {}) => {
  try {
    // The hub serves packages via GET only; its CDN rejects POST requests.
    await safeFetchToFile(url, filePath, { method: 'GET', ...settings });
  }
  catch (error) {
    return `Error downloading content type: ${error.message}`;
  }
};
