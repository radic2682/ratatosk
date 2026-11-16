; Ratatosk NSIS hooks (Tauri `bundle.windows.nsis.installerHooks`).
;
; The setup people download is the Ratatosk setup window (installer/ at the repo root). It runs this
; NSIS setup with /S, then writes $INSTDIR\installer-language with the language chosen in its
; window, places uninstall-ui.exe and points UninstallString at it.
;
; installer-language holds an LCID (1042 Korean, 1033 English). The app reads it on first run when
; no language was saved: saved choice, then installer language, then the Windows language.
;
; The app was called Strata before. After an install, an old Strata install is removed with its
; own quiet uninstaller, and HKCU\Software\Strata goes. Settings in %APPDATA% and
; %LOCALAPPDATA%\dev.strata.app stay: the app copies them on its first start. The setup window
; does this itself (with a log and a wait) and passes /OUTERSETUP; these hooks cover runs of this
; NSIS setup on its own.

!include "FileFunc.nsh"

!define LEGACY_UNINSTKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\Strata"
!define LEGACY_VENDORKEY "Software\Strata"

Var RatatoskDesktopLinkExisted

!macro NSIS_HOOK_PREINSTALL
  ; Remember whether a Desktop shortcut was already there, so a silent install can tell
  ; "the template just made it" from "the user had it". One the user had for Strata counts.
  StrCpy $RatatoskDesktopLinkExisted 0
  IfFileExists "$DESKTOP\${PRODUCTNAME}.lnk" 0 +2
    StrCpy $RatatoskDesktopLinkExisted 1
  IfFileExists "$DESKTOP\Strata.lnk" 0 +2
    StrCpy $RatatoskDesktopLinkExisted 1
!macroend

!macro NSIS_HOOK_POSTINSTALL
  ; Default for runs without the setup window (NSIS picks $LANGUAGE from the Windows language);
  ; the setup window overwrites it with the language picked there.
  FileOpen $0 "$INSTDIR\installer-language" w
  FileWrite $0 "$LANGUAGE"
  FileClose $0

  ; The template creates a Desktop shortcut on silent and passive installs (there is no finish
  ; page to offer it). Ratatosk keeps only the Start menu entry; a shortcut the user had stays.
  ${If} ${Silent}
  ${OrIf} $PassiveMode = 1
    ${If} $RatatoskDesktopLinkExisted = 0
      Delete "$DESKTOP\${PRODUCTNAME}.lnk"
    ${EndIf}
  ${EndIf}

  ; Remove an old Strata install, unless the setup window does it (/OUTERSETUP).
  Push $R0
  Push $R1
  Push $R2
  ClearErrors
  ${GetOptions} $CMDLINE "/OUTERSETUP" $R0
  ${If} ${Errors}
    ; Tauri stores InstallLocation in quotes.
    ReadRegStr $R1 HKCU "${LEGACY_UNINSTKEY}" "InstallLocation"
    StrCpy $R2 $R1 1
    ${If} $R2 == '"'
      StrCpy $R1 $R1 "" 1
      StrCpy $R1 $R1 -1
    ${EndIf}
    ; Never when Ratatosk went into the same folder: the old uninstaller would remove it.
    ${If} $R1 != ""
    ${AndIf} $R1 != $INSTDIR
    ${AndIf} ${FileExists} "$R1\uninstall.exe"
      ; In place (_?=) so this waits for it; it cannot delete itself then.
      ExecWait '"$R1\uninstall.exe" /S _?=$R1' $R2
      ${If} $R2 = 0
        Delete "$R1\uninstall.exe"
        RMDir "$R1"
        DeleteRegKey HKCU "${LEGACY_VENDORKEY}"
      ${EndIf}
    ${ElseIf} $R1 == ""
      ; No old install registered: only a leftover key may remain.
      DeleteRegKey HKCU "${LEGACY_VENDORKEY}\Strata"
      DeleteRegKey /ifempty HKCU "${LEGACY_VENDORKEY}"
    ${EndIf}
  ${EndIf}
  Pop $R2
  Pop $R1
  Pop $R0
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ; Not when an update runs the old uninstaller (/UPDATE): the install stays.
  ${If} $UpdateMode <> 1
    ; Files the setup window adds, which Tauri's uninstaller does not know about.
    Delete "$INSTDIR\installer-language"
    Delete "$INSTDIR\uninstall-ui.exe"
    RMDir "$INSTDIR"
    ; Tauri keeps the install folder (and language) in HKCU\Software\Ratatosk\Ratatosk and removes it
    ; only when "delete app data" is ticked. Remove it on every real uninstall; settings and
    ; history in %APPDATA% and %LOCALAPPDATA%\dev.ratatosk.app stay unless that box is ticked.
    ; The parent goes only if it ends up empty.
    DeleteRegKey HKCU "${MANUPRODUCTKEY}"
    DeleteRegKey /ifempty HKCU "${MANUKEY}"
  ${EndIf}
!macroend
