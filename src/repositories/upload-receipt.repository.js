const crypto = require("node:crypto");
const { get, run, all, getDb, withTransaction } = require("../db/sqlite");
const { failure, RESERVED_SEGMENT } = require("../validators/idempotency.validator");

async function findForClient(db, clientId, tenant, keyHash) {
  return get(db, `SELECT r.*, c.client_id FROM upload_receipts r
    JOIN service_clients c ON c.id = r.service_client_id
    WHERE c.client_id = ? AND r.tenant = ? AND r.key_hash = ?`, [clientId, tenant, keyHash]);
}

async function reserve({ clientId, tenant, keyHash, requestJson, folder }) {
  return withTransaction(async (db) => {
    const existing = await findForClient(db, clientId, tenant, keyHash);
    if (existing) return { receipt: existing, created: false };
    const client = await get(db, "SELECT id FROM service_clients WHERE client_id = ? AND active = 1", [clientId]);
    if (!client) throw failure(403, "SERVICE_CLIENT_REQUIRED");
    const documentId = crypto.randomUUID();
    const relativePath = `${folder}/${RESERVED_SEGMENT}/${documentId}.pdf`;
    const createdAt = new Date().toISOString();
    const result = await run(db, `INSERT INTO upload_receipts
      (service_client_id, tenant, key_hash, request_json, document_id, relative_path, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
    [client.id, tenant, keyHash, requestJson, documentId, relativePath, createdAt]);
    return { receipt: { id: result.lastID }, created: true };
  });
}

async function getPending(afterId, limit = 100) {
  return all(getDb(), `SELECT id FROM upload_receipts
    WHERE state = 'pending' AND id > ? ORDER BY id LIMIT ?`, [afterId, limit]);
}

module.exports = { reserve, findForClient, getPending };
