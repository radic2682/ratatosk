// Working changes and commits, checked with git on the server.
import { A, DIALOG, PANEL, commit, confirmIf, fileRow, graphRow, openSandbox, serverUntil, settle } from "../lib/app.mjs";
import { sleep } from "../lib/ui.mjs";

const cached = (c, repo) => c.git(repo, "diff --cached --name-only").split("\n").filter(Boolean);
/** Clicks the row's hover button `name` (스테이징 / 빼기). */
async function rowAction(c, file, list, name) {
  const row = fileRow(file, list);
  await c.ui.hover(row);
  const idx = await c.ui.eval(`(() => {
    const rows = window.__e2e.all(${JSON.stringify(row)});
    const r = rows[0]; if (!r) return -1;
    const b = [...r.querySelectorAll("button")].find((x) => (x.getAttribute("aria-label") || x.dataset.tip) === ${JSON.stringify(name)});
    if (!b) return -2;
    b.setAttribute("data-e2e-target", "1");
    return 0;
  })()`);
  if (idx < 0) throw new Error(`no ${name} button on ${file} (${idx})`);
  await c.ui.click({ sel: '[data-e2e-target="1"]' });
  await c.ui.eval(`document.querySelectorAll('[data-e2e-target]').forEach((e) => e.removeAttribute('data-e2e-target'))`);
}

