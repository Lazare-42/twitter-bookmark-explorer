"use client";

import { useState } from "react";
import { amazonSearchLink, decodeEntities, purchaseLink, type Bookmark, type Media } from "@/lib/data";
import Link from "next/link";
import SmartLink from "./SmartLink";

function MediaRow({ media }: { media: Media[] }) {
  if (media.length === 0) return null;
  return (
    <div className="tweet-media">
      {media.slice(0, 4).map((m, i) =>
        m.thumb ? (
          <a key={i} href={m.orig || m.thumb} target="_blank" rel="noopener noreferrer">
            <img src={m.thumb.replace("name=thumb", "name=small")} alt="" loading="lazy" />
          </a>
        ) : null
      )}
    </div>
  );
}

// Thread view: the author's whole thread, with the bookmarked post highlighted.
// Long threads start collapsed to the opening post + the bookmarked one.
function Thread({ b }: { b: Bookmark }) {
  const posts = b.thread!;
  const focal = posts.findIndex((p) => p.id === b.id);
  const long = posts.length > 4;
  const [open, setOpen] = useState(!long);
  const shown = open ? posts.map((p, i) => ({ p, i })) : posts.map((p, i) => ({ p, i })).filter(({ i }) => i === 0 || i === focal);
  return (
    <div className="thread">
      <div className="thread-badge">
        🧵 Thread · {posts.length} posts · bookmarked #{focal + 1}
      </div>
      {shown.map(({ p, i }, k) => (
        <div key={p.id}>
          {!open && k > 0 && i > 1 && <div className="thread-gap">⋮ {i - 1} more</div>}
          <div className={"thread-post" + (i === focal ? " focal" : "")}>
            <div className="thread-n">{i + 1}/{posts.length}</div>
            <div className="tweet-text">{decodeEntities(p.text)}</div>
            <MediaRow media={p.media} />
          </div>
        </div>
      ))}
      {!open && focal < posts.length - 1 && (
        <div className="thread-gap">⋮ {posts.length - 1 - focal} more after</div>
      )}
      {long && (
        <button className="thread-toggle" onClick={() => setOpen(!open)}>
          {open ? "Collapse thread" : `Show all ${posts.length} posts`}
        </button>
      )}
    </div>
  );
}

// X Article: title and X's summary (or the preview); the body opens on its own
// reader page, /article/<bookmarkId>, so lists stay light.
function Article({ b }: { b: Bookmark }) {
  const a = b.article!;
  const minutes = Math.max(1, Math.round(a.chars / 1200));
  return (
    <div className="article">
      <div className="article-badge">📰 X Article{a.chars ? ` · ${minutes} min read` : ""}</div>
      {a.cover ? <img className="article-cover" src={a.cover} alt="" loading="lazy" /> : null}
      <div className="article-title">{a.title}</div>
      <div className="article-lede">{a.summary || a.preview}</div>
      {a.chars > 0 && (
        <Link className="thread-toggle" href={`/article/${b.id}`}>
          Read full article →
        </Link>
      )}
    </div>
  );
}

// Pages the bookmark links to that have a readable article → /read/<key>
function Reads({ b }: { b: Bookmark }) {
  return (
    <div className="reads">
      {b.reads!.map((r) => (
        <Link key={r.key} className="read-card" href={`/read/${r.key}`}>
          {r.image ? <img src={r.image} alt="" loading="lazy" /> : null}
          <div>
            <div className="read-site">
              {r.pdf ? "📄 PDF" : "🔗"} {r.site || new URL(r.url).hostname}
              {r.pdf?.pages ? ` · ${r.pdf.pages} pages` : ""}
              {r.chars ? ` · ${Math.max(1, Math.round(r.chars / 1200))} min read` : ""}
              {r.paywalled ? " · preview (paid)" : ""}
            </div>
            <div className="read-title">{r.title}</div>
            {r.description ? <div className="read-desc">{r.description}</div> : null}
          </div>
        </Link>
      ))}
    </div>
  );
}

export default function TweetCard({ b }: { b: Bookmark }) {
  const date = b.created_at.slice(0, 10);
  return (
    <article className="tweet-card">
      <div className="tweet-head">
        {b.avatar ? <img src={b.avatar} alt="" loading="lazy" /> : null}
        <div className="who">
          <span className="name">{b.name}</span>
          <span className="handle">@{b.screen_name}</span>
        </div>
        <div className="meta">
          <div>{date}</div>
          <SmartLink href={b.url}>open on X ↗</SmartLink>
        </div>
      </div>
      {b.thread ? (
        <Thread b={b} />
      ) : (
        <>
          <div className="tweet-text">{decodeEntities(b.text)}</div>
          <MediaRow media={b.media} />
        </>
      )}
      {b.article ? <Article b={b} /> : null}
      {b.reads ? <Reads b={b} /> : null}
      {b.books.length > 0 && (
        <div className="tweet-books">
          {b.books.map((bk, i) => (
            <SmartLink
              key={i}
              className="book-chip"
              href={purchaseLink(b) || amazonSearchLink(bk)}
              title={purchaseLink(b) ? "Purchase link from tweet" : "Search on amazon.fr"}
            >
              {bk.title}
              {bk.author ? ` — ${bk.author}` : ""} 🛒
            </SmartLink>
          ))}
        </div>
      )}
      {b.summary ? <div className="tweet-summary">{b.summary}</div> : null}
    </article>
  );
}
