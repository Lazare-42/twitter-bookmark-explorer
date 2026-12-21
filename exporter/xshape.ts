/**
 * X web-app data, old and new shapes (X rewrote its web client in Dec 2026).
 *
 * - GraphQL moved from x.com/i/api/graphql/<id>/<Name> to api.x.com/graphql/<id>/<Name>;
 *   `Bookmarks` became `BookmarkTimeline`. `graphqlName()` reads either URL.
 * - First pages are server-rendered: the HTML document streams each query result as
 *   a JS string literal holding the JSON response (`result:$R[n]={kind:0,value:"…"}`).
 *   `ssrBodies()` pulls those responses out of the document.
 * - Tweets lost most of `legacy`: text/date moved to `details`, counts to `counts`,
 *   media to `media_entities2`, links to `url_entities`, the parent to
 *   `reply_to_results`, the quote to `quoted_tweet_results`; X Article content_state
 *   went snake_case. `normalizeBody()` rewrites new-shape tweets in place into the
 *   old shape, so toRecord / threads / articles / the Python ingest keep working.
 */

/** GraphQL operation name of a request URL (either host), or null. */
export function graphqlName(url: string): string | null {
  return /\/graphql\/[^/]+\/([A-Za-z]+)(\?|$)/.exec(url)?.[1] ?? null;
}

/** The GraphQL responses embedded in a server-rendered X page. */
export function ssrBodies(html: string): any[] {
  const out: any[] = [];
  const re = /result:\$R\[\d+\]=\{kind:0,value:"((?:[^"\\]|\\.)*)"/g;
  for (let m; (m = re.exec(html)); ) {
    let s: string;
    try {
      s = JSON.parse(`"${m[1].replace(/\\x([0-9a-fA-F]{2})/g, "\\u00$1").replace(/\\'/g, "'")}"`);
    } catch { continue; }
    if (!s.startsWith("{")) continue;
    try { const b = JSON.parse(s); if (b?.data) out.push(b); } catch {}
  }
  return out;
}

// "Sun Aug 02 13:58:01 +0000 2026" — the format legacy.created_at always had
function twitterDate(ms: number): string {
  // toUTCString(): "Sun, 02 Aug 2026 13:58:01 GMT"
  const [wd, day, mo, yr, time] = new Date(ms).toUTCString().replace(",", "").split(" ");
  return `${wd} ${mo} ${day} ${time} +0000 ${yr}`;
}

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c) => c.toUpperCase());

function normalizeArticle(a: any, parentRestId?: string) {
  if (!a || typeof a !== "object") return;
  if (!a.rest_id) {
    if (parentRestId) a.rest_id = parentRestId;
    else try { const id = Buffer.from(a.id ?? "", "base64").toString().split(":").pop(); if (id && /^\d+$/.test(id)) a.rest_id = id; } catch {}
  }
  if (!a.cover_media && a.cover_media_results) a.cover_media = a.cover_media_results.result ?? a.cover_media_results;
  const cs = a.content_state;
  if (cs) {
    if (!cs.entityMap && cs.entity_map) {
      cs.entityMap = cs.entity_map.map((e: any) => {
        const data: any = {};
        for (const [k, v] of Object.entries(e.value?.data ?? {}))
          data[camel(k)] = k === "media_items" && Array.isArray(v) ? v.map((it: any) => ({ ...it, mediaId: it.media_id ?? it.mediaId })) : v;
        return { key: e.key, value: { ...e.value, data } };
      });
    }
    for (const b of cs.blocks ?? []) {
      if (!b.entityRanges && b.entity_ranges) b.entityRanges = b.entity_ranges;
      if (!b.inlineStyleRanges && b.inline_style_ranges) b.inlineStyleRanges = b.inline_style_ranges;
    }
  }
}

