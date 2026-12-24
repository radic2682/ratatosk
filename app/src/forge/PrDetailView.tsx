// A pull/merge request over the graph pane: state, branches, checks, review and the body
// (markdown rendered as text with basic formatting; never HTML).
import { useCallback, useEffect, useRef, useState } from "react";
import { ArrowRight, Check as CheckIcon, Download, ExternalLink, GitPullRequest, MessageSquare, X } from "lucide-react";
import { agoTime, absTime } from "../core/time";
import { t } from "../i18n";
import { Button, Details, IconButton, Spinner } from "../ui/primitives";
import { cx } from "../ui/util";
import { isDemo } from "../demo";
import { ConversationList, FilesPane, ReviewMenu, useReview } from "./PrReview";
import { forge, toForgeError, type ForgeError, type ForgeKind, type PrDetail } from "./api";
import { CheckDot } from "./ForgeSection";
import { Markdown } from "./Markdown";
import { CHECK_LABEL, errorLine, prRef, prWord } from "./util";
import { hasOpenOverlay } from "../ui/overlays";

const unix = (iso: string) => {
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms / 1000 : null;
};

export function PrDetailView({
  kind,
  remoteUrl,
  number,
  canCheckout,
  hideCheckout,
  readOnly,
  checkoutTip,
  onCheckout,
  onOpenUrl,
  onClose,
}: {
  kind: ForgeKind | null;
  remoteUrl: string;
  number: number;
  canCheckout: boolean;
  /** Read-only view: no way to check the PR out. */
  hideCheckout?: boolean;
  /** No comments and no review. */
  readOnly?: boolean;
  checkoutTip?: string;
  onCheckout: (n: number) => void;
  /** Asks first, then opens the browser. */
  onOpenUrl: (url: string) => void;
  onClose: () => void;
}) {
  const [pr, setPr] = useState<PrDetail | null>(null);
  const [error, setError] = useState<ForgeError | null>(null);
  const [nonce, setNonce] = useState(0);
  const ref = useRef<HTMLDivElement>(null);
  const word = prWord(kind);
  const [tab, setTab] = useState<"conv" | "files">(() => (isDemo("prreview") ? "files" : "conv"));
  const [path, setPath] = useState<string | null>(null);
  const review = useReview(remoteUrl, number, pr?.headSha ?? null, !readOnly, tab === "files");
  // After a review the state chips change; no spinner for that.
  const refresh = () => {
    review.reload();
    forge.prDetail(remoteUrl, number).then(setPr).catch(() => {});
  };

  useEffect(() => {
    let alive = true;
    setError(null);
    setPr(null);
    forge
      .prDetail(remoteUrl, number)
      .then((d) => alive && setPr(d))
      .catch((e) => alive && setError(toForgeError(e)));
    return () => {
      alive = false;
    };
  }, [remoteUrl, number, nonce]);

  // Focus starts in the content, so the arrow keys scroll it.
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>(".prv-body")?.focus({ preventScroll: true });
  }, []);

  const close = useCallback(() => onClose(), [onClose]);
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const el = ref.current;
      if (!el || el.closest("[hidden]")) return;
      if (e.key === "Escape" && !e.isComposing && !e.defaultPrevented && !hasOpenOverlay(".scrim, .diff-overlay, .ctx-menu")) {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [close]);

  const stateLabel = pr ? (pr.state === "merged" ? t("Merge됨") : pr.state === "closed" ? t("닫힘") : pr.draft ? t("초안") : t("열림")) : "";
  const updated = pr ? unix(pr.updatedAt) : null;
  const created = pr ? unix(pr.createdAt) : null;

  return (
    <div className="sideview prv" role="region" aria-label={`${word} ${prRef(kind, number)}`} ref={ref}>
      <div className="dov-head">
        <span className="dov-ic">
          <GitPullRequest size={15} />
        </span>
        <b className="sv-title">{prRef(kind, number)}</b>
        <span className="prv-head-t" data-tip={pr && pr.title.length > 60 ? pr.title : undefined}>
          {pr?.title ?? ""}
        </span>
        <span className="flex1" />
        {pr && (
          <div className="seg prv-tabs" role="tablist">
            <button type="button" role="tab" aria-selected={tab === "conv"} className={cx("seg-b", tab === "conv" && "on")} onClick={() => setTab("conv")}>
              {t("대화")}
            </button>
            <button type="button" role="tab" aria-selected={tab === "files"} className={cx("seg-b", tab === "files" && "on")} onClick={() => setTab("files")}>
              {t("바뀐 파일")}
              {pr.changedFiles !== null && <span className="prv-tab-n">{pr.changedFiles}</span>}
            </button>
          </div>
        )}
        {pr && pr.state === "open" && review.canWrite && <ReviewMenu kind={kind} review={review} remoteUrl={remoteUrl} number={number} onDone={refresh} />}
        {pr?.webUrl && (
          <IconButton tip={t("브라우저에서 열기")} onClick={() => onOpenUrl(pr.webUrl!)}>
            <ExternalLink size={15} />
          </IconButton>
        )}
        <IconButton tip={t("닫기")} kbd="Esc" onClick={close} className="sv-close">
          <X size={16} />
        </IconButton>
      </div>
      {pr && !error && tab === "files" && <FilesPane kind={kind} review={review} path={path} onPath={setPath} onOpenUrl={onOpenUrl} />}
      <div className="prv-body" tabIndex={-1} hidden={!!pr && !error && tab === "files"}>
        {error ? (
          <div className="empty-state tall">
            <GitPullRequest size={22} />
            <b>{t("{pr:을} 불러오지 못했습니다", { pr: word })}</b>
            <span className="dim">{errorLine(error)}</span>
            {error.detail && <Details text={error.detail} />}
            <Button onClick={() => setNonce((n) => n + 1)}>{t("다시 시도")}</Button>
          </div>
        ) : !pr ? (
          <div className="empty-state tall">
            <Spinner size={18} />
          </div>
        ) : (
          <div className="prv-inner">
            <div className="prv-meta">
              <span className={cx("prv-state", pr.state, pr.draft && pr.state === "open" && "draft")}>{stateLabel}</span>
              <span className="prv-branches mono" data-tip={t("{head}에서 {base:으로}", { head: pr.head, base: pr.base })}>
                <span className="prv-br">
                  {pr.headRepo ? `${pr.headRepo.split("/")[0]}:${pr.head}` : pr.head}
                </span>
                <ArrowRight size={12} className="prv-arrow" aria-hidden="true" />
                <span className="prv-br">{pr.base}</span>
              </span>
            </div>
            <div className="prv-sub">
              <span data-tip={created !== null ? absTime(created) : undefined}>
                {created !== null ? t("{who} · {when} 만듦", { who: pr.author || "?", when: agoTime(created) }) : pr.author}
              </span>
              {updated !== null && (
                <span className="prv-upd" data-tip={absTime(updated)}>
                  {t("{when} 바뀜", { when: agoTime(updated) })}
                </span>
              )}
            </div>

            <div className="prv-facts">
              <div className="prv-fact">
                <span className="prv-k">{t("검사")}</span>
                <span className="prv-v">
                  <CheckDot state={pr.checks ?? "none"} />
                  {CHECK_LABEL()[pr.checks ?? "none"]}
                </span>
              </div>
              <div className="prv-fact">
                <span className="prv-k">{t("리뷰")}</span>
                <span className={cx("prv-v", pr.review === "approved" && "ok", pr.review === "changesRequested" && "bad")}>
                  {pr.review === "approved" ? (
                    <>
                      <CheckIcon size={13} />
                      {t("승인됨")}
                    </>
                  ) : pr.review === "changesRequested" ? t("수정 요청") : t("리뷰 없음")}
                </span>
              </div>
              <div className="prv-fact">
                <span className="prv-k">{t("댓글")}</span>
                <span className="prv-v">
                  <MessageSquare size={13} />
                  {pr.commentCount}
                </span>
              </div>
              {(pr.changedFiles !== null || pr.additions !== null) && (
                <div className="prv-fact">
                  <span className="prv-k">{t("바뀐 파일")}</span>
                  <span className="prv-v">
                    {pr.changedFiles !== null && t("{n}개", { n: pr.changedFiles })}
                    {pr.additions !== null && <span className="up">+{pr.additions}</span>}
                    {pr.deletions !== null && <span className="dn">−{pr.deletions}</span>}
                  </span>
                </div>
              )}
              {pr.mergeable === false && pr.state === "open" && (
                <div className="prv-fact">
                  <span className="prv-k">Merge</span>
                  <span className="prv-v bad">{t("충돌이 있습니다")}</span>
                </div>
              )}
            </div>

            {pr.checkList.length > 0 && (
              <ul className="prv-checks">
                {pr.checkList.map((c, i) => (
                  <li key={`${c.name}:${i}`}>
                    <CheckDot state={c.state} />
                    <span className="ellipsis">{c.name}</span>
                    {c.url && (
                      <button type="button" className="link-btn inline prv-check-link" onClick={() => onOpenUrl(c.url!)}>
                        {t("자세히")}
                      </button>
                    )}
                  </li>
                ))}
              </ul>
            )}

            <div className="prv-actions">
              {!hideCheckout && (
                <Button variant="primary" disabled={!canCheckout || pr.state !== "open"} tip={!canCheckout ? checkoutTip : pr.state !== "open" ? t("열린 {pr}만 받을 수 있습니다", { pr: word }) : undefined} onClick={() => onCheckout(pr.number)}>
                  <Download size={13} />
                  {t("로컬 브랜치로 받기")}
                </Button>
              )}
              {pr.webUrl && (
                <Button onClick={() => onOpenUrl(pr.webUrl!)}>
                  <ExternalLink size={13} />
                  {t("브라우저에서 열기")}
                </Button>
              )}
            </div>

            <div className="prv-desc">
              {pr.body.trim() ? <Markdown source={pr.body} onLink={onOpenUrl} /> : <p className="dim">{t("설명이 없습니다.")}</p>}
            </div>

            <ConversationList
              kind={kind}
              review={review}
              onOpenUrl={onOpenUrl}
              onShowLine={(p) => {
                setPath(p);
                setTab("files");
              }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
