import { describe, expect, it } from "vitest";
import { setLang } from "../i18n";
import { changedCount } from "./changes";
import { chipsOf, columnsFor, graphWidth } from "./graph";
import { fmtBytes, initials, isSshTarget, maskUrl, maskUrlsInText, parentDir, splitPath, splitTail, urlHasSecret } from "./text";
import { relTime } from "./time";

describe("relTime", () => {
  const now = 1_700_000_000;
  it("speaks Korean by default", () => {
    setLang("ko");
    expect(relTime(now - 10, now)).toBe("방금");
    expect(relTime(now - 5 * 60, now)).toBe("5분 전");
    expect(relTime(now - 3 * 3600, now)).toBe("3시간 전");
    expect(relTime(now - 30 * 3600, now)).toBe("어제");
    expect(relTime(now - 3 * 86400, now)).toBe("3일 전");
    expect(relTime(now - 15 * 86400, now)).toBe("2주 전");
    expect(relTime(now - 400 * 86400, now)).toBe("1년 전");
  });
  it("never goes negative for clock skew", () => {
    expect(relTime(now + 500, now)).toBe("방금");
  });
});

describe("text", () => {
  it("splitTail keeps the end of a long name", () => {
    expect(splitTail("main")).toEqual(["", "main"]);
    expect(splitTail("feature/graph-canvas")).toEqual(["feature/", "graph-canvas"]);
    expect(splitTail("feature/search-21")).toEqual(["feature/", "search-21"]);
    expect(splitTail("averyverylongname")).toEqual(["avery", "verylongname"]);
    expect(splitTail("release/2026-12-22-x").join("")).toBe("release/2026-12-22-x");
  });
  it("initials", () => {
    expect(initials("Alex Kim")).toBe("AK");
    expect(initials("robin")).toBe("RO");
    expect(initials("김민준")).toBe("민준");
    expect(initials("")).toBe("?");
  });
  it("paths", () => {
    expect(splitPath("src/a/b.ts")).toEqual({ dir: "src/a/", name: "b.ts" });
    expect(splitPath("b.ts")).toEqual({ dir: "", name: "b.ts" });
    expect(parentDir("/home/dev/x")).toBe("/home/dev");
    expect(parentDir("/home")).toBe("/");
  });
  it("ssh targets", () => {
    expect(isSshTarget("dev@host.example.com:2222")).toBe(true);
    expect(isSshTarget("host")).toBe(true);
    expect(isSshTarget("dev@host:70000")).toBe(false);
    expect(isSshTarget("dev host")).toBe(false);
    expect(isSshTarget("")).toBe(false);
  });
});

describe("graph helpers", () => {
  it("folds origin/x into a local x chip", () => {
    const chips = chipsOf([
      { name: "main", kind: "head", color: 0 },
      { name: "origin/main", kind: "remote", color: 0 },
      { name: "origin/other", kind: "remote", color: 0 },
      { name: "v1", kind: "tag", color: 0 },
    ]);
    expect(chips.map((c) => c.name)).toEqual(["main", "origin/other", "v1"]);
    expect(chips[0].synced).toBe(true);
  });
  it("narrow panes drop the sha column and author names", () => {
    expect(columnsFor(560).sha).toBe(0);
    expect(columnsFor(560).authorName).toBe(false);
    expect(columnsFor(1000).sha).toBeGreaterThan(0);
    expect(columnsFor(1000, false).sha).toBe(0);
  });
  it("graph column grows with lanes up to a cap", () => {
    expect(graphWidth(1, 200)).toBe(52);
    expect(graphWidth(30, 200)).toBe(200);
  });
  it("counts distinct changed paths", () => {
    const f = (path: string) => ({ path, oldPath: null, kind: "modified" as const, added: 1, removed: 0 });
    expect(changedCount([f("a"), f("b")], [f("a"), f("c")])).toBe(3);
  });
});

describe("needsPrompt", () => {
  it("is a question git was not allowed to ask, not any failed fetch", async () => {
    const { needsPrompt } = await import("./changes");
    expect(needsPrompt("fatal: could not read Username for 'https://git.example.com': terminal prompts disabled")).toBe(true);
    expect(needsPrompt("Host key verification failed.\nfatal: Could not read from remote repository.")).toBe(true);
    expect(needsPrompt("git@git.example.com: Permission denied (publickey,password).")).toBe(true);
    expect(needsPrompt("git@git.example.com: Permission denied (publickey).")).toBe(false);
    expect(needsPrompt("fatal: unable to access 'https://git.example.com/': Could not resolve host")).toBe(false);
  });
});

describe("isPushBehind", () => {
  it("is only git's own rejection, not a hook's or a protected branch's", async () => {
    const { isPushBehind } = await import("./changes");
    const tail = "\nerror: failed to push some refs to 'git.example.com:team/repo.git'";
    expect(isPushBehind(" ! [rejected]        main -> main (non-fast-forward)" + tail)).toBe(true);
    expect(isPushBehind(" ! [rejected]        main -> main (fetch first)" + tail)).toBe(true);
    expect(isPushBehind(" ! [rejected]        main -> main (stale info)" + tail)).toBe(true);
    expect(isPushBehind(" ! [remote rejected] main -> main (protected branch hook declined)" + tail)).toBe(false);
    expect(isPushBehind(" ! [remote rejected] main -> main (pre-receive hook declined)" + tail)).toBe(false);
    expect(isPushBehind(" ! [rejected]        v1 -> v1 (already exists)" + tail)).toBe(false);
  });
});

