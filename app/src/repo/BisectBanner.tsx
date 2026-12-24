// Banner over the graph while bisecting: what to test next, the verdict buttons and the answer.
import { useEffect, useState } from "react";
import { SearchCode } from "lucide-react";
import { call } from "../bridge";
import { bisectPhase } from "../core/bisect";
import { t } from "../i18n";
import type { BisectMarkKind, BisectState } from "../protocol";
import { Button } from "../ui/primitives";

const short = (sha: string) => sha.slice(0, 7);

/** The subject line of a commit, "" until it is read (or when it cannot be). */
function useSubject(sessionId: string, sha: string | null): string {
  const [got, setGot] = useState<{ sha: string; subject: string } | null>(null);
  useEffect(() => {
    if (!sha) return;
    let on = true;
    call(sessionId, { type: "commitDetail", sha }, "commitDetail")
      .then((r) => on && setGot({ sha, subject: r.detail.message.split("\n")[0] }))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [sessionId, sha]);
  return got && got.sha === sha ? got.subject : "";
}

export function BisectBanner({
  sessionId,
  state,
  busy,
  onMark,
  onShow,
  onEnd,
}: {
  sessionId: string;
  state: BisectState;
  busy: boolean;
  /** Marks HEAD, the commit being tested. */
  onMark: (mark: BisectMarkKind) => void;
  onShow: (sha: string) => void;
  onEnd: () => void;
}) {
  const phase = bisectPhase(state);
  const answer = state.firstBad ?? state.suspects[0] ?? null;
  const shown = phase === "found" ? answer : phase === "testing" ? state.current : null;
  const subject = useSubject(sessionId, shown);
  const commit = shown && (
    <>
      <span className="mono">{short(shown)}</span> {subject}
    </>
  );
  // HEAD already carries the other verdict: it cannot be both.
  const isBad = !!state.current && state.current === state.bad;
  const isGood = !!state.current && state.good.includes(state.current);
  return (
    <div className="op-bar bisect-bar" role="status">
      <SearchCode size={15} />
      <b>{phase === "found" ? t("처음 나쁜 커밋:") : t("Bisect 중")}</b>
      <span className="op-bar-d">
        {phase === "needGood" && t("좋은 커밋을 하나 고르세요. 그래프에서 버그가 없던 커밋을 오른쪽 클릭합니다.")}
        {phase === "needBad" && t("나쁜 커밋을 하나 고르세요. 그래프에서 버그가 있는 커밋을 오른쪽 클릭합니다.")}
        {phase === "testing" && (
          <>
            {t("남은 단계 약 {n}번", { n: Math.max(1, state.steps ?? 1) })} · {t("지금 커밋")} {commit}
          </>
        )}
        {phase === "found" && commit}
        {phase === "unsure" && t("건너뛴 커밋 때문에 하나로 좁히지 못했습니다. 후보 {n}개가 남았습니다.", { n: state.suspects.length })}
      </span>
      {/* In a narrow pane the buttons take their own line instead of cutting off the commit. */}
      <span className="bisect-acts">
      {phase === "needGood" && (
        <Button className="xs" disabled={busy || isBad} tip={isBad ? t("지금 커밋은 이미 나쁨으로 표시했습니다") : undefined} onClick={() => onMark("good")}>
          {t("지금 커밋이 좋음")}
        </Button>
      )}
      {phase === "needBad" && (
        <Button className="xs" disabled={busy || isGood} tip={isGood ? t("지금 커밋은 이미 좋음으로 표시했습니다") : undefined} onClick={() => onMark("bad")}>
          {t("지금 커밋이 나쁨")}
        </Button>
      )}
      {phase === "testing" && (
        <>
          <Button className="xs bisect-good" disabled={busy} onClick={() => onMark("good")}>
            {t("좋음")}
          </Button>
          <Button className="xs bisect-bad" disabled={busy} onClick={() => onMark("bad")}>
            {t("나쁨")}
          </Button>
          <Button className="xs" disabled={busy} onClick={() => onMark("skip")}>
            {t("건너뛰기")}
          </Button>
        </>
      )}
      {answer && (phase === "found" || phase === "unsure") && (
        <Button variant="primary" className="xs" onClick={() => onShow(answer)}>
          {t("커밋 보기")}
        </Button>
      )}
      <Button className="xs" disabled={busy} onClick={onEnd}>
        {t("끝내기")}
      </Button>
      </span>
    </div>
  );
}
