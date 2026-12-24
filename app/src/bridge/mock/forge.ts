// Mock forge for the browser and tests: one Gitea-style server at https://git.example.com
// (the mock repos' origin host) with sample pull requests and issues. No network.
// Open the app at #demo=forge to start with an account connected.
import { mockAvatarUrl } from "./avatars";
import { createMockReview } from "./forgeReview";
import type { Account, CheckoutPlan, ForgeApi, ForgeError, ForgeRepo, Issue, LpItem, PrDetail, PrSummary, RemoteForge } from "../../forge/api";

const wait = (ms = 250) => new Promise((r) => setTimeout(r, ms));
const fail = (e: ForgeError): never => {
  throw e;
};

const now = Date.now();
const ago = (min: number) => new Date(now - min * 60_000).toISOString();

const BODY = `## What changed

The lane layout now reuses free columns, so wide histories stay **narrow**. See \`lanes.ts\` and the [design note](https://git.example.com/team/ratatosk/wiki/lanes).

- Reuse the leftmost free lane
- Keep merge edges straight when possible
- [x] Tests for octopus merges
- [ ] Benchmarks on git.git

\`\`\`ts
const lane = free.shift() ?? lanes.length;
\`\`\`

> Raw HTML stays text: <img src=x onerror=alert(1)> <b>not bold</b>

1. Fetch
2. Check out the branch`;

function makePrs(): PrDetail[] {
  const base = (n: number, p: Partial<PrDetail>): PrDetail => ({
    number: n,
    title: "",
    author: "mina",
    state: "open",
    draft: false,
    head: `feature/${n}`,
    base: "main",
    headSha: n.toString(16).padStart(40, "0"),
    updatedAt: ago(n * 37),
    webUrl: `https://git.example.com/team/ratatosk/pulls/${n}`,
    checks: "none",
    comments: 0,
    body: BODY,
    createdAt: ago(n * 300),
    review: "none",
    checkList: [],
    commentCount: 0,
    additions: 120,
    deletions: 34,
    changedFiles: 6,
    mergeable: true,
    headRepo: null,
    ...p,
  });
  return [
    base(42, {
      title: "Reuse free lanes in the graph layout",
      head: "feature/lane-reuse",
      checks: "success",
      review: "approved",
      comments: 5,
      commentCount: 5,
      checkList: [
        { name: "build (linux)", state: "success", url: "https://git.example.com/team/ratatosk/actions/runs/7" },
        { name: "build (windows)", state: "success", url: null },
      ],
    }),
    base(41, {
      title: "Show ahead and behind counts for every local branch in the sidebar",
      author: "jun",
      head: "sidebar-counts",
      checks: "failure",
      review: "changesRequested",
      comments: 3,
      commentCount: 3,
      checkList: [
        { name: "build (linux)", state: "failure", url: "https://git.example.com/team/ratatosk/actions/runs/6" },
        { name: "lint", state: "success", url: null },
      ],
    }),
    base(39, { title: "WIP: Blame view with syntax colors", draft: true, author: "sora", head: "blame-colors", checks: "pending", checkList: [{ name: "build (linux)", state: "pending", url: null }] }),
    base(37, { title: "Fix stash list order after pop", author: "dev-contrib", head: "fix/stash-order", headRepo: "dev-contrib/ratatosk", body: "Small fix.\n\nCloses #12." }),
  ];
}

const ISSUES: Issue[] = [
  { number: 44, title: "Graph jumps when a fetch adds commits above the selection", author: "jun", state: "open", labels: ["bug"], comments: 2, updatedAt: ago(90), webUrl: "https://git.example.com/team/ratatosk/issues/44" },
  { number: 40, title: "Remember the sidebar width per window", author: "mina", state: "open", labels: ["ui", "good first issue"], comments: 0, updatedAt: ago(600), webUrl: "https://git.example.com/team/ratatosk/issues/40" },
  { number: 12, title: "Stash list shows the wrong order after pop", author: "sora", state: "open", labels: [], comments: 6, updatedAt: ago(3000), webUrl: "https://git.example.com/team/ratatosk/issues/12" },
];

