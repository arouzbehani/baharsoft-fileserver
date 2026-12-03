# Immutable private PDF uploads (planned 1.1.0)

This contract is implemented on the feature branch and must be released before
consumers use it. Existing uploads without `Idempotency-Key` keep their current
types, limits and duplicate-filename behavior. No offer, case, applicant or
Dataverse fields are added to the file server.

## Owner setup

The owner approves a tenant and folder, then uses the admin panel to create a
dedicated backend client (for example `baharsoft-business-api`) with exactly
`upload,read` and only that tenant. No additional permission is required. Enter
its generated secret privately into the consuming backend's protected environment
file. Do not share another application's credentials or put secrets in browser,
VITE, repository or log settings. Rotating the secret preserves the database
client identity and receipt ownership. Disabling the client revokes access.

The approved folder is an integration convention: current grants enforce tenant
access, not folder-specific access. Use a dedicated tenant if storage isolation
from other clients is required. Receipt ownership does not narrow the existing
tenant-wide permission to download ordinary private documents.

## Authentication

Reuse `POST /auth/token` with client credentials and `grant_type=client_credentials`.
The response's `access_token` is a short-lived Bearer token. Secrets and access
tokens are omitted from these examples deliberately.

## Upload

```http
POST /files/upload/baharsoft-demo/documents?visibility=private
Authorization: Bearer <backend-access-token>
Idempotency-Key: quote:00000000-0000-4000-8000-000000000001:v1
Content-Type: multipart/form-data; boundary=<generated-by-client>
```

Multipart fields: exactly one `file`, optionally one `metadata` JSON string
containing `tags`. No other fields are accepted. Let the HTTP client construct
the multipart boundary. Never use the caller's operationId as this key if the
business identity must survive retries with different operationIds.

Key format is case-sensitive ASCII `[A-Za-z0-9][A-Za-z0-9._:-]{0,127}` (1-128
bytes). No PII. Only its SHA-256 is stored; scope uniqueness is the stable database
service-client ID, normalized tenant and key hash. The server does not interpret
the key or enforce business version rules.

The binary is at most 5,242,880 bytes, inclusive. Metadata is at most 16,384 bytes;
the entire multipart body is at most 5,308,416 bytes, including boundaries,
headers and any preamble/epilogue. Chunked bodies are counted too. Only `.pdf`
with detected `application/pdf`, a supported PDF header and final
`startxref ... %%EOF` framing is accepted. Declared MIME alone is insufficient.
This is type/framing validation, not a full PDF parser, malware scan, signature
verification or proof the PDF renders. Test the producer's actual QuestPDF output
in integration acceptance.

Visibility defaults to private; only omitted, empty or exactly `private` is
accepted. `overwrite` must be omitted, empty or exactly `false`. Public mode
returns 409; an overwrite request returns 400. Normal upload limits are unchanged.

First upload and replay both return 200 using the existing upload envelope:

```json
{
  "message": "File uploaded successfully",
  "visibility": "private",
  "overwrite": false,
  "renamedBecauseExists": false,
  "idempotentReplay": false,
  "file": {
    "id": 123,
    "documentId": "<uuid>",
    "originalFilename": "quote.pdf",
    "storedName": "<uuid>.pdf",
    "mimeType": "application/pdf",
    "size": 12345,
    "checksumSha256": "<64-lowercase-hex-characters>",
    "status": "active",
    "tags": [],
    "url": "/files/document/baharsoft-demo/<uuid>"
  }
}
```

`file.url` is an existing private, authenticated download endpoint, not a public
URL. Replays have `idempotentReplay:true` and retain the same file fields.
Stored filenames are generated from reserved UUIDs; never derive a download path
from a filename. Store the `documentId` and server-computed checksum in the
consuming backend's durable offer/version reference.

## Canonical identity and immutability

