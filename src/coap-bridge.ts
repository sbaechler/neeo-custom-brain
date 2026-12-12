import { deflateSync } from "node:zlib";
import type { udp } from "bun";
import {
  CODE,
  MessageDeduper,
  TYPE,
  codeToString,
  getContentFormat,
  hex,
  isRequest,
  parse,
  requestTarget,
  serialize,
  typeToString,
  uriPathOption,
  type CoapMessage,
} from "./coap.ts";
import { FRAME, decodeFrame, encodeFrame } from "./relay-frame.ts";

export interface Peer {
  addr: string;
  port: number;
}

export interface ResolvedRequest {
  peer: Peer;
  method: string;
  /** Path without leading slash and without query, e.g. "projects/home/tr2/zero_conf_xml". */
  path: string;
  /** Query parameters other than the answer flag `a`. */
  query: string[];
  /** true when the request carried `?a` (the remote wants a response body). */
  wantsAnswer: boolean;
  message: CoapMessage;
}

export interface HandlerResult {
  code: number;
  payload?: string;
}

export type RequestHandler = (req: ResolvedRequest) => Promise<HandlerResult> | HandlerResult;

/** Max compressed payload cp6 uses for pushes (`maxPayloadSize`). */
export const MAX_PUSH_PAYLOAD = 980;
/** cp6 refuses responses above 64 KB (65535 B). */
export const MAX_RESPONSE = 65535;

export interface EngineOptions {
  dedup?: MessageDeduper;
  /**
   * How a NON request is answered. cp6 (node `coap`) answers it with an ACK that carries the
   * request's message ID ("ack", default); "non" sends a NON with a fresh message ID instead.
   */
  nonReply?: "ack" | "non";
  /** Response body limit in bytes; larger bodies become 5.00. */
  maxResponse?: number;
  /** Called for every parsable request, e.g. to learn remote addresses. */
  onPeer?: (peer: Peer) => void;
}

export function buildPush(xml: string, messageId: number): Uint8Array {
  const payload = deflateSync(Buffer.from(xml, "ascii"));
  if (payload.length > MAX_PUSH_PAYLOAD) throw new RangeError(`push payload ${payload.length} > ${MAX_PUSH_PAYLOAD}`);
  return serialize({
    type: TYPE.NON,
    code: CODE.POST,
    messageId,
    options: [uriPathOption("update")],
    payload,
  });
}

/** Protocol engine: bytes in, optional reply bytes out. No sockets. */
export class CoapEngine {
  private nextMid = Math.floor(Math.random() * 0x10000);
  readonly dedup: MessageDeduper;
  private readonly nonReply: "ack" | "non";
  private readonly maxResponse: number;
  private readonly onPeer?: (peer: Peer) => void;

  constructor(
    private readonly handler: RequestHandler,
    private readonly log: (line: string) => void = () => {},
    opts: EngineOptions = {},
  ) {
    this.dedup = opts.dedup ?? new MessageDeduper();
    this.nonReply = opts.nonReply ?? "ack";
    this.maxResponse = opts.maxResponse ?? MAX_RESPONSE;
    this.onPeer = opts.onPeer;
  }

  newMid(): number {
    this.nextMid = (this.nextMid + 1) & 0xffff;
    return this.nextMid;
  }

