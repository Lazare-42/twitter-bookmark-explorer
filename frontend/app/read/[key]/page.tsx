import Link from "next/link";
import { notFound } from "next/navigation";
import ArticleBody from "@/components/ArticleBody";
import { getBookmarks, getLinkRead, linkKey } from "@/lib/store";

export const dynamic = "force-dynamic";

// Reader page for a page a bookmark links to (Substack post, blog post, paper…),
// extracted by exporter/links.ts.
export default async function ReadPage({ params }: { params: Promise<{ key: string }> }) {
  const { key } = await params;
  const r = getLinkRead(key);
  if (!r) notFound();
  const { meta, body } = r;
  const url = meta.final || meta.url;
  const from = getBookmarks().find((b) => b.reads?.some((x) => x.key === key) || (b.links ?? []).some((u) => linkKey(u) === key));
  const minutes = Math.max(1, Math.round(meta.chars / 1200));
  return (
    <main className="reader">
      <p className="page-sub">
        {from ? (
          <>
            <Link href={`/theme/${from.theme}`}>← {from.theme}</Link> · bookmarked from @{from.screen_name} ·{" "}
          </>
        ) : null}
        <a href={url} target="_blank" rel="noopener noreferrer">open original ↗</a>
      </p>
      {meta.image ? <img className="reader-cover" src={meta.image} alt="" /> : null}
      <h1 className="reader-title">{meta.title || body.title}</h1>
      <p className="page-sub">
        🔗 {meta.site}
        {body.byline ? ` · ${body.byline}` : ""} · {minutes} min read
      </p>
      {meta.paywalled ? (
        <div className="reader-summary">
          Paid post: this is the free preview. <a href={url} target="_blank" rel="noopener noreferrer">Read the rest on the site ↗</a>
        </div>
      ) : null}
      <div className="reader-body">
        <ArticleBody blocks={body.blocks} />
      </div>
    </main>
  );
}
