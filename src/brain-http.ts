// HTTP :3000 requests a replacement Brain answers itself (docs/HARDWARE.md, "Requests a
// replacement Brain must answer"). `createBrainRouter` returns a response for a path it
// serves locally and undefined otherwise; the caller then proxies to NEEO_UPSTREAM (if set)
// or answers 404 and logs the path once (`UnknownPathLog`).
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { airkeyResponse } from "./airkey.ts";
import { commandResponse, dispatchCommand, parseShortUrl, type CommandDeps } from "./commands.ts";

export const GUI_XML_PATH = "/projects/home/tr2/gui_xml";
export const GUIDATA_XML_PATH = "/projects/home/tr2/guidata_xml";

/** Logs each unknown path only the first time (bounded memory). */
export class UnknownPathLog {
  private seen = new Set<string>();
  constructor(private readonly log: (line: string) => void, private readonly max = 500) {}
  note(method: string, path: string): boolean {
    const key = `${method} ${path}`;
    if (this.seen.has(key)) return false;
    if (this.seen.size >= this.max) return false;
    this.seen.add(key);
    this.log(`[404] unknown ${key} (first time; set NEEO_UPSTREAM to proxy it to a stock Brain)`);
    return true;
  }
  get size() {
    return this.seen.size;
  }
}

