// Local developer tool. Requires Node 22+. Never prints tokens, keys or PDF data.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

async function main() {
  const root = path.resolve(__dirname, "..");
  const configPath = path.join(root, ".local", "business-integration", "client.json");
  const config = JSON.parse(await fs.readFile(configPath, "utf8"));
  // Prevent this development command from accidentally targeting a remote deployment.
  if (config.baseUrl !== "http://127.0.0.1:3110" || config.tenant !== "baharsoft-local") {
    throw new Error("Unexpected local integration configuration");
  }
  const pdfIndex = process.argv.indexOf("--pdf");
  const pdfPath = pdfIndex >= 0 ? process.argv[pdfIndex + 1] : null;
  if (pdfIndex >= 0 && !pdfPath) throw new Error("--pdf requires a PDF file path");
  const bytes = pdfPath ? await fs.readFile(pdfPath) : require("../test/fixtures/synthetic-pdf")();
  const filename = pdfPath ? path.basename(pdfPath) : "local-quote.pdf";
  const key = `local-quote:${crypto.randomUUID()}:v1`;
  const hash = crypto.createHash("sha256").update(bytes).digest("hex");
  const response = await fetch(`${config.baseUrl}/auth/token`, {
    method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ grant_type: "client_credentials", client_id: config.clientId, client_secret: config.clientSecret }),
  });
  assert.equal(response.status, 200, "Service-client authentication failed");
  const { access_token: accessToken } = await response.json();
  const headers = { Authorization: `Bearer ${accessToken}`, "Idempotency-Key": key };
  const uploadUrl = `${config.baseUrl}/files/upload/${config.tenant}/${config.folder}?visibility=private`;
  async function upload(changed = false) {
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "application/pdf" }), filename);
    form.append("metadata", JSON.stringify({ tags: [{ key: "documentType", value: changed ? "changed" : "quote" }] }));
    return fetch(uploadUrl, { method: "POST", headers, body: form });
  }
  const firstResponse = await upload();
  assert.equal(firstResponse.status, 200, "First PDF upload failed; check PDF format and 5 MiB limit");
  const first = await firstResponse.json();
  assert.equal(first.file.checksumSha256, hash);
  assert.equal(first.idempotentReplay, false);
  const replayResponse = await upload();
  assert.equal(replayResponse.status, 200, "Identical replay failed");
  const replay = await replayResponse.json();
  assert.equal(replay.idempotentReplay, true);
  assert.equal(replay.file.documentId, first.file.documentId);
  const receiptResponse = await fetch(`${config.baseUrl}/files/uploads/${config.tenant}/by-key`, { headers });
  assert.equal(receiptResponse.status, 200, "Receipt lookup failed");
  assert.equal(receiptResponse.headers.get("cache-control"), "no-store");
  const receipt = await receiptResponse.json();
  assert.equal(receipt.state, "completed");
  assert.equal(receipt.file.documentId, first.file.documentId);
  assert.equal(receipt.file.checksumSha256, hash);
  const downloadUrl = `${config.baseUrl}/files/document/${config.tenant}/${first.file.documentId}`;
  const download = await fetch(downloadUrl, { headers: { Authorization: `Bearer ${accessToken}` } });
  assert.equal(download.status, 200, "Private download failed");
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);
  assert.equal((await fetch(downloadUrl)).status, 401, "Anonymous download was not blocked");
  assert.equal((await upload(true)).status, 409, "Changed metadata did not conflict");
  console.log(JSON.stringify({ ok: true, source: pdfPath ? "provided PDF" : "synthetic PDF",
    checks: ["upload", "identical replay", "receipt", "private download", "anonymous denied", "changed metadata conflict"],
    file: receipt.file }, null, 2));
}

main().catch((error) => {
  console.error(error.code ? `Local integration test failed (${error.code})` : error.message);
  process.exitCode = 1;
});
