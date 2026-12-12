// Request handling for the CoAP :3901 server: short-URL expansion, the `?a` answer rules'
// body preparation (answerForTr2), ASCII transliteration, HTTP forwarding and the NEEOlink
// command hook. Pure functions plus one handler factory; no sockets.
import { CODE } from "./coap.ts";
import type { HandlerResult, RequestHandler, ResolvedRequest } from "./coap-bridge.ts";

/** short id -> long URL ("projects/home/rooms/1/..." or "shorturl/5n" -> target path and query). */
export class ShortUrlTable {
  private map = new Map<string, string>();

  constructor(entries: Record<string, string> = {}) {
    for (const [k, v] of Object.entries(entries)) this.set(k, v);
  }

  private static norm(k: string) {
    return k.replace(/^\/+/, "");
  }

  set(shortUrl: string, target: string) {
    this.map.set(ShortUrlTable.norm(shortUrl), ShortUrlTable.norm(target));
  }

  get(shortUrl: string): string | undefined {
    return this.map.get(ShortUrlTable.norm(shortUrl));
  }

  get size() {
    return this.map.size;
  }

  static fromJSON(json: string): ShortUrlTable {
    return new ShortUrlTable(JSON.parse(json) as Record<string, string>);
  }
}

const TRANSLIT: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", Ä: "Ae", Ö: "Oe", Ü: "Ue", ß: "ss", æ: "ae", Æ: "AE", ø: "o", Ø: "O", œ: "oe", Œ: "OE", đ: "d", ł: "l", Ł: "L", "–": "-", "—": "-", "‘": "'", "’": "'", "“": '"', "”": '"', "…": "...", "€": "EUR" };

/**
 * The remote's XML parser is ASCII only. German umlauts expand to ae/oe/ue (assumption: cp6's
 * exact table is not known), other accents are stripped via NFD, anything left becomes "?".
 */
export function toAscii(s: string): string {
  let out = "";
  for (const ch of s) {
    if (ch.charCodeAt(0) < 0x80) {
      out += ch;
      continue;
    }
    const t = TRANSLIT[ch];
    if (t !== undefined) {
      out += t;
      continue;
    }
    const base = ch.normalize("NFD").replace(/[^\x00-\x7f]/g, "");
    out += base || "?";
  }
  return out;
}

export interface Tr2Options {
  /** JSON key -> abbreviation. TODO: cp6's table is not known; empty = keys unchanged. */
  jsonKeys?: Record<string, string>;
}

function abbreviateKeys(v: unknown, map: Record<string, string>): unknown {
  if (Array.isArray(v)) return v.map((x) => abbreviateKeys(x, map));
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [map[k] ?? k, abbreviateKeys(x, map)]));
  }
  return v;
}

/** Body as the remote gets it: no whitespace between tags, abbreviated JSON keys, ASCII only. */
export function answerForTr2(body: string, opts: Tr2Options = {}): string {
  let out = body.trim();
  if (out.startsWith("{") || out.startsWith("[")) {
    try {
      out = JSON.stringify(abbreviateKeys(JSON.parse(out), opts.jsonKeys ?? {}));
    } catch {
      /* not JSON after all, treat as text */
    }
  } else {
    out = out.replace(/>\s+</g, "><");
  }
  return toAscii(out);
}

const METHODS: Record<string, string> = { "0.01": "GET", "0.02": "POST", "0.03": "PUT", "0.04": "DELETE" };

/** A command the remote sent (NEEOlink), after short-URL expansion. */
export interface NeeoLinkCommand {
  peer: ResolvedRequest["peer"];
  /** The path as the remote sent it (the short URL). */
  shortUrl: string;
  /** Long URL path after expansion (equals shortUrl when it was not in the table). */
  target: string;
  query: string[];
  wantsAnswer: boolean;
  method: string;
  /** True when the short-URL table knew the path. */
  expanded: boolean;
}

export interface HandlerOptions {
  shortUrls?: ShortUrlTable;
  /** First path segment -> HTTP base URL ("*" = fallback host). */
  hosts: Record<string, string>;
  /**
   * NEEOlink command hook. Called for every request that was expanded from a short URL or whose
   * first segment is `shorturl`. Return a result to finish the request locally (HA handles the
   * command); return undefined to forward it over HTTP like any other request.
   */
  onCommand?: (cmd: NeeoLinkCommand) => HandlerResult | undefined | Promise<HandlerResult | undefined>;
  tr2?: Tr2Options;
  fetchFn?: (url: string, init: RequestInit) => Promise<Response>;
  timeoutMs?: number;
  log?: (line: string) => void;
}

export function createCoapHandler(opts: HandlerOptions): RequestHandler {
  const log = opts.log ?? (() => {});
  const doFetch = opts.fetchFn ?? ((u, i) => fetch(u, i));
  return async (req) => {
    const hit = opts.shortUrls?.get(req.path);
    const [targetPath = "", targetQuery = ""] = (hit ?? req.path).split("?", 2);
    const query = [...(targetQuery ? targetQuery.split("&") : []), ...req.query];
    const first = targetPath.split("/")[0] ?? "";

    if (hit !== undefined || first === "shorturl") {
      const res = await opts.onCommand?.({
        peer: req.peer,
        shortUrl: req.path,
        target: targetPath,
        query,
        wantsAnswer: req.wantsAnswer,
        method: METHODS[req.method] ?? req.method,
        expanded: hit !== undefined,
      });
      if (res) return res;
    }

    const base = opts.hosts[first] ?? opts.hosts["*"];
    if (!base) {
      log(`coap  no HTTP host for /${targetPath} (first segment "${first}")`);
      return { code: CODE.NOT_FOUND };
    }
    const method = METHODS[req.method];
    if (!method) return { code: CODE.BAD_REQUEST };
    const url = `${base.replace(/\/+$/, "")}/${targetPath}${query.length ? "?" + query.join("&") : ""}`;
    try {
      const init: RequestInit = { method, signal: AbortSignal.timeout(opts.timeoutMs ?? 8000) };
      if (method !== "GET" && req.message.payload.length) init.body = req.message.payload;
      const res = await doFetch(url, init);
      if (!res.ok) {
        log(`coap  forward ${method} ${url} -> HTTP ${res.status}`);
        return { code: CODE.NOT_FOUND };
      }
      const text = await res.text();
      return { code: CODE.CONTENT, payload: req.wantsAnswer ? answerForTr2(text, opts.tr2) : undefined };
    } catch (e) {
      log(`coap  forward ${method} ${url} failed: ${(e as Error).message}`);
      return { code: CODE.NOT_FOUND };
    }
  };
}
