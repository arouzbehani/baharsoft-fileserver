const path = require("node:path");
const fs = require("node:fs/promises");
const { constants } = require("node:fs");
const { withTransaction, get, run } = require("../db/sqlite");
const receipts = require("../repositories/upload-receipt.repository");
const files = require("../repositories/file.repository");
const { validateUploadedFile, computeSha256 } = require("./file-validation.service");
const { ensureSafeDirectory, isSafeRegularFile, deleteIfPresent } = require("./file-storage.service");
const { normalizeTenant, normalizeFolder, normalizeFilename, buildFilePath } = require("../utils/storage-paths");
const { parseDocumentMetadata } = require("../validators/document-metadata.validator");
const { STORAGE_ROOT } = require("../config/storage");
const { parseKey, failure, assertMode, assertDestination, MAX_PDF_BYTES, MAX_METADATA_BYTES } =
  require("../validators/idempotency.validator");

function safeError(error) {
  if (error.status && error.status < 500) return error;
  if (error.code === "SQLITE_BUSY" || error.code === "SQLITE_LOCKED") {
    return failure(409, "IDEMPOTENCY_PENDING");
  }
  const unavailable = failure(503, "UPLOAD_STORAGE_UNAVAILABLE");
  unavailable.cause = error; // Internal only: HTTP/logging exposes the safe code.
  return unavailable;
}

