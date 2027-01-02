/**
 * Fetch guard for third-party URLs (bookmarked links can point anywhere, and a
 * public page can redirect to http://127.0.0.1:<port>/ on this host).
 *
 * guardedFetch():
 *  - http/https only, no credentials in the URL;
 *  - resolves the hostname once, refuses the request if ANY answer is a
 *    non-public address (IANA special-purpose IPv4/IPv6 ranges; IPv4 embedded
 *    in IPv6 via mapped / compatible / SIIT / 6to4 forms is refused outright,
 *    NAT64 64:ff9b::/96 is judged by its embedded IPv4; zone IDs),
 *    then connects to that validated address itself (TLS SNI and certificate
 *    check still use the hostname), so a second DNS answer cannot be swapped in
 *    between the check and the connect;
 *  - follows redirects by hand (max 5), re-resolving and re-validating every hop;
 *    authorization / cookie / proxy-authorization headers are dropped when a
 *    hop changes origin;
 *  - decompresses gzip/deflate/br and caps the decoded body at `maxBytes`
 *    (the stream ends after maxBytes + 1 bytes, so callers' size checks fire,
 *    and the decoder, response and socket are destroyed at that point).
 *
 * Errors: BlockedUrlError = the target is not allowed (permanent, safe to record
 * as a skip); anything else (DNS failure, timeout, reset) is transient.
 */
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable, Transform } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";

const MAX_REDIRECTS = 5;
const DEFAULT_MAX_BYTES = 32_000_000;

export class BlockedUrlError extends Error {
  override name = "BlockedUrlError";
}

// ── IPv4 ─────────────────────────────────────────────────────────────────────
function v4ToInt(ip: string): number | null {
  const p = ip.split(".");
  if (p.length !== 4) return null;
  let n = 0;
  for (const x of p) {
    if (!/^\d{1,3}$/.test(x)) return null;
    const v = Number(x);
    if (v > 255) return null;
    n = n * 256 + v;
  }
  return n;
}

// IANA IPv4 Special-Purpose Address Registry entries that are not globally
// reachable, plus multicast / reserved. Anything not listed is treated as public.
const V4_BLOCKED: Array<[string, number]> = [
  ["0.0.0.0", 8], // "this network"
  ["10.0.0.0", 8], // private
  ["100.64.0.0", 10], // CGNAT / Tailscale
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, cloud metadata
  ["172.16.0.0", 12], // private
  ["192.0.0.0", 24], // IETF protocol assignments (incl. DS-Lite 192.0.0.0/29)
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // 6to4 relay anycast (deprecated)
  ["192.168.0.0", 16], // private
  ["198.18.0.0", 15], // benchmarking
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved + 255.255.255.255 broadcast
];
const V4_RANGES = V4_BLOCKED.map(([base, len]) => {
  const mask = len === 0 ? 0 : (0xffffffff << (32 - len)) >>> 0;
  return { net: (v4ToInt(base)! & mask) >>> 0, mask };
});

function v4IntBlocked(n: number): boolean {
  return V4_RANGES.some(({ net, mask }) => ((n & mask) >>> 0) === net);
}

