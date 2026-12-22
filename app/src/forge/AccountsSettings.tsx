// 설정 → 계정: connect and remove forge accounts. Tokens go straight to the backend, which keeps
// them in the OS credential store; this screen never shows or keeps one after submitting.
import { useEffect, useState } from "react";
import { Eye, EyeOff, KeyRound, Plus, Trash2, TriangleAlert } from "lucide-react";
import { openExternal } from "../app/AppMenu";
import { t } from "../i18n";
import { notify } from "../ui/notify";
import { Button, ConfirmDialog, Details, Modal, Spinner } from "../ui/primitives";
import { Select } from "../ui/Select";
import { forge, toForgeError, type Account, type ForgeError, type ForgeKind } from "./api";
import { accountLabel, errorLine, forgetRepos, hostOf, KIND_LABEL, seenRepos, serverUrl, tokenPageUrl, tokenScopes } from "./util";
import "./forge.css";

const PLACEHOLDER: Record<ForgeKind, string> = {
  github: "https://github.com",
  gitlab: "https://gitlab.com",
  gitea: "https://git.example.com",
};

function AddAccount({ onDone, onCancel, onOpenUrl }: { onDone: (a: Account) => void; onCancel: () => void; onOpenUrl: (url: string) => void }) {
  const [kind, setKind] = useState<ForgeKind>("github");
  const [server, setServer] = useState("");
  const [token, setToken] = useState("");
  const [hosts, setHosts] = useState("");
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ForgeError | null>(null);
  const base = serverUrl(kind, server);
  const tokenUrl = tokenPageUrl(kind, server);
  const serverBad = server.trim() !== "" && !base;
  const plainHttp = !!base && base.startsWith("http://");
  const ready = !!base && !!token.trim() && !busy;

  const submit = async () => {
    if (!ready || !base) return;
    setBusy(true);
    setError(null);
    try {
      const a = await forge.addAccount(
        kind,
        base,
        token.trim(),
        hosts.split(/[\s,]+/).filter(Boolean),
      );
      setToken("");
      onDone(a);
    } catch (e) {
      setError(toForgeError(e));
      setBusy(false);
    }
  };

  return (
    <form
      className="acct-form"
      onSubmit={(e) => {
        e.preventDefault();
        void submit();
      }}
    >
      <div className="acct-grid">
        <span className="field-label">{t("종류")}</span>
        <Select<ForgeKind>
          label={t("종류")}
          value={kind}
          options={(["github", "gitlab", "gitea"] as ForgeKind[]).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
          onChange={(k) => {
            setKind(k);
            setError(null);
          }}
        />
        <label className="field-label" htmlFor="acct-server">
          {t("서버 주소")}
        </label>
        <div>
          <input
            id="acct-server"
            className={serverBad ? "input bad" : "input"}
            value={server}
            placeholder={PLACEHOLDER[kind]}
            spellCheck={false}
            autoComplete="off"
            autoFocus
            onChange={(e) => setServer(e.target.value)}
          />
          <p className={serverBad ? "field-hint bad" : "field-hint"}>
            {serverBad ? t("https://로 시작하는 주소를 넣으세요. 내부망 서버라면 http://도 됩니다.") : kind === "gitea" ? t("직접 운영하는 서버의 주소를 넣으세요.") : t("비워 두면 {host}에 연결합니다. 직접 운영하는 서버라면 주소를 넣으세요.", { host: hostOf(PLACEHOLDER[kind]) })}
          </p>
          {plainHttp && (
            <p className="field-warn" role="note">
              <TriangleAlert size={13} />
              {t("http 주소라 토큰이 암호화되지 않은 채 내부망을 지나갑니다. 믿을 수 있는 망에서만 쓰세요.")}
            </p>
          )}
        </div>
        <label className="field-label" htmlFor="acct-token">
          {t("토큰")}
        </label>
        <div>
          <div className="input-wrap">
            <input
              id="acct-token"
              className="input mono has-eye"
              type={show ? "text" : "password"}
              value={token}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setToken(e.target.value)}
            />
            <button type="button" className="input-eye" aria-label={show ? t("토큰 가리기") : t("토큰 보기")} data-tip={show ? t("토큰 가리기") : t("토큰 보기")} onClick={() => setShow(!show)}>
              {show ? <EyeOff size={14} /> : <Eye size={14} />}
            </button>
          </div>
          <p className="field-hint">
            {t("권한 범위: {scopes}", { scopes: tokenScopes(kind) })}{" "}
            <button type="button" className="link-btn inline" disabled={!tokenUrl} onClick={() => tokenUrl && onOpenUrl(tokenUrl)}>
              {t("토큰 만들기")}
            </button>
          </p>
        </div>
        <label className="field-label" htmlFor="acct-hosts">
          {t("다른 호스트 이름 (선택)")}
        </label>
        <div>
          <input id="acct-hosts" className="input mono" value={hosts} placeholder="git-work" spellCheck={false} autoComplete="off" onChange={(e) => setHosts(e.target.value)} />
          <p className="field-hint">{t("원격 주소에 다른 호스트 이름을 쓴다면 넣으세요. ssh 설정의 Host 별칭 같은 것입니다.")}</p>
        </div>
        {error && (
          <div className="acct-err" role="alert">
            <p className="field-hint bad">{errorLine(error)}</p>
            {error.detail && <Details text={error.detail} />}
          </div>
        )}
      </div>
      <div className="acct-form-foot">
        <Button onClick={onCancel}>{t("취소")}</Button>
        <Button variant="primary" type="submit" disabled={!ready}>
          {busy && <Spinner />}
          {busy ? t("확인하는 중") : t("연결")}
        </Button>
      </div>
    </form>
  );
}