async function syncFile(filePath) {
  const handle = await fs.open(filePath, "r+");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function syncDirectory(directory) {
  // Windows cannot open directories for fsync. Production Docker uses Linux.
  if (process.platform === "win32") return;
  const handle = await fs.open(directory, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

async function intact(filePath, request) {
  let stat;
  try { stat = await fs.lstat(filePath); } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() ||
      !(await isSafeRegularFile(STORAGE_ROOT, filePath)) || stat.size !== request.size ||
      await computeSha256(filePath) !== request.checksumSha256) {
    throw failure(503, "UPLOAD_INTEGRITY_UNAVAILABLE");
  }
  return true;
}

function canonicalTags(tags) {
  const compare = (a, b) => a < b ? -1 : a > b ? 1 : 0;
  return tags.sort((a, b) => compare(a.key, b.key) || compare(a.value, b.value));
}

function requireService(auth, tenant, permission) {
  if (!auth?.clientId || !auth.tenants?.includes(tenant) || !auth.permissions?.includes(permission)) {
    throw failure(403, "INSUFFICIENT_PERMISSION");
  }
}

async function verifyCompleted(db, receipt, request) {
  const file = await files.getByTenantAndRelativePath(receipt.tenant, receipt.relative_path, db);
  if (!file || file.id !== receipt.file_id || file.publicId !== receipt.document_id ||
      file.visibility !== "private" || file.checksumSha256 !== request.checksumSha256 ||
      file.mimeType !== "application/pdf" || file.size !== request.size ||
      file.folder !== request.folder || file.originalName !== request.filename ||
      JSON.stringify(canonicalTags(file.tags)) !== JSON.stringify(request.tags) ||
      !(await intact(buildFilePath(STORAGE_ROOT, receipt.tenant, receipt.relative_path), request))) {
    throw failure(503, "UPLOAD_INTEGRITY_UNAVAILABLE");
  }
  return file;
}

// Caller holds a database write transaction for publication, recovery and completion.
// No age-based takeover or process-local ownership is used.
async function complete(db, receipt, { source, checkpoint = async () => {} } = {}) {
  if (receipt.state === "tombstoned") throw failure(410, "IDEMPOTENCY_RESOURCE_GONE");
  const request = JSON.parse(receipt.request_json);
  if (receipt.state === "completed") return verifyCompleted(db, receipt, request);
  const destination = buildFilePath(STORAGE_ROOT, receipt.tenant, receipt.relative_path);
  const directory = path.dirname(destination);
  const staged = `${destination}.pending`;
  await ensureSafeDirectory(STORAGE_ROOT, directory);
  // Persist directory entries before acknowledging the file and database receipt.
  let current = directory;
  while (current !== path.dirname(STORAGE_ROOT)) {
    await syncDirectory(current);
    if (current === STORAGE_ROOT) break;
    current = path.dirname(current);
  }
  if (!(await intact(destination, request))) {
    let stageReady = false;
    try { stageReady = await intact(staged, request); } catch (error) {
      if (error.code !== "UPLOAD_INTEGRITY_UNAVAILABLE") throw error;
      if (!source) return null; // Partial staging after a crash: wait for identical replay.
      await deleteIfPresent(staged);
    }
    if (!stageReady && !source) return null;
    if (!stageReady) {
      await fs.copyFile(source, staged, constants.COPYFILE_EXCL);
      await syncFile(staged);
      if (!(await intact(staged, request))) throw failure(503, "UPLOAD_INTEGRITY_UNAVAILABLE");
      await checkpoint("staged");
    }
    // Hard-link publication is atomic and refuses to replace an existing file.
    await fs.link(staged, destination);
    await syncFile(destination);
    await syncDirectory(directory);
    await checkpoint("published");
  } else {
    // A previous process may have died after link() and before syncing it.
    await syncFile(destination);
    await syncDirectory(directory);
  }
  const file = await files.insertFile({
    publicId: receipt.document_id, tenant: receipt.tenant, folder: request.folder,
    originalName: request.filename, storedName: path.basename(receipt.relative_path),
    relativePath: receipt.relative_path, visibility: "private", mimeType: "application/pdf",
    size: request.size, checksumSha256: request.checksumSha256,
    uploadedAt: receipt.created_at, uploadedBy: receipt.client_id,
    detectedMimeType: "application/pdf", fileExtension: ".pdf",
  }, db);
  await files.replaceTags(file.id, request.tags, db);
  await run(db, `UPDATE upload_receipts SET state = 'completed', file_id = ?, completed_at = ?
    WHERE id = ? AND state = 'pending'`, [file.id, new Date().toISOString(), receipt.id]);
  await checkpoint("metadata");
  // Staging cleanup is optional; final bytes and metadata are already durable.
  // Recovery/replay will clean the stage if this process dies here.
  return { ...file, tags: request.tags };
}

async function execute(receiptId, options) {
  return withTransaction(async (db) => {
    const receipt = await get(db, `SELECT r.*, c.client_id FROM upload_receipts r
      JOIN service_clients c ON c.id = r.service_client_id WHERE r.id = ?`, [receiptId]);
    if (!receipt) throw failure(503, "UPLOAD_STORAGE_UNAVAILABLE");
    return complete(db, receipt, options);
  });
}

async function cleanupStage(file) {
  try { await deleteIfPresent(`${buildFilePath(STORAGE_ROOT, file.tenant, file.relativePath)}.pending`); }
  catch { console.error(JSON.stringify({ level: "error", event: "receipt_stage_cleanup_failed" })); }
}

async function uploadImmutable(input, { checkpoint = async () => {} } = {}) {
  const { file, auth } = input;
  try {
    const tenant = normalizeTenant(input.tenant);
    const folder = normalizeFolder(input.folder, { required: true });
    requireService(auth, tenant, "upload");
    const keyHash = parseKey(input.idempotencyKey);
    assertDestination(folder);
    assertMode(input.visibilityInput, input.overwriteInput);
    if (typeof input.metadataInput === "string" && Buffer.byteLength(input.metadataInput) > MAX_METADATA_BYTES) {
      throw failure(413, "IDEMPOTENCY_FORM_TOO_LARGE");
    }
    const metadata = parseDocumentMetadata(input.metadataInput);
    if (!file?.path) throw failure(400, "FILE_REQUIRED");
    const stat = await fs.stat(file.path);
    if (stat.size > MAX_PDF_BYTES) throw failure(413, "FILE_TOO_LARGE");
    const validation = await validateUploadedFile(file);
    if (!validation.ok || validation.detectedMimeType !== "application/pdf" || validation.extension !== ".pdf") {
      throw failure(400, "INVALID_PDF");
    }
    const pdf = await fs.readFile(file.path);
    if (!/^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/.test(pdf.subarray(0, 16).toString("ascii")) ||
        !/startxref\s+\d+\s+%%EOF\s*$/.test(pdf.subarray(-1024).toString("ascii"))) {
      throw failure(400, "INVALID_PDF");
    }
    const requestJson = JSON.stringify({
      tenant, folder, filename: normalizeFilename(file.originalname), visibility: "private",
      checksumSha256: validation.checksumSha256, size: validation.size,
      mimeType: "application/pdf", tags: canonicalTags(metadata.tags),
    });
    const { receipt, created } = await receipts.reserve({ clientId: auth.clientId,
      tenant, folder, keyHash, requestJson });
    if (!created && receipt.request_json !== requestJson) throw failure(409, "IDEMPOTENCY_CONFLICT");
    await checkpoint("reserved");
    const saved = await execute(receipt.id, { source: file.path, checkpoint });
    await checkpoint("committed");
    await cleanupStage(saved);
    return { ...saved, overwrite: false, wasRenamed: false, idempotentReplay: !created };
  } catch (error) {
    throw safeError(error);
  } finally {
    if (file?.path) {
      try { await deleteIfPresent(file.path); } catch {
        console.error(JSON.stringify({ level: "error", event: "receipt_quarantine_cleanup_failed" }));
      }
    }
  }
}

async function reconcile({ tenant: tenantInput, idempotencyKey, auth }) {
  try {
    const tenant = normalizeTenant(tenantInput);
    const keyHash = parseKey(idempotencyKey);
    requireService(auth, tenant, "read");
    const result = await withTransaction(async (db) => {
      const receipt = await receipts.findForClient(db, auth.clientId, tenant, keyHash);
      if (!receipt) throw failure(404, "IDEMPOTENCY_KEY_NOT_FOUND");
      return complete(db, receipt);
    });
    if (!result) return { ok: true, state: "pending" };
    await cleanupStage(result);
    return { ok: true, state: "completed", file: {
      documentId: result.publicId, checksumSha256: result.checksumSha256,
      size: result.size, mimeType: result.mimeType,
    } };
  } catch (error) { throw safeError(error); }
}

async function recoverPendingUploads() {
  let afterId = 0;
  for (;;) {
    const batch = await receipts.getPending(afterId);
    if (!batch.length) return;
    for (const receipt of batch) {
      try {
        const file = await execute(receipt.id);
        if (file) await cleanupStage(file);
      } catch {
        // Fail closed for this receipt, but do not take existing MyCase files offline.
        console.error(JSON.stringify({ level: "error", event: "receipt_recovery_deferred", receiptId: receipt.id }));
      }
      afterId = receipt.id;
    }
  }
}

module.exports = { uploadImmutable, reconcile, recoverPendingUploads };
