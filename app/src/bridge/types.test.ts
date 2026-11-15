import { describe, expect, it } from "vitest";
import { toRpcError } from "./types";

describe("toRpcError", () => {
  it("passes RpcError objects through", () => {
    expect(toRpcError({ code: "gitFailed", message: "boom" })).toEqual({ code: "gitFailed", message: "boom" });
  });
  it("parses JSON strings from Tauri rejections", () => {
    expect(toRpcError('{"code":"conflict","message":"x"}')).toEqual({ code: "conflict", message: "x" });
  });
  it("wraps plain text and unknown codes", () => {
    expect(toRpcError("ssh died")).toEqual({ code: "internal", message: "ssh died" });
    expect(toRpcError({ code: "weird", message: "m" })).toEqual({ code: "internal", message: "m" });
    expect(toRpcError(42).code).toBe("internal");
  });
});
