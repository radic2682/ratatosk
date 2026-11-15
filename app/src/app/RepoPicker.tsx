import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, CircleAlert, File, Folder, FolderGit2, History, Home, LogOut, RotateCw, Star } from "lucide-react";
import { call, toRpcError } from "../bridge";
import type { DirEntry, RepoInfo } from "../protocol";
import { recentRepos } from "../core/storage";
import { parentDir } from "../core/text";
import { relTime } from "../core/time";
import { t } from "../i18n";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import type { Tab } from "./tabs";

export function RepoPicker({
  tab,
  initialPath,
  onOpened,
  onLeave,
}: {
  tab: Tab;
  initialPath?: string;
  onOpened: (info: RepoInfo, path: string) => void;
  onLeave: () => void;
}) {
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
        setTyped(res.path);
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
    setOpening(p);
    setOpenError(null);
    try {
      const res = await call(sid, { type: "openRepo", path: p }, "repo");
      onOpened(res.info, p);
    } catch (e) {
      setOpenError(toRpcError(e).message);
    } finally {
      setOpening(null);
    }
  };

  const join = (dir: string, name: string) => (dir === "/" ? `/${name}` : `${dir}/${name}`);
  const up = () => {
    if (!path || path === "/") return;
    void list(parentDir(path));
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
    else if (ev.key === "Enter" && entries[cursor]) activate(entries[cursor]);
    else if (ev.key === "Backspace") up();
    else return;
    ev.preventDefault();
  };

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-i="${cursor}"]`)?.scrollIntoView({ block: "nearest" });
  }, [cursor]);

  const crumbs = path ? path.split("/").filter(Boolean) : [];
  const repoHere = !!entries?.some((e) => e.name === ".git" && e.isDir);
  const shortHome = (p: string) => (home && p.startsWith(home.home) ? "~" + p.slice(home.home.length) : p);

  return (
    <div className="pane picker">
      <div className="picker-bar">
        <IconButton tip={t("위 폴더")} kbd="Backspace" onClick={up} disabled={!path || path === "/"}>
          <ArrowUp size={16} />
        </IconButton>
        <IconButton tip={t("홈 폴더")} onClick={() => home && list(home.home)} disabled={!home}>
          <Home size={16} />
        </IconButton>
        <nav className="crumbs" aria-label={t("경로")}>
          <button type="button" className="crumb" onClick={() => list("/")}>
            /
          </button>
          {crumbs.map((c, i) => (
            <span key={i} className="crumb-wrap">
              {i > 0 && <ChevronRight size={13} className="crumb-sep" />}
              <button type="button" className={cx("crumb", i === crumbs.length - 1 && "last")} onClick={() => list("/" + crumbs.slice(0, i + 1).join("/"))}>
                {c}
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
        <Button variant="ghost" onClick={onLeave} tip={t("연결을 끊고 서버를 다시 고릅니다")}>
          <LogOut size={14} />
          {t("다른 서버")}
        </Button>
      </div>

      <div className="picker-body">
        <div className="picker-list" ref={listRef} tabIndex={0} onKeyDown={onKey} aria-label={t("폴더 목록")} role="listbox">
          {repoHere && path && (
            <div className="repo-here">
              <FolderGit2 size={16} />
              <span>{t("이 폴더는 저장소입니다")}</span>
              <span className="flex1" />
              <Button variant="primary" className="xs" disabled={opening !== null} onClick={() => open(path)}>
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
                  {e.isRepo ? <FolderGit2 size={16} /> : e.isDir ? <Folder size={16} /> : <File size={16} />}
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
              <button key={r.path} type="button" className="side-link" onClick={() => open(r.path)} data-tip={r.path}>
                <FolderGit2 size={14} className="accent-ic" />
                <span>{r.name}</span>
                <span className="side-when">{relTime(r.at / 1000)}</span>
              </button>
            ))
          )}
        </aside>
      </div>
    </div>
  );
}
