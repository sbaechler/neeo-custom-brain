import { describe, expect, test } from "bun:test";
import { CODE } from "./coap.ts";
import { ShortUrlTable, createCoapHandler, type NeeoLinkCommand } from "./coap-handlers.ts";
import { dispatchCommand, commandResponse } from "./commands.ts";
import { createIrCommandHook, MAX_PENDING_PER_TARGET } from "./ir-actions.ts";
import type { HandlerResult } from "./coap-bridge.ts";
import { validateGuiConfig, shortUrlsFromConfig, type GuiConfig } from "./gui.ts";
import type { TriggerResult } from "./ir.ts";

const cmd = (target: string, wantsAnswer = true): NeeoLinkCommand => ({
  peer: { addr: "198.51.100.1", port: 1 }, shortUrl: "k", target, query: [], wantsAnswer, method: "GET", expanded: true,
});

function fake(handler: (d: string, c: string) => Promise<TriggerResult> | TriggerResult = (device, command) => ({ device, command, ok: true })) {
  const calls: Array<[string, string]> = [];
  const logs: string[] = [];
  const service = { trigger: async (d: string, c: string) => (calls.push([d, c]), handler(d, c)) };
  return { calls, logs, hook: createIrCommandHook(service, (l) => logs.push(l)) };
}

describe("createIrCommandHook", () => {
  test("drops background presses of one target beyond the pending cap, not other targets", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fake(async (device, command) => (await gate, { device, command, ok: true }));
    for (let i = 0; i < MAX_PENDING_PER_TARGET + 3; i++) expect(await f.hook(cmd("ir/D/UP", false))).toEqual({ code: CODE.CHANGED });
    await f.hook(cmd("ir/D/DOWN", false));
    await Promise.resolve();
    expect(f.calls.filter(([, c]) => c === "UP")).toHaveLength(MAX_PENDING_PER_TARGET);
    expect(f.calls.filter(([, c]) => c === "DOWN")).toHaveLength(1);
    expect(f.logs.filter((l) => l.includes("dropped"))).toHaveLength(3);
    release();
    await new Promise((r) => setTimeout(r, 0));
    await f.hook(cmd("ir/D/UP", false));
    await Promise.resolve();
    expect(f.calls.filter(([, c]) => c === "UP")).toHaveLength(MAX_PENDING_PER_TARGET + 1);
  });

  test("triggers the decoded device and command and answers 2.04", async () => {
    const f = fake();
    expect(await f.hook(cmd("ir/AV%20Receiver/VOLUME%20UP"))).toEqual({ code: CODE.CHANGED });
    expect(f.calls).toEqual([["AV Receiver", "VOLUME UP"]]);
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toContain("AV Receiver");
    expect(f.logs[0]).toContain("ok");
  });

  test("decodes each segment separately (%2F stays inside a segment)", async () => {
    const f = fake();
    await f.hook(cmd("ir/A%2FB/C%26D%20E"));
    expect(f.calls).toEqual([["A/B", "C&D E"]]);
  });

  test("non-ir targets fall through", async () => {
    const f = fake();
    expect(await f.hook(cmd("ha/light/on"))).toBeUndefined();
    expect(await f.hook(cmd("irx/a/b"))).toBeUndefined();
    expect(await f.hook(cmd("shorturl/9"))).toBeUndefined();
    expect(f.calls).toEqual([]);
  });

  test("unknown device or command, bad encoding or shape -> 4.04", async () => {
    const f = fake((device, command) => ({ error: command === "NOPE" ? "unknown-command" : "unknown-device", device, command }));
    expect(await f.hook(cmd("ir/Nope/X"))).toEqual({ code: CODE.NOT_FOUND });
    expect(await f.hook(cmd("ir/Dev/NOPE"))).toEqual({ code: CODE.NOT_FOUND });
    const n = f.calls.length;
    expect(await f.hook(cmd("ir/%E0%A4%A/X"))).toEqual({ code: CODE.NOT_FOUND });
    expect(await f.hook(cmd("ir/onlydevice"))).toEqual({ code: CODE.NOT_FOUND });
    expect(await f.hook(cmd("ir/a/b/c"))).toEqual({ code: CODE.NOT_FOUND });
    expect(f.calls.length).toBe(n);
    expect(f.logs).toHaveLength(5);
  });

  test("wantsAnswer waits for the trigger and maps chip failure to 5.02", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fake(async (device, command) => (await gate, { device, command, ok: false, failed: { step: 0, code: 0, status: 503, attempts: 3 } }));
    let done = false;
    const p = Promise.resolve(f.hook(cmd("ir/D/C", true))).then((r: HandlerResult | undefined) => ((done = true), r));
    await Promise.resolve();
    expect(done).toBe(false);
    release();
    expect(await p).toEqual({ code: CODE.BAD_GATEWAY });
    expect(f.logs[0]).toContain("fail");
    expect(f.logs[0]).toContain("attempts=3");
  });

  test("a throwing service gives 5.02 when waiting", async () => {
    const f = fake(() => { throw new Error("boom"); });
    expect(await f.hook(cmd("ir/D/C"))).toEqual({ code: CODE.BAD_GATEWAY });
    expect(f.logs[0]).toContain("boom");
  });

  test("without wantsAnswer returns 2.04 at once; a later failure is only logged", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const f = fake(async () => { await gate; throw new Error("late failure"); });
    const r = await f.hook(cmd("ir/D/C", false));
    expect(r).toEqual({ code: CODE.CHANGED });
    expect(f.calls).toEqual([["D", "C"]]);
    expect(f.logs).toEqual([]);
    release();
    await new Promise((res) => setTimeout(res, 10));
    expect(f.logs).toHaveLength(1);
    expect(f.logs[0]).toContain("late failure");
  });
});

