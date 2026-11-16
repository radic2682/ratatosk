import { beforeEach, describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { undoReason } from "./undoReason";

describe("undoReason", () => {
  beforeEach(() => setLang("ko"));
  it("puts the server's reasons into Korean", () => {
    expect(undoReason("HEAD moved since then (expected main at abc1234, now main at def5678); undoing would lose that work")).toBe(
      "그 뒤로 HEAD가 옮겨졌습니다. 되돌리면 그 사이 작업을 잃습니다.",
    );
    expect(undoReason("HEAD moved since then (expected main at abc, now x)")).toBe("그 뒤로 HEAD가 옮겨졌습니다.");
    expect(undoReason("branch feature/login exists again")).toBe("브랜치 feature/login이 다시 생겼습니다.");
    expect(undoReason("tag v1.0 is gone")).toBe("태그 v1.0이 없어졌습니다.");
    expect(undoReason("a branch topic exists again")).toBe("브랜치 topic이 다시 생겼습니다.");
    expect(undoReason("commit abc1234 is no longer in the repository")).toBe("커밋 abc1234가 저장소에 더 이상 없습니다.");
    expect(undoReason("main is checked out")).toBe("브랜치 main이 지금 체크아웃되어 있습니다.");
    expect(undoReason("that stash is gone")).toBe("그 Stash가 없어졌습니다.");
  });

  it("never shows unknown English", () => {
    expect(undoReason("something new the server says")).toBe("그 뒤로 저장소가 바뀌었습니다.");
  });
});

describe("undoReason in English", () => {
  it("uses the English strings", () => {
    setLang("en");
    expect(undoReason("branch topic is gone")).toBe("The branch topic is gone.");
    setLang("ko");
  });
});
