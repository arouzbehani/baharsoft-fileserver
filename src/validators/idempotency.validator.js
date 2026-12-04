const crypto = require("node:crypto");

const MAX_PDF_BYTES = 5 * 1024 * 1024;
const MAX_METADATA_BYTES = 16 * 1024;
const MAX_REQUEST_BYTES = MAX_PDF_BYTES + 64 * 1024;
const RESERVED_SEGMENT = ".immutable-uploads";

function failure(status, code) {
  const error = new Error(code);
  error.status = status;
  error.code = code;
  return error;
}

function parseKey(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) {
    throw failure(400, "INVALID_IDEMPOTENCY_KEY");
  }
  return crypto.createHash("sha256").update(value, "ascii").digest("hex");
}

function assertDestination(folder) {
  if (folder.split("/").some((segment) => segment.toLowerCase() === RESERVED_SEGMENT)) {
    throw failure(409, "RESERVED_UPLOAD_DESTINATION");
  }
}

function assertMode(visibility, overwrite) {
  if (overwrite != null && overwrite !== "" && overwrite !== "false") {
    throw failure(400, "IDEMPOTENCY_OVERWRITE_FORBIDDEN");
  }
  if (visibility != null && visibility !== "" && visibility !== "private") {
    throw failure(409, "IDEMPOTENCY_PRIVATE_REQUIRED");
  }
}

module.exports = { parseKey, failure, assertMode, assertDestination,
  MAX_PDF_BYTES, MAX_METADATA_BYTES, MAX_REQUEST_BYTES, RESERVED_SEGMENT };
