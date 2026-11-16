// Small pure helpers for the forge UI (tested in forge.test.ts).
import { readJson, writeJson } from "../core/storage";
import { t } from "../i18n";
import type { Account, CheckState, ForgeError, ForgeKind, RemoteForge } from "./api";

export const KIND_LABEL: Record<ForgeKind, string> = { github: "GitHub", gitlab: "GitLab", gitea: "Gitea / Forgejo" };

/** "Pull Request", or GitLab's "Merge Request". */
export const sectionTitle = (kind: ForgeKind | null) => (kind === "gitlab" ? "Merge Request" : "Pull Request");
/** Short form in sentences and buttons: PR / MR. */
export const prWord = (kind: ForgeKind | null) => (kind === "gitlab" ? "MR" : "PR");
/** "#12" or GitLab's "!12". */
export const prRef = (kind: ForgeKind | null, n: number) => (kind === "gitlab" ? `!${n}` : `#${n}`);

/** The remote whose PRs the sidebar lists: upstream, then origin, then any with an account. */
export function pickRemote(found: RemoteForge[]): RemoteForge | null {
  const withAccount = found.filter((r) => r.accountId && r.repo);
  const by = (name: string) => withAccount.find((r) => r.name === name);
  return by("upstream") ?? by("origin") ?? withAccount[0] ?? null;
}

/** A public forge remote with no account yet (offer to connect one). */
export function unconnected(found: RemoteForge[]): RemoteForge | null {
  return found.find((r) => !r.accountId && r.kind && r.repo) ?? null;
}

/** Plain http is allowed only on loopback and private-LAN hosts (same rule as the backend). */
export function plainHttpAllowed(hostname: string): boolean {
  const h = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h === "::1") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/** The server address to show and to build links from; empty input means the public server. */
export function serverUrl(kind: ForgeKind, input: string): string | null {
  let s = input.trim().replace(/\/+$/, "");
  if (!s) return kind === "github" ? "https://github.com" : kind === "gitlab" ? "https://gitlab.com" : null;
  if (!/^[a-z]+:\/\//i.test(s)) s = `https://${s}`;
  try {
    const u = new URL(s);
    if (u.protocol !== "https:" && !(u.protocol === "http:" && plainHttpAllowed(u.hostname))) return null;
    if (u.username || u.password || u.search || u.hash) return null;
    return `${u.protocol}//${u.host}${u.pathname.replace(/\/+$/, "").replace(/\/api\/v[134]$/, "")}`;
  } catch {
    return null;
  }
}

/** Where to make a personal access token, prefilled where the forge allows it. */
export function tokenPageUrl(kind: ForgeKind, input: string): string | null {
  const base = serverUrl(kind, input);
  if (!base) return null;
  if (kind === "github") return `${base.replace("://api.github.com", "://github.com")}/settings/tokens/new?description=Ratatosk&scopes=repo`;
  if (kind === "gitlab") return `${base}/-/user_settings/personal_access_tokens?name=Ratatosk&scopes=api`;
  return `${base}/user/settings/applications`;
}

/** What the token needs, per forge. */
export function tokenScopes(kind: ForgeKind): string {
  return kind === "github" ? "repo" : kind === "gitlab" ? "api" : t("저장소와 이슈 읽기·쓰기");
}

export function hostOf(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}

/** A local branch name for a checked-out PR that does not clash with existing branches. */
export function localBranchName(suggested: string, number: number, taken: string[]): string {
  const has = (n: string) => taken.includes(n);
  if (suggested && !has(suggested) && suggested !== "HEAD") return suggested;
  const base = `pr-${number}`;
  if (!has(base)) return base;
  for (let i = 2; ; i++) if (!has(`${base}-${i}`)) return `${base}-${i}`;
}

/** The pushed name and remote of a local branch from its upstream (`origin/feature` → origin, feature). */
export function splitUpstream(upstream: string | null | undefined, remoteNames: string[]): { remote: string; branch: string } | null {
  if (!upstream) return null;
  // Remote names may contain "/": take the longest that matches.
  const r = [...remoteNames].sort((a, b) => b.length - a.length).find((n) => upstream.startsWith(`${n}/`));
  return r ? { remote: r, branch: upstream.slice(r.length + 1) } : null;
}

/** Base branch to offer: main, master, develop, else the first. */
export function defaultBase(branches: string[], head: string): string | null {
  const others = branches.filter((b) => b !== head && b !== "HEAD");
  return ["main", "master", "develop", "trunk"].find((b) => others.includes(b)) ?? others[0] ?? null;
}

export const CHECK_LABEL = (): Record<CheckState, string> => ({
  success: t("검사 통과"),
  failure: t("검사 실패"),
  pending: t("검사 중"),
  none: t("검사 없음"),
});

/** The error sentence plus a short hint for codes the user can act on. */
export function errorLine(e: ForgeError): string {
  if (e.code === "rateLimited" && e.retryAfter) {
    const min = Math.ceil(e.retryAfter / 60);
    return e.retryAfter < 90 ? t("요청이 너무 많습니다. {n}초 뒤에 다시 시도하세요.", { n: e.retryAfter }) : t("요청이 너무 많습니다. {n}분 뒤에 다시 시도하세요.", { n: min });
  }
  return e.message;
}

// Repositories seen per account, for 설정 → 계정 ("covers"). Local only: names, no URLs.
const SEEN_KEY = "ratatosk.forge.seen";
export function rememberRepo(accountId: string, repo: string) {
  const all = readJson<Record<string, string[]>>(SEEN_KEY, {});
  const list = all[accountId] ?? [];
  if (list[0] === repo) return;
  all[accountId] = [repo, ...list.filter((r) => r !== repo)].slice(0, 12);
  writeJson(SEEN_KEY, all);
}
export function seenRepos(accountId: string): string[] {
  return readJson<Record<string, string[]>>(SEEN_KEY, {})[accountId] ?? [];
}
export function forgetRepos(accountId: string) {
  const all = readJson<Record<string, string[]>>(SEEN_KEY, {});
  delete all[accountId];
  writeJson(SEEN_KEY, all);
}

export const accountLabel = (a: Account) => `${a.login}@${hostOf(a.baseUrl)}`;

/**
 * Start point for a PR checkout that came in through the PR refspec: the fetched commit's id
 * (`origin/pr/7` → its sha), so CreateBranch sets no upstream. null when the ref isn't there.
 */
export function checkoutStart(remoteBranch: string, remotes: { name: string; branches: { name: string; sha: string }[] }[]): string | null {
  for (const r of remotes) {
    const b = r.branches.find((x) => x.name === remoteBranch);
    if (b && /^[0-9a-f]{40,64}$/.test(b.sha)) return b.sha;
  }
  return null;
}
