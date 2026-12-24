// The "코드" scope of commit search: find commits whose diff adds or removes a text (SearchCode).
// It can take long, so it runs on Enter (not while typing), can be cancelled, and runs only while
// the search menu is open.
import { useEffect, useRef, useState } from "react";
import { t } from "../i18n";
import type { CodeHit, RpcError } from "../protocol";
import { readJson, writeJson } from "../core/storage";
import { relTime } from "../core/time";
import { Button, Checkbox, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";

export type SearchScope = "text" | "code";

export interface CodeQuery {
  query: string;
  regex: boolean;
  ignoreCase: boolean;
  path: string | null;
  allRefs: boolean;
}

export interface CodeResult {
  hits: CodeHit[];
  truncated: boolean;
  timedOut: boolean;
  /** Absent from a server that does not know `allRefs`. */
  allRefs?: boolean;
}

export interface CodeSearchApi {
  search: (q: CodeQuery, clientId: string) => Promise<CodeResult>;
  cancel: (clientId: string) => void;
  onJump: (sha: string) => void;
}

/** The last scope and switches, per machine. */
const KEY = "ratatosk.search";
interface Saved {
  scope: SearchScope;
  regex: boolean;
  ignoreCase: boolean;
  allRefs: boolean;
}

function saved(): Saved {
  const o = readJson<Partial<Saved> | null>(KEY, null);
  return { scope: o?.scope === "code" ? "code" : "text", regex: o?.regex === true, ignoreCase: o?.ignoreCase === true, allRefs: o?.allRefs === true };
}

type State = { phase: "idle" } | { phase: "running" } | { phase: "done"; result: CodeResult } | { phase: "error"; message: string };

function errorText(e: RpcError): string {
  // A server from before SearchCode cannot read the request.
  if (e.code === "badRequest" && e.message.startsWith("cannot decode request")) return t("서버의 Ratatosk가 오래되어 코드 검색을 할 수 없습니다. 서버의 Ratatosk를 업데이트하세요.");
  if (e.code === "gitFailed" && e.message.includes("invalid regex")) return t("정규식이 올바르지 않습니다");
  return `${t("검색하지 못했습니다")}\n${e.message.split("\n")[0]}`;
}

let runs = 0;

/**
 * State of the code scope. `q` is the search field's text, `open` whether the menu shows,
 * `repo` identifies the repository the results belong to.
 */
export function useCodeSearch(api: CodeSearchApi | undefined, q: string, open: boolean, repo: string, initial?: SearchScope) {
  const [opts, setOpts] = useState<Saved>(() => ({ ...saved(), ...(initial ? { scope: initial } : {}) }));
  const [path, setPath] = useState("");
  const [state, setState] = useState<State>({ phase: "idle" });
  const [cur, setCur] = useState(0);
  const running = useRef<string | null>(null);
  const apiRef = useRef(api);
  apiRef.current = api;
  const scope: SearchScope = api ? opts.scope : "text";

  const change = (patch: Partial<Saved>) => {
    const next = { ...opts, ...patch };
    setOpts(next);
    writeJson(KEY, next);
  };

  const stop = () => {
    const id = running.current;
    if (!id) return;
    running.current = null;
    apiRef.current?.cancel(id);
    setState({ phase: "idle" });
  };

  // Results belong to exactly this query; another one starts over.
  useEffect(() => {
    stop();
    setState({ phase: "idle" });
    setCur(0);
  }, [q, path, opts.regex, opts.ignoreCase, opts.allRefs, scope, repo]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!open) stop();
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => stop(), []); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async () => {
    const query = q.trim() ? q : "";
    if (!api || !query || running.current) return;
    const id = `code-search-${++runs}`;
    running.current = id;
    setState({ phase: "running" });
    setCur(0);
    let next: State;
    try {
      const result = await api.search({ query, regex: opts.regex, ignoreCase: opts.ignoreCase, path: path.trim() || null, allRefs: opts.allRefs }, id);
      next = { phase: "done", result };
    } catch (e) {
      next = (e as RpcError).code === "cancelled" ? { phase: "idle" } : { phase: "error", message: errorText(e as RpcError) };
    }
    if (running.current !== id) return;
    running.current = null;
    setState(next);
  };

  const hits = state.phase === "done" ? state.result.hits : [];
  const pick = (i: number): boolean => {
    const hit = hits[i];
    if (!hit) return false;
    api?.onJump(hit.sha);
    return true;
  };

  return {
    available: !!api,
    scope,
    setScope: (s: SearchScope) => change({ scope: s }),
    regex: opts.regex,
    ignoreCase: opts.ignoreCase,
    allRefs: opts.allRefs,
    change,
    path,
    setPath,
    state,
    run,
    stop,
    hits,
    cur,
    setCur,
    pick,
    move: (d: number) => setCur((c) => Math.max(0, Math.min(hits.length - 1, c + d))),
  };
}