// ── IPv6 ─────────────────────────────────────────────────────────────────────
/** Parses an IPv6 literal (no zone) into 8 16-bit groups, or null. */
function v6Groups(s: string): number[] | null {
  let head = s;
  const tail: number[] = [];
  const dotted = /(^|:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (dotted) {
    const n = v4ToInt(dotted[2]);
    if (n === null) return null;
    tail.push(n >>> 16, n & 0xffff);
    head = s.slice(0, s.length - dotted[2].length);
    if (head.endsWith(":") && !head.endsWith("::")) head = head.slice(0, -1);
  }
  const parts = head.split("::");
  if (parts.length > 2) return null;
  const parse = (x: string) => (x === "" ? [] : x.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const left = parse(parts[0]);
  const right = parts.length === 2 ? parse(parts[1]) : [];
  if ([...left, ...right].some(Number.isNaN)) return null;
  const have = left.length + right.length + tail.length;
  if (parts.length === 1 && have !== 8) return null;
  if (parts.length === 2 && have > 7) return null;
  return [...left, ...Array(8 - have).fill(0), ...right, ...tail];
}

function v6Blocked(g: number[]): boolean {
  const v4At = (i: number) => ((g[i] << 16) | g[i + 1]) >>> 0;
  const zero = (from: number, to: number) => g.slice(from, to).every((x) => x === 0);
  // ::/96 — unspecified, loopback, deprecated IPv4-compatible: all non-public
  if (zero(0, 6)) return true;
  // ::ffff:0:0/96 IPv4-mapped and ::ffff:0:0:0/96 SIIT IPv4-translated: no
  // resolver hands these out for a public host, refuse them outright.
  if (zero(0, 5) && g[5] === 0xffff) return true;
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return true;
  // 64:ff9b::/96 NAT64 well-known prefix: the gateway connects to the
  // embedded IPv4, so judge that address (same rule as the IPv4 path).
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4IntBlocked(v4At(6));
  // Rest of 64:ff9b::/32, incl. 64:ff9b:1::/48 local-use NAT64: refused.
  if (g[0] === 0x64 && g[1] === 0xff9b) return true;
  // 2002::/16 6to4 reaches an embedded IPv4 through a relay: refused outright.
  if (g[0] === 0x2002) return true;
  // Only 2000::/3 global unicast is public; everything else (ULA fc00::/7,
  // link-local fe80::/10, site-local fec0::/10, multicast ff00::/8, discard
  // 100::/64, unallocated space) is refused.
  if ((g[0] & 0xe000) !== 0x2000) return true;
  // 2001::/23 IETF protocol assignments (Teredo 2001::/32, ORCHID, …)
  if (g[0] === 0x2001 && g[1] < 0x200) return true;
  // 2001:db8::/32 and 3fff::/20 documentation
  if (g[0] === 0x2001 && g[1] === 0xdb8) return true;
  if ((g[0] & 0xfff0) === 0x3ff0) return true;
  return false;
}

/** True when `ip` is not a literal public unicast address (unparseable counts as blocked). */
export function isBlockedIp(ip: string): boolean {
  let s = ip.trim().toLowerCase();
  if (s.startsWith("[") && s.endsWith("]")) s = s.slice(1, -1);
  // A zone ID (fe80::1%eth0, %25 in URLs) only makes sense for scoped, non-public addresses.
  if (s.includes("%")) return true;
  const fam = isIP(s);
  if (fam === 4) return v4IntBlocked(v4ToInt(s)!);
  if (fam !== 6) return true;
  const g = v6Groups(s);
  return g === null || v6Blocked(g);
}

// ── URL validation + resolution ──────────────────────────────────────────────
export type ResolvedTarget = { url: URL; address: string; family: 4 | 6 };

type Lookup = (host: string) => Promise<Array<{ address: string; family: number }>>;
let resolver: Lookup = (host) => lookup(host, { all: true, verbatim: true });
let blocked: (ip: string) => boolean = (ip) => isBlockedIp(ip);
/** Test hooks: replace the DNS resolver / address policy (null restores the default). */
export function _setResolver(fn: Lookup | null) {
  resolver = fn ?? ((host) => lookup(host, { all: true, verbatim: true }));
}
export function _setAddressPolicy(fn: ((ip: string) => boolean) | null) {
  blocked = fn ?? ((ip) => isBlockedIp(ip));
}

/**
 * Throws BlockedUrlError if the URL is not http(s) or any address its host
 * resolves to is non-public; DNS errors propagate unchanged (transient).
 * Returns the URL and the validated address to connect to.
 */
export async function resolvePublicUrl(raw: string | URL): Promise<ResolvedTarget> {
  let u: URL;
  try { u = new URL(raw.toString()); } catch { throw new BlockedUrlError("invalid url"); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new BlockedUrlError(`blocked scheme ${u.protocol}`);
  if (u.username || u.password) throw new BlockedUrlError("credentials in url");
  let host = u.hostname;
  if (host.startsWith("[") && host.endsWith("]")) host = host.slice(1, -1);
  if (!host) throw new BlockedUrlError("no host");
  if (host.includes("%")) throw new BlockedUrlError(`blocked zone id in ${host}`);
  let addrs: Array<{ address: string; family: number }>;
  if (isIP(host)) addrs = [{ address: host, family: isIP(host) }];
  else {
    addrs = await resolver(host.replace(/\.$/, "") || host);
    if (!addrs.length) throw new Error(`no address for ${host}`); // treat as transient
  }
  for (const { address } of addrs) {
    if (blocked(address)) throw new BlockedUrlError(`blocked non-public address ${address} for ${host}`);
  }
  // All answers are validated above; prefer IPv4 (hosts without IPv6 routing would otherwise fail).
  const { address } = addrs.find((a) => isIP(a.address) === 4) ?? addrs[0];
  return { url: u, address, family: isIP(address) === 6 ? 6 : 4 };
}

/** Throws if the URL is not http(s) or its host resolves to a non-public address. */
export async function assertPublicUrl(raw: string | URL): Promise<URL> {
  return (await resolvePublicUrl(raw)).url;
}

// ── pinned HTTP request ──────────────────────────────────────────────────────
export type GuardedInit = {
  method?: string;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  /** Decoded body cap; the body stream ends after maxBytes + 1 bytes. */
  maxBytes?: number;
};

/**
 * Passes through at most max + 1 bytes, then ends the stream and calls
 * `onLimit` once (used to tear down the decoder, response and socket so the
 * peer cannot keep the connection busy).
 */
function capped(max: number, onLimit: () => void): Transform {
  let seen = 0;
  let done = false;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (done) return cb();
      const room = max + 1 - seen;
      seen += chunk.length;
      if (chunk.length >= room) {
        done = true;
        this.push(chunk.subarray(0, room));
        this.push(null);
        cb();
        onLimit();
        return;
      }
      cb(null, chunk);
    },
  });
}

