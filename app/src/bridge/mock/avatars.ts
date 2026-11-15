// Fictional portraits for the mock (design/avatars/*, generated, no real people).
// Dev only: the glob sits behind import.meta.env.DEV so release builds don't bundle them.
import { hashStr } from "../../core/text";

const files: string[] = import.meta.env.DEV
  ? Object.values(import.meta.glob("../../../../design/avatars/*.{png,jpg,jpeg,webp}", { eager: true, query: "?url", import: "default" }) as Record<string, string>).sort()
  : [];

/** A stable portrait per mock address, or null when there are none. */
export function mockAvatarUrl(email: string): string | null {
  if (!files.length) return null;
  // Leave every fifth author without a photo so the fallback stays visible.
  const h = hashStr(email);
  if (h % 5 === 4) return null;
  return files[h % files.length];
}
