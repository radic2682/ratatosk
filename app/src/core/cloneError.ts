// Sorts a failed clone's git output into the hint the Clone dialog shows.
export type CloneErrorKind = "checkout" | "auth" | "other";

export function classifyCloneError(output: string): CloneErrorKind {
  // The repository arrived but a file could not be written (Windows names like nul, con, aux).
  if (/clone succeeded, but checkout failed/i.test(output) || /error: invalid path/i.test(output)) return "checkout";
  if (/permission denied|authentication failed|could not read username|could not read password/i.test(output)) return "auth";
  return "other";
}
