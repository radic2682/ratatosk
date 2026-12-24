// Commit message helpers: co-author trailers, templates, and small git text bits.
import { t } from "../i18n";
import type { Status } from "../protocol";

export interface Person {
  name: string;
  email: string;
}

/** Appends `Co-authored-by:` trailers (once each), keeping one blank line before trailers. */
export function withCoAuthors(message: string, people: Person[]): string {
  if (!people.length) return message;
  const existing = new Set(
    [...message.matchAll(/^Co-authored-by:\s*.*<([^>]+)>\s*$/gim)].map((m) => m[1].toLowerCase()),
  );
  const add = people.filter((p) => !existing.has(p.email.toLowerCase())).map((p) => `Co-authored-by: ${p.name} <${p.email}>`);
  if (!add.length) return message;
  const body = message.trimEnd();
  const lastPara = body.slice(body.lastIndexOf("\n\n") + 2);
  const endsWithTrailers = /^[A-Za-z][\w-]*: .+$/m.test(lastPara) && lastPara.split("\n").every((l) => /^[A-Za-z][\w-]*: .+$/.test(l));
  return `${body}${endsWithTrailers ? "\n" : "\n\n"}${add.join("\n")}`;
}

/**
 * A commit message back into the commit box's parts (after undoing the commit): summary,
 * description, and the co-authors from `Co-authored-by:` trailers. `Signed-off-by:` lines are
 * dropped because the sign-off checkbox adds them again.
 */
export function splitMessage(message: string): { summary: string; description: string; coAuthors: Person[] } {
  const coAuthors: Person[] = [];
  const kept = message.split("\n").filter((line) => {
    const co = /^Co-authored-by:\s*(.*?)\s*<([^>]+)>\s*$/i.exec(line);
    if (co) {
      coAuthors.push({ name: co[1], email: co[2] });
      return false;
    }
    return !/^Signed-off-by:/i.test(line);
  });
  const text = kept.join("\n").replace(/^\s+|\s+$/g, "");
  const [summary, ...rest] = text.split("\n");
  return { summary: (summary ?? "").trim(), description: rest.join("\n").trim(), coAuthors };
}

/** commit.template text with `#` comment lines dropped, split into summary + description. */
export function parseTemplate(text: string): { summary: string; description: string } {
  const lines = text.split("\n").filter((l) => !l.startsWith("#"));
  const trimmed = lines.join("\n").replace(/^\s+|\s+$/g, "");
  const [summary, ...rest] = trimmed.split("\n");
  return { summary: (summary ?? "").trim(), description: rest.join("\n").trim() };
}

/** Distinct authors seen in loaded graph rows, most frequent first. */
export function recentAuthors(rows: { author: string; email: string }[], exclude?: string, limit = 12): Person[] {
  const count = new Map<string, { p: Person; n: number }>();
  for (const r of rows) {
    if (!r.email) continue;
    const key = r.email.toLowerCase();
    if (exclude && key === exclude.toLowerCase()) continue;
    const hit = count.get(key);
    if (hit) hit.n++;
    else count.set(key, { p: { name: r.author, email: r.email }, n: 1 });
  }
  return [...count.values()].sort((a, b) => b.n - a.n).slice(0, limit).map((x) => x.p);
}

/** POSIX single-quote for the remote shell. */
export function shellQuote(s: string): string {
  return /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
}

/** `ssh <target> -t 'cd <path> && exec $SHELL -l'` for the "copy ssh command" action. */
export function sshCommand(target: string, path: string): string {
  return `ssh ${target} -t ${shellQuote(`cd ${shellQuote(path)} && exec $SHELL -l`)}`;
}

/** Ignore patterns offered for a path: the file itself, its extension, its folder. */
export function ignoreOptions(path: string): string[] {
  const out = [path];
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  if (dot > 0) out.push(`*${name.slice(dot)}`);
  const dir = path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
  if (dir) out.push(dir);
  return out;
}

/** Display name for an operation in progress (glossary: Merge, Rebase, Cherry-pick, Revert). */
export function operationName(op: string): string {
  const known: Record<string, string> = { merge: "Merge", rebase: "Rebase", "cherry-pick": "Cherry-pick", revert: "Revert", bisect: "Bisect", am: t("패치 적용") };
  return known[op] ?? op;
}

/**
 * The server refused a stash apply/pop/drop because `stash@{n}` no longer is the stash the
 * client saw. A real conflict while applying is also code "conflict", so match the message.
 */
export function isStaleStash(err: { code: string; message: string }): boolean {
  return err.code === "conflict" && /stash list changed/i.test(err.message);
}

/**
 * A continue that can only fail as an empty commit: a pick-style operation (revert,
 * cherry-pick, rebase) with every conflict resolved and nothing staged.
 */
export function emptyContinue(status: Status | null | undefined): boolean {
  if (!status || !["revert", "cherry-pick", "rebase"].includes(status.operation ?? "")) return false;
  return status.staged.length === 0 && !status.unstaged.some((f) => f.kind === "conflicted");
}
