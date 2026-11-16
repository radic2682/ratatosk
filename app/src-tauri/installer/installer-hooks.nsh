; Strata NSIS hooks (Tauri `bundle.windows.nsis.installerHooks`).
;
; The setup people download is the Strata setup window (installer/ at the repo root). It runs this
; NSIS setup with /S, then writes $INSTDIR\installer-language with the language chosen in its
; window, places uninstall-ui.exe and points UninstallString at it.
;
; installer-language holds an LCID (1042 Korean, 1033 English). The app reads it on first run when
; no language was saved: saved choice, then installer language, then the Windows language.

Var StrataDesktopLinkExisted

!macro NSIS_HOOK_PREINSTALL
  ; Remember whether a Desktop shortcut was already there, so a silent install can tell
  ; "the template just made it" from "the user had it".
  StrCpy $StrataDesktopLinkExisted 0
  IfFileExists "$DESKTOP\${PRODUCTNAME}.lnk" 0 +2
    StrCpy $StrataDesktopLinkExisted 1
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Default for runs without the setup window (NSIS picks $LANGUAGE from the Windows language);
  ; the setup window overwrites it with the language picked there.
  FileOpen $0 "$INSTDIR\installer-language" w
  FileWrite $0 "$LANGUAGE"
  FileClose $0

  ; The template creates a Desktop shortcut on silent and passive installs (there is no finish
  ; page to offer it). Strata keeps only the Start menu entry; a shortcut the user had stays.
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    ${If} $StrataDesktopLinkExisted = 0
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Not when an update runs the old uninstaller (/UPDATE): the install stays.
  ${If} $UpdateMode <> 1
    ; Files the setup window adds, which Tauri's uninstaller does not know about.
    Delete "$INSTDIR\installer-language"
    Delete "$INSTDIR\uninstall-ui.exe"
    RMDir "$INSTDIR"
    ; Tauri keeps the install folder (and language) in HKCU\Software\Strata\Strata and removes it
    ; only when "delete app data" is ticked. Remove it on every real uninstall; settings and
    ; history in %APPDATA% and %LOCALAPPDATA%\dev.strata.app stay unless that box is ticked.
    ; The parent goes only if it ends up empty.
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend
