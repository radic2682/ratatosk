import { memo, useState, type ReactNode } from "react";
import {
  Archive,
  ArchiveRestore,
  ArrowRightLeft,
  ChevronDown,
  ChevronRight,
  Cloud,
  Ellipsis,
  EyeOff,
  Filter,
  GitBranchPlus,
  Laptop,
  Plus,
  Search,
  Tag as TagIcon,
  Trash2,
  Unlink,
} from "lucide-react";
import type { Branch, Refs, Remote, Stash, Tag } from "../protocol";
import { Logo } from "../ui/Logo";
import { IconButton } from "../ui/primitives";
import { laneVar } from "../core/graph";
import { maskUrl } from "../core/text";
import { t } from "../i18n";
import type { ThemePref } from "../ui/theme";
import { cx } from "../ui/util";
import { AppMenu } from "../app/AppMenu";
import type { UpdateInfo } from "../bridge";

export function Section({ icon, title, count, children, defaultOpen = true, extra }: { icon: ReactNode; title: string; count: number; children: ReactNode; defaultOpen?: boolean; extra?: ReactNode }) {
  const [open, setOpen] = useState(defaultOpen);
  return (
    <div className="sec">
      <div className="sh-row">
        <button type="button" className="sh" aria-expanded={open} onClick={() => setOpen(!open)}>
          {icon}
          <span>{title}</span>
          {open ? <ChevronDown size={13} className="sh-chev" /> : <ChevronRight size={13} className="sh-chev" />}
        </button>
        {extra}
        {/* Counts sit outside the button so every row ends on the same right edge. */}
        <span className="n side-n">{count}</span>
      </div>
      {open && children}
    </div>
  );
}

function AheadBehind({ b }: { b: Branch }) {
  if (!b.ahead && !b.behind) return null;
  return (
    <span className="meta" data-tip={[b.ahead ? t("올릴 커밋 {n}개", { n: b.ahead }) : "", b.behind ? t("받을 커밋 {n}개", { n: b.behind }) : ""].filter(Boolean).join(" · ")}>
      {b.ahead > 0 && <span className="up">↑{b.ahead}</span>}
      {b.behind > 0 && <span className="dn">↓{b.behind}</span>}
    </span>
  );
}

/** Opens a row's context menu from the keyboard (menu key / Shift+F10). */
function keyMenu(e: React.KeyboardEvent, open: (ev: React.MouseEvent) => void) {
  if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    e.preventDefault();
    const r = e.currentTarget.getBoundingClientRect();
    open({ clientX: r.left + 24, clientY: r.bottom, preventDefault: () => {}, currentTarget: e.currentTarget } as unknown as React.MouseEvent);
    return true;
  }
  return false;
}

export interface SidebarProps {
  refs: Refs | null;
  hostLabel: string;
  conn: "ok" | "wait" | "off";
  /** Connected, but the server has stopped answering. */
  stalled?: boolean;
  latency: number | null;
  themePref: ThemePref;
  onTheme: (p: ThemePref) => void;
  onUpdate: (info: UpdateInfo) => void;
  onSelectSha: (sha: string) => void;
  onCheckout: (branch: string, remote: boolean) => void;
  onStash: (action: "apply" | "pop" | "drop" | "view", s: Stash) => void;
  onNewBranch: () => void;
  onSearch: () => void;
  onRepoMenu: (el: HTMLElement) => void;
  /** Context menu of the detached-HEAD row. */
  onHeadMenu: (e: React.MouseEvent, sha: string) => void;
  onBranchMenu: (e: React.MouseEvent, b: Branch, remote: boolean) => void;
  onTagMenu: (e: React.MouseEvent, tag: Tag) => void;
  onStashMenu: (e: React.MouseEvent, s: Stash) => void;
  onRemoteMenu: (e: React.MouseEvent, r: Remote) => void;
  onAddRemote: () => void;
  onClearStashes: () => void;
  hidden: string[];
  solo: string[];
  onClearFilter: () => void;
  offline: boolean;
  /** Submodules, worktrees, gitflow (repo/extras.tsx), after Stash. */
  extraSections?: ReactNode;
  /** Pull/merge requests (src/forge), after Stash; null when no forge serves the repo. */
  forgeSection?: ReactNode;
  /** A read-only view: no new branch, remotes, switching or Stash. */
  readOnly?: boolean;
}

