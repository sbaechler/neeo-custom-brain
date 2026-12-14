import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { CODE, TYPE, hex, parse, serialize, uriPathOption, uriQueryOption } from "./coap.ts";
import { CoapEngine, MAX_PUSH_PAYLOAD, type HandlerResult } from "./coap-bridge.ts";
import { ShortUrlTable, answerForTr2, createCoapHandler, toAscii, type NeeoLinkCommand } from "./coap-handlers.ts";
import { canonicalIPv6 } from "./ipv6.ts";
import { PushClient } from "./coap-push.ts";
import { CoapServer, RemoteRegistry } from "./coap-server.ts";
import type { TransportFactory, TransportOptions, UdpTransport } from "./coap-transport.ts";
import { AIRKEY_MISMATCH, AIRKEY_OK, airkeyCandidates, airkeyResponse, checkAirkey } from "./airkey.ts";

const R = "fd00:6c0:1::215:8d00:1:2";
const enc = new TextEncoder();
const dec = new TextDecoder();

const req = (mid: number, type: number, path: string[], query: string[] = [], payload?: Uint8Array, method: number = CODE.GET) =>
  serialize({ type, code: method, messageId: mid, token: Uint8Array.of(7), options: [...path.map(uriPathOption), ...query.map(uriQueryOption)], payload });

/** Fake sockets: records sends, lets the test inject datagrams. */
function fakeNet() {
  const socks: Array<{ opts: TransportOptions; sent: Array<{ data: Uint8Array; port: number; addr: string }>; closed: boolean }> = [];
  const factory: TransportFactory = async (opts) => {
    const rec = { opts, sent: [] as Array<{ data: Uint8Array; port: number; addr: string }>, closed: false };
    socks.push(rec);
    const t: UdpTransport = { port: opts.port || 40000 + socks.length, send: (data, port, addr) => void rec.sent.push({ data, port, addr }), close: () => void (rec.closed = true) };
    return t;
  };
  return { socks, factory };
}

// --- server -------------------------------------------------------------------

test("CoapServer: CON request gets a piggybacked ACK sent back to the source, remote is learned", async () => {
  const net = fakeNet();
  const srv = new CoapServer({
    transportFactory: net.factory,
    port: 3901,
    hostname: "fd6e::2",
    handler: (r) => ({ code: CODE.CONTENT, payload: `<c>${r.path}</c>` }),
  });
  await srv.start();
  expect(net.socks[0]!.opts.hostname).toBe("fd6e::2");
  await srv.receive(R, 50001, req(0x10, TYPE.CON, ["x", "y"], ["a"]));
  const out = net.socks[0]!.sent;
  expect(out.length).toBe(1);
  expect(out[0]!.addr).toBe(R);
  expect(out[0]!.port).toBe(50001);
  const m = parse(out[0]!.data);
  expect([m.type, m.messageId, m.code]).toEqual([TYPE.ACK, 0x10, CODE.CONTENT]);
  expect(hex(m.token)).toBe("07");
  expect(dec.decode(m.payload)).toBe("<c>x/y</c>");
  expect(srv.registry.latest()?.addr).toBe(canonicalIPv6(R));
  expect(srv.registry.get(R.toUpperCase() + "%tun0")?.requests).toBe(1);
  srv.stop();
  expect(net.socks.every((s) => s.closed)).toBe(true);
});

test("dedup is by (peer, MID): a retransmission is answered from cache, another peer or port is not a duplicate", async () => {
  let calls = 0;
  const eng = new CoapEngine(() => ({ code: CODE.CONTENT, payload: String(++calls) }));
  const pkt = req(5, TYPE.CON, ["p"], ["a"]);
  const a1 = await eng.handlePacket({ addr: R, port: 1 }, pkt);
  const a2 = await eng.handlePacket({ addr: R, port: 1 }, pkt);
  expect(hex(a2!)).toBe(hex(a1!));
  await eng.handlePacket({ addr: R, port: 2 }, pkt);
  await eng.handlePacket({ addr: "fd00::9", port: 1 }, pkt);
  expect(calls).toBe(3);
});

