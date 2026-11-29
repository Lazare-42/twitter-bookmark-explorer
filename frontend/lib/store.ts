// Server-only data access (node:fs) — keep out of client components; they
// import types/helpers from "./data" instead.
import { createHash } from "node:crypto";
import fs from "node:fs";
import nodePath from "node:path";
import { THEME_LABELS, purchaseLink, type ArticleInfo, type Bookmark, type LinkRead } from "./data";

// Runtime data: BOOKMARKS_DATA (default ./data/enriched.json, relative to the
// server's cwd) is the file the daily sync job writes. It is re-read whenever its
// mtime changes — no rebuild needed to publish new bookmarks. No data is bundled
// into the build.
let cache: { key: string; data: Bookmark[] } | null = null;

function mtime(path: string | undefined): number {
  try {
    return path ? fs.statSync(path).mtimeMs : 0;
  } catch {
    return 0;
  }
}

// threads.json (BOOKMARKS_THREADS): { "<bookmarkId>": { checked, thread: ThreadPost[] | null } }
function readThreads(path: string | undefined): Record<string, { thread: Bookmark["thread"] | null }> {
  try {
    return path ? JSON.parse(fs.readFileSync(path, "utf8")) : {};
  } catch {
    return {};
  }
}

// articles.json (BOOKMARKS_ARTICLES, default next to BOOKMARKS_DATA):
// { "<bookmarkId>": { checked, article: { id, title, preview, summary, cover, text, blocks? } | null } }
// `blocks` mirrors exporter/articles.ts `Block`: the body with math, images, embeds and inline styles.
export type ArticleBlock = {
  type: "h1" | "h2" | "h3" | "p" | "ul" | "ol" | "quote" | "code" | "math" | "img" | "tweet" | "hr";
  text?: string;
  styles?: { o: number; l: number; s: string }[];
  links?: { o: number; l: number; href: string }[];
  src?: string;
  caption?: string;
  tweet?: string;
};
type StoredArticle = Omit<ArticleInfo, "chars"> & { text: string; blocks?: ArticleBlock[] };
let articleCache: { key: number; data: Record<string, StoredArticle> } | null = null;

function articlesPath(): string {
  return process.env.BOOKMARKS_ARTICLES ||
    nodePath.join(nodePath.dirname(process.env.BOOKMARKS_DATA || "data/enriched.json"), "articles.json");
}

function readArticles(): Record<string, StoredArticle> {
  const path = articlesPath();
  const key = mtime(path);
  if (articleCache && articleCache.key === key) return articleCache.data;
  const data: Record<string, StoredArticle> = {};
  try {
    const raw = JSON.parse(fs.readFileSync(path, "utf8")) as Record<string, { article: StoredArticle | null }>;
    for (const [id, v] of Object.entries(raw)) if (v.article) data[id] = v.article;
  } catch {
    if (articleCache) return articleCache.data;
  }
  articleCache = { key, data };
  return data;
}

/** Full article for a bookmark (the /article/<id> reader page), or null. */
export function getArticle(bookmarkId: string): StoredArticle | null {
  return readArticles()[bookmarkId] ?? null;
}

// links.json (next to BOOKMARKS_DATA): { "<key>": LinkMeta } for every page a bookmark
// links to; links/<key>.json holds the article body of the ones that have one.
// key = sha1(url)[0:16] — same as exporter/links.ts.
type LinkMeta = {
  url: string; final: string | null; kind: string; site: string | null; title: string | null;
  description: string | null; image: string | null; chars: number; paywalled?: boolean;
  pdf?: { pages: number; bytes: number };
};
export type LinkBody = { title: string; byline: string | null; text: string; blocks: ArticleBlock[] };
const MIN_READ = 1200; // shorter pages are not shown as readable articles
let linksCache: { key: number; data: Record<string, LinkMeta> } | null = null;

const dataDir = () => nodePath.dirname(process.env.BOOKMARKS_DATA || "data/enriched.json");
const linksPath = () => nodePath.join(dataDir(), "links.json");
export const linkKey = (url: string) => createHash("sha1").update(url).digest("hex").slice(0, 16);

function readLinks(): Record<string, LinkMeta> {
  const path = linksPath();
  const key = mtime(path);
  if (linksCache && linksCache.key === key) return linksCache.data;
  let data: Record<string, LinkMeta> = {};
  try {
    data = JSON.parse(fs.readFileSync(path, "utf8"));
  } catch {
    if (linksCache) return linksCache.data;
  }
  linksCache = { key, data };
  return data;
}

const validKey = (key: string) => /^[0-9a-f]{16}$/.test(key);

