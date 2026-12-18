import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  GuiConfigError,
  buildGuiDataXml,
  buildGuiXml,
  defaultGuiConfig,
  escapeXml,
  loadGuiConfig,
  resolveProjectId,
  resolveTr2Version,
  assertNotMixed,
  MAX_GUI_XML_BYTES,
  shortUrlsFromConfig,
  tr2VersionFromManifest,
  usedActionIds,
  validateGuiConfig,
  HARDWARE_KEYS,
  START_SCREEN_XML_ID,
  FIRMWARE_POPUP_IDS,
  LOADING_SCREEN_ID,
  ACTIVE_SCREEN_ID,
  type GuiConfig,
} from "./gui.ts";
import { allElements, parseXml } from "./xml-lite.ts";
import { createBrainRouter } from "./brain-http.ts";
import { diffSkeletons, renderStockGuiDataDoc, renderStockGuiDoc, skeletonOf, stockTemplatesAvailable } from "./gui-reference.ts";
import type { NeeoLinkCommand } from "./coap-handlers.ts";

const get = (path: string, headers: Record<string, string> = {}) => new Request(`http://brain.test:3000${path}`, { headers });
const V = { tr2version: "9.9.9", brainHostname: "neeo-test" };
const base = { brainId: "NEEO-f0174939", localIp: "198.51.100.9", log: () => {} };

