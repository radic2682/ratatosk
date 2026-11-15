// Dev only (imported dynamically behind import.meta.env.DEV): URLs of the fictional
// portraits in design/avatars, so release builds never bundle them.
export const files: string[] = Object.values(
  import.meta.glob("../../../../design/avatars/*.{png,jpg,jpeg,webp}", { eager: true, query: "?url", import: "default" }) as Record<string, string>,
).sort();
