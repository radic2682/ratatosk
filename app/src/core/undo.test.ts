import { describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { redoLabel, undoLabel } from "./undo";

describe("undo labels", () => {
  it("builds Korean text from kind and detail", () => {
    setLang("ko");
    expect(undoLabel({ id: 1, label: "", kind: "commit", time: 0, detail: "Fix it" })).toBe("커밋 되돌리기: Fix it");
    expect(undoLabel({ id: 2, label: "", kind: "deleteBranch", time: 0, detail: "topic" })).toBe("브랜치 삭제 되돌리기: topic");
    expect(redoLabel({ id: 3, label: "", kind: "reset", time: 0, detail: null })).toBe("Reset 다시 실행");
    expect(undoLabel({ id: 4, label: "", kind: "interactiveRebase", time: 0, detail: "36d625930da5fb2581c9a230f6b68173e2d8f560" })).toBe("커밋 정리 되돌리기: 36d6259");
  });
});
