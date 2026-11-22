// Deterministic fake data for the mock bridge. Generic names and example
// hosts only (example.com / 192.0.2.x documentation ranges).
import type { DiffLine, Hunk } from "../../protocol";

export function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1)),
    pick: <T,>(arr: readonly T[]) => arr[Math.floor(next() * arr.length)],
    chance: (p: number) => next() < p,
    sha: () => {
      let s = "";
      for (let i = 0; i < 40; i++) s += "0123456789abcdef"[Math.floor(next() * 16)];
      return s;
    },
  };
}
export type Rng = ReturnType<typeof rng>;

export function hashStr(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** The browser demo with the interface in English (not under tests): demo text in English too,
 * so screenshots of the English interface show no Korean. */
export const demoEnglish = (() => {
  try {
    return localStorage.getItem("ratatosk.lang") === "en" && !(window as unknown as { __RATATOSK_E2E__?: boolean }).__RATATOSK_E2E__;
  } catch {
    return false;
  }
})();
const DEMO_EN: Record<string, string> = {
  "그래프 캔버스 가상 스크롤": "Virtual scrolling for the graph canvas",
  "레인 색을 브랜치별로 고정": "Keep lane colors per branch",
  "inotify 한도 넘으면 주기 확인으로 전환": "Fall back to polling past the inotify limit",
  "ssh.exe 경로 자동으로 찾기": "Find ssh.exe automatically",
  "notify 크레이트로 작업 폴더 감시": "Watch the work tree with the notify crate",
  "OTP 질문을 askpass로 받아 입력창에 표시": "Show OTP prompts from askpass in a dialog",
  "통신 형식 v1 정리": "Settle the v1 wire format",
  "서버 실행 파일 musl 정적 빌드": "Build the server as a static musl binary",
  "ssh 한 번으로 버전 확인 · 업로드 · 실행": "Check, upload and run over one ssh call",
  "diff 화면 줄 번호 정렬": "Align line numbers in the diff view",
  "저장소 탭 끌어서 순서 바꾸기": "Reorder repository tabs by dragging",
  "gix로 커밋 기록 읽기": "Read history with gix",
  "Windows 11 창 모서리 맞추기": "Match Windows 11 window corners",
  "서버 목록을 ~/.ssh/config에서 읽기": "Read the server list from ~/.ssh/config",
  "README 정리": "Tidy up the README",
  "첫 연결 화면 시안": "First draft of the connect screen",
  "프로젝트 구조 정리": "Reorganize the project layout",
  "상태 표시줄 숫자 천 단위 구분": "Group thousands in the status bar",
  "검색 결과 위아래 키로 이동": "Move through search results with arrow keys",
  "스테이징 단위를 덩어리로 나누기": "Stage by hunk",
  "커밋 칸 글자 수 표시": "Show a character count in the commit box",
  "브랜치 만들기 창 다듬기": "Polish the new branch dialog",
  "Stash 목록 정렬 순서 수정": "Fix the stash list order",
  "Pull 진행 상황을 줄 단위로 표시": "Show pull progress line by line",
  "Push 실패 메시지 그대로 보여 주기": "Show push errors as they are",
  "큰 저장소에서 느려지던 부분을 고쳤습니다.\n\n측정: 12만 커밋 기준 첫 화면 180ms → 40ms.": "Fixes the slow path on large repositories.\n\nMeasured: first screen on 120k commits went from 180 ms to 40 ms.",
  "작은 정리입니다. 동작은 같습니다.": "Small cleanup. No behavior change.",
  "## 연결": "## Connecting",
  "시스템 ssh.exe를 그대로 씁니다.": "Uses the system ssh.exe as is.",
  "- 포트를 열지 않습니다.": "- Opens no ports.",
  "- 서버에 작은 실행 파일 하나만 둡니다.": "- Puts one small binary on the server.",
  "WIP on main: 실험용 레인 간격": "WIP on main: lane spacing experiment",
  "On fix/ssh-otp: 작업 중": "On fix/ssh-otp: in progress"
};
/** Demo text in the interface language. */
export const demoText = (s: string): string => (demoEnglish ? (DEMO_EN[s] ?? s) : s);

export const AUTHORS = [
  { name: "Alex Kim", email: "alex@example.com" },
  { name: "Sam Lee", email: "sam@example.com" },
  { name: "Jordan Park", email: "jordan@example.com" },
  { name: "Taylor Choi", email: "taylor@example.com" },
  { name: "Robin Jung", email: "robin@example.com" },
  { name: "Casey Han", email: "casey@example.com" },
] as const;

const VERBS = [
  "그래프 캔버스 가상 스크롤",
  "레인 색을 브랜치별로 고정",
  "inotify 한도 넘으면 주기 확인으로 전환",
  "ssh.exe 경로 자동으로 찾기",
  "notify 크레이트로 작업 폴더 감시",
  "OTP 질문을 askpass로 받아 입력창에 표시",
  "통신 형식 v1 정리",
  "서버 실행 파일 musl 정적 빌드",
  "ssh 한 번으로 버전 확인 · 업로드 · 실행",
  "diff 화면 줄 번호 정렬",
  "저장소 탭 끌어서 순서 바꾸기",
  "gix로 커밋 기록 읽기",
  "Windows 11 창 모서리 맞추기",
  "서버 목록을 ~/.ssh/config에서 읽기",
  "README 정리",
  "첫 연결 화면 시안",
  "프로젝트 구조 정리",
  "Fix off-by-one in hunk header parsing",
  "Bump serde to 1.0.215",
  "Add retry when the ssh process exits early",
  "Handle detached HEAD in status",
  "Speed up log paging for large repos",
  "Refactor frame reader into its own module",
  "Cache refs between requests",
  "Fix flaky watcher test on slow disks",
  "Log stderr of git commands at debug level",
  "상태 표시줄 숫자 천 단위 구분",
  "검색 결과 위아래 키로 이동",
  "스테이징 단위를 덩어리로 나누기",
  "커밋 칸 글자 수 표시",
  "브랜치 만들기 창 다듬기",
  "Stash 목록 정렬 순서 수정",
  "Pull 진행 상황을 줄 단위로 표시",
  "Push 실패 메시지 그대로 보여 주기",
  "Update CI matrix",
  "Remove unused dependency",
  "Tidy up error codes",
  "Make lane palette configurable",
  "Document the bootstrap script",
  "Add aarch64 build target",
] as const;

export const FEATURE_NAMES = [
  "feature/agent-watch",
  "fix/ssh-otp",
  "feature/repo-tabs",
  "feature/search",
  "fix/diff-tabs",
  "feature/stash-ui",
  "chore/deps",
  "feature/hunk-staging",
  "fix/watch-poll",
  "feature/progress-lines",
  "refactor/frames",
] as const;

export function commitMessage(r: Rng): { summary: string; body: string } {
  const summary = demoText(r.pick(VERBS));
  const body = r.chance(0.35)
    ? r.pick([
        "큰 저장소에서 느려지던 부분을 고쳤습니다.\n\n측정: 12만 커밋 기준 첫 화면 180ms → 40ms.",
        "Previously this broke when the remote had no upstream set.",
        "작은 정리입니다. 동작은 같습니다.",
        "Closes #42.\n\nAlso renames a few helpers for clarity.",
      ])
    : "";
  return { summary, body: demoText(body) };
}

export const PATHS = [
  "src/graph/lanes.ts",
  "src/graph/canvas.ts",
  "src/graph/virtual-scroll.ts",
  "src/panel/ChangesPanel.tsx",
  "src/panel/DiffView.tsx",
  "src/bridge/tauri.ts",
  "crates/server/src/main.rs",
  "crates/server/src/watch.rs",
  "crates/server/src/graph.rs",
  "crates/protocol/src/lib.rs",
  "app/src-tauri/src/ssh.rs",
  "docs/spec.md",
  "README.md",
  "Cargo.toml",
  "package.json",
] as const;

const TS_LINES = [
  "const lane = free.pop() ?? next++;",
  "lanes.set(sha, { lane, color });",
  "if (row.parents.length > 1) mergeCount++;",
  "export function drawRow(ctx: CanvasRenderingContext2D, row: GraphRow) {",
  "  ctx.lineWidth = 2;",
  "  ctx.beginPath();",
  "return rows.slice(offset, offset + limit);",
  "const top = Math.floor(scrollTop / ROW_H);",
  "useEffect(() => load(page), [page]);",
  "}",
];
const RS_LINES = [
  "let mut lanes: Vec<Option<Lane>> = Vec::new();",
  "for (i, commit) in commits.iter().enumerate() {",
  "    let lane = free_slot(&mut lanes);",
  "    rows.push(GraphRow { lane, ..Default::default() });",
  "}",
  "watcher.watch(&root, RecursiveMode::Recursive)?;",
  "let out = Command::new(\"git\").args([\"status\", \"--porcelain=v2\", \"-z\"]).output()?;",
  "Ok(Response::Done { summary: None })",
];
const MD_LINES = [
  "## 연결",
  "시스템 ssh.exe를 그대로 씁니다.",
  "- 포트를 열지 않습니다.",
  "- 서버에 작은 실행 파일 하나만 둡니다.",
  "",
  "Fast on huge repos, live updates, a nice graph.",
].map(demoText);

function linePool(path: string) {
  if (path.endsWith(".rs") || path.endsWith(".toml")) return RS_LINES;
  if (path.endsWith(".md")) return MD_LINES;
  return TS_LINES;
}

/** Fake hunks for a file. `adds`/`removes` roughly bound the size. */
export function makeHunks(path: string, seed: number, count: number, opts?: { onlyAdd?: boolean; onlyRemove?: boolean; size?: number }): Hunk[] {
  const r = rng(seed);
  const pool = linePool(path);
  const hunks: Hunk[] = [];
  let oldLine = r.int(1, 20);
  let newLine = oldLine;
  for (let h = 0; h < count; h++) {
    const lines: DiffLine[] = [];
    const oldStart = oldLine;
    const newStart = newLine;
    const ctxBefore = opts?.onlyAdd || opts?.onlyRemove ? 0 : r.int(1, 3);
    for (let i = 0; i < ctxBefore; i++) lines.push({ kind: "context", oldNo: oldLine++, newNo: newLine++, text: r.pick(pool) });
    const size = opts?.size ?? r.int(1, 4);
    const removes = opts?.onlyAdd ? 0 : opts?.onlyRemove ? size : r.int(0, size);
    const adds = opts?.onlyRemove ? 0 : opts?.onlyAdd ? size : r.int(removes === 0 ? 1 : 0, size);
    for (let i = 0; i < removes; i++) lines.push({ kind: "remove", oldNo: oldLine++, newNo: null, text: r.pick(pool) });
    for (let i = 0; i < adds; i++) lines.push({ kind: "add", oldNo: null, newNo: newLine++, text: r.pick(pool) });
    const ctxAfter = opts?.onlyAdd || opts?.onlyRemove ? 0 : r.int(1, 2);
    for (let i = 0; i < ctxAfter; i++) lines.push({ kind: "context", oldNo: oldLine++, newNo: newLine++, text: r.pick(pool) });
    const oldLines = lines.filter((l) => l.kind !== "add").length;
    const newLines = lines.filter((l) => l.kind !== "remove").length;
    const ctxName = pool === RS_LINES ? "fn layout(commits: &[Commit])" : pool === MD_LINES ? "" : "function layout()";
    hunks.push(withId({
      header: `@@ -${oldStart},${oldLines} +${newStart},${newLines} @@${ctxName ? " " + ctxName : ""}`,
      oldStart,
      oldLines,
      newStart,
      newLines,
      lines,
    }));
    const gap = r.int(8, 40);
    oldLine += gap;
    newLine += gap;
  }
  return hunks;
}

export function countHunks(hunks: Hunk[]) {
  let added = 0;
  let removed = 0;
  for (const h of hunks)
    for (const l of h.lines) {
      if (l.kind === "add") added++;
      else if (l.kind === "remove") removed++;
    }
  return { added, removed };
}

/** Short content hash, like the server: header + lines. */
export function hunkIdOf(h: Pick<Hunk, "header" | "lines">): string {
  return hashStr(h.header + "\n" + h.lines.map((l) => l.kind[0] + l.text).join("\n")).toString(16).padStart(8, "0");
}

export function withId(h: Omit<Hunk, "id" | "complete">, complete = true): Hunk {
  return { ...h, id: hunkIdOf(h), complete };
}
