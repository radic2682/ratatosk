import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, CircleAlert, Download, File, Folder, FolderGit2, FolderPlus, GitBranch, HardDrive, History, Home, LogOut, Monitor, RotateCw, Search, Star, X } from "lucide-react";
import { call, isLocalTarget, toRpcError } from "../bridge";
import type { DirEntry, RepoInfo } from "../protocol";
import { recentRepos } from "../core/storage";
import { DRIVES, isTopPath, isWindowsPath, joinPath, parentPath, pathCrumbs, relativeTo } from "../core/paths";
import { agoTime } from "../core/time";
import { t } from "../i18n";
import { FormDialog } from "../repo/dialogs";
import { lazy, Suspense } from "react";
import { OfflineBanner } from "../repo/bits";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import type { ForgeRepo } from "../forge/api";
import type { Tab } from "./tabs";

const CloneDialog = lazy(() => import("./CloneDialog").then((m) => ({ default: m.CloneDialog })));

export function RepoPicker({
  tab,
  initialPath,
  initialClone,
  onCloneShown,
  onOpened,
  onLeave,
  onReconnect,
}: {
  tab: Tab;
  initialPath?: string;
  /** A repository chosen on the connect screen: the Clone dialog opens with it. */
  initialClone?: ForgeRepo;
  onCloneShown?: () => void;
  onOpened: (info: RepoInfo, path: string) => void;
  onLeave: () => void;
  onReconnect: () => void;
}) {
  // L13: a dead session gets a banner with 다시 연결 instead of generic errors.
  const offline = tab.conn !== "ready";
  const [dialog, setDialog] = useState<"clone" | "init" | null>(initialClone ? "clone" : null);
  const [cloneRepo, setCloneRepo] = useState(initialClone);
  // The tab's hand-off is used up once the dialog has it, so a later visit starts empty.
  useEffect(() => {
    if (initialClone) onCloneShown?.();
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const [found, setFound] = useState<{ root: string; paths: string[] | null; error?: string } | null>(null);
  const sid = tab.sessionId!;
  const [home, setHome] = useState<{ home: string; suggestions: string[] } | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [entries, setEntries] = useState<DirEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [cursor, setCursor] = useState(0);
  const [opening, setOpening] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(tab.error ?? null);
  const [typed, setTyped] = useState("");
  const listRef = useRef<HTMLDivElement>(null);
  const recents = recentRepos(tab.target);
  const reqSeq = useRef(0);
  /** False once the picker is gone (left, closed, reconnected): a late openRepo answer is dropped. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const list = useCallback(
    async (p: string) => {
      const seq = ++reqSeq.current;
      setEntries(null);
      setError(null);
      try {
        const res = await call(sid, { type: "listDir", path: p }, "dir");
        if (seq !== reqSeq.current) return;
        const sorted = [...res.entries].sort((a, b) => Number(b.isDir) - Number(a.isDir) || Number(b.isRepo) - Number(a.isRepo) || a.name.localeCompare(b.name));
        setPath(res.path);
        setTyped(res.path === DRIVES ? "" : res.path);
        setEntries(sorted);
        setCursor(0);
      } catch (e) {
        if (seq !== reqSeq.current) return;
        setPath(p);
        setTyped(p);
        setError(toRpcError(e).message);
      }
    },
    [sid],
  );

  useEffect(() => {
    let alive = true;
    call(sid, { type: "home" }, "home")
      .then((h) => {
        if (!alive) return;
        setHome({ home: h.home, suggestions: h.suggestions });
        void list(initialPath ?? tab.pickerPath ?? h.home);
      })
      .catch((e) => alive && setError(toRpcError(e).message));
    return () => {
      alive = false;
    };
  }, [sid]); // eslint-disable-line react-hooks/exhaustive-deps

  const open = async (p: string) => {
    // L5: one open at a time.
    if (opening !== null || offline) return;
    setOpening(p);
    setOpenError(null);
    try {
      const res = await call(sid, { type: "openRepo", path: p }, "repo");
      if (!mounted.current) return;
      onOpened(res.info, p);
    } catch (e) {
      if (mounted.current) setOpenError(toRpcError(e).message);
    } finally {
      if (mounted.current) setOpening(null);
    }
  };

  const scan = async () => {
    if (!path) return;
    const root = path;
    setFound({ root, paths: null });
    try {
      const res = await call(sid, { type: "scanRepos", path: root, depth: 3 }, "repos");
      setFound((f) => (f?.root === root ? { root, paths: res.paths } : f));
    } catch (e) {
      setFound((f) => (f?.root === root ? { root, paths: [], error: toRpcError(e).message } : f));
    }
  };

  const join = joinPath;
  const up = () => {
    if (!path || isTopPath(path)) return;
    void list(parentPath(path));
  };
  const activate = (e: DirEntry) => {
    if (!path || !e.isDir) return;
    const p = join(path, e.name);
    if (e.isRepo) void open(p);
    else void list(p);
  };

  const onKey = (ev: React.KeyboardEvent) => {
    if (!entries) return;
    const n = entries.length;
    if (ev.nativeEvent.isComposing) return;
    if (ev.key === "ArrowDown") setCursor((c) => Math.min(n - 1, c + 1));
    else if (ev.key === "ArrowUp") setCursor((c) => Math.max(0, c - 1));
    else if (ev.key === "Enter") {
      // Enter on a button inside the list (열기, 닫기, a found repository) is that button's own.
      if (!entries[cursor] || (ev.target as Element).closest("button")) return;
      activate(entries[cursor]);
    }
    else if (ev.key === "Backspace") up();
    else return;
    ev.preventDefault();
  };

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  // Windows paths (a local repository) start at the drive list; POSIX ones at "/".
  const win = isWindowsPath(path ?? home?.home ?? "");
  const local = isLocalTarget(tab.target);
  const crumbs = path ? pathCrumbs(path) : [];
  const atDrives = path === DRIVES;
  const repoHere = !!entries?.some((e) => e.name === ".git" && e.isDir);
  const shortHome = (p: string) => (home && p.startsWith(home.home) ? "~" + p.slice(home.home.length) : p);

  return (
    <div className="pane picker">
      {offline && <OfflineBanner detail={tab.connDetail} reconnecting={tab.conn === "connecting" || tab.conn === "uploading"} onReconnect={onReconnect} />}
      <div className="picker-bar">
        <IconButton tip={t("위 폴더")} kbd="Backspace" onClick={up} disabled={!path || isTopPath(path)}>
          <ArrowUp size={16} />
        </IconButton>
        <IconButton tip={t("홈 폴더")} onClick={() => home && list(home.home)} disabled={!home}>
          <Home size={16} />
        </IconButton>
        <nav className="crumbs" aria-label={t("경로")}>
          {win ? (
            <button type="button" className={cx("crumb root", atDrives && "last")} onClick={() => list(DRIVES)} aria-label={t("드라이브 목록")} data-tip={t("드라이브 목록")}>
              <Monitor size={13} />
              {atDrives && t("이 컴퓨터")}
            </button>
          ) : (
            <button type="button" className="crumb" onClick={() => list("/")}>
              /
            </button>
          )}
          {crumbs.map((c, i) => (
            <span key={c.path} className="crumb-wrap">
              {(i > 0 || win) && <ChevronRight size={13} className="crumb-sep" />}
              <button type="button" className={cx("crumb", i === crumbs.length - 1 && "last")} onClick={() => list(c.path)}>
                {c.name}
              </button>
            </span>
          ))}
        </nav>
        <form
          className="path-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (typed.trim()) void list(typed.trim());
          }}
        >
          <input className="input sm" value={typed} onChange={(e) => setTyped(e.target.value)} aria-label={t("경로 입력")} spellCheck={false} placeholder={t("경로 입력")} />
        </form>
        <Button variant="ghost" disabled={offline || !path || atDrives} onClick={() => void scan()} tip={t("이 폴더 아래 세 단계까지 저장소를 찾습니다")}>
          <Search size={14} />
          {t("저장소 찾기")}
        </Button>
        <Button variant="ghost" disabled={offline || !path || atDrives} onClick={() => setDialog("clone")} tip={t("원격 저장소를 이 폴더 안에 Clone합니다")}>
          <Download size={14} />
          Clone
        </Button>
        <Button variant="ghost" disabled={offline || !path || atDrives} onClick={() => setDialog("init")} tip={t("이 폴더 안에 새 저장소를 만듭니다")}>
          <FolderPlus size={14} />
          {t("새 저장소")}
        </Button>
        <Button variant="ghost" onClick={onLeave} tip={local ? t("연결을 끊고 처음 화면으로 돌아갑니다") : t("연결을 끊고 서버를 다시 고릅니다")}>
          <LogOut size={14} />
          {t("다른 서버")}
        </Button>
      </div>

      <div className="picker-body">
        <div className="picker-list" ref={listRef} tabIndex={0} onKeyDown={onKey} aria-label={t("폴더 목록")} role="listbox">
          {found && (
            <div className="found">
              <div className="found-h">
                <Search size={14} />
                <b>{found.paths === null ? t("저장소를 찾는 중") : t("저장소 {n}개를 찾았습니다", { n: found.paths.length })}</b>
                <span className="dim mono found-root">{shortHome(found.root)}</span>
                <span className="flex1" />
                {found.paths === null && <Spinner size={12} />}
                <IconButton tip={t("닫기")} onClick={() => setFound(null)}>
                  <X size={14} />
                </IconButton>
              </div>
              {found.error && <Details text={found.error} />}
              {found.paths?.length === 0 && !found.error && <p className="side-empty">{t("세 단계 아래까지 저장소가 없습니다.")}</p>}
              {found.paths?.map((fp) => (
                <button key={fp} type="button" className="found-i" disabled={opening !== null || offline} onClick={() => void open(fp)}>
                  {opening === fp ? <Spinner size={13} /> : <FolderGit2 size={14} className="accent-ic" />}
                  <span className="mono">{relativeTo(found.root, fp)}</span>
                </button>
              ))}
            </div>
          )}
          {repoHere && path && (
            <div className="repo-here">
              <FolderGit2 size={16} />
              <span>{t("이 폴더는 저장소입니다")}</span>
              <span className="flex1" />
              <Button variant="primary" className="xs" disabled={opening !== null || offline} onClick={() => open(path)}>
                {opening === path ? <Spinner size={12} /> : null}
                {t("열기")}
              </Button>
            </div>
          )}
          {openError && (
            <div className="alert error slim" role="alert">
              <CircleAlert size={15} />
              <div><b>{t("저장소를 열지 못했습니다.")}</b><Details text={openError} /></div>
            </div>
          )}
          {error ? (
            <div className="empty-state">
              <CircleAlert size={22} />
              <b>{t("폴더를 열지 못했습니다")}</b>
              <span className="dim">{t("권한이 없거나 없는 경로일 수 있습니다.")}</span>
              <Details text={error} />
              <Button onClick={() => path && list(path)}>
                <RotateCw size={13} />
                {t("다시 시도")}
              </Button>
            </div>
          ) : entries === null ? (
            Array.from({ length: 7 }, (_, i) => (
              <div key={i} className="entry skel">
                <span className="sk sk-ic" />
                <span className="sk" style={{ width: 80 + ((i * 37) % 120) }} />
              </div>
            ))
          ) : entries.length === 0 ? (
            <div className="empty-state">
              <Folder size={22} />
              <b>{t("빈 폴더입니다")}</b>
            </div>
          ) : (
            entries.map((e, i) => {
              const full = path ? join(path, e.name) : e.name;
              return (
                <div
                  key={e.name}
                  data-i={i}
                  role="option"
                  aria-selected={i === cursor}
                  className={cx("entry", i === cursor && "cur", !e.isDir && "file", e.isRepo && "repo")}
                  onMouseDown={() => setCursor(i)}
                  onClick={() => (e.isDir && !e.isRepo ? activate(e) : setCursor(i))}
                  onDoubleClick={() => e.isRepo && activate(e)}
                >
                  {e.isRepo ? <FolderGit2 size={16} /> : atDrives ? <HardDrive size={16} /> : e.isDir ? <Folder size={16} /> : <File size={16} />}
                  <span className="entry-name">{e.name}</span>
                  {e.isRepo && <span className="chip accent">{t("저장소")}</span>}
                  <span className="flex1" />
                  {opening === full ? (
                    <span className="row-state">
                      <Spinner />
                      {t("여는 중")}
                    </span>
                  ) : e.isRepo ? (
                    <button
                      type="button"
                      className="entry-open"
                      disabled={opening !== null || offline}
                      onClick={(ev) => {
                        ev.stopPropagation();
                        activate(e);
                      }}
                    >
                      {t("열기")}
                    </button>
                  ) : e.isDir ? (
                    <ChevronRight size={14} className="entry-go" />
                  ) : null}
                </div>
              );
            })
          )}
        </div>

        <aside className="picker-side">
          <h3>
            <Star size={13} />
            {t("자주 찾는 곳")}
          </h3>
          {home ? (
            [home.home, ...home.suggestions].map((s) => (
              <button key={s} type="button" className="side-link" onClick={() => list(s)}>
                <Folder size={14} />
                <span>{shortHome(s) === "~" ? t("홈 폴더") : s}</span>
              </button>
            ))
          ) : (
            <div className="side-link skel">
              <span className="sk" style={{ width: 90 }} />
            </div>
          )}
          <h3>
            <History size={13} />
            {t("최근 저장소")}
          </h3>
          {recents.length === 0 ? (
            <p className="side-empty">{t("아직 없습니다.")}</p>
          ) : (
            recents.map((r) => (
              <button key={r.path} type="button" className="side-link recent" disabled={opening !== null || offline} onClick={() => open(r.path)} data-tip={r.path}>
                {opening === r.path ? <Spinner size={13} /> : <FolderGit2 size={14} className="accent-ic" />}
                <span className="recent-main">
                  <span>{r.name}</span>
                  {r.branch && (
                    <span className="recent-branch mono">
                      <GitBranch size={11} />
                      {r.branch}
                    </span>
                  )}
                </span>
                <span className="side-when">{agoTime(r.at / 1000)}</span>
              </button>
            ))
          )}
        </aside>
      </div>
      {dialog === "clone" && path && (
        <Suspense fallback={null}>
        <CloneDialog
          sessionId={sid}
          base={path}
          initialRepo={cloneRepo}
          onClose={() => {
            setDialog(null);
            setCloneRepo(undefined);
          }}
          onCloned={(dir) => {
            setDialog(null);
            setCloneRepo(undefined);
            void list(path);
            void open(dir);
          }}
        />
        </Suspense>
      )}
      {dialog === "init" && path && (
        <FormDialog
          title={t("새 저장소")}
          note={t("{path} 안에 폴더를 만들고 git init을 합니다.", { path: shortHome(path) })}
          fields={[{ key: "name", label: t("폴더 이름"), placeholder: "my-project", mono: true, validate: dirName }]}
          confirmLabel={t("만들기")}
          onSubmit={async (v) => {
            const dir = join(path, v.name);
            try {
              await call(sid, { type: "init", path: dir }, "done");
            } catch (e) {
              setOpenError(toRpcError(e).message);
              return false;
            }
            setDialog(null);
            void list(path);
            void open(dir);
            return true;
          }}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
}

export const dirName = (v: string) => (/^[\w.-]+$/.test(v) && v !== "." && v !== ".." ? null : t("쓸 수 없는 이름입니다. 영문, 숫자와 - _ . 만 됩니다."));

/** Folder name git would pick for a clone URL. */
export function cloneDirName(url: string): string {
  const last = url.trim().replace(/[/\\]+$/, "").split(/[/:\\]/).pop() ?? "";
  return last.replace(/\.git$/, "");
}
