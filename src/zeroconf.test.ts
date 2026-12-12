import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { CODE, TYPE, parse, serialize, uriPathOption, uriQueryOption } from "./coap.ts";
import { CoapEngine } from "./coap-bridge.ts";
import { ZEROCONF_PATH, loadZeroconfConfig, mustacheEscape, renderZeroconf, withZeroconf } from "./zeroconf.ts";

// Synthetic values only (never real credentials). The expected bytes follow the stock
// cp6 answer's structure: mustache escaping, "/" as &#x2F;, no whitespace, 181 bytes for
// an 8-character SSID, 13-character IPv4 and the password length of the real answer.
const cfg = { ssid: "TestNet1", password: "pw-with/&<chars>", brainIpv4: "198.51.100.14", region: "EU" };

test("mustacheEscape matches mustache.js escapeHtml", () => {
  expect(mustacheEscape(`a&b<c>d"e'f/g\`h=i`)).toBe("a&amp;b&lt;c&gt;d&quot;e&#39;f&#x2F;g&#x60;h&#x3D;i");
  expect(mustacheEscape("plain-ASCII_123")).toBe("plain-ASCII_123");
});

test("renderZeroconf reproduces the stock layout", () => {
  expect(renderZeroconf(cfg)).toBe(
    "<c><w><s>TestNet1</s><p>pw-with&#x2F;&amp;&lt;chars&gt;</p></w>" +
      "<x>projects&#x2F;home&#x2F;tr2&#x2F;gui_xml</x><d>projects&#x2F;home&#x2F;tr2&#x2F;guidata_xml</d>" +
      "<b>198.51.100.14</b><r>EU</r></c>",
  );
  expect(renderZeroconf({ ...cfg, region: undefined })).toContain("<r>EU</r></c>");
});

test("loadZeroconfConfig requires ssid, password and brainIpv4", () => {
  const dir = mkdtempSync(join(tmpdir(), "zc-"));
  const ok = join(dir, "ok.json");
  writeFileSync(ok, JSON.stringify(cfg));
  expect(loadZeroconfConfig(ok).brainIpv4).toBe("198.51.100.14");
  const bad = join(dir, "bad.json");
  writeFileSync(bad, JSON.stringify({ ssid: "x", password: "" , brainIpv4: "1.2.3.4" }));
  expect(() => loadZeroconfConfig(bad)).toThrow(/password/);
});

const req = (mid: number, path: string[], query: string[] = []) =>
  serialize({ type: TYPE.CON, code: CODE.GET, messageId: mid, token: Uint8Array.of(1), options: [...path.map(uriPathOption), ...query.map(uriQueryOption)] });
const peer = { addr: "fd00:6c0:1::215:8d00:1:2", port: 61616 };

test("withZeroconf answers zero_conf_xml?a locally and passes everything else on", async () => {
  const seen: string[] = [];
  const logs: string[] = [];
  const next = (r: { path: string }) => {
    seen.push(r.path);
    return { code: CODE.CONTENT, payload: "<upstream/>" };
  };
  const eng = new CoapEngine(withZeroconf(next, cfg, (l) => logs.push(l)));
  const zc = parse((await eng.handlePacket(peer, req(10, ZEROCONF_PATH.split("/"), ["a"])))!);
  expect(zc.code).toBe(CODE.CONTENT);
  expect(new TextDecoder().decode(zc.payload)).toBe(renderZeroconf(cfg));
  const other = parse((await eng.handlePacket(peer, req(11, ["projects", "home", "tr2", "gui_xml"], ["a"])))!);
  expect(new TextDecoder().decode(other.payload)).toBe("<upstream/>");
  expect(seen).toEqual(["projects/home/tr2/gui_xml"]);
  expect(logs.join("\n")).not.toContain(cfg.password);
  expect(logs.join("\n")).not.toContain("pw-with");
});

test("the remote's real pairing request (?a inside the last Uri-Path segment) gets the zeroconf", async () => {
  // Captured on tun0 on 2026-12-12: CON GET /projects/home/tr2/"zero_conf_xml?a", Block2 (0x06 = block 0, 1024 B).
  const raw = Buffer.from("420185722a1cb870726f6a6563747304686f6d65037472320d027a65726f5f636f6e665f786d6c3f61c106", "hex");
  const seen: string[] = [];
  const eng = new CoapEngine(withZeroconf((r) => (seen.push(r.path), { code: CODE.FORBIDDEN }), cfg));
  const reply = parse((await eng.handlePacket(peer, new Uint8Array(raw)))!);
  expect(reply.type).toBe(TYPE.ACK);
  expect(reply.messageId).toBe(0x8572);
  expect(reply.code).toBe(CODE.CONTENT);
  expect(new TextDecoder().decode(reply.payload)).toBe(renderZeroconf(cfg));
  expect(seen).toEqual([]);
});