/** Every short id the document triggers (TriggerAction in any attribute). */
function triggeredIds(xml: string): string[] {
  const ids: string[] = [];
  for (const el of allElements(parseXml(xml))) {
    for (const v of Object.values(el.attrs)) for (const m of v.matchAll(/TriggerAction\('([^']*)'\)/g)) ids.push(m[1]!);
  }
  return ids;
}

describe("xml-lite (the parser used by these tests)", () => {
  test("parses, decodes entities and rejects malformed input", () => {
    const e = parseXml(`<a x="1 &amp; &#39;2&#39; &lt;"><b/>t&gt;</a>`);
    expect(e.attrs.x).toBe("1 & '2' <");
    expect(e.text).toBe("t>");
    for (const bad of [`<a x="<"/>`, `<a x="&"/>`, `<a>&nope;</a>`, `<a><b></a>`, `<a/><b/>`, `<a x="1" x="2"/>`, `<a>`, `text<a/>`, `<a x=1/>`]) {
      expect(() => parseXml(bad)).toThrow();
    }
  });
});

describe("generated gui_xml structure", () => {
  const cfg = defaultGuiConfig();
  const xml = buildGuiXml(cfg);
  const doc = parseXml(xml);
  const top = (n: string) => doc.children.filter((c) => c.name === n);

  test("root is <doc> with the documented top-level elements in order", () => {
    expect(doc.name).toBe("doc");
    const names = doc.children.map((c) => c.name);
    expect(names.slice(0, 5)).toEqual(["keypadMapping", "header", "guiConfig", "appConfig", "font-styles"]);
    expect(names.filter((n) => n === "screen").length).toBe(cfg.screens.length + 2); // + settings, loading
    expect(top("popupStyle")[0]!.attrs.id).toBe("PowerOffConfirm");
  });

  test("appConfig carries projectId, powerSaveTimeout (default 30) and neeolink", () => {
    const [app] = top("appConfig");
    expect(Object.keys(app!.attrs).sort()).toEqual(["neeolink", "powerSaveTimeout", "projectId"]);
    expect(app!.attrs.projectId).toMatch(/^[0-9]{13}$/);
    expect(app!.attrs.powerSaveTimeout).toBe("30");
    expect(app!.attrs.neeolink).toBe("false");
    const custom = parseXml(buildGuiXml({ ...cfg, projectId: "42", powerSaveTimeout: 300, neeolink: true })).children.find((c) => c.name === "appConfig")!;
    expect(custom.attrs).toEqual({ projectId: "42", powerSaveTimeout: "300", neeolink: "true" });
  });

  test("keypadMapping defines all 14 keys, guiConfig.startScreenId and fonts resolve", () => {
    expect(top("keypadMapping")[0]!.children.map((k) => k.attrs.id)).toEqual([...HARDWARE_KEYS]);
    const start = top("guiConfig")[0]!.attrs.startScreenId!;
    expect(top("screen").map((s) => s.attrs.id)).toContain(start);
    const fonts = new Set(top("font-styles")[0]!.children.map((f) => f.attrs.name));
    for (const el of allElements(doc)) if (el.attrs.font) expect(fonts.has(el.attrs.font)).toBe(true);
  });

  test("screen ids are unique and every ChangeScreen target exists", () => {
    const ids = top("screen").map((s) => s.attrs.id!);
    expect(new Set(ids).size).toBe(ids.length);
    for (const el of allElements(doc)) {
      for (const v of Object.values(el.attrs)) for (const m of v.matchAll(/ChangeScreen\('([^']*)'/g)) expect(ids).toContain(m[1]!);
    }
  });

  test("every TriggerAction id exists in the short-URL table, and the router resolves it", async () => {
    const table = shortUrlsFromConfig(cfg);
    const ids = triggeredIds(xml);
    expect(ids.length).toBeGreaterThanOrEqual(7); // 4 buttons + 3 keys
    for (const id of ids) expect(table.get(id)).toBeDefined();
    expect([...new Set(ids)].sort()).toEqual(usedActionIds(cfg).sort());

    const seen: NeeoLinkCommand[] = [];
    const r = createBrainRouter({ ...base, hasUpstream: false, shortUrls: table, onCommand: (c) => void seen.push(c) });
    await r(get(`/shorturl/${ids[0]}`));
    expect(seen[0]).toMatchObject({ shortUrl: ids[0], expanded: true });
  });

  test("hardware key overrides: defaults, global keys and per-screen keys", () => {
    const c: GuiConfig = {
      ...defaultGuiConfig(),
      keys: { OK: { onPress: "ha-mute" }, VOLUP: { onPress: "ha-vol-up" } },
    };
    const screen = parseXml(buildGuiXml(c)).children.find((s) => s.name === "screen" && s.attrs.id === "0")!;
    const keys = Object.fromEntries(screen.children.filter((k) => k.name === "key").map((k) => [k.attrs.id, k.attrs]));
    expect(keys.HOME).toMatchObject({ onPress: "ChangeScreen('0',-1)" }); // start screen is "0" in the XML
    expect(keys.POWER).toMatchObject({ onLongPress: "ShowPopup('PowerOffConfirm')" });
    expect(keys.MENU).toMatchObject({ onPress: "ChangeScreen('settings',1)" });
    expect(keys.OK).toMatchObject({ onPress: "TriggerAction('ha-mute')" });
    expect(keys.VOLUP).toMatchObject({ onPress: "TriggerAction('ha-vol-up')" }); // screen key wins over global
    expect(keys.MUTE).toMatchObject({ onPress: "TriggerAction('ha-mute')" });
  });

  test("several screens get pagination and swipe navigation", () => {
    const c: GuiConfig = {
      screens: [{ id: "a", elements: [] }, { id: "b", elements: [] }, { id: "c", elements: [] }],
      actions: {},
      settingsScreen: false,
    };
    const screens = parseXml(buildGuiXml(c)).children.filter((s) => s.name === "screen" && s.attrs.id !== LOADING_SCREEN_ID);
    expect(screens.map((s) => s.attrs.collection)).toEqual(["1/3", "2/3", "3/3"]);
    expect(screens[0]!.attrs.onSlideToRight).toBeUndefined();
    expect(screens[0]!.attrs.id).toBe("0"); // "a" is the start screen
    expect(screens[0]!.attrs.onSlideToLeft).toBe("ChangeScreen('b',1)");
    expect(screens[1]!.attrs).toMatchObject({ onSlideToLeft: "ChangeScreen('c',1)", onSlideToRight: "ChangeScreen('0',-1)" });
    expect(screens.length).toBe(3); // no settings screen
  });
});

describe("rules the remote enforces (found against a stock gui_xml)", () => {
  const multi: GuiConfig = {
    screens: [
      { id: "home", elements: [{ type: "button", text: "go", onClick: { screen: "other" } }, { type: "button", text: "again", onClick: { screen: "home" } }] },
      { id: "other", elements: [{ type: "button", text: "back", onClick: { screen: "home", direction: -1 } }] },
    ],
    actions: {},
  };
  const refs = (xml: string) => allElements(parseXml(xml)).flatMap((el) => Object.values(el.attrs).flatMap((v) => [...v.matchAll(/ChangeScreen\('([^']*)'/g)].map((m) => m[1]!)));

  test("the start screen has id 0 and every reference to it uses 0", () => {
    const xml = buildGuiXml(multi);
    const doc = parseXml(xml);
    expect(START_SCREEN_XML_ID).toBe("0");
    expect(doc.children.find((c) => c.name === "guiConfig")!.attrs.startScreenId).toBe("0");
    const ids = doc.children.filter((c) => c.name === "screen").map((s) => s.attrs.id);
    expect(ids).toContain("0");
    expect(ids).toContain("other");
    expect(ids).not.toContain("home");
    expect(xml).not.toContain("'home'");
    expect(xml).not.toContain('"home"');
    const r = refs(xml);
    expect(r).toContain("0");
    expect(r).toContain("other");
    expect(r).not.toContain("home");
  });

  test("a non-first startScreen is mapped too, the first screen keeps its id", () => {
    const xml = buildGuiXml({ ...multi, startScreen: "other" });
    const doc = parseXml(xml);
    expect(doc.children.find((c) => c.name === "guiConfig")!.attrs.startScreenId).toBe("0");
    const ids = doc.children.filter((c) => c.name === "screen").map((s) => s.attrs.id);
    expect(ids).toContain("home");
    expect(ids).not.toContain("other");
    expect(refs(xml)).not.toContain("other");
    // settings BACK goes to the start screen
    expect(doc.children.find((c) => c.name === "screen" && c.attrs.id === "settings")!.children.find((c) => c.attrs.id === "BACK")!.attrs.onPress).toBe("ChangeScreen('0',-1)");
  });

  test("a start screen configured as 0 is fine; another screen named 0 or active is rejected", () => {
    expect(() => buildGuiXml({ screens: [{ id: "0", elements: [] }], actions: {} })).not.toThrow();
    expect(() => buildGuiXml({ screens: [{ id: "a", elements: [] }, { id: "0", elements: [] }], actions: {} })).toThrow(/reserved/);
    expect(() => buildGuiXml({ screens: [{ id: "a", elements: [] }, { id: "active", elements: [] }], actions: {} })).toThrow(/reserved/);
    expect(() => buildGuiXml({ screens: [{ id: "active", elements: [] }], actions: {} })).toThrow(/reserved/);
  });

  test("the start screen holds the empty nested screen 'active'", () => {
    const start = parseXml(buildGuiXml(multi)).children.find((c) => c.name === "screen" && c.attrs.id === "0")!;
    const nested = start.children.filter((c) => c.name === "screen");
    expect(nested).toHaveLength(1);
    expect(nested[0]!.attrs).toEqual({ id: ACTIVE_SCREEN_ID, type: "Custom", x: "0", y: "0", width: "480", height: "250", layer: "1" });
    expect(nested[0]!.children).toHaveLength(0);
  });

  test("firmware-named popups and the loading screen exist exactly once", () => {
    const doc = parseXml(buildGuiXml(multi));
    const count = (name: string, id: string) => doc.children.filter((c) => c.name === name && c.attrs.id === id).length;
    for (const id of FIRMWARE_POPUP_IDS) expect(count("popupStyle", id)).toBe(1);
    expect(count("screen", LOADING_SCREEN_ID)).toBe(1);
    const loading = doc.children.find((c) => c.name === "screen" && c.attrs.id === LOADING_SCREEN_ID)!;
    expect(loading.children.filter((c) => c.name === "loader" && c.attrs.id === "loadingProgress")).toHaveLength(1);
  });
});

describe("escaping and validation", () => {
  const nasty = `<b>"Tom" & 'Jerry'</b> > </doc>`;

  test("escapeXml covers < > & \" '", () => {
    expect(escapeXml(`<>&"'`)).toBe("&lt;&gt;&amp;&quot;&#39;");
    expect(escapeXml("a\u0000b\tc\nd")).toBe("ab c d");
  });

  test("special characters in text survive a round trip and never produce raw markup", () => {
    const c: GuiConfig = {
      screens: [{ id: "s", title: nasty, elements: [{ type: "textView", text: nasty }, { type: "button", text: nasty, onClick: "x" }] }],
      actions: { x: "t" },
    };
    const xml = buildGuiXml(c);
    const doc = parseXml(xml); // throws on raw < or & inside attributes
    const texts = allElements(doc).filter((e) => e.name === "textView" || (e.name === "button" && e.attrs.text)).map((e) => e.attrs.text);
    expect(texts).toContain(nasty);
    expect(xml).not.toContain(`"Tom"`);
    expect(xml).toContain("&lt;b&gt;&quot;Tom&quot; &amp; &#39;Jerry&#39;&lt;/b&gt;");
    expect(allElements(doc).filter((e) => e.name === "doc")).toHaveLength(1);
  });

  test("transliterated typographic quotes are escaped as well", () => {
    const xml = buildGuiXml({ screens: [{ id: "s", title: "“quoted” ’n’", elements: [] }], actions: {} });
    expect(xml).toContain("&quot;quoted&quot; &#39;n&#39;");
    parseXml(xml);
  });

  test("ids that could break out of an action expression are rejected", () => {
    const mk = (id: string, action = "x"): GuiConfig => ({ screens: [{ id, elements: [{ type: "button", text: "b", onClick: action }] }], actions: { [action]: "t" } });
    for (const id of [`a'b`, `a"b`, "a b", "a;b", "a)b", "", "a&b", "x".repeat(65)]) expect(() => buildGuiXml(mk(id))).toThrow(GuiConfigError);
    for (const a of [`x')TriggerAction('y`, `x"`, "a b"]) expect(() => buildGuiXml(mk("s", a))).toThrow(GuiConfigError);
  });

  test("validation errors", () => {
    const ok = defaultGuiConfig();
    const bad = (patch: Partial<GuiConfig>, re: RegExp) => expect(() => validateGuiConfig({ ...ok, ...patch })).toThrow(re);
    bad({ screens: [] }, /at least one screen/);
    bad({ actions: {} }, /used but not defined/);
    bad({ projectId: "12a" }, /projectId/);
    bad({ powerSaveTimeout: 0 }, /powerSaveTimeout/);
    bad({ startScreen: "nope" }, /startScreen/);
    bad({ screens: [{ id: "a", elements: [] }, { id: "a", elements: [] }] , actions: {} }, /duplicate/);
    bad({ screens: [{ id: "settings", elements: [] }], actions: {} }, /reserved/);
    bad({ screens: [{ id: "a", elements: [] }, { id: "0", elements: [] }], actions: {} }, /reserved/);
    bad({ screens: [{ id: "a", elements: [] }, { id: "active", elements: [] }], actions: {} }, /reserved/);
    bad({ screens: [{ id: "loading", elements: [] }], actions: {} }, /reserved/);
    bad({ screens: [{ id: "a", elements: [{ type: "button", text: "x", onClick: { screen: "zzz" } }] }], actions: {} }, /unknown screen/);
    bad({ screens: [{ id: "a", elements: [], keys: { BOGUS: {} } as never }], actions: {} }, /unknown hardware key/);
    bad({ screens: [{ id: "a", columns: 9, elements: [] }], actions: {} }, /columns/);
    bad({ tr2version: "0.53.8<" }, /tr2version/);
  });

  test("a screen that does not fit is an error", () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ type: "button" as const, text: `b${i}`, onClick: "x" }));
    expect(() => buildGuiXml({ screens: [{ id: "s", columns: 1, elements: many }], actions: { x: "t" } })).toThrow(/does not fit/);
    expect(() => buildGuiXml({ screens: [{ id: "s", columns: 3, elements: many }], actions: { x: "t" } })).not.toThrow();
  });

  test("loadGuiConfig reads and validates a JSON file", () => {
    const dir = mkdtempSync(join(tmpdir(), "guicfg-"));
    writeFileSync(join(dir, "ok.json"), JSON.stringify(defaultGuiConfig()));
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ screens: [], actions: {} }));
    expect(loadGuiConfig(join(dir, "ok.json")).screens).toHaveLength(1);
    expect(() => loadGuiConfig(join(dir, "bad.json"))).toThrow(GuiConfigError);
  });
});

