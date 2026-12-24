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

# Enforce strict v1 2-file allowlist & non-reparse/non-symlink validation under desktop/src-tauri/binaries/ ([W-SIDECAR-1]).
if (-not (Test-Path -Path $BinariesDir -PathType Container)) {
  throw "Missing sidecar directory: $BinariesDir"
}
$BinDirItem = Get-Item -LiteralPath $BinariesDir -Force
if (($BinDirItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw "Refusing symlink/reparse sidecar directory: $BinariesDir"
}

$ExpectedSidecars = @(
  "hydra-agent-server-x86_64-pc-windows-msvc.exe",
  "hydra-hub-x86_64-pc-windows-msvc.exe"
)
$FoundNames = New-Object System.Collections.Generic.List[string]
foreach ($item in Get-ChildItem -LiteralPath $BinariesDir -Force) {
  if ($item.Name -eq ".gitkeep") {
    continue
  }
  if (($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Refusing symlink/reparse sidecar: $($item.FullName)"
  }
  if ($item.PSIsContainer -or $item.Length -le 0) {
    throw "Sidecar must be a non-empty regular file: $($item.FullName)"
  }
  if ($ExpectedSidecars -notcontains $item.Name) {
    throw "Unexpected file '$($item.Name)' in $BinariesDir (strictly allowlisted: $($ExpectedSidecars -join ', '))"
  }
  $FoundNames.Add($item.Name)
}
$SortedFound = @($FoundNames | Sort-Object)
if ($SortedFound.Count -ne 2 -or $SortedFound[0] -ne $ExpectedSidecars[0] -or $SortedFound[1] -ne $ExpectedSidecars[1]) {
  throw "Expected strictly $($ExpectedSidecars -join ' and ') under $BinariesDir (found: $($SortedFound -join ', '))"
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
