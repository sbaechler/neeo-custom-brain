// Commands the remote sends over Wi-Fi: `GET :3000/shorturl/<id>` and UDP :3201.
// cp6 feeds both into the same handler (handleTr2WifiRequest -> expandRequestUrl): the UDP
// datagram is the short URL as a UTF-8 string, no reply is sent (fire and forget; verified in
// cp6.js: the "udprequest" handler only calls the request function). The HTTP route strips the
// "/shorturl" prefix and answers 200 with the result as text/xml, or 200 with an empty body.
// Nothing in the datagram framing beyond "UTF-8 URL string" is known, so anything that does
// not look like a short URL is logged (hex) and dropped, never answered.
import { CODE } from "./coap.ts";
import type { HandlerResult, ResolvedRequest } from "./coap-bridge.ts";
import type { NeeoLinkCommand, ShortUrlTable } from "./coap-handlers.ts";

export type CommandHook = (cmd: NeeoLinkCommand) => HandlerResult | undefined | Promise<HandlerResult | undefined>;

export interface ParsedShortUrl {
  /** Short URL without leading slash and without the "shorturl/" prefix, e.g. "5n". */
  id: string;
  query: string[];
}

const MAX_URL = 512;
const ID_CHARS = /^[A-Za-z0-9_\-./:~]+$/;

/**
 * Accepts "5n", "/5n", "/shorturl/5n", "5n?a" (and a trailing NUL/newline). Returns undefined
 * for anything else (control characters, spaces, too long, empty).
 */
export function parseShortUrl(raw: string): ParsedShortUrl | undefined {
  const s = raw.replace(/[\0\r\n]+$/, "");
  if (!s || s.length > MAX_URL || /[\x00-\x1f\x7f\s]/.test(s)) return undefined;
  const q = s.indexOf("?");
  const path = q < 0 ? s : s.slice(0, q);
  const query = q < 0 ? [] : s.slice(q + 1).split("&").filter(Boolean);
  let id = path.replace(/^\/+/, "");
  if (id.startsWith("shorturl/")) id = id.slice("shorturl/".length);
  if (!id || !ID_CHARS.test(id)) return undefined;
  return { id, query };
}

export function hexPreview(buf: Uint8Array, max = 64): string {
  const head = Buffer.from(buf.subarray(0, max)).toString("hex");
  return buf.length > max ? `${head}...` : head;
}

export interface CommandDeps {
  shortUrls?: ShortUrlTable;
  onCommand?: CommandHook;
  log: (line: string) => void;
}

/** Expands a parsed short URL and gives it to the hook. Returns the hook's result, if any. */
export async function dispatchCommand(
  deps: CommandDeps,
  parsed: ParsedShortUrl,
  peer: ResolvedRequest["peer"],
  transport: "http" | "udp",
): Promise<HandlerResult | undefined> {
  const hit = deps.shortUrls?.get(parsed.id);
  const [target = parsed.id, tq = ""] = (hit ?? parsed.id).split("?", 2);
  const query = [...(tq ? tq.split("&") : []), ...parsed.query.filter((p) => p !== "a")];
  const cmd: NeeoLinkCommand = {
    peer,
    shortUrl: parsed.id,
    target,
    query,
    wantsAnswer: transport === "http" || parsed.query.includes("a"),
    method: "GET",
    expanded: hit !== undefined,
  };
  deps.log(`cmd   ${transport} /${parsed.id}${hit !== undefined ? ` -> /${hit}` : " (not in short-URL table)"} from ${peer.addr}:${peer.port}`);
  return deps.onCommand?.(cmd);
}

/** UDP datagram handler: logs, parses and dispatches; never replies. */
export async function handleUdpCommand(deps: CommandDeps, data: Uint8Array, port: number, addr: string): Promise<void> {
  const text = new TextDecoder("utf-8", { fatal: false }).decode(data);
  const parsed = parseShortUrl(text);
  if (!parsed) {
    deps.log(`udp   ${addr}:${port} ${data.length} B not a short URL, dropped: ${hexPreview(data)}`);
    return;
  }
  deps.log(`udp   ${addr}:${port} ${data.length} B ${JSON.stringify(text.slice(0, 80))} (hex ${hexPreview(data, 32)})`);
  try {
    await dispatchCommand(deps, parsed, { addr, port }, "udp");
  } catch (e) {
    deps.log(`udp   command hook failed: ${(e as Error).message}`);
  }
}

export interface UdpCommandServer {
  readonly port: number;
  close(): void;
}

/** Binds the UDP command socket (default 0.0.0.0:3201). Replies are never sent. */
export async function startUdpCommandServer(deps: CommandDeps, opts: { hostname?: string; port?: number } = {}): Promise<UdpCommandServer> {
  const sock = await Bun.udpSocket({
    hostname: opts.hostname ?? "0.0.0.0",
    port: opts.port ?? 3201,
    socket: {
      data(_s, buf, port, addr) {
        void handleUdpCommand(deps, new Uint8Array(buf), port, addr);
      },
    },
  });
  deps.log(`udp   command socket listening on ${sock.hostname}:${sock.port}`);
  return { port: sock.port, close: () => sock.close() };
}

/** Maps a hook result to an HTTP response (cp6: text/xml body or an empty 200). */
export function commandResponse(res: HandlerResult | undefined): Response {
  if (!res || res.code === CODE.CONTENT || res.code === CODE.CHANGED) {
    return res?.payload
      ? new Response(res.payload, { headers: { "content-type": "text/xml" } })
      : new Response(null, { status: 200 });
  }
  if (res.code === CODE.NOT_FOUND) return new Response(null, { status: 404 });
  if (res.code === CODE.BAD_REQUEST) return new Response(null, { status: 400 });
  return new Response(null, { status: 502 });
}
