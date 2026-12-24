// Bisect (finding the commit a bug arrived in): what the graph and the banner show for a state.
import type { BisectState } from "../protocol";

/** The chip a commit carries in the graph while bisecting. */
export type BisectTag = "bad" | "good" | "skip" | "test" | "first";

export function bisectPhase(s: BisectState): "needGood" | "needBad" | "testing" | "found" | "unsure" {
  if (s.firstBad) return "found";
  if (s.suspects.length) return "unsure";
  if (!s.good.length) return "needGood";
  if (!s.bad) return "needBad";
  return "testing";
}

export function bisectTags(s: BisectState | null | undefined): ReadonlyMap<string, BisectTag> | undefined {
  if (!s) return undefined;
  const tags = new Map<string, BisectTag>();
  // later entries win
  if (s.current && bisectPhase(s) === "testing") tags.set(s.current, "test");
  for (const sha of s.skipped) tags.set(sha, "skip");
  for (const sha of s.good) tags.set(sha, "good");
  if (s.bad) tags.set(s.bad, "bad");
  if (s.firstBad) tags.set(s.firstBad, "first");
  return tags;
}

/** Why git or the server refused, for the errors the app can say something useful about. */
export function bisectRefusal(message: string): "dirty" | "order" | null {
  if (/uncommitted changes|would be overwritten/i.test(message)) return "dirty";
  if (/older than the bad|not ancestors of the bad|merge base .* is bad/i.test(message)) return "order";
  return null;
}
