import { expect, test } from "bun:test";
import { CODE } from "./coap.ts";
import { ShortUrlTable, type NeeoLinkCommand } from "./coap-handlers.ts";
import { commandResponse, dispatchCommand, handleUdpCommand, hexPreview, parseShortUrl, startUdpCommandServer } from "./commands.ts";

test("parseShortUrl accepts the plausible datagram forms", () => {
  expect(parseShortUrl("5n")).toEqual({ id: "5n", query: [] });
  expect(parseShortUrl("/5n")).toEqual({ id: "5n", query: [] });
  expect(parseShortUrl("/shorturl/5n")).toEqual({ id: "5n", query: [] });
  expect(parseShortUrl("/shorturl/5n?a")).toEqual({ id: "5n", query: ["a"] });
  expect(parseShortUrl("5n\0")).toEqual({ id: "5n", query: [] });
  expect(parseShortUrl("projects/home/rooms/1/x?y=1&a")).toEqual({ id: "projects/home/rooms/1/x", query: ["y=1", "a"] });
});

test("parseShortUrl rejects junk", () => {
  for (const bad of ["", "/", "/shorturl/", "a b", "a\x01b", "<xml/>", "x".repeat(600), "\xff\xfe"]) {
    expect(parseShortUrl(bad)).toBeUndefined();
  }
});

test("hexPreview truncates", () => {
  expect(hexPreview(Uint8Array.of(1, 0xab))).toBe("01ab");
  expect(hexPreview(new Uint8Array(100), 4)).toBe("00000000...");
});

test("dispatchCommand expands via the table and calls the hook", async () => {
  const seen: NeeoLinkCommand[] = [];
  const lines: string[] = [];
  const deps = {
    shortUrls: new ShortUrlTable({ "5n": "projects/home/rooms/1/exec?x=1" }),
    onCommand: (c: NeeoLinkCommand) => {
      seen.push(c);
      return undefined;
    },
    log: (l: string) => lines.push(l),
  };
  await dispatchCommand(deps, { id: "5n", query: ["a"] }, { addr: "1.2.3.4", port: 9 }, "udp");
  await dispatchCommand(deps, { id: "zz", query: [] }, { addr: "1.2.3.4", port: 9 }, "http");
  expect(seen[0]).toMatchObject({ shortUrl: "5n", target: "projects/home/rooms/1/exec", query: ["x=1"], expanded: true, wantsAnswer: true });
  expect(seen[1]).toMatchObject({ shortUrl: "zz", target: "zz", expanded: false, wantsAnswer: true });
  expect(lines[1]).toContain("not in short-URL table");
});

test("handleUdpCommand logs hex for junk and never calls the hook", async () => {
  const lines: string[] = [];
  let called = 0;
  const deps = { onCommand: () => void called++, log: (l: string) => lines.push(l) };
  await handleUdpCommand(deps, Uint8Array.of(0xde, 0xad, 0x00, 0x01), 5000, "10.0.0.7");
  expect(called).toBe(0);
  expect(lines[0]).toContain("dropped");
  expect(lines[0]).toContain("dead0001");
  expect(lines[0]).toContain("10.0.0.7:5000");
});

test("hook errors in the UDP path are logged, not thrown", async () => {
  const lines: string[] = [];
  const deps = {
    onCommand: () => {
      throw new Error("boom");
    },
    log: (l: string) => lines.push(l),
  };
  await handleUdpCommand(deps, new TextEncoder().encode("/5n"), 1, "h");
  expect(lines.some((l) => l.includes("boom"))).toBe(true);
});

test("UDP server receives a datagram and sends nothing back", async () => {
  const seen: NeeoLinkCommand[] = [];
  const server = await startUdpCommandServer(
    { onCommand: (c) => void seen.push(c), log: () => {} },
    { hostname: "127.0.0.1", port: 0 },
  );
  const replies: Uint8Array[] = [];
  const client = await Bun.udpSocket({ hostname: "127.0.0.1", port: 0, socket: { data: (_s, b) => void replies.push(new Uint8Array(b)) } });
  client.send("/shorturl/7k", server.port, "127.0.0.1");
  for (let i = 0; i < 50 && !seen.length; i++) await Bun.sleep(10);
  await Bun.sleep(50);
  client.close();
  server.close();
  expect(seen).toHaveLength(1);
  expect(seen[0]!.shortUrl).toBe("7k");
  expect(replies).toHaveLength(0);
});

test("commandResponse maps hook results", async () => {
  expect(commandResponse(undefined).status).toBe(200);
  const ok = commandResponse({ code: CODE.CONTENT, payload: "<x/>" });
  expect(ok.headers.get("content-type")).toBe("text/xml");
  expect(await ok.text()).toBe("<x/>");
  expect(commandResponse({ code: CODE.NOT_FOUND }).status).toBe(404);
  expect(commandResponse({ code: CODE.BAD_REQUEST }).status).toBe(400);
  expect(commandResponse({ code: CODE.INTERNAL_ERROR }).status).toBe(502);
});
