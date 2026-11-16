// Setup window text. Korean follows docs/copy-guide.md (합니다체, short, 버전).
// scripts/subset-installer-font.mjs builds the bundled Pretendard subset from this file: run it
// after changing any Korean text (the test in scripts/ fails when a character is missing).
export const STRINGS = {
  ko: {
    titleInstall: "Ratatosk 설치",
    titleUninstall: "Ratatosk 지우기",
    version: "버전 {v}",
    install: "설치",
    changeLocation: "설치 위치 바꾸기",
    change: "바꾸기",
    installing: "설치하고 있습니다 {p}%",
    updating: "업데이트하고 있습니다 {p}%",
    installed: "설치했습니다",
    open: "Ratatosk 열기",
    installFailed: "설치하지 못했습니다",
    updateFailed: "업데이트하지 못했습니다",
    retry: "다시 시도",
    showLog: "기록 보기",
    close: "닫기",
    uninstallTitle: "Ratatosk를 지웁니다",
    uninstallKeep: "설정과 기록은 남겨 둡니다.",
    uninstall: "지우기",
    uninstalling: "지우고 있습니다",
    uninstalled: "지웠습니다",
    uninstallFailed: "지우지 못했습니다",
    language: "언어",
    reason: {
      extract: "설치 파일을 풀지 못했습니다. 디스크 공간을 확인하세요.",
      spawn: "설치 프로그램을 실행하지 못했습니다.",
      exit: "설치 프로그램이 멈췄습니다. 오류 코드는 {code}입니다.",
      exitUninstall: "제거 프로그램이 멈췄습니다. 오류 코드는 {code}입니다.",
      timeout: "너무 오래 걸려 멈췄습니다. 다시 시도하세요.",
      uninstaller: "제거 프로그램을 찾지 못했습니다.",
    },
  },
  en: {
    titleInstall: "Ratatosk Setup",
    titleUninstall: "Uninstall Ratatosk",
    version: "Version {v}",
    install: "Install",
    changeLocation: "Change location",
    change: "Change",
    installing: "Installing {p}%",
    updating: "Updating {p}%",
    installed: "Installed",
    open: "Open Ratatosk",
    installFailed: "Couldn't install",
    updateFailed: "Couldn't update",
    retry: "Try again",
    showLog: "Show log",
    close: "Close",
    uninstallTitle: "Uninstall Ratatosk",
    uninstallKeep: "Your settings and history stay.",
    uninstall: "Uninstall",
    uninstalling: "Uninstalling",
    uninstalled: "Uninstalled",
    uninstallFailed: "Couldn't uninstall",
    language: "Language",
    reason: {
      extract: "Couldn't unpack the setup files. Check your free disk space.",
      spawn: "Couldn't start the installer.",
      exit: "The installer stopped with error code {code}.",
      exitUninstall: "The uninstaller stopped with error code {code}.",
      timeout: "Setup is taking too long. Try again in a moment.",
      uninstaller: "Couldn't find the uninstaller.",
    },
  },
};

/** Language names, each in its own language. */
export const LANG_NAMES = { ko: "한국어", en: "English" };

export function fill(template, vars) {
  return template.replace(/\{(\w+)\}/g, (whole, name) => (name in vars ? String(vars[name]) : whole));
}
