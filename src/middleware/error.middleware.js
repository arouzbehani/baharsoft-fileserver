const multer = require("multer");

function errorMiddleware(err, req, res, next) {
  req.releasePrivateWork?.();
  const isMulterError = err instanceof multer.MulterError;
  const status = Number.isInteger(err.status)
    ? err.status
    : isMulterError
      ? 400
      : 500;
  const code =
    err.code ||
    (isMulterError ? "UPLOAD_REJECTED" : "INTERNAL_SERVER_ERROR");

  console.error(
    JSON.stringify({
      level: "error",
      event: "request_failed",
      method: req.method,
      path: req.privateUpload ? "/files/[private-upload-or-receipt]" : req.path,
      status,
      code,
      message: req.privateUpload ? undefined : err.message,
    }),
  );

  const body = { error: code };

  if (!req.privateUpload && status < 500 && err.message) {
    body.message = err.message;
  }

  if (req.privateUpload) {
    res.setHeader("Cache-Control", "no-store");
    if (code === "IDEMPOTENCY_PENDING") res.setHeader("Retry-After", "2");
    if (status === 503) res.setHeader("Retry-After", "5");
  }
  if (res.headersSent) return next(err);
  return res.status(status).json(body);
}

module.exports = errorMiddleware;
