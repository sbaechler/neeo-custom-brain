import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CODE } from "./coap.ts";
import { ShortUrlTable, type NeeoLinkCommand } from "./coap-handlers.ts";
import { UnknownPathLog, createBrainRouter, patchCapturedGuiXml, patchGuidataXml, xmlResponse } from "./brain-http.ts";

const base = { brainId: "NEEO-f0174939", localIp: "198.51.100.9", log: () => {} };
const get = (path: string, headers: Record<string, string> = {}) => new Request(`http://brain.test:3000${path}`, { headers });

test("UnknownPathLog logs each method+path once", () => {
  const lines: string[] = [];
  const u = new UnknownPathLog((l) => lines.push(l), 3);
  expect(u.note("GET", "/a")).toBe(true);
  expect(u.note("GET", "/a")).toBe(false);
  expect(u.note("POST", "/a")).toBe(true);
  expect(u.note("GET", "/b")).toBe(true);
  expect(u.note("GET", "/c")).toBe(false); // bounded
  expect(lines).toHaveLength(3);
  expect(lines[0]).toContain("GET /a");
});

test("checkAirkey is answered locally without an upstream (always OK without a key)", async () => {
  const r = createBrainRouter({ ...base, hasUpstream: false });
  const res = (await r(get("/projects/checkAirkey?airkey=1234")))!;
  expect(await res.text()).toBe("OK");
});

test("checkAirkey with a key is strict", async () => {
  const key = "0123456789abcdef0011223344556677"; // synthetic
  const h = Bun.hash.xxHash64(new Uint8Array(Buffer.from(key, "hex")), 42n).toString(16);
  const r = createBrainRouter({ ...base, hasUpstream: false, airkey: key });
  expect(await (await r(get(`/projects/checkAirkey?airkey=${h}`)))!.text()).toBe("OK");
  expect(await (await r(get("/projects/checkAirkey?airkey=0"))!)!.text()).toBe("NOT_THE_BRAIN_YOU_ARE_LOOKING_FOR");
});

test("with an upstream, checkAirkey stays proxied unless configured locally", async () => {
  expect(await createBrainRouter({ ...base, hasUpstream: true })(get("/projects/checkAirkey?airkey=1"))).toBeUndefined();
  expect(await createBrainRouter({ ...base, hasUpstream: true, airkeyLocal: true })(get("/projects/checkAirkey?airkey=1"))).toBeDefined();
});

test("unknown paths return undefined (the caller answers 404)", async () => {
  const r = createBrainRouter({ ...base, hasUpstream: false });
  expect(await r(get("/v1/systeminfo"))).toBeUndefined();
  expect(await r(get("/projects/home/tr2/gui_xml"))).toBeUndefined(); // no file configured
});

test("gui_xml and guidata_xml come from files, patched, gzip on request", async () => {
  const dir = mkdtempSync(join(tmpdir(), "gui-"));
  writeFileSync(join(dir, "gui.xml"), `<doc><a src="http://192.168.178.61:3000/x"/><appConfig projectId="1"/></doc>`);
  writeFileSync(join(dir, "data.xml"), `<d brainHostname="old" projectId="9"/>`);
  const r = createBrainRouter({ ...base, hasUpstream: false, guiXmlFile: join(dir, "gui.xml"), guidataXmlFile: join(dir, "data.xml") });

  const gui = (await r(get("/projects/home/tr2/gui_xml?serial=1&appversion=0.53.8")))!;
  expect(gui.headers.get("content-type")).toBe("text/xml");
  expect(await gui.text()).toContain("http://198.51.100.9:3000/x");

  const data = await (await r(get("/projects/home/tr2/guidata_xml")))!.text();
  expect(data).toBe(`<d brainHostname="neeo-f0174939" projectId="1774591238783"/>`);

  const gz = (await r(get("/projects/home/tr2/gui_xml", { "accept-encoding": "gzip" })))!;
  expect(gz.headers.get("content-encoding")).toBe("gzip");
  expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer())))).toContain("198.51.100.9");
});

test("patch helpers", () => {
  expect(patchCapturedGuiXml("a 192.168.1.177:3000 b", { requestHost: "h:3000", localIp: "1.1.1.1", brainId: "NEEO-x" })).toBe("a h:3000 b");
  expect(patchCapturedGuiXml("http://NEEO-x.local:3000/p", { requestHost: "1.2.3.4:3000", localIp: "1.1.1.1", brainId: "NEEO-x" })).toBe("http://1.2.3.4:3000/p");
  expect(patchGuidataXml(`brainHostname="A" projectId="2"`, "NEEO-Y")).toBe(`brainHostname="neeo-y" projectId="1774591238783"`);
  expect(xmlResponse("<a/>", null).headers.get("content-encoding")).toBeNull();
});

