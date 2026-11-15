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