/** XML as the remote wants it: gzip when it sent `Accept-Encoding: gzip`. */
export function xmlResponse(text: string, acceptEncoding: string | null): Response {
  const headers: Record<string, string> = { "content-type": "text/xml" };
  if (acceptEncoding?.includes("gzip")) {
    headers["content-encoding"] = "gzip";
    return new Response(Bun.gzipSync(text), { headers });
  }
  return new Response(text, { headers });
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Rewrites addresses in a gui_xml captured from the stock Brain to this server. */
export function patchCapturedGuiXml(xml: string, o: { requestHost: string | null; localIp: string; brainId: string }) {
  const host = o.requestHost || `${o.brainId}.local:3000`;
  const baseUrl = `http://${host}`;
  return xml
    .replace(/192\.168\.178\.61/g, o.localIp)
    .replace(/192\.168\.1\.177:3000/g, host)
    .replace(
      /v1&#x2F;imagecache&#x2F;getresized&#x2F;100&#x2F;80&#x2F;http%3A%2F%2F(?:\d{1,3}\.){3}\d{1,3}%3A3000%2Fv1%2Fimagecache%2Fdefault%2Ffavorite%2F/g,
      `v1&#x2F;imagecache&#x2F;getresized&#x2F;100&#x2F;80&#x2F;${encodeURIComponent(`${baseUrl}/v1/imagecache/default/favorite/`)}`,
    )
    .replace(new RegExp(escapeRegExp(`http://${o.brainId}.local:3000`), "g"), baseUrl);
}

export function patchGuidataXml(xml: string, brainId: string) {
  return xml
    .replace(/brainHostname="[^"]+"/g, `brainHostname="${brainId.toLowerCase()}"`)
    .replace(/projectId="[^"]+"/g, 'projectId="1774591238783"');
}

/** The firmware files the remote downloads (cp6 serves /opt/tr2 through nginx). */
const TR2_FILES = new Set(["neeo.xml", "neeo_release.bin", "recovery_release.bin", "bootloader_release.bin"]);

export interface BrainRouterOptions extends CommandDeps {
  /** True when NEEO_UPSTREAM is set: routes that need the stock Brain stay proxied unless configured locally. */
  hasUpstream: boolean;
  /** Hex airkey; undefined = always answer OK. */
  airkey?: string;
  /** Answer checkAirkey here even with an upstream and no airkey (CoAP direct mode or NEEO_AIRKEY set). */
  airkeyLocal?: boolean;
  /** gui_xml / guidata_xml captured from the user's own Brain (the remote's UI). */
  guiXmlFile?: string;
  guidataXmlFile?: string;
  /**
   * Opt-in generator (src/gui.ts). Answers a document only when its captured file is not
   * configured (a file always wins), and before NEEO_UPSTREAM gets the request.
   */
  generated?: { guiXml(): string; guidataXml(): string };
  /** Directory with neeo.xml and the .bin images copied from the user's /opt/tr2. */
  tr2Dir?: string;
  brainId: string;
  localIp: string;
}

export type BrainRouter = (req: Request, remote?: { address: string; port: number }) => Promise<Response | undefined>;

export function createBrainRouter(o: BrainRouterOptions): BrainRouter {
  const readFile = (p: string | undefined) => (p && existsSync(p) ? readFileSync(p, "utf8") : undefined);
  const localOnly = !o.hasUpstream;

  return async (req, remote) => {
    const url = new URL(req.url);
    const path = url.pathname;
    const isGet = req.method === "GET" || req.method === "HEAD";

    // "Is this my Brain?" (Wi-Fi reconnect, HARDWARE.md 3.2). The remote sends airkey=<%llx>.
    if (path === "/projects/checkAirkey" && isGet && (localOnly || o.airkeyLocal)) {
      return airkeyResponse(url, o.airkey);
    }

    if (isGet && (path === GUI_XML_PATH || path === GUIDATA_XML_PATH)) {
      const file = path === GUI_XML_PATH ? o.guiXmlFile : o.guidataXmlFile;
      const text = readFile(file);
      if (text === undefined) {
        if (!o.generated) return undefined;
        const body = path === GUI_XML_PATH ? o.generated.guiXml() : o.generated.guidataXml();
        return xmlResponse(body, req.headers.get("accept-encoding"));
      }
      const patched =
        path === GUI_XML_PATH
          ? patchCapturedGuiXml(text, { requestHost: req.headers.get("host"), localIp: o.localIp, brainId: o.brainId })
          : patchGuidataXml(text, o.brainId);
      return xmlResponse(patched, req.headers.get("accept-encoding"));
    }

    // Commands over HTTP (CommandDispatcher uses it when it needs an answer).
    if (isGet && path.startsWith("/shorturl/") && localOnly) {
      const parsed = parseShortUrl(path + url.search);
      if (!parsed) return new Response(null, { status: 400 });
      return commandResponse(await dispatchCommand(o, parsed, { addr: remote?.address ?? "unknown", port: remote?.port ?? 0 }, "http"));
    }

    // Remote firmware: /tr2firmware/neeo.xml (6LoWPAN), /<sha1>/neeo.xml and the images (Wi-Fi).
    if (isGet && o.tr2Dir) {
      const m = /^\/(?:tr2firmware|[0-9a-f]{40})\/([A-Za-z0-9_.]+)$/.exec(path);
      if (m && TR2_FILES.has(m[1]!)) {
        const f = Bun.file(join(o.tr2Dir, m[1]!));
        // Not new Response(f): Bun then sends lower-case header names (content-length), and the
        // remote's HTTP client does not accept them (it kept re-fetching neeo.xml, "Failed to get
        // pending NEEO Remote firmware"). Explicit headers keep the Content-Length spelling.
        if (await f.exists()) {
          const type = m[1] === "neeo.xml" ? "text/xml" : "application/octet-stream";
          return new Response(await f.bytes(), { headers: { "Content-Type": type } });
        }
      }
    }

    // Remote log upload: text/plain body, answer 200 empty (cp6 forwards it to its own logger).
    if (req.method === "POST" && /^\/guilogger\/tr2\/(info|error|exception)$/.test(path) && localOnly) {
      const body = (await req.text()).slice(0, 2000).replace(/\s+/g, " ");
      o.log(`remote log ${path.split("/").pop()} (${url.search || "no query"}): ${body}`);
      return new Response(null, { status: 200 });
    }

    return undefined;
  };
}
