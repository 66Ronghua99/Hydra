param(
  [string]$OutDir = "",
  [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"

$RootDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$DesktopDir = Join-Path $RootDir "desktop"
$BundleDir = Join-Path $DesktopDir "src-tauri\target\release\bundle"
$BinariesDir = Join-Path $DesktopDir "src-tauri\binaries"

if ([string]::IsNullOrWhiteSpace($OutDir)) {
  $OutDir = Join-Path $RootDir "dist\desktop"
}
if ($OutDir -match "[\r\n]") {
  throw "OutDir must not contain newline characters"
}

$HubSidecar = Join-Path $BinariesDir "hydra-hub-x86_64-pc-windows-msvc.exe"
$AgentSidecar = Join-Path $BinariesDir "hydra-agent-server-x86_64-pc-windows-msvc.exe"
if (-not (Test-Path -Path $HubSidecar -PathType Leaf) -or (Get-Item $HubSidecar).Length -le 0) {
  throw "Missing required sidecar binary: $HubSidecar"
}
if (-not (Test-Path -Path $AgentSidecar -PathType Leaf) -or (Get-Item $AgentSidecar).Length -le 0) {
  throw "Missing required sidecar binary: $AgentSidecar"
}

$ForbiddenHydra = @(
  (Join-Path $BinariesDir "hydra-x86_64-pc-windows-msvc.exe"),
  (Join-Path $BinariesDir "hydra.exe")
)
foreach ($f in $ForbiddenHydra) {
  if (Test-Path -Path $f) {
    throw "Unexpected hydra.exe sidecar found in ${BinariesDir} (v1 bundles only hub + agent-server)"
  }
}

if (-not $SkipBuild) {
  Write-Host "Building Hydra self-contained Windows installer (windows-amd64, bundles: nsis)..."
  $env:CI = if ($env:CI) { $env:CI } else { "true" }
  & pnpm --dir $DesktopDir tauri build --config src-tauri/tauri.windows.conf.json --bundles nsis
  if ($LASTEXITCODE -ne 0) {
    throw "tauri build failed with exit code $LASTEXITCODE"
  }
}

$NsisDir = Join-Path $BundleDir "nsis"
$Matches = @(Get-ChildItem -Path $NsisDir -Filter "*-setup.exe" -File -ErrorAction SilentlyContinue)
if ($Matches.Count -eq 0) {
  $Matches = @(Get-ChildItem -Path $NsisDir -Filter "*.exe" -File -ErrorAction SilentlyContinue)
}
if ($Matches.Count -ne 1 -or $Matches[0].Length -le 0) {
  throw "Expected exactly 1 non-empty NSIS .exe installer under $NsisDir (found $($Matches.Count))"
}

New-Item -ItemType Directory -Path $OutDir -Force | Out-Null
$ResolvedOutDir = (Resolve-Path $OutDir).Path
$OutExe = Join-Path $ResolvedOutDir "hydra-windows-amd64-setup.exe"
Copy-Item -Path $Matches[0].FullName -Destination $OutExe -Force

$Hash = (Get-FileHash -Path $OutExe -Algorithm SHA256).Hash.ToLowerInvariant()
$ChecksumFile = Join-Path $ResolvedOutDir "checksums-windows-amd64.sha256"
$Line = "$Hash  hydra-windows-amd64-setup.exe`n"
[System.IO.File]::WriteAllText($ChecksumFile, $Line, (New-Object System.Text.UTF8Encoding($false)))

Write-Host "Packaged: $OutExe (sha256=$Hash)"
Write-Host "Wrote checksums fragment: $ChecksumFile"