The key binds to the SHA-256 of the actual binary, byte size, trusted PDF MIME,
normalized tenant/folder/filename, private visibility and normalized tag set.
Tenant comparison is case-sensitive. Folder normalization uses existing NFC and
safe-path validation; filenames use existing NFC, whitespace-to-underscore and
safe-filename normalization. There is no case folding. Tag keys and values use
existing trimming/deduplication rules and remain case-sensitive; sort by key then
value using ordinal string comparison. No additional Unicode normalization is
applied to tags. Missing metadata, `{}`, and `{"tags":[]}` are equivalent.

JSON whitespace, tag ordering/duplicates, multipart boundary/ordering and declared
MIME do not affect identity. Two byte-different PDFs conflict even if they look
identical (including regenerated timestamps inside the PDF). The producer must
reuse the same bytes on upload replay, or reconcile the receipt first after an
uncertain outcome. No supplied checksum is trusted or accepted as proof.

The first reservation is permanent, even if publication fails. An identical
retry can finish it; changed bound properties return 409. Invalid input may be
rejected before comparison. A new version requires a new key. Filename collisions
between distinct keys are harmless because each has a separate UUID destination.
Internal `.immutable-uploads` folder segments are reserved in all upload paths,
including administrator uploads, to prevent later legacy overwrites. Database
triggers protect immutable file metadata and tags.

## Reconciliation (header contract)

This deliberately replaces the proposed query-string key to avoid access-log
exposure. Freeze this header-based route with the Business API owner:

```http
GET /files/uploads/baharsoft-demo/by-key
Authorization: Bearer <backend-access-token>
Idempotency-Key: quote:00000000-0000-4000-8000-000000000001:v1
```

Query parameters are rejected. Requires `read` on the tenant and the same client
identity that reserved the key. Another client's key is indistinguishable from
an unknown key. A completed receipt is rechecked against its active private file,
tags, size and actual SHA-256 before returning 200:

```json
{
  "ok": true,
  "state": "completed",
  "file": {
    "documentId": "<uuid>",
    "checksumSha256": "<64-lowercase-hex-characters>",
    "size": 12345,
    "mimeType": "application/pdf"
  }
}
```

Unconfirmed reservation: 202 with `{"ok":true,"state":"pending"}` and
`Retry-After: 2`. No file or completed receipt is implied. Reconciliation may
finish an interrupted publication when a complete staged/final binary survives.
It returns pending if no complete binary exists; identical upload replay can
supply the bytes again. The endpoint cannot reveal pending HTTP requests that
have not yet validated and durably reserved a key. A 404 is a point-in-time
absence of a committed reservation, not a guarantee that no request is running.

## Errors and retry policy

All opted-in upload and receipt responses/errors use `Cache-Control: no-store`.
Private error bodies contain only `{"error":"<code>"}`.

| HTTP | Code / condition | Consumer action |
| --- | --- | --- |
| 400 | `INVALID_IDEMPOTENCY_KEY`, `INVALID_PDF`, `IDEMPOTENCY_OVERWRITE_FORBIDDEN`, `INVALID_DOCUMENT_METADATA`, `INVALID_RECEIPT_QUERY`, malformed multipart, invalid path/fields | Correct input; do not blindly retry |
| 401 | `MISSING_TOKEN`, `INVALID_TOKEN` | Obtain valid service credentials/token |
| 403 | `TENANT_ACCESS_DENIED`, `INSUFFICIENT_PERMISSION` | Owner corrects grants |
| 404 | `IDEMPOTENCY_KEY_NOT_FOUND` | No reservation for this client/tenant/key at lookup time; upload with the same key if needed |
| 409 | `IDEMPOTENCY_CONFLICT`, `IDEMPOTENCY_PRIVATE_REQUIRED`, `RESERVED_UPLOAD_DESTINATION` | Conflict; do not change keys to bypass an uncertain outcome |
| 409 | `IDEMPOTENCY_PENDING` | SQLite writer busy; wait at least 2 seconds, then reconcile/retry with the same bytes and key |
| 410 | `IDEMPOTENCY_RESOURCE_GONE` | Key permanently retired; do not recreate this version |
| 413 | `FILE_TOO_LARGE`, `IDEMPOTENCY_FORM_TOO_LARGE` | Reduce binary/form size; middleware may reject the multipart before file validation |
| 429 | `UPLOAD_RATE_LIMITED` | Wait at least 5 seconds |
| 503 | `UPLOAD_STORAGE_UNAVAILABLE`, `AUTH_STORAGE_UNAVAILABLE`, `UPLOAD_CAPACITY_UNAVAILABLE` | Unknown/unavailable persistence, never absence; wait at least 5 seconds and reconcile |

