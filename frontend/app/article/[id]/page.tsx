import { Fragment, type ReactNode } from "react";
import Link from "next/link";
import { notFound } from "next/navigation";
import katex from "katex";
import "katex/dist/katex.min.css";
import { getArticle, getBookmarks, type ArticleBlock } from "@/lib/store";

export const dynamic = "force-dynamic";

// Reader page for the X Article attached to a bookmark (its own or the quoted post's).

function tex(src: string, display: boolean): string {
  return katex.renderToString(src, { displayMode: display, throwOnError: false, strict: "ignore" });
}

// text + bold/italic/link ranges → nested inline elements
function inline(b: ArticleBlock): ReactNode {
  const text = b.text ?? "";
  const cuts = new Set([0, text.length]);
  for (const r of [...(b.styles ?? []), ...(b.links ?? [])]) { cuts.add(r.o); cuts.add(Math.min(text.length, r.o + r.l)); }
  const at = [...cuts].sort((x, y) => x - y);
  const out: ReactNode[] = [];
  for (let k = 0; k < at.length - 1; k++) {
    const [s, e] = [at[k], at[k + 1]];
    if (s >= e) continue;
    let node: ReactNode = text.slice(s, e);
    const on = (r: { o: number; l: number }) => r.o <= s && r.o + r.l >= e;
    for (const st of (b.styles ?? []).filter(on)) {
      if (st.s === "bold") node = <strong>{node}</strong>;
      else if (st.s === "italic") node = <em>{node}</em>;
      else if (st.s === "strikethrough") node = <s>{node}</s>;
      else if (st.s === "code") node = <code>{node}</code>;
    }
    const link = (b.links ?? []).find(on);
    if (link) node = <a href={link.href} target="_blank" rel="noopener noreferrer">{node}</a>;
    out.push(<Fragment key={k}>{node}</Fragment>);
  }
  return out;
}

function Blocks({ blocks }: { blocks: ArticleBlock[] }) {
  const out: ReactNode[] = [];
  for (let i = 0; i < blocks.length; i++) {
    const b = blocks[i];
    if (b.type === "ul" || b.type === "ol") {
      const items: ArticleBlock[] = [];
      while (i < blocks.length && blocks[i].type === b.type) items.push(blocks[i++]);
      i--;
      const L = b.type;
      out.push(<L key={i}>{items.map((it, k) => <li key={k}>{inline(it)}</li>)}</L>);
      continue;
    }
    switch (b.type) {
      case "h1": out.push(<h2 key={i}>{inline(b)}</h2>); break;
      case "h2": out.push(<h3 key={i}>{inline(b)}</h3>); break;
      case "h3": out.push(<h4 key={i}>{inline(b)}</h4>); break;
      case "quote": out.push(<blockquote key={i}>{inline(b)}</blockquote>); break;
      case "code": out.push(<pre key={i}><code>{b.text}</code></pre>); break;
      case "math": out.push(<div key={i} className="reader-math" dangerouslySetInnerHTML={{ __html: tex(b.text ?? "", true) }} />); break;
      case "img":
        out.push(
          <figure key={i}>
            <a href={b.src} target="_blank" rel="noopener noreferrer"><img src={b.src} alt={b.caption ?? ""} loading="lazy" /></a>
            {b.caption ? <figcaption>{b.caption}</figcaption> : null}
          </figure>
        );
        break;
      case "tweet":
        out.push(
          <a key={i} className="reader-embed" href={`https://x.com/i/status/${b.tweet}`} target="_blank" rel="noopener noreferrer">
            Embedded post · open on X ↗
          </a>
        );
        break;
      case "hr": out.push(<hr key={i} />); break;
      default: out.push(<p key={i}>{inline(b)}</p>);
    }
  }
  return <>{out}</>;
}

// articles fetched before structured blocks existed only have markdown-ish text
function fromText(text: string): ArticleBlock[] {
  return text.split("\n\n").map((p) => {
    const h = /^(#{1,3}) ([\s\S]*)$/.exec(p);
    if (h) return { type: (["h1", "h2", "h3"] as const)[h[1].length - 1], text: h[2] };
    if (p.startsWith("- ")) return { type: "ul", text: p.slice(2) };
    return { type: "p", text: p };
  });
}

export default async function ArticlePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const a = getArticle(id);
  if (!a) notFound();
  const b = getBookmarks().find((x) => x.id === id);
  const blocks = a.blocks?.length ? a.blocks : fromText(a.text);
  const minutes = Math.max(1, Math.round(a.text.length / 1200));
  return (
    <main className="reader">
      {b ? (
        <p className="page-sub">
          <Link href={`/theme/${b.theme}`}>← {b.theme}</Link> · bookmarked from @{b.screen_name} ·{" "}
          <a href={`https://x.com/i/article/${a.id}`} target="_blank" rel="noopener noreferrer">open on X ↗</a>
        </p>
      ) : null}
      {a.cover ? <img className="reader-cover" src={a.cover} alt="" /> : null}
      <h1 className="reader-title">{a.title}</h1>
      <p className="page-sub">📰 X Article · {minutes} min read</p>
      {a.summary ? <div className="reader-summary">{a.summary}</div> : null}
      <div className="reader-body">
        <Blocks blocks={blocks} />
      </div>
    </main>
  );
}
