import type { GraphThemeId } from "../core/graphThemes";

/** A small picture of a graph theme: three lanes with commits, in its colours for the current
 *  light or dark mode (the data-graph-theme attribute scopes the --lane-* rules). */
export function GraphThemeSwatch({ id }: { id: GraphThemeId }) {
  return (
    <svg className="gswatch" data-graph-theme={id} width={44} height={16} viewBox="0 0 44 16" aria-hidden="true">
      <path d="M2 3H42" style={{ stroke: "var(--lane-0)" }} />
      <path d="M8 3C13 3 11 8 16 8H42" style={{ stroke: "var(--lane-1)" }} />
      <path d="M16 8C21 8 19 13 24 13H42" style={{ stroke: "var(--lane-2)" }} />
      <circle cx="8" cy="3" r="2.5" style={{ fill: "var(--lane-0)" }} />
      <circle cx="16" cy="8" r="2.5" style={{ fill: "var(--lane-1)" }} />
      <circle cx="24" cy="13" r="2.5" style={{ fill: "var(--lane-2)" }} />
      <circle cx="28" cy="3" r="2.5" style={{ fill: "var(--lane-3)" }} />
      <circle cx="34" cy="8" r="2.5" style={{ fill: "var(--lane-4)" }} />
      <circle cx="39" cy="13" r="2.5" style={{ fill: "var(--lane-5)" }} />
    </svg>
  );
}