describe("errorHint", () => {
  it("spots a rejected push", async () => {
    const { errorHint } = await import("./changes");
    setLang("ko");
    expect(errorHint("gitFailed", " ! [rejected]        main -> main (non-fast-forward)")).toContain("Pull");
    expect(errorHint("conflict")).toContain("충돌");
    // QA: common git refusals get a next step instead of the generic line.
    expect(errorHint("gitFailed", "error: Your local changes to the following files would be overwritten by checkout:\n\tapp.py")).toContain("Stash");
    expect(errorHint("gitFailed", "error: cannot pull with rebase: You have unstaged changes.")).toContain("Stash");
    expect(errorHint("gitFailed", "fatal: Not possible to fast-forward, aborting.")).toContain("Fast-forward");
    expect(errorHint("gitFailed", "git push failed\n ! [rejected]        main -> main (stale info)\nerror: failed to push some refs")).toContain("Fetch");
    expect(errorHint("gitFailed", " ! [rejected]        main -> main (remote ref updated since checkout)")).toContain("Pull");
    expect(errorHint("gitFailed", "git fetch failed\nHost key verification failed.\nfatal: Could not read from remote repository.")).toContain("git fetch를 한 번");
    expect(errorHint("gitFailed", "git pull failed\ngit@git.example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.")).toContain("ForwardAgent yes");
    expect(errorHint("gitFailed", "fatal: Authentication failed for 'https://git.example.com/a.git/'")).toContain("git 인증 설정");
    const diverged = "hint: You have divergent branches and need to specify how to reconcile them.\nfatal: Need to specify how to reconcile divergent branches.";
    const { isDivergentPull } = await import("./changes");
    expect(isDivergentPull(diverged)).toBe(true);
    expect(isDivergentPull("fatal: Not possible to fast-forward, aborting.")).toBe(false);
    expect(errorHint("gitFailed", diverged)).toContain("Rebase");
  });
});

describe("reflow", () => {
  it("joins hard-wrapped paragraphs but keeps lists and trailers", async () => {
    const { reflow } = await import("./text");
    expect(reflow("one two\nthree four\n\n- a\n- b\n\nSigned-off-by: X <x@example.com>")).toBe(
      "one two three four\n\n- a\n- b\n\nSigned-off-by: X <x@example.com>",
    );
  });
});

describe("isStaleStash", () => {
  it("only matches the server's stale-list refusal, not an apply conflict", async () => {
    const { isStaleStash } = await import("./commit");
    expect(isStaleStash({ code: "conflict", message: "The stash list changed; refresh and try again." })).toBe(true);
    expect(isStaleStash({ code: "conflict", message: "stash: CONFLICT (content): Merge conflict in a.txt" })).toBe(false);
    expect(isStaleStash({ code: "gitFailed", message: "The stash list changed" })).toBe(false);
  });
});

describe("emptyContinue", () => {
  it("is true only for a pick-style operation with nothing staged and no conflicts", async () => {
    const { emptyContinue } = await import("./commit");
    const base = { branch: "main", upstream: null, ahead: 0, behind: 0, staged: [], unstaged: [], operation: "revert" };
    const f = (kind: "modified" | "conflicted") => ({ path: "a.txt", oldPath: null, kind, added: 1, removed: 0 });
    expect(emptyContinue(base)).toBe(true);
    expect(emptyContinue({ ...base, operation: "cherry-pick" })).toBe(true);
    expect(emptyContinue({ ...base, operation: "merge" })).toBe(false);
    expect(emptyContinue({ ...base, staged: [f("modified")] })).toBe(false);
    expect(emptyContinue({ ...base, unstaged: [f("conflicted")] })).toBe(false);
    expect(emptyContinue(null)).toBe(false);
  });
});

describe("emptyDiffMessage", () => {
  it("explains a hunk-less diff by file kind", async () => {
    const { emptyDiffMessage } = await import("./changes");
    setLang("ko");
    expect(emptyDiffMessage("conflicted", false)).toContain("우리 것");
    expect(emptyDiffMessage("untracked", false)).toBe("빈 파일입니다.");
    expect(emptyDiffMessage("modified", false)).toContain("권한");
    expect(emptyDiffMessage("modified", true)).toContain("공백");
  });
});

describe("fmtBytes", () => {
  it("formats sizes", () => {
    expect(fmtBytes(512)).toBe("512 B");
    expect(fmtBytes(1536)).toBe("1.5 KB");
    expect(fmtBytes(104857600)).toBe("100 MB");
  });
});

describe("masking credentials in URLs", () => {
  it("hides the secret, keeps the user", () => {
    expect(maskUrl("https://sam:ghp_abc123@github.com/team/repo.git")).toBe("https://sam:•••@github.com/team/repo.git"); // release-scan-allow
    expect(maskUrl("https://ghp_abc123@git.example.com/x.git")).toBe("https://•••@git.example.com/x.git");
    expect(maskUrl("http://u:p@localhost:3000/a")).toBe("http://u:•••@localhost:3000/a");
    expect(maskUrl("ssh://git@git.example.com/x.git")).toBe("ssh://git@git.example.com/x.git");
    expect(maskUrl("git@git.example.com:team/x.git")).toBe("git@git.example.com:team/x.git");
    expect(maskUrl("https://git.example.com/x.git")).toBe("https://git.example.com/x.git");
    expect(urlHasSecret("https://t@h/x")).toBe(true);
    expect(urlHasSecret("https://h/x")).toBe(false);
  });
  it("masks URLs inside git output", () => {
    expect(maskUrlsInText("fatal: unable to access 'https://sam:tok@host/r.git/': 403\nTo http://tok@h/x")).toBe("fatal: unable to access 'https://sam:•••@host/r.git/': 403\nTo http://•••@h/x");
    expect(maskUrlsInText("no urls here")).toBe("no urls here");
  });
});
