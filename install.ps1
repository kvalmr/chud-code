<#
.SYNOPSIS
  Chud Code — Native Windows User-Local Installer (x64 & ARM64)
.DESCRIPTION
  Downloads or verifies a Chud Code Windows release .zip archive, validates SHA-256
  integrity and archive paths before extraction, passively inspects any existing
  chud.exe, installs into %LOCALAPPDATA%\ChudCode\bin\chud.exe without requiring
  Administrator privileges, and safely adds the install directory to User PATH.
#>
[CmdletBinding()]
param(
  [string]$Version = $(if ($env:CHUD_VERSION) { $env:CHUD_VERSION } else { "latest" }),
  [string]$Repo = $(if ($env:CHUD_GITHUB_REPO) { $env:CHUD_GITHUB_REPO } else { "kvalmr/chud-code" }),
  [string]$BaseUrl = $(if ($env:CHUD_RELEASE_BASE_URL) { $env:CHUD_RELEASE_BASE_URL } else { "" }),
  [string]$Archive = "",
  [string]$ChecksumFile = "",
  [string]$InstallDir = $(if ($env:CHUD_INSTALL_DIR) { $env:CHUD_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "ChudCode\bin" }),
  [switch]$NoPathUpdate,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

if ([string]::IsNullOrWhiteSpace($InstallDir)) {
  throw "Refusing empty installation directory."
}
$ResolvedInstallRoot = [System.IO.Path]::GetFullPath($InstallDir)
if ($ResolvedInstallRoot -eq [System.IO.Path]::GetPathRoot($ResolvedInstallRoot)) {
  throw "Refusing unsafe root installation directory: $ResolvedInstallRoot"
}

function Get-ChudTargetArch {
  try {
    $osArch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToUpperInvariant()
    switch ($osArch) {
      "X64"   { return "windows-x64" }
      "ARM64" { return "windows-arm64" }
    }
  } catch {}

  $procArch = "$env:PROCESSOR_ARCHITEW6432;$env:PROCESSOR_ARCHITECTURE".ToUpperInvariant()
  if ($procArch -match "ARM64") { return "windows-arm64" }
  if ($procArch -match "AMD64|X86_64") { return "windows-x64" }
  throw "Unsupported Windows architecture: $procArch"
}

function Assert-HttpsUrl([string]$Url) {
  $uri = [System.Uri]$Url
  if ($uri.Scheme -ne "https") {
    throw "Refusing insecure non-HTTPS download URL: $Url"
  }
}

function Test-PassiveChudBinary([string]$FilePath) {
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
  $item = Get-Item -LiteralPath $FilePath -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $false }
  if ($item.Length -lt 1024) { return $false }

  $stream = [System.IO.File]::OpenRead($FilePath)
  try {
    $header = New-Object byte[] 2
    if ($stream.Read($header, 0, 2) -lt 2) { return $false }
    # Verify Windows MZ PE header
    if ($header[0] -ne 0x4D -or $header[1] -ne 0x5A) { return $false }
  } finally {
    $stream.Dispose()
  }

  $latin1 = [System.Text.Encoding]::GetEncoding("ISO-8859-1")
  $content = [System.IO.File]::ReadAllText($FilePath, $latin1)
  return ($content.Contains("Chud Code") -and $content.Contains("chud-code"))
}

