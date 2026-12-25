; Earlier versions stored the migration history inside the app folder, which the
; installer removes during an update. Copy it to the user's data folder first.
; Files that are already there are never replaced. keepHistory.js does the same
; for versions that are unpacked by hand.
!macro copyHistory OLD_SERVER_DIR NEW_DIR
  ${If} ${FileExists} "${OLD_SERVER_DIR}\data\migrations.db"
  ${AndIfNot} ${FileExists} "${NEW_DIR}\data\migrations.db"
    ClearErrors
    CreateDirectory "${NEW_DIR}\data"
    ${If} ${FileExists} "${OLD_SERVER_DIR}\logs\*.*"
      CreateDirectory "${NEW_DIR}\logs"
      CopyFiles /SILENT "${OLD_SERVER_DIR}\logs\*.*" "${NEW_DIR}\logs"
    ${EndIf}
    ; An empty logs folder is not a reason to stop.
    ClearErrors
    Delete "${NEW_DIR}\data\migrations.db-wal"
    ${If} ${FileExists} "${OLD_SERVER_DIR}\data\migrations.db-wal"
      CopyFiles /SILENT "${OLD_SERVER_DIR}\data\migrations.db-wal" "${NEW_DIR}\data\migrations.db-wal"
    ${EndIf}
    ${IfNot} ${Errors}
      CopyFiles /SILENT "${OLD_SERVER_DIR}\data\migrations.db" "${NEW_DIR}\data\migrations.db.partial"
    ${EndIf}
    ${IfNot} ${Errors}
      Rename "${NEW_DIR}\data\migrations.db.partial" "${NEW_DIR}\data\migrations.db"
    ${EndIf}
    ${If} ${Errors}
      MessageBox MB_OK|MB_ICONSTOP "The migration history could not be copied to ${NEW_DIR}. Nothing has been changed. Close S3 Migration Scheduler, check the free disk space and run the installer again." /SD IDOK
      SetErrorLevel 2
      Quit
    ${EndIf}
  ${EndIf}
!macroend

; Runs after the folder of the installed version is known and before it is removed.
!macro customInit
  SetShellVarContext current
  !insertmacro copyHistory "$INSTDIR\resources\server" "$APPDATA\${PRODUCT_NAME}\S3MigrationScheduler"
  ${If} $installMode == "all"
    SetShellVarContext all
  ${EndIf}
!macroend
