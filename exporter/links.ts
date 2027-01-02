/**
 * Linked-page reader — fetch the pages bookmarks link to and keep the readable
 * article (Substack posts via Substack's JSON API, everything else via Mozilla
 * Readability), plus title / description / image for every page.
 *
 *   tsx links.ts --urls-file urls.txt --out-dir <dataDir> [--limit N]
 *
 * <dataDir>/links.json: { "<key>": LinkMeta }   key = sha1(url)[0:16]
 * <dataDir>/links/<key>.json: { title, byline, text, blocks } for pages with an article
 * <dataDir>/pdfs/<key>.pdf: linked PDFs (≤ 30 MB), whose text (pdftotext) is the article
 *
 * Polite by design: one request at a time, 4–8 s apart, ≥ 2 min between two hits
 * on the same host, robots.txt honoured, a 429/503 parks the host until the next run.
 * Resumable: urls already in links.json are skipped (network errors are retried).
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Readability } from "@mozilla/readability";
import { parseHTML } from "linkedom";
import type { Block } from "./articles.ts";
import { blocksText, htmlToBlocks } from "./html2blocks.ts";
import { BlockedUrlError, assertPublicUrl, guardedFetch } from "./netguard.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const jitter = (a: number, b: number) => a + Math.random() * (b - a);
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 19), ...a);

export type LinkMeta = {
  url: string;
  final: string | null; // after redirects
  checked: string;
  kind: "article" | "substack" | "pdf" | "page" | "skip" | "error";
  site: string | null;
  title: string | null;
  description: string | null;
  image: string | null;
  chars: number; // article body length (0 = no article)
  paywalled?: boolean; // Substack paid post: only the free preview
  pdf?: { pages: number; bytes: number }; // kind "pdf": the file is in <dataDir>/pdfs/<key>.pdf
  note?: string; // why there is no article (http status, non-html, robots…)
};

export const linkKey = (url: string) => createHash("sha1").update(url).digest("hex").slice(0, 16);

const UA = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/146.0 Safari/537.36";
const MIN_ARTICLE = 1200; // shorter "articles" are landing pages / stubs
const MAX_BYTES = 5_000_000;
const MAX_PDF = 30_000_000;

// hosts never fetched: X itself (threads/articles cover it), chat/app links, auth-walled docs
const SKIP_HOST = /(^|\.)(x\.com|twitter\.com|t\.me|wa\.me|discord\.gg|discord\.com|docs\.google\.com|drive\.google\.com|chat\.openai\.com|chatgpt\.com|calendly\.com|linkedin\.com|instagram\.com|facebook\.com|tiktok\.com)$/;
// fetched for title/description only — the page is not an article
const META_ONLY = /(^|\.)(youtube\.com|youtu\.be|open\.spotify\.com|podcasts\.apple\.com|apple\.co|amazon\.[a-z.]+|amzn\.to|polymarket\.com|ashbyhq\.com|greenhouse\.io|lever\.co|gumroad\.com)$/;

function arg(name: string, def = ""): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1] : def;
}
const host = (u: string) => { try { return new URL(u).hostname.replace(/^www\./, ""); } catch { return ""; } };

// ── robots.txt (User-agent: * rules, longest match wins) ──────────────────────
const robotsCache = new Map<string, { allow: string[]; deny: string[] } | null>();
async function robotsAllows(u: URL): Promise<boolean> {
  if (!robotsCache.has(u.origin)) {
    let rules: { allow: string[]; deny: string[] } | null = null;
    try {
      const r = await guardedFetch(`${u.origin}/robots.txt`, { headers: { "user-agent": UA }, signal: AbortSignal.timeout(15_000), maxBytes: 1_000_000 });
      if (r.ok) {
        rules = { allow: [], deny: [] };
        let star = false;
        for (const line of (await r.text()).split("\n")) {
          const [k, ...v] = line.replace(/#.*/, "").split(":");
          const key = k.trim().toLowerCase(), val = v.join(":").trim();
          if (key === "user-agent") star = val === "*";
          else if (star && key === "disallow" && val) rules.deny.push(val);
          else if (star && key === "allow" && val) rules.allow.push(val);
        }
      }
    } catch {}
    robotsCache.set(u.origin, rules);
  }
  const rules = robotsCache.get(u.origin);
  if (!rules) return true;
  const path = u.pathname + u.search;
  // robots patterns: prefix match, `*` = any run of characters, trailing `$` = end of path
  const m = (p: string) =>
    new RegExp("^" + p.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\\\$$/, "$")).test(path);
  const deny = Math.max(-1, ...rules.deny.filter(m).map((p) => p.length));
  const allow = Math.max(-1, ...rules.allow.filter(m).map((p) => p.length));
  return deny < 0 || allow >= deny;
}

