// Clone a repository onto the server, with streamed progress (lazy chunk).
import { useEffect, useRef, useState } from "react";
import { CircleAlert, Download } from "lucide-react";
import { bridge, call, toRpcError } from "../bridge";
import { t } from "../i18n";
import { Button, Details, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { joinPath } from "../core/paths";
import { readJson, writeJson } from "../core/storage";
import { asProto, CLONE_PROTO_KEY, repoForUrl, repoUrl, type CloneProto } from "../core/cloneRepos";
import type { ForgeRepo } from "../forge/api";
import { openSettings } from "./appEvents";
import { CloneRepoList, useConnectedAccounts } from "./CloneRepoList";
import { classifyCloneError } from "../core/cloneError";
import { cloneDirName, dirName } from "./RepoPicker";

export function CloneDialog({ sessionId, base, initialRepo, onClose, onCloned }: { sessionId: string; base: string; /** A repository chosen before the dialog opened (connect screen): fills the address. */ initialRepo?: ForgeRepo; onClose: () => void; onCloned: (dir: string) => void }) {
  const [proto, setProto] = useState<CloneProto>(() => asProto(readJson<unknown>(CLONE_PROTO_KEY, "ssh")));
  const [url, setUrl] = useState(() => (initialRepo ? repoUrl(initialRepo, proto) : ""));
  const [name, setName] = useState("");
  const [touched, setTouched] = useState(false);
  const [running, setRunning] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [listed, setListed] = useState<ForgeRepo[]>(() => (initialRepo ? [initialRepo] : []));
  const cid = useRef(`clone-${Date.now()}`);
  const dir = touched ? name : cloneDirName(url);
  const nameErr = dir ? dirName(dir) : null;
  const accounts = useConnectedAccounts();
  const hasAccounts = !!accounts?.length;
  const pick = (r: ForgeRepo) => {
    setListed((l) => (l.some((x) => x.fullName === r.fullName) ? l : [...l, r]));
    setUrl(repoUrl(r, proto));
    setTouched(false);
  };
  const chooseProto = (p: CloneProto) => {
    setProto(p);
    writeJson(CLONE_PROTO_KEY, p);
    // A filled-in repository follows the switch; a typed address is left alone.
    const r = repoForUrl(listed, url);
    if (r) setUrl(repoUrl(r, p));
  };
  useEffect(() => bridge.onProgress((p) => p.clientId === cid.current && setLine(p.line)), []);
  const submit = async () => {
    if (!url.trim() || !dir || nameErr || running) return;
    setRunning(true);
    setError(null);
    setLine(null);
    const target = joinPath(base, dir);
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
  const kind = error ? classifyCloneError(error) : null;
  const hint = kind === "checkout" ? t("받아 왔지만 파일을 꺼내지 못했습니다. 이 컴퓨터에서 쓸 수 없는 파일 이름이 있을 수 있습니다.") : kind === "auth" ? t("주소와 서버의 인증 설정을 확인하세요.") : null;
  return (
    <Modal
      title="Clone"
      icon={<Download size={18} className="accent-ic" />}
      onClose={running ? () => {} : onClose}
      width={hasAccounts ? 600 : 520}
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
      {accounts && hasAccounts && <CloneRepoList key={accounts.map((a) => a.id).join()} accounts={accounts} url={url} disabled={running} onPick={pick} />}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="form-field">
          <div className="clone-url-head">
            <label className="field-label" htmlFor="clone-url">
              {t("저장소 주소")}
            </label>
            {hasAccounts && (
              <div className="seg clone-proto" role="radiogroup" aria-label={t("목록에서 고를 때 쓸 주소")}>
                {(["ssh", "https"] as CloneProto[]).map((p) => (
                  <button key={p} type="button" role="radio" aria-checked={proto === p} className={cx("seg-b", proto === p && "on")} disabled={running} onClick={() => chooseProto(p)}>
                    {p}
                  </button>
                ))}
              </div>
            )}
          </div>
          <input id="clone-url" className="input mono" data-autofocus value={url} disabled={running} onChange={(e) => setUrl(e.target.value)} placeholder="git@git.example.com:team/repo.git" spellCheck={false} autoComplete="off" />
          {accounts && !hasAccounts && (
            <p className="field-hint clone-connect">
              {t("GitHub, GitLab, Forgejo 계정을 연결하면 저장소를 골라서 Clone할 수 있습니다.")}{" "}
              <button type="button" className="link-btn inline" disabled={running} onClick={() => openSettings("accounts")}>
                {t("계정 연결")}
              </button>
            </p>
          )}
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
            {hint && <span className="dim">{hint}</span>}
            <Details text={error} />
          </div>
        </div>
      )}
    </Modal>
  );
}
