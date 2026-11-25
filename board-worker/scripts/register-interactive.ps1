# Run once as the Windows user who will use the clients. Only hashes go to stdout.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][uri]$Endpoint,
    [Parameter(Mandatory)][ValidateLength(1,80)][string]$Project
)
$ErrorActionPreference = 'Stop'
if ($Endpoint.Scheme -ne 'https' -or $Endpoint.AbsolutePath -ne '/board/mcp' -or
    $Endpoint.Query -or $Endpoint.Fragment -or $Endpoint.UserInfo) { throw 'Expected HTTPS board MCP endpoint' }
$dir = Join-Path $env:LOCALAPPDATA 'ManyIris/interactive'
[void][IO.Directory]::CreateDirectory($dir)
$writers = foreach ($actor in 'local-codex-chat','local-claude-chat','local-devin-chat') {
    $path = Join-Path $dir "$actor.dpapi"
    if (!(Test-Path -LiteralPath $path)) {
        $random = [Security.Cryptography.RandomNumberGenerator]::GetBytes(32)
        $token = 'iris-dialog-' + [Convert]::ToHexString($random).ToLowerInvariant()
        $entry = @{ actor=$actor; url=$Endpoint.AbsoluteUri; project=$Project; token=$token } | ConvertTo-Json -Compress
        $cipher = ConvertTo-SecureString $entry -AsPlainText -Force | ConvertFrom-SecureString
        $tempPath = Join-Path $dir ([guid]::NewGuid().ToString() + '.tmp')
        try {
            [IO.File]::WriteAllText($tempPath, $cipher)
            [IO.File]::Move($tempPath, $path, $false)
        } finally { if ([IO.File]::Exists($tempPath)) { [IO.File]::Delete($tempPath) } }
    }
    $secure = ConvertTo-SecureString ([IO.File]::ReadAllText($path))
    try { $entry = [Net.NetworkCredential]::new('', $secure).Password | ConvertFrom-Json }
    finally { $secure.Dispose() }
    if ($entry.actor -cne $actor -or $entry.url -cne $Endpoint.AbsoluteUri -or $entry.project -cne $Project -or
        $entry.token -cnotmatch '^iris-dialog-[0-9a-f]{64}$') { throw "Existing registration differs for $actor" }
    $digest = [Security.Cryptography.SHA256]::HashData([Text.Encoding]::UTF8.GetBytes($entry.token))
    @{ actor=$actor; enabled=$true; policy='restricted'; token_sha256=[Convert]::ToHexString($digest).ToLowerInvariant() }
}
Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'interactive-mcp.ps1') -Destination $dir
@{ schema_version=1; project=$Project; writers=@($writers) } | ConvertTo-Json -Depth 4 -Compress
