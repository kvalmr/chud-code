# Installation

Chud Code is a single executable (`chud`, or `chud.exe` on Windows). Installing a release needs no Node.js or Python runtime and no administrator access.

| Target | Status | Default location |
| --- | --- | --- |
| Linux x86-64 (glibc 2.35+) | Primary | `~/.local/bin/chud` |
| macOS Apple Silicon | Primary | `~/.local/bin/chud` |
| Linux ARM64, macOS Intel | Experimental: cross-compiled, not natively tested | `~/.local/bin/chud` |
| Windows x86-64, ARM64 | Experimental: cross-compiled, not natively tested | `%LOCALAPPDATA%\ChudCode\bin\chud.exe` |

Release binaries are not code-signed or notarized. SHA-256 checksums establish file integrity, not publisher identity.

## Linux and macOS

Download the installer and checksum list, check the installer, read it, then run it:

```bash
RELEASE=https://github.com/kvalmr/chud-code/releases/download/v0.2.0-rc7
curl -fL --proto '=https' --tlsv1.2 -sSO "$RELEASE/install.sh"
curl -fL --proto '=https' --tlsv1.2 -sSO "$RELEASE/SHA256SUMS"
shasum -a 256 -c <(awk '$2 == "install.sh" {print}' SHA256SUMS)
less install.sh
bash install.sh --version v0.2.0-rc7
chud --version
```

The installer selects the archive for your platform, checks its SHA-256 against `SHA256SUMS` before extracting, rejects archive entries that would escape the extraction directory or create links, and installs atomically. It identifies an existing `chud` by inspecting the file, without running it. Use `--install-dir <path>` to install somewhere other than `~/.local/bin`.

## Windows (PowerShell)

```powershell
$Release = "https://github.com/kvalmr/chud-code/releases/download/v0.2.0-rc7"
Invoke-WebRequest "$Release/install.ps1" -OutFile .\install.ps1
Invoke-WebRequest "$Release/SHA256SUMS" -OutFile .\SHA256SUMS
$Expected = ((Get-Content .\SHA256SUMS | Where-Object { $_ -match '  install.ps1$' }) -split '\s+')[0]
if ((Get-FileHash .\install.ps1 -Algorithm SHA256).Hash.ToLowerInvariant() -ne $Expected) { throw "Installer checksum mismatch" }
Get-Content .\install.ps1 | more
.\install.ps1 -Version v0.2.0-rc7
chud --version
```

The Windows builds are experimental. The installer adds the install directory to the user `PATH`; pass `-NoPathUpdate` to skip that. Native Windows has no shell sandbox. When you need shell isolation on Windows, run the Linux build in WSL2 with Bubblewrap.

## Offline installation

Download the archive for your platform, the installer and `SHA256SUMS`. For Linux x86-64:

```bash
shasum -a 256 -c <(awk '$2 == "install.sh" || $2 == "chud-0.2.0-rc7-linux-x64.tar.gz" {print}' SHA256SUMS)
bash install.sh --archive ./chud-0.2.0-rc7-linux-x64.tar.gz --checksum-file ./SHA256SUMS
```

For macOS Apple Silicon, use the `darwin-arm64` archive. On Windows, run `.\install.ps1 -Archive <zip> -ChecksumFile .\SHA256SUMS`. Each archive contains the executable, `LICENSE` and `NOTICE`. To build from source instead, see [DEVELOPMENT.md](DEVELOPMENT.md).

## First run

Run `chud`, then `/local` for a local inference server or `/connect` for a hosted provider. `/trust` shows what a repository asks to run before you trust it. To start without contacting the model catalog service, set `CHUD_DISABLE_MODELS_FETCH=1`.

## Upgrading

Automatic upgrades are disabled. To upgrade, run the installer again with the version you want. Configuration and sessions are kept, and stay separate from OpenCode's.

## Uninstalling

Stop Chud Code's background service and remove its cache, then delete the executable:

```bash
chud uninstall --dry-run   # show what would be removed
chud uninstall
rm ~/.local/bin/chud       # or the directory you passed to --install-dir
```

`chud uninstall` keeps configuration, sessions, credentials and Workspace Trust decisions. It does not delete an executable installed by `install.sh`; remove that file yourself as shown.

To remove everything, sign out of saved accounts first so their native credential-vault entries are deleted, then remove the executable and Chud Code's directories:

```bash
chud auth list
chud auth logout <integration>   # repeat for each saved account
chud uninstall --force
rm ~/.local/bin/chud
rm -rf "${XDG_CONFIG_HOME:-$HOME/.config}/chud-code" \
       "${XDG_DATA_HOME:-$HOME/.local/share}/chud-code" \
       "${XDG_CACHE_HOME:-$HOME/.cache}/chud-code" \
       "${XDG_STATE_HOME:-$HOME/.local/state}/chud-code"
```

These are Chud Code's own directories; OpenCode's `opencode` directories are not affected. On macOS, any remaining Keychain items appear in Keychain Access under the service `ai.chud-code.credentials`. On Linux, `secret-tool search service ai.chud-code.credentials` lists any remaining Secret Service entries.

On Windows, run `chud uninstall`, delete `%LOCALAPPDATA%\ChudCode\bin\chud.exe`, and remove that directory from your user `PATH`. To remove all data, also delete the `chud-code` folders under `%USERPROFILE%\.config`, `%USERPROFILE%\.local\share`, `%USERPROFILE%\.cache` and `%USERPROFILE%\.local\state`.

From a source checkout, `bash script/uninstall-chud.sh --purge` (Windows: `.\script\uninstall-chud.ps1 -Purge`) removes the executable and the same four directories in one step.
