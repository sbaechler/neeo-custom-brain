import { expect, test } from "bun:test";
import { inflateSync } from "node:zlib";
import { CODE, TYPE, hex, parse, serialize, uriPathOption, uriQueryOption } from "./coap.ts";
import { CoapEngine, RelayLink, buildPush, upstreamHandler } from "./coap-bridge.ts";
import { FRAME, decodeFrame, encodeFrame } from "./relay-frame.ts";

const peer = { addr: "fdf0:1:2::abcd", port: 61616 };
const getReq = (mid: number, type: number, path: string[], query: string[] = []) =>
  serialize({
    type,
    code: CODE.GET,
    messageId: mid,
    token: Uint8Array.of(0xaa, 0xbb),
    options: [...path.map(uriPathOption), ...query.map(uriQueryOption)],
  });

test("buildPush produces the cp6-style packet (deterministic mid)", () => {
  expect(hex(buildPush("<updateGui/>", 0x680f))).toBe("5002680fb6757064617465ff789cb3292d48492c49752fcdd4b703001d670452");
  const m = parse(buildPush("<update/>", 1));
  expect(new TextDecoder().decode(inflateSync(m.payload))).toBe("<update/>");
});

test("CON request is answered with a piggybacked ACK carrying the payload", async () => {
  const lines: string[] = [];
  const eng = new CoapEngine(
    (r) => ({ code: CODE.CONTENT, payload: `<c>${r.path}|${r.query.join(",")}|${r.wantsAnswer}</c>` }),
    (l) => lines.push(l),
  );
  const reply = parse((await eng.handlePacket(peer, getReq(0x1234, TYPE.CON, ["projects", "home", "tr2", "zero_conf_xml"], ["a"])))!);
  expect(reply.type).toBe(TYPE.ACK);
  expect(reply.messageId).toBe(0x1234);
  expect(hex(reply.token)).toBe("aabb");
  expect(reply.code).toBe(CODE.CONTENT);
  expect(new TextDecoder().decode(reply.payload)).toBe("<c>projects/home/tr2/zero_conf_xml||true</c>");
  expect(lines.some((l) => l.includes("rx") && l.includes("/projects/home/tr2/zero_conf_xml?a"))).toBe(true);
});

test("without ?a the reply carries no body", async () => {
  const eng = new CoapEngine(() => ({ code: CODE.CONTENT, payload: "secret" }));
  const reply = parse((await eng.handlePacket(peer, getReq(1, TYPE.CON, ["x1"])))!);
  expect(reply.payload.length).toBe(0);
});

test("duplicate message ID is handled once and the reply is resent", async () => {
  let calls = 0;
  const eng = new CoapEngine(() => ({ code: CODE.CONTENT, payload: String(++calls) }));
  const req = getReq(9, TYPE.CON, ["p"], ["a"]);
  const first = await eng.handlePacket(peer, req);
  const second = await eng.handlePacket(peer, req);
  expect(calls).toBe(1);
  expect(hex(second!)).toBe(hex(first!));
});

test("NON request is acked like cp6 (or answered NON with a fresh MID); ping gets RST; garbage is dropped", async () => {
  const eng = new CoapEngine(() => ({ code: CODE.CONTENT, payload: "x" }));
  const a = parse((await eng.handlePacket(peer, getReq(40, TYPE.NON, ["p"], ["a"])))!);
  expect(a.type).toBe(TYPE.ACK);
  expect(a.messageId).toBe(40);
  const eng2 = new CoapEngine(() => ({ code: CODE.CONTENT, payload: "x" }), undefined, { nonReply: "non" });
  const r = parse((await eng2.handlePacket(peer, getReq(40, TYPE.NON, ["p"], ["a"])))!);
  expect(r.type).toBe(TYPE.NON);
  expect(r.messageId).not.toBe(40);
  const rst = parse((await eng.handlePacket(peer, serialize({ type: TYPE.CON, code: CODE.EMPTY, messageId: 3 })))!);
  expect(rst.type).toBe(TYPE.RST);
  expect(await eng.handlePacket(peer, Uint8Array.of(1, 2))).toBeUndefined();
});