describe("byte format", () => {
  const cfg = defaultGuiConfig();

  test("ASCII only, no BOM, no XML declaration, no whitespace between tags, within the CoAP limit", () => {
    const withUmlauts: GuiConfig = { ...cfg, screens: [{ id: "s", title: "Küche – Bäder €", elements: [] }] };
    for (const xml of [buildGuiXml(cfg), buildGuiXml(withUmlauts), buildGuiDataXml({ ...cfg, ...V })]) {
      expect(/^[\x20-\x7e]*$/.test(xml)).toBe(true); // printable ASCII only (also: no newline, no tab)
      expect(xml.startsWith("<?xml")).toBe(false);
      expect(/>\s+</.test(xml)).toBe(false);
      expect(new TextEncoder().encode(xml).length).toBeLessThanOrEqual(65535);
      parseXml(xml);
    }
    expect(buildGuiXml(withUmlauts)).toContain('text="Kueche - Baeder EUR"');
    expect(buildGuiXml(cfg).startsWith("<doc><keypadMapping>")).toBe(true);
    expect(buildGuiXml(cfg).endsWith("</doc>")).toBe(true);
  });

  test("deterministic, and projectId follows the content", () => {
    expect(buildGuiXml(cfg)).toBe(buildGuiXml(defaultGuiConfig()));
    const changed = { ...defaultGuiConfig(), powerSaveTimeout: 300 };
    expect(resolveProjectId(changed)).not.toBe(resolveProjectId(cfg));
    expect(resolveProjectId({ ...cfg, projectId: "7" })).toBe("7");
  });

  test("guidata_xml: <update><version/><screenContent id=active/></update>, projectId equals gui_xml's, tr2version and brainHostname are required, never guessed", () => {
    const data = parseXml(buildGuiDataXml({ ...cfg, tr2version: "0.53.8" }, { brainHostname: "NEEO-F0174939" }));
    expect(data.name).toBe("update");
    expect(data.children.map((c) => c.name)).toEqual(["version", "screenContent"]);
    const sc = data.children.filter((c) => c.name === "screenContent");
    expect(sc.length).toBe(1);
    expect(sc[0]!.attrs).toEqual({ id: "active" });
    expect(sc[0]!.children).toEqual([]);
    expect(buildGuiDataXml({ ...cfg, tr2version: "0.53.8", brainHostname: "neeo-x" })).toContain('</version><screenContent id="active"></screenContent></update>');
    const gui = parseXml(buildGuiXml(cfg)).children.find((c) => c.name === "appConfig")!;
    expect(data.children[0]!.attrs).toEqual({ tr2version: "0.53.8", projectId: gui.attrs.projectId!, brainHostname: "neeo-f0174939" });
    expect(parseXml(buildGuiDataXml({ ...cfg, tr2version: "0.54.0", brainHostname: "neeo-x" })).children[0]!.attrs.tr2version).toBe("0.54.0");
    expect(tr2VersionFromManifest("<fw xv=\"1\"><v>0.53.8</v><f>/x</f></fw>")).toBe("0.53.8");
    expect(() => buildGuiDataXml({ ...cfg, brainHostname: "neeo-x" })).toThrow(/tr2version/);
    expect(() => buildGuiDataXml({ ...cfg, tr2version: "1.0.0" })).toThrow(/brainHostname/);
  });

  test("resolveTr2Version: config value or neeo.xml <v>, never a default", () => {
    const dir = mkdtempSync(join(tmpdir(), "tr2v-"));
    expect(() => resolveTr2Version(cfg, undefined)).toThrow(/no tr2version/); // dir unset
    expect(() => resolveTr2Version(cfg, dir)).toThrow(/cannot read/); // neeo.xml missing
    writeFileSync(join(dir, "neeo.xml"), "<fw><f>/x</f></fw>");
    expect(() => resolveTr2Version(cfg, dir)).toThrow(/no usable <v>/); // unparsable
    writeFileSync(join(dir, "neeo.xml"), "<fw><v>a b<c</v></fw>");
    expect(() => resolveTr2Version(cfg, dir)).toThrow(/no usable <v>/);
    writeFileSync(join(dir, "neeo.xml"), `<fw xv="1"><v>0.53.8</v><f>/x</f></fw>`);
    expect(resolveTr2Version(cfg, dir)).toBe("0.53.8");
    expect(resolveTr2Version({ ...cfg, tr2version: "1.2.3" }, undefined)).toBe("1.2.3"); // explicit config, no dir needed
    expect(resolveTr2Version({ ...cfg, tr2version: "1.2.3" }, dir)).toBe("1.2.3");
  });

  test("mixed captured/generated documents are an error", () => {
    expect(() => assertNotMixed("a.xml", undefined)).toThrow(/only one/);
    expect(() => assertNotMixed(undefined, "b.xml")).toThrow(/only one/);
    expect(() => assertNotMixed("a.xml", "b.xml")).not.toThrow();
    expect(() => assertNotMixed(undefined, undefined)).not.toThrow();
  });

  test("gui_xml over 65535 bytes is rejected with a clear error", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ({ type: "button" as const, text: `Button number ${i}`, onClick: "x" }));
    const screens = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `s${i}`, elements: ten }));
    const ok = buildGuiXml({ screens: screens(10), actions: { x: "t" } });
    expect(ok.length).toBeLessThanOrEqual(MAX_GUI_XML_BYTES);
    expect(() => buildGuiXml({ screens: screens(60), actions: { x: "t" } })).toThrow(/over the 65535 byte limit/);
  });

  test("font-styles carry the functional values from our own table", () => {
    const fonts = parseXml(buildGuiXml(cfg)).children.find((c) => c.name === "font-styles")!.children;
    expect(fonts.map((f) => [f.attrs.name, f.attrs.file, f.attrs.size])).toContainEqual(["normal", "fontbold.ttf", "23"]);
    expect(fonts).toHaveLength(8); // 6 for config screens + the icon fonts symbol/smallsymbol the firmware uses
  });

  test("served as text/xml, plain or gzip; gunzip gives back the identical bytes", async () => {
    const r = createBrainRouter({ ...base, hasUpstream: false, generated: { guiXml: () => buildGuiXml(cfg), guidataXml: () => buildGuiDataXml({ ...cfg, ...V }) } });
    const plain = (await r(get("/projects/home/tr2/gui_xml?serial=1")))!;
    expect(plain.status).toBe(200);
    expect(plain.headers.get("content-type")).toBe("text/xml");
    expect(plain.headers.get("content-encoding")).toBeNull();
    expect(await plain.text()).toBe(buildGuiXml(cfg));
    const gz = (await r(get("/projects/home/tr2/gui_xml", { "accept-encoding": "gzip" })))!;
    expect(gz.headers.get("content-encoding")).toBe("gzip");
    expect(new TextDecoder().decode(Bun.gunzipSync(new Uint8Array(await gz.arrayBuffer())))).toBe(buildGuiXml(cfg));
    expect(await (await r(get("/projects/home/tr2/guidata_xml")))!.text()).toBe(buildGuiDataXml({ ...cfg, ...V }));
  });
});