/** Lowercases header names (later duplicates win) so overrides and stripping are reliable. */
function lowerHeaders(h: Record<string, string> | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(h ?? {})) out[k.toLowerCase()] = v;
  return out;
}

const CROSS_ORIGIN_STRIPPED = ["authorization", "cookie", "proxy-authorization"];

function requestOnce(t: ResolvedTarget, init: GuardedInit): Promise<IncomingMessage> {
  const { url, address, family } = t;
  const https = url.protocol === "https:";
  const hostname = url.hostname.replace(/^\[|\]$/g, "");
  const headers: Record<string, string> = { "accept-encoding": "gzip, deflate, br", ...lowerHeaders(init.headers), host: url.host };
  return new Promise((resolve, reject) => {
    const req = (https ? httpsRequest : httpRequest)({
      host: address, // connect to the validated address, not a fresh DNS answer
      family,
      port: url.port || (https ? 443 : 80),
      path: url.pathname + url.search,
      method: init.method ?? "GET",
      headers,
      signal: init.signal,
      agent: false,
      ...(https && !isIP(hostname) ? { servername: hostname } : {}),
    });
    req.on("response", resolve);
    req.on("error", reject);
    req.end();
  });
}

function toResponse(res: IncomingMessage, url: URL, maxBytes: number): Response {
  const headers = new Headers();
  for (const [k, v] of Object.entries(res.headers)) {
    if (v === undefined) continue;
    for (const x of Array.isArray(v) ? v : [v]) headers.append(k, x);
  }
  const status = res.statusCode ?? 502;
  const nullBody = status === 204 || status === 205 || status === 304;
  let body: Readable = res;
  const enc = (headers.get("content-encoding") ?? "").trim().toLowerCase();
  const dec = enc === "gzip" || enc === "x-gzip" ? createGunzip() : enc === "deflate" ? createInflate() : enc === "br" ? createBrotliDecompress() : null;
  let limited = false;
  const cap = capped(maxBytes, () => {
    // Past the cap: stop reading, drop the decoder and close the connection.
    limited = true;
    res.unpipe();
    dec?.unpipe();
    dec?.destroy();
    res.destroy();
    res.socket?.destroy();
    // Finish the writable side too, or Node's Readable.toWeb never closes the body.
    cap.end();
  });
  const fail = (e: Error) => { if (!limited) cap.destroy(e); };
  if (dec) {
    body = res.pipe(dec);
    res.on("error", (e) => { if (!limited) dec.destroy(e); });
    headers.delete("content-encoding");
    headers.delete("content-length");
  }
  body.on("error", fail);
  body = body.pipe(cap);
  let out: Response;
  if (nullBody) {
    res.resume();
    out = new Response(null, { status, headers });
  } else {
    out = new Response(Readable.toWeb(body) as ReadableStream, { status, statusText: res.statusMessage, headers });
  }
  Object.defineProperty(out, "url", { value: url.href });
  return out;
}

/**
 * GET-style fetch() restricted to public http(s) targets, connected to the
 * validated address, redirects followed manually (each hop re-resolved and
 * re-validated). The returned Response's `.url` is the final URL.
 */
export async function guardedFetch(input: string | URL, init: GuardedInit = {}): Promise<Response> {
  const maxBytes = init.maxBytes ?? DEFAULT_MAX_BYTES;
  let target = await resolvePublicUrl(input);
  let headers = lowerHeaders(init.headers);
  for (let hop = 0; ; hop++) {
    const res = await requestOnce(target, { ...init, headers });
    const loc = res.headers.location;
    if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && loc) {
      res.destroy();
      if (hop >= MAX_REDIRECTS) throw new BlockedUrlError("too many redirects");
      let next: URL;
      try { next = new URL(loc, target.url); } catch { throw new BlockedUrlError("invalid redirect location"); }
      const prev = target.url;
      target = await resolvePublicUrl(next);
      if (target.url.origin !== prev.origin) {
        // Credentials meant for one origin are not forwarded to another.
        headers = { ...headers };
        for (const h of CROSS_ORIGIN_STRIPPED) delete headers[h];
      }
      continue;
    }
    return toResponse(res, target.url, maxBytes);
  }
}