  async handlePacket(peer: Peer, data: Uint8Array): Promise<Uint8Array | undefined> {
    const who = `[${peer.addr}]:${peer.port}`;
    let msg: CoapMessage;
    try {
      msg = parse(data);
    } catch (e) {
      this.log(`coap  rx ${who} unparsable (${(e as Error).message}) ${hex(data).slice(0, 120)}`);
      return undefined;
    }
    const tag = `${typeToString(msg.type)} ${codeToString(msg.code)} mid=${msg.messageId} tok=${hex(msg.token) || "-"}`;

    if (msg.type === TYPE.ACK || msg.type === TYPE.RST || !isRequest(msg.code)) {
      if (msg.code === CODE.EMPTY && msg.type === TYPE.CON) {
        this.log(`coap  rx ${who} ${tag} (ping) -> RST`);
        return serialize({ type: TYPE.RST, code: CODE.EMPTY, messageId: msg.messageId });
      }
      this.log(`coap  rx ${who} ${tag} len=${msg.payload.length} (not a request, ignored)`);
      return undefined;
    }

    const { path, query } = requestTarget(msg);
    const wantsAnswer = query.some((q) => q === "a" || q.startsWith("a="));
    this.log(
      `coap  rx ${who} ${tag} /${path}${query.length ? "?" + query.join("&") : ""} ` +
        `cf=${getContentFormat(msg) ?? "-"} payload=${msg.payload.length}B raw=${hex(data).slice(0, 160)}`,
    );

    this.onPeer?.(peer);
    // dedup by (peer endpoint, message ID); a retransmission keeps both
    const dup = this.dedup.check(`${peer.addr}|${peer.port}`, msg.messageId);
    if (dup) {
      this.log(`coap  dup ${who} mid=${msg.messageId} ${dup.reply ? "-> resend cached reply" : "(still processing, dropped)"}`);
      return dup.reply;
    }

    let result: HandlerResult;
    try {
      result = await this.handler({
        peer,
        method: codeToString(msg.code),
        path,
        query: query.filter((q) => !(q === "a" || q.startsWith("a="))),
        wantsAnswer,
        message: msg,
      });
    } catch (e) {
      this.log(`coap  handler error for /${path}: ${(e as Error).message}`);
      result = { code: CODE.INTERNAL_ERROR };
    }
    let payload = result.payload && wantsAnswer ? new TextEncoder().encode(result.payload) : undefined;
    if (payload && payload.length > this.maxResponse) {
      // same limit as cp6 (65535); a UDP datagram cannot carry more anyway
      this.log(`coap  response for /${path} is ${payload.length}B > ${this.maxResponse}B, answering 5.00`);
      result = { code: CODE.INTERNAL_ERROR };
      payload = undefined;
    }
    const piggyback = msg.type === TYPE.CON || this.nonReply === "ack";
    const reply = serialize({
      type: piggyback ? TYPE.ACK : TYPE.NON,
      code: result.code,
      messageId: piggyback ? msg.messageId : this.newMid(),
      token: msg.token,
      payload,
    });
    this.dedup.remember(`${peer.addr}|${peer.port}`, msg.messageId, reply);
    this.log(
      `coap  tx ${who} ${piggyback ? "ACK" : "NON"} ${codeToString(result.code)} payload=${payload?.length ?? 0}B`,
    );
    return reply;
  }
}

export interface RelayLinkOptions {
  /** UDP port this server listens on for frames from the relay. */
  listenPort: number;
  /** Where to send frames to the relay (host on the Brain's LAN side). */
  relayHost: string;
  relayPort: number;
  log?: (line: string) => void;
  /** Resolves requests; default answers 2.05 with no payload. */
  handler?: RequestHandler;
}

/** Bun UDP socket wrapper speaking relay frames to/from the engine. */
export class RelayLink {
  readonly engine: CoapEngine;
  lastRemote: string | undefined;
  readonly lines: string[] = [];
  private socket!: udp.Socket<"buffer">;
  private pongWaiters: Array<(json: unknown) => void> = [];

  constructor(private readonly opts: RelayLinkOptions) {
    this.engine = new CoapEngine(opts.handler ?? (() => ({ code: CODE.CONTENT })), (l) => this.log(l));
  }

  log(line: string) {
    const stamped = `${new Date().toISOString()} ${line}`;
    this.lines.push(stamped);
    if (this.lines.length > 500) this.lines.shift();
    (this.opts.log ?? console.log)(stamped);
  }

