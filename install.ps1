# Installs OhMyGame's `omg` for you alone, no admin rights, on Windows (10 1803 or later, for its tar):
#
#   irm <where this file is>/install.ps1 | iex
#   & ([scriptblock]::Create((irm <where this file is>/install.ps1))) -Uninstall
#
# As install.sh does on macOS and Linux: the package (from `bun run package`) goes to %LOCALAPPDATA%\omg, and its
# bin folder, with `omg` and `ohmygame`, onto your PATH; its desktop app (if built with --desktop) goes in the Start
# menu as OhMyGame. Uninstalling removes those and leaves your games and ~\.ohmygame alone.
#
# OMG_DOWNLOAD_URL  where omg-win32-<arch>.tar.gz and its .sha256 are: a URL, or a folder on this computer; without
#                   it, this file's own folder when the package is there, else OhMyGame's mirror, else the latest
#                   GitHub release
# OMG_INSTALL_DIR   instead of %LOCALAPPDATA%\omg
# OMG_KEEP_PATH     set to leave your PATH as it is (the tests do)
# OMG_START_MENU    instead of your Start menu's Programs folder, for the desktop app's shortcut
param([switch]$Uninstall)
# `irm | iex` runs this in the person's own session: the child scope keeps $ErrorActionPreference, these variables and
# functions from staying there after it ends, and `throw` and `return` stand in for exiting, which would close their
# window before they could read why.
& {
$ErrorActionPreference = "Stop"

# Run from a folder that has the package beside it (a downloaded build), that folder.
$Mirror = "https://updates.ohmygame.ai/desktop/omg/latest"
$GitHub = "https://github.com/WhiteTowerAI/ohmygame/releases/latest/download"
$LocalBundle = -not $env:OMG_DOWNLOAD_URL -and $PSScriptRoot -and (Test-Path (Join-Path $PSScriptRoot "omg-win32-*.tar.gz"))
$Download = if ($env:OMG_DOWNLOAD_URL) { $env:OMG_DOWNLOAD_URL } elseif ($LocalBundle) { $PSScriptRoot } else { $Mirror }
[string[]]$Sources = if (-not $env:OMG_DOWNLOAD_URL -and -not $LocalBundle) { @($Mirror, $GitHub) } else { @($Download) }
$Data = if ($env:OMG_INSTALL_DIR) { $env:OMG_INSTALL_DIR } else { Join-Path $env:LOCALAPPDATA "omg" }
$Data = [IO.Path]::GetFullPath($ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Data))
if ($Data -eq [IO.Path]::GetPathRoot($Data)) { throw "OMG_INSTALL_DIR must name a folder under the drive root." }
$Data = $Data.TrimEnd([char[]] '\/')
$Old = "$Data.old"
$Bin = Join-Path $Data "bin"
# The old Electron app's shortcut had this name too: the new app has its name and id, so it takes the shortcut over.
$StartMenu = if ($env:OMG_START_MENU) { $env:OMG_START_MENU } else { [Environment]::GetFolderPath("Programs") }
$Shortcut = Join-Path $StartMenu "OhMyGame.lnk"

# Run with -File (install.cmd), a thrown error still makes PowerShell exit with 1.
function Fail($message) { throw "omg install: $message" }

function Try-FetchFile($src, $fileName, $target, $timeoutSec = 30) {
  if ($src -match "^https?://") {
    Invoke-WebRequest -UseBasicParsing -TimeoutSec $timeoutSec -Uri "$src/$fileName" -OutFile $target
  } elseif (Test-Path (Join-Path $src $fileName)) {
    Copy-Item (Join-Path $src $fileName) $target
  } else {
    throw "No $fileName in $src."
  }
}

