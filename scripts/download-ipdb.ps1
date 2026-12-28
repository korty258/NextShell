param(
    [string]$OutDir = 'resources/ipdb',
    [string]$Proxy = $env:HTTPS_PROXY
)

$ErrorActionPreference = 'Stop'
$null = New-Item -ItemType Directory -Force -Path $OutDir
$OutDir = (Resolve-Path -LiteralPath $OutDir).Path
$staging = Join-Path $OutDir ('.ipdb-download-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $staging
$xdb = 'ip2region.xdb'
$mmdb = 'dbip-city-lite.mmdb'
$curlArgs = @('--fail', '--silent', '--show-error', '--location', '--connect-timeout', '15', '--max-time', '180')
if ($Proxy) { $curlArgs += @('--proxy', $Proxy) }

function Get-Database([string]$Name, [string]$Url) {
    & curl.exe @curlArgs --output (Join-Path $staging $Name) $Url
    if ($LASTEXITCODE -ne 0) { throw "Download failed for $Name (curl exit $LASTEXITCODE)." }
}

try {
    # These upstream revisions reproduce the already-approved v0.1.2 payloads.
    Get-Database $xdb 'https://raw.githubusercontent.com/lionsoul2014/ip2region/f1781b7f9b7a17c96246433d83804404f0a22120/data/ip2region_v4.xdb'
    Get-Database "$mmdb.gz" 'https://cdn.jsdelivr.net/npm/dbip-city-lite@1.0.20/dbip-city-lite.mmdb.gz'

    $source = [IO.File]::OpenRead((Join-Path $staging "$mmdb.gz"))
    try {
        $gzip = [IO.Compression.GZipStream]::new($source, [IO.Compression.CompressionMode]::Decompress)
        try {
            $destination = [IO.File]::Create((Join-Path $staging $mmdb))
            try { $gzip.CopyTo($destination) } finally { $destination.Dispose() }
        } finally { $gzip.Dispose() }
    } finally { $source.Dispose() }

    & node.exe (Join-Path $PSScriptRoot 'prepare-nsis.mjs') --check-full $staging
    if ($LASTEXITCODE -ne 0) { throw 'Downloaded databases did not match the approved Full payload.' }

    foreach ($name in @($xdb, $mmdb)) {
        $target = Join-Path $OutDir $name
        if (Test-Path -LiteralPath $target) {
            if ((Get-FileHash -LiteralPath $target).Hash -ne (Get-FileHash -LiteralPath (Join-Path $staging $name)).Hash) {
                throw "Refusing to overwrite $target. Choose an empty output directory."
            }
        }
    }
    foreach ($name in @($xdb, $mmdb)) {
        $target = Join-Path $OutDir $name
        if (!(Test-Path -LiteralPath $target)) { [IO.File]::Move((Join-Path $staging $name), $target) }
        Get-Item -LiteralPath $target | Select-Object Name, Length
    }
} finally {
    foreach ($name in @($xdb, $mmdb, "$mmdb.gz")) {
        [IO.File]::Delete((Join-Path $staging $name))
    }
    [IO.Directory]::Delete($staging)
}