Honor `Retry-After`, add jitter, and bound automated retries (for example five
attempts). Keep unresolved work durable on the consumer side for later recovery.
Connection loss, upload timeout or 503 is not proof of failure. The same stable
key must be retained. Do not send notifications until a completed receipt is
durably associated with the authorized business version by the Business API.

Work limits per application process: four simultaneous opted-in uploads, eight
receipt lookups; per authenticated client per minute: 30 upload attempts and 120
lookups. Upload body processing has a 120-second deadline. A disconnected or timed
out incomplete body does not reserve a key. After the body is complete, storage
may finish despite client disconnection; reconcile the same key. At transport
level, oversized/aborted streams may close the connection instead of delivering
a JSON error. No timers expire durable reservations.

## Durability, recovery and retention

SQLite schema 2 adds `upload_receipts` and lifecycle/immutability triggers. Binary
publication runs under `BEGIN IMMEDIATE` on a dedicated SQLite connection;
transactions never share the singleton connection with unrelated queries. The
database uniqueness constraint is authoritative across requests/processes.

1. Validate and hash quarantine bytes, then commit the permanent reservation.
2. Under a write transaction, copy to an adjacent staging file and fsync it.
3. Publish with an exclusive hard link; fsync the binary and parent directories.
4. Insert metadata and tags, and mark the receipt completed in one SQLite commit
   with `synchronous=FULL`. Only then acknowledge success.
5. Remove staging/quarantine files. If cleanup fails, completion remains valid.

| Crash point | Recovery |
| --- | --- |
| Before reservation | No receipt; retry same key. Interrupted quarantine files may need offline cleanup |
| Reserved, no complete stage | Pending; identical replay supplies bytes |
| Complete stage, before publication | Startup/lookup/replay validates stage and publishes |
| Final published, before metadata commit | Transaction rolls back; startup/lookup/replay verifies final bytes and commits metadata/receipt |
| After metadata statements, before commit | Same rollback and recovery |
| After commit, before response | Completed receipt and identical replay return the original document |

Startup recovers pending rows in batches of 100 before listening. A slow live
writer retains the database lock; a competing request waits up to five seconds
and may return retryable 409. No age-based lock stealing or duplicate publication.
Receipt-specific recovery failures remain closed and log a safe receipt ID; they
do not make legacy MyCase data unavailable. Missing/corrupt completed bytes or
unavailable persistence yield 503, never 200/404. Operator repair must use matching
backups and verify the recorded SHA-256; do not delete receipts to unblock work.

Receipts do not expire. Soft deletion, purge and hard deletion permanently
tombstone the key via database triggers; purge retains the receipt and removes
any remaining staging hard link. An owner's later manual restore of a
soft-deleted file does not reopen the key. A client
referenced by receipts cannot be hard-deleted; disable it instead.

Ordinary request failures remove quarantine files. Startup recovery and successful
receipt access remove staging files for recovered documents. A crash can leave
unreferenced quarantine files or staging files for an already completed receipt.
No live age-based sweeper removes these. During an offline maintenance window,
after stopping **all** file-server processes and backing up volumes, quarantine
files can be removed: unfinished reservations can be retried with identical
bytes. Complete pending stages/final binaries must be kept for recovery. Completed
stages can be removed only after checking the receipt and final binary checksum.
Never remove final reserved binaries based on age or lack of visible metadata:
pending receipts may legitimately reference them.

