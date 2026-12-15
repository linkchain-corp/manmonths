# Windows DPAPI (CurrentUser) protect / unprotect for the cache data key.
# Input/output are UTF-8 JSON over stdio; no values are passed on the command line.
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false)
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
try {
    Add-Type -AssemblyName System.Security
    $req = [Console]::In.ReadToEnd() | ConvertFrom-Json
    $bytes = [Convert]::FromBase64String([string]$req.data)
    # Optional entropy binds the blob to this plugin; it is not a secret.
    $entropy = [System.Text.Encoding]::UTF8.GetBytes('orca-tfs-work-items/cache-key/v1')
    $scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
    if ([string]$req.op -eq 'protect') {
        $out = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, $scope)
    } elseif ([string]$req.op -eq 'unprotect') {
        $out = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, $scope)
    } else {
        throw 'unknown op'
    }
    [Console]::Out.Write((@{ ok = $true; data = [Convert]::ToBase64String($out) } | ConvertTo-Json -Compress))
} catch {
    [Console]::Out.Write((@{ ok = $false } | ConvertTo-Json -Compress))
    exit 1
}