# What runs from the copy being replaced or removed keeps its files open: the engine, asked to stop, then whatever
# still runs from it or from a copy an earlier install couldn't remove (the desktop app in the tray).
function Stop-Running {
  $omg = Join-Path $Bin "omg.exe"
  # What it says on stderr isn't an error here (Windows PowerShell would stop on it).
  $ErrorActionPreference = "Continue"
  if (Test-Path $omg) {
    & $omg stop --no-start --maintenance 2>&1 | Out-Null
    if ($LASTEXITCODE -eq 2) { & $omg stop --no-start 2>&1 | Out-Null }
  }
  # It exits 3 when no engine is running. That is fine here, and with no exit at the end that code would be the
  # script's, and under irm | iex it would stay in the person's session.
  $global:LASTEXITCODE = 0
  $running = @(Get-Process | Where-Object {
    # A process can exit between reads of Path.
    $processPath = $_.Path
    $processPath -and ($processPath.StartsWith("$Data\", "OrdinalIgnoreCase") -or $processPath.StartsWith("$Old\", "OrdinalIgnoreCase"))
  })
  $running | Stop-Process -Force -ErrorAction SilentlyContinue
  $running | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue
}

# Retries briefly when Windows Defender or a terminating process transiently holds a handle on files inside `$path`.
function Remove-Tree($path, [switch]$IgnoreFailure) {
  if (-not (Test-Path $path)) { return }
  for ($attempt = 0; $attempt -lt 10; $attempt++) {
    try {
      Remove-Item -Recurse -Force $path -ErrorAction Stop
      return
    } catch {
      if (-not (Test-Path $path)) { return }
      if ($attempt -eq 9) {
        if ($IgnoreFailure) { return }
        throw
      }
      Stop-Running
      Start-Sleep -Milliseconds 250
    }
  }
}

# The user's own PATH (not the machine's), as stored, without expanding %VAR% entries.
function Get-UserPath {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $false)
  if (-not $key) { return "" }
  try {
    [string]$key.GetValue("Path", "", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  } finally {
    $key.Close()
  }
}
function Set-UserPath($value) {
  $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey("Environment", $true)
  if (-not $key) { $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey("Environment") }
  if (-not $key) { return }
  try {
    $key.SetValue("Path", $value, [Microsoft.Win32.RegistryValueKind]::ExpandString)
  } finally {
    $key.Close()
  }
  try {
    if (-not ("OhMyGame.EnvNotify" -as [type])) {
      Add-Type -Name EnvNotify -Namespace OhMyGame -MemberDefinition '[DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Auto)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint Msg, UIntPtr wParam, string lParam, uint fuFlags, uint uTimeout, out UIntPtr lpdwResult);'
    }
    $result = [UIntPtr]::Zero
    [void][OhMyGame.EnvNotify]::SendMessageTimeout([IntPtr]0xffff, 0x001A, [UIntPtr]::Zero, "Environment", 2, 5000, [ref]$result)
  } catch {}
}
function Format-PathEntry($entry) { ([string]$entry).Trim().TrimEnd([char[]] '\/') }
function Test-OnPath($path) {
  $target = (Format-PathEntry $path).ToLowerInvariant()
  @((Get-UserPath) -split ";" | Where-Object { $_ -and (Format-PathEntry $_).ToLowerInvariant() -eq $target }).Count -gt 0
}
$KeepPath = [bool]$env:OMG_KEEP_PATH
function Get-ShortcutTarget { if (Test-Path $Shortcut) { (New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut).TargetPath } }

if ($Uninstall) {
  if (-not (Test-Path $Data) -and -not (Test-Path $Old)) { Write-Output "omg is not installed in $Data."; return }
  Stop-Running
  # The files first: when one can't go, the PATH and the shortcut still lead to what is left.
  Remove-Tree $Old
  Remove-Tree $Data
  if (-not $KeepPath -and (Test-OnPath $Bin)) {
    $target = (Format-PathEntry $Bin).ToLowerInvariant()
    Set-UserPath ((((Get-UserPath) -split ";") | Where-Object { $_ -and $_.Trim() -ne "" -and (Format-PathEntry $_).ToLowerInvariant() -ne $target }) -join ";")
  }
  # Only ours: one the old app put back points at the old app.
  if ((Get-ShortcutTarget) -eq (Join-Path $Bin "omg-desktop.exe")) { Remove-Item -Force $Shortcut }
  Write-Output "Removed omg. Your games, and its settings and sign-in in ~\.ohmygame, are still there."
  return
}

# Windows ARM64 runs x64 binaries under emulation when no native arm64 package is published.
$isArm64 = $env:PROCESSOR_ARCHITECTURE -eq "ARM64" -or $env:PROCESSOR_ARCHITEW6432 -eq "ARM64"
[string[]]$arches = if ($isArm64) { @("arm64", "x64") } else { @("x64") }
$work = Join-Path ([IO.Path]::GetTempPath()) ("omg-install." + [Guid]::NewGuid().ToString("N").Substring(0, 8))
New-Item -ItemType Directory $work | Out-Null
try {
  $name = $null
  $lastError = $null
  for ($i = 0; $i -lt $Sources.Count; $i++) {
    $src = $Sources[$i]
    if ($i -gt 0) { Write-Host "Could not reach $($Sources[$i - 1]); trying GitHub." }
    foreach ($arch in $arches) {
      $candidate = "omg-win32-$arch"
      $candidateArchive = Join-Path $work "$candidate.tar.gz"
      $candidateSha = "$candidateArchive.sha256"
      Remove-Item -Force -ErrorAction SilentlyContinue $candidateArchive, $candidateSha
      try {
        Write-Output "Downloading $candidate..."
        Try-FetchFile $src "$candidate.tar.gz" $candidateArchive 600
        Try-FetchFile $src "$candidate.tar.gz.sha256" $candidateSha 30
        $expected = (((Get-Content $candidateSha -Raw) -split "\s+")[0]).Trim().ToLowerInvariant()
        # .NET's own SHA-256: Get-FileHash's module may not load (Windows PowerShell started from PowerShell 7).
        $stream = [IO.File]::OpenRead($candidateArchive)
        try { $actual = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($stream) | ForEach-Object { $_.ToString("x2") }) } finally { $stream.Dispose() }
        if (-not $expected -or $actual -ne $expected) { throw "The download is damaged (its SHA-256 doesn't match). Nothing was changed." }
        $name = $candidate
        break
      } catch {
        $lastError = $_.Exception.Message
        Remove-Item -Force -ErrorAction SilentlyContinue $candidateArchive, $candidateSha
      }
    }
    if ($name) { break }
  }
  if (-not $name) { Fail ($lastError -replace "^omg install:\s*", "") }
  # Windows' tar turns its arguments into the ANSI code page, so a temp folder under a Cyrillic user name on English
  # Windows, or a Chinese one on Russian Windows, comes out as "????" and nothing unpacks. Names relative to its own
  # working folder stay ASCII.
  Push-Location $work
  try { & (Join-Path $env:SystemRoot "System32\tar.exe") -xzf "$name.tar.gz" -C . } finally { Pop-Location }
  if ($LASTEXITCODE -ne 0 -or -not (Test-Path (Join-Path $work "$name\bin\omg.exe"))) { Fail "The download has no bin\omg.exe. Nothing was changed." }

  Stop-Running
  New-Item -ItemType Directory -Force (Split-Path $Data) | Out-Null
  Remove-Tree $Old
  if (Test-Path $Data) { Rename-Item -LiteralPath $Data -NewName (Split-Path -Leaf $Old) }
  Move-Item (Join-Path $work $name) $Data
  Remove-Tree $Old -IgnoreFailure
  # `ohmygame` is `omg` by its other name.
  Set-Content -Encoding ascii (Join-Path $Bin "ohmygame.cmd") "@`"%~dp0omg.exe`" %*"

  if (-not $KeepPath -and -not (Test-OnPath $Bin)) {
    $current = Get-UserPath
    Set-UserPath ((@($current -split ";" | Where-Object { $_ -and $_.Trim() -ne "" }) + (Format-PathEntry $Bin)) -join ";")
    Write-Output "Added $Bin to your PATH; open a new terminal to use it."
  }
  $desktop = Join-Path $Bin "omg-desktop.exe"
  if (Test-Path $desktop) {
    New-Item -ItemType Directory -Force $StartMenu | Out-Null
    $link = (New-Object -ComObject WScript.Shell).CreateShortcut($Shortcut)
    $link.TargetPath = $desktop
    $link.WorkingDirectory = $env:USERPROFILE
    $link.Save()
    Write-Output "The desktop app is in the Start menu as OhMyGame."
  }
  Write-Output "Installed $(& (Join-Path $Bin 'omg.exe') --version) in $Data."
  Write-Output "Next: omg open"
} finally {
  Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}
}
