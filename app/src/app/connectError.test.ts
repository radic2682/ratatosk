import { beforeAll, describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { connectError } from "./connectError";

beforeAll(() => setLang("ko"));

describe("connectError", () => {
  it("keeps the advice and shows ssh's last line", () => {
    const e = connectError("서버에 연결하지 못했습니다. 주소와 포트를 확인하세요.\n\ndebug: trying 192.0.2.4\nssh: connect to host h port 22: Connection timed out\n");
    expect(e.advice).toBe("주소와 포트를 확인하세요.");
    expect(e.last).toBe("ssh: connect to host h port 22: Connection timed out");
    expect(e.detail).toContain("debug: trying");
  });
  it("keeps a specific diagnosis whole", () => {
    expect(connectError("서버 주소를 찾지 못했습니다. 주소를 확인하세요.\n\nssh: Could not resolve hostname h").advice).toBe("서버 주소를 찾지 못했습니다. 주소를 확인하세요.");
  });
  it("a lone sentence is the advice, raw output without one is details", () => {
    expect(connectError("ssh를 찾지 못했습니다.")).toEqual({ advice: "ssh를 찾지 못했습니다.", last: null, detail: "" });
    expect(connectError("one\ntwo")).toEqual({ advice: null, last: "two", detail: "one\ntwo" });
  });
  it("masks a token in a URL", () => {
    expect(connectError("x\n\nfatal: https://dev:tok@h/a.git").last).toBe("fatal: https://dev:•••@h/a.git");
  });
});
