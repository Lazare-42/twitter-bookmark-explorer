// bun test exporter/
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { gzipSync } from "node:zlib";
import { readLink } from "./links.ts";
import { BlockedUrlError, _setAddressPolicy, _setResolver, assertPublicUrl, guardedFetch, isBlockedIp } from "./netguard.ts";

describe("isBlockedIp", () => {
  const allowed = [
    "192.0.78.9", "192.0.78.13", // WordPress.com (inside 192.0.0.0/16, outside 192.0.0.0/24)
    "192.0.1.1", "192.0.3.1", "172.15.255.255", "172.32.0.1", "100.63.255.255", "100.128.0.1",
    "198.17.255.255", "198.20.0.1", "8.8.8.8", "1.1.1.1", "223.255.255.255",
    "2606:4700:4700::1111", "2a00:1450:4007:80e::200e", "2001:4860:4860::8888",
    "64:ff9b::808:808", "64:ff9b::8.8.8.8", // NAT64 to a public IPv4
  ];
  const blocked = [
    "0.0.0.0", "0.1.2.3", "10.0.0.1", "127.0.0.1", "127.255.255.255", "100.64.0.1", "100.127.255.255",
    "169.254.169.254", "172.16.0.1", "172.31.255.255", "192.0.0.1", "192.0.0.170", "192.0.2.1",
    "192.88.99.1", "192.168.1.1", "198.18.0.1", "198.19.255.255", "198.51.100.1", "203.0.113.1",
    "224.0.0.1", "239.255.255.255", "240.0.0.1", "255.255.255.255",
    // IPv6 specials
    "::", "::1", "[::1]", "0:0:0:0:0:0:0:1", "fe80::1", "fe80::1%eth0", "fe80::1%25eth0", "febf::1", "fec0::1",
    "fc00::1", "fd12:3456::1", "ff02::1", "100::1", "2001::1", "2001:0:4136:e378::1", "2001:db8::1",
    "2001:10::1", "3fff::1", "5f00::1", "4000::1", "64:ff9b:1::1",
    // IPv4 embedded in IPv6
    "::ffff:127.0.0.1", "[::ffff:7f00:1]", "::ffff:7f00:1", "::ffff:169.254.169.254", "::ffff:a9fe:a9fe",
    "::127.0.0.1", "::7f00:1", "::ffff:0:127.0.0.1", "::ffff:0:7f00:1", "64:ff9b::127.0.0.1",
    "64:ff9b::a00:1", "2002:7f00:1::1", "2002:c0a8:101::", "0:0:0:0:0:ffff:127.0.0.1",
    // mapped / translated / compatible / 6to4 are refused even with a public IPv4 inside
    "::ffff:8.8.8.8", "::ffff:808:808", "::ffff:0:8.8.8.8", "::ffff:0:808:808", "::8.8.8.8", "::808:808",
    "2002:808:808::1", "2002::", "2002:ffff:ffff::1", "64:ff9b:1::8.8.8.8", "64:ff9b:0:1::808:808",
    // garbage
    "", "localhost", "1.2.3", "1.2.3.256", "::ffff:1.2.3.999", "1::2::3", "zzzz::1",
  ];
  for (const ip of allowed) test(`allows ${ip}`, () => expect(isBlockedIp(ip)).toBe(false));
  for (const ip of blocked) test(`blocks ${ip}`, () => expect(isBlockedIp(ip)).toBe(true));
});

describe("assertPublicUrl", () => {
  afterEach(() => _setResolver(null));

  test("rejects non-http schemes, credentials, literal private hosts", async () => {
    for (const u of ["file:///etc/passwd", "ftp://example.org/", "gopher://x/", "http://user:pw@example.org/",
      "http://127.0.0.1/", "http://[::1]/", "http://[::ffff:127.0.0.1]/", "http://0x7f.1/", "http://2130706433/",
      "http://017700000001/", "http://[fe80::1%25eth0]/", "http://169.254.169.254/latest/meta-data/"]) {
      await expect(assertPublicUrl(u)).rejects.toBeInstanceOf(BlockedUrlError);
    }
  });

  test("rejects when any resolved address is non-public", async () => {
    _setResolver(async () => [{ address: "93.184.215.14", family: 4 }, { address: "10.0.0.5", family: 4 }]);
    await expect(assertPublicUrl("https://mixed.test/")).rejects.toBeInstanceOf(BlockedUrlError);
  });

  test("DNS failures are not BlockedUrlError (transient)", async () => {
    _setResolver(async () => { throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }); });
    const e = await assertPublicUrl("https://example.org/post").catch((x) => x);
    expect(e).toBeInstanceOf(Error);
    expect(e).not.toBeInstanceOf(BlockedUrlError);
    _setResolver(async () => []);
    const e2 = await assertPublicUrl("https://example.org/post").catch((x) => x);
    expect(e2).not.toBeInstanceOf(BlockedUrlError);
  });

  test("accepts WordPress.com-style 192.0.78.x", async () => {
    _setResolver(async () => [{ address: "192.0.78.9", family: 4 }]);
    expect((await assertPublicUrl("https://wordpress.com/")).hostname).toBe("wordpress.com");
  });
});

