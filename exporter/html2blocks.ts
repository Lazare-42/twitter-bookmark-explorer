/**
 * Article HTML → the same `Block[]` the X Article reader renders (see articles.ts).
 * Works on Readability output and on Substack's `body_html`. Block-level elements
 * become blocks; bold / italic / code / links inside them become inline ranges.
 * Math is kept when the page carries its TeX source (MathML annotation, Substack
 * `latex-rendered`, KaTeX annotation).
 */
import type { Block } from "./articles.ts";

const HEAD: Record<string, Block["type"]> = { H1: "h1", H2: "h2", H3: "h3", H4: "h3", H5: "h3", H6: "h3" };
const STYLE: Record<string, string> = { STRONG: "bold", B: "bold", EM: "italic", I: "italic", S: "strikethrough", DEL: "strikethrough", CODE: "code" };
const SKIP = new Set(["SCRIPT", "STYLE", "NOSCRIPT", "SVG", "BUTTON", "FORM", "INPUT", "IFRAME", "OBJECT", "TEMPLATE", "NAV", "FOOTER"]);
const SKIP_CLASS = /subscription-widget|subscribe-widget|button-wrapper|image-link-expand|share-dialog|post-ufi|paywall/;

function abs(u: string | null | undefined, base: string): string | null {
  if (!u || u.startsWith("data:") || u.startsWith("javascript:")) return null;
  try { return new URL(u, base).href; } catch { return null; }
}

function texOf(el: any): string | null {
  const ann = el.querySelector?.('annotation[encoding="application/x-tex"]');
  if (ann?.textContent?.trim()) return ann.textContent.trim();
  const attrs = el.getAttribute?.("data-attrs");
  if (attrs && /latex/.test(el.getAttribute?.("class") ?? "")) {
    try { const e = JSON.parse(attrs).persistentExpression ?? JSON.parse(attrs).expression; if (e) return e; } catch {}
  }
  return null;
}