test("dedup entries expire after EXCHANGE_LIFETIME", async () => {
  let t = 0;
  const { MessageDeduper } = await import("./coap.ts");
  let calls = 0;
  const eng = new CoapEngine(() => ({ code: CODE.CONTENT, payload: String(++calls) }), undefined, { dedup: new MessageDeduper(247_000, () => t) });
  const p = { addr: R, port: 1 };
  await eng.handlePacket(p, req(1, TYPE.CON, ["p"]));
  t = 100_000;
  await eng.handlePacket(p, req(1, TYPE.CON, ["p"]));
  expect(calls).toBe(1);
  t = 300_000;
  await eng.handlePacket(p, req(1, TYPE.CON, ["p"]));
  expect(calls).toBe(2);
});

test("response limit: body over 65535 bytes becomes 5.00, exactly 65535 passes", async () => {
  const mk = (n: number) => new CoapEngine(() => ({ code: CODE.CONTENT, payload: "a".repeat(n) }));
  const ok = parse((await mk(65535).handlePacket({ addr: R, port: 1 }, req(1, TYPE.CON, ["p"], ["a"])))!);
  expect(ok.code).toBe(CODE.CONTENT);
  expect(ok.payload.length).toBe(65535);
  const big = parse((await mk(65536).handlePacket({ addr: R, port: 1 }, req(2, TYPE.CON, ["p"], ["a"])))!);
  expect(big.code).toBe(CODE.INTERNAL_ERROR);
  expect(big.payload.length).toBe(0);
});

test("?a controls the body; `a` is stripped before the handler sees the query", async () => {
  const seen: string[][] = [];
  const eng = new CoapEngine((r) => {
    seen.push(r.query);
    return { code: CODE.CONTENT, payload: "body" };
  });
  const p = { addr: R, port: 1 };
  const withA = parse((await eng.handlePacket(p, req(1, TYPE.CON, ["p"], ["x=1", "a"])))!);
  const without = parse((await eng.handlePacket(p, req(2, TYPE.CON, ["p"], ["x=1"])))!);
  expect(dec.decode(withA.payload)).toBe("body");
  expect(without.payload.length).toBe(0);
  expect(seen).toEqual([["x=1"], ["x=1"]]);
});

test("real UDP socket on loopback (skipped when ::1 is unavailable)", async () => {
  const srv = new CoapServer({ hostname: "::1", port: 0, handler: () => ({ code: CODE.CONTENT, payload: "pong" }) });
  try {
    await srv.start();
  } catch {
    return;
  }
  let got: Uint8Array | undefined;
  const client = await Bun.udpSocket({ hostname: "::1", port: 0, socket: { data: (_s, b) => void (got = new Uint8Array(b)) } });
  client.send(req(0x77, TYPE.CON, ["ping"], ["a"]), srv.port, "::1");
  for (let i = 0; i < 50 && !got; i++) await Bun.sleep(10);
  expect(got).toBeDefined();
  expect(dec.decode(parse(got!).payload)).toBe("pong");
  client.close();
  srv.stop();
});

// --- registry -------------------------------------------------------------------

test("RemoteRegistry normalises, counts, orders by recency, evicts and prunes", () => {
  let t = 1000;
  const reg = new RemoteRegistry(2, () => t);
  reg.learn({ addr: "FD00::1%tun0", port: 1 });
  t = 2000;
  reg.learn({ addr: "fd00::2", port: 2 });
  t = 3000;
  reg.learn({ addr: "fd00::1", port: 3 });
  expect(reg.list().map((r) => r.addr)).toEqual(["fd00::1", "fd00::2"]);
  expect(reg.get("fd00::1")).toMatchObject({ requests: 2, port: 3, firstSeen: 1000, lastSeen: 3000 });
  t = 4000;
  reg.learn({ addr: "fd00::3", port: 1 }); // evicts the least recently seen (fd00::2)
  expect(reg.get("fd00::2")).toBeUndefined();
  t = 8500;
  expect(reg.prune(5000)).toBe(1);
  expect(reg.list().length).toBe(1);
});

// --- push ---------------------------------------------------------------------

