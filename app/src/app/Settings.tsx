// 설정 dialog (lazy chunk): 일반, 그래프, 커밋, 계정, AI, 정보. Opened from the quick menu, the palette
// and Ctrl+,. Every control applies at once; there is no save button.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { GitCommitHorizontal, Info, KeyRound, PenLine, SlidersHorizontal, Waypoints } from "lucide-react";
import { bridge, type UpdateInfo } from "../bridge";
import { GRAPH_ORDERS, usePrefs, setPref, type DateFormat } from "../core/prefs";
import { AUTO_FETCH_DEFAULT, AUTO_FETCH_KEY, readJson, writeJson } from "../core/storage";
import type { GraphOrder, PullMode } from "../protocol";
import { getAvatarPref, setAvatarPref, type AvatarPref } from "../ui/avatars";
import { getLangPref, setLangPref, t, type LangPref } from "../i18n";
import { Modal, Switch } from "../ui/primitives";
import { Select } from "../ui/Select";
import { graphThemeLabels, GRAPH_THEMES, type GraphThemeId } from "../core/graphThemes";
import { setGraphTheme, useGraphTheme } from "../ui/graphTheme";
import { GraphThemeSwatch } from "../ui/GraphThemeSwatch";
import type { ThemePref } from "../ui/theme";
import { useScrollFade } from "../ui/useScrollFade";
import { cx } from "../ui/util";
import { setZoom, useZoom, ZOOMS, zoomLabel } from "../ui/zoom";
import { AccountsSettings } from "../forge/AccountsSettings";
import { forge, onAccountsChanged } from "../forge/api";
import { AiSettingsSection } from "../ai/AiSettingsSection";
import { AboutBody } from "./About";
import type { SettingsSection } from "./appEvents";
import { modeLabel, modeTip, orderLabels, orderTip, pullLabels } from "./settingsText";
import type { ConnectMode } from "../bridge";



/** What the profile photo source sends where (shown under the setting). */
function avatarDesc(p: AvatarPref): string {
  switch (p) {
    case "gravatar":
      return t("작성자 이메일의 MD5 해시를 gravatar.com에 보내 사진을 받아 옵니다.");
    case "forge":
      return t("저장소 원격이 있는 서버에 연결한 계정으로 작성자 이메일과 커밋 SHA를 보내 사진을 받아 옵니다. 다른 서버로는 보내지 않습니다.");
    case "forgeGravatar":
      return t("먼저 저장소 원격이 있는 서버에 연결한 계정으로 사진을 찾습니다. 없으면 작성자 이메일의 MD5 해시를 gravatar.com에 보냅니다.");
    default:
      return t("그래프와 커밋 정보에 작성자 사진을 보입니다. 끄면 아무 요청도 보내지 않습니다.");
  }
}

function Row({ label, desc, htmlFor, children }: { label: string; desc?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="set-row">
      <div className="set-text">
        {htmlFor ? (
          <label className="set-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="set-label">{label}</span>
        )}
        {typeof desc === "string" ? <span className="set-desc">{desc}</span> : desc}
      </div>
      <div className="set-ctl">{children}</div>
    </div>
  );
}

