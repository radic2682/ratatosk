import { useState } from "react";
import { Eye, EyeOff, KeyRound, ShieldAlert, Smartphone } from "lucide-react";
import { isLocalTarget, type PromptPayload } from "../bridge";
import { t } from "../i18n";
import { Button, Details, Modal } from "../ui/primitives";

/** Where the question comes from: the server's name, or this computer (git's own ssh). */
function place(target: string): string {
  return isLocalTarget(target) ? t("이 컴퓨터") : target;
}

function title(kind: PromptPayload["kind"]): string {
  switch (kind) {
    case "password":
      return t("비밀번호");
    case "otp":
      return t("인증 코드");
    case "hostKey":
      return t("처음 보는 서버");
    case "passphrase":
      return t("키 암호");
    case "notice":
      return t("서버 안내");
    default:
      return t("ssh 질문");
  }
}

function hint(kind: PromptPayload["kind"]): string | null {
  if (kind === "otp") return t("인증 앱에 뜬 코드를 입력하세요.");
  if (kind === "passphrase") return t("개인 키를 여는 암호입니다.");
  return null;
}

/** Pulls the "SHA256:..." fingerprint out of OpenSSH's host key text. */
export function fingerprint(text: string): string | null {
  return /(SHA256:[A-Za-z0-9+/=]+|MD5:[0-9a-f:]+)/.exec(text)?.[1] ?? null;
}

/** What to say when ssh asks the same question again right after an answer. */
function retryText(kind: PromptPayload["kind"]): string {
  if (kind === "otp") return t("코드가 맞지 않습니다. 새 코드를 입력하세요.");
  if (kind === "passphrase") return t("키 암호가 맞지 않습니다. 다시 입력하세요.");
  if (kind === "password") return t("비밀번호가 맞지 않습니다. 다시 입력하세요.");
  return t("서버가 다시 묻습니다. 앞의 답이 맞지 않았을 수 있습니다.");
}

export function PromptDialog({ prompt, retry = false, onAnswer }: { prompt: PromptPayload; retry?: boolean; onAnswer: (answer: string | null) => void }) {
  const [value, setValue] = useState("");
  const [reveal, setReveal] = useState(false);
  const cancel = () => onAnswer(null);
  const icon =
    prompt.kind === "hostKey" ? <ShieldAlert size={18} className="warn-ic" /> : prompt.kind === "otp" ? <Smartphone size={18} className="accent-ic" /> : <KeyRound size={18} className="accent-ic" />;

  if (prompt.kind === "hostKey") {
    const fp = fingerprint(prompt.text);
    // ssh writes "name (address)"; when both are the same (an IP, or "[ip]:port"), show it once.
    const named = /host '([^']+)'/.exec(prompt.text)?.[1];
    const pair = named && /^(.+) \((.+)\)$/.exec(named);
    const host = (pair && pair[1] === pair[2] ? pair[1] : named) ?? place(prompt.sessionTarget);
    return (
      <Modal
        title={title("hostKey")}
        icon={icon}
        onClose={cancel}
        width={480}
        footer={
          <>
            <Button onClick={cancel} data-autofocus>
              {t("취소")}
            </Button>
            <Button variant="primary" onClick={() => onAnswer("yes")}>
              {t("연결")}
            </Button>
          </>
        }
      >
        <p className="dialog-text">{t("{host:의} 키를 아직 모릅니다. 지문이 서버 관리자가 알려 준 값과 같을 때만 연결하세요.", { host })}</p>
        {fp && (
          <div className="fpr">
            <span className="fp-label">{t("키 지문")}</span>
            <code className="selectable">{fp}</code>
          </div>
        )}
        <Details text={prompt.text} />
      </Modal>
    );
  }

  // A notice has nothing to type (the old text box kept 확인 disabled, so it could only be
  // cancelled); a yes/no question gets two buttons instead of a box that wants "yes" typed.
  if (prompt.kind === "notice" || prompt.kind === "confirm") {
    const notice = prompt.kind === "notice";
    return (
      <Modal
        title={title(prompt.kind)}
        icon={icon}
        onClose={cancel}
        footer={
          notice ? (
            <Button variant="primary" onClick={cancel} data-autofocus>
              {t("확인")}
            </Button>
          ) : (
            <>
              <Button onClick={cancel} data-autofocus>
                {t("취소")}
              </Button>
              <Button variant="primary" onClick={() => onAnswer("yes")}>
                {t("계속")}
              </Button>
            </>
          )
        }
      >
        <p className="dialog-sub">{place(prompt.sessionTarget)}</p>
        <pre className="prompt-notice selectable">{prompt.text.trim()}</pre>
      </Modal>
    );
  }

  const submit = () => onAnswer(value);
  const otp = prompt.kind === "otp";
  const h = hint(prompt.kind);
  return (
    <Modal
      title={title(prompt.kind)}
      icon={icon}
      onClose={cancel}
      footer={
        <>
          <Button onClick={cancel}>{t("취소")}</Button>
          <Button variant="primary" onClick={submit} disabled={!value}>
            {t("확인")}
          </Button>
        </>
      }
    >
      <p className="dialog-sub">{place(prompt.sessionTarget)}</p>
      {retry && (
        <p className="prompt-retry" role="alert">
          {retryText(prompt.kind)}
        </p>
      )}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (value) submit();
        }}
      >
        <label className="field-label" htmlFor="prompt-input">
          {prompt.text.trim()}
        </label>
        <div className="input-wrap">
          <input
            id="prompt-input"
            className={otp ? "input otp has-eye" : "input has-eye"}
            type={prompt.secret && !reveal ? "password" : "text"}
            inputMode={otp ? "numeric" : undefined}
            autoComplete={otp ? "one-time-code" : "off"}
            maxLength={otp ? 8 : undefined}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            data-autofocus
            spellCheck={false}
          />
          {prompt.secret && (
            <button type="button" className="input-eye" aria-label={reveal ? t("가리기") : t("보기")} data-tip={reveal ? t("가리기") : t("보기")} onClick={() => setReveal(!reveal)}>
              {reveal ? <EyeOff size={15} /> : <Eye size={15} />}
            </button>
          )}
        </div>
        {h && <p className="field-hint">{h}</p>}
      </form>
    </Modal>
  );
}