/** New-shape tweet → old shape (in place). Old-shape tweets are left alone. */
export function normalizeTweet(t: any): any {
  if (!t || typeof t !== "object") return t;
  if (t.__typename === "TweetWithVisibilityResults" && t.tweet) { normalizeTweet(t.tweet); return t; }
  const art = t.article?.article_results;
  if (art) normalizeArticle(art.result, art.rest_id);
  if (!t.details && !t.counts && !t.media_entities2) return t; // old shape
  const l = (t.legacy ??= {});
  const d = t.details ?? {};
  if (l.full_text == null && d.full_text != null) l.full_text = d.full_text;
  if (!l.created_at && d.created_at_ms) l.created_at = twitterDate(Number(d.created_at_ms));
  if (!l.display_text_range && d.display_text_range) l.display_text_range = d.display_text_range;
  for (const [k, v] of Object.entries(t.counts ?? {})) if (l[k] == null) l[k] = v;
  const user = t.core?.user_results?.result;
  if (!l.user_id_str && (user?.rest_id || t.core?.user_results?.rest_id)) l.user_id_str = user?.rest_id ?? t.core.user_results.rest_id;
  const parent = t.reply_to_results?.rest_id ?? t.reply_to_results?.result?.rest_id;
  if (!l.in_reply_to_status_id_str && parent) l.in_reply_to_status_id_str = parent;
  const ru = t.reply_to_user_results;
  if (!l.in_reply_to_screen_name && ru?.result?.core?.screen_name) l.in_reply_to_screen_name = ru.result.core.screen_name;
  const q = t.quoted_tweet_results;
  if (q && !t.quoted_status_result) {
    if (q.result) normalizeTweet(q.result);
    t.quoted_status_result = { result: q.result };
    const qid = q.rest_id ?? q.result?.rest_id ?? q.result?.tweet?.rest_id;
    if (qid && !l.quoted_status_id_str) l.quoted_status_id_str = qid;
  }
  l.entities ??= {};
  if (Array.isArray(t.url_entities) && t.url_entities.length) l.entities.urls = t.url_entities;
  if (Array.isArray(t.media_entities2) && t.media_entities2.length) {
    l.entities.media = t.media_entities2;
    l.extended_entities = { media: t.media_entities2.map((m: any) => ({ ...m, url: m.url ?? m.expanded_url })) };
  }
  return t;
}

/** Walk any GraphQL response body and normalize every tweet result in it (in place). */
export function normalizeBody(node: any): any {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) { for (const x of node) normalizeBody(x); return node; }
  // `{ rest_id, result: Tweet }` wrappers (tweet_results, tweet_result_by_rest_id):
  // the new client's lighter tweet copies carry the id only on the wrapper
  if (typeof node.rest_id === "string" && node.result && typeof node.result === "object" && !node.result.rest_id && /^Tweet/.test(node.result.__typename ?? ""))
    node.result.rest_id = node.rest_id;
  if ((node.__typename === "Tweet" || node.__typename === "TweetWithVisibilityResults") && node.rest_id !== undefined || node.__typename === "TweetWithVisibilityResults") normalizeTweet(node);
  for (const k of Object.keys(node)) normalizeBody(node[k]);
  return node;
}

/**
 * Open a status page and return its conversation as one GraphQL-like body:
 * `data` = the TweetDetail data (threaded_conversation_with_injections_v2), plus
 * `data._all` = every other query result on the page (e.g. tweet_result_by_rest_id,
 * which carries the full X Article). Reads the server-rendered document first and
 * falls back to a client-side `TweetDetail` request. status 429 = throttled.
 */
export async function loadStatus(page: any, id: string): Promise<{ status: number; body: any | null }> {
  let net: any = null;
  const onRes = async (r: any) => {
    if (graphqlName(r.url()) !== "TweetDetail") return;
    if (r.status() === 429) { net = 429; return; }
    try { net = await r.json(); } catch {}
  };
  page.on("response", onRes);
  try {
    const res = await page.goto(`https://x.com/i/status/${id}`, { waitUntil: "domcontentloaded", timeout: 45_000 }).catch(() => null);
    let status = res?.status() ?? 0;
    let html = "";
    try { html = res ? await res.text() : ""; } catch {}
    const parts = ssrBodies(html);
    if (!parts.some((p) => p.data?.threaded_conversation_with_injections_v2)) {
      for (let i = 0; i < 20 && net === null; i++) await page.waitForTimeout(500);
    }
    if (net === 429) status = 429;
    else if (net) parts.push(net);
    if (!parts.length) return { status, body: null };
    parts.forEach(normalizeBody);
    const td = parts.find((p) => p.data?.threaded_conversation_with_injections_v2);
    return { status, body: { data: { ...(td?.data ?? {}), _all: parts.map((p) => p.data) } } };
  } finally {
    page.off("response", onRes);
  }
}
