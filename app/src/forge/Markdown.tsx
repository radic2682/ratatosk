// Markdown from a forge (PR bodies) rendered SAFELY: the source is parsed into React text nodes
// with a few formatting elements (headings, lists, quotes, code, bold, italic, links). Raw HTML
// is never interpreted; tags show up as the text they are. Links are buttons that ask before
// opening the browser, and only http(s) links are offered.
import { Fragment, type ReactNode } from "react";
import { Check } from "lucide-react";

const MAX = 60_000;

export type Block =
  | { kind: "h"; level: number; text: string }
  | { kind: "p"; lines: string[] }
  | { kind: "code"; text: string; lang: string }
  | { kind: "quote"; blocks: Block[] }
  | { kind: "list"; ordered: boolean; start: number; items: { text: string; task: boolean | null }[] }
  | { kind: "hr" };

const FENCE = /^\s{0,3}(```+|~~~+)\s*([\w+-]*)/;
const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const HR = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const UL = /^\s{0,3}[-*+]\s+(.*)$/;
const OL = /^\s{0,3}(\d{1,9})[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const TASK = /^\[([ xX])\]\s+(.*)$/;

/** Splits markdown source into blocks (a pragmatic subset of CommonMark/GFM). */
export function parseBlocks(src: string): Block[] {
  const lines = src.replace(/\r\n?/g, "\n").split("\n");
  const out: Block[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const close = fence[1];
      const body: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trimStart().startsWith(close)) body.push(lines[i++]);
      i++;
      out.push({ kind: "code", text: body.join("\n"), lang: fence[2] });
      continue;
    }
    const h = HEADING.exec(line);
    if (h) {
      out.push({ kind: "h", level: h[1].length, text: h[2] });
      i++;
      continue;
    }
    if (HR.test(line)) {
      out.push({ kind: "hr" });
      i++;
      continue;
    }
    if (QUOTE.test(line)) {
      const inner: string[] = [];
      while (i < lines.length && lines[i].trim() && QUOTE.test(lines[i])) inner.push(QUOTE.exec(lines[i++])![1]);
      out.push({ kind: "quote", blocks: parseBlocks(inner.join("\n")) });
      continue;
    }
    const ul = UL.exec(line);
    const ol = OL.exec(line);
    if (ul || ol) {
      const ordered = !ul;
      const items: { text: string; task: boolean | null }[] = [];
      while (i < lines.length) {
        const m = ordered ? OL.exec(lines[i]) : UL.exec(lines[i]);
        if (m) {
          const text = ordered ? m[2] : m[1];
          const task = TASK.exec(text);
          items.push(task ? { text: task[2], task: task[1] !== " " } : { text, task: null });
          i++;
        } else if (lines[i].trim() && /^\s{2,}/.test(lines[i]) && items.length) {
          // A continuation line (or a nested item, flattened).
          items[items.length - 1].text += " " + lines[i].trim().replace(/^[-*+]\s+/, "");
          i++;
        } else break;
      }
      out.push({ kind: "list", ordered, start: ordered ? Number(ol![1]) : 1, items });
      continue;
    }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() && !FENCE.test(lines[i]) && !HEADING.test(lines[i]) && !QUOTE.test(lines[i]) && !UL.test(lines[i]) && !OL.test(lines[i]) && !HR.test(lines[i])) {
      para.push(lines[i++].trim());
    }
    out.push({ kind: "p", lines: para });
  }
  return out;
}

export type Inline =
  | { kind: "text"; text: string }
  | { kind: "code"; text: string }
  | { kind: "strong" | "em" | "del"; children: Inline[] }
  | { kind: "link"; text: string; url: string | null };

// Earliest match wins; each rule says how to turn its match into a node.
const RULES: { re: RegExp; make: (m: RegExpExecArray) => Inline }[] = [
  { re: /`([^`\n]+)`/, make: (m) => ({ kind: "code", text: m[1] }) },
  { re: /!\[([^\]\n]*)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/, make: (m) => ({ kind: "link", text: m[1] || m[2], url: safeUrl(m[2]) }) },
  { re: /\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)/, make: (m) => ({ kind: "link", text: m[1], url: safeUrl(m[2]) }) },
  { re: /<(https?:\/\/[^\s>]+)>/, make: (m) => ({ kind: "link", text: m[1], url: safeUrl(m[1]) }) },
  { re: /\*\*([^*\n]+?)\*\*|__([^_\n]+?)__/, make: (m) => ({ kind: "strong", children: parseInline(m[1] ?? m[2]) }) },
  { re: /~~([^~\n]+?)~~/, make: (m) => ({ kind: "del", children: parseInline(m[1]) }) },
  { re: /(?<![\w*])\*([^*\s][^*\n]*?)\*(?![\w*])|(?<![\w_])_([^_\s][^_\n]*?)_(?![\w_])/, make: (m) => ({ kind: "em", children: parseInline(m[1] ?? m[2]) }) },
  { re: /\bhttps?:\/\/[^\s<>()]+[^\s<>().,;:!?'"]/, make: (m) => ({ kind: "link", text: m[0], url: safeUrl(m[0]) }) },
];

/** Only plain http(s) URLs become links; everything else stays text. */
export function safeUrl(u: string): string | null {
  return /^https?:\/\/[^\s]+$/i.test(u) && u.length < 2048 ? u : null;
}

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let rest = src;
  while (rest) {
    let best: { at: number; m: RegExpExecArray; rule: (typeof RULES)[number] } | null = null;
    for (const rule of RULES) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.at)) best = { at: m.index, m, rule };
    }
    if (!best) {
      out.push({ kind: "text", text: rest });
      break;
    }
    if (best.at > 0) out.push({ kind: "text", text: rest.slice(0, best.at) });
    out.push(best.rule.make(best.m));
    rest = rest.slice(best.at + best.m[0].length);
  }
  return out;
}

