// Conflicts, interactive rebase, submodules, worktrees, gitflow, LFS, signatures, terminal,
// agentless mode, the forge (local Forgejo), the big graph and app settings.
import { A, DIALOG, GRAPH, PANEL, SIDE, TOOLBAR, commit, confirmIf, connect, enablePerf, fileRow, fillField, graphRow, newTab, openPath, openRepo, openSandbox, serverUntil, setHostMode, settle, sideRow, waitRepo } from "../lib/app.mjs";
import { sleep } from "../lib/ui.mjs";

const unmerged = (c, repo) => c.git(repo, "diff --name-only --diff-filter=U");
const merging = (c, repo) => c.sh(`test -e ${c.q(repo + "/.git/MERGE_HEAD")} && echo y || echo n`) === "y";

export default [
  // ───────────── conflicts ─────────────
  {
    id: "conflict.merge-editor",
    area: "Conflicts",
    title: "Banner, merge editor (ours for every hunk), save and continue",
    run: async (c) => {
      const repo = await openSandbox(c, "conflict", "conflict-ed");
      await c.ui.waitFor({ sel: `${A} .op-bar`, text: "Merge 중" });
      await c.ui.click({ role: "button", name: "병합 편집기", within: `${A} .op-bar` });
      await c.ui.waitFor({ role: "dialog", name: "병합 편집기" });
      for (let i = 0; i < 2; i++) await c.ui.click({ role: "button", name: "우리 것", within: `${DIALOG} .me-block`, nth: 0 }).catch(() => {});
      await c.ui.until(`!!document.querySelector('[role="dialog"] [role="status"]')?.textContent.includes("모두 골랐습니다")`, { what: "every conflict chosen" });
      await c.ui.dialogButton("저장하고 스테이징");
      await serverUntil(() => unmerged(c, repo) === "", "story.txt resolved in the index");
      const story = c.sh(`cat ${c.q(repo + "/story.txt")}`);
      c.check(story.includes("line 5 ours") && story.includes("line 15 ours") && !story.includes("theirs") && !story.includes("<<<<<<<"), "file has our side, no markers");
      await c.ui.click({ role: "button", name: "계속", within: `${A} .op-bar` });
      await confirmIf(c.ui, "커밋");
      await serverUntil(() => !merging(c, repo), "merge finished");
      c.eq(c.git(repo, "rev-list --parents -n1 HEAD").split(" ").length, 3, "merge commit has two parents");
    },
  },
  {
    id: "conflict.abort",
    area: "Conflicts",
    title: "중단 aborts the merge",
    run: async (c) => {
      const repo = await openSandbox(c, "conflict", "conflict-abort");
      const before = c.git(repo, "rev-parse HEAD");
      await c.ui.click({ role: "button", name: "중단", within: `${A} .op-bar` });
      await confirmIf(c.ui, "중단");
      await serverUntil(() => !merging(c, repo), "MERGE_HEAD gone");
      c.eq(c.git(repo, "rev-parse HEAD"), before, "HEAD unchanged");
      c.eq(c.git(repo, "status --porcelain"), "", "work tree clean");
    },
  },
  {
    id: "conflict.binary-theirs",
    area: "Conflicts",
    title: "Binary conflict: take theirs from the file menu",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/conflict-binary`;
      await openRepo(c.ui, repo);
      await c.ui.menu(fileRow("icon.png"), "상대 것으로 해결");
      await serverUntil(() => unmerged(c, repo) === "", "icon.png resolved");
      c.eq(c.git(repo, "rev-parse :icon.png"), c.git(repo, "rev-parse theirs:icon.png"), "index has theirs' blob");
    },
  },
  {
    id: "conflict.delete-modify",
    area: "Conflicts",
    title: "Delete/modify conflicts: keep one, delete the other",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/conflict-delete-modify`;
      await openRepo(c.ui, repo);
      // removed-by-us.txt: deleted on main (ours), edited on theirs → take theirs = keep the file.
      await c.ui.menu(fileRow("removed-by-us.txt"), "상대 것으로 해결");
      // removed-by-them.txt: edited on main, deleted on theirs → take theirs = delete it.
      await c.ui.menu(fileRow("removed-by-them.txt"), "상대 것으로 해결");
      await serverUntil(() => unmerged(c, repo) === "", "both resolved");
      c.eq(c.sh(`test -e ${c.q(repo + "/removed-by-us.txt")} && echo kept || echo gone`), "kept", "removed-by-us.txt kept");
      c.eq(c.sh(`test -e ${c.q(repo + "/removed-by-them.txt")} && echo kept || echo gone`), "gone", "removed-by-them.txt deleted");
    },
  },
  // ───────────── interactive rebase ─────────────
  {
    id: "rebase.interactive-drop-reword",
    area: "Interactive rebase",
    title: "Plan from a base commit: drop one, reword one",
    run: async (c) => {
      const repo = await openSandbox(c, "rebase", "irebase");
      await c.ui.menu(graphRow("Base"), "여기서부터 커밋 정리(interactive rebase)…");
      await c.ui.waitFor({ role: "dialog", name: "커밋 정리" });
      const setAct = async (i, label) => {
        await c.ui.click({ sel: `${DIALOG} .rb-row .rb-act`, nth: i });
        await c.ui.pick({ re: `^${label}` });
      };
      await setAct(1, "빼기"); // Topic 2
      await setAct(2, "메시지 고치기"); // Topic 3
      await c.ui.fill({ role: "textbox", within: `${DIALOG} .rb-row`, nth: 0 }, "Topic 3, reworded");
      await c.ui.dialogButton("시작");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "log --format=%s main..topic").includes("Topic 3, reworded"), "reworded commit on topic");
      const subjects = c.git(repo, "log --format=%s topic --not main").split("\n");
      c.check(!subjects.includes("Topic 2"), "Topic 2 dropped", subjects.join(" | "));
      c.check(subjects.includes("Topic 1"), "Topic 1 kept");
    },
  },
  {
    id: "rebase.keep-merges",
    area: "Interactive rebase",
    title: "Rebase onto main keeping both merges (rebase-merges fixture)",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/rebase-merges`;
      const merges = Number(c.git(repo, "rev-list --merges --count main..topic"));
      await openRepo(c.ui, repo);
      // The plan starts above main's tip: rebase topic onto main.
      await c.ui.menu(graphRow(c.git(repo, "log -1 --format=%s main")), "여기서부터 커밋 정리(interactive rebase)…");
      await c.ui.waitFor({ role: "dialog", name: "커밋 정리" });
      await c.ui.click({ role: "checkbox", name: "Merge 커밋 유지", within: DIALOG });
      await c.ui.waitFor({ sel: `${DIALOG} .rb-row` });
      await c.ui.dialogButton("시작");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "merge-base --is-ancestor main topic && echo y", { allowFail: true }) === "y", "topic now sits on main");
      c.eq(Number(c.git(repo, "rev-list --merges --count main..topic")), merges, "merge count kept");
    },
  },
  // ───────────── submodules, worktrees, gitflow, LFS, signatures ─────────────
  {
    id: "extras.submodule-init",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "Initialize an uninitialized submodule (docs)",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/submodules`;
      await openRepo(c.ui, repo);
      await c.ui.menu({ sel: `${SIDE} .row-s`, text: "docs" }, { re: "^(초기화|업데이트)" });
      await settle(c.ui);
      await serverUntil(() => !c.git(repo, "submodule status docs").startsWith("-"), "docs initialized");
      c.check(true, "git submodule status no longer marks docs as uninitialized");
    },
  },
  {
    id: "extras.worktree-add-prune",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "Add a worktree with a new branch; prune the deleted one",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/worktrees/main`;
      await openRepo(c.ui, repo);
      await c.ui.click({ role: "button", name: "작업 트리 추가", within: SIDE });
      await fillField(c.ui, "폴더", "../wt-e2e");
      await fillField(c.ui, "브랜치", "e2e-wt");
      await c.ui.dialogButton("추가");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "worktree list --porcelain").includes(`${c.FIX}/worktrees/wt-e2e`), "worktree listed by git");
      c.eq(c.git(`${c.FIX}/worktrees/wt-e2e`, "symbolic-ref --short HEAD"), "e2e-wt", "on the new branch");
      await c.ui.click({ role: "button", name: "지워진 작업 트리 정리 (prune)", within: SIDE });
      await confirmIf(c.ui, "정리");
      await serverUntil(() => !c.git(repo, "worktree list --porcelain").includes("wt-prunable"), "prunable worktree forgotten");
    },
  },
  {
    id: "extras.gitflow-finish",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "Gitflow: finish feature/login into develop",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/gitflow`;
      const tip = c.git(repo, "rev-parse feature/login");
      await openRepo(c.ui, repo);
      const row = { sel: `${SIDE} .row-s.sub`, text: "login" };
      await c.ui.hover(row);
      await c.ui.click({ role: "button", name: "마무리", within: `${SIDE} .row-s.sub` });
      await c.ui.dialogButton("마무리");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, "symbolic-ref --short HEAD") === "develop", "back on develop");
      c.check(c.git(repo, `merge-base --is-ancestor ${tip} develop && echo y`, { allowFail: true }) === "y", "develop contains feature/login");
      c.eq(c.git(repo, "branch --list feature/login"), "", "feature branch deleted");
    },
  },
  {
    id: "extras.lfs-image",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "LFS-tracked PNG changed in the work tree shows an image diff",
    needs: ["fixtures"],
    run: async (c) => {
      await openRepo(c.ui, `${c.FIX}/lfs`);
      await c.ui.click(fileRow("images/banner.png"));
      const n = await c.ui.until(`[...document.querySelectorAll('${PANEL} img')].filter((i) => i.complete && i.naturalWidth).length >= 2 || null`, { what: "two decoded LFS images" });
      c.check(!!n, "before and after decoded (real LFS objects smudged by the server)");
    },
  },
  {
    id: "extras.signatures",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "Signature badges match git's %G? for the signed fixture",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.FIX}/signed`;
      await openRepo(c.ui, repo);
      const cases = [
        ["Signed with the GPG test key (good)", "확인된 서명", "G"],
        ["Signed with the SSH test key (good)", "확인된 서명", "G"],
        ["Signed by a GPG key nobody here knows", "모르는 키의 서명", "E"],
        ["Signed by an SSH key not in allowed_signers", "신뢰하지 않는 키의 서명", "U"],
      ];
      for (const [subject, badge, g] of cases) {
        const sha = c.git(repo, `log --all --format=%H --grep=${c.q("^" + subject.replace(/[()]/g, "."))} -n1`);
        c.eq(c.git(repo, `log -1 --format=%G? ${sha}`), g, `git %G? for "${subject}"`);
        await c.ui.click(graphRow(subject));
        await c.ui.waitFor({ sel: `${PANEL}`, text: badge }, { timeout: 8000 });
      }
      c.check(true, "every badge shown");
    },
  },
  {
    id: "extras.lfs-locks-forgejo",
    area: "Submodules, worktrees, gitflow, LFS",
    title: "LFS lock and unlock against the local Forgejo's LFS server",
    needs: ["forge"],
    run: async (c) => {
      const name = "lfs-e2e";
      try {
        c.remote.forge("DELETE", `/repos/tester/${name}`);
      } catch {
        /* not there yet */
      }
      c.remote.forge("POST", "/user/repos", { name, private: false, auto_init: false });
      const repo = `${c.E}/${name}`;
      c.sh(`rm -rf ${repo} && git init -q -b main ${repo}`);
      // Repo-local credentials: the push, and the app's git lfs lock/unlock, authenticate as tester.
      c.remote.forgeCredentials(`${repo}/.git/e2e-credentials`);
      c.sh(`cd ${repo} && git config user.name 'E2E Author' && git config user.email author@example.invalid && git config credential.helper "store --file=$PWD/.git/e2e-credentials" && git lfs install --local >/dev/null && git lfs track '*.bin' >/dev/null && head -c 4096 /dev/urandom > blob.bin && git add -A && git commit -qm 'LFS file' && git remote add origin http://localhost:3000/tester/${name}.git && git config lfs.locksverify false && GIT_TERMINAL_PROMPT=0 git push -q -u origin main`);
      c.sh(`cd ${repo} && head -c 4096 /dev/urandom > blob.bin`);
      await openRepo(c.ui, repo);
      await c.ui.menu(fileRow("blob.bin"), "LFS 잠그기");
      await serverUntil(() => c.remote.forgeLfsLocks(`tester/${name}`).some((l) => l.path === "blob.bin"), "Forgejo lists the lock");
      await c.ui.menu(fileRow("blob.bin"), "LFS 잠금 풀기");
      await c.ui.dialogButton("풀기"); // uncommitted changes: the app asks before unlocking with --force
      await serverUntil(() => c.remote.forgeLfsLocks(`tester/${name}`).length === 0, "Forgejo lock gone");
    },
    cleanup: async (c) => {
      try {
        c.remote.forge("DELETE", "/repos/tester/lfs-e2e");
      } catch {
        /* best effort */
      }
    },
  },
  // ───────────── terminal ─────────────
  {
    id: "terminal.shell",
    area: "Terminal",
    title: "Built-in terminal runs a command in the repo folder on the server",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "term");
      c.sh("rm -f /tmp/ratatosk-e2e-term.txt");
      await c.ui.click({ role: "button", name: "터미널", within: TOOLBAR });
      await c.ui.waitFor({ sel: `${A} .term-panel .xterm` }, { timeout: 15_000 });
      await sleep(2500); // login shell prompt
      await c.ui.click({ sel: `${A} .term-panel .xterm` });
      await c.ui.type("pwd > /tmp/ratatosk-e2e-term.txt; echo RATATOSK_$((6*7)) >> /tmp/ratatosk-e2e-term.txt");
      await c.ui.key("Enter");
      await serverUntil(() => c.sh("cat /tmp/ratatosk-e2e-term.txt 2>/dev/null || true"), "the command ran", 15_000);
      const out = c.sh("cat /tmp/ratatosk-e2e-term.txt").split("\n");
      c.eq(out[0], repo, "shell started in the repo folder");
      c.eq(out[1], "RATATOSK_42", "shell evaluated the command");
      // Ctrl+W inside the terminal belongs to the shell, not the tab.
      await c.ui.key("Control+w");
      c.check(await c.ui.exists({ sel: `${A} .term-panel` }), "tab still open after Ctrl+W in the terminal");
      await c.ui.type("exit");
      await c.ui.key("Enter");
    },
  },
  // ───────────── agentless ─────────────
  {
    id: "agentless.commit",
    area: "Agentless mode",
    title: "Agentless connection: open, stage, commit, live update",
    run: async (c) => {
      const repo = `${c.E}/agentless`;
      c.remote.sandbox("play", "agentless");
      await setHostMode(c.ui, c.TARGET, "agentless");
      const before = c.remote.serveCount();
      await c.time("agentless open", () => openRepo(c.ui, repo));
      c.eq(c.remote.serveCount(), before, "no ratatosk serve started for this tab");
      const tips = await c.ui.eval(`[...document.querySelectorAll('${A} [data-tip]')].map((e) => e.dataset.tip).join(" ") + " " + document.querySelector('${A}').innerText`);
      c.check(/agentless|에이전트 없이|업로드 없이/i.test(tips), "the UI says it runs agentless");
      await c.ui.click({ role: "button", name: "모두 스테이징", within: PANEL });
      await serverUntil(() => c.git(repo, "diff --cached --name-only").includes("notes.txt"), "staged over agentless");
      await commit(c.ui, "Agentless commit");
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Agentless commit", "committed over agentless");
      const t0 = Date.now();
      c.sh(`echo poll >> ${c.q(repo + "/README.md")}`);
      await c.ui.waitFor(fileRow("README.md"), { timeout: 20_000 });
      c.note(`agentless poll noticed a server edit in ${Date.now() - t0} ms`);
    },
    cleanup: async (c) => {
      await setHostMode(c.ui, c.TARGET, null);
    },
  },
  // ───────────── forge ─────────────
  {
    id: "forge.account-pr-checkout",
    area: "PR / issues (Forgejo)",
    title: "Connect a Forgejo account, list PRs, check out PR #1",
    needs: ["forge"],
    run: async (c) => {
      const repo = `${c.E}/shop`;
      c.remote.sandbox("shop", "shop");
      const prs = c.remote.forge("GET", "/repos/tester/shop/pulls?state=open");
      c.check(prs.length > 0, "Forgejo has an open PR", prs.length);
      const pr = prs.find((p) => p.number === 1) ?? prs[0];
      await openRepo(c.ui, repo);
      await addForgeAccount(c);
      await c.ui.waitFor({ sel: `${SIDE} .forge-sec .pr-row`, text: `#${pr.number}` }, { timeout: 20_000 });
      const listed = await c.ui.count({ sel: `${SIDE} .forge-sec .pr-row` });
      c.eq(listed, prs.length, "PR rows = open PRs on Forgejo");
      await c.ui.menu({ sel: `${SIDE} .forge-sec .pr-row`, text: `#${pr.number}` }, "로컬 브랜치로 받기");
      await c.ui.dialogButton("받기");
      await settle(c.ui);
      await serverUntil(() => c.git(repo, `rev-parse --verify -q pr/${pr.number}`, { allowFail: true }) === pr.head.sha, "local pr branch at the PR head");
      c.eq(c.git(repo, "symbolic-ref --short HEAD"), `pr/${pr.number}`, "switched to it");
    },
    cleanup: (c) => removeForgeAccount(c),
  },
  {
    id: "forge.create-pr",
    area: "PR / issues (Forgejo)",
    title: "Push a branch and create a PR from the sidebar",
    needs: ["forge"],
    run: async (c) => {
      const repo = `${c.E}/shop-pr`;
      c.remote.sandbox("shop", "shop-pr");
      const branch = `e2e-pr-${Date.now().toString(36)}`;
      c.remote.forgeCredentials(`${repo}/.git/e2e-credentials`);
      c.sh(`cd ${repo} && git config credential.helper "store --file=$PWD/.git/e2e-credentials" && git checkout -q -b ${branch} && echo e2e > e2e.txt && git add e2e.txt && git commit -qm 'E2E pull request' && GIT_TERMINAL_PROMPT=0 git push -q -u forge ${branch}`);
      c.ctxBranch = branch;
      await openRepo(c.ui, repo);
      await addForgeAccount(c);
      await c.ui.click({ role: "button", name: "PR 만들기", within: `${SIDE} .forge-sec` });
      await c.ui.waitFor({ role: "dialog", text: { re: `^PR 만들기 forge/${branch}(을|를) 대상 브랜치에 Merge` } });
      // The title field is prefilled from the last commit (an input's value is not in innerText).
      c.eq(await c.ui.lib("value", { role: "textbox", name: "제목", within: DIALOG, withinLast: true }), "E2E pull request", "title prefilled from the last commit");
      await c.ui.dialogButton("만들기");
      const found = await serverUntil(() => c.remote.forge("GET", "/repos/tester/shop/pulls?state=open").find((p) => p.head.ref === branch), "PR exists on Forgejo", 20_000);
      c.eq(found.title, "E2E pull request", "PR title from the last commit");
      c.remote.forge("PATCH", `/repos/tester/shop/pulls/${found.number}`, { state: "closed" });
    },
    cleanup: async (c) => {
      await removeForgeAccount(c);
      if (c.ctxBranch) {
        try {
          c.remote.forge("DELETE", `/repos/tester/shop/branches/${c.ctxBranch}`);
        } catch {
          /* best effort */
        }
      }
    },
  },
  // ───────────── big graph ─────────────
  {
    id: "graph.big-history",
    area: "Graph",
    title: "git.git: open, End to the root commit, search and jump",
    run: async (c) => {
      const repo = "/home/dev/repos/git";
      await enablePerf(c.ui);
      await newTab(c.ui);
      await connect(c.ui, c.TARGET);
      await c.time("open git.git (first rows)", () => openPath(c.ui, repo));
      const root = c.git(repo, "log --max-parents=0 --format=%s HEAD | tail -1");
      await c.ui.click({ sel: `${GRAPH} [role="row"]`, nth: 1 });
      await c.time("End → root commit row", async () => {
        await c.ui.key("End");
        await c.ui.waitFor({ sel: `${GRAPH} [role="row"][aria-selected="true"]`, text: root }, { timeout: 20_000 });
      });
      await c.ui.key("Control+k");
      await c.ui.type("Initial revision");
      await c.time("search → first hit", async () => {
        await c.ui.waitFor({ sel: `${A} .search-hits [role="option"], ${A} .search-pop [role="option"]` }, { timeout: 15_000 }).catch(() => {});
        await c.ui.key("Enter");
        await c.ui.waitFor({ sel: `${GRAPH} [role="row"][aria-selected="true"]`, text: "Initial revision" }, { timeout: 15_000 });
      });
      const perf = await c.ui.eval(`(window.__ratatoskPerf || []).filter((e) => e.name === "page").map((e) => e.ms)`);
      if (perf.length) c.note(`log pages: ${perf.length}, median ${perf.sort((a, b) => a - b)[Math.floor(perf.length / 2)]} ms`);
    },
    cleanup: async (c) => c.ui.eval(`localStorage.removeItem("ratatosk.perf")`),
  },
  // ───────────── app ─────────────
  {
    id: "app.theme-language-zoom",
    area: "App",
    title: "Theme switch from settings, zoom keys",
    run: async (c) => {
      await openSandbox(c, "play", "app");
      await c.ui.key("Control+,");
      await c.ui.waitFor({ role: "dialog" });
      const themeBefore = await c.ui.eval("document.documentElement.dataset.theme");
      const flip = themeBefore === "dark" ? "밝게" : "어둡게";
      // 테마 is our own select: a button named "테마: <current>" that opens a menu of the options.
      const theme = { role: "button", name: { re: "^테마: " }, within: DIALOG };
      await c.ui.waitFor(theme);
      const setting = (await c.ui.eval(`window.__e2e.accName(window.__e2e.one(${JSON.stringify(theme)}))`)).replace(/^테마: /, "");
      await c.ui.click(theme);
      await c.ui.pick(flip);
      await c.ui.until(`document.documentElement.dataset.theme && document.documentElement.dataset.theme !== ${JSON.stringify(themeBefore)}`, { what: "data-theme changed" });
      c.check(true, `data-theme ${themeBefore} → ${await c.ui.eval("document.documentElement.dataset.theme")}`);
      await c.ui.click(theme); // put the owner's setting back (it may be 시스템 설정)
      await c.ui.pick(setting);
      await c.ui.until(`document.documentElement.dataset.theme === ${JSON.stringify(themeBefore)}`, { what: "theme restored" });
      await c.ui.key("Escape");
      await c.ui.key("Control+=");
      const z = await c.ui.eval(`localStorage.getItem("ratatosk.zoom")`);
      c.check(z && Number(z) > 1, "zoom stepped up", z);
      await c.ui.key("Control+0");
      c.check(Number((await c.ui.eval(`localStorage.getItem("ratatosk.zoom")`)) ?? 1) === 1, "zoom back to 100%");
    },
  },
  {
    id: "app.palette-fetch",
    area: "App",
    title: "Command palette runs Fetch (FETCH_HEAD touched on the server)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "palette");
      const before = c.sh(`stat -c %Y ${repo}/.git/FETCH_HEAD 2>/dev/null || echo 0`);
      await sleep(1100);
      await c.ui.key("Control+p");
      await c.ui.waitFor({ role: "textbox", name: "명령 찾기" });
      await c.ui.type("Fetch");
      await c.ui.key("Enter");
      await settle(c.ui);
      await serverUntil(() => c.sh(`stat -c %Y ${repo}/.git/FETCH_HEAD 2>/dev/null || echo 0`) !== before, "FETCH_HEAD updated");
    },
  },
  {
    id: "app.session-restore",
    area: "App",
    title: "Reload offers the last tabs; 다시 열기 reconnects the selected one",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "restore");
      // Turn the setting on in Settings, as a user would: the app saves the open tabs from then on.
      c.ctxRestoreWas = await setRestoreSession(c, true);
      await sleep(500);
      await c.ui.reload();
      await c.ui.waitFor({ role: "button", name: "다시 열기", within: A }, { timeout: 15_000 });
      await c.ui.click({ role: "button", name: "다시 열기", within: A });
      await waitRepo(c.ui);
      c.check((await c.ui.text({ sel: `${A} .titlebar [role="tab"][aria-selected="true"]` }))?.includes("restore"), "the restored tab is the sandbox repo");
      c.note(`restored ${repo}`);
    },
    cleanup: async (c) => {
      if (c.ctxRestoreWas === false) await setRestoreSession(c, false).catch(() => {});
    },
  },
  {
    id: "app.example-repo",
    area: "App",
    title: "Example repo opens with no server traffic",
    run: async (c) => {
      const before = c.remote.serveCount();
      await newTab(c.ui);
      await c.ui.click({ role: "button", name: { re: "예제 저장소로 둘러보기" }, within: A });
      await waitRepo(c.ui);
      c.eq(c.remote.serveCount(), before, "no server process started");
    },
  },
];

