/** @constant {number} HTTP_STATUS_OK HTTP 200: OK. */
export const HTTP_STATUS_OK = 200;

/** @constant {number} HTTP_STATUS_MOVED_PERMANENTLY HTTP 301: Moved Permanently. */
export const HTTP_STATUS_MOVED_PERMANENTLY = 301;

/** @constant {number} HTTP_STATUS_FOUND HTTP 302: Found. */
export const HTTP_STATUS_FOUND = 302;

/** @constant {number} HTTP_STATUS_SEE_OTHER HTTP 303: See Other. */
export const HTTP_STATUS_SEE_OTHER = 303;

/** @constant {number} HTTP_STATUS_TEMPORARY_REDIRECT HTTP 307: Temporary Redirect. */
export const HTTP_STATUS_TEMPORARY_REDIRECT = 307;

/** @constant {number} HTTP_STATUS_PERMANENT_REDIRECT HTTP 308: Permanent Redirect. */
export const HTTP_STATUS_PERMANENT_REDIRECT = 308;

/** @constant {number} HTTP_STATUS_BAD_REQUEST HTTP 400: Bad Request. */
export const HTTP_STATUS_BAD_REQUEST = 400;

/** @constant {number} HTTP_STATUS_NOT_FOUND HTTP 404: Not Found. */
export const HTTP_STATUS_NOT_FOUND = 404;

/** @constant {number} HTTP_STATUS_PAYLOAD_TOO_LARGE HTTP 413: Payload Too Large. */
export const HTTP_STATUS_PAYLOAD_TOO_LARGE = 413;

/** @constant {number} HTTP_STATUS_TOO_MANY_REQUESTS HTTP 429: Too Many Requests. */
export const HTTP_STATUS_TOO_MANY_REQUESTS = 429;

/** @constant {number} HTTP_STATUS_INTERNAL_SERVER_ERROR HTTP 500: Internal Server Error. */
export const HTTP_STATUS_INTERNAL_SERVER_ERROR = 500;

/** @constant {number} FILE_MODE_DEFAULT Default mode for new files (umask applies), same as fs.writeFileSync. */
export const FILE_MODE_DEFAULT = 0o666; // rw-rw-rw-

/** @constant {number} FILE_MODE_PUBLIC_READ Files readable by everyone, writable by the owner. */
export const FILE_MODE_PUBLIC_READ = 0o644; // rw-r--r--

/** @constant {number} FILE_MODE_PRIVATE Files only accessible by the owner. */
export const FILE_MODE_PRIVATE = 0o600; // rw-------

/** @constant {number} DIRECTORY_MODE_PUBLIC_READ Directories readable by everyone, writable by the owner. */
export const DIRECTORY_MODE_PUBLIC_READ = 0o755; // rwxr-xr-x

/** @constant {number} DIRECTORY_MODE_PRIVATE Directories only accessible by the owner. */
export const DIRECTORY_MODE_PRIVATE = 0o700; // rwx------

/** @constant {number} JSON_INDENT Indentation for JSON files and JSON output. */
export const JSON_INDENT = 2;

/** @constant {number} KILOBYTE Bytes in a kilobyte. */
export const KILOBYTE = 1024;

/** @constant {number} MEGABYTE Bytes in a megabyte. */
export const MEGABYTE = KILOBYTE * KILOBYTE;

/** @constant {number} REQUEST_MAX_FIELDS Maximum number of fields in a multipart request. */
export const REQUEST_MAX_FIELDS = 50;

/** @constant {number} REQUEST_MAX_KILOBYTES Maximum size of a multipart field value or a URL-encoded body in KB. */
const REQUEST_MAX_KILOBYTES = 100;

/** @constant {number} REQUEST_MAX_BYTES Maximum size of a multipart field value or a URL-encoded body in bytes. */
export const REQUEST_MAX_BYTES = REQUEST_MAX_KILOBYTES * KILOBYTE;

/** @constant {string[]} IMAGE_FILE_EXTENSIONS Image types that are stored and served as asset files. */
export const IMAGE_FILE_EXTENSIONS = ['png', 'jpg', 'jpeg', 'gif', 'webp'];
