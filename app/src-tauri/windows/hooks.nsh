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