// ───────────── settings helpers ─────────────

/** Sets 지난 탭 다시 열기 in Settings; returns what it was before. */
async function setRestoreSession(c, on) {
  await c.ui.key("Control+,");
  const sw = { role: "button", sel: '[role="switch"]', name: "지난 탭 다시 열기", within: DIALOG };
  await c.ui.waitFor(sw);
  const was = (await c.ui.lib("attr", sw, "aria-checked")) === "true";
  if (was !== on) await c.ui.click(sw);
  await c.ui.until(`window.__e2e.attr(${JSON.stringify(sw)}, "aria-checked") === ${JSON.stringify(String(on))}`, { what: "switch flipped" });
  await c.ui.key("Escape");
  return was;
}

// ───────────── forge account helpers ─────────────

async function addForgeAccount(c) {
  await c.ui.key("Control+,");
  await c.ui.click({ role: "tab", name: "계정", within: DIALOG });
  if (await c.ui.exists({ sel: `${DIALOG} .acct-row, ${DIALOG} [data-account]`, text: "localhost:3000" })) {
    await c.ui.key("Escape");
    return;
  }
  await c.ui.click({ role: "button", name: "계정 연결", within: DIALOG });
  await c.ui.click({ role: "button", name: { re: "^종류:" }, within: `${DIALOG} .acct-form` });
  await c.ui.pick({ re: "Gitea / Forgejo" });
  await c.ui.fill({ role: "textbox", name: "서버 주소", within: `${DIALOG} .acct-form` }, "http://localhost:3000");
  // The local Forgejo's test token (FIXTURES.md); typed into the debug app's own field, never logged.
  const token = c.sh(`sed -n 's/^token=[[:space:]]*//p' /root/ratatosk-forgejo.txt | tr -d '[:space:]'`, { user: "root" });
  await c.ui.fill({ role: "textbox", name: "토큰", within: `${DIALOG} .acct-form` }, token);
  await c.ui.click({ role: "button", name: "연결", within: `${DIALOG} .acct-form` });
  await c.ui.waitFor({ sel: DIALOG, text: "tester" }, { timeout: 15_000 });
  await c.ui.key("Escape");
  c.addedAccount = true;
}

async function removeForgeAccount(c) {
  if (!c.addedAccount) return;
  await c.ui.key("Control+,");
  await c.ui.click({ role: "tab", name: "계정", within: DIALOG });
  await c.ui.click({ role: "button", name: "연결 끊기", within: DIALOG });
  await c.ui.dialogButton("연결 끊기");
  await c.ui.key("Escape");
  c.addedAccount = false;
}

