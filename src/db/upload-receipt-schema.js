async function migrate(db) {
  const { run } = require("./sqlite");
  await run(db, `CREATE TABLE upload_receipts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    service_client_id INTEGER NOT NULL REFERENCES service_clients(id) ON DELETE RESTRICT,
    tenant TEXT NOT NULL,
    key_hash TEXT NOT NULL CHECK(length(key_hash) = 64),
    request_json TEXT NOT NULL,
    document_id TEXT NOT NULL UNIQUE,
    relative_path TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','completed','tombstoned')),
    file_id INTEGER REFERENCES files(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL,
    completed_at TEXT,
    UNIQUE(service_client_id, tenant, key_hash),
    UNIQUE(tenant, relative_path)
  )`);
  await run(db, `CREATE INDEX idx_upload_receipts_state ON upload_receipts(state, id)`);
  await run(db, `CREATE TRIGGER receipt_file_deleted AFTER UPDATE OF deleted_at, purged_at ON files
    WHEN NEW.deleted_at IS NOT NULL OR NEW.purged_at IS NOT NULL
    BEGIN UPDATE upload_receipts SET state = 'tombstoned' WHERE file_id = NEW.id; END`);
  await run(db, `CREATE TRIGGER receipt_file_removed BEFORE DELETE ON files
    BEGIN UPDATE upload_receipts SET state = 'tombstoned' WHERE file_id = OLD.id; END`);
  await run(db, `CREATE TRIGGER receipt_file_immutable BEFORE UPDATE OF
    public_id, tenant, folder, original_name, stored_name, relative_path, visibility,
    mime_type, size, checksum_sha256, uploaded_at, uploaded_by ON files
    WHEN EXISTS(SELECT 1 FROM upload_receipts WHERE file_id = OLD.id)
    BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_DOCUMENT'); END`);
  for (const [operation, reference] of [["INSERT", "NEW"], ["UPDATE", "OLD"], ["DELETE", "OLD"]]) {
    const protectedFile = operation === "UPDATE"
      ? "file_id IN (OLD.file_id, NEW.file_id)" : `file_id = ${reference}.file_id`;
    await run(db, `CREATE TRIGGER receipt_tags_${operation.toLowerCase()} BEFORE ${operation} ON file_tags
      WHEN EXISTS(SELECT 1 FROM upload_receipts WHERE ${protectedFile})
      BEGIN SELECT RAISE(ABORT, 'IMMUTABLE_DOCUMENT'); END`);
  }
}

module.exports = { migrate };