function HostsDialog({ account, onClose }: { account: Account; onClose: () => void }) {
  const [value, setValue] = useState(account.hosts.join(", "));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<ForgeError | null>(null);
  const save = async () => {
    setBusy(true);
    try {
      await forge.setAccountHosts(account.id, value.split(/[\s,]+/).filter(Boolean));
      onClose();
    } catch (e) {
      setError(toForgeError(e));
      setBusy(false);
    }
  };
  return (
    <Modal
      title={t("다른 호스트 이름")}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" disabled={busy} onClick={() => void save()}>
            {busy && <Spinner />}
            {t("저장")}
          </Button>
        </>
      }
    >
      <p className="dialog-text form-note">{t("원격 주소의 호스트가 이 이름이면 {account} 계정을 씁니다. 쉼표로 나눕니다.", { account: accountLabel(account) })}</p>
      <input className="input mono" value={value} placeholder="git-work, git.internal" spellCheck={false} data-autofocus aria-label={t("다른 호스트 이름")} onChange={(e) => setValue(e.target.value)} />
      {error && <p className="field-hint bad">{errorLine(error)}</p>}
    </Modal>
  );
}

export function AccountsSettings() {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [adding, setAdding] = useState(false);
  /** Said under the list after a token of another login took the place of the server's old account. */
  const [replaced, setReplaced] = useState<{ now: string; old: string } | null>(null);
  const [confirm, setConfirm] = useState<{ kind: "remove"; account: Account } | { kind: "url"; url: string } | { kind: "hosts"; account: Account } | null>(null);
  const reload = () =>
    void forge
      .accounts()
      .then(setAccounts)
      .catch(() => setAccounts([]));
  useEffect(reload, []);

  return (
    <>
      <p className="set-desc acct-intro">
        {t("계정을 연결하면 Pull Request와 이슈를 봅니다. 연결하기 전에는 이 기능이 네트워크를 쓰지 않습니다.")}{" "}
        {t("토큰은 운영체제의 자격 증명 저장소에만 저장합니다.")}
      </p>
      {accounts === null ? (
        <div className="acct-loading">
          <Spinner />
        </div>
      ) : (
        accounts.map((a) => {
          const repos = seenRepos(a.id);
          return (
            <div key={a.id} className="set-row acct-row">
              <KeyRound size={16} className="acct-ic" />
              <div className="set-text">
                <span className="set-label">
                  {KIND_LABEL[a.kind]} <span className="acct-login">{accountLabel(a)}</span>
                </span>
                <span className="set-desc">
                  {t("{hosts}의 저장소에 씁니다.", { hosts: [hostOf(a.baseUrl), ...a.hosts].join(", ") })}{" "}
                  {repos.length ? t("최근: {repos}", { repos: repos.slice(0, 4).join(", ") + (repos.length > 4 ? ` +${repos.length - 4}` : "") }) : t("아직 이 계정으로 연 저장소가 없습니다.")}
                </span>
              </div>
              <div className="set-ctl acct-acts">
                <Button className="sm" onClick={() => setConfirm({ kind: "hosts", account: a })}>
                  {t("호스트 이름…")}
                </Button>
                <Button className="sm" variant="ghost" tip={t("연결 끊기")} aria-label={t("연결 끊기")} onClick={() => setConfirm({ kind: "remove", account: a })}>
                  <Trash2 size={14} />
                </Button>
              </div>
            </div>
          );
        })
      )}
      {replaced && !adding && (
        <p className="set-desc acct-replaced" role="status">
          {t("이 서버에서는 {old} 대신 {now} 계정을 씁니다. 계정은 서버마다 하나만 연결합니다.", replaced)}
        </p>
      )}
      {adding ? (
        <div className="set-row acct-add">
          <AddAccount
            onDone={(a) => {
              setAdding(false);
              const old = accounts?.find((x) => x.id === a.id && x.login !== a.login);
              setReplaced(old ? { now: accountLabel(a), old: accountLabel(old) } : null);
              // Those repositories were the old login's.
              if (old) forgetRepos(a.id);
              reload();
              notify(t("{account} 계정을 연결했습니다", { account: accountLabel(a) }));
            }}
            onCancel={() => setAdding(false)}
            onOpenUrl={(url) => setConfirm({ kind: "url", url })}
          />
        </div>
      ) : (
        <div className="set-row acct-add-row">
          <Button onClick={() => setAdding(true)}>
            <Plus size={13} />
            {t("계정 연결")}
          </Button>
        </div>
      )}
      {confirm?.kind === "remove" && (
        <ConfirmDialog
          title={t("계정 연결 끊기")}
          danger
          confirmLabel={t("연결 끊기")}
          message={t("{account} 계정을 지우고 저장한 토큰도 지웁니다. 서버에 있는 토큰은 그대로이니 필요 없으면 서버에서 지우세요.", { account: accountLabel(confirm.account) })}
          onConfirm={() =>
            void forge
              .removeAccount(confirm.account.id)
              .then(() => {
                forgetRepos(confirm.account.id);
                setReplaced(null);
                reload();
              })
              .catch((e) => notify(errorLine(toForgeError(e)), "error"))
          }
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm?.kind === "url" && (
        <ConfirmDialog
          title={t("브라우저에서 열기")}
          message={t("기본 브라우저로 {url:을} 엽니다.", { url: confirm.url })}
          confirmLabel={t("열기")}
          onConfirm={() => void openExternal(confirm.url).catch(() => notify(t("브라우저를 열지 못했습니다"), "error"))}
          onClose={() => setConfirm(null)}
        />
      )}
      {confirm?.kind === "hosts" && (
        <HostsDialog
          account={confirm.account}
          onClose={() => {
            setConfirm(null);
            reload();
          }}
        />
      )}
    </>
  );
}
