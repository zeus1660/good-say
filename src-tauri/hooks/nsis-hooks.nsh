; GoodSay NSIS Installer Hooks
; Uses the GoodSay\User Data directory from paths.rs

!macro NSIS_HOOK_PREINSTALL
  ; 写入调试日志到文件
  FileOpen $0 "$TEMP\goodsay-install.log" a
  FileSeek $0 0 END
  FileWrite $0 "===== PREINSTALL DEBUG =====$\r$\n"
  FileWrite $0 "CMDLINE=$CMDLINE$\r$\n"
  FileWrite $0 "PassiveMode=$PassiveMode$\r$\n"
  FileWrite $0 "UpdateMode=$UpdateMode$\r$\n"
  FileWrite $0 "NoShortcutMode=$NoShortcutMode$\r$\n"
  FileWrite $0 "WixMode=$WixMode$\r$\n"
  FileWrite $0 "INSTDIR=$INSTDIR$\r$\n"
  FileWrite $0 "============================$\r$\n"
  FileClose $0

  DetailPrint "CMDLINE=$CMDLINE"
  DetailPrint "PassiveMode=$PassiveMode"
  DetailPrint "UpdateMode=$UpdateMode"

  ; Create User Data directory structure before installation
  CreateDirectory "$LOCALAPPDATA\GoodSay\User Data"
  DetailPrint "Created User Data directory"
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; 写入安装完成日志
  FileOpen $0 "$TEMP\goodsay-install.log" a
  FileSeek $0 0 END
  FileWrite $0 "===== POSTINSTALL =====$\r$\n"
  FileWrite $0 "Installation completed$\r$\n"
  FileWrite $0 "Application files: $INSTDIR$\r$\n"
  FileClose $0

  DetailPrint "GoodSay installed successfully"
  DetailPrint "Application files: $INSTDIR"
  DetailPrint "User data will be stored in: $LOCALAPPDATA\GoodSay\User Data"
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ; 写入卸载调试日志到文件
  FileOpen $0 "$TEMP\goodsay-uninstall.log" a
  FileSeek $0 0 END
  FileWrite $0 "===== PREUNINSTALL DEBUG =====$\r$\n"
  FileWrite $0 "CMDLINE=$CMDLINE$\r$\n"
  FileWrite $0 "PassiveMode=$PassiveMode$\r$\n"
  FileWrite $0 "UpdateMode=$UpdateMode$\r$\n"
  FileWrite $0 "=============================$\r$\n"
  FileClose $0

  DetailPrint "PREUNINSTALL: UpdateMode=$UpdateMode, PassiveMode=$PassiveMode"

  ; Updates and passive uninstall must preserve user data.
  IntCmp $UpdateMode 1 uninstall_continue 0 0
  IntCmp $PassiveMode 1 uninstall_continue 0 0

  ; Use the existing uninstall-page checkbox; silent uninstall leaves it unset.
  IntCmp $DeleteAppDataCheckboxState 1 delete_all keep_data keep_data

  delete_all:
    RMDir /r "$LOCALAPPDATA\GoodSay\User Data"
    DetailPrint "Deleted all user data"
    Goto uninstall_continue

  keep_data:
    DetailPrint "Preserving user data at: $LOCALAPPDATA\GoodSay\User Data"

  uninstall_continue:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; 写入卸载完成日志
  FileOpen $0 "$TEMP\goodsay-uninstall.log" a
  FileSeek $0 0 END
  FileWrite $0 "===== POSTUNINSTALL =====$\r$\n"
  FileClose $0

  ; Clean up empty parent directory if user data was also deleted
  IfFileExists "$LOCALAPPDATA\GoodSay\User Data\*.*" done 0
  RMDir "$LOCALAPPDATA\GoodSay"
  done:
!macroend