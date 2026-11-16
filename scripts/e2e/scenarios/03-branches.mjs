// Branches, sync, history operations, stash, tags, remotes, undo — checked with git on the server.
import { DIALOG, GRAPH, PANEL, SIDE, TOOLBAR, confirmIf, fillField, graphRow, openSandbox, serverUntil, settle, sideRow } from "../lib/app.mjs";

const tbText = (text) => ({ sel: `${TOOLBAR} button.tb`, text });
const head = (c, repo) => c.git(repo, "symbolic-ref --short -q HEAD || git rev-parse --short HEAD");
const subj = (c, repo, rev = "HEAD") => c.git(repo, `log -1 --format=%s ${rev}`);
/** Stashes the sandbox's work in progress on the server, for operations that need a clean tree. */
const cleanTree = (c, repo) => c.sh(`cd ${c.q(repo)} && git stash -u -q && git stash drop -q`);

export default [
  {
    id: "branch.create",
    area: "Branches",
    title: "Create a branch from the toolbar (create + switch)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-create");
      await c.ui.click({ role: "button", name: "새 브랜치", within: TOOLBAR });
      await fillField(c.ui, "", "e2e/new branch");
      await c.ui.dialogButton("만들기");
      await serverUntil(() => head(c, repo) === "e2e/new-branch", "HEAD on the new branch (spaces became dashes)");
      c.eq(c.git(repo, "rev-parse e2e/new-branch"), c.git(repo, "rev-parse main"), "starts at main");
      await c.ui.waitFor(sideRow("e2e/new-branch"));
    },
  },
  {
    id: "branch.checkout",
    area: "Branches",
    title: "Switch branch from the sidebar (double-click, confirm)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-checkout");
      cleanTree(c, repo);
      await c.ui.dblclick(sideRow("topic"));
      await confirmIf(c.ui, "전환");
      await serverUntil(() => head(c, repo) === "topic", "HEAD on topic");
      c.check((await c.ui.text({ sel: `${TOOLBAR} .pick-t` })) === "topic", "toolbar shows topic");
    },
  },
  {
    id: "branch.remote-checkout",
    area: "Branches",
    title: "Remote-only branch → local tracking branch",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-remote");
      cleanTree(c, repo);
      c.git(repo, "branch -D topic");
      await c.ui.click({ role: "button", name: "Fetch", within: TOOLBAR }).catch(() => c.ui.click(tbText("Fetch")));
      await settle(c.ui);
      await c.ui.menu({ sel: `${SIDE} .row-s.sub`, text: "topic" }, "topic으로 받아서 전환");
      await c.ui.dialogButton("전환");
      await serverUntil(() => head(c, repo) === "topic", "HEAD on topic");
      c.eq(c.git(repo, "rev-parse --abbrev-ref topic@{upstream}"), "origin/topic", "tracks origin/topic");
    },
  },
  {
    id: "branch.rename-delete",
    area: "Branches",
    title: "Rename and delete (merged) branches",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-rename");
      c.git(repo, "branch merged-one main~1");
      await c.ui.waitFor(sideRow("merged-one"), { timeout: 10_000 }); // live update from the server
      await c.ui.menu(sideRow("feature"), "이름 바꾸기…");
      await fillField(c.ui, "", "feature-renamed");
      await c.ui.dialogButton("바꾸기");
      await serverUntil(() => c.git(repo, "branch --list feature-renamed") !== "", "renamed on the server");
      c.eq(c.git(repo, "branch --list feature"), "", "old name gone");
      await c.ui.menu(sideRow("merged-one"), "지우기…");
      await c.ui.dialogButton("지우기");
      await serverUntil(() => c.git(repo, "branch --list merged-one") === "", "merged-one deleted");
    },
  },
  {
    id: "branch.force-delete",
    area: "Branches",
    title: "Unmerged branch: 그래도 지우기 force-deletes",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-force");
      await c.ui.menu(sideRow("feature"), "지우기…");
      await c.ui.dialogButton("지우기");
      await c.ui.waitFor({ role: "button", name: "그래도 지우기", within: DIALOG }, { timeout: 10_000 });
      await c.ui.dialogButton("그래도 지우기");
      await serverUntil(() => c.git(repo, "branch --list feature") === "", "feature force-deleted");
    },
  },
  {
    id: "branch.merge",
    area: "Branches",
    title: "Merge topic into main from the branch menu",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "br-merge");
      cleanTree(c, repo);
      await c.ui.menu(sideRow("topic"), "현재 브랜치에 Merge");
      await confirmIf(c.ui, "Merge");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "rev-list --parents -n1 HEAD").split(" ").length === 3, "HEAD is a merge commit");
      c.check(c.git(repo, "merge-base --is-ancestor topic HEAD && echo y"), "topic is merged");
    },
  },
  {
    id: "branch.rebase",
    area: "Branches",
    title: "Rebase the current branch onto another (plain)",
    run: async (c) => {
      const repo = await openSandbox(c, "rebase", "br-rebase");
      await c.ui.menu(sideRow("main"), { re: "위로 Rebase$" });
      await confirmIf(c.ui, "Rebase");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "merge-base --is-ancestor main topic && echo y", { allowFail: true }) === "y", "main is an ancestor of topic");
      c.eq(c.git(repo, "rev-list --count main..topic"), "3", "three topic commits on top");
    },
  },
  {
    id: "sync.push",
    area: "Sync",
    title: "Push the current branch; push a non-current branch with upstream",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "push");
      cleanTree(c, repo);
      c.sh(`cd ${c.q(repo)} && echo more >> README.md && git commit -qam "Local only"`);
      await c.ui.waitFor(graphRow("Local only"), { timeout: 10_000 });
      await c.time("push", async () => {
        await c.ui.click(tbText("Push"));
        await settle(c.ui);
      });
      await serverUntil(() => c.git(`${c.E}/_remotes/push.git`, "rev-parse main") === c.git(repo, "rev-parse main"), "origin main updated");
      await c.ui.menu(sideRow("feature"), "추적 브랜치 정하고 Push");
      await settle(c.ui);
      await serverUntil(() => c.git(`${c.E}/_remotes/push.git`, "rev-parse --verify -q feature", { allowFail: true }) === c.git(repo, "rev-parse feature"), "feature on origin");
      c.eq(c.git(repo, "rev-parse --abbrev-ref feature@{upstream}"), "origin/feature", "feature tracks origin/feature");
    },
  },
  {
    id: "sync.fetch-pull",
    area: "Sync",
    title: "Fetch sees a commit pushed elsewhere; Pull fast-forwards",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "pull");
      cleanTree(c, repo);
      c.sh(`rm -rf ${c.E}/pull-other && git clone -q ${c.E}/_remotes/pull.git ${c.E}/pull-other && cd ${c.E}/pull-other && git -c user.name=Other -c user.email=other@example.invalid commit -q --allow-empty -m "From elsewhere" && git push -q origin main`);
      await c.time("fetch", async () => {
        await c.ui.click(tbText("Fetch"));
        await settle(c.ui);
      });
      await serverUntil(() => subj(c, repo, "origin/main") === "From elsewhere", "origin/main fetched");
      await c.ui.waitFor(graphRow("From elsewhere"));
      await c.time("pull", async () => {
        await c.ui.click(tbText("Pull"));
        await settle(c.ui);
      });
      await serverUntil(() => subj(c, repo) === "From elsewhere", "main fast-forwarded");
    },
  },
  {
    id: "sync.auto-fetch",
    area: "Sync",
    title: "Auto fetch on: coming back to the window shows a commit pushed elsewhere",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "autofetch");
      cleanTree(c, repo);
      const before = await c.ui.eval(`localStorage.getItem("ratatosk.autoFetchMin")`);
      await c.ui.eval(`(localStorage.setItem("ratatosk.autoFetchMin", "1"), window.dispatchEvent(new Event("ratatosk-settings")), true)`);
      try {
        c.sh(`rm -rf ${c.E}/autofetch-other && git clone -q ${c.E}/_remotes/autofetch.git ${c.E}/autofetch-other && cd ${c.E}/autofetch-other && git -c user.name=Other -c user.email=other@example.invalid commit -q --allow-empty -m "Pushed while away" && git push -q origin main`);
        // No click: the window coming back into focus starts the fetch.
        await c.ui.eval(`(window.dispatchEvent(new Event("focus")), true)`);
        await serverUntil(() => subj(c, repo, "origin/main") === "Pushed while away", "origin/main fetched by auto fetch");
        await c.ui.waitFor(graphRow("Pushed while away"), { timeout: 15_000 });
      } finally {
        await c.ui.eval(
          before === null
            ? `(localStorage.removeItem("ratatosk.autoFetchMin"), window.dispatchEvent(new Event("ratatosk-settings")), true)`
            : `(localStorage.setItem("ratatosk.autoFetchMin", ${JSON.stringify(before)}), window.dispatchEvent(new Event("ratatosk-settings")), true)`,
        );
      }
    },
  },
  {
    id: "sync.force-push",
    area: "Sync",
    title: "Rejected push offers 강제 Push (force-with-lease)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "fpush");
      cleanTree(c, repo);
      c.sh(`cd ${c.q(repo)} && git commit -q --amend -m "Rewritten readme"`);
      await c.ui.waitFor(graphRow("Rewritten readme"), { timeout: 10_000 });
      await c.ui.click(tbText("Push"));
      await c.ui.waitFor({ role: "button", name: "강제 Push…", within: DIALOG }, { timeout: 30_000 });
      await c.ui.dialogButton("강제 Push…");
      await c.ui.dialogButton("강제 Push");
      await settle(c.ui);
      await serverUntil(() => subj(c, `${c.E}/_remotes/fpush.git`, "main") === "Rewritten readme", "origin main rewritten");
    },
  },
  {
    id: "history.checkout-commit",
    area: "History",
    title: "Check out a commit and a tag (detached HEAD)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "detach");
      cleanTree(c, repo);
      await c.ui.menu(graphRow("Add notes"), "이 커밋으로 전환 (분리된 HEAD)");
      await confirmIf(c.ui, "전환");
      await serverUntil(() => c.git(repo, "rev-parse HEAD") === c.git(repo, "rev-parse v1.0"), "HEAD at Add notes (v1.0)");
      c.check(c.git(repo, "symbolic-ref -q HEAD || echo detached") === "detached", "HEAD is detached");
      c.check(/분리된 HEAD/.test(await c.ui.text({ sel: `${TOOLBAR} .pick` })), "toolbar says 분리된 HEAD");
    },
  },
  {
    id: "history.cherry-revert",
    area: "History",
    title: "Cherry-pick a topic commit, then revert it",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "cherry");
      cleanTree(c, repo);
      await c.ui.menu(graphRow("Topic: first"), "Cherry-pick");
      await confirmIf(c.ui, "Cherry-pick");
      await serverUntil(() => subj(c, repo) === "Topic: first", "cherry-picked onto main");
      await c.ui.waitFor(graphRow("Topic: first"));
      await c.ui.menu({ ...graphRow("Topic: first"), nth: 0 }, "Revert");
      await confirmIf(c.ui, "Revert");
      await serverUntil(() => /^Revert "Topic: first"/.test(subj(c, repo)), "revert commit on top");
    },
  },
  {
    id: "history.reset",
    area: "History",
    title: "Reset soft and hard",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "reset");
      cleanTree(c, repo);
      const target = c.git(repo, "rev-parse HEAD~1");
      await c.ui.menu(graphRow("Extend notes"), "Soft");
      await confirmIf(c.ui, "Reset");
      await serverUntil(() => c.git(repo, "rev-parse HEAD") === target, "soft reset moved HEAD");
      c.check(c.git(repo, "diff --cached --name-only").includes("README.md"), "soft keeps the change staged");
      await c.ui.menu(graphRow("Add logo"), "Hard");
      await c.ui.dialogButton("Reset");
      await serverUntil(() => subj(c, repo) === "Add logo", "hard reset");
      c.eq(c.git(repo, "status --porcelain"), "", "work tree clean after hard");
    },
  },
  {
    id: "history.undo-redo",
    area: "History",
    title: "Toolbar undo/redo of a branch creation (server journal)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "undo-redo");
      await c.ui.menu(graphRow("Add logo"), "여기서 브랜치 만들기…");
      await fillField(c.ui, "", "undo-me");
      // The play sandbox has uncommitted changes that a switch to "Add logo" would overwrite: create only.
      await c.ui.click({ role: "checkbox", name: "만들고 바로 전환", within: DIALOG, withinLast: true });
      await c.ui.dialogButton("만들기");
      await serverUntil(() => c.git(repo, "branch --list undo-me") !== "", "branch created");
      c.eq(c.git(repo, "rev-parse --abbrev-ref HEAD"), "main", "still on main");
      await c.ui.click({ role: "button", name: { re: "되돌리기: undo-me$" }, within: TOOLBAR });
      await serverUntil(() => c.git(repo, "branch --list undo-me") === "", "undo deleted it");
      await c.ui.click({ role: "button", name: { re: "다시 실행: undo-me$" }, within: TOOLBAR });
      await serverUntil(() => c.git(repo, "branch --list undo-me") !== "", "redo brought it back");
    },
  },
  {
    id: "stash.save-pop",
    area: "Stash, tags, remotes",
    title: "Stash with a message, view it, pop it back",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "stash");
      await c.ui.click({ role: "button", name: { re: "^Stash:" }, within: TOOLBAR });
      await c.ui.fill({ sel: 'input[placeholder^="무엇을 치워 두는지"], textarea[placeholder^="무엇을 치워 두는지"]', within: DIALOG }, "e2e stash");
      await c.ui.dialogButton("모두 Stash");
      await serverUntil(() => /e2e stash/.test(c.git(repo, "stash list")), "stash saved with the message");
      c.eq(c.git(repo, "status --porcelain"), "", "work tree clean (untracked included)");
      c.check(c.git(repo, "show --name-only --format= stash@{0}^3").includes("new.txt"), "untracked files went into the stash");
      await c.ui.click({ role: "button", name: "Pop: 마지막 Stash 되살리기", within: TOOLBAR });
      await serverUntil(() => c.git(repo, "stash list") === "", "stash list empty after pop");
      c.check(c.git(repo, "status --porcelain").includes("new.txt"), "changes are back");
    },
  },
  {
    id: "stash.partial-drop",
    area: "Stash, tags, remotes",
    title: "Stash one file from the work-in-progress row, apply keeps the stash, drop removes it",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "stash2");
      const status = () => c.git(repo, "status --porcelain").split("\n").filter(Boolean);
      const others = status().filter((l) => !l.endsWith(" notes.txt"));
      c.check(others.length > 0 && status().some((l) => l.endsWith(" notes.txt")), "notes.txt and other files are changed", status().join(" | "));
      await c.ui.menu(graphRow("작업 중"), "Stash…");
      // Clear every file with the header box, then pick notes.txt alone.
      await c.ui.click({ role: "checkbox", name: { re: "^파일 \\d+개$" }, within: DIALOG, withinLast: true });
      await c.ui.click({ role: "checkbox", name: "notes.txt", within: DIALOG, withinLast: true });
      await c.ui.dialogButton("파일 1개 Stash");
      await serverUntil(() => c.git(repo, "stash list") !== "", "stash saved");
      c.eq(c.git(repo, "stash show --name-only stash@{0}"), "notes.txt", "only notes.txt went into the stash");
      c.eq(status().join(" | "), others.join(" | "), "the other changes stay in the work tree");
      // The row's buttons show on hover, as for a mouse user.
      const row = `${SIDE} .row-s.stash`;
      await c.ui.hover({ sel: row });
      await c.ui.click({ role: "button", name: "적용하고 Stash는 남기기", within: row });
      await serverUntil(() => status().some((l) => l.endsWith(" notes.txt")), "applied");
      c.check(c.git(repo, "stash list") !== "", "the stash is kept after apply");
      await c.ui.hover({ sel: row });
      await c.ui.click({ role: "button", name: "지우기", within: row });
      await c.ui.dialogButton("지우기");
      await serverUntil(() => c.git(repo, "stash list") === "", "dropped");
    },
  },
  {
    id: "tags.create-push-delete",
    area: "Stash, tags, remotes",
    title: "Annotated tag on a commit, push it, delete it on the remote",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "tags");
      await c.ui.menu(graphRow("Add logo"), "여기에 태그 붙이기…");
      await fillField(c.ui, "", "v0.9-e2e");
      const msg = { role: "textbox", within: DIALOG, withinLast: true, nth: 1 };
      if (await c.ui.exists(msg)) await c.ui.fill(msg, "Annotated by the suite");
      await c.ui.dialogButton("만들기");
      await serverUntil(() => c.git(repo, "tag --list v0.9-e2e") === "v0.9-e2e", "tag created");
      c.eq(c.git(repo, "cat-file -t v0.9-e2e"), "tag", "annotated tag object");
      c.eq(c.git(repo, "rev-list -n1 v0.9-e2e"), c.git(repo, "rev-parse main~2"), "tag on Add logo");
      await c.ui.menu(sideRow("v0.9-e2e"), "Push");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "ls-remote --tags origin v0.9-e2e") !== "", "tag on origin");
      await c.ui.menu(sideRow("v0.9-e2e"), "원격에서 지우기…");
      await c.ui.dialogButton("지우기");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "ls-remote --tags origin v0.9-e2e") === "", "tag gone from origin");
    },
  },
  {
    id: "remotes.add-rename-remove",
    area: "Stash, tags, remotes",
    title: "Add, fetch, rename and remove a remote",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "remotes");
      await c.ui.click({ role: "button", name: "원격 추가", within: SIDE });
      await fillField(c.ui, "이름", "second");
      await fillField(c.ui, "주소", `${c.E}/_remotes/remotes.git`);
      await c.ui.dialogButton("추가");
      await serverUntil(() => c.git(repo, "remote").split("\n").includes("second"), "remote added");
      await c.ui.menu({ sel: `${SIDE} button.row-s.grp`, text: "second" }, "이 원격 Fetch");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "rev-parse --verify -q second/main", { allowFail: true }), "second/main fetched");
      await c.ui.menu({ sel: `${SIDE} button.row-s.grp`, text: "second" }, "이름 바꾸기…");
      await fillField(c.ui, "", "third");
      await c.ui.dialogButton("바꾸기");
      await serverUntil(() => c.git(repo, "remote").split("\n").includes("third"), "renamed");
      await c.ui.menu({ sel: `${SIDE} button.row-s.grp`, text: "third" }, "지우기…");
      await c.ui.dialogButton("지우기");
      await serverUntil(() => !c.git(repo, "remote").split("\n").includes("third"), "removed");
    },
  },
  {
    id: "graph.hide-solo",
    area: "Graph",
    title: "Hide a branch, solo a branch, show all",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "hide");
      // The graph filter is remembered per repo path: clear what an earlier run left behind.
      await c.ui.waitFor(graphRow("Update readme"));
      if (await c.ui.exists({ role: "button", name: "모두 보이기", within: SIDE })) await c.ui.click({ role: "button", name: "모두 보이기", within: SIDE });
      await c.ui.waitFor(graphRow("Topic: second"));
      // origin/topic points at the same commits: hide both so the commits leave the graph.
      await c.ui.menu(sideRow("topic"), "그래프에서 숨기기");
      await c.ui.menu({ sel: `${SIDE} .row-s.sub`, text: "topic" }, "그래프에서 숨기기");
      await c.ui.waitGone(graphRow("Topic: second"), { timeout: 10_000 });
      await c.ui.click({ role: "button", name: "저장소 메뉴", within: SIDE });
      await c.ui.pick("숨긴 브랜치 모두 보이기");
      await c.ui.waitFor(graphRow("Topic: second"));
      await c.ui.menu(sideRow("feature"), "이 브랜치만 보기");
      await c.ui.waitFor(graphRow("Feature work"));
      const n = await c.ui.count({ sel: `${GRAPH} [role="row"]` });
      const expected = Number(c.git(repo, "rev-list --count feature HEAD")) + 1; // + work-in-progress row
      c.check(n <= expected + 1, "solo shows only feature + HEAD history", `${n} rows, ${expected} expected`);
      c.check(!(await c.ui.exists(graphRow("Topic: second"))), "topic's commits are out of the solo view");
      await c.ui.click({ role: "button", name: "모두 보이기", within: SIDE });
      await c.ui.waitFor(graphRow("Topic: second"));
    },
  },
  {
    id: "graph.order",
    area: "Graph",
    title: "Graph order 커밋 날짜순 matches git log --date-order",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "order");
      await c.ui.click({ sel: `${GRAPH} .ghead-btn` });
      await c.ui.pick({ re: "커밋 날짜순" });
      await c.ui.until(`document.querySelector('${GRAPH} .ghead-btn')?.getAttribute('data-tip')?.includes('커밋 날짜')`, { what: "order applied" }).catch(() => {});
      await new Promise((r) => setTimeout(r, 800));
      const ui = await c.ui.eval(`[...document.querySelectorAll('${GRAPH} [role="row"]:not(.wip) .c-msg')].slice(0, 6).map((e) => e.textContent.trim())`);
      const git = c.git(repo, "log --all --date-order --format=%s -n 6").split("\n");
      c.check(JSON.stringify(ui) === JSON.stringify(git), "first six rows equal git log --all --date-order", `${ui.join(" | ")} vs ${git.join(" | ")}`);
    },
  },
];

