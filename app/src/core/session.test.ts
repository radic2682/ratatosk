import { describe, expect, it } from "vitest";
import { splitMessage } from "./commit";
import { DEFAULT_PREFS, sanitizePrefs } from "./prefs";
import { parseSession, repoName, sessionOf } from "./session";
import { shortAbsTime } from "./time";
import { reservedEmail } from "../ui/avatars";

describe("session restore", () => {
  it("keeps target, repo path and the selected tab; skips blank and example tabs", () => {
    const s = sessionOf(
      [
        { id: "t1" },
        { id: "t2", target: "dev-server", path: "/home/dev/app" },
        { id: "t3", target: "ratatosk:example", path: "~/projects/ratatosk", demo: true },
        { id: "t4", target: "dev@10.0.0.5:2222" },
      ],
      "t4",
    );
    expect(s).toEqual({ tabs: [{ target: "dev-server", path: "/home/dev/app" }, { target: "dev@10.0.0.5:2222" }], active: 1 });
  });

  it("selects the first tab when the active one isn't saved", () => {
    expect(sessionOf([{ id: "a", target: "h" }, { id: "b" }], "b")?.active).toBe(0);
  });

  it("returns null when nothing is worth restoring", () => {
    expect(sessionOf([{ id: "t1" }], "t1")).toBeNull();
    expect(sessionOf([{ id: "t1", target: "x", demo: true }], "t1")).toBeNull();
  });

  it("only ever stores targets and paths", () => {
    const s = sessionOf([{ id: "t", target: "h", path: "/r", ...({ password: "hunter2", sessionId: "s1" } as object) }], "t");
    expect(JSON.stringify(s)).toBe('{"tabs":[{"target":"h","path":"/r"}],"active":0}');
  });

  it("parses saved data defensively", () => {
    expect(parseSession(null)).toBeNull();
    expect(parseSession({ tabs: "x" })).toBeNull();
    expect(parseSession({ tabs: [{ target: "" }, { path: "/x" }] })).toBeNull();
    expect(parseSession({ tabs: [{ target: "h", path: 3 }, { target: "g", path: "/r" }], active: 7 })).toEqual({ tabs: [{ target: "h" }, { target: "g", path: "/r" }], active: 0 });
    expect(parseSession({ tabs: [{ target: "h" }, { target: "g" }], active: 1 })?.active).toBe(1);
  });

  it("names a repo by its last path segment", () => {
    expect(repoName("/home/dev/repos/app/")).toBe("app");
    expect(repoName("~/projects/ratatosk")).toBe("ratatosk");
  });
});

describe("prefs", () => {
  it("drops unknown keys and bad values", () => {
    expect(sanitizePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs({ restoreSession: false, defaultPull: "rebase", dateFormat: "absolute", showSha: "yes", extra: 1 })).toEqual({
      ...DEFAULT_PREFS,
      restoreSession: false,
      defaultPull: "rebase",
      dateFormat: "absolute",
    });
    expect(sanitizePrefs({ defaultPull: "octopus" }).defaultPull).toBe("default");
    expect(sanitizePrefs({ graphOrder: "authorDate" }).graphOrder).toBe("authorDate");
    expect(sanitizePrefs({ graphOrder: "random" }).graphOrder).toBe("topo");
  });
});

describe("short absolute dates", () => {
  const now = new Date(2026, 10, 15, 18, 0).getTime() / 1000;
  it("shows the time today, month-day this year, the full date before", () => {
    expect(shortAbsTime(new Date(2026, 10, 15, 9, 5).getTime() / 1000, now)).toBe("09:05");
    expect(shortAbsTime(new Date(2026, 2, 2, 9, 5).getTime() / 1000, now)).toBe("03-02");
    expect(shortAbsTime(new Date(2025, 11, 31, 23, 0).getTime() / 1000, now)).toBe("2025-12-31");
  });
});

describe("splitMessage", () => {
  it("puts an undone commit's message back into the box's parts", () => {
    const msg = "Fix scroll\n\nLonger text.\n\nCo-authored-by: Sam Lee <sam@example.com>\nSigned-off-by: Alex Kim <alex@example.com>";
    expect(splitMessage(msg)).toEqual({ summary: "Fix scroll", description: "Longer text.", coAuthors: [{ name: "Sam Lee", email: "sam@example.com" }] });
    expect(splitMessage("One line")).toEqual({ summary: "One line", description: "", coAuthors: [] });
  });
});

describe("reserved email domains", () => {
  it("never asks Gravatar for documentation-only addresses", () => {
    expect(reservedEmail("alex@example.com")).toBe(true);
    expect(reservedEmail("a@mail.example.org")).toBe(true);
    expect(reservedEmail("a@host.invalid")).toBe(true);
    expect(reservedEmail("a@box.test")).toBe(true);
    expect(reservedEmail("a@company.com")).toBe(false); // release-scan-allow
    expect(reservedEmail("a@notexample.com")).toBe(false); // release-scan-allow
  });
});