// Local server tests: 127.0.0.1 plays the "public" address, 127.0.0.2 the private one.
describe("guardedFetch against a local server", () => {
  let server: Server;
  let port = 0;
  let hits: string[] = [];
  const lookups: string[] = [];
  const seenHeaders: IncomingHttpHeaders[] = [];
  let dripClosedAt = 0;
  let dripSent = 0;
  const bomb = gzipSync(Buffer.alloc(64_000_000, 0)); // ~62 KB compressed, 64 MB decoded
  beforeAll(async () => {
    server = createServer((req, res) => {
      hits.push(`${req.headers.host}${req.url}`);
      seenHeaders.push(req.headers);
      const u = req.url ?? "/";
      if (u === "/drip") {
        // 200 x 1 KB chunks, 10 ms apart (~2 s) unless the client closes first.
        res.writeHead(200, { "content-type": "text/plain" });
        dripSent = 0;
        const t = setInterval(() => {
          if (dripSent++ >= 200) { clearInterval(t); return res.end(); }
          res.write(Buffer.alloc(1000, 97));
        }, 10);
        res.on("close", () => { clearInterval(t); dripClosedAt = Date.now(); });
        return;
      }
      if (u === "/bomb") {
        // ~62 x 1 KB compressed chunks (~1 MB decoded each), 20 ms apart (~1.2 s).
        res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" });
        dripSent = 0;
        let off = 0;
        const t = setInterval(() => {
          if (off >= bomb.length) { clearInterval(t); return res.end(); }
          res.write(bomb.subarray(off, off + 1000));
          off += 1000;
          dripSent++;
        }, 20);
        res.on("close", () => { clearInterval(t); dripClosedAt = Date.now(); });
        return;
      }
      if (u === "/redirect-cross") { res.writeHead(302, { location: `http://other.test:${port}/landing` }); return res.end(); }
      if (u === "/redirect-same") { res.writeHead(302, { location: "/landing" }); return res.end(); }
      if (u === "/redirect-private") { res.writeHead(302, { location: `http://private.test:${port}/secret` }); return res.end(); }
      if (u === "/redirect-literal") { res.writeHead(302, { location: "http://10.0.0.1/" }); return res.end(); }
      if (u === "/redirect-public") { res.writeHead(301, { location: "/final" }); return res.end(); }
      if (u === "/loop") { res.writeHead(302, { location: "/loop" }); return res.end(); }
      if (u === "/gzip") { res.writeHead(200, { "content-type": "text/plain", "content-encoding": "gzip" }); return res.end(gzipSync("hello gzip")); }
      if (u === "/big") { res.writeHead(200, { "content-type": "text/plain" }); return res.end(Buffer.alloc(100_000, 97)); }
      if (u === "/page") {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<html><head><title>T</title></head><body><p>short</p></body></html>");
      }
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(`ok ${u}`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    port = (server.address() as any).port;
  });
  afterAll(() => { server.close(); _setResolver(null); _setAddressPolicy(null); });

  const setup = (rebind = false) => {
    hits = [];
    lookups.length = 0;
    _setAddressPolicy((ip) => ip !== "127.0.0.1");
    _setResolver(async (h) => {
      lookups.push(h);
      if (h === "private.test") return [{ address: "127.0.0.2", family: 4 }];
      // rebinding: first answer public, every later answer private
      if (rebind && lookups.length > 1) return [{ address: "127.0.0.2", family: 4 }];
      return [{ address: "127.0.0.1", family: 4 }];
    });
  };

  test("connects to the validated address once (no second DNS answer used)", async () => {
    setup(true);
    const r = await guardedFetch(`http://pub.test:${port}/hello`);
    expect(await r.text()).toBe("ok /hello");
    expect(lookups).toEqual(["pub.test"]);
    expect(hits).toEqual([`pub.test:${port}/hello`]); // Host header keeps the name
    expect(r.url).toBe(`http://pub.test:${port}/hello`);
  });

  test("re-validates every redirect hop", async () => {
    setup();
    await expect(guardedFetch(`http://pub.test:${port}/redirect-private`)).rejects.toBeInstanceOf(BlockedUrlError);
    expect(hits).toEqual([`pub.test:${port}/redirect-private`]);
    await expect(guardedFetch(`http://pub.test:${port}/redirect-literal`)).rejects.toBeInstanceOf(BlockedUrlError);
  });

  test("DNS rebinding on a redirect hop is refused", async () => {
    setup(true);
    await expect(guardedFetch(`http://pub.test:${port}/redirect-public`)).rejects.toBeInstanceOf(BlockedUrlError);
    expect(hits).toEqual([`pub.test:${port}/redirect-public`]);
  });

  test("follows public redirects and reports the final URL", async () => {
    setup();
    const r = await guardedFetch(`http://pub.test:${port}/redirect-public`);
    expect(await r.text()).toBe("ok /final");
    expect(r.url).toBe(`http://pub.test:${port}/final`);
  });

  test("caps redirects", async () => {
    setup();
    await expect(guardedFetch(`http://pub.test:${port}/loop`)).rejects.toBeInstanceOf(BlockedUrlError);
  });

  test("decodes gzip and caps body size", async () => {
    setup();
    expect(await (await guardedFetch(`http://pub.test:${port}/gzip`)).text()).toBe("hello gzip");
    const big = await (await guardedFetch(`http://pub.test:${port}/big`, { maxBytes: 1000 })).arrayBuffer();
    expect(big.byteLength).toBe(1001);
  });

  test("closes the connection as soon as the cap is passed (chunked drip)", async () => {
    setup();
    dripClosedAt = 0;
    const start = Date.now();
    const r = await guardedFetch(`http://pub.test:${port}/drip`, { maxBytes: 1000 });
    const buf = await r.arrayBuffer();
    expect(buf.byteLength).toBe(1001);
    for (let i = 0; i < 50 && !dripClosedAt; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dripClosedAt).toBeGreaterThan(0);
    expect(dripClosedAt - start).toBeLessThan(1000); // the full drip takes ~2 s
    expect(dripSent).toBeLessThan(50);
  });

  test("gzip bomb: decoded body is capped and the stream is torn down", async () => {
    setup();
    dripClosedAt = 0;
    const start = Date.now();
    const r = await guardedFetch(`http://pub.test:${port}/bomb`, { maxBytes: 100_000 });
    const buf = await r.arrayBuffer();
    expect(buf.byteLength).toBe(100_001);
    for (let i = 0; i < 50 && !dripClosedAt; i++) await new Promise((r) => setTimeout(r, 10));
    expect(dripClosedAt).toBeGreaterThan(0);
    expect(dripClosedAt - start).toBeLessThan(600);
    expect(dripSent).toBeLessThan(20);
  });

  test("drops credential headers on a cross-origin redirect, keeps them same-origin", async () => {
    setup();
    seenHeaders.length = 0;
    const creds = { Authorization: "Bearer x", Cookie: "a=b", "Proxy-Authorization": "Basic y", "X-Keep": "1" };
    await (await guardedFetch(`http://pub.test:${port}/redirect-cross`, { headers: creds })).text();
    expect(hits).toEqual([`pub.test:${port}/redirect-cross`, `other.test:${port}/landing`]);
    expect(seenHeaders[0]).toMatchObject({ authorization: "Bearer x", cookie: "a=b", "proxy-authorization": "Basic y" });
    expect(seenHeaders[1].authorization).toBeUndefined();
    expect(seenHeaders[1].cookie).toBeUndefined();
    expect(seenHeaders[1]["proxy-authorization"]).toBeUndefined();
    expect(seenHeaders[1]["x-keep"]).toBe("1");
    seenHeaders.length = 0;
    await (await guardedFetch(`http://pub.test:${port}/redirect-same`, { headers: creds })).text();
    expect(seenHeaders[1]).toMatchObject({ authorization: "Bearer x", cookie: "a=b" });
  });

  test("a caller-supplied Host header (any case) cannot override the target host", async () => {
    setup();
    await (await guardedFetch(`http://pub.test:${port}/h`, { headers: { HOST: "evil.test" } })).text();
    expect(hits).toEqual([`pub.test:${port}/h`]);
  });

  test("readLink: blocked redirect is a recorded skip", async () => {
    setup();
    const res = await readLink(`http://pub.test:${port}/redirect-private`);
    expect(res).not.toBe("retry");
    expect((res as any).meta.kind).toBe("skip");
  });

  test("readLink: non-public host is a skip, DNS failure is a retry", async () => {
    setup();
    const skip = await readLink(`http://private.test:${port}/x`);
    expect((skip as any).meta).toMatchObject({ kind: "skip", note: "non-public host" });
    _setResolver(async () => { throw Object.assign(new Error("getaddrinfo EAI_AGAIN"), { code: "EAI_AGAIN" }); });
    expect(await readLink("https://dns-flaky.test/post")).toBe("retry");
  });

  test("readLink: a public page is read", async () => {
    setup();
    const res = await readLink(`http://pub.test:${port}/page`);
    expect((res as any).meta).toMatchObject({ kind: "page", title: "T" });
  });
});
