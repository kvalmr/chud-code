<#
.SYNOPSIS
  Chud Code — Safe Native Windows Uninstaller
.DESCRIPTION
  Removes the installed Chud Code executable (%LOCALAPPDATA%\ChudCode\bin\chud.exe),
  cleans the User PATH entry without disturbing unrelated entries, and preserves
  user configuration/sessions/credentials unless -Purge is explicitly passed.
  Never follows NTFS junctions or symbolic links during -Purge.
#>
[CmdletBinding()]
param(
  [string]$InstallDir = $(if ($env:CHUD_INSTALL_DIR) { $env:CHUD_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "ChudCode\bin" }),
  [switch]$Purge,
  [switch]$KeepPath,
  [switch]$Force
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$ResolvedInstallRoot = [System.IO.Path]::GetFullPath($InstallDir)
if ($ResolvedInstallRoot -eq [System.IO.Path]::GetPathRoot($ResolvedInstallRoot)) {
  throw "Refusing unsafe root installation directory: $ResolvedInstallRoot"
}

function Test-PassiveChudBinary([string]$FilePath) {
  if (-not (Test-Path -LiteralPath $FilePath -PathType Leaf)) { return $false }
  $item = Get-Item -LiteralPath $FilePath -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { return $false }
  if ($item.Length -lt 1024) { return $false }
  $latin1 = [System.Text.Encoding]::GetEncoding("ISO-8859-1")
  $content = [System.IO.File]::ReadAllText($FilePath, $latin1)
  return ($content.Contains("Chud Code") -and $content.Contains("chud-code"))
}

function Remove-ChudDirectorySafely([string]$TargetPath) {
  if (-not (Test-Path -LiteralPath $TargetPath)) { return }
  $full = [System.IO.Path]::GetFullPath($TargetPath)
  if ($full -eq [System.IO.Path]::GetPathRoot($full)) {
    Write-Warning "Skipping unsafe root path: $full"
    return
  }
  $item = Get-Item -LiteralPath $full -Force
  if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
    # Never traverse junctions or directory symlinks; remove only the link itself.
    if ($item.PSIsContainer) {
      [System.IO.Directory]::Delete($full, $false)
    } else {
      [System.IO.File]::Delete($full)
    }
    Write-Host "Removed reparse link: $full"
    return
  }
  if ($item.PSIsContainer) {
    Remove-Item -LiteralPath $full -Recurse -Force
    Write-Host "Removed directory: $full"
  }
}

$TargetExe = Join-Path $ResolvedInstallRoot "chud.exe"
if (Test-Path -LiteralPath $TargetExe) {
  $item = Get-Item -LiteralPath $TargetExe -Force
  if ($item.PSIsContainer -and -not ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint)) {
    throw "Refusing to remove directory '$TargetExe'."
  }
  if (-not $Force) {
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
      throw "Refusing to remove reparse link '$TargetExe' without -Force."
    }
    if (-not (Test-PassiveChudBinary $TargetExe)) {
      throw "Refusing to remove '$TargetExe' because it is not recognized as Chud Code (pass -Force to override)."
    }
  }
  Remove-Item -LiteralPath $TargetExe -Force
  Write-Host "Removed $TargetExe"
} else {
  Write-Host "No chud.exe found at $TargetExe"
}

if (-not $KeepPath) {
  $currentUserPath = [Environment]::GetEnvironmentVariable("Path", "User")
  if (-not [string]::IsNullOrWhiteSpace($currentUserPath)) {
    $filtered = @(
      $currentUserPath -split ';' | Where-Object {
        (-not [string]::IsNullOrWhiteSpace($_)) -and ($_.Trim().TrimEnd('\') -ine $ResolvedInstallRoot.TrimEnd('\'))
      }
    )
    $updatedPath = $filtered -join ';'
    if ($updatedPath -ne $currentUserPath) {
      [Environment]::SetEnvironmentVariable("Path", $updatedPath, "User")
      Write-Host "Removed '$ResolvedInstallRoot' from User PATH."
    }
  }
}

if ($Purge) {
  $homeDir = [Environment]::GetFolderPath("UserProfile")
  $roots = @(
    $(if ($env:XDG_CONFIG_HOME) { Join-Path $env:XDG_CONFIG_HOME "chud-code" } else { Join-Path $homeDir ".config\chud-code" }),
    $(if ($env:XDG_DATA_HOME)   { Join-Path $env:XDG_DATA_HOME   "chud-code" } else { Join-Path $homeDir ".local\share\chud-code" }),
    $(if ($env:XDG_CACHE_HOME)  { Join-Path $env:XDG_CACHE_HOME  "chud-code" } else { Join-Path $homeDir ".cache\chud-code" }),
    $(if ($env:XDG_STATE_HOME)  { Join-Path $env:XDG_STATE_HOME  "chud-code" } else { Join-Path $homeDir ".local\state\chud-code" })
  )
  foreach ($dir in ($roots | Select-Object -Unique)) {
    Remove-ChudDirectorySafely $dir
  }
} else {
  Write-Host "Preserved Chud Code config, sessions, credentials, and workspace trust (pass -Purge to remove)."
}