// `#demo=picker&repos` connects two accounts (a GitHub-style and a Forgejo-style one) for the Clone
// dialog's repository list; `&repoerr` makes every list read without `refresh` fail (retry works).
const hashHas = (re: RegExp) => typeof location !== "undefined" && re.test(location.hash);
const withRepos = hashHas(/[#&]repos(?![a-z-])/);
const repoErrOnce = hashHas(/[#&]repoerr(?![a-z-])/);

// [name, description, flags (p private, f fork, a archived), minutes ago]
type RepoSpec = [string, string | null, string, number];
function makeRepos(host: string, specs: RepoSpec[]): ForgeRepo[] {
  return specs.map(([fullName, description, flags, min]) => ({
    fullName,
    description,
    private: flags.includes("p"),
    fork: flags.includes("f"),
    archived: flags.includes("a"),
    sshUrl: `git@${host}:${fullName}.git`,
    httpsUrl: `https://${host}/${fullName}.git`,
    updatedAt: ago(min),
    webUrl: `https://${host}/${fullName}`,
  }));
}

const REPOS: Record<string, ForgeRepo[]> = {
  "mock-gh": makeRepos("github.com", [
    ["dev/notes", "Plain-text notes and snippets", "p", 12],
    ["dev/dotfiles", "Shell and editor settings", "", 95],
    ["dev/sandbox", null, "", 600],
    ["dev/ratatosk-fork", "A fork used for experiments", "f", 2500],
    ["acme-labs/api-gateway", "Routes requests to the internal services", "p", 4000],
    ["acme-labs/web-client", "Browser client for the dashboard", "", 9000],
    ["acme-labs/legacy-importer", "Old CSV importer, kept for reference", "a", 90000],
  ]),
  "mock-fj": makeRepos("forge.example.org", [
    ["dev/homelab", "Compose files for the home server", "p", 30],
    ["dev/blog", "Static site sources", "", 300],
    ["club/scoreboard", "Live scores for the club nights", "", 1500],
    ["club/newsletter", null, "p", 7000],
    ["club/old-site", "Replaced by the new site", "a", 120000],
    ["dev/tools-mirror", "Mirror of a small tools repo", "f", 20000],
  ]),
};

// Read-only views (복사본 만들기): `&viewerr` makes the first read fail with a login error, `&viewslow` keeps it
// running for ~20 s so the cancel button can be tried. The copy lives under a made-up view-cache folder.
const viewErr = hashHas(/[#&]viewerr(?![a-z-])/);
const viewSlow = hashHas(/[#&]viewslow(?![a-z-])/);
export const MOCK_VIEW_ROOT = "C:\\Users\\dev\\AppData\\Local\\ratatosk\\view-cache";
const viewKey = (accountId: string, fullName: string) => `${accountId}|${fullName}`;

const preset = typeof location !== "undefined" && /demo=(forge|accounts|launchpad|prreview)/.test(location.hash);

export function createMockForge(): ForgeApi {
  const viewCancelled = new Set<string>();
  let viewFailed = false;
  let accounts: Account[] = withRepos
    ? [
        { id: "mock-gh", kind: "github", baseUrl: "https://github.com", login: "dev", hosts: [] },
        { id: "mock-fj", kind: "gitea", baseUrl: "https://forge.example.org", login: "dev", hosts: [] },
      ]
    : preset
      ? [{ id: "mock-1", kind: "gitea", baseUrl: "https://git.example.com", login: "dev", hosts: [] }]
      : [];
  const prs = makePrs();
  const host = (u: string) => /^(?:[\w+-]+:\/\/)?(?:[^@/]+@)?([^:/]+)/.exec(u)?.[1]?.toLowerCase() ?? "";
  const repoOf = (u: string) => /[:/]([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/.exec(u)?.[1] ?? null;
  const accountFor = (url: string) => accounts.find((a) => host(a.baseUrl) === host(url) || a.hosts.includes(host(url)));
  const need = (url: string) => accountFor(url) ?? fail({ code: "noAccount", message: "이 저장소의 서버에 연결된 계정이 없습니다. 설정의 계정에서 연결하세요." });
  const summary = (p: PrDetail): PrSummary => ({ ...p });
  const reviews = new Map<number, ReturnType<typeof createMockReview>>();
  const review = (url: string, n: number) => {
    const a = need(url);
    let r = reviews.get(n);
    if (!r) reviews.set(n, (r = createMockReview(n, prs.find((p) => p.number === n)?.author ?? "", () => a.login, ago)));
    return r;
  };

  return {
    async accounts() {
      return accounts.map((a) => ({ ...a }));
    },
    async addAccount(kind, baseUrl, token, hosts) {
      await wait(500);
      const url = (baseUrl.trim() || (kind === "github" ? "https://github.com" : kind === "gitlab" ? "https://gitlab.com" : "")).replace(/\/+$/, "");
      if (!/^https:\/\/[\w.-]+(:\d+)?(\/[\w./-]*)?$/.test(url)) fail({ code: "invalid", message: "서버 주소가 올바르지 않습니다. https://로 시작하는 주소를 넣으세요." });
      if (!token.trim()) fail({ code: "invalid", message: "토큰을 넣으세요." });
      if (token.trim() === "bad") fail({ code: "auth", message: "토큰이 맞지 않거나 만료되었습니다. 새 토큰으로 계정을 다시 연결하세요.", detail: "HTTP 401: Bad credentials" });
      const old = accounts.find((a) => a.kind === kind && a.baseUrl === url);
      // Connecting a server again keeps its host names unless new ones are given.
      const given = hosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
      const a: Account = { id: old?.id ?? `mock-${Date.now()}`, kind, baseUrl: url, login: "dev", hosts: old && !given.length ? old.hosts : given };
      accounts = old ? accounts.map((x) => (x.id === a.id ? a : x)) : [...accounts, a];
      return { ...a };
    },
    async removeAccount(id) {
      await wait(100);
      accounts = accounts.filter((a) => a.id !== id);
    },
    async setAccountHosts(id, hosts) {
      const a = accounts.find((x) => x.id === id) ?? fail({ code: "noAccount", message: "no account" });
      a.hosts = hosts.map((h) => h.trim().toLowerCase()).filter(Boolean);
      return { ...a };
    },
    async detect(remotes) {
      return remotes.flatMap((r): RemoteForge[] => {
        if (!r.url) return [];
        const h = host(r.url);
        const a = accountFor(r.url);
        const known = h === "github.com" ? "github" : h === "gitlab.com" ? "gitlab" : h === "codeberg.org" ? "gitea" : null;
        const repo = repoOf(r.url);
        const kind = a?.kind ?? known;
        return [{ name: r.name, url: r.url, host: h, kind, accountId: a?.id ?? null, repo: kind ? repo : null, webUrl: kind && repo ? `${a?.baseUrl ?? `https://${h}`}/${repo}` : null }];
      });
    },
    async listPrs(url, state = "open") {
      need(url);
      await wait();
      return { items: prs.filter((p) => state === "all" || (state === "open" ? p.state === "open" : p.state !== "open")).map(summary), truncated: false };
    },
    async prDetail(url, number) {
      need(url);
      await wait(350);
      return { ...(prs.find((p) => p.number === number) ?? fail({ code: "notFound", message: "찾지 못했습니다. 저장소 주소와 토큰의 권한을 확인하세요.", detail: "HTTP 404" })) };
    },
    async prComments(url, number) {
      const r = review(url, number);
      await wait();
      return r.conversation();
    },
    async prFiles(url, number) {
      const r = review(url, number);
      await wait();
      return r.files();
    },
    async addPrComment(input) {
      const r = review(input.remoteUrl, input.number);
      await wait();
      r.add(input);
    },
    async submitReview(input) {
      const r = review(input.remoteUrl, input.number);
      await wait(400);
      const done = r.submit(input);
      const p = prs.find((x) => x.number === input.number);
      if (p && input.event !== "comment") p.review = input.event === "approve" ? "approved" : "changesRequested";
      return done;
    },
    async createPr(pr) {
      need(pr.remoteUrl);
      await wait(400);
      if (prs.some((p) => p.head === pr.head && p.state === "open")) fail({ code: "conflict", message: "이미 있거나 지금 상태와 맞지 않습니다. 자세히를 확인하세요.", detail: `HTTP 409: pull request already exists for ${pr.head}` });
      const n = Math.max(...prs.map((p) => p.number)) + 1;
      const p: PrDetail = { ...prs[0], number: n, title: pr.title, head: pr.head, base: pr.base, body: pr.body, draft: pr.draft, author: "dev", checks: "pending", review: "none", comments: 0, commentCount: 0, checkList: [], updatedAt: new Date().toISOString(), webUrl: `https://git.example.com/team/ratatosk/pulls/${n}` };
      prs.unshift(p);
      return summary(p);
    },
    async listIssues(url) {
      need(url);
      await wait();
      return { items: ISSUES.map((i) => ({ ...i })), truncated: false };
    },
    // Like the real backend: only for remotes on a connected account's server; no account, no photo.
    async avatar(q) {
      if (!q.remoteUrls.some((u) => accountFor(u))) return null;
      await wait(60);
      return mockAvatarUrl(q.email);
    },
    async listRepos(accountId, refresh) {
      await wait(300);
      if (!accounts.some((a) => a.id === accountId)) fail({ code: "noAccount", message: "이 저장소의 서버에 연결된 계정이 없습니다. 설정의 계정에서 연결하세요." });
      // Plain reads fail (the Clone dialog and the connect screen both read); 다시 시도 and the refresh button read with `refresh` and work.
      if (repoErrOnce && !refresh) {
        fail({ code: "network", message: "서버에 연결하지 못했습니다. 주소와 네트워크를 확인하세요.", detail: "error sending request for url (https://forge.example.org/api/v1/user/repos)" });
      }
      return (REPOS[accountId] ?? []).map((r) => ({ ...r }));
    },
    async openView(accountId, fullName) {
      if (!accounts.some((a) => a.id === accountId)) fail({ code: "noAccount", message: "이 저장소의 서버에 연결된 계정이 없습니다. 설정의 계정에서 연결하세요." });
      const key = viewKey(accountId, fullName);
      viewCancelled.delete(key);
      for (let i = 0; i < (viewSlow ? 200 : 3); i++) {
        await wait(100);
        if (viewCancelled.delete(key)) fail({ code: "cancelled", message: "취소했습니다." });
      }
      if (viewErr && !viewFailed) {
        viewFailed = true;
        fail({ code: "auth", message: "토큰이 맞지 않거나 만료되었습니다. 새 토큰으로 계정을 다시 연결하세요.", detail: "fatal: Authentication failed for 'https://github.com/dev/notes.git/'" });
      }
      return { path: `${MOCK_VIEW_ROOT}\\${accountId}\\${fullName.replace(/[^\w.-]/g, "_")}-0a1b2c3d.git` };
    },
    async cancelView(accountId, fullName) {
      viewCancelled.add(viewKey(accountId, fullName));
    },
    async launchpad() {
      await wait(450);
      return {
        accounts: accounts.map((a) => {
          const item = (repo: string, p: Partial<LpItem> & { number: number; title: string }): LpItem => ({
            repo,
            author: "mina",
            updatedAt: ago(p.number * 11),
            webUrl: `${a.baseUrl}/${repo}/pulls/${p.number}`,
            draft: false,
            isPr: true,
            checks: null,
            review: null,
            labels: [],
            remoteUrl: `${a.baseUrl}/${repo}.git`,
            ...p,
          });
          const fromPr = (n: number, extra: Partial<LpItem> = {}) => {
            const p = prs.find((x) => x.number === n)!;
            return item("team/ratatosk", { number: n, title: p.title, author: p.author, draft: p.draft, updatedAt: p.updatedAt, ...extra });
          };
          return {
            accountId: a.id,
            kind: a.kind,
            baseUrl: a.baseUrl,
            login: a.login,
            reviewRequested: [fromPr(42), fromPr(41), item("team/firmware", { number: 18, title: "Raise the watchdog timeout on slow boards", author: "jun" })],
            mine: [fromPr(39, { author: "dev", checks: "pending", review: "none" }), item("team/ratatosk", { number: 36, title: "Keep the selected row in view after a fetch", author: "dev", checks: "success", review: "approved" }), item("team/ml-pipeline", { number: 7, title: "Cache tokenizer downloads", author: "dev", checks: "failure", review: "changesRequested" })],
            issues: ISSUES.slice(0, 2).map((i) => item("team/ratatosk", { number: i.number, title: i.title, author: i.author, labels: i.labels, isPr: false, updatedAt: i.updatedAt, webUrl: i.webUrl })),
            truncated: false,
            error: null,
          };
        }),
      };
    },
    async checkoutPr(url, number, remotes): Promise<CheckoutPlan> {
      need(url);
      await wait(200);
      const p = prs.find((x) => x.number === number) ?? fail({ code: "notFound", message: "찾지 못했습니다." });
      const origin = remotes.find((r) => r.url === url)?.name ?? "origin";
      if (p.headRepo) {
        const name = p.headRepo.split("/")[0];
        const exists = remotes.some((r) => r.name === name);
        // The mock repo has no fork branches; start from main so the flow completes.
        return {
          number,
          refspec: `pull/${number}/head`,
          remote: origin,
          addRemote: null,
          fetchRefspecs: [`+refs/pull/${number}/head:refs/remotes/${origin}/pr/${number}`],
          remoteBranch: `${origin}/pr/${number}`,
          branch: p.head,
          fallback: { remote: exists ? name : name, addRemote: exists ? null : { name, url: `git@git.example.com:${p.headRepo}.git` }, remoteBranch: `${origin}/main` },
        };
      }
      return { number, refspec: `pull/${number}/head`, remote: origin, addRemote: null, fetchRefspecs: [`+refs/pull/${number}/head:refs/remotes/${origin}/pr/${number}`], remoteBranch: `${origin}/pr/${number}`, branch: p.head };
    },
  };
}
