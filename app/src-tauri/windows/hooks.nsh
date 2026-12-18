; Ask Explorer to re-read Weft's icon after replacing the executable.
; SHCNE_UPDATEITEM with SHCNF_PATHW targets only this installation.
!macro NSIS_HOOK_POSTINSTALL
  System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x0005, w "$INSTDIR\${MAINBINARYNAME}.exe", p 0)'
!macroend

; The daemon may share this installation directory. Only erase WebView
; storage and Weft client backups when the user selects data removal.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RMDir /r "$INSTDIR\data\EBWebView"
    Delete "$INSTDIR\data\backups\v3\weft-*.weft"
    Delete "$INSTDIR\data\backups\v3\.weft-pending-*"
    RMDir "$INSTDIR\data\backups\v3"
    RMDir "$INSTDIR\data\backups"
    RMDir "$INSTDIR\data"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
