# Business API handoff: local immutable quote PDFs

Prepared 2026-11-30. Local integration only; the planned 1.1.0 feature is not a
published production release. Owner requested a local Docker server so Business
API can begin integration. No production deployment or email workflow change is
authorized by this handoff.

## Running instance and private configuration

Public repository:
`C:/Users/Ahmad/Documents/Baharsoft/Development/baharsoft-fileserver-public`.
Feature branch: `feat/idempotent-private-uploads`.

| Setting | Local value |
| --- | --- |
| Windows-host backend base URL | `http://127.0.0.1:3110` |
| Image | `baharsoft-fileserver:idempotent-test` |
| Runtime version | `1.1.0-dev` |
| Compose project | `baharsoft-business-local` |
| Tenant | `baharsoft-local` |
| Folder | `offer-quotes` |
| Client ID | `baharsoft-business-api-local` |
| Permissions | `upload,read` |
| Private credentials/configuration | `.local/business-integration/client.json` in the file-server repository |
| File-server-only signing/bootstrap secrets | `.local/business-integration/.env` (do not use as client credentials) |
| Local admin UI | `http://127.0.0.1:3110/control-local-integration/` |

The owner/startup script privately provisions this test client. Read its secret
locally from `client.json` and configure the backend's protected local environment
or user-secrets mechanism. Do not paste secret values into chat, reports, source,
VITE/frontend settings or logs. `.local/` is excluded from Git and Docker context;
the startup script restricts credential file ACLs to the current Windows user.

The client and files persist in three separate project volumes:
`baharsoft-business-local_fileserver-data`,
`baharsoft-business-local_fileserver-storage`, and
`baharsoft-business-local_fileserver-quarantine`. Do not use VPS/MyCase volumes
or production credentials. The container stays running for Business API tests.

If Business API runs in another Docker container, its `localhost` is not Windows.
Attach that backend container to `baharsoft-business-local_default` and use
`http://fileserver:3000` as its base URL. Do this in the Business API's local Docker
configuration under that owner's control. The Windows-host URL above remains
correct for a backend started with dotnet/npm directly on Windows.

## Integration work requested

Keep Portal PDF generation and Business API's existing authorization and business
ownership boundaries. Business API authorizes the saved offer/version, receives
the PDF from the protected Portal backend and stores the durable mapping from
that offer/version to the file server document ID and checksum. File Server does
not read Dataverse or interpret business identifiers. Notification delivery is
separately requested and stays unchanged during this storage integration.

1. Configure this dedicated backend client locally and exchange its credentials
   for a short-lived token; cache tokens until shortly before expiry.
2. Build one stable storage key per offer/version, for example
   `offer-quote:<offer-guid>:v<nonnegative-version>`. A caller operationId is
   distinct and must not determine the storage key. A new operationId for the
   same offer/version must still use the same storage key.
3. Store the PDF privately with that key and persist the returned documentId,
   checksum, size and trusted MIME against the authorized offer/version in the
   Business API's existing durable store. Propose any required Business API
   persistence change according to that repository's instructions.
4. On an uncertain upload result, reconcile the same key. Treat only a completed
   receipt as completed storage. Reuse the same PDF bytes on replay; regenerating
   a visually identical PDF with different internal timestamps can conflict.
5. Proxy private downloads through the authorized backend. Application frontends
   never receive file-server client credentials or service Bearer tokens.

## Exact local wire contract

Authentication:

```http
POST http://127.0.0.1:3110/auth/token
Content-Type: application/x-www-form-urlencoded

grant_type=client_credentials&client_id=<local-client-id>&client_secret=<private-value>
```

HTTP Basic client credentials are also supported. The token response is
`{"access_token":"...","token_type":"Bearer","expires_in":300}`.

Upload exactly one PDF, at most 5,242,880 bytes:

```http
POST http://127.0.0.1:3110/files/upload/baharsoft-local/offer-quotes?visibility=private
Authorization: Bearer <service-access-token>
Idempotency-Key: offer-quote:<offer-guid>:v1
Content-Type: multipart/form-data; boundary=<generated-by-client>
```

Multipart fields: `file` (binary plus `.pdf` filename) and optional `metadata`
(JSON text containing `tags`). Let the client generate the multipart boundary.
Do not use `overwrite=true`. First upload returns 200 with existing file fields,
including `file.documentId`, `file.checksumSha256`, `file.size`, `file.mimeType`,
and `idempotentReplay:false`. Identical replay returns the same document with
`idempotentReplay:true`. SHA-256 is server-computed lowercase hexadecimal.

Reconciliation uses a **header, not the original proposed query parameter**:

```http
GET http://127.0.0.1:3110/files/uploads/baharsoft-local/by-key
Authorization: Bearer <service-access-token>
Idempotency-Key: offer-quote:<offer-guid>:v1
```

Completed (200):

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

Pending: 202 `{"ok":true,"state":"pending"}`, `Retry-After: 2`. A 404 with
`IDEMPOTENCY_KEY_NOT_FOUND` means no committed reservation for this client/tenant
at that instant. An upload still receiving/validating its body may not have a
reservation yet; keep the same key if uploading again. A storage failure returns
503 and must never be interpreted as absence. A 409 `IDEMPOTENCY_PENDING` is a
retryable database-writer conflict. Other 409 conflicts require investigation;
do not generate another key to bypass the immutable version constraint. A 410
means the key is permanently tombstoned. Honor Retry-After, add jitter and bound
automatic retries; keep unresolved consumer operations durable.

Private read:

```http
GET http://127.0.0.1:3110/files/document/baharsoft-local/<documentId>
Authorization: Bearer <service-access-token>
```

Keys are case-sensitive ASCII, 1-128 bytes,
`[A-Za-z0-9][A-Za-z0-9._:-]{0,127}`, scoped by stable service-client ID + tenant.
Content bytes, normalized destination/filename, private visibility and normalized
tags are bound permanently. Another client's receipt cannot be inspected.
Deletion/purge tombstones are permanent. This test client cannot delete/purge.

Full canonicalization, validation, retry, lifecycle, retention and error details:
[idempotent-uploads.md](idempotent-uploads.md). That contract is authoritative.

## Local acceptance required from Business API

- Upload an actual PDF generated by Portal/QuestPDF and verify private download.
- Replay the same bytes/key and verify one document ID and matching checksum.
- Simulate a lost response and recover using the header-based receipt endpoint.
- Different operationIds for the same offer/version converge on one storage key.
- Changing the PDF, filename, destination or tags for a committed key conflicts.
- A new offer version creates a new storage key/document.
- Pending, throttling, unavailable storage and exhausted retries remain unresolved
  consumer work rather than falsely completed storage or sent notifications.
- Existing MyCase file behavior and notification automation remain unchanged.

Return changed Business API files, test results, configuration variable names
without values, and any integration/persistence decisions still requiring owner
review. No deployment or production-secret changes.

## File-server checks already completed

The core feature passed 55 tests inside Linux Docker, including crash/restart,
concurrent processes, private reads, legacy compatibility and schema-1 migration.
The admin build and normal container startup also passed. The host smoke command
below tests the actual running local instance. A real QuestPDF sample still needs
Business API/Portal acceptance; synthetic fixtures alone do not establish that.

```powershell
# Run from the public file-server repository:
node scripts/test-business-integration.js
node scripts/test-business-integration.js --pdf 'C:\path\to\questpdf-quote.pdf'
```

The strict release audit still reports five moderate findings in the SQLite
build dependency chain. Local integration can proceed, but this development image
must not be treated as an approved production release until that gate is resolved.
