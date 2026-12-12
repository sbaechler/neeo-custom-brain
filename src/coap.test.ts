import { expect, test } from "bun:test";
import { deflateSync, inflateSync } from "node:zlib";
import {
  CODE,
  CoapParseError,
  MessageDeduper,
  TYPE,
  contentFormatOption,
  getContentFormat,
  getUriPath,
  getUriQuery,
  hex,
  parse,
  requestTarget,
  serialize,
  uriPathOption,
  uriQueryOption,
} from "./coap.ts";

const PUSH_HEX = "5002680fb6757064617465ff789cb3292d48492c49752fcdd4b703001d670452";
const unhex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));

test("parses the known <updateGui/> push packet", () => {
  const m = parse(unhex(PUSH_HEX));
  expect(m.version).toBe(1);
  expect(m.type).toBe(TYPE.NON);
  expect(m.code).toBe(CODE.POST);
  expect(m.messageId).toBe(0x680f);
  expect(m.token.length).toBe(0);
  expect(getUriPath(m)).toEqual(["update"]);
  expect(new TextDecoder().decode(inflateSync(m.payload))).toBe("<updateGui/>");
});

test("serializes the known push packet byte for byte", () => {
  const out = serialize({
    type: TYPE.NON,
    code: CODE.POST,
    messageId: 0x680f,
    options: [uriPathOption("update")],
    payload: deflateSync(Buffer.from("<updateGui/>")),
  });
  expect(hex(out)).toBe(PUSH_HEX);
});

test("round trip with token, repeated options, extended deltas and lengths", () => {
  const long = "x".repeat(300);
  const msg = {
    type: TYPE.CON,
    code: CODE.GET,
    messageId: 0xabcd,
    token: Uint8Array.of(1, 2, 3, 4),
    options: [
      uriQueryOption("a"),
      uriPathOption("projects"),
      uriPathOption("home"),
      contentFormatOption(41),
      { number: 2049, value: new TextEncoder().encode(long) }, // delta > 269, length > 268
    ],
    payload: Uint8Array.of(9, 8, 7),
  };
  const back = parse(serialize(msg));
  expect(back.type).toBe(TYPE.CON);
  expect(hex(back.token)).toBe("01020304");
  expect(getUriPath(back)).toEqual(["projects", "home"]);
  expect(getUriQuery(back)).toEqual(["a"]);
  expect(getContentFormat(back)).toBe(41);
  expect(back.options.find((o) => o.number === 2049)!.value.length).toBe(300);
  expect(Array.from(back.payload)).toEqual([9, 8, 7]);
  expect(requestTarget(back)).toEqual({ path: "projects/home", query: ["a"] });
});

test("all four message types and an empty ACK", () => {
  for (const t of [TYPE.CON, TYPE.NON, TYPE.ACK, TYPE.RST]) {
    expect(parse(serialize({ type: t, code: CODE.EMPTY, messageId: 7 })).type).toBe(t);
  }
  const ack = parse(serialize({ type: TYPE.ACK, code: CODE.CONTENT, messageId: 1, token: Uint8Array.of(5) }));
  expect(ack.code).toBe(CODE.CONTENT);
});

test("rejects malformed messages", () => {
  expect(() => parse(unhex("5002"))).toThrow(CoapParseError); // short
  expect(() => parse(unhex("8002680f"))).toThrow(CoapParseError); // version 2
  expect(() => parse(unhex("5902680f"))).toThrow(CoapParseError); // TKL 9
  expect(() => parse(unhex("5102680f"))).toThrow(CoapParseError); // token missing
  expect(() => parse(unhex("5002680fff"))).toThrow(CoapParseError); // marker, no payload
  expect(() => parse(unhex("5002680fb675"))).toThrow(CoapParseError); // option truncated
});

test("message-ID dedup per peer with expiry and cached reply", () => {
  let t = 0;
  const d = new MessageDeduper(1000, () => t);
  expect(d.check("fd::2", 5)).toBeUndefined();
  d.remember("fd::2", 5, Uint8Array.of(1));
  expect(d.check("fd::2", 5)?.reply).toEqual(Uint8Array.of(1));
  expect(d.check("fd::3", 5)).toBeUndefined(); // other peer, same MID
  expect(d.check("fd::2", 6)).toBeUndefined();
  t = 2000;
  expect(d.check("fd::2", 5)).toBeUndefined(); // expired
  expect(d.size).toBe(1);
});
