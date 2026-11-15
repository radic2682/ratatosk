// Fictional portraits for the mock (design/avatars/*, generated, no real people).
// The file list loads through a dynamic import behind import.meta.env.DEV, so the
// release bundle doesn't contain the images.

const files: Promise<string[]> = import.meta.env.DEV ? import("./avatarFiles").then((m) => m.files) : Promise.resolve([]);

const seen = new Map<string, number>();

/** A stable portrait per mock address, or null when there are none. */
export async function mockAvatarUrl(email: string): Promise<string | null> {
  const list = await files;
  if (!list.length) return null;
  // Every fifth distinct author (in the order they're first asked for) has no photo,
  // so the initials fallback stays visible next to the photos.
  if (!seen.has(email)) seen.set(email, seen.size);
  const n = seen.get(email)!;
  if (n % 5 === 4) return null;
  return list[(n - Math.floor(n / 5)) % list.length]; // distinct faces for the first authors
}
