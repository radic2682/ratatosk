// Graph themes: named sets of lane colours. The colours themselves are CSS rules in
// ui/tokens.css keyed on data-graph-theme; this is only the list and the names.
import { t } from "../i18n";

export const GRAPH_THEMES = ["default", "vivid", "pastel", "cvd", "nord", "solarized", "warm", "mono"] as const;
export type GraphThemeId = (typeof GRAPH_THEMES)[number];

export const isGraphTheme = (v: unknown): v is GraphThemeId => (GRAPH_THEMES as readonly unknown[]).includes(v);

export function graphThemeLabels(): Record<GraphThemeId, string> {
  return {
    default: t("기본"),
    vivid: t("선명"),
    pastel: t("파스텔"),
    cvd: t("색약 배려"),
    nord: "Nord",
    solarized: "Solarized",
    warm: t("따뜻한 색"),
    mono: t("흑백"),
  };
}
