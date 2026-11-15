// Labels shared by the settings dialog (lazy) and the repo view.
import type { ConnectMode } from "../bridge/types";
import type { GraphOrder, PullMode } from "../protocol";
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

/** Graph row order (graph header menu, 설정 → 그래프). */
export const orderLabels = (): Record<GraphOrder, string> => ({
  topo: t("브랜치별"),
  commitDate: t("커밋 날짜순"),
  authorDate: t("작성 날짜순"),
});
export const orderTip = (o: GraphOrder): string =>
  o === "topo"
    ? t("브랜치마다 커밋을 모아 보입니다. 합친 브랜치는 Merge 커밋 바로 아래에 옵니다.")
    : o === "commitDate"
      ? t("커밋한 시각이 최근인 것부터 보입니다.")
      : t("처음 작성한 시각이 최근인 것부터 보입니다. Rebase나 Cherry-pick한 커밋도 원래 시각을 따릅니다.");
