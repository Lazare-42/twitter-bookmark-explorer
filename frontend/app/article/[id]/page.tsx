import Link from "next/link";
import { notFound } from "next/navigation";
import ArticleBody, { fromText } from "@/components/ArticleBody";
import { getArticle, getBookmarks } from "@/lib/store";

export const dynamic = "force-dynamic";

// Reader page for the X Article attached to a bookmark (its own or the quoted post's).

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
        <ArticleBody blocks={blocks} />
      </div>
    </main>
  );
}