describe("integration with short URLs", () => {
  const table = () => new ShortUrlTable({ vu: "ir/AV%20Receiver/VOLUME%20UP" });

  test("CoAP handler: a short id resolves to the ir target and reaches the hook", async () => {
    const f = fake();
    const h = createCoapHandler({
      shortUrls: table(), hosts: {}, onCommand: f.hook,
      fetchFn: async () => { throw new Error("must not forward"); },
    });
    const res = await h({ peer: { addr: "198.51.100.1", port: 1 }, method: "0.01", path: "vu", query: ["a"], wantsAnswer: true, message: { payload: new Uint8Array() } as never });
    expect(res.code).toBe(CODE.CHANGED);
    expect(f.calls).toEqual([["AV Receiver", "VOLUME UP"]]);
  });

  test("Wi-Fi path: dispatchCommand + HTTP mapping gives an empty 200; unknown gives 404", async () => {
    const f = fake((device, command) => (command === "X" ? { error: "unknown-command", device, command } : { device, command, ok: true }));
    const shortUrls = new ShortUrlTable({ vu: "ir/AV%20Receiver/VOLUME%20UP", bad: "ir/AV%20Receiver/X" });
    const deps = { shortUrls, onCommand: f.hook, log: () => {} };
    const ok = commandResponse(await dispatchCommand(deps, { id: "vu", query: [] }, { addr: "198.51.100.1", port: 1 }, "http"));
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("");
    const nf = commandResponse(await dispatchCommand(deps, { id: "bad", query: [] }, { addr: "198.51.100.1", port: 1 }, "http"));
    expect(nf.status).toBe(404);
    expect(f.calls[0]).toEqual(["AV Receiver", "VOLUME UP"]);
  });
});

describe("gui config", () => {
  test("accepts url-encoded ir targets and puts them in the short-URL table", () => {
    const cfg: GuiConfig = {
      screens: [{ id: "home", title: "Home", elements: [{ type: "button", text: "Louder", onClick: "denon-vol-up" }] }],
      keys: { VOLUP: { onPress: "denon-vol-up" } },
      actions: { "denon-vol-up": "ir/AV%20Receiver/VOLUME%20UP" },
      tr2version: "9.9.9",
    } as GuiConfig;
    expect(() => validateGuiConfig(cfg)).not.toThrow();
    expect(shortUrlsFromConfig(cfg).get("denon-vol-up")).toBe("ir/AV%20Receiver/VOLUME%20UP");
  });
});
