/**
 * X Article fetcher — for each bookmark that is (or quotes) an X Article, open its
 * status page in the logged-in persistent profile, capture the page's own
 * conversation (TweetDetail, server-rendered since Dec 2026), and keep the article's title, X's summary and
 * the full body as plain text. The bookmarks export only carries a ~200-char preview.
 *
 *   tsx articles.ts --ids-file ids.txt --out articles.json [--limit N] [--delay-min 3 --delay-max 7]
 *
 * articles.json: { "<bookmarkId>": { "checked": "<iso>", "article": Article | null } }
 *   article = null → the bookmark holds no article (or it is unavailable)
 * Resumable: ids already in the out file are skipped (except articles stored without
 * `blocks`, which are fetched again); checkpoints every 10 posts.
 * Exit codes: 0 ok · 2 auth failure / rate-limited out · 1 other.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthError, ensureSession, jitter, launch, log, sleep } from "./export.ts";
import { loadStatus } from "./xshape.ts";

function arg(name: string, def = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}

export type Article = {
  id: string; // article rest_id (x.com/i/article/<id>)
  owner: string; // tweet that carries the article (the bookmark itself, or the tweet it quotes)
  title: string;
  preview: string;
  summary: string | null; // X's own bullet summary, when it has one
  cover: string | null;
  text: string; // full body as plain text, markdown-ish ("# " headers, "- " list items) — for search + classification
  blocks?: Block[]; // full body with structure (math, images, embeds, inline styles) — for the reader page
};

/** One rendered block of an article. Inline offsets are in UTF-16 units of `text`. */
export type Block = {
  type: "h1" | "h2" | "h3" | "p" | "ul" | "ol" | "quote" | "code" | "math" | "img" | "tweet" | "hr";
  text?: string; // p/h*/li/quote/code: the text · math: the TeX source
  styles?: { o: number; l: number; s: string }[]; // bold / italic / strikethrough ranges
  links?: { o: number; l: number; href: string }[];
  src?: string; // img
  caption?: string; // img
  tweet?: string; // tweet id of an embedded post
};

// ── TweetDetail → article ────────────────────────────────────────────────────
function unwrap(t: any): any {
  return t?.__typename === "TweetWithVisibilityResults" ? t.tweet : t;
}
function collectTweets(node: any, out: Map<string, any>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const x of node) collectTweets(x, out); return; }
  const r = node.tweet_results?.result ?? node.result;
  if (r && typeof r === "object") {
    const t = unwrap(r);
    // the same tweet can appear several times; keep the copy that carries the article body
    const has = (x: any) => !!x?.article?.article_results?.result?.content_state;
    if (t?.rest_id && (t.legacy || has(t)) && (!out.has(t.rest_id) || (has(t) && !has(out.get(t.rest_id))))) out.set(t.rest_id, t);
  }
  for (const k of Object.keys(node)) collectTweets(node[k], out);
}

const PREFIX: Record<string, string> = {
  "header-one": "# ", "header-two": "## ", "header-three": "### ",
  "unordered-list-item": "- ", "ordered-list-item": "1. ", blockquote: "> ",
};

/** Draft.js content_state → plain text. Atomic blocks (images, embeds, dividers) are
 *  dropped unless they carry text of their own (e.g. LaTeX). */
export function articleText(cs: any): string {
  const out: string[] = [];
  for (const b of cs?.blocks ?? []) {
    const t = (b.text ?? "").trim();
    if (!t) continue;
    if (b.type === "code-block") out.push("```\n" + b.text + "\n```");
    else out.push((PREFIX[b.type] ?? "") + t);
  }
  return out.join("\n\n");
}

const BLOCK: Record<string, Block["type"]> = {
  "header-one": "h1", "header-two": "h2", "header-three": "h3", unstyled: "p",
  "unordered-list-item": "ul", "ordered-list-item": "ol", blockquote: "quote", "code-block": "code",
};

/** Draft.js content_state → structured blocks. Atomic blocks resolve through the
 *  entity map: LATEX (block text = TeX), MEDIA (→ the article's media_entities),
 *  TWEET (embedded post), DIVIDER. */
export function articleBlocks(cs: any, mediaEntities: any[] = []): Block[] {
  const em: Record<string, any> = {};
  for (const e of Array.isArray(cs?.entityMap) ? cs.entityMap : Object.entries(cs?.entityMap ?? {}).map(([key, value]) => ({ key, value })))
    em[String(e.key)] = e.value;
  const media: Record<string, string> = {};
  for (const m of mediaEntities) {
    const i = m?.media_info ?? {};
    const url = i.original_img_url ?? i.preview_image?.original_img_url;
    if (m?.media_id && url) media[m.media_id] = url;
  }
  const out: Block[] = [];
  for (const b of cs?.blocks ?? []) {
    const ents = (b.entityRanges ?? []).map((r: any) => ({ r, e: em[String(r.key)] })).filter((x: any) => x.e);
    if (b.type === "atomic") {
      const e = ents[0]?.e;
      if (!e) continue;
      if (e.type === "LATEX" && b.text?.trim()) out.push({ type: "math", text: b.text });
      else if (e.type === "MEDIA")
        for (const it of e.data?.mediaItems ?? []) {
          const src = media[it.mediaId];
          if (src) out.push({ type: "img", src, ...(e.data?.caption ? { caption: e.data.caption } : {}) });
        }
      else if (e.type === "TWEET" && e.data?.tweetId) out.push({ type: "tweet", tweet: e.data.tweetId });
      else if (e.type === "DIVIDER") out.push({ type: "hr" });
      else if (b.text?.trim()) out.push({ type: "p", text: b.text });
      continue;
    }
    if (!(b.text ?? "").trim()) continue;
    const blk: Block = { type: BLOCK[b.type] ?? "p", text: b.text };
    const styles = (b.inlineStyleRanges ?? []).map((r: any) => ({ o: r.offset, l: r.length, s: String(r.style).toLowerCase() }));
    const links = ents.filter((x: any) => x.e.type === "LINK" && x.e.data?.url).map((x: any) => ({ o: x.r.offset, l: x.r.length, href: x.e.data.url }));
    if (styles.length) blk.styles = styles;
    if (links.length) blk.links = links;
    out.push(blk);
  }
  return out;
}

