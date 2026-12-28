param(
    [Parameter(Mandatory)][string]$OutDir,
    [string]$Tag
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$OutDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutDir)
$null = New-Item -ItemType Directory -Force -Path $OutDir
$previousTarget = $env:CARGO_TARGET_DIR
$previousRustFlags = $env:CARGO_ENCODED_RUSTFLAGS
Push-Location $root
try {
    $config = Get-Content -Raw -LiteralPath 'src-tauri/tauri.conf.json' | ConvertFrom-Json
    $package = Get-Content -Raw -LiteralPath 'package.json' | ConvertFrom-Json
    $version = $config.version
    if ($config.productName -cne 'NextShell' -or $version -cnotmatch '^\d+\.\d+\.\d+$' -or $package.version -cne $version) {
        throw 'Release product name or version is inconsistent.'
    }
    if ($Tag -and $Tag -cne "v$version") { throw "Expected release tag v$version, got $Tag." }

    $prefix = "NextShell_${version}_x64"
    $artifacts = @("$prefix-lite-setup.exe", "$prefix-full-ipdb-setup.exe", "$prefix-portable.exe")
    $env:CARGO_TARGET_DIR = Join-Path $OutDir 'cargo'
    $release = Join-Path $env:CARGO_TARGET_DIR 'release'
    $installer = Join-Path $release "bundle/nsis/$prefix-setup.exe"
    $rendered = Join-Path $release 'nsis/x64/installer.nsi'
    foreach ($file in @($artifacts + @('SHA256SUMS.txt', 'lite.nsi', 'full.nsi'))) {
        if (Test-Path -LiteralPath (Join-Path $OutDir $file)) { throw "Release output already exists: $file" }
    }
    if (Test-Path -LiteralPath $installer) { throw "Unstaged installer already exists: $installer" }

    # Rust embeds source paths in diagnostics. Avoid distributing the builder's home or checkout path.
    $cargoHome = if ($env:CARGO_HOME) { $env:CARGO_HOME } else {
        Join-Path ([Environment]::GetFolderPath('UserProfile')) '.cargo'
    }
    $separator = [char]31
    $flags = if ($previousRustFlags) { $previousRustFlags -split $separator } else {
        $env:RUSTFLAGS -split ' ' | Where-Object { $_ }
    }
    $flags = @($flags | Where-Object { $_ }) + @(
        "--remap-path-prefix=$cargoHome=/cargo",
        "--remap-path-prefix=$root=/nextshell"
    )
    $env:CARGO_ENCODED_RUSTFLAGS = $flags -join $separator

    & node.exe scripts/prepare-nsis.mjs --check-full resources/ipdb
    if ($LASTEXITCODE -ne 0) { throw 'Full payload verification failed.' }
    & npm.cmd run tauri -- build --ci --no-bundle --no-sign -- --locked
    if ($LASTEXITCODE -ne 0) { throw 'NextShell application build failed.' }
    $program = Join-Path $release 'nextshell-desktop.exe'
    if ((Get-Item -LiteralPath $program).VersionInfo.FileVersion -cne $version) {
        throw "Unexpected application file version, expected $version."
    }
    [IO.File]::Copy($program, (Join-Path $OutDir $artifacts[2]))

    $toolsConfig = Join-Path $OutDir 'bundle-tools.json'
    Set-Content -LiteralPath $toolsConfig -Encoding utf8NoBOM '{"bundle":{"useLocalToolsDir":true}}'
    foreach ($edition in @('lite', 'full')) {
        $bundleArgs = @('bundle', '--ci', '--no-sign', '--bundles', 'nsis', '--config', $toolsConfig)
        if ($edition -eq 'full') { $bundleArgs += @('--config', 'src-tauri/tauri.full.conf.json') }
        & npm.cmd run tauri -- @bundleArgs
        if ($LASTEXITCODE -ne 0) { throw "$edition installer build failed." }
        if ((Get-Item -LiteralPath $installer).VersionInfo.FileVersion -cne $version) {
            throw "Unexpected $edition installer file version, expected $version."
        }
        $artifact = if ($edition -eq 'lite') { $artifacts[0] } else { $artifacts[1] }
        [IO.File]::Move($installer, (Join-Path $OutDir $artifact))
        [IO.File]::Copy($rendered, (Join-Path $OutDir "$edition.nsi"))
    }

    $sums = foreach ($name in ($artifacts | Sort-Object)) {
        $digest = (Get-FileHash -LiteralPath (Join-Path $OutDir $name)).Hash.ToLowerInvariant()
        "$digest  $name"
    }
    Set-Content -LiteralPath (Join-Path $OutDir 'SHA256SUMS.txt') -Encoding ascii -Value $sums
} finally {
    $env:CARGO_ENCODED_RUSTFLAGS = $previousRustFlags
    $env:CARGO_TARGET_DIR = $previousTarget
    Pop-Location
}
