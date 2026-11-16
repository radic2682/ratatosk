// Checks on the WSL test server (dev@localhost:2222, see docs/spec.md "Test environment" and
// scripts/dev/FIXTURES.md). Every command runs through `wsl -d <distro> -u <user> -- bash -c`.
// Secrets (the Forgejo token, the OTP secret) are read inside WSL and never come back to Node,
// except the current 6-digit OTP code, which the test has to type; it is never logged.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const DISTRO = process.env.RATATOSK_WSL_DISTRO ?? "Ubuntu-24.04";
export const TARGET = process.env.RATATOSK_E2E_TARGET ?? "dev@localhost:2222";
export const E2E = "/home/dev/e2e";
export const FIX = "/home/dev/fixtures";
export const FORGE = "http://localhost:3000";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "../../..");
/** The repo as WSL sees it (/mnt/c/...). */
export const WSL_REPO = "/mnt/" + repoRoot.replace(/\\/g, "/").replace(/^([A-Za-z]):/, (_, d) => d.toLowerCase());

export const q = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

// `--exec` hands the command to bash untouched; with `--` wsl.exe runs it through the login shell
// first, which expands `$10`, `$x` and the like before bash ever sees them.
export function sh(cmd, { user = "dev", allowFail = false, timeout = 120_000 } = {}) {
  try {
    return execFileSync("wsl", ["-d", DISTRO, "-u", user, "--exec", "bash", "-c", cmd], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "pipe"], windowsHide: true }).replace(/\r/g, "").trimEnd();
  } catch (e) {
    if (allowFail) return null;
    const err = (e.stderr ?? "").toString().trim().split("\n").slice(-6).join("\n");
    throw new Error(`server command failed: ${cmd.slice(0, 160)}\n${err}`);
  }
}

/** git -C <repo> <args> on the server (args is shell text; quote paths with q()). */
export const git = (repo, args, opts) => sh(`git -C ${q(repo)} ${args}`, opts);

export const sandbox = (kind, name) => sh(`bash ${q(WSL_REPO + "/scripts/e2e/sandbox.sh")} ${kind} ${q(name)}`, { timeout: 180_000 });
export const resetFixtures = () => sh(`bash ${q(WSL_REPO + "/scripts/dev/make-fixtures.sh")}`, { timeout: 600_000 });

/** Current TOTP code of the `otp` test user (FIXTURES.md "Extra test services"). */
export const otpCode = () => sh(`oathtool --totp -b "$(head -n1 /home/otp/.google_authenticator)"`, { user: "root" }); // release-scan-allow (test server account)

/** Seconds left in the current 30 s TOTP window. */
export const otpSecondsLeft = () => 30 - (Math.floor(Date.now() / 1000) % 30);

const TOKEN = `"$(sed -n 's/^token=[[:space:]]*//p' /root/ratatosk-forgejo.txt | tr -d '[:space:]')"`;

/** Forgejo REST call as the admin test user; returns parsed JSON (or null for 204). */
export function forge(method, apiPath, body) {
  const data = body === undefined ? "" : `-H 'Content-Type: application/json' --data ${q(JSON.stringify(body))}`;
  const out = sh(`curl -s -m 15 -X ${method} -H "Authorization: token ${TOKEN}" ${data} -w '\\n%{http_code}' ${q(FORGE + "/api/v1" + apiPath)}`, { user: "root" });
  const lines = out.split("\n");
  const code = Number(lines.pop());
  const text = lines.join("\n");
  if (code >= 400) throw new Error(`Forgejo ${method} ${apiPath}: HTTP ${code} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** Writes a git credential-store file (owned by dev) with the Forgejo test token for user `tester`,
 * so git and git-lfs in a test repo can push without asking. The token stays inside WSL. */
export function forgeCredentials(file) {
  sh(`umask 077 && printf 'http://tester:%s@localhost:3000\\n' ${TOKEN} > ${q(file)} && chown dev:dev ${q(file)}`, { user: "root" });
}

/** LFS lock list of a Forgejo repo straight from its LFS API (owner/repo). The LFS endpoints refuse
 * `Authorization: token`; they take the token as the password of HTTP basic auth. */
export function forgeLfsLocks(repo) {
  const out = sh(`curl -s -m 15 -u "${repo.split("/")[0]}:${TOKEN.slice(1, -1)}" -H 'Accept: application/vnd.git-lfs+json' ${q(`${FORGE}/${repo}.git/info/lfs/locks`)}`, { user: "root" });
  return JSON.parse(out).locks ?? [];
}

/** True when Forgejo answers; tries to start it once (FIXTURES.md: ratatosk-forgejo-start). */
export function forgeUp() {
  const ok = () => sh(`curl -s -m 3 -o /dev/null -w '%{http_code}' ${FORGE}/api/v1/version`, { allowFail: true }) === "200";
  if (ok()) return true;
  sh("ratatosk-forgejo-start", { user: "root", allowFail: true, timeout: 60_000 });
  for (let i = 0; i < 20; i++) {
    if (ok()) return true;
    execFileSync("powershell", ["-NoProfile", "-Command", "Start-Sleep -Milliseconds 500"]);
  }
  return false;
}

/** Number of `ratatosk serve` processes of user dev. */
export const serveCount = () => Number(sh(`pgrep -u dev -fc '[r]atatosk serve' || true`) || 0);
