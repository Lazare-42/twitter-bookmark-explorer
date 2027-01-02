/**
 * SSRF guard for fetching third-party URLs (bookmarked links can point anywhere,
 * and a public page can redirect to http://127.0.0.1:<port>/ on this host).
 *
 * guardedFetch(): http/https only, resolves the hostname and refuses loopback,
 * private, link-local (incl. cloud metadata), CGNAT/Tailscale, unspecified,
 * ULA and IPv4-mapped IPv6 addresses, and follows redirects by hand so every
 * hop is re-validated. (A DNS answer can still change between our lookup and
 * fetch's own; acceptable for this batch job, not a substitute for a firewall.)
 */
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

const MAX_REDIRECTS = 5;

function v4Blocked(ip: string): boolean {
  const [a, b] = ip.split(".").map(Number);
  return (
    a === 0 || a === 10 || a === 127 ||
    (a === 100 && b >= 64 && b <= 127) || // CGNAT / Tailscale
    (a === 169 && b === 254) || // link-local, cloud metadata
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) || // 192.0.0.0/24 protocol assignments (+ 192.0.2.0 doc)
    (a === 198 && (b === 18 || b === 19)) || // benchmarking
    a >= 224 // multicast, reserved, broadcast
  );
}

export function isBlockedIp(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 4) return v4Blocked(ip);
  if (fam !== 6) return true;
  const s = ip.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
  if (s === "::" || s === "::1") return true;
  // IPv4-mapped / -compatible / NAT64-ish forms carrying a dotted quad
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (dotted && (s.startsWith("::ffff:") || s.startsWith("::") || s.startsWith("64:ff9b:"))) return v4Blocked(dotted[1]);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(s);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1], 16), lo = parseInt(mappedHex[2], 16);
    return v4Blocked(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
  }
  const first = parseInt(s.split(":")[0] || "0", 16);
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 ULA
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 site-local (deprecated)
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** Throws if the URL is not http(s) or its host resolves to a non-public address. */
export async function assertPublicUrl(raw: string | URL): Promise<URL> {
  const u = new URL(raw.toString());
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`blocked scheme ${u.protocol}`);
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (!host) throw new Error("no host");
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  if (!addrs.length) throw new Error(`no address for ${host}`);
  for (const { address } of addrs) {
    if (isBlockedIp(address)) throw new Error(`blocked non-public address ${address} for ${host}`);
  }
  return u;
}

/**
 * fetch() restricted to public http(s) targets, redirects followed manually
 * (each hop re-validated). The returned Response's `.url` is the final URL.
 */
export async function guardedFetch(input: string | URL, init: RequestInit = {}): Promise<Response> {
  let url = await assertPublicUrl(input);
  for (let hop = 0; ; hop++) {
    const r = await fetch(url, { ...init, redirect: "manual" });
    const loc = r.headers.get("location");
    if (r.status >= 300 && r.status < 400 && loc) {
      r.body?.cancel().catch(() => {});
      if (hop >= MAX_REDIRECTS) throw new Error("too many redirects");
      url = await assertPublicUrl(new URL(loc, url));
      continue;
    }
    if (r.url !== url.href) {
      // Response.url is read-only; expose the final URL the caller expects.
      Object.defineProperty(r, "url", { value: url.href });
    }
    return r;
  }
}