describe("precedence in the router", () => {
  const generated = { guiXml: () => "<doc>generated</doc>", guidataXml: () => "<update>generated</update>" };

  test("a captured file wins per document, generated fills the rest, generated beats the upstream proxy", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prec-"));
    writeFileSync(join(dir, "gui.xml"), "<doc>captured</doc>");
    const r = createBrainRouter({ ...base, hasUpstream: true, guiXmlFile: join(dir, "gui.xml"), generated });
    expect(await (await r(get("/projects/home/tr2/gui_xml")))!.text()).toBe("<doc>captured</doc>");
    expect(await (await r(get("/projects/home/tr2/guidata_xml")))!.text()).toBe("<update>generated</update>");
    expect(await createBrainRouter({ ...base, hasUpstream: true, guiXmlFile: join(dir, "missing.xml"), generated })(get("/projects/home/tr2/gui_xml")).then((x) => x!.text())).toBe("<doc>generated</doc>");
  });

  test("without a file or a generator the router leaves the path to the proxy or the 404", async () => {
    for (const hasUpstream of [true, false]) {
      expect(await createBrainRouter({ ...base, hasUpstream })(get("/projects/home/tr2/gui_xml"))).toBeUndefined();
    }
  });
});

// Structural comparison with the stock Brain's gui templates. Runs only when the proprietary
// reference is on this machine (re/ is gitignored); the differences are printed, not hidden.
describe("structure vs. the stock gui_xml", () => {
  const available = stockTemplatesAvailable();
  test.skipIf(!available)("top-level elements and appConfig match; differences are listed", () => {
    const ours = skeletonOf(parseXml(buildGuiXml(defaultGuiConfig())));
    const stock = skeletonOf(renderStockGuiDoc());
    const diffs = diffSkeletons(ours, stock);
    console.log(`gui_xml structure differences vs stock (${diffs.length}):\n  ${diffs.join("\n  ")}`);

    expect(ours.root).toBe(stock.root);
    // nothing top-level that stock does not have, and the always-present blocks all exist
    for (const name of ours.top.keys()) expect(stock.top.has(name)).toBe(true);
    for (const name of ["keypadMapping", "header", "guiConfig", "appConfig", "font-styles", "popupStyle", "screen"]) expect(ours.top.has(name)).toBe(true);
    // the attributes the remote reads from appConfig are exactly the stock set
    expect([...ours.top.get("appConfig")!].sort()).toEqual([...stock.top.get("appConfig")!].sort());
    // guiConfig: everything stock always sets (the optional logging/gradient ones aside)
    const optional = new Set(["logUserAction", "logToUart", "backgroundGradientColorTop", "backgroundGradientColorBottom"]);
    for (const a of stock.top.get("guiConfig")!) if (!optional.has(a)) expect(ours.top.get("guiConfig")!.has(a)).toBe(true);
    // we never use an attribute name the stock documents do not use
    for (const [name, attrs] of ours.all) for (const a of attrs) expect(stock.all.get(name)?.has(a) ?? false).toBe(true);
    // the same keys in keypadMapping
    expect(ours.all.get("key")).toEqual(stock.all.get("key"));
  });

  test.skipIf(!available)("guidata_xml: <update><version/></update> with the stock attributes", () => {
    const ours = skeletonOf(parseXml(buildGuiDataXml({ ...defaultGuiConfig(), ...V })));
    const stock = skeletonOf(renderStockGuiDataDoc());
    const diffs = diffSkeletons(ours, stock);
    console.log(`guidata_xml structure differences vs stock (${diffs.length}):\n  ${diffs.join("\n  ")}`);
    expect(ours.root).toBe("update");
    expect([...ours.top.get("version")!].sort()).toEqual([...stock.top.get("version")!].sort());
  });
});

