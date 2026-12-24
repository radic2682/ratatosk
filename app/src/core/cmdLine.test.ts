import { beforeEach, describe, expect, it } from "vitest";
import { cmdHistory, HISTORY_KEY, HISTORY_MAX, parseCmdLine, rememberCmd } from "./cmdLine";

describe("parseCmdLine", () => {
  it("takes git commands, keeping what was typed", () => {
    expect(parseCmdLine("git status")?.cmd).toBe("git status");
    expect(parseCmdLine('  git commit -m "a  b"  ')?.cmd).toBe('git commit -m "a  b"');
  });

  it("takes any command after > or $", () => {
    expect(parseCmdLine("$ git log")?.cmd).toBe("git log");
    expect(parseCmdLine("> git log")?.cmd).toBe("git log");
    expect(parseCmdLine(">ls -la")?.cmd).toBe("ls -la");
    expect(parseCmdLine("$ echo $HOME")?.cmd).toBe("echo $HOME");
    expect(parseCmdLine("> ")?.cmd).toBe("");
  });

  it("leaves everything else to the command search", () => {
    for (const q of ["", "git", "gitflow", "fetch", "status", "$EDITOR", "Git status"]) expect(parseCmdLine(q)).toBeNull();
  });

  it("offers history for a bare git", () => {
    expect(parseCmdLine("git ")).toEqual({ cmd: "", prefix: "git " });
  });

  it("keeps one line without control characters", () => {
    expect(parseCmdLine("git status\nrm x")?.cmd).toBe("git status rm x");
    expect(parseCmdLine("git status\r\n")?.cmd).toBe("git status");
    expect(parseCmdLine("git lo\u0003g\u001b[31m")?.cmd).toBe("git log[31m");
  });
});

describe("command history", () => {
  beforeEach(() => localStorage.clear());

  it("is newest first, without repeats, capped", () => {
    rememberCmd("git a");
    rememberCmd("git b");
    rememberCmd("git a");
    expect(cmdHistory()).toEqual(["git a", "git b"]);
    for (let i = 0; i < HISTORY_MAX + 5; i++) rememberCmd(`git log -${i}`);
    expect(cmdHistory()).toHaveLength(HISTORY_MAX);
    expect(cmdHistory()[0]).toBe(`git log -${HISTORY_MAX + 4}`);
  });

  it("never stores a URL with a password", () => {
    rememberCmd("git remote add x https://dev:token@example.com/r.git");
    rememberCmd("git remote add y ssh://git@example.com/r.git");
    expect(cmdHistory()).toEqual(["git remote add y ssh://git@example.com/r.git"]);
  });

  it("ignores broken storage", () => {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(["git a", 3, null, "git\nb"]));
    expect(cmdHistory()).toEqual(["git a"]);
    localStorage.setItem(HISTORY_KEY, "{");
    expect(cmdHistory()).toEqual([]);
  });
});