Supported deployment remains one Linux Docker container with SQLite and local
persistent volumes on a filesystem supporting hard links and fsync. NFS, object
storage, multi-host SQLite sharing and horizontally scaled servers are outside
this release. Windows tests skip directory fsync; Linux Docker tests exercise it.
Durability assumes storage honors fsync; it cannot repair external disk corruption.

## Logs and proxy settings

Application logs redact storage keys, metadata, bodies and query strings for
these routes. Do not enable Authorization/Idempotency-Key/body logging in Nginx,
Cloudflare, APM or consumer logs. Use the header contract so standard proxy URL
logs do not contain keys. If query-string attempts must also be redacted, set
`access_log off;` for this location (with the same proxy settings as the existing
host), or use an access-log format based on `$uri`, never `$request`/`$request_uri`.
Set the proxy body limit above 5,308,416 bytes, for example `6m`; keep private
responses uncached and do not add permissive CORS or public URLs.

## Local validation and release

Run `npm run verify` for legacy and new acceptance tests. Tests use only synthetic
PDFs, temporary SQLite/storage and child-process crash injection. Build the normal
Dockerfile with a development version and run the tests inside Linux; see the
Docker Desktop instructions in [the local test guide](local-idempotency-test.md).

Do not provision production clients, deploy or change consumer code until the
owner accepts the header contract and actual producer PDF output. Release version
bumping/tagging is a separate step after feature review. See
[the migration runbook](upgrade-schema-2.md) before installing the release.

## Delivery verification (2026-11-30)

Branch: `feat/idempotent-private-uploads`. The feature has not been published or
deployed. Root/admin package versions remain 1.0.2 until release preparation.

The development image `baharsoft-fileserver:idempotent-test` was built with
`VERSION=1.1.0-dev` in Docker Desktop's Linux engine on Windows. Final verification
in that image passed syntax checks for 61 JavaScript files and all 55 automated
tests, including legacy compatibility, schema-1 snapshot migration, process
crashes, concurrent processes, the inclusive 5 MiB limit and staging-link purge.
The admin production build passed. A separate ephemeral normal-server container
passed readiness, custom admin route (200) and disabled old admin route (404),
then was removed with its temporary data. Native Windows acceptance tests also
passed; Linux verifies the production directory-fsync behavior.

Security lockfiles were refreshed compatibly, including Multer 2.5.0 and Vite
8.1.7. Admin audit reports zero findings. **The full release gate is not green**:
`npm run verify:full` passes syntax/tests but fails its final audit with five
moderate findings in the SQLite build chain (`node-gyp` -> `make-fetch-happen`
-> `cacache` -> `glob` -> `minimatch`). Compatible `npm audit fix` did not remove
them. No major-version override or audit bypass was added. Resolve that dependency
decision before publishing. No VPS, production volumes, client provisioning,
credential rotation or consumer application was changed.

Changed implementation areas:

- `src/db/sqlite.js`, `src/db/upload-receipt-schema.js`: additive migration,
  constraints, lifecycle/immutability triggers and isolated transactions.
- `src/repositories/upload-receipt.repository.js`, `file.repository.js`: durable
  reservation ownership and atomic file/tag completion.
- `src/services/immutable-upload.service.js`, `file.service.js`,
  `file-validation.service.js`: validation, canonical comparison, publication,
  recovery, replay, receipt checks, protected paths and purge cleanup.
- `src/app.js`, `src/server.js`, `src/routes/file.routes.js`,
  `src/controllers/file.controller.js`, upload/auth/error middleware: routes,
  request/work limits, no-store, redaction, safe errors and startup recovery.
- `test/immutable-upload.test.js`, `test/sqlite-migration.test.js`,
  `test/fixtures/`: synthetic acceptance, migration and crash/race fixtures.
- Root/admin package manifests and lockfiles: compatible security updates.
- `README.md` and these three guides: API handoff, Docker Desktop testing and
  schema-2 upgrade/recovery.

Remaining integration acceptance: the Business API owner confirms this exact
header-based reconciliation contract; the owner approves tenant/folder and
privately provisions the dedicated client; test a real QuestPDF output and a
sanitized deployment snapshot before release/deployment acceptance.