export default [
  {
    id: "changes.stage-unstage",
    area: "Working changes",
    title: "Stage and unstage a file with the row buttons; 모두 스테이징 / 모두 빼기",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "stage");
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "notes.txt staged");
      c.check(cached(c, repo).join() === "notes.txt", "only notes.txt is staged", cached(c, repo).join());
      await c.ui.waitFor(fileRow("notes.txt", "staged"));
      await rowAction(c, "notes.txt", "staged", "빼기");
      await serverUntil(() => cached(c, repo).length === 0, "nothing staged");
      await c.ui.click({ role: "button", name: "모두 스테이징", within: PANEL });
      await serverUntil(() => cached(c, repo).length === 5, "all five changes staged", 10_000);
      c.eq(c.git(repo, "status --porcelain | grep -c '^[AM] ' || true"), "5", "five staged entries in git status");
      await c.ui.click({ role: "button", name: "모두 빼기", within: PANEL });
      await serverUntil(() => cached(c, repo).length === 0, "all unstaged");
      c.check(true, "모두 빼기 left the index clean");
    },
  },
  {
    id: "changes.hunk",
    area: "Working changes",
    title: "Stage one hunk of a two-hunk file",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "hunk");
      await c.ui.click(fileRow("src/app.py", "unstaged"));
      await c.ui.waitFor({ sel: `${A} .hunk-btn`, text: "스테이징" });
      await c.ui.click({ sel: `${A} .hunk-btn`, text: "스테이징", nth: 0 });
      await serverUntil(() => c.git(repo, "diff --cached").includes("wip-head"), "first hunk staged");
      const staged = c.git(repo, "diff --cached -- src/app.py");
      c.check(staged.includes("+def head(): return 'wip-head'"), "staged diff has the first hunk");
      c.check(!staged.includes("wip-tail"), "staged diff leaves the second hunk out");
      c.check(c.git(repo, "diff -- src/app.py").includes("wip-tail"), "second hunk still unstaged");
    },
  },
  {
    id: "changes.lines",
    area: "Working changes",
    title: "Stage a single added line (line selection)",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "lines");
      await c.ui.click(fileRow("src/app.py", "unstaged"));
      await c.ui.click({ role: "checkbox", text: "wip-head", within: A });
      await c.ui.click({ role: "button", name: "선택한 줄 스테이징", within: A });
      await serverUntil(() => c.git(repo, "diff --cached").includes("wip-head"), "line staged");
      const staged = c.git(repo, "diff --cached -- src/app.py");
      c.check(staged.includes("+def head(): return 'wip-head'"), "the added line is staged");
      c.check(!staged.includes("-def head(): return 'base-head'"), "the removed line is not");
    },
  },
  {
    id: "changes.discard",
    area: "Working changes",
    title: "Discard a modified file and an untracked file with a space in its name",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "discard");
      await c.ui.menu(fileRow("notes.txt", "unstaged"), "변경 버리기");
      await c.ui.dialogButton("버리기");
      await serverUntil(() => !c.git(repo, "status --porcelain").includes("notes.txt"), "notes.txt clean");
      await c.ui.menu(fileRow("space name.txt", "unstaged"), "변경 버리기");
      await c.ui.dialogButton("버리기");
      await serverUntil(() => c.sh(`test -e ${c.q(repo + "/space name.txt")} && echo y || echo n`) === "n", "untracked file deleted");
      c.check(true, "both discards landed on the server");
    },
  },
  {
    id: "changes.ignore",
    area: "Working changes",
    title: "Ignore an untracked file from its context menu",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "ignore");
      await c.ui.menu(fileRow("new.txt", "unstaged"), { re: "^new\\.txt 무시$" });
      await serverUntil(() => c.sh(`cat ${c.q(repo + "/.gitignore")} 2>/dev/null || true`).split("\n").includes("new.txt"), ".gitignore has new.txt");
      c.check(c.git(repo, "status --porcelain --ignored -- new.txt").startsWith("!!"), "git now ignores new.txt");
    },
  },
  {
    id: "changes.image-diff",
    area: "Working changes",
    title: "Binary PNG shows before/after images decoded from the server",
    run: async (c) => {
      await openSandbox(c, "play", "image");
      await c.ui.click(fileRow("img/logo.png", "unstaged"));
      const sizes = await c.ui.until(`(() => { const im = [...document.querySelectorAll('${A} .pane.panel img, ${A} img.img-diff, ${A} .imgdiff img')].filter((i) => i.complete && i.naturalWidth); return im.length >= 2 ? im.map((i) => i.naturalWidth) : null; })()`, { timeout: 10_000, what: "two decoded images" });
      c.check(sizes.every((w) => w === 8), "both sides are the 8×8 sandbox PNGs", sizes.join(","));
    },
  },
  {
    id: "changes.live",
    area: "Working changes",
    title: "A change made on the server shows up live with a toast",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "live");
      await sleep(500);
      const t0 = Date.now();
      c.sh(`echo live >> ${c.q(repo + "/README.md")}`);
      await c.ui.waitFor(fileRow("README.md", "unstaged"), { timeout: 10_000 });
      const ms = Date.now() - t0;
      c.note(`server edit → row visible in ${ms} ms`);
      c.check(ms < 5000, "seen within 5 s", ms);
      c.check(await c.ui.exists({ sel: `${A} .toast`, text: "서버에서 바뀜" }), "toast 서버에서 바뀜");
    },
  },
  {
    id: "commit.basic",
    area: "Commit",
    title: "Commit summary + description; Ctrl+Enter; graph and server agree",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "commit");
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "staged");
      await c.time("commit", () => commit(c.ui, "Uppercase three", "Body line one.\n\nBody line two."));
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Uppercase three", "new HEAD");
      c.eq(c.git(repo, "log -1 --format=%b").trim(), "Body line one.\n\nBody line two.", "commit body");
      await c.ui.waitFor(graphRow("Uppercase three"));
      // Ctrl+Enter path.
      await rowAction(c, "new.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("new.txt"), "staged new.txt");
      await c.ui.fill({ role: "textbox", name: "커밋 메시지", within: PANEL }, "Add new file");
      await c.ui.key("Control+Enter");
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Add new file", "Ctrl+Enter committed");
    },
  },
  {
    id: "commit.amend",
    area: "Commit",
    title: "Amend prefills the last message and replaces the commit",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "amend");
      const parent = c.git(repo, "rev-parse HEAD~1");
      const old = c.git(repo, "rev-parse HEAD");
      await c.ui.click({ role: "checkbox", name: "Amend", within: PANEL });
      await c.ui.until(`document.querySelector('${PANEL} [aria-label="커밋 메시지"]')?.value === "Update readme"`, { what: "amend prefilled the HEAD summary" });
      await c.ui.fill({ role: "textbox", name: "커밋 메시지", within: PANEL }, "Update readme (amended)");
      await c.ui.click({ sel: `${PANEL} .cbtn` });
      await confirmIf(c.ui, "Amend", 1500);
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Update readme (amended)", "amended message");
      c.check(c.git(repo, "rev-parse HEAD") !== old, "HEAD is a new commit");
      c.eq(c.git(repo, "rev-parse HEAD~1"), parent, "same parent");
    },
  },
  {
    id: "commit.trailers",
    area: "Commit",
    title: "Sign-off and co-author trailers",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "trailers");
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "staged");
      await c.ui.click({ role: "button", name: "커밋 옵션", within: PANEL });
      await c.ui.click({ role: "checkbox", name: "Signed-off-by 붙이기", within: PANEL });
      // Co-author: the menu offers recent authors from the graph (the sandbox's fixed author).
      await c.ui.click({ role: "button", name: "공동 작성자 추가", within: PANEL });
      await c.ui.pick({ re: "^E2E Author <author@example\\.invalid>$" });
      await commit(c.ui, "With trailers");
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "With trailers", "committed");
      const body = c.git(repo, "log -1 --format=%B");
      c.check(/^Signed-off-by: E2E Author <author@example\.invalid>$/m.test(body), "Signed-off-by trailer", body);
      c.check(/^Co-authored-by: E2E Author <author@example\.invalid>$/m.test(body), "Co-authored-by trailer", body);
    },
  },
  {
    id: "commit.sign",
    area: "Commit",
    title: "Signed commit with the throwaway GPG test key (서명: 켜기)",
    needs: ["fixtures"],
    run: async (c) => {
      const repo = `${c.E}/sign`;
      c.remote.sandbox("play", "sign");
      const fpr = c.sh(`gpg --list-secret-keys --with-colons 'ratatosk test key' | awk -F: '/^fpr/ {print $10; exit}'`);
      c.check(/^[0-9A-F]{40}$/.test(fpr), "the fixture GPG key exists (make-fixtures.sh)", fpr);
      c.git(repo, `config user.signingkey ${fpr}`);
      const { openRepo } = await import("../lib/app.mjs");
      await openRepo(c.ui, repo);
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "staged");
      await c.ui.click({ role: "button", name: "커밋 옵션", within: PANEL });
      await c.ui.click({ role: "button", name: { re: "^서명:" }, within: PANEL });
      await c.ui.pick({ re: "^켜기" });
      await commit(c.ui, "Signed change");
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Signed change", "committed");
      c.eq(c.git(repo, "log -1 --format=%G?"), "G", "git verifies a good signature");
    },
  },
  {
    id: "commit.template",
    area: "Commit",
    title: "commit.template prefills the box",
    run: async (c) => {
      const repo = `${c.E}/tpl`;
      c.remote.sandbox("play", "tpl");
      c.sh(`printf 'Summary from template\\n\\n# comment line\\n' > ${c.q(repo + "/.git/msg.txt")}`);
      c.git(repo, "config commit.template .git/msg.txt");
      const { openRepo } = await import("../lib/app.mjs");
      await openRepo(c.ui, repo);
      await c.ui.until(`document.querySelector('${PANEL} [aria-label="커밋 메시지"]')?.value === "Summary from template"`, { what: "template summary in the box" });
      c.check(true, "summary prefilled from commit.template");
    },
  },
  {
    id: "commit.undo",
    area: "Commit",
    title: "Undo the last commit: branch moves back, changes stay staged, message comes back",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "undo");
      const before = c.git(repo, "rev-parse HEAD");
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "staged");
      await commit(c.ui, "To be undone");
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "To be undone", "committed");
      await c.ui.click({ role: "button", name: "마지막 커밋 되돌리기", within: PANEL });
      await confirmIf(c.ui, "되돌리기", 1500);
      await serverUntil(() => c.git(repo, "rev-parse HEAD") === before, "HEAD back");
      c.check(cached(c, repo).includes("notes.txt"), "changes are still staged");
      await c.ui.until(`document.querySelector('${PANEL} [aria-label="커밋 메시지"]')?.value === "To be undone"`, { what: "message restored into the box" });
    },
  },
  {
    id: "commit.hook-fail",
    area: "Commit",
    title: "A failing pre-commit hook shows its output; 훅 건너뛰기 commits",
    run: async (c) => {
      const repo = await openSandbox(c, "play", "hook");
      c.sh(`printf '#!/bin/sh\\necho "hook says no" >&2\\nexit 1\\n' > ${c.q(repo + "/.git/hooks/pre-commit")} && chmod +x ${c.q(repo + "/.git/hooks/pre-commit")}`);
      await rowAction(c, "notes.txt", "unstaged", "스테이징");
      await serverUntil(() => cached(c, repo).includes("notes.txt"), "staged");
      await c.ui.fill({ role: "textbox", name: "커밋 메시지", within: PANEL }, "Hooked");
      await c.ui.click({ sel: `${PANEL} .cbtn` });
      await c.ui.waitFor({ role: "dialog", text: "못했습니다" });
      await c.ui.click({ role: "button", name: "자세히", within: DIALOG, withinLast: true });
      c.check((await c.ui.text({ role: "dialog" })).includes("hook says no"), "the hook's output is shown");
      await c.ui.key("Escape");
      await c.ui.click({ role: "button", name: "커밋 옵션", within: PANEL });
      await c.ui.click({ role: "checkbox", name: "훅 건너뛰기", within: PANEL });
      await c.ui.click({ sel: `${PANEL} .cbtn` });
      await serverUntil(() => c.git(repo, "log -1 --format=%s") === "Hooked", "committed with --no-verify");
      await settle(c.ui, 2000).catch(() => {});
    },
  },
];