/** L11: memoized so watcher events that don't touch refs skip the branch list. */
export const Sidebar = memo(function Sidebar(p: SidebarProps) {
  const { refs, offline, readOnly } = p;
  const [tagsAll, setTagsAll] = useState(false);
  const [openRemotes, setOpenRemotes] = useState<Record<string, boolean>>({});
  const filtered = p.hidden.length > 0 || p.solo.length > 0;
  const isHidden = (name: string) => (p.solo.length ? !p.solo.includes(name) : p.hidden.includes(name));

  const branchRow = (b: Branch, remote: boolean, sub = false) => (
    <div
      key={b.name}
      className={cx("row-s", b.isHead && "on", sub && "sub", isHidden(b.name) && "hidden-ref")}
      tabIndex={0}
      role="treeitem"
      aria-selected={b.isHead}
      onClick={() => p.onSelectSha(b.sha)}
      onDoubleClick={() => !b.isHead && p.onCheckout(b.name, remote)}
      onContextMenu={(e) => p.onBranchMenu(e, b, remote)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || keyMenu(e, (ev) => p.onBranchMenu(ev, b, remote))) return;
        if (e.key === "Enter") p.onSelectSha(b.sha);
      }}
      data-tip={b.name.length > 26 ? b.name : undefined}
    >
      <span className="dotc" style={{ background: laneVar(b.color) }} />
      <span className="row-t">{remote ? b.name.replace(/^[^/]+\//, "") : b.name}</span>
      {isHidden(b.name) && <EyeOff size={12} className="hidden-ic" aria-label={t("그래프에서 숨김")} />}
      <AheadBehind b={b} />
      {!b.isHead && !readOnly && (
        <IconButton tip={remote ? t("받아서 전환") : t("전환")} className="sm row-act" disabled={offline} onClick={(e) => (e.stopPropagation(), p.onCheckout(b.name, remote))}>
          <ArrowRightLeft size={13} />
        </IconButton>
      )}
    </div>
  );

  const detached = refs?.head && /^([0-9a-f]{40}|[0-9a-f]{64})$/.test(refs.head) ? refs.head : null;
  const headRow = (sha: string) => (
    <div
      className="row-s on"
      tabIndex={0}
      role="treeitem"
      aria-selected
      onClick={() => p.onSelectSha(sha)}
      onContextMenu={(e) => p.onHeadMenu(e, sha)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || keyMenu(e, (ev) => p.onHeadMenu(ev, sha))) return;
        if (e.key === "Enter") p.onSelectSha(sha);
      }}
    >
      <Unlink size={12} />
      <span className="row-t">{t("분리된 HEAD")}</span>
      <span className="side-n mono">{sha.slice(0, 7)}</span>
    </div>
  );

  const tags = refs?.tags ?? [];
  const shownTags = tagsAll ? tags : tags.slice(0, 8);

  return (
    <aside className="side">
      <div className="side-top" data-tauri-drag-region="deep">
        <Logo size={20} />
        <b>Ratatosk</b>
        <span className="flex1" />
        <IconButton tip={t("검색")} kbd="Ctrl K" onClick={p.onSearch} data-tauri-drag-region="false">
          <Search size={15} />
        </IconButton>
        {!readOnly && (
          <IconButton tip={t("새 브랜치")} onClick={() => p.onNewBranch()} disabled={offline} data-tauri-drag-region="false">
            <GitBranchPlus size={15} />
          </IconButton>
        )}
        <IconButton tip={t("저장소 메뉴")} onClick={(e) => p.onRepoMenu(e.currentTarget)} data-tauri-drag-region="false">
          <Ellipsis size={15} />
        </IconButton>
      </div>

      {filtered && (
        <div className="filter-bar" role="status">
          <Filter size={13} />
          <span className="ellipsis">{p.solo.length ? t("브랜치 {n}개만 보는 중", { n: p.solo.length }) : t("브랜치 {n}개 숨김", { n: p.hidden.length })}</span>
          <button type="button" className="link-btn" onClick={p.onClearFilter}>
            {t("모두 보이기")}
          </button>
        </div>
      )}

      <div className="side-scroll" role="tree" aria-label={t("브랜치")}>
        {!refs ? (
          <div className="side-skel">
            {[60, 110, 90, 130, 70].map((w, i) => (
              <div key={i} className="row-s skel">
                <span className="sk" style={{ width: w }} />
              </div>
            ))}
          </div>
        ) : (
          <>
            <Section icon={<Laptop size={14} />} title={readOnly ? t("브랜치") : t("로컬")} count={refs.local.length}>
              {detached && headRow(detached)}
              {refs.local.map((b) => branchRow(b, false))}
              {!detached && !refs.local.length && <div className="row-s dim">{t("아직 없음")}</div>}
            </Section>

            {!readOnly && (
            <Section
              icon={<Cloud size={14} />}
              title={t("원격")}
              count={refs.remotes.length}
              extra={
                <IconButton tip={t("원격 추가")} className="sm sh-act" disabled={offline} onClick={p.onAddRemote}>
                  <Plus size={13} />
                </IconButton>
              }
            >
              {refs.remotes.length === 0 && <div className="row-s dim">{t("원격 없음")}</div>}
              {refs.remotes.map((r) => {
                const open = openRemotes[r.name] ?? true;
                return (
                  <div key={r.name}>
                    <button
                      type="button"
                      className="row-s grp"
                      aria-expanded={open}
                      onClick={() => setOpenRemotes((o) => ({ ...o, [r.name]: !open }))}
                      onContextMenu={(e) => p.onRemoteMenu(e, r)}
                      onKeyDown={(e) => keyMenu(e, (ev) => p.onRemoteMenu(ev, r))}
                      data-tip={r.url ? maskUrl(r.url) : undefined}
                    >
                      {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                      <span className="row-t">{r.name}</span>
                      <span className="side-n">{r.branches.length}</span>
                    </button>
                    {open && r.branches.map((b) => branchRow(b, true, true))}
                  </div>
                );
              })}
            </Section>
            )}

            <Section icon={<TagIcon size={14} />} title={t("태그")} count={tags.length} defaultOpen={tags.length <= 12}>
              {tags.length === 0 && <div className="row-s dim">{t("태그 없음")}</div>}
              {shownTags.map((tag) => (
                <div
                  key={tag.name}
                  className="row-s dim"
                  role="treeitem"
                  tabIndex={0}
                  onClick={() => p.onSelectSha(tag.sha)}
                  onContextMenu={(e) => p.onTagMenu(e, tag)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || keyMenu(e, (ev) => p.onTagMenu(ev, tag))) return;
                    if (e.key === "Enter") p.onSelectSha(tag.sha);
                  }}
                >
                  <span className="row-t">{tag.name}</span>
                </div>
              ))}
              {tags.length > 8 && (
                <button type="button" className="row-s more" onClick={() => setTagsAll(!tagsAll)}>
                  {tagsAll ? t("접기") : t("{n}개 더 보기", { n: tags.length - 8 })}
                </button>
              )}
            </Section>

            {!readOnly && (
            <Section
              icon={<Archive size={14} />}
              title="Stash"
              count={refs.stashes.length}
              extra={
                refs.stashes.length > 1 ? (
                  <IconButton tip={t("Stash 모두 지우기")} className="sm sh-act danger" disabled={offline} onClick={p.onClearStashes}>
                    <Trash2 size={13} />
                  </IconButton>
                ) : undefined
              }
            >
              {refs.stashes.length === 0 && <div className="row-s dim">{t("없음")}</div>}
              {refs.stashes.map((s) => (
                <div
                  key={s.sha}
                  className="row-s dim stash"
                  role="treeitem"
                  tabIndex={0}
                  onClick={() => p.onStash("view", s)}
                  onContextMenu={(e) => p.onStashMenu(e, s)}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || keyMenu(e, (ev) => p.onStashMenu(ev, s))) return;
                    if (e.key === "Enter") p.onStash("view", s);
                  }}
                  data-tip={s.message.length > 26 ? s.message : undefined}
                >
                  <span className="row-t">{s.message.replace(/^(WIP on|On) /, "")}</span>
                  <span className="row-acts">
                    <IconButton tip={t("적용하고 Stash는 남기기")} className="sm" disabled={offline} onClick={(e) => (e.stopPropagation(), p.onStash("apply", s))}>
                      <ArchiveRestore size={13} />
                    </IconButton>
                    <IconButton tip={t("Pop: 적용하고 지우기")} className="sm" disabled={offline} onClick={(e) => (e.stopPropagation(), p.onStash("pop", s))}>
                      <ArrowRightLeft size={13} />
                    </IconButton>
                    <IconButton tip={t("지우기")} className="sm danger" disabled={offline} onClick={(e) => (e.stopPropagation(), p.onStash("drop", s))}>
                      <Trash2 size={13} />
                    </IconButton>
                  </span>
                </div>
              ))}
            </Section>
            )}
            {p.extraSections}
            {p.forgeSection}
          </>
        )}
      </div>

      <div className="side-foot">
        <span
          className="side-host"
          data-tip={`${p.hostLabel} · ${p.conn === "ok" && p.stalled ? t("서버가 응답하지 않습니다") : p.conn === "ok" ? t("연결됨") : p.conn === "wait" ? t("연결 중") : t("연결 끊김")}${p.conn === "ok" && p.latency != null ? ` · ${p.latency}ms` : ""}`}
        >
          <span className={cx("st", p.conn === "ok" && p.stalled ? "stall" : p.conn)} />
          <span className="ellipsis">{p.hostLabel}</span>
        </span>
        <AppMenu themePref={p.themePref} onTheme={p.onTheme} onUpdate={p.onUpdate} up />
      </div>
    </aside>
  );
});