export function SettingsDialog({
  section: initial = "general",
  themePref,
  onTheme,
  onUpdate,
  onClose,
}: {
  section?: SettingsSection;
  themePref: ThemePref;
  onTheme: (p: ThemePref) => void;
  onUpdate: (info: UpdateInfo) => void;
  onClose: () => void;
}) {
  const [section, setSection] = useState<SettingsSection>(initial);
  const prefs = usePrefs();
  const zoom = useZoom();
  const graphTheme = useGraphTheme();
  const [lang, setLang] = useState<LangPref>(getLangPref);
  const [avatar, setAvatar] = useState<AvatarPref>(getAvatarPref);
  // For the "no account connected" note under 프로필 사진 (a local file read, no network).
  const [accountCount, setAccountCount] = useState<number | null>(null);
  useEffect(() => {
    const read = () =>
      void forge
        .accounts()
        .then((a) => setAccountCount(a.length))
        .catch(() => setAccountCount(null));
    read();
    return onAccountsChanged(read);
  }, []);
  const [autoMin, setAutoMin] = useState(() => readJson<number>(AUTO_FETCH_KEY, AUTO_FETCH_DEFAULT));
  const navRef = useRef<HTMLDivElement>(null);
  const fade = useScrollFade<HTMLDivElement>();

  const sections: { id: SettingsSection; label: string; icon: ReactNode }[] = [
    { id: "general", label: t("일반"), icon: <SlidersHorizontal size={14} /> },
    { id: "graph", label: t("그래프"), icon: <Waypoints size={14} /> },
    { id: "commit", label: t("커밋"), icon: <GitCommitHorizontal size={14} /> },
    { id: "accounts", label: t("계정"), icon: <KeyRound size={14} /> },
    { id: "ai", label: "AI", icon: <PenLine size={14} /> },
    { id: "about", label: t("정보"), icon: <Info size={14} /> },
  ];
  const sys = t("시스템 설정");

  const onNavKey = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const i = sections.findIndex((s) => s.id === section);
    const next = sections[(i + (e.key === "ArrowDown" ? 1 : sections.length - 1)) % sections.length];
    setSection(next.id);
    navRef.current?.querySelector<HTMLElement>(`[data-id="${next.id}"]`)?.focus();
  };

  let body: ReactNode;
  if (section === "general") {
    body = (
      <>
        <Row label={t("언어")}>
          <Select<LangPref>
            label={t("언어")}
            value={lang}
            options={[
              { value: "system", label: sys },
              { value: "ko", label: "한국어" /* i18n-ignore */ },
              { value: "en", label: "English" },
            ]}
            onChange={(l) => {
              setLang(l);
              setLangPref(l);
              void bridge.setLanguage(l === "system" ? null : l).catch(() => {});
            }}
          />
        </Row>
        <Row label={t("테마")}>
          <Select<ThemePref>
            label={t("테마")}
            value={themePref}
            options={[
              { value: "system", label: sys },
              { value: "light", label: t("밝게") },
              { value: "dark", label: t("어둡게") },
            ]}
            onChange={onTheme}
          />
        </Row>
        <Row label={t("화면 크기")} desc={t("Ctrl과 =, -, 0으로도 바꿉니다.")}>
          <Select label={t("화면 크기")} value={String(zoom)} options={ZOOMS.map((z) => ({ value: String(z), label: zoomLabel(z) }))} onChange={(v) => setZoom(Number(v))} />
        </Row>
        <Row label={t("지난 탭 다시 열기")} desc={t("앱을 열 때 지난번에 열어 둔 탭을 다시 열지 묻습니다. 서버 주소와 저장소 경로만 기억합니다.")} htmlFor="set-restore">
          <Switch id="set-restore" label={t("지난 탭 다시 열기")} checked={prefs.restoreSession} onChange={(v) => setPref("restoreSession", v)} />
        </Row>
        <Row label={t("자동 Fetch")} desc={t("열린 저장소마다 정해진 간격으로, 그리고 앱 창으로 돌아올 때 Fetch합니다.")}>
          <Select
            label={t("자동 Fetch")}
            value={String(autoMin)}
            options={[0, 1, 5, 15, 30].map((m) => ({ value: String(m), label: m ? t("{n}분마다", { n: m }) : t("끄기") }))}
            onChange={(v) => {
              const m = Number(v);
              setAutoMin(m);
              writeJson(AUTO_FETCH_KEY, m);
              window.dispatchEvent(new Event("ratatosk-settings"));
            }}
          />
        </Row>
        <Row label={t("기본 Pull 방식")} desc={t("Pull 방식을 따로 고르지 않은 저장소에 씁니다.")}>
          <Select<PullMode>
            label={t("기본 Pull 방식")}
            value={prefs.defaultPull}
            options={(["default", "fastForwardOnly", "merge", "rebase"] as PullMode[]).map((m) => ({ value: m, label: pullLabels()[m] }))}
            onChange={(m) => setPref("defaultPull", m)}
          />
        </Row>
        <Row label={t("기본 연결 방식")} desc={
            <>
              <span className="set-desc">{modeTip(prefs.connectMode)}</span>
              <span className="set-desc">{t("서버별 방식은 연결 화면의 서버 메뉴에서 바꿉니다.")}</span>
            </>
          }>
          <Select<ConnectMode>
            label={t("기본 연결 방식")}
            value={prefs.connectMode}
            options={(["auto", "agent", "agentless"] as ConnectMode[]).map((m) => ({ value: m, label: modeLabel(m), hint: modeTip(m) }))}
            onChange={(m) => setPref("connectMode", m)}
          />
        </Row>
      </>
    );
  } else if (section === "graph") {
    body = (
      <>
        <Row label={t("그래프 테마")} desc={t("그래프의 선, 점, 브랜치 이름표 색을 바꿉니다.")}>
          <Select<GraphThemeId>
            label={t("그래프 테마")}
            value={graphTheme}
            options={GRAPH_THEMES.map((id) => ({ value: id, label: graphThemeLabels()[id], swatch: <GraphThemeSwatch id={id} /> }))}
            onChange={setGraphTheme}
          />
        </Row>
        <Row label={t("그래프 순서")} desc={t("순서를 따로 고르지 않은 저장소에 씁니다. 저장소마다 그래프 머리글에서 바꿀 수 있습니다.")}>
          <Select<GraphOrder>
            label={t("그래프 순서")}
            value={prefs.graphOrder}
            options={GRAPH_ORDERS.map((o) => ({ value: o, label: orderLabels()[o], hint: orderTip(o) }))}
            onChange={(o) => setPref("graphOrder", o)}
          />
        </Row>
        <Row
          label={t("프로필 사진")}
          desc={
            <>
              <span className="set-desc">{avatarDesc(avatar)}</span>
              {(avatar === "forge" || avatar === "forgeGravatar") && accountCount === 0 && (
                <span className="set-desc">
                  {t("연결한 계정이 없습니다.")}{" "}
                  <button type="button" className="link-btn inline" onClick={() => setSection("accounts")}>
                    {t("계정 설정 열기")}
                  </button>
                </span>
              )}
            </>
          }
        >
          <Select<AvatarPref>
            label={t("프로필 사진")}
            value={avatar}
            options={[
              { value: "off", label: t("끄기") },
              { value: "gravatar", label: "Gravatar" },
              { value: "forge", label: t("연결한 계정") },
              { value: "forgeGravatar", label: t("연결한 계정, 없으면 Gravatar") },
            ]}
            onChange={(p) => {
              setAvatar(p);
              setAvatarPref(p);
            }}
          />
        </Row>
        <Row label={t("날짜 표시")}>
          <Select<DateFormat>
            label={t("날짜 표시")}
            value={prefs.dateFormat}
            options={[
              { value: "relative", label: t("지난 시간 (5분 전)") },
              { value: "absolute", label: t("날짜와 시각 (11-15 14:03)") },
            ]}
            onChange={(f) => setPref("dateFormat", f)}
          />
        </Row>
        <Row label={t("SHA 칸 보이기")} desc={t("그래프 칸이 넓을 때 커밋 SHA를 보입니다.")} htmlFor="set-sha">
          <Switch id="set-sha" label={t("SHA 칸 보이기")} checked={prefs.showSha} onChange={(v) => setPref("showSha", v)} />
        </Row>
      </>
    );
  } else if (section === "commit") {
    body = (
      <Row label={t("Signed-off-by 붙이기")} desc={t("커밋 칸을 열 때 Signed-off-by 붙이기를 켠 채로 시작합니다.")} htmlFor="set-signoff">
        <Switch id="set-signoff" label={t("Signed-off-by 붙이기")} checked={prefs.signOff} onChange={(v) => setPref("signOff", v)} />
      </Row>
    );
  } else if (section === "accounts") {
    body = <AccountsSettings />;
  } else if (section === "ai") {
    body = <AiSettingsSection />;
  } else {
    body = <AboutBody onUpdate={onUpdate} />;
  }

  return (
    <Modal title={t("설정")} onClose={onClose} width={680} persistent>
      <div className="settings">
        <div className="set-nav" role="tablist" aria-orientation="vertical" aria-label={t("설정")} ref={navRef} onKeyDown={onNavKey}>
          {sections.map((s) => (
            <button
              key={s.id}
              type="button"
              role="tab"
              data-id={s.id}
              aria-selected={s.id === section}
              tabIndex={s.id === section ? 0 : -1}
              data-autofocus={s.id === section ? true : undefined}
              className={cx("set-tab", s.id === section && "on")}
              onClick={() => setSection(s.id)}
            >
              {s.icon}
              {s.label}
            </button>
          ))}
        </div>
        {/* A new box per section, so each starts at the top. */}
        <div key={section} className={cx("set-body panel-scroll", fade.cls)} role="tabpanel" aria-label={sections.find((s) => s.id === section)?.label} ref={fade.ref}>
          <h3 className="set-h">{sections.find((s) => s.id === section)?.label}</h3>
          {body}
        </div>
      </div>
    </Modal>
  );
}