describe("sequences in the config", () => {
  const base = (sequences?: unknown, target = "seq/tv"): GuiConfig =>
    ({
      screens: [{ id: "s", title: "S", elements: [{ type: "button", text: "TV", onClick: "go" }] }],
      actions: { go: target },
      ...(sequences === undefined ? {} : { sequences }),
    }) as GuiConfig;
  const ok = ["ir/TV/POWER%20ON", "wait/5000", "ir/AV%20Receiver/INPUT"];

  test("a valid sequence is accepted, and configs without sequences stay valid", () => {
    expect(() => validateGuiConfig(base({ tv: ok }))).not.toThrow();
    expect(() => validateGuiConfig(base(undefined, "ir/D/C"))).not.toThrow();
    expect(() => validateGuiConfig(base({ tv: ok }, "ir/D/C"))).not.toThrow();
    expect(() => validateGuiConfig(base({ "a_B-1": ["wait/1"], tv: ok }))).not.toThrow();
  });

  test("an action referencing an unknown sequence is an error", () => {
    expect(() => validateGuiConfig(base(undefined))).toThrow(/unknown sequence "tv"/);
    expect(() => validateGuiConfig(base({ other: ok }))).toThrow(/unknown sequence "tv"/);
    expect(() => validateGuiConfig(base({ tv: ok }, "seq/tv/x"))).toThrow(/unknown sequence/);
  });

  test("malformed steps give a clear error naming sequence and step", () => {
    expect(() => validateGuiConfig(base({ tv: ["ir/TV"] }))).toThrow(/sequence "tv": step 1.*ir\/<device>\/<command>/);
    expect(() => validateGuiConfig(base({ tv: [...ok, "ir/%E0%A4%A/X"] }))).toThrow(/step 4/);
    expect(() => validateGuiConfig(base({ tv: ["press/TV"] }))).toThrow(/expected ir/);
    expect(() => validateGuiConfig(base({ tv: [5] }))).toThrow(/must be a string/);
    expect(() => validateGuiConfig(base({ tv: "ir/TV/X" }))).toThrow(/needs 1\.\.32 steps/);
  });

  test("wait must be an integer 1..30000", () => {
    for (const w of ["wait/0", "wait/30001", "wait/-5", "wait/1.5", "wait/abc", "wait/", "wait/1e3"]) {
      expect(() => validateGuiConfig(base({ tv: [w] }))).toThrow(/wait needs an integer 1\.\.30000/);
    }
    expect(() => validateGuiConfig(base({ tv: ["wait/1", "wait/30000"] }))).not.toThrow();
  });

  test("1..32 steps and valid names", () => {
    expect(() => validateGuiConfig(base({ tv: [] }))).toThrow(/1\.\.32 steps/);
    expect(() => validateGuiConfig(base({ tv: Array(33).fill("wait/1") }))).toThrow(/1\.\.32 steps/);
    expect(() => validateGuiConfig(base({ tv: Array(32).fill("wait/1") }))).not.toThrow();
    expect(() => validateGuiConfig(base({ "bad name": ok }, "ir/D/C"))).toThrow(/sequence name/);
    expect(() => validateGuiConfig(base({ ["x".repeat(41)]: ok }, "ir/D/C"))).toThrow(/sequence name/);
    expect(() => validateGuiConfig(base([ok] as unknown))).toThrow(/must be an object/);
  });

  test("loadGuiConfig keeps sequences and rejects a bad one", () => {
    const dir = mkdtempSync(join(tmpdir(), "guicfg-seq-"));
    writeFileSync(join(dir, "ok.json"), JSON.stringify(base({ tv: ok })));
    writeFileSync(join(dir, "bad.json"), JSON.stringify(base({ tv: ["wait/0"] })));
    expect(loadGuiConfig(join(dir, "ok.json")).sequences).toEqual({ tv: ok });
    expect(() => loadGuiConfig(join(dir, "bad.json"))).toThrow(GuiConfigError);
  });
});
