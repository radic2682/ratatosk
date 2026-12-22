// What a conflicted file needs to know about the operation it is in: whether git's markers are
// still in the file, and which branch or commit each side of the merge editor really is.

/** git's own conflict markers, at the start of a line. */
export const hasConflictMarkers = (text: string) => /^<{7}( |\r?$)/m.test(text) && /^>{7}( |\r?$)/m.test(text);

/** Files git keeps in .git while an operation is in progress; null when missing. */
export interface OpFiles {
  /** MERGE_HEAD, CHERRY_PICK_HEAD, REVERT_HEAD or REBASE_HEAD: the commit being brought in. */
  head: string | null;
  /** MERGE_MSG. */
  message?: string | null;
  /** rebase-merge/onto and rebase-merge/head-name. */
  onto?: string | null;
  headName?: string | null;
}

/** The .git files to read for an operation (status.operation), in OpFiles' terms. */
export function opFilePaths(operation: string | null): Partial<Record<keyof OpFiles, string[]>> {
  if (operation === "merge") return { head: [".git/MERGE_HEAD"], message: [".git/MERGE_MSG"] };
  if (operation === "cherry-pick") return { head: [".git/CHERRY_PICK_HEAD"] };
  if (operation === "revert") return { head: [".git/REVERT_HEAD"] };
  if (operation === "rebase")
    return {
      head: [".git/REBASE_HEAD"],
      onto: [".git/rebase-merge/onto", ".git/rebase-apply/onto"],
      headName: [".git/rebase-merge/head-name", ".git/rebase-apply/head-name"],
    };
  return {};
}

export interface OpHead {
  operation: string | null;
  /** Checked-out branch; null when HEAD is detached. */
  branch: string | null;
  headSha: string | null;
  /** Local branches first, then remote ones. */
  branches: readonly { name: string; sha: string }[];
}

/** Names of the three sides; null where nothing reliable is known. */
export interface SideNames {
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

const short = (sha: string) => sha.slice(0, 7);
/** One full object name; anything else (an octopus MERGE_HEAD, an empty file) is not used. */
const oneSha = (text: string | null | undefined) => (text && /^[0-9a-f]{40,64}$/.test(text.trim()) ? text.trim() : null);

/** What the merge was asked to bring in, from the message git prepared ("Merge branch 'x' into y"). */
function mergedName(message: string | null | undefined): string | null {
  const m = /^Merge (?:remote-tracking )?branch '([^']+)'(?! of )/.exec(message ?? "");
  return m ? m[1] : null;
}

/**
 * Index stage 2 is "ours" and 3 "theirs". In a rebase git replays our commits on top of the other
 * branch, so stage 2 is the branch being rebased onto and stage 3 the commit being replayed.
 */
export function sideNames(o: OpHead, f: OpFiles): SideNames {
  const at = (sha: string) => o.branches.find((b) => b.sha === sha)?.name ?? short(sha);
  const here = o.branch ?? (o.headSha ? short(o.headSha) : null);
  const head = oneSha(f.head);
  const parent = head ? `${short(head)}^` : null;
  switch (o.operation) {
    case "merge":
      return { base: null, ours: here, theirs: mergedName(f.message) ?? (head ? at(head) : null) };
    case "cherry-pick":
      return { base: parent, ours: here, theirs: head ? short(head) : null };
    case "revert":
      return { base: head ? short(head) : null, ours: here, theirs: parent };
    case "rebase": {
      const onto = oneSha(f.onto);
      const from = f.headName?.trim().replace(/^refs\/heads\//, "");
      const replayed = [from && from !== "detached HEAD" ? from : null, head ? short(head) : null].filter(Boolean).join(" · ");
      return { base: parent, ours: onto ? at(onto) : null, theirs: replayed || null };
    }
    default:
      // A stash or patch applied with conflicts: only our own side is certain.
      return { base: null, ours: here, theirs: null };
  }
}
