// Clone a repository onto the server, with streamed progress (lazy chunk).
import { useEffect, useRef, useState } from "react";
import { CircleAlert, Download } from "lucide-react";
import { bridge, call, toRpcError } from "../bridge";
import { t } from "../i18n";
import { Button, Details, Modal, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { joinPath } from "../core/paths";
import { cloneDirName, dirName } from "./RepoPicker";

export function CloneDialog({ sessionId, base, onClose, onCloned }: { sessionId: string; base: string; onClose: () => void; onCloned: (dir: string) => void }) {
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
