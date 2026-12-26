import crypto from 'crypto';
import { readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

import chalk from 'chalk';
import express from 'express';
import { rateLimit } from 'express-rate-limit';
import multer from 'multer';
import cron from 'node-cron';

import Manifest from '../models/manifest.js';
import MirrorCmd from './mirror-cmd.js';
import UpdateCmd, { updateServedData } from './update-cmd.js';
import { assertPathInside, cleanUpTempFiles, removePidFile } from '../services/fs-utils.js';
import {
  acquireLock,
  ASSETS_LOCK,
  getLockedMessage,
  releaseAllLocks,
  withLock,
} from '../services/lock-utils.js';
import {
  decomposeLibraryFileName,
  isValidLibraryFileName,
  isValidLibraryFolderName,
  isValidMachineName,
  matchesLibrary,
} from '../services/h5p-utils.js';
import {
  HTTP_STATUS_BAD_REQUEST,
  HTTP_STATUS_FOUND,
  HTTP_STATUS_INTERNAL_SERVER_ERROR,
  HTTP_STATUS_NOT_FOUND,
  HTTP_STATUS_PAYLOAD_TOO_LARGE,
  HTTP_STATUS_TOO_MANY_REQUESTS,
  IMAGE_FILE_EXTENSIONS,
  REQUEST_MAX_BYTES,
  REQUEST_MAX_FIELDS,
} from '../services/constants.js';
import { isUrl } from '../services/schema-utils.js';
import { compareVersions, getLocalIPAddress, isValidUUID, loadConfig, safeText } from '../services/utils.js';

/** @constant {number} SHUTDOWN_TIMEOUT_MS Timeout for forced shutdown. */
const SHUTDOWN_TIMEOUT_MS = 10000;

/** @constant {RegExp} REGEXP_ASSET_FILE Allowed file names below /files (image extension allowlist). */
const REGEXP_ASSET_FILE = new RegExp(
  `^/[A-Za-z0-9_](?:[A-Za-z0-9_.-]*[A-Za-z0-9_])?\\.(?:${IMAGE_FILE_EXTENSIONS.join('|')})$`,
  'i',
);

/** @constant {object} STATIC_OPTIONS Options for serving static files. */
const STATIC_OPTIONS = { dotfiles: 'deny', index: false, redirect: false, fallthrough: false };

/** @constant {object} SECURITY_HEADERS Headers sent with every response. */
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Content-Security-Policy': 'default-src \'none\'; img-src \'self\' data:; style-src \'unsafe-inline\'; sandbox',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'Referrer-Policy': 'no-referrer',
};

/**
 * Get the HTTP status for an error of the multipart parser. All of them are caused by the request.
 * @param {Error} error Error from multer or its parser, which reports malformed bodies as plain errors.
 * @returns {number} HTTP status.
 */
const getMultipartErrorStatus = (error) => {
  const isLimitError = error instanceof multer.MulterError &&
    error.code.startsWith('LIMIT_') && error.code !== 'LIMIT_UNEXPECTED_FILE';

  return isLimitError ? HTTP_STATUS_PAYLOAD_TOO_LARGE : HTTP_STATUS_BAD_REQUEST;
};

class H5PServer {

  /**
   * @class
   */
  constructor() {
    this.config = loadConfig();

    this.dirname = path.dirname(fileURLToPath(import.meta.url));

    this.app = express();
    this.multipartParser = multer({ limits: { fields: REQUEST_MAX_FIELDS, fieldSize: REQUEST_MAX_BYTES } }).none();

    this.cronJobs = [];
    this.mirrorQueue = Promise.resolve();
    this.pendingMirrorURLs = new Set();
    this.mirror = new MirrorCmd();
    this.update = new UpdateCmd();
    this.hubRegistryCache = null;

    this.server = null;
  }

  /**
   * Start cron jobs.
   */
  startCronJobs() {
    (this.config.mirrors ?? []).forEach((mirror) => {
      console.log(chalk.blue(`Scheduling mirroring for ${mirror.url}`));

      const cronJob = cron.schedule(mirror.cron, () => {
        try {
          this.queueMirrorRun(mirror);
        }
        catch (error) {
          console.error(chalk.red(`Error mirroring ${mirror.url}: ${safeText(error?.message ?? error)}`));
        }
      });

      this.cronJobs.push(cronJob);
      cronJob.start();
    });
  }

