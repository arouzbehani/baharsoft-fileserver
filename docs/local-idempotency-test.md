# Test immutable uploads with Docker Desktop on Windows

## Start a persistent server for Business API development

From the public repository in Windows PowerShell, with Docker Desktop running
Linux containers:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File scripts/start-business-integration.ps1 -Build
node scripts/test-business-integration.js
```

The startup command builds the development image, starts the isolated Compose
project `baharsoft-business-local` on `http://127.0.0.1:3110`, and creates a
dedicated `upload,read` client for tenant `baharsoft-local`. It stores local-only
secrets in protected, Git/Docker-ignored files under `.local/business-integration`.
It does not print secrets. Keep that directory paired with its three project
volumes. Re-running the command reuses the environment, client and stored files;
it does not rotate credentials. Omit `-Build` to start without rebuilding.

Run a real PDF from Portal/QuestPDF through the same checks:

```powershell
node scripts/test-business-integration.js --pdf 'C:\path\to\quote.pdf'
```

The test authenticates, uploads, replays, reconciles, downloads privately, verifies
the bytes/hash, rejects anonymous download, and checks changed-metadata conflict.
Each invocation uses a fresh test key and leaves one document in the local test
tenant. Output includes only a safe receipt/test summary. It requires Node 22+
on Windows, uses the protected connection file, and refuses a remote base URL.

Share [the Business API handoff](business-api-local-handoff.md) with the consuming
backend's developer/agent. Do not copy actual secrets into the handoff or chat.
Local admin: `http://127.0.0.1:3110/control-local-integration/`. If you want to
create an administrator, obtain the bootstrap token privately from the ignored
local `.env`; the backend client itself needs no administrator account.

To stop/start while preserving the local files and client:

```powershell
$composeArgs = @('compose', '--project-name', 'baharsoft-business-local',
  '--env-file', '.local/business-integration/.env',
  '-f', 'deploy/compose.yaml', '-f', 'deploy/compose.integration.yaml')
docker @composeArgs stop fileserver
docker @composeArgs start fileserver
```

Do not use `down -v` if you want to preserve this test client's files and receipts.
If the Business API is containerized too, use the shared-network settings in the
handoff; container-localhost is not the Windows host.

## Run the isolated automated regression suite

Use Docker Desktop in **Linux containers** mode. These commands run from the
public repository in Windows PowerShell 5.1 or PowerShell 7. They create a separate
local image and an ephemeral test container. No VPS, existing Docker service,
host `.env`, production credentials or production volume is used.

```powershell
docker info --format '{{.OSType}}'
# Must print linux.

docker build --build-arg VERSION=1.1.0-dev -t baharsoft-fileserver:idempotent-test .
if ($LASTEXITCODE -ne 0) { throw 'Docker image build failed' }

$testSource = Join-Path (Get-Location).Path 'test'
$dockerArgs = @(
  'run', '--rm', '--network', 'none', '--read-only',
  '--tmpfs', '/tmp:rw,nosuid,size=256m',
  '--mount', "type=bind,source=$testSource,target=/app/test,readonly",
  '--entrypoint', 'sh', 'baharsoft-fileserver:idempotent-test',
  '-c', 'node --test test/*.test.js'
)
docker @dockerArgs
if ($LASTEXITCODE -ne 0) { throw 'Linux acceptance tests failed' }
```

The normal Dockerfile builds both the API and admin UI, installing Linux-native
SQLite dependencies. Tests then use actual HTTP requests on localhost inside
the container; no external port or network is needed. Each suite has its own
temporary database, storage and quarantine directories under `/tmp`. The host
`test` directory is mounted read-only because tests are excluded from published
images. Rebuild the image after changing implementation code.

The acceptance suite exercises first upload, replay, receipt lookup, private
download, mismatched bytes/properties, independent clients/tenants, credentials,
oversized/spoofed files, interrupted multipart bodies, SQLite failures, lifecycle
tombstones and no-store/log redaction. Separate child processes exit before/after
staging, publication and metadata commit, then recovery verifies a single document
ID. Concurrent process tests verify database uniqueness. Linux tests exercise
hard links and directory fsync; native Windows tests skip directory fsync.

The pre-existing MyCase-compatible test suite also runs in this command. It
checks ordinary upload/download, filename copies, metadata, private/public reads,
admin access, delete/restore and credential rotation. The migration test verifies
preservation of a schema-1 snapshot's documents, tags and client identity.

Expected application error logs are emitted for deliberately rejected inputs.
Judge success by the final test totals and process exit code, not by the presence
of the word `error` in those deliberate test cases. A successful build/test run
does not substitute for acceptance with an actual QuestPDF-generated PDF and a
sanitized snapshot of the deployed database.

For an interactive admin-panel check, start another isolated container with new
local-only secrets and a unique localhost port, using the normal deployment guide.
Never point local tests at the MyCase volumes. The development image reports
`1.1.0-dev` at runtime; package manifests stay at the current released version
until the separate release-preparation commit.
