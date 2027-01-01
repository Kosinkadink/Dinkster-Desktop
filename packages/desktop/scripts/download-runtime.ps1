param([version]$RequiredVersion)

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$digest = '7ACA0477C32519E54D888102ECF02495C8C05F83D61858A73BF75958DDC29835'
$url = "https://download.visualstudio.microsoft.com/download/pr/c5d455ba-0384-409f-a5c4-c8faba4b0205/$digest/VC_redist.x64.exe"
$file = Join-Path $PSScriptRoot 'vc_redist.x64.exe'

try {
    Invoke-WebRequest -Uri $url -OutFile $file -UseBasicParsing -TimeoutSec 120 -MaximumRedirection 0
    if ((Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash -ne $digest) {
        throw 'Unexpected Microsoft runtime download.'
    }
    $signature = Get-AuthenticodeSignature -LiteralPath $file
    if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '^CN=Microsoft Corporation,') {
        throw 'Invalid Microsoft runtime signature.'
    }
    # The bootstrapper itself is a 32-bit executable. Check its signed payload identity.
    $info = (Get-Item -LiteralPath $file).VersionInfo
    if ($info.OriginalFilename -ne 'VC_redist.x64.exe' -or [version]$info.FileVersion -ne $RequiredVersion) {
        throw 'Unexpected Visual C++ runtime architecture or version.'
    }
} catch {
    Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue
    exit 1
}
