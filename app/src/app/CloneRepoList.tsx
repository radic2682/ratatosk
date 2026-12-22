// "내 저장소": the repositories of the connected forge accounts, to pick one. Used in the Clone dialog
// and on the connect screen (`compact`).
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { BookMarked, Download, RefreshCw, Search } from "lucide-react";
import { t } from "../i18n";
import { agoTime } from "../core/time";
import { moveActive, repoForUrl, visibleRepos } from "../core/cloneRepos";
import { forge, onAccountsChanged, toForgeError, type Account, type ForgeError, type ForgeRepo } from "../forge/api";
import { accountLabel, errorLine, KIND_LABEL } from "../forge/util";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";

/** Connected forge accounts (a local file, no network), read again when one is added or removed. null until read. */
export function useConnectedAccounts(): Account[] | null {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  useEffect(() => {
    const read = () =>
      void forge
        .accounts()
        .then(setAccounts)
        .catch(() => setAccounts([]));
    read();
    return onAccountsChanged(read);
  }, []);
  return accounts;
}

type Load = { state: "loading" } | { state: "ready"; repos: ForgeRepo[] } | { state: "error"; error: ForgeError };

export function CloneRepoList({
  accounts,
  url = "",
  disabled,
  compact,
  onPick,
  onClone,
}: {
  accounts: Account[];
  /** The address filled in so far: its repository is marked. */
  url?: string;
  disabled: boolean;
  /** The connect screen's smaller list. */
  compact?: boolean;
  /** A click or Enter on a row. */
  onPick: (repo: ForgeRepo, accountId: string) => void;
  /** When given, each row also has a Clone button (Shift+Enter from the search box); the click then means "open", not "clone". */
  onClone?: (repo: ForgeRepo, accountId: string) => void;
}) {
  const [accountId, setAccountId] = useState(accounts[0].id);
  const [loads, setLoads] = useState<Record<string, Load>>({});
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const listId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  const account = accounts.find((a) => a.id === accountId) ?? accounts[0];

  /** Bumped when an account changes, so an answer to the old token is dropped. */
  const gen = useRef(0);
  const load = (id: string, refresh: boolean) => {
    const g = gen.current;
    const put = (l: Load) => g === gen.current && setLoads((m) => ({ ...m, [id]: l }));
    put({ state: "loading" });
    forge
      .listRepos(id, refresh)
      .then((repos) => put({ state: "ready", repos }))
      .catch((e) => put({ state: "error", error: toForgeError(e) }));
  };

  // A renewed token keeps the account's id but may see other repositories (or belong to someone else).
  useEffect(
    () =>
      onAccountsChanged(() => {
        gen.current++;
        setLoads({});
      }),
    [],
  );
  // An account is read the first time it is shown; later visits reuse what was read.
  useEffect(() => {
    if (!loads[account.id]) load(account.id, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.id, loads]);

  const cur = loads[account.id];
  const repos = useMemo(() => (cur?.state === "ready" ? cur.repos : []), [cur]);
  const shown = useMemo(() => visibleRepos(repos, query), [repos, query]);
  const selected = repoForUrl(repos, url);

  useEffect(() => setActive(shown.length ? 0 : -1), [shown]);
  // Only keyboard moves scroll the row into view: scrolling on hover would move another row
  // under the pointer and keep the list sliding.
  const byKey = useRef(false);
  useEffect(() => {
    if (!byKey.current) return;
    byKey.current = false;
    if (active >= 0) listRef.current?.querySelector<HTMLElement>(`[data-i="${active}"]`)?.scrollIntoView?.({ block: "nearest" });
  }, [active]);

  const onKey = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      byKey.current = true;
      setActive((i) => moveActive(i, e.key === "ArrowDown" ? 1 : -1, shown.length));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (disabled || !shown[active]) return;
      if (e.shiftKey && onClone) onClone(shown[active], account.id);
      else onPick(shown[active], account.id);
    }
  };

  const switchTo = (id: string) => {
    setAccountId(id);
    setQuery("");
  };

  return (
    <section className={cx("clone-repos", compact ? "compact" : "form-field")} aria-label={t("내 저장소")}>
      <div className="clone-repos-head">
        {compact ? <h3>{t("내 저장소")}</h3> : <span className="field-label">{t("내 저장소")}</span>}
        {accounts.length > 1 && (
          <div className="seg clone-accts" role="radiogroup" aria-label={t("계정")}>
            {accounts.map((a) => {
              return (
                <button key={a.id} type="button" role="radio" aria-checked={a.id === account.id} data-tip={KIND_LABEL[a.kind]} className={cx("seg-b", a.id === account.id && "on")} disabled={disabled} onClick={() => switchTo(a.id)}>
                  <span className="clone-acct-name">{accountLabel(a)}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
      {onClone && <p className="clone-repos-hint">{t("저장소를 누르면 읽기 전용으로 엽니다.")}</p>}
      <div className="clone-repos-bar">
        <div className="clone-search">
          <Search size={13} aria-hidden="true" />
          <input
            className="input"
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={active >= 0 ? `${listId}-${active}` : undefined}
            aria-label={t("저장소 검색")}
            placeholder={t("저장소 검색")}
            value={query}
            disabled={disabled}
            spellCheck={false}
            autoComplete="off"
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKey}
          />
        </div>
        <IconButton tip={t("새로 고침")} disabled={disabled || cur?.state === "loading"} onClick={() => load(account.id, true)}>
          <RefreshCw size={14} />
        </IconButton>
      </div>
      <div className="clone-repos-list" id={listId} role="listbox" aria-label={t("내 저장소")} aria-busy={!cur || cur.state === "loading"} ref={listRef}>
        {!cur || cur.state === "loading" ? (
          <div className="clone-repos-note">
            <Spinner size={14} />
          </div>
        ) : cur.state === "error" ? (
          <div className="clone-repos-note" role="alert">
            <span>{errorLine(cur.error)}</span>
            {cur.error.detail && <Details text={cur.error.detail} />}
            <Button className="sm" onClick={() => load(account.id, true)}>
              {t("다시 시도")}
            </Button>
          </div>
        ) : shown.length === 0 ? (
          <div className="clone-repos-note">{repos.length ? t("일치하는 저장소가 없습니다") : t("저장소가 없습니다")}</div>
        ) : (
          shown.map((r, i) => (
            <div
              key={r.fullName}
              id={`${listId}-${i}`}
              data-i={i}
              role="option"
              aria-selected={selected?.fullName === r.fullName}
              aria-disabled={disabled}
              data-tip={r.description ?? undefined}
              className={cx("clone-repo", i === active && "act", selected?.fullName === r.fullName && "sel", r.archived && "archived", onClone && "has-act")}
              onMouseMove={() => i !== active && setActive(i)}
              onClick={() => !disabled && onPick(r, account.id)}
            >
              <BookMarked size={14} />
              <span className="clone-repo-name mono">{r.fullName}</span>
              {r.private && <span className="chip">{t("비공개")}</span>}
              {r.fork && <span className="chip">{t("포크")}</span>}
              {r.archived && <span className="chip">{t("보관됨")}</span>}
              <span className="clone-repo-when">{Number.isFinite(Date.parse(r.updatedAt)) ? agoTime(Date.parse(r.updatedAt) / 1000) : ""}</span>
              {onClone && (
                <button
                  type="button"
                  className="clone-repo-act"
                  tabIndex={-1}
                  disabled={disabled}
                  aria-label={t("{name:을} Clone", { name: r.fullName })}
                  data-tip={t("Clone")}
                  data-tip-kbd="Shift Enter"
                  onClick={(e) => {
                    e.stopPropagation();
                    onClone(r, account.id);
                  }}
                >
                  <Download size={13} />
                  <span>Clone</span>
                </button>
              )}
            </div>
          ))
        )}
      </div>
    </section>
  );
}