function Get-ExpectedSha256([string]$SumPath, [string]$ArchiveName) {
  foreach ($line in [System.IO.File]::ReadAllLines($SumPath)) {
    $trimmed = $line.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { continue }
    $parts = $trimmed -split '\s+', 2
    if ($parts.Count -ge 2) {
      $hash = $parts[0].Trim().ToLowerInvariant()
      $name = $parts[1].Trim().TrimStart('*').TrimStart('.').TrimStart('/', '\')
      if ($name -eq $ArchiveName -and $hash -match '^[0-9a-f]{64}$') {
        return $hash
      }
    }
  }
  $allLines = @([System.IO.File]::ReadAllLines($SumPath) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  if ($allLines.Count -eq 1 -and $allLines[0].Trim() -match '^[0-9A-Fa-f]{64}$') {
    return $allLines[0].Trim().ToLowerInvariant()
  }
  return $null
}

$TargetExe = Join-Path $ResolvedInstallRoot "chud.exe"
if (Test-Path -LiteralPath $TargetExe) {
  $existingItem = Get-Item -LiteralPath $TargetExe -Force
  if ($existingItem.PSIsContainer) {
    throw "Refusing to overwrite directory '$TargetExe'."
  }
  if (($existingItem.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -and -not $Force) {
    throw "Refusing to replace reparse point / symlink '$TargetExe' (pass -Force to override)."
  }
  if (-not $Force -and -not (Test-PassiveChudBinary $TargetExe)) {
    throw "Refusing to overwrite existing '$TargetExe' because it is not recognized as Chud Code (pass -Force to replace)."
  }
}

$Platform = Get-ChudTargetArch
$WorkDir = Join-Path ([System.IO.Path]::GetTempPath()) ("chud-install-" + [System.Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $WorkDir -Force | Out-Null

try {
  if (-not [string]::IsNullOrWhiteSpace($Archive)) {
    if (-not (Test-Path -LiteralPath $Archive -PathType Leaf)) {
      throw "Archive not found: $Archive"
    }
    $LocalArchive = (Resolve-Path -LiteralPath $Archive).Path
    $ArchiveBaseName = [System.IO.Path]::GetFileName($LocalArchive)
    if ([string]::IsNullOrWhiteSpace($ChecksumFile)) {
      $candidateSingle = [System.IO.Path]::ChangeExtension($LocalArchive, ".sha256")
      $candidateSums = Join-Path ([System.IO.Path]::GetDirectoryName($LocalArchive)) "SHA256SUMS"
      if (Test-Path -LiteralPath $candidateSingle -PathType Leaf) {
        $ChecksumFile = $candidateSingle
      } elseif (Test-Path -LiteralPath $candidateSums -PathType Leaf) {
        $ChecksumFile = $candidateSums
      } else {
        throw "Checksum file required: pass -ChecksumFile <SHA256SUMS> or place SHA256SUMS alongside $ArchiveBaseName."
      }
    }
    $LocalChecksum = (Resolve-Path -LiteralPath $ChecksumFile).Path
  } else {
    [System.Net.ServicePointManager]::SecurityProtocol = [System.Net.ServicePointManager]::SecurityProtocol -bor [System.Net.SecurityProtocolType]::Tls12

    if ([string]::IsNullOrWhiteSpace($BaseUrl)) {
      if ([string]::IsNullOrWhiteSpace($Repo)) {
        throw "Specify -Repo <owner/chud-code> (or CHUD_GITHUB_REPO) or -Archive <path-to-zip>."
      }
      if ($Repo -notmatch '^[A-Za-z0-9._-]+/[A-Za-z0-9._-]+$') {
        throw "Invalid GitHub repository slug: '$Repo'"
      }
      if ($Version -eq "latest") {
        $apiUrl = "https://api.github.com/repos/$Repo/releases/latest"
        Assert-HttpsUrl $apiUrl
        $releaseInfo = Invoke-RestMethod -Uri $apiUrl -Headers @{ "User-Agent" = "chud-code-installer" }
        $tag = "$($releaseInfo.tag_name)"
        if ([string]::IsNullOrWhiteSpace($tag)) {
          throw "Could not resolve latest release tag from $apiUrl (for prereleases, pass -Version v0.2.0-rc7)."
        }
      } else {
        $tag = if ($Version.StartsWith("v")) { $Version } else { "v$Version" }
      }
      if ($tag -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._]+)?$') {
        throw "Invalid release tag format: '$tag'"
      }
      $verNum = $tag.Substring(1)
      $BaseUrl = "https://github.com/$Repo/releases/download/$tag"
    } else {
      $BaseUrl = $BaseUrl.TrimEnd('/')
      if ($Version -eq "latest") {
        throw "-Version <X.Y.Z> is required when using -BaseUrl."
      }
      $verNum = $Version.TrimStart('v')
      if ($verNum -notmatch '^[0-9]+\.[0-9]+\.[0-9]+(-[A-Za-z0-9._]+)?$') {
        throw "Invalid version format: '$Version'"
      }
    }

    Assert-HttpsUrl $BaseUrl
    $ArchiveBaseName = "chud-$verNum-$Platform.zip"
    $ArchiveUrl = "$BaseUrl/$ArchiveBaseName"
    $SumsUrl = "$BaseUrl/SHA256SUMS"
    $SingleSumUrl = "$BaseUrl/chud-$verNum-$Platform.sha256"

    Assert-HttpsUrl $ArchiveUrl
    $LocalArchive = Join-Path $WorkDir $ArchiveBaseName
    $LocalChecksum = Join-Path $WorkDir "SHA256SUMS"

    Write-Host "Downloading $ArchiveBaseName..."
    Invoke-WebRequest -Uri $ArchiveUrl -OutFile $LocalArchive -UseBasicParsing
    try {
      Assert-HttpsUrl $SumsUrl
      Invoke-WebRequest -Uri $SumsUrl -OutFile $LocalChecksum -UseBasicParsing
    } catch {
      Assert-HttpsUrl $SingleSumUrl
      Invoke-WebRequest -Uri $SingleSumUrl -OutFile $LocalChecksum -UseBasicParsing
    }
  }

  $ExpectedHash = Get-ExpectedSha256 -SumPath $LocalChecksum -ArchiveName $ArchiveBaseName
  if ([string]::IsNullOrWhiteSpace($ExpectedHash)) {
    throw "Could not find SHA-256 entry for '$ArchiveBaseName' in '$LocalChecksum'."
  }

  $ActualHash = (Get-FileHash -LiteralPath $LocalArchive -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($ActualHash -ne $ExpectedHash) {
    throw "SHA-256 verification FAILED for '$ArchiveBaseName'! Expected: $ExpectedHash, Actual: $ActualHash"
  }
  Write-Host "Verified SHA-256: $ActualHash"

  Add-Type -AssemblyName System.IO.Compression.FileSystem
  $zip = [System.IO.Compression.ZipFile]::OpenRead($LocalArchive)
  try {
    $hasExe = $false
    foreach ($entry in $zip.Entries) {
      $entryName = $entry.FullName.Replace('\', '/')
      if ($entryName.StartsWith("/") -or $entryName.Contains("..")) {
        throw "Refusing zip archive with unsafe path traversal entry: '$($entry.FullName)'"
      }
      switch ($entryName) {
        "chud.exe"  { $hasExe = $true }
        "LICENSE"   {}
        "NOTICE"    {}
        "README.md" {}
        default     { throw "Refusing zip archive containing unexpected entry: '$($entry.FullName)'" }
      }
    }
    if (-not $hasExe) {
      throw "Release archive '$ArchiveBaseName' does not contain top-level 'chud.exe'."
    }
  } finally {
    $zip.Dispose()
  }

  $ExtractDir = Join-Path $WorkDir "extracted"
  [System.IO.Compression.ZipFile]::ExtractToDirectory($LocalArchive, $ExtractDir)
  $ExtractedExe = Join-Path $ExtractDir "chud.exe"
  if (-not (Test-PassiveChudBinary $ExtractedExe)) {
    throw "Extracted executable failed passive Chud Code PE/identity verification."
  }

  New-Item -ItemType Directory -Path $ResolvedInstallRoot -Force | Out-Null
  $StagedExe = Join-Path $ResolvedInstallRoot ("chud.exe.tmp." + $PID)
  Copy-Item -LiteralPath $ExtractedExe -Destination $StagedExe -Force

  # Clean up any previous stale .old.* binaries when unlocked
  Get-ChildItem -LiteralPath $ResolvedInstallRoot -Filter "chud.exe.old.*" -Force -ErrorAction SilentlyContinue | ForEach-Object {
    Remove-Item -LiteralPath $_.FullName -Force -ErrorAction SilentlyContinue
  }

  if (Test-Path -LiteralPath $TargetExe) {
    try {
      Move-Item -LiteralPath $StagedExe -Destination $TargetExe -Force
    } catch {
      # Handle running/locked chud.exe on Windows by renaming the active image out of the way first
      $BackupExe = "$TargetExe.old.$PID"
      Move-Item -LiteralPath $TargetExe -Destination $BackupExe -Force
      Move-Item -LiteralPath $StagedExe -Destination $TargetExe -Force
      Remove-Item -LiteralPath $BackupExe -Force -ErrorAction SilentlyContinue
    }
  } else {
    Move-Item -LiteralPath $StagedExe -Destination $TargetExe -Force
  }

  Write-Host "Installed Chud Code -> $TargetExe"

  if (-not $NoPathUpdate) {
    $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $segments = @()
    if (-not [string]::IsNullOrWhiteSpace($currentUserPath)) {
      $segments = @($currentUserPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
    }
    $alreadyInPath = $false
    foreach ($seg in $segments) {
      if ($seg.Trim().TrimEnd('\') -ieq $ResolvedInstallRoot.TrimEnd('\')) {
        $alreadyInPath = $true
        break
      }
    }
    if (-not $alreadyInPath) {
      $newUserPath = if ([string]::IsNullOrWhiteSpace($currentUserPath)) {
        $ResolvedInstallRoot
      } else {
        "$($currentUserPath.TrimEnd(';'));$ResolvedInstallRoot"
      }
      [Environment]::SetEnvironmentVariable("Path", $newUserPath, "User")
      $env:Path = "$ResolvedInstallRoot;$env:Path"
      Write-Host "Added '$ResolvedInstallRoot' to User PATH (restart open terminals to pick up PATH)."
    }
  }

  & $TargetExe --version
} finally {
  if (Test-Path -LiteralPath $WorkDir) {
    Remove-Item -LiteralPath $WorkDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}
