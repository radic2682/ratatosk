// Read-only views ("그래프로 열기"): a forge repository shown from the app's own bare copy.
// Pure helpers for what the UI leaves out there; the backend half is app/src-tauri/src/forge/view.rs.
import type { ForgeRepo } from "../forge/api";
import type { MenuItem } from "../ui/Menu";

/** The forge repository a read-only tab shows. */
export interface TabView {
  accountId: string;
  repo: ForgeRepo;
}

/** Same repository of the same account. */
export const sameView = (a: TabView, b: TabView) => a.accountId === b.accountId && a.repo.fullName === b.repo.fullName;

/** The last segment of `owner/name` (GitLab: of the full path), for a tab title. */
export const viewTitle = (v: TabView) => v.repo.fullName.split("/").pop() || v.repo.fullName;

/**
 * What a read-only tab's context menu keeps: items marked `read`, plus the separators and headers
 * that still have something under them (no leading separator, no empty group).
 */
export function readOnlyItems(items: MenuItem[]): MenuItem[] {
  const groups: { divider: MenuItem | null; items: MenuItem[] }[] = [{ divider: null, items: [] }];
  for (const it of items) {
    if (it.kind === "sep" || it.kind === "header") groups.push({ divider: it, items: [] });
    else if (it.read) groups[groups.length - 1].items.push(it);
  }
  const out: MenuItem[] = [];
  for (const g of groups) {
    if (!g.items.length) continue;
    if (g.divider && !(g.divider.kind === "sep" && out.length === 0)) out.push(g.divider);
    out.push(...g.items);
  }
  return out;
}

/** Command palette entries a read-only tab keeps (everything else writes, or needs a work tree). */
export function isReadOnlyAction(id: string): boolean {
  return ["zoom:", "gzoom:", "gtheme:"].some((p) => id.startsWith(p)) || ["fetch", "picker", "search", "showall", "keys", "settings", "tour", "example", "launchpad", "workspaces", "reflog"].includes(id);
}
