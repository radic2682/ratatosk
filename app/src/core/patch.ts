// Patch bytes travel as base64: they need not be UTF-8 (a latin-1 file, CRLF line ends).

export function bytesToBase64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

export const base64ToBytes = (data: string): Uint8Array => Uint8Array.from(atob(data), (c) => c.charCodeAt(0));

/** The text, or null when the bytes are not UTF-8 (copying it would change them). */
export function utf8Of(data: string): string | null {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(base64ToBytes(data));
  } catch {
    return null;
  }
}

/** Pasted text as `applyPatch` data: git wants LF ends and a final newline. */
export function textToPatch(text: string): string {
  const t = text.replace(/\r\n/g, "\n");
  return bytesToBase64(new TextEncoder().encode(t.endsWith("\n") ? t : `${t}\n`));
}

/**
 * Mail format (`git format-patch`), which `git am` needs: a `From ` / `From:` / `Subject:` line
 * before any diff. Mirrors `is_mail_patch` in crates/protocol.
 */
export function isMailPatch(text: string): boolean {
  for (const line of text.split("\n", 40)) {
    if (line.startsWith("diff ") || line.startsWith("--- ")) return false;
    if (line.startsWith("From ") || line.startsWith("From: ") || line.startsWith("Subject: ")) return true;
  }
  return false;
}

/** Commits of an mbox and files its diffs touch, for the dialog's summary line. */
export function patchSummary(text: string): { commits: number; files: number } {
  const files = new Set<string>();
  let commits = 0;
  for (const line of text.split("\n")) {
    if (/^From [0-9a-f]{40,64} /.test(line)) commits++;
    const m = /^diff --git a\/.* b\/(.*?)\r?$/.exec(line) ?? /^\+\+\+ (?:b\/)?([^\t\r]+)/.exec(line);
    if (m && m[1] !== "/dev/null") files.add(m[1]);
  }
  return { commits: commits || (isMailPatch(text) ? 1 : 0), files: files.size };
}
