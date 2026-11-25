# Windows stdio transport for a project-scoped Iris MCP registration.
# Its HTTPS endpoint and dedicated token are stored together under Windows DPAPI.
[CmdletBinding()]
param(
    [Parameter(Mandatory)]
    [ValidateSet('local-codex-chat', 'local-claude-chat', 'local-devin-chat')]
    [string]$Actor
)

$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$file = Join-Path $env:LOCALAPPDATA "ManyIris/interactive/$Actor.dpapi"
$secret = ConvertTo-SecureString ([IO.File]::ReadAllText($file))
$registration = [Net.NetworkCredential]::new('', $secret).Password | ConvertFrom-Json -AsHashtable
$endpoint = [uri]$registration.url
if ($registration.actor -cne $Actor -or $endpoint.Scheme -ne 'https' -or
    $endpoint.AbsolutePath -ne '/board/mcp' -or $endpoint.UserInfo -or $endpoint.Query -or
    $endpoint.Fragment -or $registration.token -cnotmatch '^iris-dialog-[0-9a-f]{64}$') {
    throw 'Invalid Iris interactive registration'
}

$handler = [Net.Http.HttpClientHandler]::new()
$handler.AllowAutoRedirect = $false
$handler.UseCookies = $false
$client = [Net.Http.HttpClient]::new($handler)
$client.Timeout = [TimeSpan]::FromSeconds(45)
$client.DefaultRequestHeaders.Authorization = [Net.Http.Headers.AuthenticationHeaderValue]::new('Bearer', $registration.token)
$client.DefaultRequestHeaders.Accept.ParseAdd('application/json')
try {
    while ($null -ne ($line = [Console]::ReadLine())) {
        if ([string]::IsNullOrWhiteSpace($line)) { continue }
        $message = $null
        $body = $null
        $response = $null
        try {
            $message = ConvertFrom-Json -InputObject $line -AsHashtable -Depth 60
            $body = [Net.Http.StringContent]::new($line, [Text.Encoding]::UTF8, 'application/json')
            $response = $client.PostAsync($endpoint, $body).GetAwaiter().GetResult()
            if (!$message.Contains('id')) { continue }
            if (!$response.IsSuccessStatusCode) { throw 'Request refused' }
            $reply = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult() | ConvertFrom-Json -AsHashtable -Depth 80
            if ($reply.jsonrpc -ne '2.0' -or $reply.id -ne $message.id) { throw 'Invalid MCP response' }
            [Console]::WriteLine((ConvertTo-Json $reply -Depth 80 -Compress))
        } catch {
            if ($null -eq $message -or $message.Contains('id')) {
                $id = if ($null -ne $message) { $message.id }
                $errorReply = @{jsonrpc='2.0'; id=$id; error=@{code=-32603; message='Iris MCP request failed; check connection and registration'}}
                [Console]::WriteLine((ConvertTo-Json $errorReply -Depth 5 -Compress))
            }
        } finally {
            if ($response) { $response.Dispose() }
            if ($body) { $body.Dispose() }
        }
    }
} finally {
    $client.Dispose()
    $secret.Dispose()
}