test("pushUpdate: zlib NON POST /update to :5683 from its own socket; the remote's 2.05 completes it", async () => {
  const net = fakeNet();
  const srv = new CoapServer({ transportFactory: net.factory, handler: () => ({ code: CODE.CONTENT }), push: { backoffMs: [200, 200, 200] } });
  await srv.start();
  const pushSock = net.socks[1]!;
  const p = srv.pushUpdate(R, "<update><version>3</version></update>");
  await Bun.sleep(20);
  expect(pushSock.sent.length).toBe(1);
  const sent = pushSock.sent[0]!;
  expect([sent.addr, sent.port]).toEqual([R, 5683]);
  const m = parse(sent.data);
  expect([m.type, m.code]).toEqual([TYPE.NON, CODE.POST]);
  expect(dec.decode(inflateSync(m.payload))).toBe("<update><version>3</version></update>");
  // remote answers with an empty NON 2.05 from :5683 to the push socket
  pushSock.opts.onData(serialize({ type: TYPE.NON, code: CODE.CONTENT, messageId: 0x1234 }), 5683, R);
  const res = await p;
  expect(res).toMatchObject({ ok: true, attempts: 1, reply: "NON 2.05" });
  srv.stop();
});

test("push retries a silent remote 3 times with the same MID, then reports failure", async () => {
  const sent: Array<{ data: Uint8Array; addr: string }> = [];
  const pc = new PushClient({ send: (data, _p, addr) => void sent.push({ data, addr }) }, { backoffMs: [10, 20, 30] });
  const t0 = Date.now();
  const res = await pc.push(R);
  expect(res.ok).toBe(false);
  expect(res.attempts).toBe(3);
  expect(sent.length).toBe(3);
  expect(new Set(sent.map((s) => parse(s.data).messageId)).size).toBe(1);
  expect(Date.now() - t0).toBeGreaterThanOrEqual(55);
});

test("push succeeds on a later try; replies from other hosts or ports are ignored", async () => {
  const sent: number[] = [];
  const pc = new PushClient({ send: () => void sent.push(Date.now()) }, { backoffMs: [30, 30, 30] });
  const p = pc.push(R);
  await Bun.sleep(5);
  const ok = serialize({ type: TYPE.NON, code: CODE.CONTENT, messageId: 9 });
  pc.onData(ok, 5683, "fd00::99"); // other host
  pc.onData(ok, 4000, R); // wrong port
  await Bun.sleep(40); // second try happens
  pc.onData(ok, 5683, R.toUpperCase());
  const res = await p;
  expect(res).toMatchObject({ ok: true, attempts: 2 });
  expect(sent.length).toBe(2);
});

test("push matches a reply whose sender is reported in RFC 5952 form (`:0:` instead of `::`)", async () => {
  const sent: number[] = [];
  const pc = new PushClient({ send: () => void sent.push(1) }, { backoffMs: [200, 200, 200] });
  const p = pc.push("fdf0:1749:39ca::215:8d00:cd:db8a");
  await Bun.sleep(5);
  pc.onData(serialize({ type: TYPE.NON, code: CODE.CONTENT, messageId: 4242 }), 5683, "fdf0:1749:39ca:0:215:8d00:cd:db8a");
  const res = await p;
  expect(res).toMatchObject({ ok: true, attempts: 1, reply: "NON 2.05" });
  expect(sent.length).toBe(1);
});

test("push rejects an oversized payload (> 980 bytes compressed) before sending", async () => {
  const sent: unknown[] = [];
  const pc = new PushClient({ send: () => void sent.push(1) });
  // incompressible content
  const noise = Array.from({ length: 1500 }, () => Math.floor(Math.random() * 36 ** 2).toString(36)).join("");
  await expect(pc.push(R, `<update>${noise}</update>`)).rejects.toThrow(RangeError);
  expect(sent.length).toBe(0);
  expect(MAX_PUSH_PAYLOAD).toBe(980);
});

test("pushAll pushes to every learned remote", async () => {
  const net = fakeNet();
  const srv = new CoapServer({ transportFactory: net.factory, handler: () => ({ code: CODE.CONTENT }), push: { backoffMs: [5] } });
  await srv.start();
  await srv.receive("fd00::a", 1, req(1, TYPE.NON, ["x"]));
  await srv.receive("fd00::b", 1, req(1, TYPE.NON, ["x"]));
  const results = await srv.pushAll();
  expect(results.map((r) => r.remote).sort()).toEqual(["fd00::a", "fd00::b"]);
  expect(net.socks[1]!.sent.length).toBe(2);
  srv.stop();
});

// --- handlers -------------------------------------------------------------------

test("answerForTr2 strips inter-tag whitespace, minifies JSON with key abbreviation, transliterates", () => {
  expect(answerForTr2("<c>\n  <w> <s>Wohnzimmer</s>\n  </w>\n</c>\n")).toBe("<c><w><s>Wohnzimmer</s></w></c>");
  expect(answerForTr2("<a>x y</a>")).toBe("<a>x y</a>");
  expect(answerForTr2('{ "name": "Küche", "list": [ {"name": "a"} ] }', { jsonKeys: { name: "n" } })).toBe('{"n":"Kueche","list":[{"n":"a"}]}');
  expect(answerForTr2("{not json")).toBe("{not json");
});

