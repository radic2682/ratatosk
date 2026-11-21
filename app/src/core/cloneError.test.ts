import { describe, expect, it } from "vitest";
import { classifyCloneError } from "./cloneError";

describe("classifyCloneError", () => {
  it("finds a checkout failure", () => {
    expect(classifyCloneError("error: invalid path 'nul'\nfatal: unable to checkout working tree\nwarning: Clone succeeded, but checkout failed.")).toBe("checkout");
    expect(classifyCloneError("Clone succeeded, but checkout failed.")).toBe("checkout");
    expect(classifyCloneError("error: invalid path 'aux.txt'")).toBe("checkout");
  });
  it("finds credential failures", () => {
    expect(classifyCloneError("git@git.example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")).toBe("auth");
    expect(classifyCloneError("remote: Invalid username or password.\nfatal: Authentication failed for 'https://git.example.com/a/b.git/'")).toBe("auth");
    expect(classifyCloneError("fatal: could not read Username for 'https://git.example.com': terminal prompts disabled")).toBe("auth");
  });
  it("calls everything else other", () => {
    expect(classifyCloneError("fatal: repository 'https://git.example.com/a/b.git/' not found")).toBe("other");
    expect(classifyCloneError("fatal: destination path 'b' already exists and is not an empty directory.")).toBe("other");
    expect(classifyCloneError("")).toBe("other");
  });
  it("prefers the checkout message when both appear", () => {
    expect(classifyCloneError("Permission denied\nClone succeeded, but checkout failed.")).toBe("checkout");
  });
});