  /**
   * Queue a mirror run.
   * @param {object} mirror Mirror configuration.
   */
  queueMirrorRun(mirror) {
    // Serialize runs; skip only if this mirror is already pending or another process holds the assets lock.
    if (this.pendingMirrorURLs.has(mirror.url)) {
      console.warn(chalk.yellow(`Mirroring ${mirror.url} is still queued or running. Skipping this run.`));
      return;
    }

    this.pendingMirrorURLs.add(mirror.url);

    this.mirrorQueue = this.mirrorQueue
      .then(async () => {
        const lock = await withLock(ASSETS_LOCK, async () => {
          const uberNamesUpdated = await this.mirror.mirror(mirror.url, mirror.referToOrigin ?? false);
          // null means the mirror could not be fetched; keep the currently served data instead of rebuilding it.
          if (uberNamesUpdated !== null) {
            await updateServedData(uberNamesUpdated);
          }
        });

        if (!lock.acquired) {
          console.warn(chalk.yellow(`Skipping mirroring ${mirror.url}. ${getLockedMessage(lock)}`));
        }
      })
      .catch((error) => {
        console.error(chalk.red(`Error mirroring ${mirror.url}: ${safeText(error?.message ?? error)}`));
      })
      .finally(() => {
        this.pendingMirrorURLs.delete(mirror.url);
      });
  }

  /**
   * Stop cron jobs.
   */
  stopCronJobs() {
    if (!this.cronJobs.length) {
      return;
    }

    console.log(chalk.blue('Unscheduling mirroring'));
    this.cronJobs.forEach((job) => {
      job.stop();
    });
    this.cronJobs = [];
  }

  /**
   * Set up routes and middleware
   */
  setupMiddleware() {
    this.app.disable('x-powered-by');

    // Apply trust proxy setting so req.ip reflects the real client IP behind a reverse proxy.
    this.app.set('trust proxy', this.config.trustProxy);

    this.app.use((req, res, next) => {
      res.set(SECURITY_HEADERS);
      next();
    });

    const rateLimiter = rateLimit({
      windowMs: this.config.rateLimitWindowMS,
      max: this.config.rateLimitMaxRequests,
      message: { error: 'Too many requests from this IP, please try again later.' },
      statusCode: HTTP_STATUS_TOO_MANY_REQUESTS,
      standardHeaders: true,
      legacyHeaders: false,
    });
    this.app.use(rateLimiter);

    this.setupStaticRoutes();

    this.app.use(express.urlencoded({ extended: true, limit: REQUEST_MAX_BYTES }));
  }