test("GET /shorturl/<id> dispatches to the hook, answers 200 empty by default", async () => {
  const seen: NeeoLinkCommand[] = [];
  const r = createBrainRouter({
    ...base,
    hasUpstream: false,
    shortUrls: new ShortUrlTable({ "5n": "projects/home/x" }),
    onCommand: (c) => void seen.push(c),
  });
  const res = (await r(get("/shorturl/5n?a"), { address: "192.0.2.5", port: 4000 }))!;
  expect(res.status).toBe(200);
  expect(await res.text()).toBe("");
  expect(seen[0]).toMatchObject({ shortUrl: "5n", expanded: true, peer: { addr: "192.0.2.5", port: 4000 } });
  expect((await r(get("/shorturl/bad%20id")))!.status).toBe(400);
});

test("hook result is returned for /shorturl and upstream mode leaves it to the proxy", async () => {
  const r = createBrainRouter({ ...base, hasUpstream: false, onCommand: () => ({ code: CODE.CONTENT, payload: "<ok/>" }) });
  expect(await (await r(get("/shorturl/1a")))!.text()).toBe("<ok/>");
  const up = createBrainRouter({ ...base, hasUpstream: true });
  expect(await up(get("/shorturl/1a"))).toBeUndefined();
});

test("firmware files are served from tr2Dir, only whitelisted names", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr2-"));
  writeFileSync(join(dir, "neeo.xml"), "<fw/>");
  writeFileSync(join(dir, "neeo_release.bin"), Uint8Array.of(1, 2, 3));
  writeFileSync(join(dir, "secret.txt"), "no");
  const r = createBrainRouter({ ...base, hasUpstream: false, tr2Dir: dir });
  const sha = "0a1b2c3d4e5f60718293a4b5c6d7e8f901234567";
  expect(await (await r(get("/tr2firmware/neeo.xml")))!.text()).toBe("<fw/>");
  expect(await (await r(get(`/${sha}/neeo.xml`)))!.text()).toBe("<fw/>");
  expect(new Uint8Array(await (await r(get(`/${sha}/neeo_release.bin`)))!.arrayBuffer())).toEqual(Uint8Array.of(1, 2, 3));
  expect(await r(get("/tr2firmware/secret.txt"))).toBeUndefined();
  expect(await r(get(`/${sha}/recovery_release.bin`))).toBeUndefined(); // listed but file absent
  expect(await r(get("/tr2firmware/..%2Fetc"))).toBeUndefined();
});

test("guilogger POST is accepted and logged", async () => {
  const lines: string[] = [];
  const r = createBrainRouter({ ...base, hasUpstream: false, log: (l) => lines.push(l) });
  const res = (await r(new Request("http://b/guilogger/tr2/error?serial=1", { method: "POST", body: "oops\nline" })))!;
  expect(res.status).toBe(200);
  expect(lines[0]).toContain("remote log error");
  expect(lines[0]).toContain("oops line");
  expect(await r(new Request("http://b/guilogger/tr2/other", { method: "POST", body: "x" }))).toBeUndefined();
});

test("neeo.xml is served with Content-Length and text/xml", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tr2-"));
  writeFileSync(join(dir, "neeo.xml"), "<fw/>");
  const r = createBrainRouter({ ...base, hasUpstream: false, tr2Dir: dir });
  const res = (await r(get("/tr2firmware/neeo.xml")))!;
  expect(res.headers.get("Content-Type")).toBe("text/xml");
  expect(await res.text()).toBe("<fw/>");

  // The casing on the wire is what matters (the remote rejects lower-case names), and
  // `res.headers` is case-insensitive, so also read the raw response head from a real server.
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: async (req) => (await r(req)) ?? new Response("no", { status: 404 }) });
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      let buf = "";
      Bun.connect({
        hostname: "127.0.0.1",
        port: server.port,
        socket: {
          open(s) { s.write("GET /tr2firmware/neeo.xml HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"); },
          data(_s, d) { buf += new TextDecoder().decode(d); },
          close() { resolve(buf); },
          error(_s, e) { reject(e); },
        },
      }).catch(reject);
    });
    const head = raw.split("\r\n\r\n")[0]!;
    expect(head).toContain("Content-Length: 5");
    expect(head).toMatch(/Content-Type: text\/xml/);
  } finally {
    server.stop(true);
  }
});
