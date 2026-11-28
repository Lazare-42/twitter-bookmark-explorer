/**
 * X Article fetcher — for each bookmark that is (or quotes) an X Article, open its
 * status page in the logged-in persistent profile, capture the page's own
 * `TweetDetail` GraphQL response, and keep the article's title, X's summary and
 * the full body as plain text. The bookmarks export only carries a ~200-char preview.
 *
 *   tsx articles.ts --ids-file ids.txt --out articles.json [--limit N] [--delay-min 3 --delay-max 7]
 *
 * articles.json: { "<bookmarkId>": { "checked": "<iso>", "article": Article | null } }
 *   article = null → the bookmark holds no article (or it is unavailable)
 * Resumable: ids already in the out file are skipped; checkpoints every 10 posts.
 * Exit codes: 0 ok · 2 auth failure / rate-limited out · 1 other.
 */
import { existsSync, readFileSync, writeFileSync, renameSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { AuthError, ensureSession, jitter, launch, log, sleep } from "./export.ts";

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
  text: string; // full body, markdown-ish ("# " headers, "- " list items)
};

// ── TweetDetail → article ────────────────────────────────────────────────────
function unwrap(t: any): any {
  return t?.__typename === "TweetWithVisibilityResults" ? t.tweet : t;
}
function collectTweets(node: any, out: Map<string, any>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) { for (const x of node) collectTweets(x, out); return; }
  const r = node.tweet_results?.result ?? node.result;
  if (r && typeof r === "object") { const t = unwrap(r); if (t?.rest_id && t.legacy) out.set(t.rest_id, t); }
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

  const done: Record<string, { checked: string; article: Article | null }> = existsSync(outFile) ? JSON.parse(readFileSync(outFile, "utf8")) : {};
  let todo = readFileSync(idsFile, "utf8").split(/\s+/).filter((x) => x && !(x in done));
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
      const wait = page.waitForResponse((r: any) => /\/i\/api\/graphql\/[^/]+\/TweetDetail/.test(r.url()), { timeout: 25_000 }).catch(() => null);
      await page.goto(`https://x.com/i/status/${id}`, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => {});
      const res = await wait;
      if (res?.status() === 429 || (!res && (await page.locator("text=/rate limit/i").count().catch(() => 0)))) return "429";
      return res ? await res.json().catch(() => null) : null;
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
      if (!body) { log(`  no TweetDetail for ${id} — skipped (retry next run)`); await sleep(jitter(dMin, dMax)); continue; }
      throttled = 0;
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
