// Minimal CoAP (RFC 7252) codec: header, token, options, payload, plus a
// message-ID deduplicator. Only what the NEEO remote needs; no blockwise,
// no observe, no retransmission timers (the remote retransmits, we dedup).

export const TYPE = { CON: 0, NON: 1, ACK: 2, RST: 3 } as const;
export type CoapType = (typeof TYPE)[keyof typeof TYPE];

/** Code is (class << 5) | detail, written c.dd. */
export const code = (cls: number, detail: number) => (cls << 5) | detail;
export const CODE = {
  EMPTY: code(0, 0),
  GET: code(0, 1),
  POST: code(0, 2),
  PUT: code(0, 3),
  DELETE: code(0, 4),
  CONTENT: code(2, 5),
  CHANGED: code(2, 4),
  BAD_REQUEST: code(4, 0),
  FORBIDDEN: code(4, 3),
  NOT_FOUND: code(4, 4),
  INTERNAL_ERROR: code(5, 0),
  BAD_GATEWAY: code(5, 2),
} as const;

export const OPT = {
  URI_PATH: 11,
  CONTENT_FORMAT: 12,
  URI_QUERY: 15,
} as const;

export interface CoapOption {
  number: number;
  value: Uint8Array;
}

export interface CoapMessage {
  version: number;
  type: number;
  code: number;
  messageId: number;
  token: Uint8Array;
  options: CoapOption[];
  payload: Uint8Array;
}

export class CoapParseError extends Error {}

const enc = new TextEncoder();
const dec = new TextDecoder();

export function codeToString(c: number): string {
  return `${c >> 5}.${String(c & 0x1f).padStart(2, "0")}`;
}

export function typeToString(t: number): string {
  return ["CON", "NON", "ACK", "RST"][t] ?? `?${t}`;
}

export function isRequest(c: number): boolean {
  return c >> 5 === 0 && c !== 0;
}

export function parse(buf: Uint8Array): CoapMessage {
  if (buf.length < 4) throw new CoapParseError("shorter than the 4 byte header");
  const b0 = buf[0]!;
  const version = b0 >> 6;
  if (version !== 1) throw new CoapParseError(`unsupported version ${version}`);
  const type = (b0 >> 4) & 3;
  const tkl = b0 & 0x0f;
  if (tkl > 8) throw new CoapParseError(`reserved token length ${tkl}`);
  const msg: CoapMessage = {
    version,
    type,
    code: buf[1]!,
    messageId: (buf[2]! << 8) | buf[3]!,
    token: new Uint8Array(0),
    options: [],
    payload: new Uint8Array(0),
  };
  let i = 4;
  if (i + tkl > buf.length) throw new CoapParseError("truncated token");
  msg.token = buf.slice(i, i + tkl);
  i += tkl;

  let optNum = 0;
  while (i < buf.length) {
    const b = buf[i]!;
    if (b === 0xff) {
      i++;
      if (i >= buf.length) throw new CoapParseError("payload marker without payload");
      msg.payload = buf.slice(i);
      i = buf.length;
      break;
    }
    i++;
    let delta = b >> 4;
    let len = b & 0x0f;
    const ext = (n: number): number => {
      if (n === 13) {
        if (i + 1 > buf.length) throw new CoapParseError("truncated option");
        return buf[i++]! + 13;
      }
      if (n === 14) {
        if (i + 2 > buf.length) throw new CoapParseError("truncated option");
        const v = ((buf[i]! << 8) | buf[i + 1]!) + 269;
        i += 2;
        return v;
      }
      if (n === 15) throw new CoapParseError("reserved option nibble");
      return n;
    };
    delta = ext(delta);
    len = ext(len);
    if (i + len > buf.length) throw new CoapParseError("truncated option value");
    optNum += delta;
    msg.options.push({ number: optNum, value: buf.slice(i, i + len) });
    i += len;
  }
  return msg;
}

function optHeaderNibble(n: number): { nibble: number; ext: number[] } {
  if (n < 13) return { nibble: n, ext: [] };
  if (n < 269) return { nibble: 13, ext: [n - 13] };
  return { nibble: 14, ext: [(n - 269) >> 8, (n - 269) & 0xff] };
}

