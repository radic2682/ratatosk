// v0.2 repository extras in the sidebar: submodules, worktrees and gitflow, with their menus and
// dialogs. RepoView owns the dialogs and the context menu; this module builds what goes in them.
import { useEffect, useState, type ReactNode } from "react";
import { Boxes, Copy, Eraser, FolderGit2, FolderOpen, GitBranch, GitFork, Lock, Plus, RefreshCw, Trash2, Workflow } from "lucide-react";
import { call } from "../bridge";
import { t } from "../i18n";
import type { FlowConfig, FlowKind, Refs, RepoInfo, Submodule, Worktree } from "../protocol";
import type { MenuItem } from "../ui/Menu";
import { IconButton } from "../ui/primitives";
import { cx } from "../ui/util";
import { FormDialog, validators } from "./dialogs";
import { Section } from "./Sidebar";
import type { RepoApi } from "./useRepo";
import { submoduleLabel } from "../core/changes";
import { maskUrl } from "../core/text";
export { submoduleLabel };


/** Shown on controls a session without the server program can't run. */
export const agentlessTip = () => t("설치 없이 연결한 서버에서는 쓸 수 없습니다");

const baseName = (p: string) => p.replace(/\/+$/, "").split("/").pop() || p;
const FLOW_KINDS: FlowKind[] = ["feature", "release", "hotfix"];
export const flowKindLabel = (k: FlowKind) => (k === "feature" ? t("기능") : k === "release" ? t("릴리스") : t("핫픽스"));

type Dialog = (close: () => void) => ReactNode;

export interface ExtrasCtx {
  sessionId: string;
  api: RepoApi;
  info: RepoInfo;
  refs: Refs | null;
  offline: boolean;
  /** No server program: these features answer "not available in agentless mode". */
  agentless: boolean;
  open: (d: Dialog) => void;
  openMenu: (e: { clientX: number; clientY: number; preventDefault?: () => void }, items: MenuItem[]) => void;
  openMenuAt: (el: HTMLElement, items: MenuItem[]) => void;
  copy: (text: string, what: string) => void;
  /** Opens a repository on the same host in a new tab. */
  onOpenRepoTab: (path: string) => void;
}

