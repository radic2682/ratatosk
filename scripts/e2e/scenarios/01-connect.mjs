// Connect screen, prompts, reconnect, picker.
import { A, closeTab, connect, confirmIf, fillField, newTab, openPath, openSandbox, serverUntil, waitRepo } from "../lib/app.mjs";
import { sleep } from "../lib/ui.mjs";

export default [
  {
    id: "connect.freeform",
    area: "Connect",
    title: "Free-form user@host:port opens the picker at the home folder",
    run: async (c) => {
      await newTab(c.ui);
      await c.time("connect → picker", () => connect(c.ui, c.TARGET));
      const listed = await c.ui.text({ sel: `${A} .picker-list` });
      const home = c.sh("ls -1 /home/dev").split("\n").filter((x) => !x.startsWith("."));
      c.check(home.slice(0, 3).every((n) => listed.includes(n)), "picker lists the server's home folder", home.slice(0, 3).join(","));
    },
  },
  {
    id: "connect.otp",
    area: "Connect",
    title: "Key + one-time code (keyboard-interactive) through the OTP dialog",
    needs: ["otp"],
    run: async (c) => {
      // A code can be used once per 30 s window: wait for a fresh window when this one is nearly over.
      if (c.remote.otpSecondsLeft() < 8) await sleep(c.remote.otpSecondsLeft() * 1000 + 500);
      await newTab(c.ui);
      let asked = 0;
      await connect(c.ui, "otp@localhost:2222", {
        answer: async (ui) => {
          asked++;
          const text = await ui.text({ role: "dialog" });
          c.check(/인증 코드/.test(text), "the dialog is the OTP question", text.slice(0, 80));
          if (asked > 1) await sleep(c.remote.otpSecondsLeft() * 1000 + 500); // reused code: next window
          await ui.fill({ sel: "#prompt-input" }, c.remote.otpCode());
          await ui.key("Enter");
        },
      });
      c.check(asked >= 1, "an OTP question was asked");
      const listed = await c.ui.text({ sel: `${A} .crumbs` });
      c.check(/otp/.test(listed), "the picker opened in /home/otp", listed); // release-scan-allow
    },
  },
  {
    id: "connect.cancel",
    area: "Connect",
    title: "Cancel while connecting to an unroutable address",
    run: async (c) => {
      await newTab(c.ui);
      await c.ui.fill({ role: "textbox", name: "ssh 주소", within: A }, "dev@10.255.255.1");
      await c.ui.key("Enter");
      await c.ui.waitFor({ role: "status", within: A });
      await c.ui.click({ role: "button", name: "취소", within: `${A} [role="status"]` });
      await c.ui.waitGone({ role: "status", within: A }, { timeout: 5000 });
      c.check(!(await c.ui.exists({ role: "alert", within: A })), "no error after a cancel");
    },
  },
  {
    id: "connect.badhost",
    area: "Connect",
    title: "Unknown host name: short message, ssh output under 자세히",
    run: async (c) => {
      await newTab(c.ui);
      await c.ui.fill({ role: "textbox", name: "ssh 주소", within: A }, "dev@no-such-host.invalid");
      await c.ui.key("Enter");
      const b = await c.ui.waitFor({ role: "alert", within: A }, { timeout: 30_000 });
      c.check(!!b, "an error is shown");
      const text = await c.ui.text({ role: "alert", within: A });
      c.check(/서버 주소를 찾지 못했습니다|연결하지 못했습니다/.test(text), "the headline names the problem", text.slice(0, 120));
      await c.ui.click({ role: "button", name: "자세히", within: A });
      c.check(/no-such-host|resolve/i.test(await c.ui.text({ role: "alert", within: A })), "details carry ssh's own words");
    },
  },
  {
    id: "connect.reconnect",
    area: "Connect",
    title: "Server process killed: offline banner, 다시 연결 restores the repo",
    run: async (c) => {
      const before = new Set(c.sh(`pgrep -u dev -f '[r]atatosk serve' || true`).split("\n").filter(Boolean));
      await openSandbox(c, "play", "reconnect");
      const now = c.sh(`pgrep -u dev -f '[r]atatosk serve' || true`).split("\n").filter(Boolean);
      const mine = now.filter((p) => !before.has(p));
      c.check(mine.length === 1, "exactly one new ratatosk serve for this tab", now.join(","));
      c.sh(`kill ${mine[0]}`);
      await c.ui.waitFor({ role: "button", name: "다시 연결", within: A }, { timeout: 20_000 });
      await c.time("reconnect", async () => {
        await c.ui.click({ role: "button", name: "다시 연결", within: A });
        await c.ui.waitGone({ role: "button", name: "다시 연결", within: A }, { timeout: 30_000 });
        await waitRepo(c.ui);
      });
      c.check(await c.ui.exists({ sel: `${A} .f`, text: "notes.txt" }), "the changes list is back");
    },
  },
  {
    id: "picker.scan",
    area: "Repo picker",
    title: "Browse, path field and 저장소 찾기",
    run: async (c) => {
      c.remote.sandbox("play", "scan-a");
      c.remote.sandbox("rebase", "scan-b");
      await newTab(c.ui);
      await connect(c.ui, c.TARGET);
      await c.ui.fill({ role: "textbox", name: "경로 입력", within: A }, c.E);
      await c.ui.key("Enter");
      await c.ui.waitFor({ sel: `${A} .picker-list`, text: "scan-a" });
      await c.time("scan", async () => {
        await c.ui.click({ role: "button", name: "저장소 찾기", within: A });
        await c.ui.waitFor({ sel: `${A} .found-i`, text: "scan-b" }, { timeout: 20_000 });
      });
      const found = await c.ui.text({ sel: `${A} .found` });
      const onServer = c.sh(`find ${c.E} -maxdepth 3 -name .git -type d | wc -l`);
      c.check(found.includes("scan-a") && found.includes("scan-b"), "both sandboxes listed", found.slice(0, 200));
      c.note(`server has ${onServer} work trees under ${c.E}`);
      await c.ui.click({ sel: `${A} .found-i`, text: "scan-a" });
      await waitRepo(c.ui);
    },
  },
  {
    id: "picker.init",
    area: "Repo picker",
    title: "새 저장소 creates an empty repository on the server",
    run: async (c) => {
      await newTab(c.ui);
      await connect(c.ui, c.TARGET);
      await c.ui.fill({ role: "textbox", name: "경로 입력", within: A }, c.E);
      await c.ui.key("Enter");
      await c.ui.click({ role: "button", name: "새 저장소", within: A });
      await fillField(c.ui, "폴더 이름", "fresh-init", "my-project");
      await c.ui.key("Enter");
      // An empty repo has no graph rows: wait for the repo view's changes panel instead.
      await c.ui.waitFor({ sel: `${A} .pane.panel` }, { timeout: 20_000 });
      c.eq(c.git(`${c.E}/fresh-init`, "rev-parse --is-inside-work-tree"), "true", "git sees a work tree");
      c.eq(c.git(`${c.E}/fresh-init`, "rev-list --all --count"), "0", "no commits yet");
    },
  },
  {
    id: "picker.clone",
    area: "Repo picker",
    title: "Clone with progress lines; the clone opens and matches its source",
    run: async (c) => {
      c.remote.sandbox("play", "clone-src");
      await newTab(c.ui);
      await connect(c.ui, c.TARGET);
      await c.ui.fill({ role: "textbox", name: "경로 입력", within: A }, c.E);
      await c.ui.key("Enter");
      await c.ui.click({ role: "button", name: "Clone", within: A });
      await fillField(c.ui, "저장소 주소", `file://${c.E}/_remotes/clone-src.git`);
      await fillField(c.ui, "폴더 이름", "cloned");
      await c.time("clone → repo view", async () => {
        await c.ui.dialogButton("Clone");
        await waitRepo(c.ui, 60_000);
      });
      c.eq(c.git(`${c.E}/cloned`, "rev-parse HEAD"), c.git(`${c.E}/_remotes/clone-src.git`, "rev-parse main"), "cloned HEAD equals the source's main");
      c.check(c.git(`${c.E}/cloned`, "remote get-url origin").endsWith("clone-src.git"), "origin points at the source");
    },
  },
  {
    id: "picker.leave",
    area: "Repo picker",
    title: "다른 서버 disconnects and returns to the connect screen",
    run: async (c) => {
      await newTab(c.ui);
      await connect(c.ui, c.TARGET);
      await c.ui.click({ role: "button", name: "다른 서버", within: A });
      await c.ui.waitFor({ role: "textbox", name: "ssh 주소", within: A });
      c.check(true, "connect screen shown");
      await confirmIf(c.ui, "확인", 300);
      await closeTab(c.ui);
    },
  },
];

export { openPath };