test("toAscii", () => {
  expect(toAscii("Größe – Café ñ 日本")).toBe("Groesse - Cafe n ??");
});

test("short-URL table: expansion, literal fallback, leading slash tolerance", async () => {
  const urls: string[] = [];
  const h = createCoapHandler({
    shortUrls: new ShortUrlTable({ "/5n": "projects/home/rooms/1/devices/2/macros/3/trigger?x=1" }),
    hosts: { projects: "http://ha:3000/", "*": "http://other" },
    fetchFn: async (u) => (urls.push(u), new Response("<ok/>")),
  });
  const mk = (path: string, query: string[] = []) => ({ peer: { addr: R, port: 1 }, method: "0.01", path, query, wantsAnswer: true, message: { payload: new Uint8Array() } as never });
  expect((await h(mk("5n", ["y=2"]))).payload).toBe("<ok/>");
  await h(mk("projects/home/tr2/gui_xml"));
  await h(mk("zzz/1"));
  expect(urls).toEqual(["http://ha:3000/projects/home/rooms/1/devices/2/macros/3/trigger?x=1&y=2", "http://ha:3000/projects/home/tr2/gui_xml", "http://other/zzz/1"]);
});

test("handler: host by first segment, no host or HTTP error -> 4.04, POST body forwarded, no body without ?a", async () => {
  const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
  const h = createCoapHandler({
    hosts: { projects: "http://ha" },
    fetchFn: async (u, i) => {
      calls.push({ url: u, method: i.method, body: i.body });
      return u.includes("missing") ? new Response("no", { status: 404 }) : new Response("<r> </r>");
    },
  });
  const mk = (method: string, path: string, wantsAnswer = true, payload = new Uint8Array()) => ({ peer: { addr: R, port: 1 }, method, path, query: [], wantsAnswer, message: { payload } as never });
  expect((await h(mk("0.01", "other/x"))).code).toBe(CODE.NOT_FOUND);
  expect((await h(mk("0.01", "projects/missing"))).code).toBe(CODE.NOT_FOUND);
  expect(await h(mk("0.01", "projects/ok", false))).toEqual({ code: CODE.CONTENT, payload: undefined });
  expect((await h(mk("0.01", "projects/ok"))).payload).toBe("<r></r>");
  await h(mk("0.02", "projects/set", true, enc.encode("v=1")));
  expect(calls.at(-1)).toMatchObject({ method: "POST" });
  expect((await h(mk("0.05", "projects/x"))).code).toBe(CODE.BAD_REQUEST);
});

test("handler: fetch failure becomes 4.04 and is logged", async () => {
  const logs: string[] = [];
  const h = createCoapHandler({ hosts: { "*": "http://ha" }, log: (l) => logs.push(l), fetchFn: async () => Promise.reject(new Error("down")) });
  const r = await h({ peer: { addr: R, port: 1 }, method: "0.01", path: "a/b", query: [], wantsAnswer: true, message: { payload: new Uint8Array() } as never });
  expect(r.code).toBe(CODE.NOT_FOUND);
  expect(logs[0]).toContain("down");
});

test("NEEOlink command hook: sees expanded short URLs and `shorturl/` paths, can answer locally or fall through", async () => {
  const cmds: NeeoLinkCommand[] = [];
  const forwarded: string[] = [];
  const h = createCoapHandler({
    shortUrls: new ShortUrlTable({ k1: "projects/home/rooms/1/cmd" }),
    hosts: { "*": "http://ha" },
    fetchFn: async (u) => (forwarded.push(u), new Response("fwd")),
    onCommand: (c) => {
      cmds.push(c);
      return c.shortUrl === "k1" ? ({ code: CODE.CHANGED } as HandlerResult) : undefined;
    },
  });
  const mk = (path: string) => ({ peer: { addr: R, port: 1 }, method: "0.01", path, query: ["q"], wantsAnswer: true, message: { payload: new Uint8Array() } as never });
  expect((await h(mk("k1"))).code).toBe(CODE.CHANGED);
  expect((await h(mk("shorturl/9"))).payload).toBe("fwd");
  await h(mk("projects/home/tr2/gui_xml")); // not a command: hook not called
  expect(cmds.map((c) => [c.shortUrl, c.target, c.expanded, c.method])).toEqual([
    ["k1", "projects/home/rooms/1/cmd", true, "GET"],
    ["shorturl/9", "shorturl/9", false, "GET"],
  ]);
  expect(forwarded).toEqual(["http://ha/shorturl/9?q", "http://ha/projects/home/tr2/gui_xml?q"]);
});