function toArticle(owner: any): Article | null {
  const a = owner?.article?.article_results?.result;
  if (!a?.rest_id) return null;
  return {
    id: a.rest_id,
    owner: owner.rest_id,
    title: a.title ?? "",
    preview: a.preview_text ?? "",
    summary: a.summary_text ?? null,
    cover: a.cover_media?.media_info?.original_img_url ?? null,
    text: a.content_state ? articleText(a.content_state) : "",
    ...(a.content_state ? { blocks: articleBlocks(a.content_state, a.media_entities) } : {}),
  };
}

/** Pure: the article carried by the bookmarked tweet or by the tweet it quotes, or null.
 *  `text` is "" when the response only had the preview (quoted articles usually do). */
export function extractArticle(body: any, focalId: string): Article | null {
  const all = new Map<string, any>();
  collectTweets(body?.data, all);
  const focal = all.get(focalId);
  if (!focal) return null;
  const own = toArticle(focal);
  if (own) return own;
  const qid = focal.legacy?.quoted_status_id_str;
  const quoted = unwrap(focal.quoted_status_result?.result) ?? (qid ? all.get(qid) : null);
  return quoted ? toArticle(quoted) : null;
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const idsFile = arg("ids-file"), outFile = arg("out");
  const limit = Number(arg("limit", "0"));
  const dMin = Number(arg("delay-min", "3")) * 1000, dMax = Number(arg("delay-max", "7")) * 1000;
  if (!idsFile || !outFile) { console.error("usage: articles.ts --ids-file f --out articles.json [--limit N]"); process.exit(1); }

  // articles fetched before `blocks` existed are fetched again for the reader page
  const stale = (a: Article | null) => !!a && !a.blocks;
  const done: Record<string, { checked: string; article: Article | null }> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : {};
  let todo = readFileSync(idsFile, "utf8").split(/\s+/).filter((x) => x && (!(x in done) || stale(done[x].article)));
  if (limit) todo = todo.slice(0, limit);
  log(`articles: ${todo.length} to check (${Object.keys(done).length} already done)`);
  if (!todo.length) return;

  const save = () => { mkdirSync(dirname(outFile), { recursive: true }); writeFileSync(outFile + ".tmp", JSON.stringify(done)); renameSync(outFile + ".tmp", outFile); };

  const ctx = await launch();
  try {
    let page = ctx.pages()[0] ?? (await ctx.newPage());
    await ensureSession(ctx, page);
    let visits = 0, throttled = 0;
    // one status page → its TweetDetail body (null = no response; "429" = throttled)
    const detail = async (id: string): Promise<any | "429" | null> => {
      // a long-lived x.com tab keeps growing (SPA caches + captured responses) → recycle it
      if (++visits % 50 === 0) { const fresh = await ctx.newPage(); await page.close().catch(() => {}); page = fresh; }
      const { status, body } = await loadStatus(page, id);
      if (status === 429 || (!body && (await page.locator("text=/rate limit/i").count().catch(() => 0)))) return "429";
      return body;
    };
    let n = 0, found = 0;
    for (let k = 0; k < todo.length; k++) {
      const id = todo[k];
      let body = await detail(id);
      let article = body && body !== "429" ? extractArticle(body, id) : null;
      // a quoted article only comes with its preview — open the quoted tweet for the body
      if (article && !article.text && article.owner !== id && body !== "429") {
        await sleep(jitter(dMin, dMax));
        const ob = await detail(article.owner);
        if (ob === "429") body = "429";
        else if (ob) article = extractArticle(ob, article.owner) ?? article;
      }
      if (body === "429") {
        if (++throttled >= 3) { save(); throw new AuthError("rate-limited by X (3x) — resume later"); }
        log(`  429 on ${id} — backing off 15 min (${throttled}/3)`);
        await sleep(15 * 60_000);
        k--; // retry the same id
        continue;
      }
      if (!body) { log(`  no conversation data for ${id} — skipped (retry next run)`); await sleep(jitter(dMin, dMax)); continue; }
      throttled = 0;
      // a re-fetch that no longer finds the article keeps the old copy (marked so it isn't retried)
      if (!article && done[id]?.article) article = { ...done[id].article!, blocks: [] };
      done[id] = { checked: new Date().toISOString(), article };
      if (article) found++;
      if (++n % 10 === 0) { save(); log(`  ${n}/${todo.length} checked, ${found} articles`); }
      await sleep(jitter(dMin, dMax));
    }
    save();
    log(`✓ articles: ${n} checked, ${found} articles`);
  } finally {
    await ctx.close().catch(() => {});
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => {
  console.error(e instanceof AuthError ? `AUTH/RATE FAILURE: ${e.message}` : e);
  process.exit(e instanceof AuthError ? 2 : 1);
});
