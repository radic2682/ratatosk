// Sample review data for the mock forge: comments, threads and changed files of pull request 42.
import type { Conversation, ForgeError, NewComment, NewReview, PrComment, PrFiles, PrThread, Submitted } from "../../forge/api";

const FILES: PrFiles = {
  truncated: false,
  files: [
    {
      path: "app/src/core/lanes.ts",
      oldPath: null,
      status: "modified",
      additions: 6,
      deletions: 2,
      binary: false,
      patch: `@@ -12,9 +12,11 @@ export function assignLanes(commits: Commit[]) {
   const lanes: (string | null)[] = [];
+  const free: number[] = [];
   for (const c of commits) {
     let lane = lanes.indexOf(c.sha);
-    if (lane < 0) lane = lanes.length;
-    lanes[lane] = c.parents[0] ?? null;
+    if (lane < 0) lane = free.shift() ?? lanes.length;
+    // A lane with no parent left to wait for can be reused.
+    lanes[lane] = c.parents[0] ?? null;
+    if (lanes[lane] === null) free.push(lane);
     for (const p of c.parents.slice(1)) {
       if (!lanes.includes(p)) lanes.push(p);
     }
@@ -40,4 +42,5 @@ export function laneWidth(lanes: number) {
 export function laneWidth(lanes: number) {
   const gap = 14;
+  const pad = 8;
-  return lanes * gap;
+  return lanes * gap + pad;
 }`,
    },
    {
      path: "app/src/core/lanes.test.ts",
      oldPath: null,
      status: "added",
      additions: 6,
      deletions: 0,
      binary: false,
      patch: `@@ -0,0 +1,6 @@
+import { expect, test } from "vitest";
+import { assignLanes } from "./lanes";
+
+test("a finished lane is used again", () => {
+  expect(assignLanes(history).width).toBe(2);
+});`,
    },
    { path: "app/src/repo/Graph.tsx", oldPath: null, status: "modified", additions: 1, deletions: 1, binary: false, patch: "@@ -8,3 +8,3 @@ import { assignLanes } from \"../core/lanes\";\n const ROW = 28;\n-const GAP = 12;\n+const GAP = 14;\n const DOT = 4;" },
    { path: "app/src/ui/laneColors.ts", oldPath: "app/src/ui/colors.ts", status: "renamed", additions: 0, deletions: 0, binary: false, patch: null },
    { path: "README.md", oldPath: null, status: "modified", additions: 1, deletions: 0, binary: false, patch: "@@ -3,2 +3,3 @@\n A Git GUI.\n+Finished lanes are reused.\n " },
    { path: "docs/lanes.png", oldPath: null, status: "added", additions: 0, deletions: 0, binary: true, patch: null },
  ],
};

export function createMockReview(number: number, author: string, login: () => string, ago: (min: number) => string) {
  let seq = 100;
  const c = (who: string, body: string, min: number, verdict: PrComment["verdict"] = null): PrComment => ({ id: String(++seq), author: who, body, createdAt: ago(min), verdict });
  const thread = (comments: PrComment[], p: Partial<PrThread> = {}): PrThread => ({ id: comments[0].id, path: null, oldPath: null, line: null, side: "new", outdated: false, resolved: false, canReply: false, comments, ...p });
  const threads: PrThread[] =
    number === 42
      ? [
          thread([c("jun", "The layout is much narrower on my repo. Did you try it on a history with **many octopus merges**?", 1400)]),
          thread([c("sora", "Why not keep `free` sorted? `shift()` takes the oldest lane, not the leftmost one.", 900), c("mina", "Good catch. Lanes are freed left to right here, but a sort makes it obvious.", 840)], {
            path: "app/src/core/lanes.ts",
            line: 16,
            canReply: true,
          }),
          thread([c("jun", "This drops the old fallback. Fine by me.", 700)], { path: "app/src/core/lanes.ts", line: 15, side: "old", canReply: true, resolved: true }),
          thread([c("sora", "Looks right to me. One question about the lane order above.", 660, "approved")]),
        ]
      : [];
  const perm = (detail: string): never => {
    throw { code: "invalid", message: "서버가 요청을 거절했습니다. 자세히를 열어 이유를 확인하세요.", detail } as ForgeError;
  };

  return {
    conversation: (): Conversation => ({ threads: structuredClone(threads), truncated: false }),
    files: (): PrFiles => structuredClone(number === 42 ? FILES : { files: [], truncated: false }),
    add(input: NewComment) {
      const comment = c(login(), input.body, 0);
      const old = threads.find((t) => t.id === input.threadId);
      if (old) old.comments.push(comment);
      else if (input.at)
        threads.push(thread([comment], { path: input.at.path, line: input.at.newLine ?? input.at.oldLine, side: input.at.newLine !== null ? "new" : "old", canReply: true }));
      else threads.push(thread([comment]));
    },
    submit(r: NewReview): Submitted {
      // `&reviewerr`: approval refused, as GitHub does for your own pull request.
      if (r.event !== "comment" && (author === login() || /[#&]reviewerr/.test(globalThis.location?.hash ?? ""))) perm("HTTP 422: Review Can not approve your own pull request");
      for (const x of r.comments) this.add({ remoteUrl: r.remoteUrl, number: r.number, body: x.body, headSha: r.headSha, at: x, threadId: null });
      if (r.body.trim() || r.event !== "comment")
        threads.push(thread([c(login(), r.body, 0, r.event === "approve" ? "approved" : r.event === "requestChanges" ? "changesRequested" : "commented")]));
      return { posted: r.comments.length, bodyPosted: !!r.body.trim() };
    },
  };
}