export function serialize(msg: {
  type: number;
  code: number;
  messageId: number;
  token?: Uint8Array;
  options?: CoapOption[];
  payload?: Uint8Array;
}): Uint8Array {
  const token = msg.token ?? new Uint8Array(0);
  if (token.length > 8) throw new RangeError("token longer than 8 bytes");
  const out: number[] = [
    (1 << 6) | (msg.type << 4) | token.length,
    msg.code,
    (msg.messageId >> 8) & 0xff,
    msg.messageId & 0xff,
    ...token,
  ];
  // stable sort by option number (repeatable options keep their order)
  const opts = (msg.options ?? [])
    .map((o, idx) => ({ o, idx }))
    .sort((a, b) => a.o.number - b.o.number || a.idx - b.idx)
    .map((x) => x.o);
  let prev = 0;
  for (const o of opts) {
    const d = optHeaderNibble(o.number - prev);
    const l = optHeaderNibble(o.value.length);
    out.push((d.nibble << 4) | l.nibble, ...d.ext, ...l.ext, ...o.value);
    prev = o.number;
  }
  const payload = msg.payload ?? new Uint8Array(0);
  if (payload.length) out.push(0xff, ...payload);
  return Uint8Array.from(out);
}

// --- option helpers -----------------------------------------------------

export const uriPathOption = (seg: string): CoapOption => ({ number: OPT.URI_PATH, value: enc.encode(seg) });
export const uriQueryOption = (q: string): CoapOption => ({ number: OPT.URI_QUERY, value: enc.encode(q) });

export function contentFormatOption(fmt: number): CoapOption {
  const value = fmt === 0 ? new Uint8Array(0) : fmt < 256 ? Uint8Array.of(fmt) : Uint8Array.of(fmt >> 8, fmt & 0xff);
  return { number: OPT.CONTENT_FORMAT, value };
}

export function getUriPath(msg: CoapMessage): string[] {
  return msg.options.filter((o) => o.number === OPT.URI_PATH).map((o) => dec.decode(o.value));
}

export function getUriQuery(msg: CoapMessage): string[] {
  return msg.options.filter((o) => o.number === OPT.URI_QUERY).map((o) => dec.decode(o.value));
}

export function getContentFormat(msg: CoapMessage): number | undefined {
  const o = msg.options.find((x) => x.number === OPT.CONTENT_FORMAT);
  if (!o) return undefined;
  return o.value.reduce((acc, b) => (acc << 8) | b, 0);
}

/** "/a/b?x=1&y" as the CoAP server sees it (path without leading slash). */
/**
 * Path and query of a request. The NEEO remote does not use Uri-Query options: it puts the
 * query into the last Uri-Path segment ("zero_conf_xml?a", seen on the wire during pairing).
 * Such a "?..." suffix is split off and its "&"-separated parts are added to the query.
 */
export function requestTarget(msg: CoapMessage): { path: string; query: string[] } {
  const segs = getUriPath(msg);
  const query = getUriQuery(msg);
  const last = segs.length ? segs[segs.length - 1]! : "";
  const q = last.indexOf("?");
  if (q >= 0) {
    segs[segs.length - 1] = last.slice(0, q);
    query.unshift(...last.slice(q + 1).split("&").filter(Boolean));
  }
  return { path: segs.join("/"), query };
}

export function hex(b: Uint8Array): string {
  return Buffer.from(b).toString("hex");
}

// --- message-ID dedup ------------------------------------------------------

/**
 * Remembers (peer, message ID) for EXCHANGE_LIFETIME (247 s) and the reply
 * that was sent, so a retransmitted CON gets the same reply again and a
 * duplicate is never processed twice.
 */
export class MessageDeduper {
  private seen = new Map<string, { at: number; reply?: Uint8Array }>();

  constructor(
    private readonly lifetimeMs = 247_000,
    private readonly now: () => number = Date.now,
  ) {}

  private key(peer: string, mid: number) {
    return `${peer}#${mid}`;
  }

  /** Returns undefined for a new message (and records it), else the duplicate's entry. */
  check(peer: string, mid: number): { reply?: Uint8Array } | undefined {
    this.sweep();
    const k = this.key(peer, mid);
    const hit = this.seen.get(k);
    if (hit) return hit;
    this.seen.set(k, { at: this.now() });
    return undefined;
  }

  remember(peer: string, mid: number, reply: Uint8Array) {
    const e = this.seen.get(this.key(peer, mid));
    if (e) e.reply = reply;
  }

  get size() {
    return this.seen.size;
  }

  private sweep() {
    const cutoff = this.now() - this.lifetimeMs;
    for (const [k, v] of this.seen) if (v.at < cutoff) this.seen.delete(k);
  }
}