// ── extraction ───────────────────────────────────────────────────────────────
function meta(doc: any, ...names: string[]): string | null {
  for (const n of names) {
    const v = doc.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.getAttribute("content")?.trim();
    if (v) return v;
  }
  return null;
}

type Body = { title: string; byline: string | null; text: string; blocks: Block[] };

async function substackPost(final: URL, doc: any): Promise<(Body & { paywalled: boolean }) | null> {
  const isSubstack = /substack\.com$/.test(final.hostname) || /substackcdn\.com/.test(doc.querySelector('link[rel="preconnect"],script[src*="substackcdn"],link[href*="substackcdn"]')?.outerHTML ?? "") || meta(doc, "generator") === "Substack";
  const slug = /^\/p\/([^/?#]+)/.exec(final.pathname)?.[1];
  if (!isSubstack || !slug) return null;
  const r = await guardedFetch(`${final.origin}/api/v1/posts/${slug}`, { headers: { "user-agent": UA, accept: "application/json" }, signal: AbortSignal.timeout(30_000), maxBytes: MAX_BYTES });
  if (!r.ok) return null;
  const p: any = await r.json();
  if (!p?.body_html) return null;
  const { document } = parseHTML(`<!doctype html><html><body><div id="r">${p.body_html}</div></body></html>`);
  const blocks = htmlToBlocks(document.getElementById("r"), final.href);
  if (p.subtitle) blocks.unshift({ type: "quote", text: p.subtitle });
  return {
    title: p.title, byline: (p.publishedBylines ?? []).map((b: any) => b.name).join(", ") || null,
    text: blocksText(blocks), blocks, paywalled: p.audience !== "everyone" && !p.free_unlock_required,
  };
}

function readable(html: string, url: string): Body | null {
  const { document } = parseHTML(html);
  // Readability needs a base for relative links
  // Readability throws on some linkedom trees (null tagName in _grabArticle): no article
  let a: ReturnType<Readability["parse"]> = null;
  try { a = new Readability(document as any, { charThreshold: 500, keepClasses: true }).parse(); } catch { return null; }
  if (!a?.content) return null;
  const { document: d2 } = parseHTML(`<!doctype html><html><body><div id="r">${a.content}</div></body></html>`);
  const blocks = htmlToBlocks(d2.getElementById("r"), url);
  return { title: a.title ?? "", byline: a.byline ?? null, text: blocksText(blocks), blocks };
}

// ── PDFs: keep the file, its text is the article ─────────────────────────────
let pdfDir = "";

/** pdftotext output → paragraphs: blank lines split them, wrapped lines are joined,
 *  hyphenated line breaks are mended, page headers/footers that repeat are dropped. */
export function pdfBlocks(raw: string): Block[] {
  // control characters (BEL etc. from symbol fonts), keeping \n and \f
  const pages = raw.replace(/[\x00-\x08\x0b\x0e-\x1f\x7f\ufffd\uf0b7]/g, "").split("\f");
  // lines that open or close most pages (running headers, page numbers)
  const edge = new Map<string, number>();
  for (const pg of pages) {
    const ls = pg.split("\n").map((l) => l.trim().replace(/\d+/g, "#")).filter(Boolean);
    for (const l of new Set([...ls.slice(0, 2), ...ls.slice(-2)])) edge.set(l, (edge.get(l) ?? 0) + 1);
  }
  const repeated = (l: string) => pages.length >= 4 && (edge.get(l.trim().replace(/\d+/g, "#")) ?? 0) >= pages.length / 3;
  const out: Block[] = [];
  for (const pg of pages) {
    for (const para of pg.split(/\n\s*\n/)) {
      const lines = para.split("\n").map((l) => l.trim()).filter((l) => l && !repeated(l));
      if (!lines.length) continue;
      let text = "";
      for (const l of lines) {
        if (!text) text = l;
        else if (/[a-z]-$/.test(text)) text = text.slice(0, -1) + l;
        else text += " " + l;
      }
      if (/^(\d+|page \d+( of \d+)?)$/i.test(text)) continue;
      // "intro • item • item" (bullets flowed into one paragraph) → paragraph + list items
      const parts = text.split(/\s*[•▪●◦]\s+/);
      if (parts[0].trim()) out.push(/^[-–]\s/.test(parts[0]) ? { type: "ul", text: parts[0].slice(2) } : { type: "p", text: parts[0].trim() });
      for (const it of parts.slice(1)) if (it.trim()) out.push({ type: "ul", text: it.trim() });
    }
  }
  // chart axes / labels come out as tiny fragments: drop them; a short line right
  // before real prose reads as a section heading
  const words = (t: string) => t.split(/\s+/).filter((w) => /[A-Za-zÀ-ÿ]{2}/.test(w)).length;
  const prose = (b?: Block) => !!b && b.type === "p" && (b.text?.length ?? 0) >= 200;
  const kept = out.filter((b) => b.type !== "p" || words(b.text!) >= 4 || /[.:!?]$/.test(b.text!));
  return kept.map((b, i) =>
    b.type === "p" && b.text!.length <= 90 && !/[.,;]$/.test(b.text!) && words(b.text!) >= 2 && prose(kept[i + 1]) ? { ...b, type: "h3" } : b);
}

async function pdfLink(r: Response, m: any, final: URL): Promise<{ meta: Omit<LinkMeta, "checked">; body: Body | null }> {
  const len = Number(r.headers.get("content-length") ?? 0);
  if (len > MAX_PDF) { r.body?.cancel().catch(() => {}); return { meta: { ...m, kind: "page", note: "pdf too large" }, body: null }; }
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.byteLength > MAX_PDF || buf.subarray(0, 5).toString() !== "%PDF-") return { meta: { ...m, kind: "page", note: buf.byteLength > MAX_PDF ? "pdf too large" : "not a pdf" }, body: null };
  const key = linkKey(m.url);
  const file = join(pdfDir, `${key}.pdf`);
  writeFileSync(file, buf);
  const run = (cmd: string, args: string[]) => { try { return execFileSync(cmd, args, { maxBuffer: 64 << 20, timeout: 120_000 }).toString(); } catch { return ""; } };
  const info = run("pdfinfo", [file]);
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(info)?.[1]?.trim() || null;
  const pages = Number(field("Pages") ?? 0);
  const blocks = pdfBlocks(run("pdftotext", ["-enc", "UTF-8", "-q", file, "-"]));
  const text = blocksText(blocks);
  const name = decodeURIComponent(final.pathname.split("/").pop() || "document.pdf");
  const title = field("Title") && !/^(untitled|microsoft|powerpoint|text label|title\b|document\b|slide \d|presentation\b)/i.test(field("Title")!) ? field("Title")! : blocks[0]?.text?.slice(0, 140) || name;
  const meta = { ...m, kind: "pdf" as const, site: host(final.href), title, chars: text.length, pdf: { pages, bytes: buf.byteLength }, ...(text ? {} : { note: "no text layer (scanned?)" }) };
  return { meta, body: text ? { title, byline: field("Author"), text, blocks } : null };
}

// ── GitHub: READMEs / markdown files through the REST API (github.com itself 429s
// plain fetches). 60 requests/h unauthenticated — the 2 min host gap stays under it;
// GITHUB_TOKEN, if set, lifts it to 5000.
const GH_RESERVED = new Set(["orgs", "settings", "features", "topics", "collections", "marketplace", "sponsors", "login", "about", "pricing", "enterprise", "explore", "trending", "search", "apps"]);
async function githubRead(u: URL): Promise<{ meta: Omit<LinkMeta, "checked">; body: Body | null } | "throttled" | "retry" | null> {
  const [owner, repo, kind, ref, ...rest] = u.pathname.split("/").filter(Boolean);
  if (!owner || !repo || GH_RESERVED.has(owner)) return null;
  const r0 = repo.replace(/\.git$/, "");
  const file = kind === "blob" && ref && rest.length && /\.(md|markdown|rst|txt)$/i.test(rest.at(-1)!) ? rest.join("/") : null;
  if (kind && kind !== "tree" && !file) return null; // issues, pulls, releases… → ordinary page
  const api = file
    ? `https://api.github.com/repos/${owner}/${r0}/contents/${file}?ref=${encodeURIComponent(ref!)}`
    : `https://api.github.com/repos/${owner}/${r0}/readme`;
  const headers: Record<string, string> = { "user-agent": "bookmarks-reader", accept: "application/vnd.github.html+json", "x-github-api-version": "2022-11-28" };
  if (process.env.GITHUB_TOKEN) headers.authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  let r: Response;
  try { r = await fetch(api, { headers, signal: AbortSignal.timeout(30_000) }); } catch { return "retry"; }
  if (r.status === 429 || (r.status === 403 && r.headers.get("x-ratelimit-remaining") === "0")) return "throttled";
  const base = { url: u.href, final: null, site: "GitHub", title: `${owner}/${r0}${file ? ` · ${file}` : ""}`, description: null, image: null, chars: 0 };
  if (!r.ok) return { meta: { ...base, kind: r.status === 404 ? "page" : "error", note: `GitHub API ${r.status}` }, body: null };
  const html = await r.text();
  const { document } = parseHTML(`<!doctype html><html><body><div id="r">${html}</div></body></html>`);
  // relative images / links in a README are relative to the file in the repo
  const dir = file && file.includes("/") ? file.split("/").slice(0, -1).join("/") + "/" : "";
  const blocks = htmlToBlocks(document.getElementById("r"), `https://github.com/${owner}/${r0}/raw/${ref ?? "HEAD"}/${dir}`);
  const text = blocksText(blocks);
  if (text.length < 300) return { meta: { ...base, kind: "page", note: "short README" }, body: null };
  return { meta: { ...base, kind: "article", chars: text.length }, body: { title: base.title, byline: owner, text, blocks } };
}

export async function readLink(url: string): Promise<{ meta: Omit<LinkMeta, "checked">; body: Body | null } | "throttled" | "retry"> {
  const base = { url, final: null, site: null, title: null, description: null, image: null, chars: 0 };
  let u: URL;
  try { u = new URL(url); } catch { return { meta: { ...base, kind: "error", note: "bad url" }, body: null }; }
  if (SKIP_HOST.test(u.hostname)) return { meta: { ...base, kind: "skip", note: "skipped host" }, body: null };
  if (u.hostname === "github.com" || u.hostname === "www.github.com") {
    const gh = await githubRead(u);
    if (gh) return gh;
  }
  // Only a refused target is a permanent skip; DNS errors (EAI_AGAIN, timeouts…) are retried next run.
  try { await assertPublicUrl(u); } catch (e) {
    if (e instanceof BlockedUrlError) return { meta: { ...base, kind: "skip", note: "non-public host" }, body: null };
    return "retry";
  }
  if (!(await robotsAllows(u))) return { meta: { ...base, kind: "skip", note: "robots.txt" }, body: null };
  let r: Response;
  try {
    r = await guardedFetch(u, { headers: { "user-agent": UA, accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5", "accept-language": "en,fr;q=0.8" }, signal: AbortSignal.timeout(30_000), maxBytes: Math.max(MAX_BYTES, MAX_PDF) });
  } catch (e) {
    if (e instanceof BlockedUrlError) return { meta: { ...base, kind: "skip", note: `redirect refused: ${e.message}` }, body: null };
    return "retry";
  }
  if (r.status === 429 || r.status === 503) return "throttled";
  const final = new URL(r.url || url);
  const m = { ...base, final: final.href !== url ? final.href : null };
  if (!r.ok) return { meta: { ...m, kind: "error", note: `HTTP ${r.status}` }, body: null };
  const type = r.headers.get("content-type") ?? "";
  if (/pdf/.test(type) || (/octet-stream/.test(type) && /\.pdf$/i.test(final.pathname))) return pdfLink(r, m, final);
  if (!/html|xml/.test(type)) { r.body?.cancel().catch(() => {}); return { meta: { ...m, kind: "page", note: type.split(";")[0] || "non-html" }, body: null }; }
  const buf = await r.arrayBuffer();
  if (buf.byteLength > MAX_BYTES) return { meta: { ...m, kind: "page", note: "too large" }, body: null };
  const html = new TextDecoder().decode(buf);
  const { document } = parseHTML(html);
  const info = {
    ...m,
    site: meta(document, "og:site_name") ?? host(final.href),
    title: meta(document, "og:title", "twitter:title") ?? document.querySelector("title")?.textContent?.trim() ?? null,
    description: meta(document, "og:description", "twitter:description", "description"),
    image: (() => { const i = meta(document, "og:image", "twitter:image"); try { return i ? new URL(i, final).href : null; } catch { return null; } })(),
  };
  if (META_ONLY.test(final.hostname)) return { meta: { ...info, kind: "page" }, body: null };
  const sub = await substackPost(final, document).catch(() => null);
  if (sub) {
    const { paywalled, ...body } = sub;
    return { meta: { ...info, title: body.title || info.title, kind: "substack", chars: body.text.length, paywalled }, body };
  }
  const body = readable(html, final.href);
  if (!body || body.text.length < MIN_ARTICLE) return { meta: { ...info, kind: "page", note: body ? "too short for an article" : "no article" }, body: null };
  return { meta: { ...info, title: info.title ?? body.title, kind: "article", chars: body.text.length }, body };
}

// ── main ─────────────────────────────────────────────────────────────────────
async function main() {
  const urlsFile = arg("urls-file"), dir = arg("out-dir");
  const limit = Number(arg("limit", "0"));
  const gap = [Number(arg("delay-min", "4")) * 1000, Number(arg("delay-max", "8")) * 1000];
  const hostGap = Number(arg("host-gap", "120")) * 1000;
  if (!urlsFile || !dir) { console.error("usage: links.ts --urls-file f --out-dir dir [--limit N]"); process.exit(1); }
  const idx = join(dir, "links.json"), bodies = join(dir, "links");
  mkdirSync(bodies, { recursive: true });
  pdfDir = join(dir, "pdfs");
  mkdirSync(pdfDir, { recursive: true });
  // PDFs met before PDF support were only noted — read them again
  const stale = (x: LinkMeta) =>
    (x.kind === "page" && x.note === "application/pdf") ||
    (/^https?:\/\/(www\.)?github\.com\//.test(x.url) && x.site !== "GitHub" && x.kind !== "skip");
  const done: Record<string, LinkMeta> = existsSync(idx) ? JSON.parse(readFileSync(idx, "utf8")) : {};
  const save = () => { writeFileSync(idx + ".tmp", JSON.stringify(done)); renameSync(idx + ".tmp", idx); };

  let todo = readFileSync(urlsFile, "utf8").split("\n").map((s) => s.trim()).filter((u) => u && (!(linkKey(u) in done) || stale(done[linkKey(u)])));
  if (limit) todo = todo.slice(0, limit);
  log(`links: ${todo.length} to read (${Object.keys(done).length} already done)`);

  // links that are never fetched (X itself, chat apps…) are recorded at once, no pacing
  todo = todo.filter((u) => {
    let h = "";
    try { h = new URL(u).hostname; } catch {}
    if (h && !SKIP_HOST.test(h)) return true;
    done[linkKey(u)] = { url: u, final: null, checked: new Date().toISOString(), kind: h ? "skip" : "error", site: null, title: null, description: null, image: null, chars: 0, note: h ? "skipped host" : "bad url" };
    return false;
  });
  save();
  log(`  ${todo.length} to fetch after skipping X / app links`);

  const lastHit = new Map<string, number>();
  const parked = new Set<string>();
  const queue = [...todo];
  let n = 0, found = 0;
  while (queue.length) {
    // next url whose host is not parked and has rested long enough
    const now = Date.now();
    let i = queue.findIndex((u) => !parked.has(host(u)) && now - (lastHit.get(host(u)) ?? 0) >= hostGap);
    if (i < 0) {
      const live = queue.filter((u) => !parked.has(host(u)));
      if (!live.length) break;
      const wait = Math.min(...live.map((u) => hostGap - (now - (lastHit.get(host(u)) ?? 0))));
      await sleep(Math.max(1000, wait));
      continue;
    }
    const url = queue.splice(i, 1)[0];
    const h = host(url);
    lastHit.set(h, Date.now());
    const res = await readLink(url).catch((e) => { log(`  error on ${url}: ${e?.message ?? e}`); return "retry" as const; });
    if (res === "throttled") { parked.add(h); log(`  ${h} throttled — parked until next run`); }
    else if (res !== "retry") {
      const key = linkKey(url);
      done[key] = { ...res.meta, checked: new Date().toISOString() };
      if (res.body) { writeFileSync(join(bodies, `${key}.json`), JSON.stringify(res.body)); found++; }
      if (++n % 10 === 0) { save(); log(`  ${n}/${todo.length} read, ${found} articles`); }
    }
    // redirects (bit.ly → site) also count as a hit on the final host
    if (res !== "retry" && res !== "throttled" && res.meta.final) lastHit.set(host(res.meta.final), Date.now());
    await sleep(jitter(gap[0], gap[1]));
  }
  save();
  log(`✓ links: ${n} read, ${found} articles${parked.size ? `, parked: ${[...parked].join(" ")}` : ""}`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main().catch((e) => { console.error(e); process.exit(1); });
