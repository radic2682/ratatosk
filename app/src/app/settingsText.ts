// Labels shared by the settings dialog (lazy) and the repo view.
import type { PullMode } from "../protocol";
import { t } from "../i18n";

export const pullLabels = (): Record<PullMode, string> => ({
  default: t("저장소 설정대로"),
  fastForwardOnly: t("Fast-forward만"),
  merge: "Merge",
  rebase: "Rebase",
});