  /**
   * Set up routes for static files. Only serve what hub clients need: library icons and screenshot images.
   */
  setupStaticRoutes() {
    const librariesPath = path.join(this.dirname, '..', 'assets', 'libraries');
    const filesPath = path.join(this.dirname, '..', 'assets', 'files');

    this.app.get('/libraries/:folder/icon.svg', (req, res) => {
      const { folder } = req.params;
      if (!isValidLibraryFolderName(folder)) {
        return res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'File not found' });
      }

      res.sendFile('icon.svg', { root: path.join(librariesPath, folder), dotfiles: 'deny' }, (error) => {
        if (error && !res.headersSent) {
          res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'File not found' });
        }
      });
    });

    this.app.use('/libraries', (req, res) => {
      res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'File not found' });
    });

    this.app.use(
      '/files',
      (req, res, next) => {
        if (!REGEXP_ASSET_FILE.test(req.path)) {
          return res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'File not found' });
        }
        next();
      },
      express.static(filesPath, STATIC_OPTIONS),
      // Static file errors (missing file, unsupported method, ...) must not reach the default handler with stack.
      (err, req, res, next) => {
        if (res.headersSent) {
          return next(err);
        }
        const status = err.status ?? err.statusCode ?? HTTP_STATUS_NOT_FOUND;
        res.status(status).json({ error: status === HTTP_STATUS_NOT_FOUND ? 'File not found' : 'Invalid request' });
      },
    );
  }

  /**
   * Parse a multipart body, marking errors as client errors for the final error handler.
   * @param {Request} req Request object.
   * @param {Response} res Response object.
   * @param {function(Error=): void} next Next handler.
   */
  parseMultipart(req, res, next) {
    this.multipartParser(req, res, (error) => {
      if (error) {
        error.status = getMultipartErrorStatus(error);
      }
      next(error);
    });
  }

  /**
   * Configure API routes
   */
  setupRoutes() {
    this.app.get('/sites', this.handleGetSites.bind(this));
    this.app.post('/sites', this.handlePostSites.bind(this));

    this.app.get('/content-types', this.parseMultipart.bind(this), this.handleGetHubRegistry.bind(this));
    this.app.post('/content-types', this.parseMultipart.bind(this), this.handleGetHubRegistry.bind(this));

    // Optional stricter rate limiter for package downloads.
    if (this.config.downloadRateLimitMaxRequests) {
      const downloadRateLimiter = rateLimit({
        windowMs: this.config.rateLimitWindowMS,
        max: this.config.downloadRateLimitMaxRequests,
        message: { error: 'Too many download requests from this IP, please try again later.' },
        statusCode: HTTP_STATUS_TOO_MANY_REQUESTS,
        standardHeaders: true,
        legacyHeaders: false,
      });
      this.app.get('/content-types/:machineName', downloadRateLimiter, this.handleGetContentType.bind(this));
      this.app.post('/content-types/:machineName', downloadRateLimiter, this.handleGetContentType.bind(this));
    }
    else {
      this.app.get('/content-types/:machineName', this.handleGetContentType.bind(this));
      this.app.post('/content-types/:machineName', this.handleGetContentType.bind(this));
    }
  }

  /**
   * Set up the 404 fallback and the final error handler. Must be registered after all routes.
   */
  setupErrorHandlers() {
    this.app.use((req, res) => {
      res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'Not found' });
    });

    this.app.use((err, req, res, next) => {
      const status = err?.status ?? err?.statusCode;
      const isClientError = status >= HTTP_STATUS_BAD_REQUEST && status < HTTP_STATUS_INTERNAL_SERVER_ERROR;

      // Clients control how often these occur, so they are not logged.
      if (!isClientError) {
        console.error(chalk.red('Unhandled error:'), err);
      }

      if (res.headersSent) {
        return next(err);
      }

      if (isClientError) {
        const error = status === HTTP_STATUS_PAYLOAD_TOO_LARGE ? 'Request too large' : 'Invalid request';
        return res.status(status).json({ error });
      }

      res.status(HTTP_STATUS_INTERNAL_SERVER_ERROR).json({ error: 'Internal server error' });
    });
  }

  /**
   * Handle GET /sites.
   * @param {Request} req Request object.
   * @param {Response} res Response object.
   */
  handleGetSites(req, res) {
    res.json({ uuid: crypto.randomUUID() });
  }

  /**
   * Handle POST /sites.
   * @param {Request} req Request object.
   * @param {Response} res Response object.
   */
  handlePostSites(req, res) {
    res.json({ uuid: crypto.randomUUID() });
  }

  /**
   * Get the hub registry data, cached in memory and reloaded when the file changes.
   * @returns {object} The hub registry data.
   */
  getHubRegistry() {
    const filePath = path.join(this.dirname, '..', 'assets', 'hub-registry.json');
    const { mtimeMs } = statSync(filePath);

    if (!this.hubRegistryCache || this.hubRegistryCache.mtimeMs !== mtimeMs) {
      this.hubRegistryCache = {
        data: JSON.parse(readFileSync(filePath, 'utf8')),
        mtimeMs,
      };
    }

    return this.hubRegistryCache.data;
  }

  /**
   * Handle POST /content-types.
   * @param {Request} req Request object.
   * @param {Response} res Response object.
   * @returns {object|undefined} JSON response.
   */
  handleGetHubRegistry(req, res) {
    const uuid = req.body?.uuid ?? req.query?.uuid;

    if (uuid === undefined) {
      return res.status(HTTP_STATUS_BAD_REQUEST).json({
        error: 'Missing "uuid" field. Send it form-encoded or as a query parameter.',
      });
    }

    if (!isValidUUID(uuid)) {
      return res.status(HTTP_STATUS_BAD_REQUEST).json({
        error: 'Invalid UUID. Expected 8-4-4-4-12 hexadecimal digits, e.g. 550e8400-e29b-41d4-a716-446655440000.',
      });
    }

    res.json(this.getHubRegistry());
  }

  /**
   * Handle POST /content-types/:machineName
   * @param {Request} req Request object.
   * @param {Response} res Response object.
   * @returns {object|undefined} JSON response.
   */
  handleGetContentType(req, res) {
    if (!req.params?.machineName || !isValidMachineName(req.params.machineName)) {
      return res.status(HTTP_STATUS_BAD_REQUEST).json({ error: 'Invalid machine name' });
    }

    const { machineName } = req.params;
    const manifest = new Manifest();
    const entry = manifest.getEntry(machineName);
    if (entry?.referToOrigin && this.isRedirectableOrigin(entry.origin)) {
      return res.redirect(HTTP_STATUS_FOUND, `${entry.origin}/${machineName}`);
    }

    const exportsPath = path.join(this.dirname, '..', 'assets', 'exports');
    const exportFiles = readdirSync(exportsPath);

    // Exports of older minor versions may still exist, so pick the latest one.
    const getVersion = (file) => {
      const { majorVersion, minorVersion, patchVersion } = decomposeLibraryFileName(file);
      return `${majorVersion}.${minorVersion}.${patchVersion}`;
    };
    const exportFile = exportFiles
      .filter((file) => isValidLibraryFileName(file) && matchesLibrary(file, machineName))
      .sort((a, b) => compareVersions(getVersion(b), getVersion(a)))[0];
    if (!exportFile) {
      return res.status(HTTP_STATUS_NOT_FOUND).json({ error: 'Export not found' });
    }

    let resolvedPath;
    try {
      resolvedPath = assertPathInside(exportsPath, path.join(exportsPath, exportFile));
    }
    catch {
      return res.status(HTTP_STATUS_BAD_REQUEST).json({ error: 'Invalid file path' });
    }

    res.download(resolvedPath);
  }

  /**
   * Check whether requests may be redirected to an origin: https, or http for a configured mirror with allowInsecure.
   * @param {string} origin Origin URL from manifest.json.
   * @returns {boolean} True if the origin is safe to redirect to.
   */
  isRedirectableOrigin(origin) {
    if (isUrl(origin, ['https'])) {
      return true;
    }

    const mirror = (this.config.mirrors ?? []).find((mirror) => mirror.url === origin);
    return Boolean(mirror?.allowInsecure) && isUrl(origin, ['http']);
  }

  /**
   * Set up signal handlers for graceful shutdown
   */
  setupSignalHandlers() {
    process.on('SIGINT', this.shutdown.bind(this));
    process.on('SIGTERM', this.shutdown.bind(this));
  }

  /**
   * Log stray errors instead of letting them terminate the process.
   */
  setupProcessHandlers() {
    process.on('unhandledRejection', (reason) => {
      console.error(chalk.red('Unhandled promise rejection:'), reason);
    });

    process.on('uncaughtException', (error) => {
      console.error(chalk.red('Uncaught exception:'), error);
    });
  }

  /**
   * Gracefully shut down the server
   */
  shutdown() {
    this.stopCronJobs();

    // Do not pull temporary files from under a separate CLI run that holds the assets lock.
    const lock = acquireLock(ASSETS_LOCK);
    if (lock.acquired || lock.pid === process.pid) {
      console.log(chalk.blue('Cleaning up temporary files'));
      cleanUpTempFiles();
    }

    removePidFile(this.config.pidFile, process.pid);

    // Only releases locks held by this process, never a lock of a separate CLI run.
    releaseAllLocks();

    console.log(chalk.blue('H5P Content Type Hub Server stopping...'));
    this.server.close(() => {
      console.log(chalk.blue('H5P Content Type Hub Server stopped successfully.'));
      process.exit(0);
    });

    setTimeout(() => {
      console.error('Forcing shutdown after timeout.');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
  }

  /**
   * Start the server
   */
  start() {
    this.setupProcessHandlers();

    this.setupMiddleware();
    this.setupRoutes();
    this.setupErrorHandlers();
    this.setupSignalHandlers();

    const { port } = this.config;
    const host = this.config.listen ?? this.config.hostname ?? getLocalIPAddress();

    this.server = this.app.listen(port, host, (error) => {
      if (error) {
        console.error(chalk.red(`Error: Unable to listen on ${host}, port ${port}: ${error.message}`));
        process.exit(1);
      }

      // Only a listening server owns the PID file; "server start" waits for it as the sign of a successful start.
      try {
        writeFileSync(this.config.pidFile, process.pid.toString());
      }
      catch (error) {
        console.error(chalk.red(`Error: Unable to write the PID file: ${error.message}`));
      }

      this.startCronJobs();
    });
  }
}

const server = new H5PServer();
server.start();
