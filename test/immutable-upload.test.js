const assert = require("node:assert/strict");
const fsSync = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const http = require("node:http");
const { spawn } = require("node:child_process");
const test = require("node:test");
const syntheticPdf = require("./fixtures/synthetic-pdf");
const root = fsSync.mkdtempSync(path.join(os.tmpdir(), "immutable-upload-"));
Object.assign(process.env, {
  NODE_ENV: "test", FILESERVER_DATA_ROOT: path.join(root, "data"),
  FILESERVER_DB_PATH: path.join(root, "data", "test.sqlite"),
  FILESERVER_STORAGE_ROOT: path.join(root, "storage"),
  FILESERVER_QUARANTINE_ROOT: path.join(root, "quarantine"),
  FILESERVER_TOKEN_SIGNING_SECRET: "synthetic-test-signing-secret-at-least-32-characters",
});
const { initializeDb, closeDb, getDb, get, all, run, withTransaction } = require("../src/db/sqlite");
const { createApp } = require("../src/app");
const { provisionClient, rotateClient } = require("../src/services/service-client.service");
const { reconcile, uploadImmutable, recoverPendingUploads } = require("../src/services/immutable-upload.service");
const { softDeleteFile, purgeDeletedFile } = require("../src/services/file.service");
const { parseKey, MAX_PDF_BYTES, MAX_REQUEST_BYTES } = require("../src/validators/idempotency.validator");
const auth = { clientId: "quotes-api", sub: "quotes-api", tenants: ["quotes", "quotes-other"], permissions: ["upload", "read"] };
const owner = { ...auth, permissions: ["upload", "read", "delete", "restore", "purge"] };
let server, baseUrl, mainClient, token;
const headers = (key, accessToken = token) => ({ Authorization: `Bearer ${accessToken}`, "Idempotency-Key": key });
async function tokenFor(client) {
  const response = await fetch(`${baseUrl}/auth/token`, { method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: client.client.clientId, client_secret: client.clientSecret }) });
  assert.equal(response.status, 200);
  return (await response.json()).access_token;
}
test.before(async () => {
  await initializeDb();
  mainClient = await provisionClient({ clientId: auth.clientId, tenants: auth.tenants, permissions: auth.permissions });
  server = createApp().listen(0);
  await new Promise((resolve) => server.once("listening", resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}`;
  token = await tokenFor(mainClient);
});
test.after(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
  await closeDb();
  await fs.rm(root, { recursive: true, force: true });
});
function form({ bytes = syntheticPdf(), filename = "quote.pdf", tags, mimeType = "application/pdf" } = {}) {
  const body = new FormData();
  body.append("file", new Blob([bytes], { type: mimeType }), filename);
  if (tags !== undefined) body.append("metadata", JSON.stringify({ tags }));
  return body;
}
async function upload(key, options = {}) {
  return fetch(`${baseUrl}/files/upload/${options.tenant || "quotes"}/${options.folder || "documents"}${options.query || ""}`,
    { method: "POST", headers: headers(key, options.token), body: form(options) });
}
async function lookup(key, accessToken = token, tenant = "quotes") {
  return fetch(`${baseUrl}/files/uploads/${tenant}/by-key`, { headers: headers(key, accessToken) });
}
async function direct(key, options = {}, hooks) {
  await fs.mkdir(process.env.FILESERVER_QUARANTINE_ROOT, { recursive: true });
  const source = path.join(process.env.FILESERVER_QUARANTINE_ROOT, `${crypto.randomUUID()}.upload`);
  await fs.writeFile(source, options.bytes || syntheticPdf());
  return uploadImmutable({ tenant: "quotes", folder: "documents", idempotencyKey: key, auth,
    file: { path: source, originalname: options.filename || "quote.pdf", mimetype: "application/pdf" }, ...options }, hooks);
}
async function receipt(key, clientId = auth.clientId, tenant = "quotes") {
  return get(getDb(), `SELECT r.* FROM upload_receipts r
    JOIN service_clients c ON c.id = r.service_client_id
    WHERE c.client_id = ? AND r.tenant = ? AND r.key_hash = ?`, [clientId, tenant, parseKey(key)]);
}

test("first upload, replay, canonical tags and lost response resolve to one private document", async () => {
  const tags = [{ key: "type", value: "quote" }, { key: "version", value: "1" }];
  const firstResponse = await upload("quote:first", { tags });
  assert.equal(firstResponse.status, 200);
  const first = await firstResponse.json();
  assert.equal(first.idempotentReplay, false);
  const replayResponse = await upload("quote:first", { tags: [tags[1], tags[0], tags[0]], mimeType: "application/octet-stream" });
  assert.equal(replayResponse.status, 200);
  const replay = await replayResponse.json();
  assert.equal(replay.idempotentReplay, true);
  assert.deepEqual(replay.file, first.file);
  const recovered = await lookup("quote:first");
  assert.equal(recovered.status, 200);
  assert.equal(recovered.headers.get("cache-control"), "no-store");
  const completed = await recovered.json();
  assert.deepEqual(completed, { ok: true, state: "completed", file: {
    documentId: first.file.documentId, checksumSha256: crypto.createHash("sha256").update(syntheticPdf()).digest("hex"),
    size: syntheticPdf().length, mimeType: "application/pdf",
  } });
  const download = await fetch(`${baseUrl}${first.file.url}`, { headers: { Authorization: `Bearer ${token}` } });
  assert.equal(download.status, 200);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), syntheticPdf());
  assert.equal((await fetch(`${baseUrl}${first.file.url}`)).status, 401);
  const rows = await all(getDb(), "SELECT * FROM files WHERE public_id = ?", [first.file.documentId]);
  assert.equal(rows.length, 1);
  const directory = path.dirname(path.join(process.env.FILESERVER_STORAGE_ROOT, "quotes", rows[0].relative_path));
  assert.equal((await fs.readdir(directory)).filter((name) => name === rows[0].stored_name).length, 1);
});

test("changed bytes, destination, filename, tags and visibility conflict without overwriting", async () => {
  for (const changed of [
    { bytes: syntheticPdf("different") }, { folder: "elsewhere" }, { filename: "other.pdf" },
    { tags: [{ key: "type", value: "other" }] }, { query: "?visibility=public" },
  ]) {
    const response = await upload("quote:first", changed);
    assert.equal(response.status, 409);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  const row = await receipt("quote:first");
  assert.equal(row.state, "completed");
  const overwrite = await upload("quote:first", { query: "?overwrite=true" });
  assert.equal(overwrite.status, 400);
  const stored = JSON.parse(row.request_json);
  assert.equal(stored.checksumSha256, crypto.createHash("sha256").update(syntheticPdf()).digest("hex"));
});

test("concurrent identical requests converge; conflicting processes cannot publish another document", async () => {
  const results = await Promise.all([direct("quote:concurrent"), direct("quote:concurrent")]);
  assert.equal(results[0].publicId, results[1].publicId);
  const conflicting = await Promise.allSettled([
    direct("quote:race", { bytes: syntheticPdf("one") }), direct("quote:race", { bytes: syntheticPdf("two") }),
  ]);
  assert.equal(conflicting.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal(conflicting.find((r) => r.status === "rejected").reason.code, "IDEMPOTENCY_CONFLICT");
  const processUpload = () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(__dirname, "fixtures", "crash-upload.js"), "none", "quote:process-race"],
      { env: process.env, stdio: ["ignore", "pipe", "ignore"] });
    let output = "";
    child.stdout.on("data", (chunk) => { output += chunk; });
    child.once("error", reject);
    child.once("exit", (code) => code === 0 ? resolve(output) : reject(new Error(`child exited ${code}`)));
  });
  const processes = await Promise.all([processUpload(), processUpload()]);
  assert.match(processes[0], /^[0-9a-f-]{36}$/);
  assert.equal(processes[0], processes[1]);
});

test("client and tenant isolation, missing tokens and insufficient permissions", async () => {
  const original = await receipt("quote:first");
  const secondClient = await provisionClient({ clientId: "second-api", tenants: ["quotes"], permissions: ["upload", "read"] });
  const secondToken = await tokenFor(secondClient);
  assert.equal((await lookup("quote:first", secondToken)).status, 404);
  const independent = await upload("quote:first", { token: secondToken });
  assert.equal(independent.status, 200);
  const independentId = (await independent.json()).file.documentId;
  assert.notEqual(independentId, original.document_id);
  assert.equal((await receipt("quote:first")).document_id, original.document_id);
  const secondReceipt = await receipt("quote:first", "second-api");
  assert.equal(secondReceipt.document_id, independentId);
  assert.notEqual(secondReceipt.service_client_id, original.service_client_id);
  assert.equal((await (await lookup("quote:first", token)).json()).file.documentId, original.document_id);
  assert.equal((await (await lookup("quote:first", secondToken)).json()).file.documentId, independentId);
  assert.equal((await lookup("quote:first", token, "quotes-other")).status, 404);
  const otherTenant = await upload("quote:first", { tenant: "quotes-other" });
  assert.equal(otherTenant.status, 200);
  const otherTenantId = (await otherTenant.json()).file.documentId;
  assert.notEqual(otherTenantId, original.document_id);
  assert.notEqual(otherTenantId, independentId);
  assert.equal((await receipt("quote:first", auth.clientId, "quotes-other")).document_id, otherTenantId);
  assert.equal((await lookup("quote:first", token, "forbidden")).status, 403);
  assert.equal((await fetch(`${baseUrl}/files/uploads/quotes/by-key`, { headers: { "Idempotency-Key": "quote:first" } })).status, 401);
  assert.equal((await lookup("quote:first", "forged.token.value")).status, 401);
  const uploadOnly = await provisionClient({ clientId: "upload-only", tenants: ["quotes"], permissions: ["upload"] });
  assert.equal((await lookup("quote:first", await tokenFor(uploadOnly))).status, 403);
  const readOnly = await provisionClient({ clientId: "read-only", tenants: ["quotes"], permissions: ["read"] });
  assert.equal((await upload("quote:first", { token: await tokenFor(readOnly) })).status, 403);
});

test("invalid PDFs, spoofed types, oversize files, fields, keys and duplicate files are rejected", async () => {
  for (const options of [
    { bytes: Buffer.from("not a PDF"), mimeType: "application/pdf" },
    { bytes: Buffer.from("plain text"), mimeType: "text/plain" },
    { bytes: Buffer.from("%PDF-1.7\ntruncated") },
  ]) assert.equal((await upload(`quote:invalid:${crypto.randomUUID()}`, options)).status, 400);
  const bigPdf = Buffer.concat([syntheticPdf(), Buffer.alloc(MAX_PDF_BYTES)]);
  assert.equal((await upload("quote:too-large", { bytes: bigPdf })).status, 413);
  const huge = form();
  huge.append("metadata", "x".repeat(16385));
  const response = await fetch(`${baseUrl}/files/upload/quotes/documents`, { method: "POST", headers: headers("quote:huge-form"), body: huge });
  assert.equal(response.status, 413);
  const duplicate = form();
  duplicate.append("file", new Blob([syntheticPdf()]), "other.pdf");
  assert.equal((await fetch(`${baseUrl}/files/upload/quotes/documents`, { method: "POST", headers: headers("quote:two"), body: duplicate })).status, 400);
  assert.equal((await lookup("x".repeat(129))).status, 400);
  assert.equal((await lookup("invalid key")).status, 400);
  assert.equal((await lookup("absent")).status, 404);
  assert.equal((await receipt("quote:too-large")), null);
});

test("the PDF binary limit accepts exactly 5 MiB", async () => {
  let labelLength = MAX_PDF_BYTES - syntheticPdf("").length;
  let bytes;
  for (let attempt = 0; attempt < 5; attempt++) {
    bytes = syntheticPdf("x".repeat(labelLength));
    if (bytes.length === MAX_PDF_BYTES) break;
    labelLength += MAX_PDF_BYTES - bytes.length;
  }
  assert.equal(bytes.length, MAX_PDF_BYTES);
  const response = await upload("quote:exact-limit", { bytes });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).file.size, MAX_PDF_BYTES);
});

test("credential rotation keeps ownership, and service clients cannot delete receipts", async () => {
  const rotated = await rotateClient("quotes-api");
  assert.equal((await lookup("quote:first")).status, 401);
  token = await tokenFor(rotated);
  assert.equal((await lookup("quote:first")).status, 200);
  const row = await receipt("quote:first");
  assert.equal((await fetch(`${baseUrl}/files/quotes/${row.document_id}`, { method: "DELETE", headers: headers("unused") })).status, 403);
});

test("deletion and purge permanently tombstone a key and legacy overwrite cannot mutate its binary", async () => {
  const saved = await direct("quote:deleted");
  const blocked = await upload("unused", { folder: "documents/.immutable-uploads", filename: saved.storedName });
  assert.equal(blocked.status, 409);
  const legacyForm = form({ filename: saved.storedName, bytes: syntheticPdf("attacker") });
  const legacy = await fetch(`${baseUrl}/files/upload/quotes/documents/.immutable-uploads?overwrite=true`,
    { method: "POST", headers: { Authorization: `Bearer ${token}` }, body: legacyForm });
  assert.equal(legacy.status, 409);
  await assert.rejects(run(getDb(), "UPDATE files SET visibility = 'public' WHERE id = ?", [saved.id]), /IMMUTABLE_DOCUMENT/);
  await softDeleteFile({ tenant: "quotes", id: saved.publicId, auth: owner });
  assert.equal((await lookup("quote:deleted")).status, 410);
  await purgeDeletedFile({ tenant: "quotes", id: saved.publicId, auth: owner });
  await assert.rejects(direct("quote:deleted"), { code: "IDEMPOTENCY_RESOURCE_GONE" });
  // Simulate cleanup interrupted after commit: purge must also remove the
  // remaining staging hard link, not just the final filename.
  const stagedFile = await direct("quote:purge-stage");
  const finalPath = path.join(process.env.FILESERVER_STORAGE_ROOT, "quotes", stagedFile.relativePath);
  await fs.link(finalPath, `${finalPath}.pending`);
  await softDeleteFile({ tenant: "quotes", id: stagedFile.publicId, auth: owner });
  await purgeDeletedFile({ tenant: "quotes", id: stagedFile.publicId, auth: owner });
  await assert.rejects(fs.stat(finalPath), { code: "ENOENT" });
  await assert.rejects(fs.stat(`${finalPath}.pending`), { code: "ENOENT" });
  assert.equal((await lookup("quote:purge-stage")).status, 410);
});

test("pending receipts never expire; slow live publication retains its reservation", async () => {
  await assert.rejects(direct("quote:pending", {}, { checkpoint: async (name) => {
    if (name === "reserved") throw new Error("simulated interruption");
  } }), { code: "UPLOAD_STORAGE_UNAVAILABLE" });
  await run(getDb(), "UPDATE upload_receipts SET created_at = '2000-01-01' WHERE key_hash = ?", [parseKey("quote:pending")]);
  const response = await lookup("quote:pending");
  assert.equal(response.status, 202);
  assert.equal(response.headers.get("retry-after"), "2");
  assert.deepEqual(await response.json(), { ok: true, state: "pending" });
  await direct("quote:pending");
  assert.equal((await lookup("quote:pending")).status, 200);
  let release, signal;
  const reached = new Promise((resolve) => { signal = resolve; });
  const holding = new Promise((resolve) => { release = resolve; });
  const active = direct("quote:slow", {}, { checkpoint: async (name) => {
    if (name === "published") { signal(); await holding; }
  } });
  await reached;
  try {
    await assert.rejects(direct("quote:slow"), { code: "IDEMPOTENCY_PENDING" });
  } finally { release(); }
  const winner = await active;
  assert.equal((await direct("quote:slow")).publicId, winner.publicId);
});

test("database failures and corrupted/missing binaries cannot produce success or a false 404", async () => {
  await run(getDb(), `CREATE TRIGGER fail_quote BEFORE INSERT ON files
    WHEN NEW.original_name = 'db-failure.pdf' BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END`);
  await assert.rejects(direct("quote:db-failure", { filename: "db-failure.pdf" }), { status: 503 });
  assert.equal((await receipt("quote:db-failure")).state, "pending");
  assert.equal((await lookup("quote:db-failure")).status, 503);
  await run(getDb(), "DROP TRIGGER fail_quote");
  assert.equal((await lookup("quote:db-failure")).status, 200);
  const saved = await direct("quote:corrupt");
  const diskPath = path.join(process.env.FILESERVER_STORAGE_ROOT, "quotes", saved.relativePath);
  await fs.writeFile(diskPath, "corrupted");
  assert.equal((await lookup("quote:corrupt")).status, 503);
  await fs.unlink(diskPath);
  assert.equal((await lookup("quote:corrupt")).status, 503);
  await run(getDb(), "ALTER TABLE upload_receipts RENAME TO receipts_unavailable");
  try { assert.equal((await lookup("quote:first")).status, 503); }
  finally { await run(getDb(), "ALTER TABLE receipts_unavailable RENAME TO upload_receipts"); }
});

test("real process exits at every durability boundary recover one committed document after restart", async () => {
  for (const stage of ["reserved", "staged", "published", "metadata", "committed"]) {
    const key = `quote:crash:${stage}`;
    const exitCode = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path.join(__dirname, "fixtures", "crash-upload.js"), stage, key],
        { env: process.env, stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", resolve);
    });
    assert.equal(exitCode, 77, stage);
    const before = await receipt(key);
    await closeDb();
    await initializeDb();
    await recoverPendingUploads();
    const response = await lookup(key);
    assert.equal(response.status, stage === "reserved" ? 202 : 200, stage);
    const replay = await direct(key);
    assert.equal(replay.publicId, before.document_id);
    assert.equal((await all(getDb(), "SELECT id FROM files WHERE public_id = ?", [before.document_id])).length, 1);
  }
});

test("interrupted multipart upload does not reserve a key; chunked multipart overhead is bounded", async () => {
  await new Promise((resolve) => {
    const req = http.request(`${baseUrl}/files/upload/quotes/documents`, { method: "POST", headers: {
      ...headers("quote:aborted"), "Content-Type": "multipart/form-data; boundary=synthetic-boundary",
    } });
    req.on("error", () => resolve());
    req.flushHeaders();
    req.write('--synthetic-boundary\r\nContent-Disposition: form-data; name="file"; filename="quote.pdf"\r\nContent-Type: application/pdf\r\n\r\n%PDF-1.7\n');
    setImmediate(() => req.destroy());
    req.on("close", resolve);
  });
  assert.equal((await lookup("quote:aborted")).status, 404);
  const response = await new Promise((resolve, reject) => {
    const req = http.request(`${baseUrl}/files/upload/quotes/documents`, { method: "POST", headers: {
      ...headers("quote:overhead"), "Content-Type": "multipart/form-data; boundary=synthetic-boundary",
    } }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on("error", reject);
    req.end(Buffer.alloc(MAX_REQUEST_BYTES + 1, 32));
  });
  assert.equal(response, 413);
  assert.equal((await receipt("quote:overhead")), null);
});

test("receipt logs/errors do not echo keys, query strings or metadata", async () => {
  const messages = [];
  const original = console.error;
  console.error = (...args) => messages.push(args.join(" "));
  try {
    const response = await fetch(`${baseUrl}/files/uploads/quotes/by-key?key=secret-storage-key`,
      { headers: headers("quote:first") });
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), { error: "INVALID_RECEIPT_QUERY" });
    assert.equal(messages.join("\n").includes("secret-storage-key"), false);
    assert.equal(messages.join("\n").includes("quote:first"), false);
  } finally { console.error = original; }
});

test("transaction connections isolate writes and rollbacks from concurrent callers", async () => {
  await assert.rejects(withTransaction(async (db) => {
    await run(db, "INSERT INTO schema_migrations VALUES (998, 'synthetic')");
    const row = await get(getDb(), "SELECT version FROM schema_migrations WHERE version = 998");
    assert.equal(row, null);
    throw new Error("rollback");
  }), /rollback/);
  assert.equal(await get(getDb(), "SELECT version FROM schema_migrations WHERE version = 998"), null);
});

test("receipt lookup throttling is bounded and returns a safe retry response", async () => {
  const client = await provisionClient({ clientId: "rate-test", tenants: ["quotes"], permissions: ["read"] });
  const accessToken = await tokenFor(client);
  const original = console.error;
  console.error = () => {};
  try {
    for (let attempt = 0; attempt < 120; attempt++) {
      assert.equal((await lookup("quote:unknown", accessToken)).status, 404);
    }
    const limited = await lookup("quote:unknown", accessToken);
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get("retry-after"), "5");
    assert.equal(limited.headers.get("cache-control"), "no-store");
    assert.deepEqual(await limited.json(), { error: "UPLOAD_RATE_LIMITED" });
  } finally { console.error = original; }
});
