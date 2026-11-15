import { afterEach, describe, expect, it } from "vitest";
import { finalSound, format, josa, setLang, t } from ".";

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