export type CodeSearch = ReturnType<typeof useCodeSearch>;

const SCOPES: { id: SearchScope; label: () => string }[] = [
  { id: "text", label: () => t("메시지 · 작성자 · SHA") },
  { id: "code", label: () => t("코드") },
];

export function ScopeSwitch({ code }: { code: CodeSearch }) {
  return (
    <div className="seg search-scope" role="radiogroup" aria-label={t("검색 범위")}>
      {SCOPES.map((s) => (
        <button key={s.id} type="button" role="radio" aria-checked={code.scope === s.id} className={cx("seg-b", code.scope === s.id && "on")} onClick={() => code.setScope(s.id)}>
          {s.label()}
        </button>
      ))}
    </div>
  );
}

/** Options, progress and results of the code scope, inside the search menu. */
export function CodeSearchPane({ code, q, onKey, onPick }: { code: CodeSearch; q: string; onKey: (e: React.KeyboardEvent) => void; onPick: (i: number) => void }) {
  const { state } = code;
  const running = state.phase === "running";
  return (
    <>
      <input
        className="input sm cs-path"
        value={code.path}
        onChange={(e) => code.setPath(e.target.value)}
        onKeyDown={onKey}
        placeholder={t("경로 (비우면 전체)")}
        aria-label={t("경로")}
        spellCheck={false}
      />
      <div className="cs-opts">
        <Checkbox checked={code.allRefs} onChange={(allRefs) => code.change({ allRefs })} label={t("모든 브랜치")} />
        <Checkbox checked={code.regex} onChange={(regex) => code.change({ regex })} label={t("정규식")} />
        <Checkbox checked={code.ignoreCase} onChange={(ignoreCase) => code.change({ ignoreCase })} label={t("대소문자 무시")} />
        {running ? (
          <Button onClick={code.stop}>
            {t("취소")}
          </Button>
        ) : (
          <Button variant="primary" disabled={!q.trim()} onClick={() => void code.run()}>
            {t("찾기")}
          </Button>
        )}
      </div>
      <Results code={code} q={q} onPick={onPick} />
    </>
  );
}

function Results({ code, q, onPick }: { code: CodeSearch; q: string; onPick: (i: number) => void }) {
  const { state } = code;
  if (state.phase === "running")
    return (
      <div className="menu-empty" role="status">
        <Spinner /> {t("찾는 중")}
      </div>
    );
  if (state.phase === "error") return <div className="menu-empty cs-error" role="alert">{state.message}</div>;
  if (state.phase === "idle")
    return <div className="menu-empty">{!q.trim() ? t("찾을 코드를 입력하세요") : code.regex ? t("Enter를 누르면 바뀐 줄이 정규식에 맞는 커밋을 찾습니다") : t("Enter를 누르면 이 코드를 더하거나 뺀 커밋을 찾습니다")}</div>;
  const { hits, truncated, timedOut } = state.result;
  const slow = <div className="cs-note">{t("시간이 오래 걸려 여기까지만 찾았습니다. 경로를 정하면 더 빨라집니다.")}</div>;
  // An older server ignores the option and searches the graph's branches only.
  const narrow = code.allRefs && !state.result.allRefs && <div className="cs-note">{t("서버의 Ratatosk가 오래되어 그래프에 보이는 브랜치만 찾았습니다.")}</div>;
  if (!hits.length)
    return (
      <>
        {narrow}
        {timedOut ? slow : <div className="menu-empty">{t("맞는 커밋이 없습니다")}</div>}
      </>
    );
  return (
    <>
      <div className="menu-h">
        {t("결과")} <span className="menu-h-n">{truncated && !timedOut ? t("더 있음 (처음 {n}개)", { n: hits.length }) : t("{n}개", { n: hits.length })}</span>
      </div>
      {narrow}
      {timedOut && slow}
      <div className="menu-scroll" role="listbox" aria-label={t("결과")}>
        {hits.map((h, i) => (
          <button
            key={h.sha}
            ref={i === code.cur ? (el) => el?.scrollIntoView({ block: "nearest" }) : undefined}
            type="button"
            role="option"
            aria-selected={i === code.cur}
            className={cx("hit", i === code.cur && "on")}
            onMouseMove={() => code.setCur(i)}
            onClick={() => onPick(i)}
          >
            <span className="hit-msg">{h.summary}</span>
            <span className="hit-meta">
              {h.author} · {relTime(h.time)} · <span className="mono">{h.sha.slice(0, 7)}</span>
            </span>
          </button>
        ))}
      </div>
    </>
  );
}