test("end to end through the server: short URL command executed by the hook, reply ACKed", async () => {
  const net = fakeNet();
  const got: string[] = [];
  const srv = new CoapServer({
    transportFactory: net.factory,
    handler: createCoapHandler({
      shortUrls: new ShortUrlTable({ "5n": "projects/home/macros/5n" }),
      hosts: {},
      onCommand: (c) => (got.push(`${c.peer.addr}:${c.target}`), { code: CODE.CONTENT, payload: "<ok/>" }),
    }),
  });
  await srv.start();
  await srv.receive(R, 1234, req(0x42, TYPE.CON, ["5n"], ["a"]));
  const m = parse(net.socks[0]!.sent[0]!.data);
  expect(dec.decode(m.payload)).toBe("<ok/>");
  expect(got).toEqual([`${R}:projects/home/macros/5n`]);
  srv.stop();
});

// --- airkey -----------------------------------------------------------------------

test("checkAirkey: no airkey configured answers OK (emulator)", () => {
  expect(checkAirkey("anything")).toBe(AIRKEY_OK);
  expect(checkAirkey(null)).toBe(AIRKEY_OK);
});

test("checkAirkey with a configured key accepts the key and xxhash64(seed 42) forms, rejects the rest", () => {
  const key = "00112233445566778899aabbccddeeff";
  const h = Bun.hash.xxHash64(new Uint8Array(Buffer.from(key, "hex")), 42n);
  expect(checkAirkey(h.toString(16).padStart(16, "0"), key)).toBe(AIRKEY_OK);
  expect(checkAirkey(h.toString(16).toUpperCase(), key)).toBe(AIRKEY_OK);
  expect(checkAirkey(h.toString(), key)).toBe(AIRKEY_OK);
  expect(checkAirkey(key, key)).toBe(AIRKEY_OK);
  expect(checkAirkey("deadbeef", key)).toBe(AIRKEY_MISMATCH);
  expect(checkAirkey(null, key)).toBe(AIRKEY_MISMATCH);
  expect(() => airkeyCandidates("xyz")).toThrow();
});

test("airkeyResponse is a plain-text 200 body", async () => {
  const r = airkeyResponse(new URL("http://b:3000/projects/checkAirkey?airkey=zz"), "00ff");
  expect(r.status).toBe(200);
  expect(await r.text()).toBe(AIRKEY_MISMATCH);
  expect(await airkeyResponse(new URL("http://b:3000/projects/checkAirkey?airkey=zz")).text()).toBe("OK");
});

test("push payload of exactly 980 compressed bytes is accepted, 981 is rejected", async () => {
  const { deflateSync } = await import("node:zlib");
  // deterministic incompressible-ish text (LCG), grow it until the deflated size hits the limits
  let x = 12345;
  const pool = Array.from({ length: 4000 }, () => ((x = (x * 1103515245 + 12345) & 0x7fffffff), (x >> 8) % 36).toString(36)).join("");
  const xml = (n: number) => `<update>${pool.slice(0, n)}</update>`;
  const size = (n: number) => deflateSync(Buffer.from(xml(n), "ascii")).length;
  let n980 = -1;
  let n981 = -1;
  for (let n = 500; n < 4000; n++) {
    const s = size(n);
    if (s === 980 && n980 < 0) n980 = n;
    if (s === 981 && n981 < 0) n981 = n;
    if (s > 981) break;
  }
  expect(n980).toBeGreaterThan(0);
  expect(n981).toBeGreaterThan(0);
  const sent: Uint8Array[] = [];
  const pc = new PushClient({ send: (d) => void sent.push(d) }, { backoffMs: [5] });
  expect((await pc.push(R, xml(n980))).bytes).toBeGreaterThan(980); // whole datagram, payload is 980
  expect(parse(sent[0]!).payload.length).toBe(980);
  await expect(pc.push(R, xml(n981))).rejects.toThrow(RangeError);
  expect(sent.length).toBe(1);
});