/** A linked page's metadata + article body (the /read/<key> page), or null.
 *  A PDF without a text layer has no body, only the file. */
export function getLinkRead(key: string): { meta: LinkMeta; body: LinkBody | null } | null {
  if (!validKey(key)) return null;
  const meta = readLinks()[key];
  if (!meta?.chars && !meta?.pdf) return null;
  try {
    return { meta, body: JSON.parse(fs.readFileSync(nodePath.join(dataDir(), "links", `${key}.json`), "utf8")) };
  } catch {
    return meta.pdf ? { meta, body: null } : null;
  }
}

/** Path of a kept linked PDF, or null. */
export function linkPdfPath(key: string): string | null {
  if (!validKey(key) || !readLinks()[key]?.pdf) return null;
  const p = nodePath.join(dataDir(), "pdfs", `${key}.pdf`);
  return fs.existsSync(p) ? p : null;
}

export function getBookmarks(): Bookmark[] {
  const path = process.env.BOOKMARKS_DATA || "data/enriched.json";
  const threadsPath = process.env.BOOKMARKS_THREADS;
  const key = `${mtime(path)}:${mtime(threadsPath)}:${mtime(articlesPath())}:${mtime(linksPath())}`;
  if (cache && cache.key === key) return cache.data;
  let base: Bookmark[] = [];
  try {
    base = JSON.parse(fs.readFileSync(path, "utf8")) as Bookmark[];
  } catch {
    /* missing/mid-write/corrupt → keep last good copy, else serve nothing */
    if (cache) return cache.data;
  }
  const threads = readThreads(threadsPath);
  const articles = readArticles();
  const links = readLinks();
  const data = base.map((b) => {
    const t = threads[b.id]?.thread;
    const a = articles[b.id];
    // ingest stores title + preview for new article bookmarks; articles.json adds the rest
    const article: ArticleInfo | null = a
      ? { id: a.id, title: a.title, preview: a.preview, summary: a.summary, cover: a.cover, chars: a.text.length }
      : b.article ? { ...b.article, summary: null, cover: null, chars: 0 } : null;
    // readable pages it links to (its own links, then the rest of its thread's)
    const urls = [...new Set([...(b.links ?? []), ...(t ?? []).flatMap((p) => p.links ?? [])])];
    const reads: LinkRead[] = [];
    for (const u of urls) {
      const k = linkKey(u), m = links[k];
      if (m && (m.chars >= MIN_READ || m.pdf))
        reads.push({
          key: k, url: m.final || m.url, title: m.title || u, site: m.site, description: m.description, image: m.image,
          chars: m.chars, paywalled: !!m.paywalled, pdf: m.pdf ? { pages: m.pdf.pages } : null,
        });
    }
    return { ...b, ...(t && t.length > 1 ? { thread: t } : {}), article, ...(reads.length ? { reads } : {}) };
  });
  cache = { key, data };
  return data;
}

export function themeCounts(): { theme: string; label: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const b of getBookmarks()) counts.set(b.theme, (counts.get(b.theme) || 0) + 1);
  return Object.keys(THEME_LABELS)
    .filter((t) => counts.has(t))
    .map((t) => ({ theme: t, label: THEME_LABELS[t], count: counts.get(t)! }));
}

export function byTheme(theme: string): Bookmark[] {
  return getBookmarks()
    .filter((b) => b.theme === theme)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export function bookRecs(): Bookmark[] {
  return getBookmarks()
    .filter((b) => b.is_book)
    .sort((a, b) => b.created_at.localeCompare(a.created_at));
}

export type AggBook = {
  title: string;
  author: string | null;
  count: number;
  tweetIds: string[];
  link: string | null; // purchase link from a source tweet, when one had it
};

// Aggregate extracted books across tweets, deduped by normalized title.
export function aggregatedBooks(): AggBook[] {
  const map = new Map<string, AggBook>();
  for (const b of getBookmarks()) {
    for (const bk of b.books || []) {
      if (!bk.title) continue;
      const key = bk.title.toLowerCase().replace(/[^a-z0-9à-ÿ]+/gi, " ").trim();
      if (!key) continue;
      const existing = map.get(key);
      const link = purchaseLink(b);
      if (existing) {
        existing.count += 1;
        existing.tweetIds.push(b.id);
        if (!existing.author && bk.author) existing.author = bk.author;
        if (!existing.link && link) existing.link = link;
      } else {
        map.set(key, {
          title: bk.title,
          author: bk.author,
          count: 1,
          tweetIds: [b.id],
          link,
        });
      }
    }
  }
  return [...map.values()].sort(
    (a, b) => b.count - a.count || a.title.localeCompare(b.title)
  );
}
