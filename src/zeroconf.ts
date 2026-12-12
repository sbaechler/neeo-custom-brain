// zero_conf_xml: the pairing answer a remote gets over 6LoWPAN (docs/HARDWARE.md §3.1).
// It carries the Wi-Fi credentials, the gui_xml/guidata_xml paths and the Brain's IPv4.
// The stock cp6 renders it from zeroconf.tpl.xml with mustache, which HTML-escapes every
// value (including "/" as "&#x2F;"); renderZeroconf reproduces that byte for byte.
import { readFileSync } from "fs";
import { CODE } from "./coap.ts";
import type { RequestHandler } from "./coap-bridge.ts";

export const ZEROCONF_PATH = "projects/home/tr2/zero_conf_xml";

export interface ZeroconfConfig {
  ssid: string;
  password: string;
  /** IPv4 the remote uses for HTTP :3000 and UDP :3201 (`<b>`). */
  brainIpv4: string;
  /** Wi-Fi region, "EU" or "US" (`<r>`). */
  region?: string;
  guiPath?: string;
  dataPath?: string;
}

const ESCAPES: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
  "/": "&#x2F;",
  "`": "&#x60;",
  "=": "&#x3D;",
};

/** mustache.js escapeHtml. */
export function mustacheEscape(s: string): string {
  return s.replace(/[&<>"'`=/]/g, (c) => ESCAPES[c]!);
}

export function renderZeroconf(cfg: ZeroconfConfig): string {
  const e = mustacheEscape;
  return (
    `<c><w><s>${e(cfg.ssid)}</s><p>${e(cfg.password)}</p></w>` +
    `<x>${e(cfg.guiPath ?? "projects/home/tr2/gui_xml")}</x>` +
    `<d>${e(cfg.dataPath ?? "projects/home/tr2/guidata_xml")}</d>` +
    `<b>${e(cfg.brainIpv4)}</b><r>${e(cfg.region ?? "EU")}</r></c>`
  );
}

/** Reads {ssid, password, brainIpv4, region?} from a JSON file (keep it out of git, mode 600). */
export function loadZeroconfConfig(path: string): ZeroconfConfig {
  const cfg = JSON.parse(readFileSync(path, "utf8")) as ZeroconfConfig;
  for (const k of ["ssid", "password", "brainIpv4"] as const) {
    if (typeof cfg[k] !== "string" || cfg[k] === "") throw new Error(`zeroconf config: "${k}" missing`);
  }
  return cfg;
}

/** Answers GET zero_conf_xml locally; everything else goes to `next`. Never logs the password. */
export function withZeroconf(next: RequestHandler, cfg: ZeroconfConfig, log: (l: string) => void = () => {}): RequestHandler {
  const body = renderZeroconf(cfg);
  return (req) => {
    if (req.method === "0.01" && req.path === ZEROCONF_PATH) {
      log(`coap  zero_conf_xml for [${req.peer.addr}] (brain ${cfg.brainIpv4}, ${body.length} bytes, answer=${req.wantsAnswer})`);
      return { code: CODE.CONTENT, payload: body };
    }
    return next(req);
  };
}