  async start() {
    this.socket = await Bun.udpSocket({
      port: this.opts.listenPort,
      socket: {
        data: (_s, buf, _port, _addr) => {
          void this.onFrame(new Uint8Array(buf));
        },
      },
    });
    this.log(`relay link listening on udp ${this.socket.port}, relay at ${this.opts.relayHost}:${this.opts.relayPort}`);
  }

  stop() {
    this.socket?.close();
  }

  private sendFrame(type: number, peer: Peer, payload: Uint8Array) {
    this.socket.send(encodeFrame({ type, addr: peer.addr, port: peer.port, payload }), this.opts.relayPort, this.opts.relayHost);
  }

  private async onFrame(buf: Uint8Array) {
    let f;
    try {
      f = decodeFrame(buf);
    } catch (e) {
      this.log(`relay bad frame: ${(e as Error).message}`);
      return;
    }
    if (f.type === FRAME.PONG) {
      const json = JSON.parse(new TextDecoder().decode(f.payload));
      this.pongWaiters.splice(0).forEach((w) => w(json));
      return;
    }
    if (f.type === FRAME.PUSH_REPLY) {
      try {
        const m = parse(f.payload);
        this.log(`coap  push-reply [${f.addr}]:${f.port} ${typeToString(m.type)} ${codeToString(m.code)} mid=${m.messageId} ${hex(f.payload)}`);
      } catch {
        this.log(`coap  push-reply [${f.addr}] unparsable ${hex(f.payload)}`);
      }
      return;
    }
    if (f.type !== FRAME.FROM_REMOTE) return;
    const peer = { addr: f.addr, port: f.port };
    this.lastRemote = f.addr;
    const reply = await this.engine.handlePacket(peer, f.payload);
    if (reply) this.sendFrame(FRAME.TO_REMOTE, peer, reply);
  }

  /** Round trip to the relay; resolves with its status JSON or rejects on timeout. */
  ping(timeoutMs = 2000): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error("relay did not answer ping")), timeoutMs);
      this.pongWaiters.push((j) => {
        clearTimeout(t);
        resolve(j);
      });
      this.sendFrame(FRAME.PING, { addr: "-", port: 0 }, new Uint8Array(0));
    });
  }

  /** Push `<updateGui/>` (or another XML) to the remote through the relay. */
  push(remoteAddr: string, xml = "<updateGui/>") {
    const mid = this.engine.newMid();
    const pkt = buildPush(xml, mid);
    this.sendFrame(FRAME.PUSH, { addr: remoteAddr, port: 5683 }, pkt);
    this.log(`coap  push -> [${remoteAddr}]:5683 mid=${mid} ${xml} ${hex(pkt)}`);
    return { mid, bytes: pkt.length, hex: hex(pkt) };
  }
}

/**
 * Default handler: read-only GETs below `projects/home/tr2/` are proxied to
 * the stock Brain's HTTP server (zero_conf_xml, gui_xml, guidata_xml); every
 * other request (short URLs, i.e. commands) is logged and NOT executed.
 */
export function upstreamHandler(upstream: string | undefined, log: (l: string) => void): RequestHandler {
  return async (req) => {
    const readOnly = req.method === "0.01" && req.path.startsWith("projects/home/tr2/");
    if (!readOnly) {
      log(`coap  command /${req.path}${req.query.length ? "?" + req.query.join("&") : ""} (not executed, answered 2.05)`);
      return { code: CODE.CONTENT };
    }
    if (!upstream) return { code: CODE.NOT_FOUND };
    const url = `${upstream}/${req.path}${req.query.length ? "?" + req.query.join("&") : ""}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000) });
    if (res.status === 403) return { code: CODE.FORBIDDEN }; // e.g. zero_conf_xml is localhost-only on the stock nginx
    if (!res.ok) return { code: CODE.NOT_FOUND };
    return { code: CODE.CONTENT, payload: await res.text() };
  };
}
