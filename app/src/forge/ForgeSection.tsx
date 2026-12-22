// Sidebar section "Pull Request" / "Merge Request": open PRs with CI dots, and a read-only
// issues group. Same row metrics as the branch lists (Sidebar.tsx).
import { memo, useState } from "react";
import { Check, ChevronDown, ChevronRight, CircleDot, Clock, GitPullRequest, GitPullRequestCreate, GitPullRequestDraft, RefreshCw, X } from "lucide-react";
import { t } from "../i18n";
import { IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import type { ForgeError, ForgeKind, Issue, Listed, PrSummary } from "./api";
import { CHECK_LABEL, errorLine, prRef, prWord, sectionTitle } from "./util";

export interface Loadable<T> {
  data: T | null;
  loading: boolean;
  error: ForgeError | null;
}

const CHECK_ICON = { success: Check, failure: X, pending: Clock } as const;

/** CI state as a small check, cross or clock (a dot when there are none); `null` (not looked up) draws nothing. */
export function CheckDot({ state }: { state: PrSummary["checks"] }) {
  if (!state) return <span className="pr-dot blank" aria-hidden="true" />;
  const label = CHECK_LABEL()[state];
  const Icon = state === "none" ? null : CHECK_ICON[state];
  return (
    <span className={cx("pr-dot", state)} role="img" aria-label={label} data-tip={label}>
      {Icon && <Icon size={12} strokeWidth={2.5} aria-hidden="true" />}
    </span>
  );
}

function keyMenu(e: React.KeyboardEvent, open: (ev: React.MouseEvent) => void) {
  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    open({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => {}, currentTarget: e.currentTarget } as unknown as React.MouseEvent);
    return true;
  }
  return false;
}

export const ForgeSection = memo(function ForgeSection(p: {
  kind: ForgeKind | null;
  /** No account for this public forge yet: offer to connect one. */
  connectHint: boolean;
  prs: Loadable<Listed<PrSummary>>;
  issues: Loadable<Listed<Issue>>;
  selected: number | null;
  canCreate: boolean;
  /** Read-only view: no create button at all. */
  hideCreate?: boolean;
  createTip: string;
  onRefresh: () => void;
  onOpen: (n: number) => void;
  onMenu: (e: React.MouseEvent, pr: PrSummary) => void;
  onCreate: () => void;
  onLoadIssues: () => void;
  onOpenIssue: (i: Issue) => void;
  onConnect: () => void;
}) {
  const [open, setOpen] = useState(!p.connectHint);
  const [issuesOpen, setIssuesOpen] = useState(false);
  const word = prWord(p.kind);
  const items = p.prs.data?.items ?? [];
  const count = p.connectHint ? null : items.length;

  const toggleIssues = () => {
    if (!issuesOpen && !p.issues.data && !p.issues.loading) p.onLoadIssues();
    setIssuesOpen(!issuesOpen);
  };

  return (
    <div className="sec forge-sec">
      <div className="sh-row">
        <button type="button" className="sh" aria-expanded={open} onClick={() => setOpen(!open)}>
          <GitPullRequest size={14} />
          <span>{sectionTitle(p.kind)}</span>
          {open ? <ChevronDown size={13} className="sh-chev" /> : <ChevronRight size={13} className="sh-chev" />}
        </button>
        {!p.connectHint && (
          <>
            {!p.hideCreate && (
              <IconButton tip={t("{pr} 만들기", { pr: word })} className="sm sh-act" disabled={!p.canCreate} data-tip={p.canCreate ? t("{pr} 만들기", { pr: word }) : p.createTip} onClick={p.onCreate}>
                <GitPullRequestCreate size={13} />
              </IconButton>
            )}
            <IconButton tip={t("새로 고침")} className="sm sh-act" disabled={p.prs.loading} onClick={p.onRefresh}>
              {p.prs.loading && p.prs.data ? <Spinner size={13} /> : <RefreshCw size={13} />}
            </IconButton>
          </>
        )}
        {count !== null && <span className="n side-n">{p.prs.data?.truncated ? `${count}+` : count}</span>}
      </div>
      {open &&
        (p.connectHint ? (
          <div className="forge-hint">
            <span>{t("계정을 연결하면 이 저장소의 {pr} 목록을 봅니다.", { pr: word })}</span>
            <button type="button" className="link-btn inline" onClick={p.onConnect}>
              {t("계정 연결")}
            </button>
          </div>
        ) : (
          <>
            {p.prs.error && !p.prs.loading ? (
              <div className="forge-hint err" role="alert">
                <span>{errorLine(p.prs.error)}</span>
                <button type="button" className="link-btn inline" onClick={p.prs.error.code === "auth" || p.prs.error.code === "noAccount" ? p.onConnect : p.onRefresh}>
                  {p.prs.error.code === "auth" || p.prs.error.code === "noAccount" ? t("계정 설정") : t("다시 시도")}
                </button>
              </div>
            ) : !p.prs.data ? (
              <div className="side-skel">
                {[120, 90].map((w, i) => (
                  <div key={i} className="row-s skel">
                    <span className="sk" style={{ width: w }} />
                  </div>
                ))}
              </div>
            ) : items.length === 0 ? (
              <div className="row-s dim">{t("열린 {pr} 없음", { pr: word })}</div>
            ) : (
              items.map((pr) => (
                <div
                  key={pr.number}
                  className={cx("row-s pr-row", p.selected === pr.number && "on", pr.draft && "draft")}
                  role="treeitem"
                  tabIndex={0}
                  aria-selected={p.selected === pr.number}
                  onClick={() => p.onOpen(pr.number)}
                  onContextMenu={(e) => p.onMenu(e, pr)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || keyMenu(e, (ev) => p.onMenu(ev, pr))) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      p.onOpen(pr.number);
                    }
                  }}
                  data-tip={pr.title.length > 24 ? pr.title : undefined}
                >
                  {pr.draft ? <GitPullRequestDraft size={12} className="pr-draft-ic" aria-label={t("초안")} /> : <CheckDot state={pr.checks} />}
                  <span className="row-t">{pr.title}</span>
                  <span className="side-n">{prRef(p.kind, pr.number)}</span>
                </div>
              ))
            )}
            <button type="button" className="row-s grp" aria-expanded={issuesOpen} onClick={toggleIssues}>
              {issuesOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              <span className="row-t">{t("이슈")}</span>
              {p.issues.loading ? <Spinner size={12} /> : p.issues.data && <span className="side-n">{p.issues.data.truncated ? `${p.issues.data.items.length}+` : p.issues.data.items.length}</span>}
            </button>
            {issuesOpen &&
              (p.issues.error ? (
                <div className="forge-hint err sub" role="alert">
                  <span>{errorLine(p.issues.error)}</span>
                  <button type="button" className="link-btn inline" onClick={p.onLoadIssues}>
                    {t("다시 시도")}
                  </button>
                </div>
              ) : p.issues.data && p.issues.data.items.length === 0 ? (
                <div className="row-s dim sub">{t("열린 이슈 없음")}</div>
              ) : (
                p.issues.data?.items.map((i) => (
                  <button
                    key={i.number}
                    type="button"
                    className="row-s sub dim issue-row"
                    onClick={() => p.onOpenIssue(i)}
                    data-tip={i.labels.length ? `${i.title} · ${i.labels.join(", ")}` : i.title.length > 22 ? i.title : t("브라우저에서 열기")}
                  >
                    <CircleDot size={12} className="issue-ic" />
                    <span className="row-t">{i.title}</span>
                    <span className="side-n">#{i.number}</span>
                  </button>
                ))
              ))}
          </>
        ))}
    </div>
  );
});