function renderInline(nodes: Inline[], onLink: (url: string) => void): ReactNode {
  return nodes.map((n, i) => {
    switch (n.kind) {
      case "text":
        return <Fragment key={i}>{n.text}</Fragment>;
      case "code":
        return <code key={i}>{n.text}</code>;
      case "strong":
        return <strong key={i}>{renderInline(n.children, onLink)}</strong>;
      case "em":
        return <em key={i}>{renderInline(n.children, onLink)}</em>;
      case "del":
        return <del key={i}>{renderInline(n.children, onLink)}</del>;
      case "link":
        return n.url ? (
          <button key={i} type="button" className="md-link" data-tip={n.url} onClick={() => onLink(n.url!)}>
            {n.text}
          </button>
        ) : (
          <Fragment key={i}>{n.text}</Fragment>
        );
    }
  });
}

function renderBlocks(blocks: Block[], onLink: (url: string) => void): ReactNode {
  const inl = (s: string) => renderInline(parseInline(s), onLink);
  return blocks.map((b, i) => {
    switch (b.kind) {
      case "h": {
        const Tag = (b.level <= 2 ? "h3" : b.level <= 4 ? "h4" : "h5") as "h3";
        return <Tag key={i}>{inl(b.text)}</Tag>;
      }
      case "p":
        return (
          <p key={i}>
            {b.lines.map((l, j) => (
              <Fragment key={j}>
                {j > 0 && <br />}
                {inl(l)}
              </Fragment>
            ))}
          </p>
        );
      case "code":
        return (
          <pre key={i} className="md-pre selectable">
            <code>{b.text}</code>
          </pre>
        );
      case "quote":
        return <blockquote key={i}>{renderBlocks(b.blocks, onLink)}</blockquote>;
      case "hr":
        return <hr key={i} />;
      case "list": {
        const items = b.items.map((it, j) => (
          <li key={j} className={it.task !== null ? "md-task" : undefined}>
            {it.task !== null && <span className={it.task ? "md-box on" : "md-box"} role="checkbox" aria-checked={it.task} aria-disabled="true">
                {it.task && <Check size={9} strokeWidth={3.5} />}
              </span>}
            {inl(it.text)}
          </li>
        ));
        return b.ordered ? (
          <ol key={i} start={b.start}>
            {items}
          </ol>
        ) : (
          <ul key={i}>{items}</ul>
        );
      }
    }
  });
}

export function Markdown({ source, onLink }: { source: string; onLink: (url: string) => void }) {
  const cut = source.length > MAX;
  return (
    <div className="md selectable">
      {renderBlocks(parseBlocks(cut ? source.slice(0, MAX) : source), onLink)}
      {cut && <p className="dim">…</p>}
    </div>
  );
}
