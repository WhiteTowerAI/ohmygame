; Tauri v2 NSIS lifecycle hooks for OhMyGame (included by Tauri's built-in installer.nsi).

!ifdef TAURIDIR
  !define MUI_UNICON "${TAURIDIR}\icons\setup.ico"
!endif

Var OmgDesktopWasRunning

; Stops the engine (`omg stop --no-start`) and any remaining processes running from DIR.
; Leaves the PowerShell exit code on the stack (2 if ${MAINBINARYNAME}.exe was running, 0 otherwise).
!macro OMG_STOP_RUNNING DIR
  IfFileExists "${DIR}\bin\omg.exe" 0 +2
    nsExec::ExecToLog '"${DIR}\bin\omg.exe" stop --no-start'
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_SETUP_DIR", w "${DIR}")'
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_DESKTOP_EXE", w "${MAINBINARYNAME}.exe")'
  nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$d = $$env:OMG_SETUP_DIR.TrimEnd([char[]]\"\\/\") + \"\\\"; $$app = Join-Path $$env:OMG_SETUP_DIR $$env:OMG_DESKTOP_EXE; $$ps = @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $$_.Path -and $$_.Path.StartsWith($$d, \"OrdinalIgnoreCase\") }); $$had = @(($$ps | Where-Object { $$_.Path.Equals($$app, \"OrdinalIgnoreCase\") })).Count -gt 0; if ($$ps.Count) { $$ps | ForEach-Object { $$null = $$_.CloseMainWindow() }; $$end = (Get-Date).AddMilliseconds(2500); while ((Get-Date) -lt $$end -and (@($$ps | Where-Object { -not $$_.HasExited }).Count -gt 0)) { Start-Sleep -Milliseconds 150 }; $$left = @($$ps | Where-Object { -not $$_.HasExited }); if ($$left.Count) { $$left | Stop-Process -Force -ErrorAction SilentlyContinue; $$left | Wait-Process -Timeout 10 -ErrorAction SilentlyContinue } }; if ($$had) { exit 2 } else { exit 0 }"'
!macroend

; Adds or removes DIR in HKCU\Environment\Path without truncating long PATH values or expanding %VAR%.
!macro OMG_EDIT_PATH ACTION DIR
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_PATH_ACTION", w "${ACTION}")'
  System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_PATH_ENTRY", w "${DIR}")'
  nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "$$k = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey(\"Environment\", $$true); if (-not $$k) { exit 0 }; try { $$raw = [string]$$k.GetValue(\"Path\", \"\", [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames); $$target = $$env:OMG_PATH_ENTRY.TrimEnd([char[]]\"\\/\"); $$items = @(($$raw -split \";\") | Where-Object { $$_ -and $$_.Trim() -ne \"\" -and $$_.Trim().TrimEnd([char[]]\"\\/\").ToLowerInvariant() -ne $$target.ToLowerInvariant() }); if ($$env:OMG_PATH_ACTION -eq \"add\") { $$items += $$target }; $$k.SetValue(\"Path\", ($$items -join \";\"), [Microsoft.Win32.RegistryValueKind]::ExpandString) } finally { $$k.Close() }"'
  SendMessage ${HWND_BROADCAST} ${WM_WININICHANGE} 0 "STR:Environment" /TIMEOUT=5000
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
      System::Call 'kernel32::WaitForSingleObject(p r1, i 30000)'
      System::Call 'kernel32::CloseHandle(p r1)'
    ${EndIf}
  ${EndIf}

  !insertmacro OMG_STOP_RUNNING "$INSTDIR"
  Pop $0
  ${If} $0 = 2
    StrCpy $OmgDesktopWasRunning "1"
  ${EndIf}

  # compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Uninstall legacy Electron OhMyGame before installing the new one.
  ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\02bcc9af-3963-57aa-9c5c-41dea4f96551" "QuietUninstallString"
  ${If} $0 == ""
    ReadRegStr $0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\02bcc9af-3963-57aa-9c5c-41dea4f96551" "UninstallString"
    ${If} $0 != ""
      StrCpy $0 '$0 /S'
    ${EndIf}
  ${EndIf}
  ${If} $0 != ""
    nsExec::Exec '$0'
    StrCpy $1 0
    ${DoWhile} $1 < 60
      ReadRegStr $2 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\02bcc9af-3963-57aa-9c5c-41dea4f96551" "UninstallString"
      ${If} $2 == ""
        ${ExitDo}
      ${EndIf}
      Sleep 250
      IntOp $1 $1 + 1
    ${Loop}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Keep `ohmygame` as an alias for `omg` alongside bin\omg.exe (docs/decisions.md).
  FileOpen $0 "$INSTDIR\bin\ohmygame.cmd" w
  FileWrite $0 '@"%~dp0omg.exe" %*$\r$\n'
  FileClose $0

  !insertmacro OMG_EDIT_PATH "add" "$INSTDIR\bin"

  # compat: since 0.0.0-beta.6, remove from 0.1.0 and 2027-06-01. Clean up legacy install.ps1 copy at %LOCALAPPDATA%\omg.
  ${If} $INSTDIR != "$LOCALAPPDATA\omg"
  ${AndIf} ${FileExists} "$LOCALAPPDATA\omg\bin\omg.exe"
    !insertmacro OMG_STOP_RUNNING "$LOCALAPPDATA\omg"
    Pop $0
    RMDir /r "$LOCALAPPDATA\omg"
    !insertmacro OMG_EDIT_PATH "remove" "$LOCALAPPDATA\omg\bin"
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
        System::Call 'kernel32::SetEnvironmentVariableW(w "OMG_SETUP_BIN", w "$INSTDIR\bin\omg.exe")'
        nsExec::Exec 'powershell.exe -NoProfile -NonInteractive -WindowStyle Hidden -Command "Start-Process -FilePath $$env:OMG_SETUP_BIN -ArgumentList \"status\" -WindowStyle Hidden"'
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
  RMDir "$INSTDIR\bin"
  RMDir "$INSTDIR"
!macroend
