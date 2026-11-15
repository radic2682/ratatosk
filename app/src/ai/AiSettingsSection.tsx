// 설정 → AI: provider, endpoint, model, key, a connection test and "보내기 전에 항상 확인".
// Off by default. The key goes straight to the backend (OS credential store); this screen never
// shows a stored key or keeps one after saving.
import { useEffect, useState, type ReactNode } from "react";
import { CircleCheck, Eye, EyeOff, TriangleAlert } from "lucide-react";
import { t } from "../i18n";
import { notify } from "../ui/notify";
import { Button, Details, Spinner, Switch } from "../ui/primitives";
import { Select } from "../ui/Select";
import { plainHttpAllowed } from "../forge/util";
import { ai, endpointHost, toAiError, type AiError, type AiSettings, type Provider } from "./api";
import "./ai.css";

function Row({ label, desc, htmlFor, children, wide }: { label: string; desc?: ReactNode; htmlFor?: string; children: ReactNode; wide?: boolean }) {
  return (
    <div className={wide ? "set-row ai-row wide" : "set-row ai-row"}>
      <div className="set-text">
        {htmlFor ? (
          <label className="set-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="set-label">{label}</span>
        )}
        {desc && <span className="set-desc">{desc}</span>}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

const MODEL_HINT = (): Record<string, string> => ({
  "claude-haiku-5-5": t("빠르고 저렴합니다. 기본값입니다."),
  "claude-sonnet-5-5": t("더 꼼꼼하고 조금 느립니다."),
  "claude-opus-5-5": t("가장 꼼꼼하고 가장 비쌉니다."),
});

/** http to a host that isn't loopback: the key and the diff cross the LAN unencrypted. */
export function plainHttpWarning(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    return u.protocol === "http:" && !/^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/i.test(u.hostname) && !u.hostname.endsWith(".localhost");
  } catch {
    return false;
  }
}

/** The address as the backend will accept it (same rule): https, or http on local/private hosts. */
export function endpointOk(provider: Provider, input: string): boolean {
  const s = input.trim();
  if (!s) return provider === "anthropic";
  try {
    const u = new URL(s.includes("://") ? s : `https://${s}`);
    if (u.username || u.password || u.search || u.hash) return false;
    return u.protocol === "https:" || (u.protocol === "http:" && plainHttpAllowed(u.hostname));
  } catch {
    return false;
  }
}

export function AiSettingsSection() {
  const [s, setS] = useState<AiSettings | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [model, setModel] = useState("");
  const [key, setKey] = useState("");
  const [show, setShow] = useState(false);
  const [editKey, setEditKey] = useState(false);
  const [error, setError] = useState<AiError | null>(null);
  const [test, setTest] = useState<{ busy: boolean; ok?: string; error?: AiError } | null>(null);

  const apply = (v: AiSettings) => {
    setS(v);
    setEndpoint(v.baseUrl);
    setModel(v.provider === "openai" ? v.model : "");
  };
  useEffect(() => {
    // The local settings file; no network.
    ai.settings()
      .then(apply)
      .catch((e) => setError(toAiError(e)));
  }, []);

  if (!s) {
    return (
      <div className="acct-loading">
        <Spinner />
      </div>
    );
  }

  const save = async (p: Partial<{ provider: Provider; model: string; baseUrl: string; confirm: boolean }>) => {
    setError(null);
    setTest(null);
    const provider = p.provider ?? s.provider;
    const next = {
      provider,
      model: p.model ?? (p.provider && p.provider !== s.provider ? "" : s.model),
      baseUrl: p.baseUrl ?? (p.provider && p.provider !== s.provider ? "" : s.baseUrl),
      confirm: p.confirm ?? s.confirm,
    };
    try {
      apply(await ai.save(next.provider, next.model, next.baseUrl, next.confirm));
    } catch (e) {
      setError(toAiError(e));
    }
  };

  const saveKey = async (value: string) => {
    setError(null);
    setTest(null);
    try {
      const v = await ai.setKey(value);
      setS(v);
      setKey("");
      setEditKey(false);
      setShow(false);
      notify(value ? t("키를 저장했습니다") : t("키를 지웠습니다"));
    } catch (e) {
      setError(toAiError(e));
    }
  };

  const runTest = async () => {
    setTest({ busy: true });
    try {
      setTest({ busy: false, ok: await ai.test() });
    } catch (e) {
      setTest({ busy: false, error: toAiError(e) });
    }
  };

  const provider = s.provider;
  const epBad = endpoint.trim() !== "" && !endpointOk(provider, endpoint);
  const warn = provider !== "none" && !epBad && s.endpoint && plainHttpWarning(s.endpoint);
  const keyOptional = provider === "openai";
  const showKeyInput = !s.hasKey || editKey;

  return (
    <>
      <p className="set-desc acct-intro">
        {t("스테이징한 변경으로 커밋 메시지 초안을 만듭니다. 켜기 전에는 이 기능이 네트워크를 쓰지 않고, 메시지 만들기를 누를 때만 보냅니다.")}{" "}
        {t("키는 운영체제의 자격 증명 저장소에만 저장합니다.")}
      </p>
      <Row label={t("제공자")} desc={provider === "openai" ? t("Ollama, LM Studio, vLLM처럼 OpenAI 방식으로 답하는 서버입니다. 내부망이나 이 PC의 모델도 됩니다.") : undefined}>
        <Select<Provider>
          label={t("제공자")}
          value={provider}
          options={[
            { value: "none", label: t("끄기") },
            { value: "anthropic", label: "Anthropic" },
            { value: "openai", label: t("OpenAI 호환 서버") },
          ]}
          onChange={(p) => void save({ provider: p })}
        />
      </Row>
      {provider !== "none" && (
        <>
          <Row
            label={t("엔드포인트")}
            htmlFor="ai-endpoint"
            wide
            desc={provider === "anthropic" ? t("비워 두면 api.anthropic.com에 보냅니다.") : t("예: Ollama는 http://localhost:11434/v1, LM Studio는 http://localhost:1234/v1입니다.")}
          >
            <div className="ai-field">
              <input
                id="ai-endpoint"
                className={epBad ? "input bad" : "input"}
                value={endpoint}
                placeholder={provider === "anthropic" ? "https://api.anthropic.com" : "http://localhost:11434/v1"}
                spellCheck={false}
                autoComplete="off"
                onChange={(e) => setEndpoint(e.target.value)}
                onBlur={() => endpoint !== s.baseUrl && !epBad && void save({ baseUrl: endpoint })}
                onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && endpoint !== s.baseUrl && !epBad && void save({ baseUrl: endpoint })}
              />
              {epBad && <p className="field-hint bad">{t("https://로 시작하는 주소를 넣으세요. 내부망 서버라면 http://도 됩니다.")}</p>}
              {warn && (
                <p className="field-warn" role="note">
                  <TriangleAlert size={13} />
                  {t("http 주소라 키와 변경 내용이 암호화되지 않은 채 내부망을 지나갑니다. 믿을 수 있는 망에서만 쓰세요.")}
                </p>
              )}
            </div>
          </Row>
          <Row label={t("모델")} htmlFor={provider === "openai" ? "ai-model" : undefined} wide={provider === "openai"} desc={provider === "anthropic" ? MODEL_HINT()[s.model] : t("서버에 있는 모델 이름을 넣으세요.")}>
            {provider === "anthropic" ? (
              <Select label={t("모델")} value={s.model || s.defaultModel} options={s.models.map((m) => ({ value: m, label: m, hint: MODEL_HINT()[m] }))} onChange={(m) => void save({ model: m })} />
            ) : (
              <div className="ai-field">
                <input
                  id="ai-model"
                  className="input mono"
                  value={model}
                  placeholder="llama3.2"
                  spellCheck={false}
                  autoComplete="off"
                  onChange={(e) => setModel(e.target.value)}
                  onBlur={() => model !== s.model && void save({ model })}
                  onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && model !== s.model && void save({ model })}
                />
              </div>
            )}
          </Row>
          <Row label={keyOptional ? t("API 키 (선택)") : t("API 키")} htmlFor={showKeyInput ? "ai-key" : undefined} wide desc={keyOptional ? t("이 PC나 내부망의 서버는 키가 없어도 됩니다.") : t("{host}에만 보냅니다. 주소를 바꾸면 다시 넣어야 합니다.", { host: endpointHost(s.endpoint || "https://api.anthropic.com") })}>
            {showKeyInput ? (
              <form
                className="ai-field ai-key"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (key.trim()) void saveKey(key.trim());
                }}
              >
                <div className="input-wrap">
                  <input
                    id="ai-key"
                    className="input mono has-eye"
                    type={show ? "text" : "password"}
                    value={key}
                    spellCheck={false}
                    autoComplete="off"
                    disabled={!s.endpoint}
                    onChange={(e) => setKey(e.target.value)}
                  />
                  <button type="button" className="input-eye" aria-label={show ? t("키 가리기") : t("키 보기")} data-tip={show ? t("키 가리기") : t("키 보기")} onClick={() => setShow(!show)}>
                    {show ? <EyeOff size={14} /> : <Eye size={14} />}
                  </button>
                </div>
                {editKey && (
                  <Button className="sm" onClick={() => (setEditKey(false), setKey(""))}>
                    {t("취소")}
                  </Button>
                )}
                <Button className="sm" variant="primary" type="submit" disabled={!key.trim() || !s.endpoint}>
                  {t("저장")}
                </Button>
              </form>
            ) : (
              <div className="ai-keyset">
                <span className="ai-saved">
                  <CircleCheck size={14} />
                  {t("저장됨")}
                </span>
                <Button className="sm" onClick={() => setEditKey(true)}>
                  {t("바꾸기")}
                </Button>
                <Button className="sm" variant="ghost" onClick={() => void saveKey("")}>
                  {t("지우기")}
                </Button>
              </div>
            )}
          </Row>
          <Row
            label={t("연결 확인")}
            desc={
              test?.busy ? (
                t("확인하는 중입니다.")
              ) : test?.ok !== undefined ? (
                <span className="ai-ok">{t("답을 받았습니다. 쓸 수 있습니다.")}</span>
              ) : test?.error ? (
                <span className="ai-bad">{test.error.message}</span>
              ) : (
                t("짧은 문장 하나를 보내 답이 오는지 봅니다. 저장소 내용은 보내지 않습니다.")
              )
            }
          >
            <Button className="sm" disabled={!s.ready || !!test?.busy} tip={s.ready ? undefined : t("엔드포인트, 모델, 키를 먼저 넣으세요")} onClick={() => void runTest()}>
              {test?.busy && <Spinner />}
              {t("확인")}
            </Button>
          </Row>
          {test?.error?.detail && (
            <div className="ai-detail">
              <Details text={test.error.detail} />
            </div>
          )}
          <Row label={t("보내기 전에 항상 확인")} desc={t("끄면 처음 한 번만 무엇을 어디로 보내는지 묻습니다.")} htmlFor="ai-confirm">
            <Switch id="ai-confirm" label={t("보내기 전에 항상 확인")} checked={s.confirm} onChange={(v) => void save({ confirm: v })} />
          </Row>
        </>
      )}
      {error && (
        <div className="ai-err" role="alert">
          <p className="field-hint bad">{error.message}</p>
          {error.detail && <Details text={error.detail} />}
        </div>
      )}
    </>
  );
}
