!ifndef BUILD_UNINSTALLER
!include "WordFunc.nsh"
!define VC_VERSION "14.52.37025.0"

; Run before electron-builder removes an existing installation. Only the
; Microsoft bootstrapper requests elevation, never the per-user app.
!macro customHeader
  Function CheckVcRuntime
    SetRegView 64
    ReadRegDWORD $0 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Installed"
    ${If} $0 == 1
      ReadRegStr $1 HKLM "SOFTWARE\Microsoft\VisualStudio\14.0\VC\Runtimes\x64" "Version"
      StrCpy $2 $1 1
      ${If} $2 == "v"
        StrCpy $1 $1 "" 1
      ${EndIf}
      ${VersionCompare} "$1" "${VC_VERSION}" $2
      ${If} $2 == 2
        StrCpy $0 0
      ${EndIf}
    ${EndIf}
  FunctionEnd

  Section "-Visual C++ runtime"
    Call CheckVcRuntime
    ${If} $0 != 1
      InitPluginsDir
      File /oname=$PLUGINSDIR\download-runtime.ps1 "${PROJECT_DIR}\scripts\download-runtime.ps1"
      SetDetailsPrint both
    downloadRuntime:
      DetailPrint "Downloading and verifying Microsoft Visual C++ (x64)..."
      ; Keep ExecWait's command line from replacing the progress label.
      SetDetailsPrint none
      ClearErrors
      ExecWait '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "$PLUGINSDIR\download-runtime.ps1" ${VC_VERSION}' $3
      SetDetailsPrint both
      ${If} ${Errors}
      ${OrIf} $3 != 0
        MessageBox MB_RETRYCANCEL|MB_ICONSTOP "Setup could not download or verify Visual C++ (x64) from Microsoft. Check your internet connection and Windows certificate settings, then retry." /SD IDCANCEL IDRETRY downloadRuntime
        SetErrorLevel 1603
        Quit
      ${EndIf}
      DetailPrint "Installing Microsoft Visual C++ (x64)..."
      SetDetailsPrint none
      ClearErrors
      ExecWait '"$PLUGINSDIR\vc_redist.x64.exe" /install /quiet /norestart' $3
      SetDetailsPrint both
      ${If} ${Errors}
        StrCpy $3 1603
      ${EndIf}
      ${If} $3 == 3010
      ${OrIf} $3 == 1641
        MessageBox MB_OK|MB_ICONEXCLAMATION "Microsoft Visual C++ requires a restart. Restart Windows, then run Dinkster Setup again." /SD IDOK
        SetErrorLevel 3010
        Quit
      ${EndIf}
      ${If} $3 = 1223
      ${OrIf} $3 = 0x800704C7
      ${OrIf} $3 = 1602
      ${OrIf} $3 = 0x80070642
        MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "Microsoft Visual C++ installation was canceled. Retry and approve the Windows administrator prompt to continue." /SD IDCANCEL IDRETRY downloadRuntime
        SetErrorLevel 1223
        Quit
      ${EndIf}
      Call CheckVcRuntime
      ${If} $3 != 0
      ${OrIf} $0 != 1
        MessageBox MB_RETRYCANCEL|MB_ICONSTOP "Microsoft Visual C++ (x64) ${VC_VERSION} is not ready (code $3). Check administrator permissions, then retry." /SD IDCANCEL IDRETRY downloadRuntime
        SetErrorLevel 1603
        Quit
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend
!endif
