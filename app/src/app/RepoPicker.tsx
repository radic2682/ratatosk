import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowUp, ChevronRight, CircleAlert, Download, File, Folder, FolderGit2, FolderPlus, GitBranch, History, Home, LogOut, RotateCw, Search, Star, X } from "lucide-react";
import { bridge, call, toRpcError } from "../bridge";
import type { DirEntry, RepoInfo } from "../protocol";
import { recentRepos } from "../core/storage";
import { parentDir } from "../core/text";
import { relTime } from "../core/time";
import { t } from "../i18n";
import { FormDialog } from "../repo/dialogs";
import { OfflineBanner } from "../repo/bits";
import { Button, Details, IconButton, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import type { Tab } from "./tabs";

export function RepoPicker({
  tab,
  initialPath,
  onOpened,
  onLeave,
  onReconnect,
}: {
  tab: Tab;
  initialPath?: string;
  onOpened: (info: RepoInfo, path: string) => void;
  onLeave: () => void;
  onReconnect: () => void;
}) {
  // L13: a dead session gets a banner with 다시 연결 instead of generic errors.
  const offline = tab.conn !== "ready";
  const [dialog, setDialog] = useState<"clone" | "init" | null>(null);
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
    // L5: one open at a time.
    if (opening !== null || offline) return;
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
      {offline && <OfflineBanner detail={tab.connDetail} reconnecting={tab.conn === "connecting" || tab.conn === "uploading"} onReconnect={onReconnect} />}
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
        <Button variant="ghost" disabled={offline || !path} onClick={() => void scan()} tip={t("이 폴더 아래 세 단계까지 저장소를 찾습니다")}>
          <Search size={14} />
          {t("저장소 찾기")}
        </Button>
        <Button variant="ghost" disabled={offline || !path} onClick={() => setDialog("clone")} tip={t("원격 저장소를 이 폴더 안에 Clone합니다")}>
          <Download size={14} />
          Clone
        </Button>
        <Button variant="ghost" disabled={offline || !path} onClick={() => setDialog("init")} tip={t("이 폴더 안에 새 저장소를 만듭니다")}>
          <FolderPlus size={14} />
          {t("새 저장소")}
        </Button>
        <Button variant="ghost" onClick={onLeave} tip={t("연결을 끊고 서버를 다시 고릅니다")}>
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
                  <span className="mono">{fp.startsWith(found.root + "/") ? fp.slice(found.root.length + 1) : fp}</span>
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
                <span className="side-when">{relTime(r.at / 1000)}</span>
              </button>
            ))
          )}
        </aside>
      </div>
      {dialog === "clone" && path && (
        <CloneDialog
          sessionId={sid}
          base={path}
          onClose={() => setDialog(null)}
          onCloned={(dir) => {
            setDialog(null);
            void list(path);
            void open(dir);
          }}
        />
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

const dirName = (v: string) => (/^[\w.-]+$/.test(v) && v !== "." && v !== ".." ? null : t("쓸 수 없는 이름입니다. 영문, 숫자와 - _ . 만 됩니다."));

/** Folder name git would pick for a clone URL. */
export function cloneDirName(url: string): string {
  const last = url.trim().replace(/[/\\]+$/, "").split(/[/:\\]/).pop() ?? "";
  return last.replace(/\.git$/, "");
}

function CloneDialog({ sessionId, base, onClose, onCloned }: { sessionId: string; base: string; onClose: () => void; onCloned: (dir: string) => void }) {
  const [url, setUrl] = useState("");
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [running, setRunning] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const cid = useRef(`clone-${Date.now()}`);
  const dir = touched ? name : cloneDirName(url);
  const nameErr = dir ? dirName(dir) : null;
  useEffect(() => bridge.onProgress((p) => p.clientId === cid.current && setLine(p.line)), []);
  const submit = async () => {
    if (!url.trim() || !dir || nameErr || running) return;
    setRunning(true);
    setError(null);
    setLine(null);
    const target = base === "/" ? `/${dir}` : `${base}/${dir}`;
    try {
      await call(sessionId, { type: "clone", url: url.trim(), dir: target }, "done", cid.current);
      onCloned(target);
    } catch (e) {
      const err = toRpcError(e);
      if (err.code !== "cancelled") setError(err.message);
      setRunning(false);
    }
  };
  const cancel = () => {
    if (running) void bridge.cancel(sessionId, cid.current).catch(() => {});
    else onClose();
  };
  return (
    <Modal
      title="Clone"
      icon={<Download size={18} className="accent-ic" />}
      onClose={running ? () => {} : onClose}
      width={520}
      footer={
        <>
          <Button onClick={cancel}>{running ? t("중단") : t("취소")}</Button>
          <Button variant="primary" disabled={!url.trim() || !dir || !!nameErr || running} onClick={() => void submit()}>
            {running && <Spinner />}
            {running ? t("Clone하는 중") : "Clone"}
          </Button>
        </>
      }
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="form-field">
          <label className="field-label" htmlFor="clone-url">
            {t("저장소 주소")}
          </label>
          <input id="clone-url" className="input mono" data-autofocus value={url} disabled={running} onChange={(e) => setUrl(e.target.value)} placeholder="git@git.example.com:team/repo.git" spellCheck={false} autoComplete="off" />
        </div>
        <div className="form-field">
          <label className="field-label" htmlFor="clone-dir">
            {t("폴더 이름")}
          </label>
          <input
            id="clone-dir"
            className="input mono"
            value={dir}
            disabled={running}
            onChange={(e) => {
              setTouched(true);
              setName(e.target.value);
            }}
            spellCheck={false}
            autoComplete="off"
          />
          <p className={cx("field-hint", nameErr && "bad")}>{nameErr ?? t("{base} 안에 만듭니다.", { base })}</p>
        </div>
        <button type="submit" hidden />
      </form>
      {running && (
        <div className="clone-progress">
          <Spinner size={12} />
          <span className="mono">{line ?? t("시작하는 중")}</span>
        </div>
      )}
      {error && (
        <div className="alert error slim" role="alert">
          <CircleAlert size={15} />
          <div>
            <b>{t("Clone하지 못했습니다.")}</b>
            <span className="dim">{t("주소와 서버의 인증 설정을 확인하세요.")}</span>
            <Details text={error} />
          </div>
        </div>
      )}
    </Modal>
  );
}
