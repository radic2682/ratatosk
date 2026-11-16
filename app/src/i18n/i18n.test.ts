import { afterEach, describe, expect, it } from "vitest";
import { englishFinal, finalSound, format, josa, setLang, t } from ".";

afterEach(() => setLang("ko"));

describe("josa", () => {
  it("picks particles from the final sound", () => {
    expect(josa("main", "으로")).toBe("main으로");
    expect(josa("dev", "으로")).toBe("dev로");
    expect(josa("feature/a", "으로")).toBe("feature/a로");
    expect(josa("topic", "으로")).toBe("topic으로");
    expect(josa("qa/logic", "을")).toBe("qa/logic을");
    expect(josa("파일", "으로")).toBe("파일로");
    expect(josa("브랜치", "을")).toBe("브랜치를");
    expect(josa("커밋", "를")).toBe("커밋을");
    expect(josa("3", "개")).toBe("3개");
    expect(josa("2", "을")).toBe("2를");
    expect(josa("7", "으로")).toBe("7로");
    // The app's name reads 라타토스크: no final consonant.
    expect(josa("Ratatosk", "을")).toBe("Ratatosk를");
    expect(josa("ratatosk", "이")).toBe("ratatosk가");
    expect(josa("Ratatosk", "으로")).toBe("Ratatosk로");
  });

  it("knows ㄹ endings", () => {
    expect(finalSound("서울")).toBe("rieul");
    expect(finalSound("pull")).toBe("rieul");
    expect(finalSound("1")).toBe("rieul");
  });
});

describe("format and t", () => {
  it("fills placeholders with particles in Korean", () => {
    expect(format("{name:으로} 전환합니다.", { name: "main" })).toBe("main으로 전환합니다.");
    expect(format("{n}개", { n: 5 })).toBe("5개");
    expect(format("{missing}", {})).toBe("{missing}");
  });

  it("drops particles in English and falls back to Korean", () => {
    setLang("en");
    expect(t("{name:으로} 전환합니다.", { name: "main" })).toBe("Switch to main.");
    expect(t("사전에 없는 문장")).toBe("사전에 없는 문장");
  });
});

describe("acronyms read letter by letter", () => {
  it("has a final sound for every letter A-Z and digit", () => {
    const names: Record<string, string> = { A: "none", B: "none", C: "none", D: "none", E: "none", F: "none", G: "none", H: "none", I: "none", J: "none", K: "none", L: "rieul", M: "other", N: "other", O: "none", P: "none", Q: "none", R: "rieul", S: "none", T: "none", U: "none", V: "none", W: "none", X: "none", Y: "none", Z: "none" };
    for (const [c, f] of Object.entries(names)) expect(finalSound(`X${c}`), c).toBe(f);
    // 영 일 이 삼 사 오 육 칠 팔 구
    expect([..."0123456789"].map((d) => finalSound(d))).toEqual(["other", "rieul", "none", "other", "none", "none", "other", "rieul", "rieul", "none"]);
  });

  it("picks natural particles after PR, MR, API, CI and friends", () => {
    expect(josa("PR", "을")).toBe("PR을");
    expect(josa("PR", "이")).toBe("PR이");
    expect(josa("PR", "으로")).toBe("PR로");
    expect(josa("MR", "을")).toBe("MR을");
    expect(josa("API", "을")).toBe("API를");
    expect(josa("CI", "을")).toBe("CI를");
    expect(josa("URL", "을")).toBe("URL을");
    expect(josa("HEAD", "으로")).toBe("HEAD로");
    expect(josa("PR #12", "을")).toBe("PR #12를");
    expect(josa("Git", "을")).toBe("Git을");
    expect(josa("GitHub", "으로")).toBe("GitHub으로");
  });
});

describe("English words read the Korean way", () => {
  it("uses the exceptions table", () => {
    expect(josa("test", "을")).toBe("test를");
    expect(josa("set", "을")).toBe("set을");
    expect(josa("git", "을")).toBe("git을");
    expect(josa("main", "을")).toBe("main을");
    expect(josa("dev", "을")).toBe("dev를");
    expect(josa("feature/login", "을")).toBe("feature/login을");
    expect(josa("release", "을")).toBe("release를");
    expect(josa("hotfix", "을")).toBe("hotfix를");
    expect(josa("fix", "으로")).toBe("fix로");
    expect(josa("docs", "을")).toBe("docs를");
    expect(josa("feature", "이")).toBe("feature가");
    expect(josa("origin", "으로")).toBe("origin으로");
  });
  it("handles silent e and consonant clusters", () => {
    expect(englishFinal("code")).toBe("none"); // 코드
    expect(englishFinal("page")).toBe("none"); // 페이지
    expect(englishFinal("style")).toBe("rieul"); // 스타일
    expect(englishFinal("name")).toBe("other"); // 네임
    expect(englishFinal("line")).toBe("other"); // 라인
    expect(englishFinal("list")).toBe("none"); // 리스트
    expect(englishFinal("task")).toBe("none"); // 태스크
    expect(englishFinal("end")).toBe("none"); // 엔드
    expect(englishFinal("point")).toBe("none"); // 포인트
    expect(englishFinal("form")).toBe("other"); // 폼
    expect(englishFinal("job")).toBe("other"); // 잡
    expect(englishFinal("tag")).toBe("none"); // 태그
    expect(englishFinal("search")).toBe("none"); // 서치
    expect(englishFinal("login")).toBe("other"); // 로그인
    expect(englishFinal("cart")).toBe("none"); // 카트
    expect(englishFinal("lock")).toBe("other"); // 록
  });
});
