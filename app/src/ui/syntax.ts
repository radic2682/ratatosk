// Syntax highlighting for diff lines. The grammar bundle loads on first use;
// until then (and for unknown languages) lines render as plain text.
import { useEffect, useState } from "react";
import { flattenHast } from "../core/highlight";

type Seg = { text: string; cls: string };
type Lowlight = typeof import("./syntaxLangs")["lowlight"];

let engine: Lowlight | null = null;
let loading: Promise<Lowlight> | null = null;
const cache = new Map<string, Seg[]>();

function load(): Promise<Lowlight> {
  if (engine) return Promise.resolve(engine);
  loading ??= import("./syntaxLangs").then((m) => (engine = m.lowlight));
  return loading;
}

/** Highlighted segments for one line, or null when not (yet) available. */
export function highlightLine(lang: string | null, text: string): Seg[] | null {
  if (!lang || !engine || text.length > 2000) return null;
  const key = lang + "\u0000" + text;
  let hit = cache.get(key);
  if (!hit) {
    try {
      hit = flattenHast(engine.highlight(lang, text));
    } catch {
      hit = [{ text, cls: "" }];
    }
    if (cache.size > 20000) cache.clear();
    cache.set(key, hit);
  }
  return hit;
}

/** Re-renders once the grammars are in. */
export function useSyntaxReady(lang: string | null): boolean {
  const [ready, setReady] = useState(!!engine);
  useEffect(() => {
    if (!lang || engine) return;
    let alive = true;
    load()
      .then(() => alive && setReady(true))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [lang]);
  return ready || !!engine;
}
