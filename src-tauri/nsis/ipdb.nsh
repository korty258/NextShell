; NextShell NSIS extensions. The generated template includes this after the
; stock variables and before the install and uninstall sections.
!macro NextShellCheckLocation
  Call FindWixInstall
  ${If} $WixSearchResult != ""
    !insertmacro WriteErrorToConsole "Unsupported WiX migration. No files changed."
    Abort "Unsupported WiX migration."
  ${EndIf}
  ReadRegStr $R0 SHCTX "${UNINSTKEY}" "InstallLocation"
  ReadRegStr $R1 SHCTX "${UNINSTKEY}" "UninstallString"
  ${If} $R0 != ""
  ${OrIf} $R1 != ""
    ${If} $R0 != '$\"$INSTDIR$\"'
    ${OrIf} $R1 != '$\"$INSTDIR\uninstall.exe$\"'
      !insertmacro WriteErrorToConsole "The registered NextShell folder does not match the installation target."
      Abort "Select the original NextShell installation folder."
    ${EndIf}
  ${EndIf}
  ClearErrors
!macroend

!macro NextShellDatabases phase
  InitPluginsDir
  File "/oname=$PLUGINSDIR\nextshell-ipdb-installer.exe" "${TAURIDIR}\gen\nsis\release\nextshell-ipdb-installer.exe"
  StrCpy $R0 "interactive"
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
  ${OrIf} $UpdateMode = 1
    StrCpy $R0 "keep"
  ${EndIf}
  !ifdef NEXTSHELL_FULL
    !if "${phase}" == "install"
      StrCpy $R0 "install"
    !endif
  !endif
  nsExec::ExecToStack '"$PLUGINSDIR\nextshell-ipdb-installer.exe" $R0 "$INSTDIR"'
  Pop $R1
  Pop $R2
  DetailPrint "NextShell IP databases ($R0): $R2"
  ${If} $R1 != 0
    DetailPrint "IP database operation incomplete. Check access, files and disk space."
    ${If} ${Silent}
    ${OrIf} $PassiveMode = 1
    ${OrIf} $UpdateMode = 1
      !insertmacro WriteErrorToConsole "NextShell IP database operation incomplete."
    ${Else}
      MessageBox MB_ICONEXCLAMATION|MB_OK "Some IP databases could not be verified. Check the installation details."
    ${EndIf}
  ${EndIf}
!macroend