test("handler exceptions become 5.00", async () => {
  const eng = new CoapEngine(() => {
    throw new Error("boom");
  });
  const r = parse((await eng.handlePacket(peer, getReq(2, TYPE.CON, ["p"])))!);
  expect(r.code).toBe(CODE.INTERNAL_ERROR);
});

test("upstreamHandler proxies read-only tr2 GETs and never executes commands", async () => {
  const srv = Bun.serve({ port: 0, fetch: (req) => new Response(`<c>${new URL(req.url).pathname}${new URL(req.url).search}</c>`) });
  try {
    const logs: string[] = [];
    const h = upstreamHandler(`http://127.0.0.1:${srv.port}`, (l) => logs.push(l));
    const mk = (method: string, path: string, query: string[] = []) => ({ peer, method, path, query, wantsAnswer: true, message: {} as never });
    const ok = await h(mk("0.01", "projects/home/tr2/zero_conf_xml"));
    expect(ok).toEqual({ code: CODE.CONTENT, payload: "<c>/projects/home/tr2/zero_conf_xml</c>" });
    const cmd = await h(mk("0.01", "shorturl/abc"));
    expect(cmd.payload).toBeUndefined();
    expect(logs[0]).toContain("not executed");
    expect((await h(mk("0.02", "projects/home/tr2/gui_xml"))).payload).toBeUndefined();
  } finally {
    srv.stop(true);
  }
});

test("relay frames round trip", () => {
  const f = { type: FRAME.FROM_REMOTE, addr: "fd00:6c0:1::215:8d00:1:2", port: 49152, payload: Uint8Array.of(1, 2, 3) };
  expect(decodeFrame(encodeFrame(f))).toEqual(f);
  expect(() => decodeFrame(Uint8Array.of(1, 9, 0))).toThrow();
});

test("RelayLink over loopback: a fake relay sends a request frame and gets the reply and a push", async () => {
  const got: Uint8Array[] = [];
  const fake = await Bun.udpSocket({ port: 0, socket: { data: (_s, buf) => void got.push(new Uint8Array(buf)) } });
  const link = new RelayLink({
    listenPort: 0,
    relayHost: "127.0.0.1",
    relayPort: fake.port,
    log: () => {},
    handler: (r) => ({ code: CODE.CONTENT, payload: r.path }),
  });
  await link.start();
  const linkPort = (link as unknown as { socket: { port: number } }).socket.port;
  fake.send(
    encodeFrame({ type: FRAME.FROM_REMOTE, addr: peer.addr, port: peer.port, payload: getReq(77, TYPE.CON, ["a", "b"], ["a"]) }),
    linkPort,
    "127.0.0.1",
  );
  await Bun.sleep(100);
  expect(got.length).toBe(1);
  const back = decodeFrame(got[0]!);
  expect(back.type).toBe(FRAME.TO_REMOTE);
  expect(back.addr).toBe(peer.addr);
  expect(new TextDecoder().decode(parse(back.payload).payload)).toBe("a/b");
  expect(link.lastRemote).toBe(peer.addr);

  // the remote's answer to a push is logged
  fake.send(
    encodeFrame({ type: FRAME.PUSH_REPLY, addr: peer.addr, port: 5683, payload: serialize({ type: TYPE.NON, code: CODE.CONTENT, messageId: 0xf1be }) }),
    linkPort,
    "127.0.0.1",
  );
  await Bun.sleep(50);
  expect(link.lines.some((l) => l.includes("push-reply") && l.includes("NON 2.05") && l.includes("mid=61886"))).toBe(true);

  const p = link.push(peer.addr);
  await Bun.sleep(100);
  const pushFrame = decodeFrame(got[1]!);
  expect(pushFrame.type).toBe(FRAME.PUSH);
  expect(pushFrame.port).toBe(5683);
  expect(hex(pushFrame.payload)).toBe(p.hex);
  link.stop();
  fake.close();
});
