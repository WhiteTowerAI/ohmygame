; Tauri v2 NSIS lifecycle hooks for OhMyGame (included by Tauri's built-in installer.nsi).

Var OmgDesktopWasRunning
Var OmgPowerShell
Var OmgInstallMutex

; Coordinates installation with `omg.exe` engine startup: acquired after `/AFTER=<pid>` and before stopping/deleting
; `$INSTDIR\lib\omg`, and released in `NSIS_HOOK_POSTINSTALL` once all files are extracted (before `/OMG_RESTART`).
; A session-local Windows named mutex is kernel-owned, so installer crashes or aborts wake waiters via `WAIT_ABANDONED`.
!macro OMG_ACQUIRE_INSTALL_MUTEX
  Push $1
  Push $2
  StrCpy $OmgInstallMutex 0
  System::Call 'kernel32::CreateMutexW(p 0, i 0, w "Local\OhMyGameInstall") p .r1'
  ${If} $1 == 0
    Pop $2
    Pop $1
    Abort "Could not create install mutex."
  ${EndIf}
  System::Call 'kernel32::WaitForSingleObject(p r1, i 60000) i .r2'
  ${If} $2 == 0
  ${OrIf} $2 == 128
    StrCpy $OmgInstallMutex $1
  ${Else}
    System::Call 'kernel32::CloseHandle(p r1)'
    Pop $2
    Pop $1
    Abort "Another OhMyGame installation is already in progress."
  ${EndIf}
  Pop $2
  Pop $1
!macroend

!macro OMG_RELEASE_INSTALL_MUTEX
  ${If} $OmgInstallMutex != ""
  ${AndIf} $OmgInstallMutex != 0
    Push $1
    StrCpy $1 $OmgInstallMutex
    System::Call 'kernel32::ReleaseMutex(p r1)'
    System::Call 'kernel32::CloseHandle(p r1)'
    StrCpy $OmgInstallMutex 0
    Pop $1
  ${EndIf}
!macroend

; Removes DIR recursively, retrying briefly when Defender or Explorer transiently locks files.
!macro OMG_RMDIR_RETRY DIR
  Push $R1
  StrCpy $R1 0
  ${DoWhile} $R1 < 5
    ${IfNot} ${FileExists} "${DIR}\*.*"
      ${ExitDo}
    ${EndIf}
    ClearErrors
    RMDir /r "${DIR}"
    ${IfNot} ${FileExists} "${DIR}\*.*"
      ${ExitDo}
    ${EndIf}
    IntOp $R1 $R1 + 1
    ${If} $R1 < 5
      Sleep 250
    ${EndIf}
  ${Loop}
  Pop $R1
!macroend

; Stops the engine (`omg stop --no-start`) and any remaining processes running from DIR.
; Leaves the PowerShell exit code on the stack (2 if ${MAINBINARYNAME}.exe was running, 0 otherwise).
; The installer is 32-bit, and a 32-bit PowerShell sees no path for 64-bit programs (Get-Process and Win32_Process
; alike), so this runs the native one through Sysnative. Keep each nsExec command well under NSIS's 1024-char limit,
; or NSIS silently truncates it and PowerShell exits 1 without signaling the window or returning 2.
!macro OMG_STOP_RUNNING DIR
  ${If} ${FileExists} "${DIR}\bin\omg.exe"
    nsExec::ExecToLog '"${DIR}\bin\omg.exe" stop --no-start --maintenance'
    Pop $0
    ${If} $0 == "2"
      nsExec::ExecToLog '"${DIR}\bin\omg.exe" stop --no-start'
      Pop $0
    ${EndIf}
  ${EndIf}
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_SETUP_DIR", w "${DIR}")'
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_DESKTOP_EXE", w "${MAINBINARYNAME}.exe")'
  StrCpy $OmgPowerShell "$WINDIR\Sysnative\WindowsPowerShell\v1.0\powershell.exe"
  ${IfNot} ${FileExists} $OmgPowerShell
    StrCpy $OmgPowerShell "powershell.exe"
  ${EndIf}
  nsExec::ExecToStack `"$OmgPowerShell" -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d=$$env:OMG_SETUP_DIR.TrimEnd([char[]]'\/')+'\';$$a=$$d+$$env:OMG_DESKTOP_EXE;$$had=0;$$ps=@(Get-Process -EA 0|?{$$x=$$_.Path;if($$x -and $$x.StartsWith($$d,'OrdinalIgnoreCase')){if($$x.Equals($$a,'OrdinalIgnoreCase')){$$had=1};1}});$$sig=@();foreach($$p in $$ps){try{$$e=[Threading.EventWaitHandle]::OpenExisting('Local\OhMyGameDesktopQuit_'+$$p.Id);$$null=$$e.Set();$$e.Dispose();$$sig+=$$p}catch{if($$p.CloseMainWindow()){$$sig+=$$p}}};if($$sig.Count){$$t=(Get-Date).AddMilliseconds(2500);while((Get-Date) -lt $$t -and @($$sig|?{-not $$_.HasExited}).Count){Start-Sleep -Milliseconds 100}};$$left=@($$ps|?{-not $$_.HasExited});if($$left.Count){$$left|Stop-Process -Force -EA 0;$$left|Wait-Process -Timeout 10 -EA 0};if($$had){exit 2};exit 0"`
  Pop $0
  Pop $1
  ${If} $0 != "0"
  ${AndIf} $0 != "2"
    DetailPrint "Warning: stopping processes in ${DIR} exited with $0: $1"
  ${EndIf}
  Push $0
!macroend

; Adds or removes DIR in HKCU\Environment\Path without truncating long PATH values or expanding %VAR%.
!macro OMG_EDIT_PATH ACTION DIR
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_PATH_ACTION", w "${ACTION}")'
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_PATH_ENTRY", w "${DIR}")'
  nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(\"Environment\", $$true); if (-not $$k) { exit 0 }; try { $$raw = [string]$$k.GetValue(\"Path\", \"\", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$target = $$env:OMG_PATH_ENTRY.TrimEnd([char[]]\"\\/\"); $$items = @(($$raw -split \";\") | Where-Object { $$_ -and $$_.Trim() -ne \"\" -and $$_.Trim().TrimEnd([char[]]\"\\/\").ToLowerInvariant() -ne $$target.ToLowerInvariant() }); if ($$env:OMG_PATH_ACTION -eq \"add\") { $$items += $$target }; $$k.SetValue(\"Path\", ($$items -join \";\"), [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $$k.Close() }"'
  Pop $0
  Pop $1
  ${If} $0 == "0"
    SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
  ${Else}
    DetailPrint "Warning: updating PATH (${ACTION}) exited with $0: $1"
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  StrCpy $OmgDesktopWasRunning "0"

  ; Wait for the updating engine PID to exit before touching files.
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/AFTER=" $0
  ${IfNot} ${Errors}
  ${AndIf} $0 != ""
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r0) p .r1'
    ${If} $1 != 0
      System::Call 'kernel32::WaitForSingleObject(p r1, i 30000) i .r2'
      ${If} $2 != 0
        DetailPrint "Warning: timed out waiting for previous engine PID $0 (code $2)."
      ${EndIf}
      System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
  ${EndIf}

  !insertmacro OMG_ACQUIRE_INSTALL_MUTEX

  !insertmacro OMG_STOP_RUNNING "$INSTDIR"
  Pop $0
  ${If} $0 == "2"
    StrCpy $OmgDesktopWasRunning "1"
  ${EndIf}

  ; Unlink the old CLI before clearing lib\omg so no old bin\omg.exe can launch during
  ; OMG_RMDIR_RETRY and hold its executable mapped while waiting on the install mutex.
  ClearErrors
  Delete "$INSTDIR\bin\omg.exe"

  ; Clear the previous engine/web bundle before extracting the new one so removed plugins, templates,
  ; or stale hashed Vite chunks from an earlier version are never left behind on upgrades.
  !insertmacro OMG_RMDIR_RETRY "$INSTDIR\lib\omg"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Keep `ohmygame` as an alias for `omg` alongside bin\omg.exe (docs/decisions.md).
  FileOpen $0 "$INSTDIR\bin\ohmygame.cmd" w
  FileWrite $0 '@"%~dp0omg.exe" %*$\r$\n'
  FileClose $0

  ; All files are now extracted; release before PATH broadcast, legacy cleanup, or `/OMG_RESTART` (`omg.exe status`).
  !insertmacro OMG_RELEASE_INSTALL_MUTEX

  !insertmacro OMG_EDIT_PATH "add" "$INSTDIR\bin"

  # compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Clean up legacy install.ps1 copy at %LOCALAPPDATA%\omg.
  ${If} $INSTDIR != "$LOCALAPPDATA\omg"
  ${AndIf} ${FileExists} "$LOCALAPPDATA\omg\bin\omg.exe"
    !insertmacro OMG_STOP_RUNNING "$LOCALAPPDATA\omg"
    Pop $0
    !insertmacro OMG_RMDIR_RETRY "$LOCALAPPDATA\omg"
    !insertmacro OMG_EDIT_PATH "remove" "$LOCALAPPDATA\omg\bin"
    System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_LEGACY_SHORTCUT", w "$SMPROGRAMS\OhMyGame.lnk")'
    System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_LEGACY_TARGET", w "$LOCALAPPDATA\omg\bin\omg-desktop.exe")'
    nsExec::ExecToStack 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "if (Test-Path -LiteralPath $$env:OMG_LEGACY_SHORTCUT) { $$t = (New-Object -ComObject WScript.Shell).CreateShortcut($$env:OMG_LEGACY_SHORTCUT).TargetPath; if ($$t -and $$t.Equals($$env:OMG_LEGACY_TARGET, \"OrdinalIgnoreCase\")) { Remove-Item -LiteralPath $$env:OMG_LEGACY_SHORTCUT -Force -ErrorAction SilentlyContinue } }"'
    Pop $0
    Pop $1
    ${If} $0 != "0"
      DetailPrint "Warning: legacy shortcut cleanup exited with $0: $1"
    ${EndIf}
  ${EndIf}

  # compat: since 0.0.0-beta.6.1, remove from 0.1.0 and 2027-06-01. Clean up dead electron-updater cache at %LOCALAPPDATA%\ohmygame-updater (never %APPDATA%\ohmygame).
  ${If} $INSTDIR != "$LOCALAPPDATA\ohmygame-updater"
    ${If} ${FileExists} "$LOCALAPPDATA\ohmygame-updater\installer.exe"
    ${OrIf} ${FileExists} "$LOCALAPPDATA\ohmygame-updater\pending\*.*"
      !insertmacro OMG_RMDIR_RETRY "$LOCALAPPDATA\ohmygame-updater"
    ${EndIf}
  ${EndIf}

  ; Silent update restart: reopen desktop app if it was running, else restart engine for CLI/browser users.
  ; Uses /OMG_RESTART (not /R*) because Tauri's .onInstSuccess checks ${GetOptions} "/R" via prefix match.
  ${If} ${Silent}
    ${GetParameters} $R0
    ClearErrors
    ${GetOptions} $R0 "/OMG_RESTART" $0
    ${IfNot} ${Errors}
      ${If} $OmgDesktopWasRunning == "1"
        nsis_tauri_utils::RunAsUser "$INSTDIR\${MAINBINARYNAME}.exe" ""
      ${Else}
        nsExec::Exec '"$INSTDIR\bin\omg.exe" status'
        Pop $0
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  !insertmacro OMG_STOP_RUNNING "$INSTDIR"
  Pop $0
  Delete "$INSTDIR\bin\ohmygame.cmd"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    !insertmacro OMG_EDIT_PATH "remove" "$INSTDIR\bin"
  ${EndIf}
!macroend
