import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Markdown, parseBlocks, parseInline, safeUrl } from "./Markdown";
import { checkoutStart, defaultBase, localBranchName, pickRemote, serverUrl, splitUpstream, tokenPageUrl, unconnected } from "./util";
import type { RemoteForge } from "./api";

describe("markdown", () => {
  it("never renders raw HTML", () => {
    const html = renderToStaticMarkup(<Markdown source={'Hi <img src=x onerror=alert(1)> <script>alert(1)</script>\n\n<b>x</b>'} onLink={() => {}} />);
    expect(html).not.toContain("<img");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<b>");
    expect(html).toContain("&lt;img src=x onerror=alert(1)&gt;");
  });

  it("offers only http(s) links", () => {
    expect(safeUrl("https://example.com/a")).toBe("https://example.com/a");
    expect(safeUrl("javascript:alert(1)")).toBeNull();
    expect(safeUrl("data:text/html,x")).toBeNull();
    const nodes = parseInline("[a](javascript:alert(1)) and [b](https://example.com)");
    expect(nodes.filter((n) => n.kind === "link").map((n) => (n.kind === "link" ? n.url : ""))).toEqual([null, "https://example.com"]);
    const html = renderToStaticMarkup(<Markdown source="[x](javascript:alert(1))" onLink={() => {}} />);
    expect(html).not.toContain("<button");
    expect(html).not.toContain("href");
  });

  it("parses the common blocks", () => {
    const b = parseBlocks("# Title\n\npara one\nline two\n\n- a\n- [x] done\n\n1. one\n2. two\n\n```ts\nconst x = 1;\n```\n\n> quote\n\n---");
    expect(b.map((x) => x.kind)).toEqual(["h", "p", "list", "list", "code", "quote", "hr"]);
    const list = b[2];
    expect(list.kind === "list" && list.items[1]).toEqual({ text: "done", task: true });
    const code = b[4];
    expect(code.kind === "code" && code.text).toBe("const x = 1;");
  });

  it("formats inline code, bold and italics as elements", () => {
    const html = renderToStaticMarkup(<Markdown source="Use `x` **now** and *then* ~~not~~" onLink={() => {}} />);
    expect(html).toContain("<code>x</code>");
    expect(html).toContain("<strong>now</strong>");
    expect(html).toContain("<em>then</em>");
    expect(html).toContain("<del>not</del>");
  });
});

const rf = (p: Partial<RemoteForge>): RemoteForge => ({ name: "origin", url: "git@h:a/b.git", host: "h", kind: "gitea", accountId: "1", repo: "a/b", webUrl: null, ...p });

describe("forge helpers", () => {
  it("picks upstream, then origin, then any remote with an account", () => {
    expect(pickRemote([rf({ name: "origin" }), rf({ name: "upstream" })])?.name).toBe("upstream");
    expect(pickRemote([rf({ name: "fork" }), rf({ name: "origin" })])?.name).toBe("origin");
    expect(pickRemote([rf({ name: "origin", accountId: null })])).toBeNull();
    expect(unconnected([rf({ accountId: null, kind: "github" })])?.name).toBe("origin");
    expect(unconnected([rf({ accountId: null, kind: null })])).toBeNull();
  });

  it("normalizes server addresses and builds token links", () => {
    expect(serverUrl("github", "")).toBe("https://github.com");
    expect(serverUrl("gitea", "")).toBeNull();
    expect(serverUrl("gitlab", "git.example.com/gitlab/")).toBe("https://git.example.com/gitlab");
    expect(serverUrl("gitea", "http://git.example.com")).toBeNull();
    expect(serverUrl("gitea", "http://localhost:3000")).toBe("http://localhost:3000");
    for (const lan of ["http://10.0.0.5:3000", "http://172.20.1.1", "http://192.168.0.13:30143", "http://forge.local"]) expect(serverUrl("gitea", lan)).toBe(lan);
    expect(serverUrl("gitea", "http://172.32.0.1")).toBeNull();
    expect(serverUrl("gitea", "http://192.169.1.1")).toBeNull();
    expect(serverUrl("gitlab", "https://git.example.com/api/v4")).toBe("https://git.example.com");
    expect(tokenPageUrl("github", "")).toBe("https://github.com/settings/tokens/new?description=Ratatosk&scopes=repo");
    expect(tokenPageUrl("gitlab", "https://git.example.com")).toBe("https://git.example.com/-/user_settings/personal_access_tokens?name=Ratatosk&scopes=api");
    expect(tokenPageUrl("gitea", "https://forge.example.org")).toBe("https://forge.example.org/user/settings/applications");
  });

  it("chooses free local branch names", () => {
    expect(localBranchName("feature/x", 7, ["main"])).toBe("feature/x");
    expect(localBranchName("main", 7, ["main"])).toBe("pr-7");
    expect(localBranchName("main", 7, ["main", "pr-7"])).toBe("pr-7-2");
  });

  it("splits upstreams on the longest remote name", () => {
    expect(splitUpstream("origin/feature/a", ["origin"])).toEqual({ remote: "origin", branch: "feature/a" });
    expect(splitUpstream("team/fork/topic", ["team", "team/fork"])).toEqual({ remote: "team/fork", branch: "topic" });
    expect(splitUpstream(null, ["origin"])).toBeNull();
    expect(defaultBase(["dev", "master", "topic"], "topic")).toBe("master");
    expect(defaultBase(["topic"], "topic")).toBeNull();
  });
});

describe("PR checkout through the PR refspec", () => {
  it("starts the local branch from the fetched commit id, not origin/pr/N (no bogus upstream)", async () => {
    const { createMockForge } = await import("../bridge/mock/forge");
    const { MockRepo } = await import("../bridge/mock/repo");
    const forge = createMockForge();
    await forge.addAccount("gitea", "https://git.example.com", "token", []);
    const url = "git@git.example.com:team/ratatosk.git";
    const prs = await forge.listPrs(url, "open");
    const n = prs.items[0].number;
    const plan = await forge.checkoutPr(url, n, [{ name: "origin", url }]);
    expect(plan.fetchRefspecs).toEqual([`+refs/pull/${n}/head:refs/remotes/origin/pr/${n}`]);
    expect(plan.remoteBranch).toBe(`origin/pr/${n}`);
    // What the hook does: fetch with the refspecs, read Refs, start from the sha.
    const repo = new MockRepo("/home/dev/projects/ratatosk", "medium");
    repo.fetch(plan.remote, false, plan.fetchRefspecs);
    const start = checkoutStart(plan.remoteBranch, repo.refs().remotes);
    expect(start).toMatch(/^[0-9a-f]{40}$/);
    expect(localBranchName(`pr/${n}`, n, ["main"])).toBe(`pr/${n}`);
  });
  it("finds no start when the ref wasn't fetched", () => {
    expect(checkoutStart("origin/pr/9", [{ name: "origin", branches: [{ name: "origin/main", sha: "a".repeat(40) }] }])).toBeNull();
  });
});
