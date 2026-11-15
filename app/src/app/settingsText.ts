// Labels shared by the settings dialog (lazy) and the repo view.
import type { ConnectMode } from "../bridge/types";
import type { PullMode } from "../protocol";
import { t } from "../i18n";

export const pullLabels = (): Record<PullMode, string> => ({
  default: t("저장소 설정대로"),
  fastForwardOnly: t("Fast-forward만"),
  merge: "Merge",
  rebase: "Rebase",
});

/** Connection modes (connect screen host menu, 설정 → 일반). */
export const modeLabel = (m: ConnectMode): string => (m === "auto" ? t("자동") : m === "agent" ? t("에이전트") : t("설치 없이"));
export const modeTip = (m: ConnectMode): string =>
  m === "auto"
    ? t("서버 프로그램을 올려 보고, 안 되면 설치 없이 연결합니다.")
    : m === "agent"
      ? t("서버 프로그램을 올려 씁니다. 올리지 못하면 연결하지 않습니다.")
      : t("아무것도 올리지 않고 sh와 git만으로 연결합니다. 조금 느리고 일부 기능이 빠집니다.");
