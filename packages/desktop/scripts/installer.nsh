!ifndef BUILD_UNINSTALLER
!include "WordFunc.nsh"
!define VC_REDIST "${PROJECT_DIR}\resources\vc_redist.x64.exe"
!getdllversion "${VC_REDIST}" VC_
!define VC_VERSION "${VC_1}.${VC_2}.${VC_3}.${VC_4}"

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
      DetailPrint "Installing Microsoft Visual C++ Redistributable (x64) ${VC_VERSION}"
      InitPluginsDir
      File /oname=$PLUGINSDIR\vc_redist.x64.exe "${VC_REDIST}"
      ClearErrors
      ExecWait '"$PLUGINSDIR\vc_redist.x64.exe" /install /quiet /norestart' $3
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
        MessageBox MB_OK|MB_ICONEXCLAMATION "Microsoft Visual C++ installation was canceled. Run Dinkster Setup again and approve the Windows prompt." /SD IDOK
        SetErrorLevel 1223
        Quit
      ${EndIf}
      Call CheckVcRuntime
      ${If} $3 != 0
      ${OrIf} $0 != 1
        MessageBox MB_OK|MB_ICONSTOP "Dinkster Setup stopped because Microsoft Visual C++ (x64) ${VC_VERSION} is not ready. Installer code: $3." /SD IDOK
        SetErrorLevel 1603
        Quit
      ${EndIf}
    ${EndIf}
  SectionEnd
!macroend
!endif