export function htmlToBlocks(root: any, base: string): Block[] {
  const out: Block[] = [];
  // the block being filled with inline content
  let cur: Block | null = null;
  // images met inside a paragraph / link, emitted right after it
  let pending: Block[] = [];
  const open = (type: Block["type"]) => { flush(); cur = { type, text: "" }; };
  const flush = () => {
    const c = cur as Block | null;
    cur = null;
    const imgs = pending;
    pending = [];
    if (!c) { out.push(...imgs); return; }
    const raw = c.text ?? "";
    const lead = raw.length - raw.trimStart().length;
    const text = raw.trim();
    const shift = (r: { o: number; l: number }) => ({ ...r, o: r.o - lead });
    const fit = (r: { o: number; l: number }) => r.l > 0 && r.o >= 0 && r.o + r.l <= text.length;
    const styles = (c.styles ?? []).map(shift).filter(fit);
    const links = (c.links ?? []).map(shift).filter(fit);
    if (text) out.push({ type: c.type, text, ...(styles.length ? { styles } : {}), ...(links.length ? { links } : {}) });
    out.push(...imgs);
  };
  const ensure = () => { if (!cur) cur = { type: "p", text: "" }; return cur as Block; };

  const inline = (node: any, pre = false) => {
    if (node.nodeType === 3) {
      const t = pre ? node.textContent : node.textContent.replace(/\s+/g, " ");
      if (t) ensure().text += t;
      return;
    }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    if (SKIP.has(tag) || SKIP_CLASS.test(node.getAttribute("class") ?? "")) return;
    if (tag === "BR") { ensure().text += "\n"; return; }
    if (tag === "IMG") {
      const src = abs(node.getAttribute("src") || node.getAttribute("data-src"), base);
      // skip shields.io-style badges and tracking pixels
      const orig = node.getAttribute("data-canonical-src") ?? ""; // GitHub camo proxy keeps the original here
      if (src && !/shields\.io|badge|\b(1x1|pixel|spacer)\b/i.test(src + " " + orig)) pending.push({ type: "img", src });
      return;
    }
    if (tag === "MATH" || /latex|katex/.test(node.getAttribute("class") ?? "")) {
      const tx = texOf(node);
      if (tx) { ensure().text += `\\(${tx}\\)`; return; }
    }
    const b = ensure();
    const start = b.text!.length;
    for (const ch of node.childNodes) inline(ch, pre || tag === "PRE");
    const len = b.text!.length - start;
    if (!len) return;
    if (STYLE[tag]) (b.styles ??= []).push({ o: start, l: len, s: STYLE[tag] });
    if (tag === "A") { const href = abs(node.getAttribute("href"), base); if (href) (b.links ??= []).push({ o: start, l: len, href }); }
  };

  const img = (el: any) => {
    const src = abs(el.getAttribute("src") || el.getAttribute("data-src"), base);
    if (!src || /\b(1x1|pixel|spacer)\b/.test(src)) return;
    flush();
    out.push({ type: "img", src });
  };

  const block = (node: any, listType?: "ul" | "ol") => {
    if (node.nodeType === 3) { if (node.textContent.trim()) inline(node); return; }
    if (node.nodeType !== 1) return;
    const tag = node.tagName;
    const cls = node.getAttribute("class") ?? "";
    if (SKIP.has(tag) || SKIP_CLASS.test(cls)) return;
    const tx = /latex-rendered|katex-display/.test(cls) || tag === "MATH" ? texOf(node) : null;
    if (tx) { flush(); out.push({ type: "math", text: tx }); return; }
    if (HEAD[tag]) { open(HEAD[tag]); for (const ch of node.childNodes) inline(ch); flush(); return; }
    switch (tag) {
      case "P": open("p"); for (const ch of node.childNodes) inline(ch); flush(); return;
      case "UL": case "OL": flush(); for (const ch of node.childNodes) block(ch, tag === "UL" ? "ul" : "ol"); flush(); return;
      case "LI": {
        open(listType ?? "ul");
        for (const ch of node.childNodes) {
          if (ch.nodeType === 1 && (ch.tagName === "UL" || ch.tagName === "OL")) block(ch);
          else if (ch.nodeType === 1 && ch.tagName === "P") { for (const g of ch.childNodes) inline(g); if (cur) (cur as Block).text += " "; }
          else inline(ch);
        }
        flush();
        return;
      }
      case "BLOCKQUOTE": {
        flush();
        const before = out.length;
        for (const ch of node.childNodes) block(ch);
        flush();
        for (let k = before; k < out.length; k++) if (out[k].type === "p") out[k].type = "quote";
        return;
      }
      case "PRE": flush(); { const t = node.textContent.replace(/\n+$/, ""); if (t.trim()) out.push({ type: "code", text: t }); } return;
      case "HR": flush(); out.push({ type: "hr" }); return;
      case "IMG": img(node); return;
      case "FIGURE": {
        flush();
        const im = node.querySelector("img");
        if (im) img(im);
        const cap = node.querySelector("figcaption")?.textContent?.trim();
        const last = out[out.length - 1];
        if (cap && last?.type === "img") last.caption = cap;
        return;
      }
      case "TABLE":
        flush();
        for (const tr of node.querySelectorAll("tr")) {
          const cells = [...tr.querySelectorAll("th,td")].map((c: any) => c.textContent.replace(/\s+/g, " ").trim()).filter(Boolean);
          if (cells.length) out.push({ type: "p", text: cells.join("  ·  ") });
        }
        return;
      default: {
        // container (div, section, article, span-as-block…): blocks inside it, loose text as a paragraph
        const hasBlock = [...node.childNodes].some((c: any) => c.nodeType === 1 && /^(P|DIV|H[1-6]|UL|OL|LI|BLOCKQUOTE|PRE|FIGURE|TABLE|HR|SECTION|ARTICLE|IMG)$/.test(c.tagName));
        if (!hasBlock) { inline(node); return; }
        for (const ch of node.childNodes) block(ch);
        flush();
      }
    }
  };

  for (const ch of root.childNodes) block(ch);
  flush();
  // drop consecutive duplicate images (srcset variants, lightbox copies)
  return out.filter((b, i) => !(b.type === "img" && out[i - 1]?.type === "img" && out[i - 1].src === b.src));
}

/** Blocks → markdown-ish plain text (search + classification), like articleText. */
export function blocksText(blocks: Block[]): string {
  const P: Partial<Record<Block["type"], string>> = { h1: "# ", h2: "## ", h3: "### ", ul: "- ", ol: "1. ", quote: "> " };
  return blocks
    .map((b) => b.type === "code" ? "```\n" + b.text + "\n```" : b.type === "math" ? `$$${b.text}$$` : b.text ? (P[b.type] ?? "") + b.text : "")
    .filter(Boolean)
    .join("\n\n");
}
