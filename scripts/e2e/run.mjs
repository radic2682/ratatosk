#!/usr/bin/env node
// Real-app end-to-end suite: drives the running debug build over CDP (port 9223) against the
// WSL test server and checks every result on the server with git (and on the local Forgejo
// through its API). See CONTRIBUTING.md, "End-to-end tests".
//
//   1. start the debug app once and keep it running:  cd app && npx tauri dev --config src-tauri/tauri.debug.conf.json
//   2. npm run e2e:real                    (from app/; or node scripts/e2e/run.mjs)
//
// Options:
//   --only <regex>      run scenarios whose id matches
//   --skip <regex>      leave out scenarios whose id matches
//   --no-reset          don't rebuild /home/dev/fixtures first
//   --list              print the scenario ids and exit
//   --keep-going=false  stop at the first failure
//
// Output: docs/design/qa-0.2.json (machine-readable) and docs/design/qa-0.2.md (summary);
// failure screenshots in target/e2e-real/.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ui, sleep } from "./lib/ui.mjs";
import { closeAllTabs } from "./lib/app.mjs";
import * as remote from "./lib/remote.mjs";
import { writeReport } from "./lib/report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../..");
const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
};
const flag = (name) => args.includes(`--${name}`);

const files = fs
  .readdirSync(path.join(here, "scenarios"))
  .filter((f) => f.endsWith(".mjs"))
  .sort();
const scenarios = [];
for (const f of files) {
  const mod = await import(new URL(`./scenarios/${f}`, import.meta.url));
  for (const s of mod.default) scenarios.push({ file: f, ...s });
}
const dup = scenarios.map((s) => s.id).filter((id, i, a) => a.indexOf(id) !== i);
if (dup.length) throw new Error(`duplicate scenario ids: ${dup.join(", ")}`);

if (flag("list")) {
  for (const s of scenarios) console.log(`${s.id.padEnd(34)} ${s.area.padEnd(12)} ${s.title}`);
  process.exit(0);
}

const only = opt("only") ? new RegExp(opt("only")) : null;
const skip = opt("skip") ? new RegExp(opt("skip")) : null;
const chosen = scenarios.filter((s) => (!only || only.test(s.id)) && !(skip && skip.test(s.id)));
const keepGoing = !args.includes("--keep-going=false");
const shotDir = path.join(root, "target", "e2e-real");

function log(...a) {
  console.log(new Date().toISOString().slice(11, 19), ...a);
}

// ───────────── prerequisites ─────────────

const env = { started: new Date().toISOString(), target: remote.TARGET, cdpPort: process.env.RATATOSK_CDP_PORT ?? "9223" };
try {
  env.serverGit = remote.sh("git --version");
} catch (e) {
  console.error(`The WSL test server is not reachable: ${e.message}`);
  process.exit(2);
}
let ui;
try {
  ui = await Ui.open({ shotDir, log });
} catch (e) {
  console.error(`The debug app is not reachable over CDP: ${e.message}\nStart it with: cd app && npx tauri dev --config src-tauri/tauri.debug.conf.json`);
  process.exit(2);
}
env.appUrl = await ui.eval("location.href");
env.forge = chosen.some((s) => s.needs?.includes("forge")) ? remote.forgeUp() : null;

if (!flag("no-reset") && chosen.some((s) => s.needs?.includes("fixtures"))) {
  log("rebuilding /home/dev/fixtures …");
  remote.resetFixtures();
}
remote.sandbox("reset", "");
// A clean page: no tabs, prompts or dialogs left from manual use.
await ui.reload();
await ui.eval(`localStorage.setItem("ratatosk.tour", JSON.stringify({ seen: [], dismissed: true }))`);

// ───────────── run ─────────────

const results = [];
for (const s of chosen) {
  const r = { id: s.id, area: s.area, title: s.title, file: s.file, status: "pass", ms: 0, checks: [], notes: [], timings: {} };
  const missing = (s.needs ?? []).filter((n) => (n === "forge" && !env.forge) || (n === "otp" && process.env.RATATOSK_E2E_NO_OTP));
  if (missing.length) {
    r.status = "skip";
    r.notes.push(`needs ${missing.join(", ")} (not available)`);
    results.push(r);
    log("SKIP", s.id, r.notes[0]);
    continue;
  }
  const ctx = {
    ui,
    remote,
    sh: remote.sh,
    git: remote.git,
    q: remote.q,
    E: remote.E2E,
    FIX: remote.FIX,
    TARGET: remote.TARGET,
    /** Records a server-side (or UI) check; throws when it fails. */
    check(ok, what, detail) {
      r.checks.push({ ok: !!ok, what, ...(detail === undefined ? {} : { detail: String(detail).slice(0, 300) }) });
      if (!ok) throw new Error(`check failed: ${what}${detail === undefined ? "" : ` (got ${String(detail).slice(0, 200)})`}`);
    },
    eq(actual, expected, what) {
      ctx.check(actual === expected, `${what} = ${JSON.stringify(expected)}`, actual);
    },
    note: (n) => r.notes.push(n),
    /** Times an async step; recorded in the report (anything over 1 s is flagged as slow). */
    async time(name, fn) {
      const t0 = Date.now();
      const v = await fn();
      r.timings[name] = Date.now() - t0;
      return v;
    },
    sleep,
  };
  const t0 = Date.now();
  log("RUN ", s.id, "-", s.title);
  try {
    await s.run(ctx);
  } catch (e) {
    r.status = "fail";
    r.error = String(e.message ?? e).slice(0, 1200);
    r.shot = await ui.shot(s.id).catch(() => null);
    log("FAIL", s.id, r.error.split("\n")[0]);
  }
  r.ms = Date.now() - t0;
  if (r.status === "pass") log("PASS", s.id, `${r.ms} ms`);
  results.push(r);
  // Leave a clean slate: close dialogs, menus and tabs.
  try {
    for (let i = 0; i < 4; i++) await ui.key("Escape");
    if (s.cleanup) await s.cleanup(ctx).catch((e) => log("cleanup", s.id, e.message));
    await closeAllTabs(ui);
  } catch (e) {
    log("reset after", s.id, "failed:", e.message, "— reloading");
    await ui.reload().catch(() => {});
  }
  if (r.status === "fail" && !keepGoing) break;
}

env.finished = new Date().toISOString();
const out = writeReport(root, env, results);
ui.close();
const n = (st) => results.filter((x) => x.status === st).length;
log(`done: ${n("pass")} passed, ${n("fail")} failed, ${n("skip")} skipped → ${path.relative(root, out.md)}, ${path.relative(root, out.json)}`);
process.exitCode = n("fail") ? 1 : 0;
