[CmdletBinding()]
param([switch]$Build)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent $PSScriptRoot
$localRoot = Join-Path $repoRoot '.local\business-integration'
$envPath = Join-Path $localRoot '.env'
$clientPath = Join-Path $localRoot 'client.json'
$projectName = 'baharsoft-business-local'

function Protect-LocalFile([string]$FilePath) {
    if ($env:OS -eq 'Windows_NT') {
        $accountName = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name
        & icacls.exe $FilePath /inheritance:r /grant:r "${accountName}:(F)" | Out-Null
        if ($LASTEXITCODE -ne 0) { throw 'Could not protect the local credentials file' }
    }
}

function Write-PrivateFile([string]$FilePath, [string]$Content) {
    [System.IO.File]::WriteAllText($FilePath, $Content, [System.Text.UTF8Encoding]::new($false))
    Protect-LocalFile $FilePath
}

function New-LocalSecret {
    $bytes = New-Object byte[] 48
    $generator = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $generator.GetBytes($bytes) } finally { $generator.Dispose() }
    return [Convert]::ToBase64String($bytes)
}

$savedEnvironment = @{}
Get-ChildItem Env:FILESERVER_* | ForEach-Object {
    $savedEnvironment[$_.Name] = $_.Value
    Remove-Item -LiteralPath ("Env:" + $_.Name)
}
Push-Location $repoRoot
try {
    $engine = & docker info --format '{{.OSType}}'
    if ($LASTEXITCODE -ne 0 -or $engine.Trim() -ne 'linux') {
        throw 'Start Docker Desktop using Linux containers first'
    }
    New-Item -ItemType Directory -Force -Path $localRoot | Out-Null
    if (!(Test-Path -LiteralPath $envPath)) {
        $content = @(
            'FILESERVER_VERSION=1.1.0-dev'
            'FILESERVER_BIND_ADDRESS=127.0.0.1'
            'FILESERVER_PORT=3110'
            'FILESERVER_ADMIN_PATH=/control-local-integration'
            "FILESERVER_TOKEN_SIGNING_SECRET=$(New-LocalSecret)"
            "FILESERVER_ADMIN_BOOTSTRAP_TOKEN=$(New-LocalSecret)"
        ) -join "`n"
        Write-PrivateFile $envPath ($content + "`n")
    } else { Protect-LocalFile $envPath }

    $composeArgs = @('compose', '--project-name', $projectName, '--env-file', $envPath,
        '-f', 'deploy/compose.yaml', '-f', 'deploy/compose.integration.yaml')
    if ($Build) {
        & docker @composeArgs build fileserver
        if ($LASTEXITCODE -ne 0) { throw 'Local image build failed' }
    }
    & docker @composeArgs up -d --wait --wait-timeout 180 fileserver
    if ($LASTEXITCODE -ne 0) { throw 'Local integration container did not become healthy' }
    $ready = Invoke-RestMethod 'http://127.0.0.1:3110/health/ready'
    if ($ready.status -ne 'ok' -or $ready.version -ne '1.1.0-dev') { throw 'Unexpected local server version' }

    if (!(Test-Path -LiteralPath $clientPath)) {
        # Capture the one-time secret privately: never print it in routine output.
        $createdJson = & docker @composeArgs exec -T fileserver node scripts/manage-client.js create --client-id baharsoft-business-api-local --name 'Baharsoft Business API Local' --tenants baharsoft-local --permissions upload,read
        if ($LASTEXITCODE -ne 0) {
            throw 'Local client creation failed. If it already exists, recover its private client.json; do not rotate another client.'
        }
        $created = ($createdJson -join "`n") | ConvertFrom-Json
        if (!$created.clientSecret) { throw 'Client creation returned no secret' }
        $connection = [ordered]@{
            baseUrl = 'http://127.0.0.1:3110'
            clientId = 'baharsoft-business-api-local'
            clientSecret = $created.clientSecret
            tenant = 'baharsoft-local'
            folder = 'offer-quotes'
        }
        Write-PrivateFile $clientPath ($connection | ConvertTo-Json)
        $createdJson = $null
        $created = $null
        $connection = $null
    } else { Protect-LocalFile $clientPath }

    # Confirm a reused config still matches these isolated volumes, without logging tokens.
    $client = Get-Content -Raw -LiteralPath $clientPath | ConvertFrom-Json
    $issuedToken = Invoke-RestMethod -Method Post -Uri 'http://127.0.0.1:3110/auth/token' -Body @{
        grant_type = 'client_credentials'; client_id = $client.clientId; client_secret = $client.clientSecret
    }
    if (!$issuedToken.access_token) { throw 'Local client authentication failed' }
    $issuedToken = $null
    $client = $null
    Write-Output 'Local Business API file server is ready.'
    Write-Output 'Base URL: http://127.0.0.1:3110'
    Write-Output 'Admin UI: http://127.0.0.1:3110/control-local-integration/'
    Write-Output "Private connection settings: $clientPath"
    Write-Output 'Tenant: baharsoft-local; folder: offer-quotes; permissions: upload,read'
} finally {
    foreach ($entry in $savedEnvironment.GetEnumerator()) {
        Set-Item -LiteralPath ("Env:" + $entry.Key) -Value $entry.Value
    }
    Pop-Location
}