/** Worktrees and the gitflow config, fetched again after every refs change. */
export function useExtras(c: ExtrasCtx) {
  const [worktrees, setWorktrees] = useState<Worktree[] | null>(null);
  const [flow, setFlow] = useState<FlowConfig | null | undefined>(undefined);
  const { sessionId, agentless, offline } = c;
  const gen = c.api.gen;
  const refsKey = c.refs ? c.refs.local.map((b) => b.name + b.sha).join() : "";
  useEffect(() => {
    if (agentless || offline) return;
    let alive = true;
    call(sessionId, { type: "worktrees" }, "worktrees")
      .then((r) => alive && setWorktrees(r.worktrees))
      .catch(() => alive && setWorktrees(null));
    call(sessionId, { type: "flowConfig" }, "flowConfig")
      .then((r) => alive && setFlow(r.config))
      .catch(() => alive && setFlow(null));
    return () => {
      alive = false;
    };
  }, [sessionId, agentless, offline, gen, refsKey]);

  const run = c.api.run;
  const submodules = c.refs?.submodules ?? c.info.submodules ?? [];

  // ───────────── submodules ─────────────

  const submoduleItems = (s: Submodule | null): MenuItem[] => {
    const paths = s ? [s.path] : [];
    const dis = c.offline || c.agentless;
    const tip = c.agentless ? agentlessTip() : undefined;
    return [
      ...(s
        ? [
            {
              label: t("저장소로 열기"),
              icon: <FolderOpen size={13} />,
              disabled: s.status === "uninitialized",
              tip: s.status === "uninitialized" ? t("먼저 초기화하세요") : t("새 탭에서 엽니다"),
              onSelect: () => c.onOpenRepoTab(`${c.info.root.replace(/\/+$/, "")}/${s.path}`),
            } as MenuItem,
            { kind: "sep" } as MenuItem,
          ]
        : []),
      {
        label: t("초기화"),
        icon: <Plus size={13} />,
        disabled: dis || (!!s && s.status !== "uninitialized"),
        tip: tip ?? t("submodule update --init"),
        onSelect: () => void run({ type: "submoduleUpdate", paths, init: true, recursive: true }, t("하위 모듈을 초기화하지 못했습니다"), { label: t("하위 모듈") }),
      },
      {
        label: t("업데이트"),
        icon: <RefreshCw size={13} />,
        disabled: dis || (!!s && s.status === "uninitialized"),
        tip: tip ?? t("기록된 커밋으로 맞춥니다"),
        onSelect: () => void run({ type: "submoduleUpdate", paths, init: false, recursive: true }, t("하위 모듈을 업데이트하지 못했습니다"), { label: t("하위 모듈") }),
      },
      {
        label: t("동기화"),
        icon: <GitFork size={13} />,
        disabled: dis,
        tip: tip ?? t(".gitmodules의 주소를 설정에 다시 씁니다"),
        onSelect: () => void run({ type: "submoduleSync", paths, recursive: true }, t("하위 모듈 주소를 동기화하지 못했습니다")),
      },
      ...(s ? [{ kind: "sep" } as MenuItem, { label: t("경로 복사"), icon: <Copy size={13} />, onSelect: () => c.copy(s.path, t("경로")) } as MenuItem] : []),
    ];
  };

  // ───────────── worktrees ─────────────

  const addWorktree = () =>
    c.open((close) => (
      <FormDialog
        title={t("작업 트리 추가")}
        note={t("다른 브랜치를 별도 폴더에 꺼내 동시에 작업합니다. 상대 경로는 저장소 폴더 기준입니다.")}
        fields={[
          { key: "path", label: t("폴더"), placeholder: `../${c.info.name}-feature`, mono: true },
          { key: "branch", label: t("브랜치"), placeholder: "feature/x", mono: true, validate: validators.refName },
          { key: "start", label: t("시작점 (선택)"), placeholder: "main", mono: true, optional: true },
        ]}
        checks={[{ key: "newBranch", label: t("새 브랜치로 만들기"), initial: true, hint: t("끄면 있는 브랜치를 꺼냅니다.") }]}
        confirmLabel={t("추가")}
        onSubmit={(v, f) =>
          run({ type: "worktreeAdd", path: v.path, branch: v.branch, newBranch: !!f.newBranch, start: f.newBranch && v.start ? v.start : null }, t("작업 트리를 추가하지 못했습니다"), { label: t("작업 트리") })
        }
        onClose={close}
      />
    ));

  const removeWorktree = (w: Worktree) =>
    c.open((close) => (
      <FormDialog
        title={t("작업 트리 지우기")}
        note={t("{path} 폴더와 그 안의 작업 중인 변경을 지웁니다. 브랜치는 남습니다.", { path: w.path })}
        fields={[]}
        checks={[{ key: "force", label: t("바뀐 파일이 있어도 지우기"), hint: t("커밋하지 않은 변경은 되돌릴 수 없습니다.") }]}
        confirmLabel={t("지우기")}
        danger
        onSubmit={(_, f) => run({ type: "worktreeRemove", path: w.path, force: !!f.force }, t("작업 트리를 지우지 못했습니다"))}
        onClose={close}
      />
    ));

  const worktreeItems = (w: Worktree): MenuItem[] => [
    { label: t("새 탭에서 열기"), icon: <FolderOpen size={13} />, disabled: w.isCurrent || w.prunable, tip: w.isCurrent ? t("지금 열려 있는 작업 트리입니다") : undefined, onSelect: () => c.onOpenRepoTab(w.path) },
    { label: t("경로 복사"), icon: <Copy size={13} />, onSelect: () => c.copy(w.path, t("경로")) },
    { kind: "sep" },
    {
      label: t("지우기…"),
      icon: <Trash2 size={13} />,
      danger: true,
      disabled: c.offline || w.isMain || w.isCurrent,
      tip: w.isMain ? t("주 작업 트리는 지울 수 없습니다") : w.isCurrent ? t("지금 열려 있는 작업 트리는 지울 수 없습니다") : undefined,
      onSelect: () => removeWorktree(w),
    },
  ];

  // ───────────── gitflow ─────────────

  const mainGuess = c.refs?.local.find((b) => b.name === "main" || b.name === "master")?.name ?? c.info.headBranch ?? "main";
  const flowInit = () =>
    c.open((close) => (
      <FormDialog
        title={t("Gitflow 초기화")}
        note={t("배포용 브랜치와 개발 브랜치, 작업 브랜치 이름 앞부분을 정합니다. 개발 브랜치가 없으면 배포용 브랜치에서 만듭니다.")}
        fields={[
          { key: "main", label: t("배포용 브랜치"), initial: mainGuess, mono: true, validate: validators.refName },
          { key: "develop", label: t("개발 브랜치"), initial: "develop", mono: true, validate: validators.refName },
          { key: "feature", label: t("기능 브랜치 앞부분"), initial: "feature/", mono: true },
          { key: "release", label: t("릴리스 브랜치 앞부분"), initial: "release/", mono: true },
          { key: "hotfix", label: t("핫픽스 브랜치 앞부분"), initial: "hotfix/", mono: true },
          { key: "versionTag", label: t("버전 태그 앞부분 (선택)"), placeholder: "v", mono: true, optional: true },
        ]}
        confirmLabel={t("초기화")}
        onSubmit={(v) =>
          run({ type: "flowInit", main: v.main, develop: v.develop, prefixes: { feature: v.feature, release: v.release, hotfix: v.hotfix, versionTag: v.versionTag } }, t("Gitflow를 초기화하지 못했습니다"))
        }
        onClose={close}
      />
    ));

  const flowStart = (kind: FlowKind) =>
    flow &&
    c.open((close) => (
      <FormDialog
        title={t("{kind} 시작", { kind: flowKindLabel(kind) })}
        note={t("{base}에서 {prefix:으로} 시작하는 새 브랜치를 만들고 전환합니다.", { base: kind === "hotfix" ? flow.main : flow.develop, prefix: flow.prefixes[kind] })}
        fields={[{ key: "name", label: kind === "feature" ? t("이름") : t("버전"), placeholder: kind === "feature" ? "login-form" : "1.4.0", mono: true, validate: validators.refName }]}
        confirmLabel={t("시작")}
        onSubmit={(v) => run({ type: "flowStart", kind, name: v.name }, t("{kind:을} 시작하지 못했습니다", { kind: flowKindLabel(kind) }))}
        onClose={close}
      />
    ));

  const flowFinish = (kind: FlowKind, name: string) =>
    flow &&
    c.open((close) =>
      kind === "feature" ? (
        <FormDialog
          title={t("{kind} 마무리", { kind: flowKindLabel(kind) })}
          note={t("{branch:을} {develop}에 Merge하고 {develop:으로} 전환합니다.", { branch: flow.prefixes[kind] + name, develop: flow.develop })}
          fields={[]}
          checks={[{ key: "del", label: t("마무리한 브랜치 지우기"), initial: true }]}
          confirmLabel={t("마무리")}
          onSubmit={(_, f) => run({ type: "flowFinish", kind, name, deleteBranch: !!f.del }, t("{kind:을} 마무리하지 못했습니다", { kind: flowKindLabel(kind) }), { label: "Gitflow" })}
          onClose={close}
        />
      ) : (
        <FormDialog
          title={t("{kind} 마무리", { kind: flowKindLabel(kind) })}
          note={t("{branch:을} {main}에 Merge하고 {tag} 태그를 붙인 뒤 {develop}에도 Merge합니다.", { branch: flow.prefixes[kind] + name, main: flow.main, tag: flow.prefixes.versionTag + name, develop: flow.develop })}
          fields={[{ key: "msg", label: t("태그 메시지"), initial: t("{v} 릴리스", { v: flow.prefixes.versionTag + name }), multiline: true }]}
          checks={[{ key: "del", label: t("마무리한 브랜치 지우기"), initial: true }]}
          confirmLabel={t("마무리")}
          onSubmit={(v, f) => run({ type: "flowFinish", kind, name, tagMessage: v.msg, deleteBranch: !!f.del }, t("{kind:을} 마무리하지 못했습니다", { kind: flowKindLabel(kind) }), { label: "Gitflow" })}
          onClose={close}
        />
      ),
    );

  const flowItems = (): MenuItem[] =>
    c.agentless
      ? [{ label: t("Gitflow 초기화…"), disabled: true, tip: agentlessTip(), onSelect: () => {} }]
      : flow
        ? [
            ...FLOW_KINDS.map((k) => ({ label: t("{kind} 시작…", { kind: flowKindLabel(k) }), icon: <GitBranch size={13} />, disabled: c.offline, onSelect: () => flowStart(k) })),
            { kind: "sep" } as MenuItem,
            { label: t("Gitflow 설정 다시 하기…"), icon: <Workflow size={13} />, disabled: c.offline, onSelect: flowInit },
          ]
        : [{ label: t("Gitflow 초기화…"), icon: <Workflow size={13} />, disabled: c.offline || flow === undefined, onSelect: flowInit }];

  /** In-progress flow branches, grouped by kind. */
  const flowBranches = flow
    ? FLOW_KINDS.map((k) => ({
        kind: k,
        names: (c.refs?.local ?? []).filter((b) => flow.prefixes[k] && b.name.startsWith(flow.prefixes[k])).map((b) => b.name.slice(flow.prefixes[k].length)),
      })).filter((g) => g.names.length)
    : [];

  // ───────────── sidebar sections ─────────────

  const sections = (
    <>
      {submodules.length > 0 && (
        <Section
          icon={<Boxes size={14} />}
          title={t("하위 모듈")}
          count={submodules.length}
          extra={
            <IconButton tip={c.agentless ? agentlessTip() : t("하위 모듈 메뉴")} className="sm sh-act" disabled={c.offline} aria-haspopup="menu" onClick={(e) => c.openMenuAt(e.currentTarget, submoduleItems(null))}>
              <RefreshCw size={13} />
            </IconButton>
          }
        >
          {submodules.map((s) => (
            <div
              key={s.path}
              className="row-s dim"
              role="treeitem"
              tabIndex={0}
              onClick={(e) => c.openMenu(e, submoduleItems(s))}
              onContextMenu={(e) => c.openMenu(e, submoduleItems(s))}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  c.openMenu({ clientX: r.left + 24, clientY: r.bottom }, submoduleItems(s));
                }
              }}
              data-tip={`${s.path}${s.url ? ` · ${maskUrl(s.url)}` : ""}`}
            >
              <span className={cx("sm-dot", s.status)} aria-label={submoduleLabel(s.status)} />
              <span className="row-t">{s.path}</span>
              {s.status !== "clean" && <span className="sm-state">{s.status === "uninitialized" ? t("초기화 안 됨") : s.status === "modified" ? t("바뀜") : t("커밋 다름")}</span>}
            </div>
          ))}
        </Section>
      )}

      {!c.agentless && worktrees && worktrees.length > 1 && (
        <Section
          icon={<FolderGit2 size={14} />}
          title={t("작업 트리")}
          count={worktrees.length}
          extra={
            <>
              <IconButton tip={t("지워진 작업 트리 정리 (prune)")} className="sm sh-act" disabled={c.offline} onClick={() => void run({ type: "worktreePrune" }, t("작업 트리를 정리하지 못했습니다"))}>
                <Eraser size={13} />
              </IconButton>
              <IconButton tip={t("작업 트리 추가")} className="sm sh-act" disabled={c.offline} onClick={addWorktree}>
                <Plus size={13} />
              </IconButton>
            </>
          }
        >
          {worktrees.map((w) => (
            <div
              key={w.path}
              className={cx("row-s", w.isCurrent ? "on" : "dim", w.prunable && "hidden-ref")}
              role="treeitem"
              tabIndex={0}
              aria-selected={w.isCurrent}
              onDoubleClick={() => !w.isCurrent && !w.prunable && c.onOpenRepoTab(w.path)}
              onContextMenu={(e) => c.openMenu(e, worktreeItems(w))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !w.isCurrent && !w.prunable) c.onOpenRepoTab(w.path);
                else if (e.key === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
                  e.preventDefault();
                  const r = e.currentTarget.getBoundingClientRect();
                  c.openMenu({ clientX: r.left + 24, clientY: r.bottom }, worktreeItems(w));
                }
              }}
              data-tip={[w.path, w.prunable ? t("폴더가 없어 정리할 수 있습니다") : null, w.locked ? t("잠김{why}", { why: w.lockReason ? `: ${w.lockReason}` : "" }) : null].filter(Boolean).join(" · ")}
            >
              <FolderGit2 size={13} className="row-ic" />
              <span className="row-t">{baseName(w.path)}</span>
              {w.locked && <Lock size={11} className="row-ic" aria-label={t("잠김")} />}
              <span className={cx("meta wt-branch", !w.branch && "plain")}>{w.branch ?? (w.detached ? t("분리된 HEAD") : w.bare ? "bare" : "")}</span>
            </div>
          ))}
        </Section>
      )}

      {!c.agentless && flow && (
        <Section
          icon={<Workflow size={14} />}
          title="Gitflow"
          count={flowBranches.reduce((n, g) => n + g.names.length, 0)}
          defaultOpen={!!flow}
          extra={
            <IconButton tip={t("Gitflow 메뉴")} className="sm sh-act" disabled={c.offline} aria-haspopup="menu" onClick={(e) => c.openMenuAt(e.currentTarget, flowItems())}>
              <Plus size={13} />
            </IconButton>
          }
        >
          {!flow ? (
            <button type="button" className="row-s more" disabled={c.offline} onClick={flowInit}>
              {t("초기화…")}
            </button>
          ) : flowBranches.length === 0 ? (
            <div className="row-s dim">{t("진행 중인 작업 없음")}</div>
          ) : (
            flowBranches.map((g) => (
              <div key={g.kind}>
                <div className="row-s grp static">
                  <span className="row-t">{flowKindLabel(g.kind)}</span>
                  <span className="side-n">{g.names.length}</span>
                </div>
                {g.names.map((n) => (
                  <div
                    key={n}
                    className="row-s sub dim"
                    role="treeitem"
                    tabIndex={0}
                    onContextMenu={(e) =>
                      c.openMenu(e, [
                        { label: t("{kind} 마무리…", { kind: flowKindLabel(g.kind) }), icon: <GitBranch size={13} />, disabled: c.offline, onSelect: () => flowFinish(g.kind, n) },
                        { label: t("이름 복사"), icon: <Copy size={13} />, onSelect: () => c.copy(flow.prefixes[g.kind] + n, t("이름")) },
                      ])
                    }
                  >
                    <span className="row-t">{n}</span>
                    <span className="row-acts">
                      <button type="button" className="mini-btn" disabled={c.offline} onClick={() => flowFinish(g.kind, n)}>
                        {t("마무리")}
                      </button>
                    </span>
                  </div>
                ))}
              </div>
            ))
          )}
        </Section>
      )}
    </>
  );

  return { sections, flowItems, flow, submoduleItems };
}

