// 메시지 만들기: next to the commit box. Reads the staged diff with the usual Diff requests,
// builds the prompt (prompt.ts), asks once (or every time, per 설정) what goes where, then
// streams the model's answer into the box, where it stays editable. Never runs by itself.
import { useCallback, useEffect, useRef, useState } from "react";
import { PenLine, Square } from "lucide-react";
import { call } from "../bridge";
import { openSettings } from "../app/appEvents";
import { t } from "../i18n";
import type { FileChange, FileDiff } from "../protocol";
import type { RepoApi } from "../repo/useRepo";
import { Button, IconButton, Modal, Spinner } from "../ui/primitives";
import { ai, endpointHost, onAiSettings, toAiError, type AiError, type AiSettings } from "./api";
import { buildPrompt, DIFF_CAP, DIFF_FILES, parseAnswer, recentSummaries, skipBeforeFetch, type BuiltPrompt, type SkipReason } from "./prompt";
import "./ai.css";

/** "12 KB" */
export const kb = (n: number) => `${Math.max(1, Math.round(n / 1024))} KB`;

function ConsentDialog({ settings, built, files, recent, onSend, onSettings, onClose }: { settings: AiSettings; built: BuiltPrompt; files: number; recent: number; onSend: () => void; onSettings: () => void; onClose: () => void }) {
  const host = endpointHost(settings.endpoint);
  return (
    <Modal
      title={t("AI에 보낼 내용")}
      onClose={onClose}
      width={460}
      footer={
        <>
          <Button className="ai-consent-set" variant="ghost" onClick={onSettings}>
            {t("AI 설정")}
          </Button>
          <span className="flex1" />
          <Button onClick={onClose}>{t("취소")}</Button>
          <Button variant="primary" data-autofocus onClick={onSend}>
            {t("보내기")}
          </Button>
        </>
      }
    >
      <p className="dialog-text">{t("{host:에} 있는 {model} 모델에 아래 내용을 보냅니다.", { host, model: settings.model })}</p>
      <ul className="ai-consent-list">
        <li>{t("스테이징한 파일 목록 {n}개", { n: files })}</li>
        <li>{built.diffBytes ? t("스테이징한 변경 내용 {size}", { size: kb(built.diffBytes) }) : t("보낼 변경 내용이 없습니다")}</li>
        <li>{t("이 브랜치의 최근 커밋 제목 {n}개", { n: recent })}</li>
        <li>{t("브랜치 이름")}</li>
      </ul>
      <p className="dialog-note ai-consent-note">
        {t("바이너리와 LFS 파일의 내용은 보내지 않고 변경 내용은 {cap}까지만 보냅니다. 다른 파일이나 키는 보내지 않습니다.", { cap: kb(DIFF_CAP) })}
      </p>
    </Modal>
  );
}

