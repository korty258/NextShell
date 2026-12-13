param(
    [string]$OutDir = "resources/ipdb",
    [string]$Proxy = $env:HTTPS_PROXY
)

$ErrorActionPreference = "Stop"
New-Item -ItemType Directory -Force -Path $OutDir | Out-Null

$curlArgs = @("-sSL", "--connect-timeout", "15", "--max-time", "180")
if ($Proxy) {
    $curlArgs += @("--proxy", $Proxy)
}

Write-Host "[1/2] Downloading domestic IP database: ip2region.xdb (Apache-2.0)..."
& curl.exe @curlArgs -o (Join-Path $OutDir "ip2region.xdb") "https://raw.githubusercontent.com/lionsoul2014/ip2region/master/data/ip2region_v4.xdb"

Write-Host "[2/2] Downloading global IP database: dbip-city-lite.mmdb (CC BY 4.0)..."
$gzPath = Join-Path $OutDir "dbip-city-lite.mmdb.gz"
$mmdbPath = Join-Path $OutDir "dbip-city-lite.mmdb"
& curl.exe @curlArgs -o $gzPath "https://cdn.jsdelivr.net/npm/dbip-city-lite/dbip-city-lite.mmdb.gz"

$src = [System.IO.File]::OpenRead($gzPath)
$gz = New-Object System.IO.Compression.GZipStream($src, [System.IO.Compression.CompressionMode]::Decompress)
$dst = [System.IO.File]::Create($mmdbPath)
try {
    $gz.CopyTo($dst)
} finally {
    $dst.Close()
    $gz.Close()
    $src.Close()
    Remove-Item -Force $gzPath -ErrorAction SilentlyContinue
}

Write-Host "Done! Downloaded IP databases:"
Get-Item (Join-Path $OutDir "*") | Select-Object Name, @{N="SizeMB";E={[math]::Round($_.Length / 1MB, 2)}} | Format-Table -AutoSize
