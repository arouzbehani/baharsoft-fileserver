const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");
const { initializeDb } = require("../../src/db/sqlite");
const { uploadImmutable } = require("../../src/services/immutable-upload.service");
const pdf = require("./synthetic-pdf");

(async () => {
  const [checkpointName, idempotencyKey] = process.argv.slice(2);
  await initializeDb();
  await fs.mkdir(process.env.FILESERVER_QUARANTINE_ROOT, { recursive: true });
  const source = path.join(process.env.FILESERVER_QUARANTINE_ROOT, `${crypto.randomUUID()}.upload`);
  await fs.writeFile(source, pdf());
  const saved = await uploadImmutable({ tenant: "quotes", folder: "documents", idempotencyKey,
    file: { path: source, originalname: "quote.pdf", mimetype: "application/pdf" },
    auth: { clientId: "quotes-api", sub: "quotes-api", tenants: ["quotes"], permissions: ["upload", "read"] },
  }, { checkpoint: async (name) => { if (name === checkpointName) process.exit(77); } });
  process.stdout.write(saved.publicId);
  process.exit(0);
})().catch(() => process.exit(78));