export function AiMessageButton({
  api,
  sessionId,
  staged,
  branch,
  offline,
  example,
  current,
  onWrite,
}: {
  api: RepoApi;
  sessionId: string;
  staged: FileChange[];
  branch: string | null;
  offline: boolean;
  /** The built-in example repo: off unless a provider is set. */
  example: boolean;
  current: { summary: string; desc: string };
  onWrite: (summary: string, desc: string) => void;
}) {
  const [settings, setSettings] = useState<AiSettings | null>(null);
  const [phase, setPhase] = useState<"idle" | "reading" | "writing">("idle");
  const [ask, setAsk] = useState<{ built: BuiltPrompt; recent: number } | null>(null);
  const reqId = useRef<string | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    // Reads the local settings file only; no network.
    ai.settings()
      .then((s) => alive.current && setSettings(s))
      .catch(() => {});
    const off = onAiSettings((s) => setSettings(s));
    return () => {
      alive.current = false;
      off();
      if (reqId.current) void ai.cancel(reqId.current).catch(() => {});
    };
  }, []);

  const configured = !!settings && settings.provider !== "none";
  const busy = phase !== "idle";

  const fail = useCallback(
    (e: AiError) => {
      if (e.code === "cancelled") {
        api.toast({ kind: "info", text: t("멈췄습니다.") });
        return;
      }
      const wait = e.code === "rateLimited" && e.retryAfter ? t("{n}초 뒤에 다시 시도하세요.", { n: e.retryAfter }) : "";
      const needsSettings = e.code === "auth" || e.code === "notConfigured" || e.code === "notFound" || e.code === "forbidden";
      api.setError({
        title: t("메시지를 만들지 못했습니다"),
        hint: wait ? `${e.message} ${wait}` : e.message,
        detail: e.detail ?? "",
        actions: needsSettings ? [{ label: t("AI 설정 열기"), run: () => openSettings("ai") }] : undefined,
      });
    },
    [api],
  );

  /** Reads the staged diffs (the server's Diff request, one file at a time) within the caps. */
  const gather = async (): Promise<{ built: BuiltPrompt; recent: number }> => {
    const diffs = new Map<string, FileDiff>();
    const skipped = new Map<string, SkipReason>();
    let size = 0;
    let fetched = 0;
    for (const f of staged) {
      const why = skipBeforeFetch(f);
      if (why) {
        skipped.set(f.path, why);
        continue;
      }
      if (size >= DIFF_CAP || fetched >= DIFF_FILES) {
        skipped.set(f.path, "cap");
        continue;
      }
      fetched++;
      try {
        const r = await call(sessionId, { type: "diff", target: { type: "staged" }, path: f.path }, "diff");
        if (r.diff.binary || r.diff.lfs) {
          skipped.set(f.path, r.diff.lfs ? "lfs" : "binary");
          continue;
        }
        diffs.set(f.path, r.diff);
        size += r.diff.hunks.reduce((n, h) => n + h.lines.reduce((m, l) => m + l.text.length + 2, h.header.length), 0);
      } catch {
        /* a file that can't be read is listed without its diff */
      }
    }
    const recent = recentSummaries(api.loadedRows(), api.info.headSha);
    return { built: buildPrompt({ branch, files: staged, diffs, skipped, recent }), recent: recent.length };
  };

  const send = async (built: BuiltPrompt) => {
    const id = `ai-${Date.now().toString(36)}`;
    reqId.current = id;
    setPhase("writing");
    const before = { ...current };
    let text = "";
    try {
      const out = await ai.generate(id, built.system, built.prompt, (d) => {
        text += d;
        if (!alive.current) return;
        const p = parseAnswer(text);
        onWrite(p.summary, p.description);
      });
      if (!alive.current) return;
      const p = parseAnswer(out || text);
      if (!p.summary) throw { code: "server", message: t("모델이 빈 답을 보냈습니다. 다시 시도하세요.") } satisfies AiError;
      onWrite(p.summary, p.description);
      const host = settings ? endpointHost(settings.endpoint) : "";
      api.toast(
        {
          kind: "info",
          text: t("메시지를 만들었습니다"),
          sub: t("고친 뒤 커밋하세요 · {host}", { host }),
          action: before.summary || before.desc ? { label: t("이전 메시지로"), run: () => onWrite(before.summary, before.desc) } : undefined,
        },
        6000,
      );
    } catch (e) {
      if (!alive.current) return;
      // Stopped or failed: put back what the box had.
      onWrite(before.summary, before.desc);
      fail(toAiError(e));
    } finally {
      reqId.current = null;
      if (alive.current) setPhase("idle");
    }
  };

  const start = async () => {
    if (busy) {
      if (reqId.current) void ai.cancel(reqId.current).catch(() => {});
      return;
    }
    let s = settings;
    try {
      s = await ai.settings();
      setSettings(s);
    } catch (e) {
      return fail(toAiError(e));
    }
    if (s.provider === "none" || !s.ready) return openSettings("ai");
    setPhase("reading");
    let g: { built: BuiltPrompt; recent: number };
    try {
      g = await gather();
    } catch (e) {
      setPhase("idle");
      return fail(toAiError(e));
    }
    if (!alive.current) return;
    if (s.needsAck) {
      setPhase("idle");
      setAsk(g);
      return;
    }
    void send(g.built);
  };

  const noStaged = staged.length === 0;
  const blocked = offline ? t("연결이 끊겼습니다") : example && !configured ? t("예제 저장소에서는 AI 제공자를 설정해야 쓸 수 있습니다") : noStaged ? t("스테이징된 파일이 없습니다") : null;
  const tip = busy
    ? t("멈추기")
    : !configured
      ? t("메시지 만들기: 설정의 AI에서 제공자를 고르면 쓸 수 있습니다")
      : t("메시지 만들기 · {host}", { host: endpointHost(settings?.endpoint ?? "") || settings?.provider || "" });

  return (
    <>
      {blocked && !busy ? (
        <span className="tip-wrap ai-tip-wrap" data-tip={`${t("메시지 만들기")} · ${blocked}`}>
          <IconButton tip={t("메시지 만들기")} className="sm" disabled>
            <PenLine size={14} />
          </IconButton>
        </span>
      ) : (
        <IconButton tip={tip} className="sm ai-btn" active={busy} aria-busy={busy || undefined} onClick={() => void start()}>
          {busy ? (
            <span className="ai-busy">
              <Spinner size={14} />
              <Square size={8} className="ai-stop" fill="currentColor" strokeWidth={0} />
            </span>
          ) : (
            <PenLine size={14} />
          )}
        </IconButton>
      )}
      {ask && settings && (
        <ConsentDialog
          settings={settings}
          built={ask.built}
          files={staged.length}
          recent={ask.recent}
          onSettings={() => {
            setAsk(null);
            openSettings("ai");
          }}
          onSend={() => {
            const built = ask.built;
            setAsk(null);
            void ai
              .acknowledge()
              .then(() => send(built))
              .catch((e) => fail(toAiError(e)));
          }}
          onClose={() => setAsk(null)}
        />
      )}
    </>
  );
}
