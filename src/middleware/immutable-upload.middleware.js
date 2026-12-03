const upload = require("./upload.middleware");
const { deleteIfPresent } = require("../services/file-storage.service");
const { parseKey, assertMode, failure, MAX_REQUEST_BYTES } = require("../validators/idempotency.validator");

const windows = new Map();
let activeUploads = 0;
let activeLookups = 0;

function privateResponse(req, res, next) {
  req.privateUpload = true;
  res.setHeader("Cache-Control", "no-store");
  next();
}

function optIn(req, res, next) {
  if (req.headers["idempotency-key"] === undefined) return next();
  return privateResponse(req, res, next);
}

function boundWork(kind) {
  return (req, res, next) => {
    if (!req.privateUpload) return next();
    const now = Date.now();
    for (const [key, value] of windows) if (value.until <= now) windows.delete(key);
    const key = `${req.auth.clientId}:${kind}`;
    if (!windows.has(key) && windows.size >= 10000) return next(failure(503, "UPLOAD_CAPACITY_UNAVAILABLE"));
    const window = windows.get(key) || { count: 0, until: now + 60000 };
    windows.set(key, window);
    const limit = kind === "upload" ? 30 : 120;
    if (++window.count > limit || (kind === "upload" ? activeUploads >= 4 : activeLookups >= 8)) {
      res.setHeader("Retry-After", "5");
      return next(failure(429, "UPLOAD_RATE_LIMITED"));
    }
    if (kind === "upload") activeUploads++; else activeLookups++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      if (kind === "upload") activeUploads--; else activeLookups--;
    };
    req.releasePrivateWork = release;
    res.once("finish", release);
    res.once("close", () => { if (!req.complete) release(); });
    next();
  };
}

function parseUpload(req, res, next) {
  if (!req.privateUpload) return upload.single("file")(req, res, next);
  try {
    parseKey(req.headers["idempotency-key"]);
    assertMode(req.query.visibility, req.query.overwrite);
    if (!req.is("multipart/form-data")) throw failure(400, "MULTIPART_REQUIRED");
    const length = req.headers["content-length"];
    if (length && Number(length) > MAX_REQUEST_BYTES) throw failure(413, "IDEMPOTENCY_FORM_TOO_LARGE");
  } catch (error) { return next(error); }
  let received = 0;
  let oversized = false;
  const timer = setTimeout(() => req.destroy(), 120000);
  timer.unref();
  const count = (chunk) => {
    received += chunk.length;
    if (!oversized && received > MAX_REQUEST_BYTES) {
      oversized = true;
      const error = failure(413, "IDEMPOTENCY_FORM_TOO_LARGE");
      // Bound chunked bodies as well as Content-Length. Multer handles stream
      // errors and removes partially written files on request destruction.
      res.once("finish", () => req.destroy(error));
      res.status(413).json({ error: error.code });
    }
  };
  req.on("data", count);
  const cleanup = () => { clearTimeout(timer); req.off("data", count); };
  res.once("close", cleanup);
  upload.immutable(req, res, async (error) => {
    cleanup();
    if (res.headersSent) return;
    if (!error && Object.keys(req.body || {}).some((key) => key !== "metadata")) {
      error = failure(400, "INVALID_UPLOAD_FIELDS");
    }
    if (error) {
      if (req.file?.path) await deleteIfPresent(req.file.path).catch(() => {});
      if (["LIMIT_FILE_SIZE", "LIMIT_FIELD_VALUE", "LIMIT_PART_COUNT"].includes(error.code)) {
        error = failure(413, "IDEMPOTENCY_FORM_TOO_LARGE");
      } else if (!error.status && !String(error.code || "").startsWith("LIMIT_")) {
        error = failure(error.code ? 503 : 400, error.code ? "UPLOAD_STORAGE_UNAVAILABLE" : "INVALID_MULTIPART");
      }
      return next(error);
    }
    next();
  });
}

module.exports = { privateResponse, optIn, parseUpload,
  limitUploads: boundWork("upload"), limitLookups: boundWork("lookup") };
