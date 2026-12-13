; The app keeps its data in `data` inside its folder. The uninstaller's
; "delete the application data" box takes it away with the rest; an update
; and an uninstall without the box leave it.
!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $DeleteAppDataCheckboxState = 1
  ${AndIf} $UpdateMode <> 1
    RMDir /r "$INSTDIR\data"
    RMDir "$INSTDIR"
  ${EndIf}
!macroend
